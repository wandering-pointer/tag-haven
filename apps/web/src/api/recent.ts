/** 最近项目只保存本机入口，不包含任何标签或业务数据。 */
import { requestApi, withProjectClient } from './client';

export interface RecentProject {
  root: string;
  name: string;
  openedAt: string;
}

/** 删除请求只修改全局记录，绝不删除磁盘项目。 */
export async function recentProjects(forget?: string): Promise<RecentProject[]> {
  const response = await requestApi<RecentProject[]>(withProjectClient({
    url: '/recent-projects',
    method: forget === undefined ? 'GET' : 'DELETE',
    data: forget === undefined ? undefined : { root: forget },
  }));
  return response.data;
}

/** 确认服务端已断开数据库并释放项目锁后再返回首页。 */
export async function closeProjectDirectory(root: string): Promise<void> {
  await requestApi(withProjectClient({ url: '/project/close', method: 'POST' }, root));
}
