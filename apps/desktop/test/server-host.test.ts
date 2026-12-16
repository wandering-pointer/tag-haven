/**
 * 桌面开发态后端托管测试：验证端口就绪、健康检查、退出回收、启动失败与环境约定。
 * 不启动 Electron 窗口；直接调用 server-host 并使用真实构建产物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDesktopServerLauncher,
  isTrustedDevOrigin,
  normalizeDevServerUrl,
  resolveServerPaths,
  serverHostTesting,
  startLocalServer,
} from '../src/server-host';

/** 仓库内 desktop 目录（测试文件位于 apps/desktop/test） */
const DESKTOP_DIR = path.resolve(__dirname, '..');

/** 本机后端构建产物 */
const SERVER_PATHS = resolveServerPaths(DESKTOP_DIR);

test('页面地址归一：localhost 改写为 127.0.0.1，非法值回退默认', () => {
  assert.equal(normalizeDevServerUrl(undefined), 'http://127.0.0.1:5173');
  assert.equal(normalizeDevServerUrl(''), 'http://127.0.0.1:5173');
  assert.equal(normalizeDevServerUrl('http://localhost:5173'), 'http://127.0.0.1:5173');
  assert.equal(normalizeDevServerUrl('http://localhost:5173/'), 'http://127.0.0.1:5173');
  assert.equal(normalizeDevServerUrl('http://127.0.0.1:5174'), 'http://127.0.0.1:5174');
  assert.equal(normalizeDevServerUrl('http://[::1]:5173'), 'http://[::1]:5173');
  assert.equal(normalizeDevServerUrl('file:///tmp/index.html'), 'http://127.0.0.1:5173');
  assert.equal(normalizeDevServerUrl('not a url'), 'http://127.0.0.1:5173');
});

test('受信开发页面来源只接受同端口的回环页面', () => {
  const devUrl = 'http://127.0.0.1:5173';
  assert.equal(isTrustedDevOrigin('http://127.0.0.1:5173/', devUrl), true);
  // 页面来源统一为本项目加载的 127.0.0.1，localhost 不算同一来源
  assert.equal(isTrustedDevOrigin('http://localhost:5173/', devUrl), false);
  assert.equal(isTrustedDevOrigin('http://127.0.0.1:5174/', devUrl), false);
  assert.equal(isTrustedDevOrigin('http://localhost:5174/', devUrl), false);
  assert.equal(isTrustedDevOrigin('http://127.0.0.1:3000/api/health', devUrl), false);
  assert.equal(isTrustedDevOrigin('https://evil.example/', devUrl), false);
  assert.equal(isTrustedDevOrigin('about:blank', devUrl), false);
  assert.equal(isTrustedDevOrigin('', devUrl), false);
});

test('后端入口路径与可执行文件解析保持现有结构', () => {
  assert.equal(SERVER_PATHS.serverDir, path.join(DESKTOP_DIR, '..', 'server'));
  assert.equal(SERVER_PATHS.serverEntry, path.join(DESKTOP_DIR, '..', 'server', 'dist', 'index.js'));
  assert.equal(existsSync(SERVER_PATHS.serverEntry), true, '测试前需先构建后端');

  const env = serverHostTesting.buildServerEnv('C:/x/electron.exe', { EXTRA_FLAG: '1' });
  assert.equal(env.APP_MODE, 'electron');
  assert.equal(env.PORT, '0');
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.EXTRA_FLAG, '1');
  // 项目配置只从父进程环境继承，不额外注入
  assert.equal(env.TAGHAVEN_PROJECT_TOKEN, process.env.TAGHAVEN_PROJECT_TOKEN);

  const withNode = serverHostTesting.buildServerEnv('C:/node/node.exe');
  assert.equal(withNode.ELECTRON_RUN_AS_NODE, undefined);
});

test('开发态启动后可拿到随机端口、健康检查通过，退出后端口释放', async () => {
  const server = createDesktopServerLauncher(DESKTOP_DIR);
  let origin = '';
  try {
    assert.equal(server.getAddress(), null, '就绪前不应暴露地址');
    const address = await server.waitUntilReady();
    origin = address.origin;
    assert.equal(address.host, '127.0.0.1');
    assert.ok(Number.isInteger(address.port) && address.port > 0 && address.port <= 65535);
    assert.equal(address.origin, `http://127.0.0.1:${address.port}`);
    assert.notEqual(address.port, 3000, '桌面开发态应使用随机端口');
    assert.equal(server.getAddress()?.port, address.port);
    assert.equal(server.isRunning(), true);

    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as { status: string; app: string };
    assert.equal(body.status, 'ok');
    assert.equal(body.app, 'TagHaven');

    // 密钥不经 IPC，后端仍从自身环境变量读取：本测试未配置时不接受项目请求。
    const project = await fetch(`${origin}/api/project/state`);
    assert.equal(project.status, 503);
    const projectBody = (await project.json()) as { message: string };
    assert.match(projectBody.message, /项目服务未就绪/);
  } finally {
    await server.stop();
  }
  assert.equal(server.getAddress(), null);
  assert.equal(server.isRunning(), false);
  await assert.rejects(fetch(`${origin}/api/health`), /fetch failed/);
});

test('重复停止幂等，二次停止不会挂起', async () => {
  const server = createDesktopServerLauncher(DESKTOP_DIR);
  await server.waitUntilReady();
  await server.stop();
  await server.stop();
  assert.equal(server.isRunning(), false);
});

test('后端入口不存在时创建启动器立即抛出中文错误', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-'));
  try {
    // 若把临时目录当作 apps/desktop，则 apps/server 不存在
    const fakeDesktop = path.join(tempDir, 'apps', 'desktop');
    assert.throws(() => createDesktopServerLauncher(fakeDesktop), /中文|构建|未找到/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('子进程提前退出时就绪等待失败，接口结束并清理', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-'));
  try {
    const entry = path.join(tempDir, 'crash.js');
    writeFileSync(entry, 'process.exit(7);\n', 'utf8');
    const server = startLocalServer({
      entryPath: entry,
      serverDir: tempDir,
      nodePath: process.execPath,
      readyTimeoutMs: 5_000,
    });
    await assert.rejects(server.waitUntilReady(), /本地后端启动失败/);
    assert.equal(server.getAddress(), null);
    assert.equal(server.isRunning(), false);
    await server.stop();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('启动超时时会结束子进程且不暴露地址', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-'));
  try {
    const entry = path.join(tempDir, 'idle.js');
    writeFileSync(entry, 'setInterval(() => {}, 1000);\n', 'utf8');
    const server = startLocalServer({
      entryPath: entry,
      serverDir: tempDir,
      nodePath: process.execPath,
      readyTimeoutMs: 300,
    });
    await assert.rejects(server.waitUntilReady(), /超时/);
    assert.equal(server.getAddress(), null);
    await server.stop();
    assert.equal(server.isRunning(), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
