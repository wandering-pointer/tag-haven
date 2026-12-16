/**
 * TagHaven 共享类型、常量与查询语言工具。
 * 供前后端共用，不依赖运行环境、数据库或文件系统。
 */
export const APP_NAME = 'TagHaven';

export interface HealthInfo {
  status: 'ok';
  app: string;
  version: string;
}

export * from './query.js';
