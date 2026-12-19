/** 在目录层完成身份校验、获取写锁后，才允许打开项目本地的派生索引。 */
import { PrismaClient } from '@prisma/client';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_CONFIG_DIRECTORY, PROJECT_INDEX_FILE, INDEX_FILES } from '../lib/project-path.js';

/** 源码开发态和编译后的入口都使用构建时由迁移创建的空白库。 */
const template = fileURLToPath(new URL('../../dist/seed.db', import.meta.url));

/** 不覆盖已有文件；遇到孤立日志时保留现场，不混入新索引。 */
export async function openProjectDatabase(root: string) {
  const directory = path.join(root, PROJECT_CONFIG_DIRECTORY);
  const filename = path.join(directory, PROJECT_INDEX_FILE);
  const entries = await fs.readdir(directory);
  const created = !entries.includes(PROJECT_INDEX_FILE);
  if (created) {
    if (entries.some((entry) => INDEX_FILES.includes(entry))) {
      throw Object.assign(new Error('索引缺失但仍存在数据库日志，请核对项目备份'), { statusCode: 409 });
    }
    await fs.copyFile(template, filename, fs.constants.COPYFILE_EXCL);
  }
  const prisma = new PrismaClient({ datasourceUrl: `file:${filename.split(path.sep).join('/')}` });
  return { prisma, created };
}
