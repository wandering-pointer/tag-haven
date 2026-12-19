/** 只存本机打开记录。列表读取不探测历史路径，避免启动时访问离线磁盘。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isUsableProjectRoot } from '../middleware/project-auth.js';

/** 首页最多保留的目录数量。 */
const LIMIT = 12;
export interface RecentProject {
  name: string;
  root: string;
  openedAt: string;
}

/** 同项目的副本可能拥有相同 UUID，故按实际路径去重。 */
export class RecentProjects {
  private queue: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(directory: string) {
    this.file = path.join(directory, 'recent-projects.json');
  }

  async list(): Promise<RecentProject[]> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!Array.isArray(raw)) return [];
      return raw.filter((item) => item && typeof item.name === 'string' &&
        isUsableProjectRoot(item.root) && typeof item.openedAt === 'string' &&
        Number.isFinite(Date.parse(item.openedAt))).slice(0, LIMIT)
        .map(({ name, root, openedAt }) => ({ name, root, openedAt }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return [];
      throw error;
    }
  }

  /** 不给名称时只移除入口，绝不修改项目目录或其内容。 */
  update(root: string, name?: string): Promise<RecentProject[]> {
    const run = this.queue.then(async () => {
      const directory = path.dirname(this.file);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const records = (await this.list()).filter((item) => item.root !== root);
      if (name !== undefined) records.unshift({ root, name, openedAt: new Date().toISOString() });
      const next = records.slice(0, LIMIT);
      const temp = `${this.file}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
      try {
        await fs.rename(temp, this.file);
      } finally {
        await fs.rm(temp, { force: true });
      }
      return next;
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}
