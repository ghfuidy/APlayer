import { describe, it, expect } from 'vitest';
import {
  isNativelyPlayable,
  isHlsPath,
  ALL_VIDEO_EXTENSIONS,
  ALL_VIDEO_EXTENSION_LIST,
  parseAvcCodecString,
  parseMdhdTimescale,
  findFirstTfdtBase,
  computeTimestampOffset,
  buildMime,
  concatChunks,
  walkBoxes,
} from '../player/transcode';

// ========== ISO-BMFF 合成字节构造工具 ==========

/** 构造 box: size(4) + type(4) + payload */
function box(type, payload) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

/** 构造含 avcC 的 moov（moov>trak>mdia>minf>stbl>stsd>avc1>avcC） */
function makeMoov({ profile = 0x64, compat = 0x00, level = 0x28, timescale = 12800, mdhdVersion = 0 } = {}) {
  const avcCPayload = new Uint8Array([0x01, profile, compat, level, 0xff, 0xe1]);
  const avcC = box('avcC', avcCPayload);
  // avc1 视频样目: 78 字节前缀 + 子 box
  const entryPrefix = new Uint8Array(78);
  entryPrefix[0] = 0; // 防止与 box 头混淆无需，直接填充 0
  const avc1 = box('avc1', concat(entryPrefix, avcC));

  // stsd: version/flags(4) + entry_count(4) + 样目
  const stsd = box('stsd', concat(new Uint8Array([0, 0, 0, 0]), u32(1), avc1));
  const stbl = box('stbl', stsd);
  const minf = box('minf', stbl);

  // mdhd: version(1)+flags(3) + 创建/修改时间 + timescale + duration
  let mdhdPayload;
  if (mdhdVersion === 1) {
    mdhdPayload = concat(
      new Uint8Array([1, 0, 0, 0]),
      new Uint8Array(8), // creation
      new Uint8Array(8), // modification
      u32(timescale),
      new Uint8Array(8) // duration
    );
  } else {
    mdhdPayload = concat(
      new Uint8Array([0, 0, 0, 0]),
      u32(0), // creation
      u32(0), // modification
      u32(timescale),
      u32(0) // duration
    );
  }
  const mdhd = box('mdhd', mdhdPayload);
  const mdia = box('mdia', concat(mdhd, minf));
  const trak = box('trak', mdia);
  return box('moov', trak);
}

/** 构造含 tfdt 的 moof（moof>traf>tfdt） */
function makeMoof({ tfdtBase = 0, tfdtVersion = 0 } = {}) {
  let tfdtPayload;
  if (tfdtVersion === 1) {
    const u64 = new Uint8Array(8);
    new DataView(u64.buffer).setUint32(0, Math.floor(tfdtBase / 4294967296));
    new DataView(u64.buffer).setUint32(4, tfdtBase >>> 0);
    tfdtPayload = concat(new Uint8Array([1, 0, 0, 0]), u64);
  } else {
    tfdtPayload = concat(new Uint8Array([0, 0, 0, 0]), u32(tfdtBase));
  }
  const tfdt = box('tfdt', tfdtPayload);
  const traf = box('traf', tfdt);
  return box('moof', traf);
}

function makeFtyp() {
  return box('ftyp', new Uint8Array([0, 0, 0, 0]));
}

// ========== 测试 ==========

describe('格式路由测试', () => {
  it('Web 容器判定为原生可播放', () => {
    expect(isNativelyPlayable('D:\\Videos\\movie.mp4')).toBe(true);
    expect(isNativelyPlayable('/home/user/clip.webm')).toBe(true);
    expect(isNativelyPlayable('a.MOV')).toBe(true);
    expect(isNativelyPlayable('a.ogv')).toBe(true);
    expect(isNativelyPlayable('a.m4v')).toBe(true);
  });

  it('avi/mkv/wmv/flv 等需转码格式判定为非原生', () => {
    expect(isNativelyPlayable('D:\\Videos\\movie.mkv')).toBe(false);
    expect(isNativelyPlayable('D:\\Videos\\movie.avi')).toBe(false);
    expect(isNativelyPlayable('movie.wmv')).toBe(false);
    expect(isNativelyPlayable('movie.flv')).toBe(false);
    expect(isNativelyPlayable('movie.ts')).toBe(false);
    expect(isNativelyPlayable('movie.vob')).toBe(false);
  });

  it('HLS 路径判定', () => {
    expect(isHlsPath('stream.m3u8')).toBe(true);
    expect(isHlsPath('STREAM.M3U8')).toBe(true);
    expect(isHlsPath('movie.mkv')).toBe(false);
  });

  it('扩展名正则覆盖全部对话框扩展名', () => {
    for (const ext of ALL_VIDEO_EXTENSION_LIST) {
      expect(ALL_VIDEO_EXTENSIONS.test(`video.${ext}`)).toBe(true);
      expect(ALL_VIDEO_EXTENSIONS.test(`VIDEO.${ext.toUpperCase()}`)).toBe(true);
    }
  });

  it('正则不匹配非视频文件', () => {
    expect(ALL_VIDEO_EXTENSIONS.test('readme.txt')).toBe(false);
    expect(ALL_VIDEO_EXTENSIONS.test('song.mp3')).toBe(false);
    expect(ALL_VIDEO_EXTENSIONS.test('archive.zip')).toBe(false);
  });
});

describe('fMP4 box 解析测试', () => {
  it('walkBoxes 解析顶层 box', () => {
    const bytes = concat(makeFtyp(), makeMoov());
    const boxes = walkBoxes(bytes, 0, bytes.length);
    expect(boxes.map(b => b.type)).toEqual(['ftyp', 'moov']);
  });

  it('walkBoxes 跳过不完整的 box', () => {
    const full = makeFtyp();
    const truncated = full.slice(0, full.length - 2); // 尾部缺失
    const boxes = walkBoxes(truncated, 0, truncated.length);
    expect(boxes.length).toBe(0);
  });

  it('parseAvcCodecString 提取 avc1 profile/level', () => {
    const bytes = concat(makeFtyp(), makeMoov({ profile: 0x64, compat: 0x00, level: 0x28 }));
    expect(parseAvcCodecString(bytes)).toBe('avc1.640028');
  });

  it('parseAvcCodecString 支持不同 profile', () => {
    const baseline = concat(makeFtyp(), makeMoov({ profile: 0x42, compat: 0xc0, level: 0x1e }));
    expect(parseAvcCodecString(baseline)).toBe('avc1.42c01e');
    const main = concat(makeFtyp(), makeMoov({ profile: 0x4d, compat: 0x40, level: 0x1f }));
    expect(parseAvcCodecString(main)).toBe('avc1.4d401f');
  });

  it('mdat 负载中的伪 avcC 字节不会被误匹配', () => {
    // mdat 负载里埋入 "avcC" ASCII + 假 profile/level，正确解析仍来自 moov
    const fake = new Uint8Array(256);
    fake.set([0x61, 0x76, 0x63, 0x43, 0x01, 0x02, 0x03], 100); // 'avcC' + 假数据
    const bytes = concat(makeFtyp(), makeMoov({ profile: 0x64, compat: 0x00, level: 0x28 }), box('mdat', fake));
    expect(parseAvcCodecString(bytes)).toBe('avc1.640028');
  });

  it('parseMdhdTimescale 解析 v0/v1', () => {
    const v0 = concat(makeFtyp(), makeMoov({ timescale: 12800, mdhdVersion: 0 }));
    expect(parseMdhdTimescale(v0)).toBe(12800);
    const v1 = concat(makeFtyp(), makeMoov({ timescale: 48000, mdhdVersion: 1 }));
    expect(parseMdhdTimescale(v1)).toBe(48000);
  });

  it('findFirstTfdtBase 解析 v0/v1', () => {
    const v0 = makeMoof({ tfdtBase: 384000, tfdtVersion: 0 });
    expect(findFirstTfdtBase(v0)).toBe(384000);
    const v1 = makeMoof({ tfdtBase: 384000, tfdtVersion: 1 });
    expect(findFirstTfdtBase(v1)).toBe(384000);
    // 无 tfdt 时返回 null
    expect(findFirstTfdtBase(makeFtyp())).toBe(null);
  });
});

describe('timestampOffset 计算测试', () => {
  it('startAt=0 时无需偏移', () => {
    expect(computeTimestampOffset(0, 0, 12800)).toBe(0);
    expect(computeTimestampOffset(0, null, null)).toBe(0);
  });

  it('时间戳从 0 重排（tfdt≈0）→ 偏移 startAt', () => {
    expect(computeTimestampOffset(30, 0, 12800)).toBe(30);
    // 小量偏移（关键帧对齐）也判定为重排
    expect(computeTimestampOffset(30, 0.08 * 12800, 12800)).toBe(30);
  });

  it('时间戳保留（tfdt≈startAt×timescale）→ 无偏移', () => {
    expect(computeTimestampOffset(30, 30 * 12800, 12800)).toBe(0);
    // 关键帧对齐导致略小于 startAt
    expect(computeTimestampOffset(30, 29.7 * 12800, 12800)).toBe(0);
  });

  it('解析不到 tfdt/timescale 时兜底偏移 startAt', () => {
    expect(computeTimestampOffset(12, null, 12800)).toBe(12);
    expect(computeTimestampOffset(12, 384000, null)).toBe(12);
  });
});

describe('MSE MIME 构造测试', () => {
  it('含音频时追加 mp4a.40.2', () => {
    expect(buildMime(true, 'avc1.640028')).toBe('video/mp4; codecs="avc1.640028,mp4a.40.2"');
  });

  it('无音频时仅视频编码', () => {
    expect(buildMime(false, 'avc1.640028')).toBe('video/mp4; codecs="avc1.640028"');
  });
});

describe('字节工具测试', () => {
  it('concatChunks 拼接字节数组', () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([4, 5]);
    const joined = concatChunks([a, b]);
    expect(Array.from(joined)).toEqual([1, 2, 3, 4, 5]);
    expect(concatChunks([]).length).toBe(0);
  });
});
