/** 从仓库版本和标准语言包组装可直接加载的 Manifest V3 扩展。 */
import fs from 'node:fs/promises';

/** 固定扩展标识使用的公开密钥，私钥不随项目分发。 */
const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjgaPPDiJU4JRXItrPP6X0/hXDSMAv+kpsJiuIuzMnz/IeTaMFi4Xv7u+Ll07VyAn4adjw1rd35Nf/d37K4B8lUrjgnBwi0NvK8oPY7XFAQXCHEepn3tRIH9LQpKu/WnedJfkDGBtWKd65U3lNW+VEmIKxyETz1mU5zJHID0jQPzUt92gZwhglyKoUMNXzZEN1/FUzx/+cMq+Cb+5D+tmvcOCVX2+g1YO00G979jccpAUG2I4BVnl617F1mE8h1H8cPUUzCIXbUYKLFcRgWCrw7QOMjZmmTXlo2q4Or6it2Uze4r6u0hxhbXh1tEUu0O3zgunyU5b+BjSvEm3TpZOLQIDAQAB';
const output = 'extension/dist';
const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'));
await fs.mkdir(output, { recursive: true });
// 沿用工作台的主题、控件和品牌图标。
await fs.copyFile('apps/web/src/styles/theme.css', output + '/theme.css');
await fs.copyFile('apps/web/public/app-icon.png', output + '/app-icon.png');
for (const file of ['worker.js', 'popup.html', 'popup.js']) {
  await fs.copyFile('extension/' + file, output + '/' + file);
}
for (const [locale, folder] of [['zh-CN', 'zh_CN'], ['en-US', 'en']]) {
  const { messages } = JSON.parse(await fs.readFile('languages/' + locale + '.json', 'utf8'));
  const entries = Object.entries(messages).filter(([key]) => key.startsWith('capture.'))
    .map(([key, message]) => [key.slice('capture.'.length), { message }]);
  const dir = output + '/_locales/' + folder;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(dir + '/messages.json', JSON.stringify(Object.fromEntries(entries), null, 2));
}
await fs.writeFile(output + '/manifest.json', JSON.stringify({
  manifest_version: 3, name: 'TagHaven', version, key: KEY, default_locale: 'en',
  description: '__MSG_title__', minimum_chrome_version: '123',
  permissions: ['contextMenus', 'storage', 'alarms'],
  host_permissions: ['https://*/*', 'http://*/*'],
  background: { service_worker: 'worker.js', type: 'module' },
  icons: { 128: 'app-icon.png' },
  action: { default_popup: 'popup.html', default_icon: 'app-icon.png' },
}, null, 2));
