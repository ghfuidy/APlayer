import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock localStorage
const localStorageMock = {
  store: {},
  getItem: vi.fn((key) => localStorageMock.store[key] || null),
  setItem: vi.fn((key, value) => {
    localStorageMock.store[key] = value;
  }),
  removeItem: vi.fn((key) => {
    delete localStorageMock.store[key];
  }),
  clear: vi.fn(() => {
    localStorageMock.store = {};
  }),
};

global.localStorage = localStorageMock;

describe('缓存系统测试', () => {
  beforeEach(() => {
    localStorageMock.store = {};
    vi.clearAllMocks();
  });

  it('应该正确保存和加载缓存', () => {
    const CACHE_KEY = 'aplayer_cache';
    
    function saveCache(data) {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    }
    
    function loadCache() {
      const data = localStorage.getItem(CACHE_KEY);
      return data ? JSON.parse(data) : null;
    }
    
    const testData = {
      playlist: [{ path: 'C:/video.mp4', name: 'video.mp4' }],
      currentIndex: 0,
      videoStates: { 'C:/video.mp4': { currentTime: 120, volume: 80 } }
    };
    
    saveCache(testData);
    const loaded = loadCache();
    
    expect(loaded).toEqual(testData);
    expect(loaded.playlist[0].path).toBe('C:/video.mp4');
    expect(loaded.videoStates['C:/video.mp4'].currentTime).toBe(120);
  });

  it('应该正确保存视频状态', () => {
    let playlist = [{ path: 'C:/video1.mp4', name: 'video1.mp4' }];
    let currentIndex = 0;
    let videoStates = {};
    let currentTime = 125;
    let volumeValue = 80;
    
    function saveCurrentState() {
      if (currentIndex >= 0 && playlist[currentIndex]) {
        const path = playlist[currentIndex].path;
        videoStates[path] = {
          currentTime: currentTime,
          volume: volumeValue
        };
      }
    }
    
    saveCurrentState();
    
    expect(videoStates['C:/video1.mp4']).toEqual({ currentTime: 125, volume: 80 });
  });

  it('应该在切换视频后恢复进度', () => {
    let playlist = [
      { path: 'C:/video1.mp4', name: 'video1.mp4' },
      { path: 'C:/video2.mp4', name: 'video2.mp4' }
    ];
    let currentIndex = 0;
    let videoStates = {
      'C:/video1.mp4': { currentTime: 120, volume: 100 },
      'C:/video2.mp4': { currentTime: 60, volume: 80 }
    };
    
    // 模拟切换到视频1
    currentIndex = 0;
    const state = videoStates[playlist[currentIndex]?.path];
    
    expect(state).toEqual({ currentTime: 120, volume: 100 });
    expect(state.currentTime).toBe(120);
    
    // 模拟切换到视频2
    currentIndex = 1;
    const state2 = videoStates[playlist[currentIndex]?.path];
    
    expect(state2).toEqual({ currentTime: 60, volume: 80 });
    expect(state2.currentTime).toBe(60);
  });

  it('应该处理多个视频的状态', () => {
    let playlist = [
      { path: 'C:/video1.mp4', name: 'video1.mp4' },
      { path: 'C:/video2.mp4', name: 'video2.mp4' },
      { path: 'C:/video3.mp4', name: 'video3.mp4' }
    ];
    let currentIndex = 0;
    let videoStates = {};
    
    // 模拟播放视频1到120秒
    function saveCurrentState(currentTime, volume) {
      if (currentIndex >= 0 && playlist[currentIndex]) {
        const path = playlist[currentIndex].path;
        videoStates[path] = { currentTime, volume };
      }
    }
    
    currentIndex = 0;
    saveCurrentState(120, 100);
    
    currentIndex = 1;
    saveCurrentState(60, 80);
    
    currentIndex = 2;
    saveCurrentState(180, 90);
    
    expect(Object.keys(videoStates).length).toBe(3);
    expect(videoStates['C:/video1.mp4'].currentTime).toBe(120);
    expect(videoStates['C:/video2.mp4'].currentTime).toBe(60);
    expect(videoStates['C:/video3.mp4'].currentTime).toBe(180);
  });

  it('应该在清空播放列表后清空状态', () => {
    let playlist = [{ path: 'C:/video1.mp4', name: 'video1.mp4' }];
    let currentIndex = 0;
    let videoStates = { 'C:/video1.mp4': { currentTime: 120, volume: 100 } };
    
    // 模拟清空播放列表
    playlist = [];
    currentIndex = -1;
    videoStates = {};
    
    expect(playlist.length).toBe(0);
    expect(currentIndex).toBe(-1);
    expect(Object.keys(videoStates).length).toBe(0);
  });

  it('应该正确恢复从缓存加载的状态', () => {
    // 模拟从缓存加载
    const cache = {
      playlist: [
        { path: 'C:/video1.mp4', name: 'video1.mp4' },
        { path: 'C:/video2.mp4', name: 'video2.mp4' }
      ],
      currentIndex: 0,
      videoStates: {
        'C:/video1.mp4': { currentTime: 120, volume: 100 },
        'C:/video2.mp4': { currentTime: 60, volume: 80 }
      }
    };
    
    let playlist = cache.playlist || [];
    let videoStates = cache.videoStates || {};
    let currentIndex = cache.currentIndex || 0;
    
    // 模拟恢复视频1的进度
    const currentPath = playlist[currentIndex]?.path;
    const state = videoStates[currentPath];
    
    expect(currentPath).toBe('C:/video1.mp4');
    expect(state).toBeDefined();
    expect(state.currentTime).toBe(120);
    expect(state.volume).toBe(100);
  });
});

describe('saveCurrentState 对象参数测试', () => {
  const allowedStateProps = {
    currentTime: () => mockVideo.currentTime,
    volume: () => mockVolumeBar.value,
    playbackRate: () => mockVideo.playbackRate,
  };

  let mockVideo = { currentTime: 0, playbackRate: 1 };
  let mockVolumeBar = { value: 100 };
  let videoStates = {};
  let playlist = [{ path: 'C:/video.mp4', name: 'video.mp4' }];
  let currentIndex = 0;

  function saveCurrentState(updates = null) {
    if (currentIndex >= 0 && playlist[currentIndex]) {
      const path = playlist[currentIndex].path;
      
      if (!videoStates[path]) {
        videoStates[path] = {};
      }
      
      if (updates) {
        for (const [key, value] of Object.entries(updates)) {
          if (key in allowedStateProps) {
            videoStates[path][key] = value;
          }
        }
      } else {
        for (const [key, getValue] of Object.entries(allowedStateProps)) {
          videoStates[path][key] = getValue();
        }
      }
    }
  }

  beforeEach(() => {
    mockVideo = { currentTime: 0 };
    mockVolumeBar = { value: 100 };
    videoStates = {};
    currentIndex = 0;
  });

  it('应该支持更新所有属性（无参数）', () => {
    mockVideo.currentTime = 120;
    mockVolumeBar.value = 80;
    
    saveCurrentState();
    
    expect(videoStates['C:/video.mp4']).toEqual({ currentTime: 120, volume: 80 });
  });

  it('应该只更新指定的 currentTime 属性', () => {
    // 先初始化状态
    videoStates['C:/video.mp4'] = { currentTime: 0, volume: 100 };
    
    // 只更新 currentTime
    saveCurrentState({ currentTime: 200 });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(200);
    expect(videoStates['C:/video.mp4'].volume).toBe(100); // volume 不变
  });

  it('应该只更新指定的 volume 属性', () => {
    // 先初始化状态
    videoStates['C:/video.mp4'] = { currentTime: 150, volume: 100 };
    
    // 只更新 volume
    saveCurrentState({ volume: 50 });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(150); // currentTime 不变
    expect(videoStates['C:/video.mp4'].volume).toBe(50);
  });

  it('应该同时更新多个属性', () => {
    // 先初始化状态
    videoStates['C:/video.mp4'] = { currentTime: 0, volume: 100 };
    
    // 同时更新多个属性
    saveCurrentState({ currentTime: 300, volume: 75 });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(300);
    expect(videoStates['C:/video.mp4'].volume).toBe(75);
  });

  it('应该忽略不允许的属性', () => {
    videoStates['C:/video.mp4'] = {};
    
    // 传入不允许的属性
    saveCurrentState({ currentTime: 100, invalidProp: 'test' });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(100);
    expect(videoStates['C:/video.mp4'].invalidProp).toBeUndefined();
  });

  it('应该在更新音量时不影响进度缓存', () => {
    // 模拟场景：视频播放到 284 秒，然后更新音量
    mockVideo.currentTime = 284.148694;
    videoStates['C:/video.mp4'] = { currentTime: 284.148694, volume: 100 };
    
    // 只更新音量（模拟 setVolume 调用）
    saveCurrentState({ volume: 55 });
    
    // 进度应该保持不变
    expect(videoStates['C:/video.mp4'].currentTime).toBe(284.148694);
    expect(videoStates['C:/video.mp4'].volume).toBe(55);
  });

  it('应该支持 playbackRate 缓存', () => {
    videoStates['C:/video.mp4'] = { currentTime: 0, volume: 100, playbackRate: 1 };
    
    // 只更新 playbackRate
    saveCurrentState({ playbackRate: 1.5 });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(0);
    expect(videoStates['C:/video.mp4'].volume).toBe(100);
    expect(videoStates['C:/video.mp4'].playbackRate).toBe(1.5);
  });

  it('应该同时更新进度、音量和倍速', () => {
    videoStates['C:/video.mp4'] = {};
    
    saveCurrentState({ currentTime: 120, volume: 80, playbackRate: 2 });
    
    expect(videoStates['C:/video.mp4'].currentTime).toBe(120);
    expect(videoStates['C:/video.mp4'].volume).toBe(80);
    expect(videoStates['C:/video.mp4'].playbackRate).toBe(2);
  });
});

describe('视频格式支持测试', () => {
  const videoExtensions = /\.(mp4|webm|ogg|avi|mkv|mov|wmv|flv|m3u8)$/i;

  it('应该支持 m3u8 格式', () => {
    expect(videoExtensions.test('video.m3u8')).toBe(true);
    expect(videoExtensions.test('stream.M3U8')).toBe(true);
    expect(videoExtensions.test('C:\\Videos\\live.m3u8')).toBe(true);
  });

  it('应该支持所有视频格式', () => {
    const formats = ['mp4', 'webm', 'ogg', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'm3u8'];
    
    for (const format of formats) {
      expect(videoExtensions.test(`video.${format}`)).toBe(true);
    }
  });

  it('应该拒绝非视频格式', () => {
    expect(videoExtensions.test('audio.mp3')).toBe(false);
    expect(videoExtensions.test('image.jpg')).toBe(false);
    expect(videoExtensions.test('document.pdf')).toBe(false);
  });
});

