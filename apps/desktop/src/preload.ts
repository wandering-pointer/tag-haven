import { contextBridge, ipcRenderer } from 'electron';

// 沙箱预加载不能 require 本地模块，通道名在此内联并与主进程保持一致。
/** 查询本机后端端口；返回纯十进制端口字符串，未就绪时为空字符串。 */
const GET_SERVER_PORT_CHANNEL = 'app:get-server-port';

/** 打开系统目录选择框；返回绝对路径字符串，取消或不可用时为 null。 */
const SELECT_PROJECT_DIRECTORY_CHANNEL = 'app:select-project-directory';

/** 复制项目原件为 Windows 文件对象；返回是否成功。 */
const COPY_FILE_CHANNEL = 'app:copy-file';

/** 读取或生成项目原件缩略图；返回 PNG data URL，失败时为 null。 */
const THUMBNAIL_CHANNEL = 'app:thumbnail';

/** 读取主进程按配置与系统首选语言解析的界面语言。 */
const GET_LOCALE_CHANNEL = 'app:get-locale';

// 只暴露受限能力：查询本机后端端口、读取语言配置、选择项目目录、复制原件与读取缩略图。
// 端口为纯十进制字符串（未就绪、已退出、打包态或来源不可信时为空字符串）；
// 语言为桌面端生效值，来源不可信时为 null；
// 选目录返回绝对路径（取消、不可用或来源不可信时为 null）；
// 复制与缩略图只接收后端文件标识，不接收路径，失败分别返回 false 与 null；
// 密钥与任意文件访问不经 IPC 传递。
contextBridge.exposeInMainWorld('tagHaven', {
  getServerPort: (): Promise<string> => ipcRenderer.invoke(GET_SERVER_PORT_CHANNEL),
  getLocale: (): Promise<string | null> => ipcRenderer.invoke(GET_LOCALE_CHANNEL),
  /** 只读启动快照，不接受页面指定的磁盘路径。 */
  getLanguagePacks: (): Promise<unknown> => ipcRenderer.invoke(GET_LOCALE_CHANNEL, 'packs'),
  selectProjectDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke(SELECT_PROJECT_DIRECTORY_CHANNEL),
  copyFile: (fileId: string): Promise<boolean> => ipcRenderer.invoke(COPY_FILE_CHANNEL, fileId),
  thumbnail: (fileId: string): Promise<string | null> =>
    ipcRenderer.invoke(THUMBNAIL_CHANNEL, fileId),
});
