/** 插件授权仅保存在本机。项目副本按根目录与项目标识共同区分。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { isUsableProjectRoot } from '../middleware/project-auth.js';

/** 常驻授权只由已打开项目产生。插件只获得随机标识和显示名。 */
export interface ResidentProject {
  id: string;
  root: string;
  projectId: string;
  name: string;
}

/** 区分不同目录下的同标识副本，以及原路径被替换的项目。 */
export function captureKey(root: string, projectId: string): string {
  return JSON.stringify([root, projectId]);
}

/** 每个项目独立保存已启用的相对目录。 */
export interface CaptureSettings {
  enabled: boolean;
  revision: string;
  residents: ResidentProject[];
  desktopPort?: number;
  projects: Record<string, string[]>;
}

/** 由项目队列串行调用，缺省关闭，写入时原子替换。 */
export class CaptureStore {
  private readonly file: string;

  constructor(directory: string) {
    this.file = path.join(directory, 'capture.json');
  }

  async read(): Promise<CaptureSettings> {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      // 旧配置未开启任何常驻项目。
      if (data.residents === undefined) data.residents = [];
      if (!Array.isArray(data.residents) || !data.residents.every((item: ResidentProject) =>
        item && isUsableProjectRoot(item.root) && typeof item.projectId === 'string' &&
        typeof item.name === 'string' && typeof item.id === 'string')) {
        throw new Error('常驻项目配置无效');
      }
      if (typeof data.enabled !== 'boolean' || typeof data.revision !== 'string' ||
        !data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects) ||
        !Object.values(data.projects).every((paths) =>
          Array.isArray(paths) && paths.every((item) => typeof item === 'string'))) {
        throw new Error('插件配置无效');
      }
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { enabled: false, revision: '', projects: {}, residents: [] };
    }
  }

  async save(settings: CaptureSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    settings.revision = randomUUID();
    const temp = this.file + '.' + settings.revision + '.tmp';
    await fs.writeFile(temp, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
    try {
      await fs.rename(temp, this.file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
}
