/** 真实项目采集，验证边界、配置持久化与元数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { registerProjectRoutes } from '../src/routes/project.js';
import { CAPTURE_ORIGIN, TARGETS_URL, SAVE_URL } from '../src/middleware/local-boundary.js';

test('仅固定扩展可向当前已授权目录保存图片', async (t) => {
  const temp = fileURLToPath(new URL('../../../.temp/', import.meta.url));
  await fs.mkdir(temp, { recursive: true });
  const base = await fs.mkdtemp(path.join(temp, 'capture-'));
  const projectRoot = path.join(base, 'project');
  const { app } = await createApp({
    globalDirectory: base, projectRoot, registerProjectRoutes, logger: false,
  });
  t.after(async () => {
    await app.close();
    await fs.rm(base, { force: true, recursive: true });
  });
  const client = { host: '127.0.0.1', 'x-taghaven-client': '1' };
  const plugin = { host: client.host, origin: CAPTURE_ORIGIN, 'sec-fetch-site': 'cross-site' };
  const url = '/api/capture/settings';
  const settings = async () => (await app.inject({ url, headers: client })).json();
  const targets = () => app.inject({ url: TARGETS_URL, method: 'POST', headers: plugin });
  assert.equal((await targets()).statusCode, 403);
  assert.equal((await app.inject({ url, headers: { ...client, ...plugin } })).statusCode, 403);
  assert.equal((await app.inject({ url: TARGETS_URL, method: 'POST', headers: client })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/project/initialize', method: 'POST',
    headers: client, payload: { name: '图集' } })).statusCode, 200);
  await fs.mkdir(path.join(projectRoot, 'files', '参考'));
  const state = () => app.inject({ url: '/api/project/state', headers: client });
  await state();
  const before = await settings();
  assert.equal(before.enabled, false);
  assert.deepEqual(before.directories, ['', '参考']);
  const update = (token: string, enabled: boolean, paths: string[]) =>
    app.inject({ method: 'PUT', url, headers: client, payload: { token, enabled, paths } });
  assert.equal((await update(before.token, true, ['../'])).statusCode, 400);
  assert.equal((await update(before.token, true, ['参考'])).statusCode, 200);
  const { token, paths } = (await targets()).json();
  assert.deepEqual(paths, ['参考']);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const save = (directory: string, payload = png) => app.inject({
    url: SAVE_URL, method: 'POST', payload, headers: {
      ...plugin, 'content-type': 'application/octet-stream',
      'x-taghaven-capture': encodeURIComponent(JSON.stringify({
        token, directory, tags: ['风景'], note: '蓝天',
      })),
    },
  });
  assert.equal((await save('')).statusCode, 403);
  assert.equal((await save('参考', Buffer.from('text'))).statusCode, 415);
  const result = await save('参考');
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(await fs.readFile(path.join(projectRoot, 'files', '参考', result.json().name)), png);
  const [file] = (await state()).json().files;
  assert.deepEqual(file.tags, ['风景']);
  assert.equal(file.note, '蓝天');
  await app.inject({ url: '/api/project/close', method: 'POST', headers: client });
  assert.equal((await targets()).statusCode, 409);
  await state();
  assert.deepEqual((await targets()).json().paths, paths);
  assert.equal((await save('参考')).statusCode, 403);
  await update((await settings()).token, false, paths);
  assert.equal((await targets()).statusCode, 403);
});

/** 跨重启保留多项目授权。后台写入不能改变前台项目或留下写锁。 */
test('首页和其他项目前台均能保存到常驻项目，撤销后旧菜单失效', async (t) => {
  const temp = fileURLToPath(new URL('../../../.temp/', import.meta.url));
  await fs.mkdir(temp, { recursive: true });
  const base = await fs.mkdtemp(path.join(temp, 'capture-resident-'));
  const options = { globalDirectory: base, projectRoot: null, registerProjectRoutes, logger: false };
  let { app } = await createApp(options);
  t.after(async () => {
    await app.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const headers = { host: '127.0.0.1', 'x-taghaven-client': '1' };
  const plugin = { host: headers.host, origin: CAPTURE_ORIGIN };
  const url = '/api/capture/settings';
  const settings = async () => (await app.inject({ url, headers })).json();
  const update = async (change: object) => {
    const state = await settings();
    const response = await app.inject({
      method: 'PUT', url, headers, payload: { ...state, enabled: true, ...change },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const targets = async () => (await app.inject({
    url: TARGETS_URL, method: 'POST', headers: plugin,
  })).json().projects;
  const roots = ['甲', '乙', '丙'].map((name) => path.join(base, name));
  const open = async (root: string) => {
    const response = await app.inject({
      url: '/api/project/initialize', method: 'POST', payload: { name: path.basename(root) },
      headers: { ...headers, 'x-taghaven-root': encodeURIComponent(root) },
    });
    assert.equal(response.statusCode, 200, response.body);
  };
  for (const root of roots.slice(0, 2)) {
    await open(root);
    assert.equal((await update({ resident: true, paths: [''] })).resident, true);
  }
  await app.close();
  app = (await createApp(options)).app;
  const home = await settings();
  assert.equal(home.name, undefined);
  assert.equal(home.others.length, 2);
  const projects = await targets();
  assert.deepEqual(projects.map((item: { name: string }) => item.name), ['甲', '乙']);
  assert.ok(!JSON.stringify(projects).includes('capture-resident-'));
  const save = (token: string) => app.inject({
    url: SAVE_URL, method: 'POST', headers: {
      ...plugin, 'content-type': 'application/octet-stream',
      'x-taghaven-capture': encodeURIComponent(JSON.stringify({ token, directory: '' })),
    },
    payload: Buffer.from('89504e470d0a1a0a', 'hex'),
  });
  const first = await save(projects[0].token);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await settings()).name, undefined);
  await open(roots[2]);
  const second = await save(projects[1].token);
  assert.equal(second.statusCode, 200, second.body);
  assert.equal((await settings()).name, '丙');
  for (const root of roots.slice(0, 2)) {
    assert.equal((await fs.readdir(path.join(root, 'files'))).length, 1);
    await assert.rejects(fs.stat(path.join(root, 'config', 'project.lock')), { code: 'ENOENT' });
  }
  assert.equal((await fs.readdir(path.join(roots[2], 'files'))).length, 0);
  await update({ revokeId: home.others[0].id });
  assert.equal((await save(projects[0].token)).statusCode, 403);
  assert.ok(!(await targets()).some((item: { name: string }) => item.name === '甲'));
  // 同一路径换成另一个已有项目时，不能把原授权带过去。
  const remaining = (await targets()).find((item: { name: string }) => item.name === '乙');
  await fs.rename(roots[1], path.join(base, 'original'));
  await fs.rename(roots[0], roots[1]);
  assert.equal((await save(remaining.token)).statusCode, 409);
  assert.equal((await fs.readdir(path.join(roots[1], 'files'))).length, 1);
  await update({ enabled: false });
  assert.equal((await save(remaining.token)).statusCode, 403);
});
