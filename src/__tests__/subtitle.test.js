import { describe, it, expect } from 'vitest';
import {
  isSubtitleFile,
  subtitleNeedsFfmpeg,
  parseTimecode,
  parseSubtitleText,
  findActiveCue,
} from '../player/subtitle';

describe('字幕文件判定测试', () => {
  it('识别常见字幕扩展名', () => {
    expect(isSubtitleFile('C:\\video.srt')).toBe(true);
    expect(isSubtitleFile('/a/b/c.ass')).toBe(true);
    expect(isSubtitleFile('d.ssa')).toBe(true);
    expect(isSubtitleFile('e.vtt')).toBe(true);
    expect(isSubtitleFile('F:\\字幕\\中文.srt')).toBe(true);
  });

  it('非字幕文件被拒绝', () => {
    expect(isSubtitleFile('video.mkv')).toBe(false);
    expect(isSubtitleFile('')).toBe(false);
  });

  it('ass/ssa 需要 ffmpeg 转换，srt/vtt 本地直读', () => {
    expect(subtitleNeedsFfmpeg('a.ass')).toBe(true);
    expect(subtitleNeedsFfmpeg('a.ssa')).toBe(true);
    expect(subtitleNeedsFfmpeg('a.srt')).toBe(false);
    expect(subtitleNeedsFfmpeg('a.vtt')).toBe(false);
  });
});

describe('时间码解析测试', () => {
  it('SRT 毫秒逗号格式', () => {
    expect(parseTimecode('00:00:01,500')).toBeCloseTo(1.5, 6);
    expect(parseTimecode('01:02:03,250')).toBeCloseTo(3723.25, 6);
  });

  it('VTT 点号格式', () => {
    expect(parseTimecode('00:00:01.500')).toBeCloseTo(1.5, 6);
  });

  it('VTT 分钟简写格式（ffmpeg 输出风格）', () => {
    // ffmpeg 的 webvtt 编码器输出 MM:SS.mmm
    expect(parseTimecode('00:00.500')).toBeCloseTo(0.5, 6);
    expect(parseTimecode('01:02.500')).toBeCloseTo(62.5, 6);
  });

  it('非法输入返回 NaN', () => {
    expect(parseTimecode('')).toBeNaN();
    expect(parseTimecode('abc')).toBeNaN();
    expect(parseTimecode('00:x:00')).toBeNaN();
  });
});

describe('SRT 解析测试', () => {
  const srt = `1
00:00:00,500 --> 00:00:02,000
第一行字幕

2
00:00:02,000 --> 00:00:04,000
第二行字幕
多行文本
`;

  it('解析出 cue 列表与多行文本', () => {
    const cues = parseSubtitleText(srt);
    expect(cues.length).toBe(2);
    expect(cues[0].start).toBeCloseTo(0.5, 6);
    expect(cues[0].end).toBeCloseTo(2.0, 6);
    expect(cues[0].text).toBe('第一行字幕');
    expect(cues[1].text).toBe('第二行字幕\n多行文本');
  });

  it('按 start 升序排序（乱序输入）', () => {
    const messy = `2
00:00:05,000 --> 00:00:06,000
later

1
00:00:01,000 --> 00:00:02,000
earlier
`;
    const cues = parseSubtitleText(messy);
    expect(cues[0].text).toBe('earlier');
    expect(cues[1].text).toBe('later');
  });

  it('CRLF 换行与 BOM 正常处理', () => {
    const crlf = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nhello\r\n\r\n';
    const cues = parseSubtitleText(crlf);
    expect(cues.length).toBe(1);
    expect(cues[0].text).toBe('hello');
  });

  it('空文本与无时间轴块返回空列表', () => {
    expect(parseSubtitleText('')).toEqual([]);
    expect(parseSubtitleText('just some text\nno timing')).toEqual([]);
  });
});

describe('WebVTT 解析测试', () => {
  it('解析 WEBVTT 头与点号时间码', () => {
    const vtt = `WEBVTT

00:00.500 --> 00:02.000
Hello APlayer

00:02.000 --> 00:03.000
第二条
`;
    const cues = parseSubtitleText(vtt);
    expect(cues.length).toBe(2);
    expect(cues[0].start).toBeCloseTo(0.5, 6);
    expect(cues[0].end).toBeCloseTo(2.0, 6);
    expect(cues[0].text).toBe('Hello APlayer');
  });

  it('忽略 cue settings（--> 后的行内设置）', () => {
    const vtt = `WEBVTT

00:00.500 --> 00:02.000 line:90% align:center
styled cue
`;
    const cues = parseSubtitleText(vtt);
    expect(cues.length).toBe(1);
    expect(cues[0].end).toBeCloseTo(2.0, 6);
    expect(cues[0].text).toBe('styled cue');
  });

  it('小时级时间码（HH:MM:SS.mmm）', () => {
    const vtt = `WEBVTT

01:00:00.000 --> 01:00:05.000
one hour later
`;
    const cues = parseSubtitleText(vtt);
    expect(cues[0].start).toBeCloseTo(3600, 6);
  });
});

describe('cue 查找与同步偏移测试', () => {
  const cues = parseSubtitleText(`1
00:00:01,000 --> 00:00:03,000
A

2
00:00:05,000 --> 00:00:07,000
B
`);

  it('区间内返回对应 cue', () => {
    expect(findActiveCue(cues, 2)?.text).toBe('A');
    expect(findActiveCue(cues, 6)?.text).toBe('B');
  });

  it('空档返回 null', () => {
    expect(findActiveCue(cues, 4)).toBeNull();
    expect(findActiveCue(cues, 10)).toBeNull();
  });

  it('offset>0 字幕提前，offset<0 字幕落后', () => {
    // cue A 覆盖 1-3 秒
    // 提前 0.5s：播放到 0.6s 就显示 1s 开始的字幕
    expect(findActiveCue(cues, 0.6, 0.5)?.text).toBe('A');
    // 提前后更早结束：播放到 3.4s（t=3.9）已不在 A 内
    expect(findActiveCue(cues, 3.4, 0.5)).toBeNull();
    // 落后 0.5s：播放到 3.4s（t=2.9）仍显示 3s 结束的字幕
    expect(findActiveCue(cues, 3.4, -0.5)?.text).toBe('A');
    // 落后更晚开始：0.6s（t=1.1）... 仍在 A 内，用 0.4s（t=0.9）验证未开始
    expect(findActiveCue(cues, 0.4, -0.5)).toBeNull();
  });

  it('空 cue 列表返回 null', () => {
    expect(findActiveCue([], 1)).toBeNull();
    expect(findActiveCue(null, 1)).toBeNull();
    expect(findActiveCue(cues, NaN)).toBeNull();
  });
});
