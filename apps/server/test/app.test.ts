/**
 * 本机服务会话与路由边界测试：验证回环 Host/来源校验、可信来源白名单、
 * 免密项目请求头与按请求根目录、错误处理、服务切换队列与装配契约。
 * 通过 Fastify inject 模拟请求，不启动端口；不连接真实数据库，使用可注入的占位 Prisma。
 */
import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import {
  createApp,
  isUsableProjectRoot,
  PROJECT_ROUTE_PREFIX,
  type RegisterProjectRoutes,
} from '../src/app.js';
import {
  DEFAULT_TRUSTED_ORIGINS,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isLoopbackOrigin,
  isTrustedOrigin,
  normalizeTrustedOrigins,
} from '../src/middleware/local-boundary.js';
import {
  PROJECT_CLIENT_HEADER,
  PROJECT_CLIENT_HEADER_VALUE,
  PROJECT_ROOT_HEADER,
  getRequestProjectRoot,
  hasProjectClientHeader,
  resolveProjectRootHeader,
} from '../src/middleware/project-auth.js';
import {
  ProjectServicePool,
  projectRootKey,
  type ManagedProjectService,
} from '../src/routes/project.js';

/** 测试用默认项目根目录（按本机平台的绝对路径，指向占位目录，不实际访问磁盘） */
const TEST_ROOT =
  process.platform === 'win32' ? 'C:\\tag-haven-test-project' : '/tmp/tag-haven-test-project';

/** 测试用另一个项目根目录 */
const OTHER_ROOT =
  process.platform === 'win32' ? 'D:\\tag-haven-other-project' : '/var/tmp/tag-haven-other-project';

/** 项目请求的固定客户端标识头 */
const CLIENT_HEADERS = { [PROJECT_CLIENT_HEADER]: PROJECT_CLIENT_HEADER_VALUE };

/** 构造带编码根目录头的请求头 */
function rootHeaders(root: string, base: Record<string, string> = CLIENT_HEADERS): Record<string, string> {
  return { ...base, [PROJECT_ROOT_HEADER]: encodeURIComponent(root) };
}

/** 假 Prisma：只实现占位接口用到的 appMeta.upsert */
function createFakePrisma(): PrismaClient {
  const fake = {
    appMeta: {
      upsert: async () => ({
        id: 'default',
        schemaVersion: 1,
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
        updatedAt: new Date('2024-01-01T00:00:00.000Z'),
      }),
    },
  };
  return fake as unknown as PrismaClient;
}

/** 发起一次本机合法请求（默认带回环 Host 与地址） */
async function injectLocal(
  app: FastifyInstance,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
    url: string;
    headers?: Record<string, string>;
    remoteAddress?: string;
    payload?: string;
  },
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: options.method ?? 'GET',
    url: options.url,
    headers: { host: '127.0.0.1:3000', ...options.headers },
    remoteAddress: options.remoteAddress ?? '127.0.0.1',
    payload: options.payload,
  });
}

/** 解析响应体中的 JSON 字段 */
function bodyOf(response: LightMyRequestResponse): { statusCode: number; message: string } {
  return JSON.parse(response.body) as { statusCode: number; message: string };
}

/** 断言响应为统一的中文错误形状 */
function expectErrorResponse(response: LightMyRequestResponse, statusCode: number): string {
  assert.equal(response.statusCode, statusCode, `响应体：${response.body}`);
  const body = bodyOf(response);
  assert.equal(body.statusCode, statusCode);
  assert.match(body.message, /[\u4e00-\u9fff]/);
  return body.message;
}

test('健康检查与占位接口保持可用且不要求项目请求头', async () => {
  const { app, projectRoot, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    logger: false,
  });
  try {
    assert.equal(projectRoot, TEST_ROOT);
    assert.equal(projectReady, false);
    const health = await injectLocal(app, { url: '/api/health' });
    assert.equal(health.statusCode, 200);
    const healthBody = health.json() as { status: string; app: string; version: string };
    assert.equal(healthBody.status, 'ok');
    assert.equal(healthBody.app, 'TagHaven');
    const rootPackage = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    assert.equal(healthBody.version, rootPackage.version);

    const placeholder = await injectLocal(app, { url: '/api/placeholder' });
    assert.equal(placeholder.statusCode, 200);
    const placeholderBody = placeholder.json() as { message: string; appMeta: { id: string } };
    assert.equal(placeholderBody.message, 'TagHaven server is ready.');
    assert.equal(placeholderBody.appMeta.id, 'default');
  } finally {
    await app.close();
  }
});

test('健康检查带安全响应头，跨域只放行显式可信来源而非全部回环端口', async () => {
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    logger: false,
  });
  try {
    const trusted = await injectLocal(app, {
      url: '/api/health',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(trusted.statusCode, 200);
    assert.equal(trusted.headers['x-content-type-options'], 'nosniff');
    assert.equal(trusted.headers['x-frame-options'], 'DENY');
    assert.equal(trusted.headers['referrer-policy'], 'no-referrer');
    assert.equal(trusted.headers['cache-control'], 'no-store');
    assert.equal(trusted.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');

    // 任意其它回环端口不是可信来源：拒绝且不返回 CORS 允许头
    const otherLoopback = await injectLocal(app, {
      url: '/api/health',
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    expectErrorResponse(otherLoopback, 403);
    assert.equal(otherLoopback.headers['access-control-allow-origin'], undefined);
  } finally {
    await app.close();
  }

  // 显式可信来源列表只信任列出的来源
  const configured = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    trustedOrigins: ['http://127.0.0.1:61234'],
    logger: false,
  });
  try {
    const allowed = await injectLocal(configured.app, {
      url: '/api/health',
      headers: { origin: 'http://127.0.0.1:61234' },
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://127.0.0.1:61234');

    const defaultOrigin = await injectLocal(configured.app, {
      url: '/api/health',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    expectErrorResponse(defaultOrigin, 403);
    assert.equal(defaultOrigin.headers['access-control-allow-origin'], undefined);

    const preflight = await injectLocal(configured.app, {
      method: 'OPTIONS',
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: {
        origin: 'http://127.0.0.1:61234',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-taghaven-client,x-taghaven-root',
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://127.0.0.1:61234');
    assert.match(String(preflight.headers['access-control-allow-headers']), /x-taghaven-client/i);
    assert.match(String(preflight.headers['access-control-allow-headers']), /x-taghaven-root/i);
  } finally {
    await configured.app.close();
  }
});

test('非回环对端、Host、来源与跨站标记均被拒绝', async () => {
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    logger: false,
  });
  try {
    const remote = await injectLocal(app, { url: '/api/health', remoteAddress: '192.168.1.20' });
    expectErrorResponse(remote, 403);

    const host = await injectLocal(app, {
      url: '/api/health',
      headers: { host: 'example.com' },
    });
    expectErrorResponse(host, 403);

    const origin = await injectLocal(app, {
      url: '/api/health',
      headers: { origin: 'https://evil.example' },
    });
    expectErrorResponse(origin, 403);
    assert.equal(origin.headers['access-control-allow-origin'], undefined);

    const fetchSite = await injectLocal(app, {
      url: '/api/health',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expectErrorResponse(fetchSite, 403);
  } finally {
    await app.close();
  }
});

test('未接入项目路由回调时项目前缀统一返回 503', async () => {
  const { app, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    logger: false,
  });
  try {
    assert.equal(projectReady, false);
    // 未就绪时先返回 503，不要求项目请求头
    const noHeaders = await injectLocal(app, { url: `${PROJECT_ROUTE_PREFIX}/state` });
    expectErrorResponse(noHeaders, 503);
    const withHeaders = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: rootHeaders(TEST_ROOT),
    });
    expectErrorResponse(withHeaders, 503);
  } finally {
    await app.close();
  }
});

test('项目路由要求固定客户端标识，并按请求头解析根目录', async () => {
  const roots: Array<string | null> = [];
  const registerProjectRoutes: RegisterProjectRoutes = async (instance, deps) => {
    assert.equal(deps.root, TEST_ROOT);
    instance.get('/root', async (request) => {
      const root = getRequestProjectRoot(request);
      roots.push(root);
      return { root };
    });
  };
  const { app, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    registerProjectRoutes,
    logger: false,
  });
  try {
    assert.equal(projectReady, true);

    // 缺少、错误、重复值的客户端标识都不放行
    const missing = await injectLocal(app, { url: `${PROJECT_ROUTE_PREFIX}/root` });
    expectErrorResponse(missing, 403);
    for (const value of ['', '2', '1, 1', 'true']) {
      const wrong = await injectLocal(app, {
        url: `${PROJECT_ROUTE_PREFIX}/root`,
        headers: { [PROJECT_CLIENT_HEADER]: value },
      });
      expectErrorResponse(wrong, 403);
    }

    // 省略根目录头使用默认根
    const byDefault = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/root`,
      headers: CLIENT_HEADERS,
    });
    assert.equal(byDefault.statusCode, 200);
    assert.deepEqual(byDefault.json(), { root: TEST_ROOT });

    // 空根目录头同样表示默认根
    const emptyRoot = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/root`,
      headers: { ...CLIENT_HEADERS, [PROJECT_ROOT_HEADER]: '' },
    });
    assert.equal(emptyRoot.statusCode, 200);
    assert.deepEqual(emptyRoot.json(), { root: TEST_ROOT });

    // 显式根目录头覆盖默认根，支持任意本机绝对路径
    const explicit = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/root`,
      headers: rootHeaders(OTHER_ROOT),
    });
    assert.equal(explicit.statusCode, 200);
    assert.deepEqual(explicit.json(), { root: OTHER_ROOT });

    // 非法编码、相对路径、空白与控制字符都返回 400，且响应不泄漏原始值
    const invalidValues = [
      '%E0%A4%A',
      encodeURIComponent('relative/path'),
      'relative/path',
      encodeURIComponent('   '),
      encodeURIComponent('C:\\bad\u0000path'),
      encodeURIComponent('C:relative'),
    ];
    for (const value of invalidValues) {
      const invalid = await injectLocal(app, {
        url: `${PROJECT_ROUTE_PREFIX}/root`,
        headers: { ...CLIENT_HEADERS, [PROJECT_ROOT_HEADER]: value },
      });
      const message = expectErrorResponse(invalid, 400);
      assert.equal(message, '项目目录参数无效');
      assert.equal(invalid.body.includes('relative'), false);
      assert.equal(invalid.body.includes('bad'), false);
    }

    assert.deepEqual(roots, [TEST_ROOT, TEST_ROOT, OTHER_ROOT]);
  } finally {
    await app.close();
  }
});

test('未配置默认根时：带根目录头可访问，既无根头又无默认根返回 503', async () => {
  const registerProjectRoutes: RegisterProjectRoutes = async (instance, deps) => {
    assert.equal(deps.root, null);
    instance.get('/state', async (request) => ({ root: getRequestProjectRoot(request) }));
  };
  const { app, projectReady, projectRoot } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: null,
    registerProjectRoutes,
    logger: false,
  });
  try {
    assert.equal(projectRoot, null);
    assert.equal(projectReady, true);

    const noRoot = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: CLIENT_HEADERS,
    });
    const noRootMessage = expectErrorResponse(noRoot, 503);
    assert.match(noRootMessage, /选择项目目录|默认项目根目录/);

    const selected = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: rootHeaders(OTHER_ROOT),
    });
    assert.equal(selected.statusCode, 200);
    assert.deepEqual(selected.json(), { root: OTHER_ROOT });
  } finally {
    await app.close();
  }
});

test('项目前缀之外不要求客户端标识，编码前缀路径不能绕过守卫，非法 JSON 返回中文 400', async () => {
  const registerProjectRoutes: RegisterProjectRoutes = async (instance) => {
    instance.post('/echo', async (request) => ({ body: request.body }));
  };
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    registerProjectRoutes,
    logger: false,
  });
  try {
    // 前缀不完整匹配的路径不走项目守卫，按未找到处理
    const other = await injectLocal(app, { url: '/api/projectx/state' });
    expectErrorResponse(other, 404);

    // 精确前缀没有对应路由时也先经过客户端标识校验
    const noClient = await injectLocal(app, { url: PROJECT_ROUTE_PREFIX });
    expectErrorResponse(noClient, 403);
    const exactPrefix = await injectLocal(app, {
      url: PROJECT_ROUTE_PREFIX,
      headers: CLIENT_HEADERS,
    });
    expectErrorResponse(exactPrefix, 404);

    // 百分号编码的项目路径同样经过客户端标识校验，不能被编码绕过
    const encoded = await injectLocal(app, { url: '/api/%70roject/echo' });
    expectErrorResponse(encoded, 403);
    const encodedWithHeaders = await injectLocal(app, {
      method: 'POST',
      url: '/api/%70roject/echo',
      headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: '测试' }),
    });
    assert.equal(encodedWithHeaders.statusCode, 200);
    assert.deepEqual(encodedWithHeaders.json(), { body: { name: '测试' } });

    const malformed = await injectLocal(app, {
      method: 'POST',
      url: `${PROJECT_ROUTE_PREFIX}/echo`,
      headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
      payload: '{"name":',
    });
    const message = expectErrorResponse(malformed, 400);
    assert.equal(message, '请求参数无效');
  } finally {
    await app.close();
  }
});

test('项目路由挂载在前缀子实例上，未知项目路径返回 404', async () => {
  const seen: string[] = [];
  const registerProjectRoutes: RegisterProjectRoutes = async (instance, deps) => {
    assert.equal(deps.root, TEST_ROOT);
    assert.equal(typeof deps.prisma?.appMeta.upsert, 'function');
    instance.get('/state', async () => ({ ok: true }));
    instance.post('/echo', async (request) => ({ body: request.body }));
    seen.push('mounted');
  };
  const { app, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    registerProjectRoutes,
    logger: false,
  });
  try {
    assert.equal(projectReady, true);
    assert.deepEqual(seen, ['mounted']);

    const ok = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: CLIENT_HEADERS,
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { ok: true });

    const post = await injectLocal(app, {
      method: 'POST',
      url: `${PROJECT_ROUTE_PREFIX}/echo`,
      headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: '测试' }),
    });
    assert.equal(post.statusCode, 200);
    assert.deepEqual(post.json(), { body: { name: '测试' } });

    const missing = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/missing`,
      headers: CLIENT_HEADERS,
    });
    expectErrorResponse(missing, 404);
  } finally {
    await app.close();
  }
});

test('桌面文件解析只借用活动项目，切换期间的旧请求不会改道', async () => {
  const pool = new ProjectServicePool(() => ({ close: async () => {} }));
  const current = () => pool.current(async (_, root) => root);
  await assert.rejects(current(), /项目已切换/);
  await pool.run(TEST_ROOT, async () => {});
  assert.equal(await current(), TEST_ROOT);
  const switching = pool.run(OTHER_ROOT, async () => {});
  await assert.rejects(current(), /项目已切换/);
  await switching;
  assert.equal(await current(), OTHER_ROOT);
  await pool.close();
  await assert.rejects(current(), /项目已切换/);
});

test('项目服务切换队列串行执行：同根复用，换根先关闭旧服务释放锁，旧请求只作用于原根', async () => {
  const events: string[] = [];
  const createdRoots: string[] = [];
  const closedRoots: string[] = [];
  interface FakeService extends ManagedProjectService {
    root: string;
  }
  const pool = new ProjectServicePool<FakeService>((root) => {
    events.push(`create:${root}`);
    createdRoots.push(root);
    const service: FakeService = {
      root,
      close: async () => {
        events.push(`close:${root}`);
        closedRoots.push(root);
      },
    };
    return service;
  });

  /** 等待一小段时间，模拟异步任务 */
  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  const first = pool.run(TEST_ROOT, async (service) => {
    events.push(`start:a1:${service.root}`);
    await delay(15);
    events.push('end:a1');
    return service.root;
  });
  // 同一根目录的后续请求复用同一服务，不触发关闭
  const second = pool.run(path.join(TEST_ROOT, '.'), async (service) => {
    events.push(`start:a2:${service.root}`);
    return service.root;
  });
  // 到达顺序靠后的换根请求必须等旧根任务全部完成，先关闭旧服务再创建新服务
  const third = pool.run(OTHER_ROOT, async (service) => {
    events.push(`start:b:${service.root}`);
    return service.root;
  });
  // 再切回原根：使用新创建的服务，旧请求不会被改道
  const fourth = pool.run(TEST_ROOT, async (service) => {
    events.push(`start:a3:${service.root}`);
    return service.root;
  });

  const [r1, r2, r3, r4] = await Promise.all([first, second, third, fourth]);
  assert.equal(r1, TEST_ROOT);
  assert.equal(r2, TEST_ROOT);
  assert.equal(r3, OTHER_ROOT);
  assert.equal(r4, TEST_ROOT);
  assert.deepEqual(events, [
    `create:${TEST_ROOT}`,
    `start:a1:${TEST_ROOT}`,
    'end:a1',
    `start:a2:${TEST_ROOT}`,
    `close:${TEST_ROOT}`,
    `create:${OTHER_ROOT}`,
    `start:b:${OTHER_ROOT}`,
    `close:${OTHER_ROOT}`,
    `create:${TEST_ROOT}`,
    `start:a3:${TEST_ROOT}`,
  ]);
  assert.deepEqual(createdRoots, [TEST_ROOT, OTHER_ROOT, TEST_ROOT]);
  assert.deepEqual(closedRoots, [TEST_ROOT, OTHER_ROOT]);

  // 任务失败不阻断队列，也不清掉当前服务；应用关闭时释放当前锁且幂等
  await assert.rejects(
    pool.run(TEST_ROOT, async () => {
      throw new Error('任务失败');
    }),
    /任务失败/,
  );
  const afterFailure = await pool.run(TEST_ROOT, async (service) => service.root);
  assert.equal(afterFailure, TEST_ROOT);
  assert.equal(createdRoots.length, 3, '失败任务后同根请求复用现有服务');

  await pool.close();
  assert.deepEqual(closedRoots, [TEST_ROOT, OTHER_ROOT, TEST_ROOT]);
  await pool.close();
  assert.equal(closedRoots.length, 3, '重复关闭不重复释放');
});

test('项目根目录键只做路径解析，不做大小写或 Unicode 归一', () => {
  assert.equal(projectRootKey(TEST_ROOT), projectRootKey(`${TEST_ROOT}${path.sep}.`));
  assert.equal(projectRootKey(TEST_ROOT), projectRootKey(path.join(TEST_ROOT, 'sub', '..')));
  // 不同大小写、全角与半角字符不合并，避免把实际不同的目录当成同一个项目
  assert.notEqual(projectRootKey('C:\\Project'), projectRootKey('C:\\project'));
  assert.notEqual(projectRootKey('C:\\Ａ'), projectRootKey('C:\\A'));
});

test('项目路由的敏感头不进日志，5xx 不泄露内部细节与绝对路径', async () => {
  const secretRoot =
    process.platform === 'win32'
      ? 'G:\\机密目录\\tag-haven-secret-root'
      : '/var/tmp/机密目录/tag-haven-secret-root';
  const entries: string[] = [];
  const stream = {
    write(chunk: string): void {
      entries.push(chunk);
    },
  };
  const registerProjectRoutes: RegisterProjectRoutes = async (instance) => {
    instance.get('/boom', async () => {
      throw new Error('内部机密细节 secret-db-path');
    });
    instance.get('/bad', async () => {
      const error = new Error('请求参数不合法') as Error & { statusCode: number };
      error.statusCode = 400;
      throw error;
    });
  };
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    registerProjectRoutes,
    loggerStream: stream,
  });
  try {
    const bad = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/bad`,
      headers: rootHeaders(secretRoot),
    });
    const badMessage = expectErrorResponse(bad, 400);
    assert.equal(badMessage, '请求参数不合法');

    const boom = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/boom`,
      headers: {
        ...rootHeaders(secretRoot),
        cookie: 'session=secret-token-cookie-value',
      },
    });
    expectErrorResponse(boom, 500);
    assert.equal(bodyOf(boom).message, '服务器内部错误');
    assert.equal(boom.body.includes('secret-db-path'), false);
    assert.equal(boom.body.includes(secretRoot), false);
    assert.equal(boom.body.includes(encodeURIComponent(secretRoot)), false);

    // 等待日志刷新后核对：根目录头、编码值与 Cookie 不出现在日志中，内部错误只进日志
    await new Promise((resolve) => setTimeout(resolve, 50));
    const logText = entries.join('');
    assert.equal(logText.includes(secretRoot), false);
    assert.equal(logText.includes(encodeURIComponent(secretRoot)), false);
    assert.equal(logText.includes('secret-token-cookie-value'), false);
    assert.match(logText, /请求处理失败/);
  } finally {
    await app.close();
  }
});

test('工具函数覆盖回环判断、可信来源与项目根头部解析边界', () => {
  for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackAddress(address), true, address);
  }
  for (const address of [undefined, '', '0.0.0.0', '192.168.1.1', '::ffff:10.0.0.1', 'abc']) {
    assert.equal(isLoopbackAddress(address), false, String(address));
  }

  for (const host of ['localhost', 'LOCALHOST:5173', '127.0.0.1:3000', '[::1]:3000', '[::1]']) {
    assert.equal(isLoopbackHostHeader(host), true, host);
  }
  for (const host of [
    undefined,
    '',
    'example.com',
    'localhost.evil.com',
    '127.0.0.1:abc',
    '127.0.0.1:3000:4000',
    'user@localhost',
    'localhost evil',
  ]) {
    assert.equal(isLoopbackHostHeader(host), false, String(host));
  }

  for (const origin of ['http://localhost:5173', 'https://127.0.0.1', 'http://[::1]:5173']) {
    assert.equal(isLoopbackOrigin(origin), true, origin);
  }
  for (const origin of [
    undefined,
    '',
    'null',
    'file://localhost',
    'https://evil.example',
    'http://localhost.evil.com',
    'http://user@localhost',
  ]) {
    assert.equal(isLoopbackOrigin(origin), false, String(origin));
  }

  // 可信来源必须精确命中，不能因为同属回环就放行
  for (const origin of ['http://127.0.0.1:5173', 'http://localhost:5173']) {
    assert.equal(isTrustedOrigin(origin), true, origin);
  }
  for (const origin of [
    'http://127.0.0.1:5174',
    'http://127.0.0.1:9999',
    'http://127.0.0.1',
    'https://127.0.0.1:5173',
    'http://[::1]:5173',
    'http://localhost:5173.evil.example',
    undefined,
  ]) {
    assert.equal(isTrustedOrigin(origin), false, String(origin));
  }
  assert.equal(isTrustedOrigin('http://127.0.0.1:61234', ['http://127.0.0.1:61234']), true);
  assert.equal(isTrustedOrigin('http://127.0.0.1:61235', ['http://127.0.0.1:61234']), false);

  // 可信来源规范化：只保留回环来源并按 origin 归一、去重
  assert.deepEqual(normalizeTrustedOrigins(undefined), [...DEFAULT_TRUSTED_ORIGINS]);
  assert.deepEqual(
    normalizeTrustedOrigins([
      'http://127.0.0.1:5173/',
      'HTTP://LOCALHOST:5173',
      'https://evil.example',
      'http://127.0.0.1:5173',
      'not a url',
      'http://user@127.0.0.1:5173',
    ]),
    ['http://127.0.0.1:5173', 'http://localhost:5173'],
  );
  assert.deepEqual(normalizeTrustedOrigins([]), []);
  assert.deepEqual(normalizeTrustedOrigins(['https://evil.example']), []);

  // 项目根目录请求头：省略或空使用默认根；显式值必须是编码后的绝对路径
  assert.deepEqual(resolveProjectRootHeader(undefined, TEST_ROOT), { kind: 'root', root: TEST_ROOT });
  assert.deepEqual(resolveProjectRootHeader('', `  ${TEST_ROOT}  `), {
    kind: 'root',
    root: TEST_ROOT,
  });
  assert.deepEqual(resolveProjectRootHeader(undefined, null), { kind: 'missing' });
  assert.deepEqual(resolveProjectRootHeader('', null), { kind: 'missing' });
  assert.deepEqual(resolveProjectRootHeader(undefined, 'relative/path'), { kind: 'missing' });
  assert.deepEqual(resolveProjectRootHeader(encodeURIComponent(OTHER_ROOT), TEST_ROOT), {
    kind: 'root',
    root: OTHER_ROOT,
  });
  if (process.platform === 'win32') {
    assert.deepEqual(resolveProjectRootHeader(encodeURIComponent('\\\\server\\share\\proj'), null), {
      kind: 'root',
      root: '\\\\server\\share\\proj',
    });
    // Windows 拒绝无盘符的根相对路径、设备路径与 POSIX 写法
    for (const root of ['\\root-relative', '/home/me/project', '\\\\?\\C:\\proj', '\\\\.\\C:\\proj']) {
      assert.equal(
        resolveProjectRootHeader(encodeURIComponent(root), null).kind,
        'invalid',
        `应拒绝：${root}`,
      );
    }
  } else {
    assert.deepEqual(resolveProjectRootHeader(encodeURIComponent('/home/me/project'), null), {
      kind: 'root',
      root: '/home/me/project',
    });
    // POSIX 不接受 Windows 盘符或 UNC 写法
    for (const root of ['C:\\project', '\\\\server\\share\\proj']) {
      assert.equal(
        resolveProjectRootHeader(encodeURIComponent(root), null).kind,
        'invalid',
        `应拒绝：${root}`,
      );
    }
  }
  for (const raw of [
    '%E0%A4%A',
    'relative/path',
    encodeURIComponent('relative/path'),
    encodeURIComponent('C:relative'),
    encodeURIComponent('   '),
    encodeURIComponent('C:\\bad\u0000path'),
    ['C:\\one', 'C:\\two'],
  ]) {
    const resolution = resolveProjectRootHeader(raw as string | string[], TEST_ROOT);
    assert.equal(resolution.kind, 'invalid', `应拒绝：${JSON.stringify(raw)}`);
  }
  // 首尾带空白的绝对路径会被裁剪后接受；空白本身与控制字符一律判为无效
  const paddedRoot = process.platform === 'win32' ? '  C:\\ok  ' : '  /tmp/ok  ';
  assert.deepEqual(resolveProjectRootHeader(encodeURIComponent(paddedRoot), TEST_ROOT), {
    kind: 'root',
    root: paddedRoot.trim(),
  });

  assert.equal(hasProjectClientHeader(PROJECT_CLIENT_HEADER_VALUE), true);
  for (const raw of [undefined, '', '0', '2', '1 ', ' 1', '1, 1', ['1']]) {
    assert.equal(hasProjectClientHeader(raw as string | string[] | undefined), false, String(raw));
  }

  if (process.platform === 'win32') {
    for (const root of ['C:\\project', 'c:/project', '\\\\server\\share\\project']) {
      assert.equal(isUsableProjectRoot(root), true, root);
    }
    for (const root of [
      null,
      undefined,
      '',
      '   ',
      'relative/path',
      'C:relative',
      '\\root-relative',
      '/root-relative',
      '\\\\?\\C:\\project',
      '\\\\.\\C:\\project',
    ]) {
      assert.equal(isUsableProjectRoot(root), false, String(root));
    }
  } else {
    for (const root of ['/home/me/project', '/']) {
      assert.equal(isUsableProjectRoot(root), true, root);
    }
    for (const root of [
      null,
      undefined,
      '',
      '   ',
      'relative/path',
      'C:\\project',
      '\\\\server\\share\\project',
    ]) {
      assert.equal(isUsableProjectRoot(root), false, String(root));
    }
  }
});
