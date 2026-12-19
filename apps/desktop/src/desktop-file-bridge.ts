/**
 * Electron 主进程的桌面原件桥接：把受限 IPC 请求接到桌面文件服务，
 * 仅使用可信窗口校验、Electron 剪贴板与 nativeImage 的系统缩略图能力。
 * 渲染进程只传文件标识；原件路径由后端子进程经私有 IPC 返回并在主进程内核验。
 */
import { nativeImage } from 'electron';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  DesktopFileService,
  type ThumbnailImageLike,
} from './desktop-files';
import type { DesktopFileRef } from './server-host';
import { writeWindowsFileClipboard } from './windows-clipboard';

/** 受限 IPC 通道：复制项目原件为 Windows 文件对象；与 preload 内联常量保持一致。 */
export const COPY_FILE_CHANNEL = 'app:copy-file';

/** 受限 IPC 通道：读取或生成原件缩略图；与 preload 内联常量保持一致。 */
export const THUMBNAIL_CHANNEL = 'app:thumbnail';

/** Electron 与系统能力组成的依赖；测试不加载本模块，核心逻辑在 desktop-files 中验证。 */
export interface ElectronDesktopFileDeps {
  /** 校验 IPC 调用来源：必须是主窗口主框架且页面来源可信。 */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /** 经后端子进程解析原件位置。 */
  resolveFile: (fileId: string) => Promise<DesktopFileRef | null>;
}

/** 创建使用 Electron 剪贴板与系统缩略图提供器的桌面文件服务。 */
export function createElectronDesktopFileService(
  resolveFile: ElectronDesktopFileDeps['resolveFile'],
): DesktopFileService {
  return new DesktopFileService({
    resolveFile,
    writeFileClipboard: (absolutePath) => {
      // 经系统 PowerShell 调用 SetFileDropList 写入真正的 CF_HDROP 文件对象，不写路径文本。
      return writeWindowsFileClipboard(absolutePath);
    },
    createThumbnail: async (absolutePath, size) => {
      // createThumbnailFromPath 仅支持 Windows 与 macOS，由系统解码图片与已注册解码器的视频。
      if (process.platform !== 'win32' && process.platform !== 'darwin') return null;
      const image = await nativeImage.createThumbnailFromPath(absolutePath, size);
      return image as unknown as ThumbnailImageLike;
    },
    onError: (action, fileId) => {
      // 只记录动作与文件标识，不记录原件路径。
      console.error(`桌面文件操作失败：${action}（${fileId}）`);
    },
  });
}

/** 向受限 IPC 注册复制与缩略图通道；来源不可信、参数非法或服务异常一律按失败返回。 */
export function registerDesktopFileHandlers(
  target: Pick<IpcMain, 'handle'>,
  deps: ElectronDesktopFileDeps,
): void {
  const service = createElectronDesktopFileService(deps.resolveFile);

  target.handle(COPY_FILE_CHANNEL, async (event, fileId: unknown): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) return false;
    try {
      return await service.copyFile(fileId);
    } catch {
      return false;
    }
  });

  target.handle(THUMBNAIL_CHANNEL, async (event, fileId: unknown): Promise<string | null> => {
    if (!deps.isTrustedSender(event)) return null;
    try {
      return await service.thumbnail(fileId);
    } catch {
      return null;
    }
  });
}
