/** 从仓库迁移生成空白索引模板，绝不使用开发库或任何用户项目。 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';

/** 服务端生产包随 dist 分发同一份迁移后的模板。 */
const server = fileURLToPath(new URL('../apps/server/', import.meta.url));
const temp = fileURLToPath(new URL('../.temp/', import.meta.url));
const resolve = createRequire(path.join(server, 'package.json'));
const cli = path.join(path.dirname(resolve.resolve('prisma/package.json')), resolve('prisma/package.json').bin.prisma);
await fs.mkdir(temp, { recursive: true });
const dir = await fs.mkdtemp(path.join(temp, 'index-template-'));
const database = path.join(dir, 'seed.db');
try {
  // Windows 上 Prisma 迁移可能无法直接打开不存在的 SQLite 文件。
  await fs.writeFile(database, '', { flag: 'wx' });
  const result = spawnSync(process.execPath, [cli, 'migrate', 'deploy'], {
    cwd: server, stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: `file:${database.replaceAll('\\', '/')}` },
  });
  if (result.status !== 0) throw new Error('生成空白索引模板失败');
  await fs.mkdir(path.join(server, 'dist'), { recursive: true });
  await fs.copyFile(database, path.join(server, 'dist', 'seed.db'));
} finally {
  if (path.dirname(dir) === path.resolve(temp) && path.basename(dir).startsWith('index-template-')) {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
