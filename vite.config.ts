import { defineConfig } from 'vite';

export default defineConfig({
  // 相对路径产物：无论部署在 user.github.io 根目录还是 /<repo>/ 子路径都能直接工作，
  // 无需为 GitHub Pages 单独配置 base。
  base: './',
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 900,
  },
});
