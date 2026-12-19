/** 不注入测试 Prisma：验证真实项目本地库、历史隔离与跨机器复制。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { registerProjectRoutes } from '../src/routes/project.js';

/** 每台模拟机器只提供全局配置目录，业务存储来自所选根。 */
async function machine(globalDirectory: string) {
  const { app } = await createApp({ globalDirectory, projectRoot: null, registerProjectRoutes, logger: false });
  async function request(url: string, root?: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await app.inject({
      url: `/api/${url}`, method: method as 'GET' | 'POST' | 'DELETE',
      headers: { host: '127.0.0.1', 'x-taghaven-client': '1',
        ...(root ? { 'x-taghaven-root': encodeURIComponent(root) } : {}) },
      payload: body,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  return { app, request };
}

test('复制整个项目后无需全局配置，副本独立、缺库重建、最近记录可移除', async (t) => {
  const temp = fileURLToPath(new URL('../../../.temp/', import.meta.url));
  await fs.mkdir(temp, { recursive: true });
  const base = await fs.mkdtemp(path.join(temp, 'portable-project-'));
  const first = await machine(path.join(base, 'user-a'));
  const second = await machine(path.join(base, 'user-b'));
  t.after(async () => {
    await first.app.close();
    await second.app.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const original = path.join(base, '原 项目');
  const copy = path.join(base, '新机器 #副本');
  const index = (root: string) => path.join(root, 'config', 'index.db');
  const history = 'recent-projects';
  const denied = await first.app.inject({ url: '/api/recent-projects', headers: { host: '127.0.0.1' } });
  assert.equal(denied.statusCode, 403);
  await first.request('project/state', original);
  assert.deepEqual(await first.request(history), []);
  await first.request('project/initialize', original, { name: '旅行' });
  await first.request('project/tags', original, { name: '预设', expectedRevision: 1 });
  await fs.writeFile(path.join(original, 'files', '出行.txt'), '记事');
  const { file } = await first.request('project/adopt', original, {
    relativePath: '出行.txt', confirm: true, tags: ['风景'],
  });
  await first.request('project/close', original, {});
  assert.ok((await fs.stat(index(original))).size > 0);
  await assert.rejects(fs.stat(path.join(original, 'config', 'project.lock')), { code: 'ENOENT' });
  await fs.cp(original, copy, { recursive: true });
  await fs.rmdir(path.join(copy, 'config', 'recovery'));
  assert.deepEqual(await second.request(history), []);
  const opened = await second.request('project/state', copy);
  assert.equal(opened.indexReady, true);
  assert.equal(opened.manifest.tags[0].name, '预设');
  assert.deepEqual(opened.files[0].tags, ['风景']);
  await second.request(`project/files/${file.fileId}/tags`, copy, {
    expectedFileRevision: 1, expectedManifestRevision: 2, tags: ['副本'],
  });
  assert.deepEqual((await second.request('project/state', original)).files[0].tags, ['风景']);
  await fs.unlink(index(copy));
  const rebuilt = await second.request('project/state', copy);
  assert.equal(rebuilt.indexReady, true);
  assert.equal((await second.request('project/query', copy, { query: { kind: 'tag', value: '副本' } })).total, 1);
  const records = await second.request(history);
  assert.deepEqual(records.map((item: { root: string }) => item.root), [copy, original]);
  assert.deepEqual(Object.keys(records[0]).sort(), ['name', 'openedAt', 'root']);
  assert.equal((await second.request(history, undefined, { root: copy }, 'DELETE')).length, 1);
  assert.ok((await fs.stat(index(copy))).isFile());
  assert.deepEqual(await fs.readdir(path.join(base, 'user-b')), ['recent-projects.json']);
  await second.request('project/close', copy, {});
  await fs.link(index(copy), path.join(base, 'link.db'));
  const unsafe = await second.app.inject({ url: '/api/project/state', headers: {
    host: '127.0.0.1', 'x-taghaven-client': '1', 'x-taghaven-root': encodeURIComponent(copy),
  } });
  assert.equal(unsafe.statusCode, 409);
});
