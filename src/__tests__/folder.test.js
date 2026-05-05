import { describe, it, expect, vi } from 'vitest';

describe('文件夹读取测试', () => {
  const videoExtensions = /\.(mp4|webm|ogg|avi|mkv|mov|wmv|flv)$/i;

  it('应该正确过滤视频文件（基于 isFile 和 name）', () => {
    // 模拟 Tauri plugin:fs|read_dir 返回的数据结构
    const mockEntries = [
      { name: 'video1.mp4', isFile: true, isDirectory: false },
      { name: 'video2.avi', isFile: true, isDirectory: false },
      { name: 'image.jpg', isFile: true, isDirectory: false },
      { name: 'document.pdf', isFile: true, isDirectory: false },
      { name: 'video3.mkv', isFile: true, isDirectory: false },
    ];
    
    const videoFiles = [];
    const folderPath = 'D:\\Videos';
    
    for (const entry of mockEntries) {
      const fullPath = folderPath + '\\' + entry.name;
      if (entry.isFile && videoExtensions.test(entry.name)) {
        videoFiles.push(fullPath);
      }
    }
    
    expect(videoFiles).toEqual([
      'D:\\Videos\\video1.mp4',
      'D:\\Videos\\video2.avi',
      'D:\\Videos\\video3.mkv'
    ]);
    expect(videoFiles.length).toBe(3);
  });

  it('应该正确识别文件和文件夹', () => {
    const mockEntries = [
      { name: 'file.mp4', isFile: true, isDirectory: false },
      { name: 'subdir', isFile: false, isDirectory: true },
      { name: 'file2.avi', isFile: true, isDirectory: false },
    ];
    
    const files = mockEntries.filter(e => e.isFile);
    const dirs = mockEntries.filter(e => e.isDirectory);
    
    expect(files.length).toBe(2);
    expect(dirs.length).toBe(1);
  });

  it('应该支持所有视频格式', () => {
    const formats = ['mp4', 'webm', 'ogg', 'avi', 'mkv', 'mov', 'wmv', 'flv'];
    
    for (const format of formats) {
      const name = `video.${format}`;
      expect(videoExtensions.test(name)).toBe(true);
    }
    
    // 测试非视频格式
    expect(videoExtensions.test('image.jpg')).toBe(false);
    expect(videoExtensions.test('document.pdf')).toBe(false);
    expect(videoExtensions.test('audio.mp3')).toBe(false);
  });

  it('应该忽略大小写', () => {
    expect(videoExtensions.test('VIDEO.MP4')).toBe(true);
    expect(videoExtensions.test('video.AVI')).toBe(true);
    expect(videoExtensions.test('Video.Mkv')).toBe(true);
  });

  it('应该正确处理嵌套目录', () => {
    const folderPath = 'D:\\Videos';
    
    // 模拟递归读取
    const rootEntries = [
      { name: 'video1.mp4', isFile: true, isDirectory: false },
      { name: 'subfolder', isFile: false, isDirectory: true },
    ];
    
    const subEntries = [
      { name: 'video2.mp4', isFile: true, isDirectory: false },
      { name: 'deep', isFile: false, isDirectory: true },
    ];
    
    const deepEntries = [
      { name: 'video3.mp4', isFile: true, isDirectory: false },
    ];
    
    const videoFiles = [];
    
    // 模拟 scanDir 递归
    function processEntries(dirPath, entries) {
      for (const entry of entries) {
        const fullPath = dirPath + '\\' + entry.name;
        if (entry.isFile && videoExtensions.test(entry.name)) {
          videoFiles.push(fullPath);
        }
      }
    }
    
    processEntries(folderPath, rootEntries);
    processEntries(folderPath + '\\subfolder', subEntries);
    processEntries(folderPath + '\\subfolder\\deep', deepEntries);
    
    expect(videoFiles).toEqual([
      'D:\\Videos\\video1.mp4',
      'D:\\Videos\\subfolder\\video2.mp4',
      'D:\\Videos\\subfolder\\deep\\video3.mp4'
    ]);
  });

  it('应该处理空文件夹', () => {
    const mockEntries = [];
    const videoFiles = [];
    
    for (const entry of mockEntries) {
      if (entry.isFile && videoExtensions.test(entry.name)) {
        videoFiles.push(entry.name);
      }
    }
    
    expect(videoFiles).toEqual([]);
  });
});

describe('播放列表管理测试', () => {
  it('应该正确添加视频到播放列表', () => {
    let playlist = [];
    
    function addToPlaylist(files) {
      files.forEach(filePath => {
        const name = filePath.split(/[\\/]/).pop();
        if (!playlist.some(item => item.path === filePath)) {
          playlist.push({ path: filePath, name });
        }
      });
    }
    
    addToPlaylist(['D:\\Videos\\video1.mp4', 'D:\\Videos\\video2.mp4']);
    
    expect(playlist.length).toBe(2);
    expect(playlist[0].name).toBe('video1.mp4');
    expect(playlist[1].name).toBe('video2.mp4');
  });

  it('应该避免重复添加', () => {
    let playlist = [];
    
    function addToPlaylist(files) {
      files.forEach(filePath => {
        const name = filePath.split(/[\\/]/).pop();
        if (!playlist.some(item => item.path === filePath)) {
          playlist.push({ path: filePath, name });
        }
      });
    }
    
    addToPlaylist(['D:\\video1.mp4']);
    addToPlaylist(['D:\\video1.mp4']);
    addToPlaylist(['D:\\video2.mp4']);
    
    expect(playlist.length).toBe(2);
  });

  it('应该正确移除视频', () => {
    let playlist = [
      { path: 'D:\\video1.mp4', name: 'video1.mp4' },
      { path: 'D:\\video2.mp4', name: 'video2.mp4' },
      { path: 'D:\\video3.mp4', name: 'video3.mp4' }
    ];
    let currentIndex = 1;
    
    function removeFromPlaylist(index) {
      playlist.splice(index, 1);
      if (currentIndex === index) {
        currentIndex = Math.min(index, playlist.length - 1);
      } else if (currentIndex > index) {
        currentIndex--;
      }
    }
    
    removeFromPlaylist(1);
    
    expect(playlist.length).toBe(2);
    expect(playlist[0].name).toBe('video1.mp4');
    expect(playlist[1].name).toBe('video3.mp4');
    expect(currentIndex).toBe(1);
  });

  it('应该正确处理从文件夹添加的视频', () => {
    let playlist = [];
    
    function addToPlaylist(files) {
      files.forEach(filePath => {
        const name = filePath.split(/[\\/]/).pop();
        if (!playlist.some(item => item.path === filePath)) {
          playlist.push({ path: filePath, name });
        }
      });
    }
    
    // 模拟从文件夹读取的视频文件（Windows 路径）
    const folderFiles = [
      'D:\\Videos\\movie1.mp4',
      'D:\\Videos\\movie2.avi',
      'D:\\Videos\\Subfolder\\series.mkv'
    ];
    
    addToPlaylist(folderFiles);
    
    expect(playlist.length).toBe(3);
    expect(playlist[0].name).toBe('movie1.mp4');
    expect(playlist[1].name).toBe('movie2.avi');
    expect(playlist[2].name).toBe('series.mkv');
  });
});

describe('scanFolder 递归扫描测试', () => {
    const VIDEO_EXTENSIONS = /\.(mp4|webm|ogg|avi|mkv|mov|wmv|flv|m3u8)$/i;

    it('应该递归扫描文件夹并返回视频文件', async () => {
        const mockReadDir = vi.fn()
            .mockResolvedValueOnce([
                { name: 'video1.mp4', isFile: true, isDirectory: false },
                { name: 'subfolder', isFile: false, isDirectory: true },
                { name: 'image.jpg', isFile: true, isDirectory: false },
            ])
            .mockResolvedValueOnce([
                { name: 'video2.mkv', isFile: true, isDirectory: false },
            ]);

        const videoFiles = [];
        async function simulateScan(dirPath, readDirFn) {
            const entries = await readDirFn(dirPath);
            for (const entry of entries) {
                const fullPath = dirPath + '\\' + entry.name;
                if (entry.isDirectory) {
                    await simulateScan(fullPath, readDirFn);
                } else if (entry.isFile && VIDEO_EXTENSIONS.test(entry.name)) {
                    videoFiles.push(fullPath);
                }
            }
        }

        await simulateScan('D:\\Videos', mockReadDir);

        expect(videoFiles).toEqual([
            'D:\\Videos\\video1.mp4',
            'D:\\Videos\\subfolder\\video2.mkv'
        ]);
    });

    it('应该处理空文件夹', async () => {
        const mockReadDir = vi.fn().mockResolvedValue([]);
        const videoFiles = [];
        const entries = await mockReadDir('D:\\Empty');
        for (const entry of entries) {
            if (entry.isFile && VIDEO_EXTENSIONS.test(entry.name)) {
                videoFiles.push(entry.name);
            }
        }
        expect(videoFiles).toEqual([]);
    });

    it('应该忽略非视频文件', async () => {
        const mockReadDir = vi.fn().mockResolvedValue([
            { name: 'readme.txt', isFile: true, isDirectory: false },
            { name: 'photo.jpg', isFile: true, isDirectory: false },
            { name: 'video.mp4', isFile: true, isDirectory: false },
        ]);

        const videoFiles = [];
        const entries = await mockReadDir('D:\\Mixed');
        for (const entry of entries) {
            if (entry.isFile && VIDEO_EXTENSIONS.test(entry.name)) {
                videoFiles.push(entry.name);
            }
        }
        expect(videoFiles).toEqual(['video.mp4']);
    });

    it('应该支持 m3u8 格式', async () => {
        const mockReadDir = vi.fn().mockResolvedValue([
            { name: 'stream.m3u8', isFile: true, isDirectory: false },
            { name: 'video.mp4', isFile: true, isDirectory: false },
        ]);

        const videoFiles = [];
        const entries = await mockReadDir('D:\\HLS');
        for (const entry of entries) {
            if (entry.isFile && VIDEO_EXTENSIONS.test(entry.name)) {
                videoFiles.push(entry.name);
            }
        }
        expect(videoFiles).toEqual(['stream.m3u8', 'video.mp4']);
    });
});
