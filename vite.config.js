import { defineConfig } from 'vite';
import { resolve } from 'path';
import solidPlugin from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solidPlugin()],
  root: resolve(__dirname, 'src'),
  build: {
    outDir: resolve(__dirname, 'src-tauri/dist'),
    emptyOutDir: true,
    sourcemap: true,
  },
  css: {
    preprocessorOptions: {
      less: {
        javascriptEnabled: true,
      }
    }
  },
  server: {
    port: 50001,
    strictPort: true,
  },
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['**/*.test.js'],
  }
});
