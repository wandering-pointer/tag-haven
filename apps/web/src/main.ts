import { createApp } from 'vue';
import axios from 'axios';
import App from './App.vue';
import { initI18n } from './i18n';

/** 开发态向 Vite 取源文件地址；生产态只读构建清单与独立 JSON。 */
async function loadWebPacks(): Promise<unknown[]> {
  if (import.meta.env.DEV) {
    const sources = import.meta.glob<string>('../../../languages/*.json', { query: '?raw', import: 'default' });
    return Promise.all(Object.entries(sources).map(async ([path, load]) => {
      try {
        const pack = JSON.parse((await load()).replace(/^\uFEFF/, ''));
        return path.endsWith(`/${pack.locale}.json`) ? pack : null;
      } catch {
        return null;
      }
    }));
  }
  const paths = (await axios.get<string[]>('./language-files.json', { timeout: 3000 })).data
    .filter(file => /^[\w-]+\.json$/.test(file)).map(file => `./languages/${file}`);
  return Promise.all(paths.map(async url => {
    try {
      const { data } = await axios.get(url, { timeout: 3000 });
      return url.endsWith(`/${data?.locale}.json`) ? data : null;
    } catch {
      return null;
    }
  }));
}

// 没有有效包时不挂载应用，也不启动项目请求。
void initI18n(loadWebPacks).then(() => createApp(App).mount('#app'), () => {
  document.body.textContent = '未找到有效语言包。请检查 languages/ 目录。 No valid language packs in languages/.';
});
