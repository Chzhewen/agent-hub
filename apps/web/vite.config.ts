import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 开发时页面在 5173，/api 代理到接口（8787）。构建后由平台服务在同一个端口提供。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
});
