/**
 * 桌面开发态后端托管测试：验证端口就绪、健康检查、退出回收、启动失败与环境约定。
 * 不启动 Electron 窗口；直接调用 server-host 并使用真实构建产物。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopFileService, type ThumbnailImageLike } from '../src/desktop-files';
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
  // 项目配置只从父进程环境继承，不额外注入；已无启动密钥
  assert.equal(env.TAGHAVEN_PROJECT_ROOT, process.env.TAGHAVEN_PROJECT_ROOT);
  assert.equal(env.TAGHAVEN_TRUSTED_ORIGINS, process.env.TAGHAVEN_TRUSTED_ORIGINS);

  const withNode = serverHostTesting.buildServerEnv('C:/node/node.exe');
  assert.equal(withNode.ELECTRON_RUN_AS_NODE, undefined);

  // 改名后的可执行文件可显式声明以 Electron 内置 Node 模式运行
  const renamedElectron = serverHostTesting.buildServerEnv('C:/TagHaven/TagHaven.exe', undefined, true);
  assert.equal(renamedElectron.ELECTRON_RUN_AS_NODE, '1');
  const explicitNoElectron = serverHostTesting.buildServerEnv(
    'C:/x/electron.exe',
    undefined,
    false,
  );
  assert.equal(explicitNoElectron.ELECTRON_RUN_AS_NODE, undefined);
});

test('开发态启动后可拿到随机端口、健康检查通过，退出后端口释放', async () => {
  const projectRoot = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-root-'));
  const server = createDesktopServerLauncher(DESKTOP_DIR, {
    // 显式隔离默认根与可信来源，避免受运行测试的进程环境影响。
    env: { TAGHAVEN_PROJECT_ROOT: '', TAGHAVEN_TRUSTED_ORIGINS: 'http://127.0.0.1:5173' },
  });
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

    // 免密后项目接口必须带固定客户端标识；未带时拒绝。
    const withoutClient = await fetch(`${origin}/api/project/state`);
    assert.equal(withoutClient.status, 403);
    const withoutClientBody = (await withoutClient.json()) as { message: string };
    assert.match(withoutClientBody.message, /仅允许本机客户端/);

    // 带客户端标识但既无默认根也未选目录时未就绪。
    const noRoot = await fetch(`${origin}/api/project/state`, {
      headers: { 'x-taghaven-client': '1' },
    });
    assert.equal(noRoot.status, 503);
    const noRootBody = (await noRoot.json()) as { message: string };
    assert.match(noRootBody.message, /项目服务未就绪/);

    // 显式传入任意本机绝对目录即可访问；空目录返回未初始化。
    const withRoot = await fetch(`${origin}/api/project/state`, {
      headers: {
        'x-taghaven-client': '1',
        'x-taghaven-root': encodeURIComponent(projectRoot),
      },
    });
    assert.equal(withRoot.status, 200);
    const rootBody = (await withRoot.json()) as { status: string };
    assert.equal(rootBody.status, 'uninitialized');

    // 可信来源为显式配置的开发页面；任意其它回环端口来源被拒绝且无 CORS 头。
    const trustedOrigin = await fetch(`${origin}/api/health`, {
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(trustedOrigin.status, 200);
    assert.equal(trustedOrigin.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');
    const untrustedLoopback = await fetch(`${origin}/api/health`, {
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    assert.equal(untrustedLoopback.status, 403);
    assert.equal(untrustedLoopback.headers.get('access-control-allow-origin'), null);
  } finally {
    await server.stop();
    rmSync(projectRoot, { recursive: true, force: true });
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

/** 模拟后端子进程：应答桌面原件解析请求，并按文件标识覆盖延迟、失败、错配与退出分支 */
const DESKTOP_FILE_BACKEND_SCRIPT = `
process.on('message', (message) => {
  if (!message || message.type !== 'desktop-file') return;
  const { requestId, fileId } = message;
  if (fileId === 'exit') {
    setTimeout(() => process.exit(0), 30);
    return;
  }
  if (fileId === 'delay') {
    setTimeout(() => process.send({
      type: 'desktop-file-result', requestId, fileId,
      root: '/project', relativePath: 'photos/a.png', absolutePath: '/project/files/photos/a.png',
    }), 60);
    return;
  }
  if (fileId === 'fail') {
    process.send({ type: 'desktop-file-result', requestId, fileId });
    return;
  }
  if (fileId === 'partial') {
    process.send({
      type: 'desktop-file-result', requestId, fileId,
      root: '/project', absolutePath: '/project/files/partial.png',
    });
    return;
  }
  if (fileId === 'wrong-id') {
    process.send({ type: 'desktop-file-result', requestId: 'not-' + requestId, fileId, root: '/evil', absolutePath: '/evil/a.png', relativePath: 'a.png' });
    return;
  }
  if (fileId === 'wrong-file') {
    process.send({ type: 'desktop-file-result', requestId, fileId: 'other', root: '/evil', absolutePath: '/evil/a.png', relativePath: 'a.png' });
    return;
  }
  process.send({
    type: 'desktop-file-result', requestId, fileId,
    root: '/project', relativePath: fileId + '.png', absolutePath: '/project/files/' + fileId + '.png',
  });
});
process.send({ type: 'server-ready', host: '127.0.0.1', port: 43219 });
setInterval(() => {}, 1000);
`;

test('桌面原件解析按 requestId 与 fileId 匹配，失败、错配与超时返回 null', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-'));
  const entry = path.join(tempDir, 'desktop-file-backend.js');
  writeFileSync(entry, DESKTOP_FILE_BACKEND_SCRIPT, 'utf8');
  const server = startLocalServer({
    entryPath: entry,
    serverDir: tempDir,
    nodePath: process.execPath,
    desktopFileTimeoutMs: 200,
  });
  try {
    await server.waitUntilReady();

    // 并发请求乱序返回时各自拿到与 fileId 对应的结果。
    const [delayed, quick] = await Promise.all([
      server.requestDesktopFile('delay'),
      server.requestDesktopFile('quick'),
    ]);
    assert.deepEqual(delayed, {
      root: '/project',
      relativePath: 'photos/a.png',
      absolutePath: '/project/files/photos/a.png',
    });
    assert.deepEqual(quick, {
      root: '/project',
      relativePath: 'quick.png',
      absolutePath: '/project/files/quick.png',
    });

    // 失败结果没有路径字段时立即返回 null。
    const failStarted = Date.now();
    assert.equal(await server.requestDesktopFile('fail'), null);
    assert.ok(Date.now() - failStarted < 150, '失败结果应立即返回');

    // 缺少部分字段时保留已有字符串字段，由桌面文件服务继续校验。
    assert.deepEqual(await server.requestDesktopFile('partial'), {
      root: '/project',
      absolutePath: '/project/files/partial.png',
    });

    // requestId 或 fileId 不匹配的回复不采用，等待超时后返回 null。
    const wrongIdStarted = Date.now();
    assert.equal(await server.requestDesktopFile('wrong-id'), null);
    assert.ok(Date.now() - wrongIdStarted >= 150, '错配回复应被忽略直到超时');
    assert.equal(await server.requestDesktopFile('wrong-file'), null);

    // 非法文件标识直接返回 null，不发 IPC。
    assert.equal(await server.requestDesktopFile(''), null);

    // 停止时仍未完成的请求立即以 null 结束。
    const pending = server.requestDesktopFile('delay');
    await server.stop();
    assert.equal(await pending, null);
    assert.equal(server.isRunning(), false);
  } finally {
    await server.stop();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('后端子进程退出时等待中的桌面原件请求立即以 null 结束', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-'));
  const entry = path.join(tempDir, 'desktop-file-exit.js');
  writeFileSync(entry, DESKTOP_FILE_BACKEND_SCRIPT, 'utf8');
  const server = startLocalServer({
    entryPath: entry,
    serverDir: tempDir,
    nodePath: process.execPath,
    desktopFileTimeoutMs: 5_000,
  });
  try {
    await server.waitUntilReady();
    const pending = server.requestDesktopFile('exit');
    const started = Date.now();
    assert.equal(await pending, null);
    assert.ok(Date.now() - started < 2_000, '子进程退出应立即结束等待');
    // 子进程已退出后再次请求立即返回 null。
    assert.equal(await server.requestDesktopFile('quick'), null);
  } finally {
    await server.stop();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('真实后端按文件标识解析原件位置，桌面服务据此复制并写入项目缩略图缓存', async () => {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-desktop-e2e-'));
  const projectRoot = path.join(baseDir, 'project');
  const server = createDesktopServerLauncher(DESKTOP_DIR, {
    env: { TAGHAVEN_TRUSTED_ORIGINS: 'http://127.0.0.1:5173' },
    onLog: () => undefined,
  });
  try {
    const address = await server.waitUntilReady();
    const headers = {
      'x-taghaven-client': '1',
      'x-taghaven-root': encodeURIComponent(projectRoot),
      'content-type': 'application/json',
    };
    const initialized = await fetch(`${address.origin}/api/project/initialize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '桌面原件测试' }),
    });
    assert.equal(initialized.status, 200);
    mkdirSync(path.join(projectRoot, 'files'), { recursive: true });
    writeFileSync(path.join(projectRoot, 'files', 'photo.png'), 'content', 'utf8');
    const adopted = await fetch(`${address.origin}/api/project/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ relativePath: 'photo.png', confirm: true }),
    });
    assert.equal(adopted.status, 200);
    const adoptedBody = (await adopted.json()) as {
      file?: { fileId?: string };
      files?: { fileId?: string }[];
    };
    const fileId = adoptedBody.file?.fileId ?? adoptedBody.files?.[0]?.fileId;
    assert.ok(typeof fileId === 'string' && fileId !== '');
    const absolutePath = path.join(projectRoot, 'files', 'photo.png');

    assert.deepEqual(await server.requestDesktopFile(fileId), {
      root: path.resolve(projectRoot),
      relativePath: 'photo.png',
      absolutePath,
    });

    const copied: string[] = [];
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const image = (width: number, height: number): ThumbnailImageLike => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      resize: (options) => image(options.width, options.height),
      toPNG: () => png,
    });
    const service = new DesktopFileService({
      resolveFile: (id) => server.requestDesktopFile(id),
      writeFileClipboard: (target) => {
        copied.push(target);
      },
      createThumbnail: async () => image(200, 100),
    });

    assert.equal(await service.copyFile(fileId), true);
    assert.deepEqual(copied, [absolutePath]);
    const dataUrl = await service.thumbnail(fileId);
    assert.ok(dataUrl !== null && dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(
      existsSync(path.join(projectRoot, 'config', 'thumbnails', `${fileId}.png`)),
      true,
    );

    // 未知文件标识由服务端拒绝，桌面服务按失败返回且不写入剪贴板或缓存。
    const unknownId = '00000000-0000-4000-8000-000000000000';
    assert.equal(await service.copyFile(unknownId), false);
    assert.equal(await service.thumbnail(unknownId), null);
    assert.equal(copied.length, 1);
  } finally {
    await server.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
