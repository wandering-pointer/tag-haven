import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import Components from 'unplugin-vue-components/vite';
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers';

import { APP_VERSION } from './src/version';

export default defineConfig({
  plugins: [
    vue(),
    // 语言包加载完成前，浏览器和桌面窗口也保留构建版本。
    {
      name: 'tag-haven-title',
      transformIndexHtml: (html) => html.replace('<title>TagHaven</title>', `<title>TagHaven ${APP_VERSION}</title>`),
    },
    // 构建期按需引入 Element Plus 组件，禁止全量注册与整包样式。
    Components({ resolvers: [ElementPlusResolver()], dts: false }),
  ],
  server: {
    // 只监听回环地址：Electron 开发态与本机浏览器都以 http://127.0.0.1 访问，
    // 与后端固定的 127.0.0.1 监听地址保持一致，避免 localhost 与 127.0.0.1 的来源混淆。
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
});
