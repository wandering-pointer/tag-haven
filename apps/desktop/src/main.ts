import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {
  createDesktopServerLauncher,
  normalizeDevServerUrl,
  SERVER_HOST,
  type ManagedServer,
} from './server-host';
import { registerDesktopFileHandlers } from './desktop-file-bridge';
import { isTrustedPageUrl, pickSelectedDirectory, type TrustedPageOptions } from './window-security';
import {
  resolveDesktopLocaleContext,
  type DesktopLocaleContext,
} from './locale-config';

/** 受限 IPC 通道：查询本机后端端口；与 preload 内联常量保持一致。 */
const GET_SERVER_PORT_CHANNEL = 'app:get-server-port';

/** 受限 IPC 通道：选择项目目录；与 preload 内联常量保持一致。 */
const SELECT_PROJECT_DIRECTORY_CHANNEL = 'app:select-project-directory';

/** 受限 IPC 通道：读取执行目录语言配置；与 preload 内联常量保持一致。 */
const GET_LOCALE_CHANNEL = 'app:get-locale';

let mainWindow: BrowserWindow | null = null;

/** 开发态启动的本地后端；打包态始终为 null */
let managedServer: ManagedServer | null = null;

/** 应用就绪后解析出的界面语言上下文；窗口标题、IPC 与后端环境变量共用 */
let localeContext: DesktopLocaleContext | null = null;

/** 开发态页面来源，localhost 统一归一为 127.0.0.1 */
let devPageUrl = normalizeDevServerUrl(process.env.VITE_DEV_SERVER_URL);

/** 是否已进入退出回收流程，避免 before-quit 重复拦截 */
let quitting = false;

/** 打包态加载的本地页面文件绝对路径 */
function packagedPagePath(): string {
  return path.join(__dirname, '../../web/dist/index.html');
}

/** 当前窗口的可信页面配置：开发态信任 devPageUrl 同源，打包态信任加载的本地文件 */
function trustedPageOptions(): TrustedPageOptions {
  return {
    packaged: app.isPackaged,
    devPageUrl,
    packagedPagePath: packagedPagePath(),
  };
}

/** 解析桌面语言上下文：打包态取可执行文件同级目录，开发态兼容应用目录、cwd 与仓库根 */
function detectLocaleContext(): DesktopLocaleContext {
  return resolveDesktopLocaleContext({
    packaged: app.isPackaged,
    execPath: process.execPath,
    cwd: process.cwd(),
    appPath: app.getAppPath(),
    repoRoot: path.resolve(__dirname, '../../..'),
    env: process.env,
    systemLocale: app.getPreferredSystemLanguages()[0] ?? app.getLocale(),
  });
}

/** 取得当前语言上下文；在 app 就绪前按无系统语言兜底解析，避免访问未就绪的 Electron API */
function currentLocaleContext(): DesktopLocaleContext {
  if (localeContext === null) {
    localeContext = resolveDesktopLocaleContext({
      packaged: app.isPackaged,
      execPath: process.execPath,
      cwd: process.cwd(),
      appPath: '',
      repoRoot: '',
      env: process.env,
      systemLocale: null,
    });
  }
  return localeContext;
}

function createWindow(): void {
  // 打包态使用随包构建标记，开发态直接使用仓库根清单。
  const version: string = app.isPackaged
    ? readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim()
    : require('../../../package.json').version;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: `${currentLocaleContext().texts.windowTitle} ${version.includes('.') ? 'v' : ''}${version}`,
    ...(app.isPackaged
      ? {
          icon: path.join(
            app.getAppPath(),
            'build',
            process.platform === 'win32' ? 'icon.ico' : 'icon.png',
          ),
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 关闭 Chromium 拼写与语法检查，输入框不再出现红色波浪线。
      spellcheck: false,
    },
  });

  if (!app.isPackaged) {
    void mainWindow.loadURL(devPageUrl);
  } else {
    void mainWindow.loadFile(packagedPagePath());
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/** 当前可用的本机后端端口；未就绪、已退出或打包态返回空字符串 */
function currentServerPort(): string {
  if (app.isPackaged || !managedServer) return '';
  const address = managedServer.getAddress();
  return address ? String(address.port) : '';
}

/**
 * 校验 IPC 调用来源：必须是主窗口主框架，且页面来源为可信页面。
 * 子框架、其它窗口与不可信来源一律拒绝。
 */
function isTrustedIpcSender(event: Electron.IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return false;
  return isTrustedPageUrl(frame.url, trustedPageOptions());
}

/**
 * 注册受限 IPC：只向主窗口主框架且可信来源提供端口查询、语言配置、目录选择、
 * 原件复制与缩略图；复制和缩略图只接收文件标识，原件位置由后端子进程解析。
 */
function registerIpcHandlers(): void {
  ipcMain.handle(GET_SERVER_PORT_CHANNEL, (event): string => {
    if (app.isPackaged) return '';
    if (!isTrustedIpcSender(event)) return '';
    return currentServerPort();
  });

  ipcMain.handle(GET_LOCALE_CHANNEL, (event, request?: unknown) => {
    if (!isTrustedIpcSender(event)) return null;
    if (request === 'packs') return currentLocaleContext().packs;
    return currentLocaleContext().effective;
  });

  ipcMain.handle(SELECT_PROJECT_DIRECTORY_CHANNEL, async (event): Promise<string | null> => {
    if (!isTrustedIpcSender(event) || !mainWindow || mainWindow.isDestroyed()) return null;
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: currentLocaleContext().texts.selectDirectoryTitle,
        properties: ['openDirectory'],
      });
      return pickSelectedDirectory(result.canceled, result.filePaths);
    } catch {
      // 选择框不可用时不暴露任何路径细节，按未选择处理。
      console.error('打开目录选择框失败');
      return null;
    }
  });

  registerDesktopFileHandlers(ipcMain, {
    isTrustedSender: isTrustedIpcSender,
    resolveFile: (fileId) => managedServer?.requestDesktopFile(fileId) ?? Promise.resolve(null),
  });
}

/** 开发态启动本地后端并等待就绪；失败时记录日志并保持空端口，不阻止窗口打开 */
async function startDevServer(): Promise<void> {
  if (app.isPackaged) return;
  const desktopDir = path.join(__dirname, '..');
  try {
    const server = createDesktopServerLauncher(desktopDir, {
      // 只把开发页面来源作为可信跨域来源传给后端，并把已解析的语言配置交给后端。
      env: {
        TAGHAVEN_TRUSTED_ORIGINS: new URL(devPageUrl).origin,
        TAGHAVEN_LOCALE: currentLocaleContext().configured ?? '',
      },
      onLog: (source, text) => {
        process.stdout.write(`[后端${source === 'stderr' ? '错误' : '输出'}] ${text}`);
      },
    });
    managedServer = server;
    const address = await server.waitUntilReady();
    console.log(`本机后端已就绪：${SERVER_HOST}:${address.port}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`本机后端启动失败：${message}`);
  }
}

/** 退出前回收后端子进程 */
function registerShutdown(): void {
  app.on('before-quit', (event) => {
    if (quitting || !managedServer) return;
    event.preventDefault();
    quitting = true;
    const server = managedServer;
    void server
      .stop()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`回收本机后端失败：${message}`);
      })
      .finally(() => {
        managedServer = null;
        app.quit();
      });
  });
}

/** 重复启动时只唤回原窗口，不再启动第二个后端。 */
function focusMainWindow(): void {
  if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function start(): Promise<void> {
  // 先解析语言配置，后续窗口标题、目录选择框与托管后端环境变量都使用同一结果。
  try {
    localeContext = detectLocaleContext();
  } catch {
    dialog.showErrorBox('TagHaven', '未找到有效语言包。请检查 languages/ 目录。\nNo valid language packs in languages/.');
    app.exit(1);
    return;
  }
  // 先启动并等待后端就绪，再创建窗口与注册 IPC，页面首次加载时端口已可用。
  await startDevServer();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusMainWindow);
  registerShutdown();
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  void app.whenReady().then(start);
}
