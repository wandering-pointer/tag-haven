/** 托管后端可能使用动态端口，只接受端口数字，地址始终为回环。 */
const t = chrome.i18n.getMessage;
/** 成功提示展示时长，点击其他位置也可直接关闭。 */
const RECEIPT_MS = 4000;
// 扩展独立于工作台运行，按系统外观切换同一套主题变量。
document.documentElement.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches);
const destination = await chrome.runtime.sendMessage('receipt').catch(() => null);
if (destination) {
  document.querySelector('#saved').textContent = t('saved');
  document.querySelector('#destination').textContent = destination;
  const receipt = document.querySelector('#receipt');
  receipt.style.setProperty('--duration', RECEIPT_MS + 'ms');
  receipt.hidden = false;
  setTimeout(() => window.close(), RECEIPT_MS);
} else {
  document.querySelector('main').hidden = false;
  const input = document.querySelector('input');
  const status = document.querySelector('output');
  document.querySelector('label').textContent = t('port');
  document.querySelector('button').textContent = t('refresh');
  const { port = 3000, message } = await chrome.storage.local.get(['port', 'message']);
  input.value = port;
  status.textContent = message || '';
  document.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    await chrome.storage.local.set({ port: input.valueAsNumber });
    status.textContent = await chrome.runtime.sendMessage('refresh');
  };
}
