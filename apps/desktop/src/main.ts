import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import {
  createDesktopServerLauncher,
  isTrustedDevOrigin,
  normalizeDevServerUrl,
  SERVER_HOST,
  type ManagedServer,
} from './server-host';

const APP_NAME = 'TagHaven';

let mainWindow: BrowserWindow | null = null;

/** 开发态启动的本地后端；打包态始终为 null */
let managedServer: ManagedServer | null = null;

/** 开发态页面来源，localhost 统一归一为 127.0.0.1 */
let devPageUrl = normalizeDevServerUrl(process.env.VITE_DEV_SERVER_URL);

/** 是否已进入退出回收流程，避免 before-quit 重复拦截 */
let quitting = false;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: `${APP_NAME} 文件标签工作台`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (!app.isPackaged) {
    void mainWindow.loadURL(devPageUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../../web/dist/index.html'));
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

/** 注册受限端口查询：只接受主窗口主框架且来源为可信开发页面 */
function registerIpcHandlers(): void {
  ipcMain.handle('app:get-server-port', (event): string => {
    if (app.isPackaged) return '';
    if (!mainWindow || event.sender !== mainWindow.webContents) return '';
    const frame = event.senderFrame;
    // 只允许主窗口的主框架查询，子框架与其它窗口一律返回空串。
    if (!frame || frame !== event.sender.mainFrame) return '';
    if (!isTrustedDevOrigin(frame.url, devPageUrl)) return '';
    return currentServerPort();
  });
}

/** 开发态启动本地后端并等待就绪；失败时记录日志并保持空端口，不阻止窗口打开 */
async function startDevServer(): Promise<void> {
  if (app.isPackaged) return;
  const desktopDir = path.join(__dirname, '..');
  try {
    const server = createDesktopServerLauncher(desktopDir, {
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

app.whenReady().then(async () => {
  // 先启动并等待后端就绪，再创建窗口与注册 IPC，页面首次加载时端口已可用。
  await startDevServer();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

registerShutdown();

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
