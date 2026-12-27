/** 仅响应图片右键操作。后台取图不携带站点凭据，后端不访问网页地址。 */
const t = chrome.i18n.getMessage;
/** 与图片预览的上限一致。 */
const MAX_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 25000;
const SYNC_ALARM = 'sync';
const MENU = 'capture';

/** 禁止本机服务重定向上传请求。 */
async function request(port, action, options = {}) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/capture/' + action, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS), ...options,
  });
  if (!response.ok) throw new Error('本机请求失败');
  return response.json();
}

/** 大图按流限制大小，不能依赖响应中的长度声明。 */
async function download(src) {
  const url = new URL(src);
  if (!['http:', 'https:', 'data:'].includes(url.protocol)) throw new Error('不支持该图片地址');
  const response = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok || !response.body) throw new Error('图片下载失败');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error('图片过大');
    }
    chunks.push(value);
  }
  return new Blob(chunks, { type: 'application/octet-stream' });
}

/** 每个菜单项绑定项目授权令牌和目录，兼容只返回活动项目的服务。 */
function menuItems(data) {
  if (!data) return [];
  const projects = data.projects ?? [data];
  return projects.flatMap(({ name, token, paths }) => {
    const duplicate = projects.some((item) => item.name === name && item.token !== token);
    const label = duplicate ? name + ' · ' + token.slice(0, 6) : name;
    return paths.map((directory, index) => ({
      id: token + ':' + index, token, directory,
      title: label + ' / ' + (directory || t('root')),
    }));
  });
}

/** 只在授权或连接状态变化时重建菜单。菜单标识绑定授权版本。 */
async function refresh(force = false) {
  const { port = 3000, menu } = await chrome.storage.local.get(['port', 'menu']);
  const data = await request(port, 'targets').catch(() => null);
  const items = menuItems(data);
  const message = !data ? t('offline') : !items.length ? t('none') :
    t('ready') + ' ' + items.length;
  const next = { port, items, message };
  if (!force && JSON.stringify(next) === JSON.stringify(menu)) return message;
  await chrome.contextMenus.removeAll();
  const contexts = ['image'];
  chrome.contextMenus.create({
    id: MENU, contexts, title: items.length ? t('menu') : 'TagHaven · ' + message,
  });
  for (const item of items) {
    chrome.contextMenus.create({
      parentId: MENU, contexts, id: item.id, title: item.title.replaceAll('%s', '％s'),
    });
  }
  await chrome.storage.local.set({ menu: next, message });
  return message;
}

/** 串行刷新，避免自动同步覆盖手动连接。 */
let pending = Promise.resolve();
function sync(force) {
  pending = pending.then(() => refresh(force)).catch(() => t('offline'));
  return pending;
}

/** 每次点击只提交一次，不自动重试写入。 */
async function save(info) {
  const { menu, port = 3000 } = await chrome.storage.local.get(['menu', 'port']);
  const item = menu?.items?.find(({ id }) => id === info.menuItemId);
  if (menu?.port !== port || !item || !info.srcUrl) throw new Error('菜单已失效');
  // 端口可能已被其他实例复用，先确认当前授权再传输图片。
  const current = menuItems(await request(port, 'targets'));
  if (!current.some(({ token, directory }) =>
    token === item.token && directory === item.directory)) throw new Error('目录已停用');
  const body = await download(info.srcUrl);
  const target = { token: item.token, directory: item.directory };
  await request(port, 'save', {
    body, headers: { 'x-taghaven-capture': encodeURIComponent(JSON.stringify(target)) },
  });
  return item.title;
}

/** 自动弹窗只取一次本次保存位置，手动打开仍显示连接设置。 */
let receipt;
/** 弹窗加载与后台调用的完成顺序不固定，短暂保留未领取的结果。 */
const RECEIPT_TIMEOUT_MS = 2000;

/** 在发起保存的标签页仍活跃时显示提示，不打断其他页面。 */
async function showReceipt(tab, destination) {
  if (!tab?.id || !chrome.action.openPopup) return;
  const currentTab = await chrome.tabs.get(tab.id);
  if (!currentTab.active || currentTab.windowId !== tab.windowId) return;
  const pendingReceipt = { destination };
  receipt = pendingReceipt;
  try {
    await chrome.action.openPopup({ windowId: tab.windowId });
  } catch (error) {
    if (receipt === pendingReceipt) receipt = undefined;
    throw error;
  }
  setTimeout(() => {
    if (receipt === pendingReceipt) receipt = undefined;
  }, RECEIPT_TIMEOUT_MS);
}

/** 工具栏徽标与弹窗显示最近一次保存结果。 */
async function report(success) {
  const message = t(success ? 'saved' : 'failed');
  await chrome.storage.local.set({ message });
  await chrome.action.setBadgeBackgroundColor({ color: success ? '#176554' : '#b73737' });
  await chrome.action.setBadgeText({ text: success ? '✓' : '!' });
  await chrome.action.setTitle({ title: 'TagHaven · ' + message });
}

/** 启动时恢复同步，离线菜单点击后可立即重连。 */
function start() {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 1 });
  void sync(true);
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener(() => void sync(false));
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message === 'receipt') {
    reply(receipt?.destination ?? null);
    receipt = undefined;
    return;
  }
  if (message !== 'refresh') return;
  sync(true).then(reply);
  return true;
});
/** 处理图片菜单点击并反馈结果。 */
async function onClick(info, tab) {
  if (info.menuItemId === MENU) return sync(true);
  let destination;
  try {
    destination = await save(info);
  } catch {
    await sync(false);
    return report(false);
  }
  // 已经落盘，浏览器拒绝自动弹窗时仍保留成功徽标。
  await report(true);
  await showReceipt(tab, destination).catch(() => {
    console.warn('无法打开保存提示，已在工具栏显示结果');
  });
}
chrome.contextMenus.onClicked.addListener(onClick);
