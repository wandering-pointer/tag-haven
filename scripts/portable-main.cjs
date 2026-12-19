/** Windows 目录版入口。随构建产物复制到 resources/app，不依赖工作区或系统 Node。 */
'use strict';
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { startLocalServer, SERVER_HOST } = require('./server-host.js');
const { pickSelectedDirectory } = require('./window-security.js');
const { registerDesktopFileHandlers } = require('./desktop-file-bridge.js');

/** 只发布首页与构建后的静态资源，不对外提供任意路径读取。 */
const web = path.join(__dirname, 'web');
const serverDir = path.join(process.resourcesPath, 'server');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const policy = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; " +
  "connect-src http://127.0.0.1:*; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";
let backend;
let main;
let origin;
let closing = false;
let closed = false;

/** 仅接受静态页面自身的回环 Host。 */
const page = http.createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1);
  const type = types[path.extname(file)];
  if (req.method !== 'GET' || `http://${req.headers.host}` !== origin || !type ||
      (file !== 'index.html' && !/^assets\/[\w.-]+\.(js|css|svg)$/.test(file))) {
    res.writeHead(404).end();
    return;
  }
  fs.readFile(path.join(web, file), (error, bytes) => {
    if (error) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': `${type}; charset=utf-8`,
      'Content-Security-Policy': policy,
      'X-Content-Type-Options': 'nosniff',
    }).end(bytes);
  });
});

/** 限定为当前主窗口的可信主框架；选目录返回时再次确认。 */
function trusted(event) {
  return main && !main.isDestroyed() && event.sender === main.webContents &&
    event.senderFrame === event.sender.mainFrame && event.senderFrame.url === `${origin}/`;
}

/** 全局只保存最近记录，项目数据库由后端在用户选择的项目内建立。 */
async function start() {
  await new Promise((resolve, reject) => {
    page.once('error', reject);
    page.listen(0, SERVER_HOST, resolve);
  });
  origin = `http://${SERVER_HOST}:${page.address().port}`;
  backend = startLocalServer({
    serverDir, entryPath: path.join(serverDir, 'dist', 'index.js'),
    nodePath: process.execPath, electronNode: true,
    env: { TAGHAVEN_CONFIG_DIR: path.join(app.getPath('userData'), 'config'), TAGHAVEN_TRUSTED_ORIGINS: origin },
  });
  await backend.waitUntilReady();
  if (closing) return;
  ipcMain.handle('app:get-server-port', (event) => trusted(event) ? String(backend.getAddress()?.port ?? '') : '');
  ipcMain.handle('app:select-project-directory', async (event) => {
    if (!trusted(event)) return null;
    const result = await dialog.showOpenDialog(main, {
      title: '选择项目目录', properties: ['openDirectory', 'createDirectory'],
    });
    return trusted(event) ? pickSelectedDirectory(result.canceled, result.filePaths) : null;
  });
  // 复制与缩略图只接收文件标识，原件位置由后端子进程经私有 IPC 返回后再核验。
  registerDesktopFileHandlers(ipcMain, {
    isTrustedSender: trusted,
    resolveFile: (fileId) => backend.requestDesktopFile(fileId),
  });
  Menu.setApplicationMenu(null);
  main = new BrowserWindow({
    width: 1360, height: 860, minWidth: 760, minHeight: 520,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, spellcheck: false,
    },
  });
  main.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  main.webContents.on('will-navigate', (event) => event.preventDefault());
  await main.loadURL(origin);
}

/** 先停止页面，再通知后端释放项目写锁，最后退出。 */
app.on('before-quit', (event) => {
  if (closed) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  if (main && !main.isDestroyed()) main.destroy();
  page.close();
  page.closeAllConnections();
  Promise.resolve(backend?.stop()).finally(() => {
    closed = true;
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start).catch(() => {
  if (!closing) dialog.showErrorBox('启动失败', '请检查程序目录是否完整、用户数据目录是否可写。');
  app.quit();
});
