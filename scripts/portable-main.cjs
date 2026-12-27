/** Windows 目录版入口。随构建产物复制到 resources/app，不依赖工作区或系统 Node。 */
'use strict';
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { startLocalServer, SERVER_HOST } = require('./server-host.js');
const { pickSelectedDirectory } = require('./window-security.js');
const { registerDesktopFileHandlers } = require('./desktop-file-bridge.js');
const { resolveDesktopLocaleContext } = require('./locale-config.js');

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

/** 解析便携版语言上下文：优先 exe 同级目录，兼容应用目录与 cwd。 */
function detectLocale(systemLocale) {
  return resolveDesktopLocaleContext({
    packaged: true,
    execPath: process.execPath,
    cwd: process.cwd(),
    appPath: app.getAppPath(),
    repoRoot: '',
    env: process.env,
    systemLocale,
  });
}

/** 应用就绪后只读取一次语言配置与语言包。 */
let locale;

/** 仅接受静态页面自身的回环 Host。 */
const page = http.createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1);
  const type = types[path.extname(file)];
  if (req.method !== 'GET' || `http://${req.headers.host}` !== origin || !type ||
      (file !== 'index.html' && file !== 'app-icon.svg' && !/^assets\/[\w.-]+\.(js|css|svg)$/.test(file))) {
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
  // 应用就绪后补上系统语言，用于未配置 locale.json 时的兜底文案。
  locale = detectLocale(app.getPreferredSystemLanguages()[0] ?? app.getLocale());
  await new Promise((resolve, reject) => {
    page.once('error', reject);
    page.listen(0, SERVER_HOST, resolve);
  });
  origin = `http://${SERVER_HOST}:${page.address().port}`;
  backend = startLocalServer({
    serverDir, entryPath: path.join(serverDir, 'dist', 'index.js'),
    nodePath: process.execPath, electronNode: true,
    env: {
      TAGHAVEN_CONFIG_DIR: path.join(app.getPath('userData'), 'config'),
      TAGHAVEN_TRUSTED_ORIGINS: origin,
      TAGHAVEN_LOCALE: locale.configured ?? '',
    },
  });
  await backend.waitUntilReady();
  if (closing) return;
  ipcMain.handle('app:get-server-port', (event) => trusted(event) ? String(backend.getAddress()?.port ?? '') : '');
  ipcMain.handle('app:get-locale', (event, request) => {
    if (!trusted(event)) return null;
    return request === 'packs' ? locale.packs : locale.effective;
  });
  ipcMain.handle('app:select-project-directory', async (event) => {
    if (!trusted(event)) return null;
    const result = await dialog.showOpenDialog(main, {
      title: locale.texts.selectDirectoryTitle, properties: ['openDirectory', 'createDirectory'],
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
    title: `${locale.texts.windowTitle} ${app.getVersion().includes('.') ? 'v' : ''}${app.getVersion()}`,
    width: 1360, height: 860, minWidth: 760, minHeight: 520,
    ...(process.platform === 'win32'
      ? { icon: path.join(process.resourcesPath, 'app', 'build', 'icon.ico') }
      : process.platform === 'darwin'
        ? { icon: path.join(process.resourcesPath, 'app', 'build', 'icon.png') }
        : process.platform === 'linux'
          ? { icon: path.join(process.resourcesPath, 'app', 'build', 'icon.png') }
          : {}),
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
  if (closed || !ownsInstance) return;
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
const ownsInstance = app.requestSingleInstanceLock();
app.on('second-instance', () => {
  if (closing || !main || main.isDestroyed()) return;
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
});
if (!ownsInstance) app.quit();
else app.whenReady().then(start).catch(() => {
  if (!closing) {
    if (!locale) {
      dialog.showErrorBox('TagHaven', '未找到有效语言包。请检查 languages/ 目录。\nNo valid language packs in languages/.');
      app.exit(1);
      return;
    }
    dialog.showErrorBox(locale.texts.startupFailedTitle, locale.texts.startupFailedMessage);
  }
  app.quit();
});
