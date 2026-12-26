import type { MaintenanceProgress } from '@tag-haven/shared';

/** 扫描或校验期间收到终止请求，不属于文件访问失败。 */
export class MaintenanceStopped extends Error {
  readonly statusCode = 409;
}

/** 只在当前请求期间保存。终止请求不会中断原子替换或索引事务。 */
export class MaintenanceTask {
  readonly progress: MaintenanceProgress = { phase: 'queued', done: 0, total: 0, stopping: false };

  /** 无写入的准备阶段可直接退出。 */
  checkpoint(phase: 'scanning' | 'checking', done: number, total = 0): void {
    if (this.progress.stopping) {
      throw new MaintenanceStopped('操作已终止，未写入新文件');
    }
    Object.assign(this.progress, { phase, done, total });
  }

  /** 进入不可打断的索引同步阶段。 */
  indexing(): void {
    this.progress.phase = 'indexing';
  }
}
