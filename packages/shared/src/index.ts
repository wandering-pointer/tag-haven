/**
 * TagHaven 共享类型、常量与查询语言工具。
 * 供前后端共用，不依赖运行环境、数据库或文件系统。
 */
export const APP_NAME = 'TagHaven';

/** 搜图分片格式或缩图含义不兼容时递增。仅调整排名时保持原版本。 */
export const IMAGE_INDEX_VERSION = 1;

/** 只将常见文档与媒体交给系统关联程序，不开放脚本、快捷方式和宏文档。 */
const SYSTEM_OPEN_EXTENSIONS = new Set([
  'txt', 'md', 'log', 'csv', 'pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp',
  'png', 'apng', 'jpg', 'jpeg', 'jpe', 'jfif', 'gif', 'webp', 'bmp', 'avif', 'ico',
  'tif', 'tiff', 'heic', 'heif', 'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus',
  'mp4', 'm4v', 'mkv', 'avi', 'mov', 'webm', 'wmv', 'mpeg', 'mpg',
]);

/** 界面与服务共用末尾扩展名规则；服务只检查核验后的项目相对路径。 */
export function canOpenDocument(relativePath: string): boolean {
  const name = relativePath.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && !name.includes(':') && SYSTEM_OPEN_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export interface HealthInfo {
  status: 'ok';
  app: string;
  version: string;
}

export * from './query.js';

/** 本机维护任务的当前阶段和计数，扫描时总数未知。 */
export interface MaintenanceProgress {
  phase: 'queued' | 'scanning' | 'checking' | 'writing' | 'indexing';
  done: number;
  total: number;
  stopping: boolean;
}
