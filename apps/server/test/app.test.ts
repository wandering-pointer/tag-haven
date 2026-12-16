/**
 * 本机服务会话与路由边界测试：验证回环 Host/来源校验、项目密钥、错误处理与装配契约。
 * 通过 Fastify inject 模拟请求，不启动端口；不连接真实数据库，使用可注入的占位 Prisma。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { createApp, PROJECT_ROUTE_PREFIX, type RegisterProjectRoutes } from '../src/app.js';
import {
  isLoopbackAddress,
  isLoopbackHostHeader,
  isLoopbackOrigin,
} from '../src/middleware/local-boundary.js';
import { isValidProjectToken } from '../src/middleware/project-auth.js';

/** 测试用项目根目录（绝对路径，指向系统临时目录下的占位目录） */
const TEST_ROOT = 'C:\\tag-haven-test-project';

/** 测试用项目访问密钥（仅测试占位，不是真实密钥） */
const TEST_TOKEN = 'test-project-token-123456';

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
  assert.equal(response.statusCode, statusCode);
  const body = bodyOf(response);
  assert.equal(body.statusCode, statusCode);
  assert.match(body.message, /[\u4e00-\u9fff]/);
  return body.message;
}

test('健康检查与占位接口保持可用且不受密钥影响', async () => {
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    logger: false,
  });
  try {
    const health = await injectLocal(app, { url: '/api/health' });
    assert.equal(health.statusCode, 200);
    const healthBody = health.json() as { status: string; app: string; version: string };
    assert.equal(healthBody.status, 'ok');
    assert.equal(healthBody.app, 'TagHaven');
    assert.equal(healthBody.version, '0.1.0');

    const placeholder = await injectLocal(app, { url: '/api/placeholder' });
    assert.equal(placeholder.statusCode, 200);
    const placeholderBody = placeholder.json() as { message: string; appMeta: { id: string } };
    assert.equal(placeholderBody.message, 'TagHaven server is ready.');
    assert.equal(placeholderBody.appMeta.id, 'default');
  } finally {
    await app.close();
  }
});

test('健康检查响应带安全响应头并可用于跨域回环来源', async () => {
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    logger: false,
  });
  try {
    const response = await injectLocal(app, {
      url: '/api/health',
      headers: { origin: 'http://localhost:5173' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['access-control-allow-origin'], 'http://localhost:5173');

    const preflight = await injectLocal(app, {
      method: 'OPTIONS',
      url: '/api/project/state',
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.match(String(preflight.headers['access-control-allow-headers']), /Authorization/i);
  } finally {
    await app.close();
  }
});

test('非回环对端、Host、来源与跨站标记均被拒绝', async () => {
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    logger: false,
  });
  try {
    // 测试默认的 inject 对端是 127.0.0.1，这里显式模拟外网地址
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

    const fetchSite = await injectLocal(app, {
      url: '/api/health',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expectErrorResponse(fetchSite, 403);

    // 被拒绝的跨域来源也不应拿到 CORS 允许头
    assert.equal(origin.headers['access-control-allow-origin'], undefined);
  } finally {
    await app.close();
  }
});

test('未配置项目根或密钥时项目路由统一返回 503 中文错误', async () => {
  for (const options of [
    { projectRoot: null, projectToken: TEST_TOKEN },
    { projectRoot: TEST_ROOT, projectToken: null },
    { projectRoot: 'relative/path', projectToken: TEST_TOKEN },
    { projectRoot: TEST_ROOT, projectToken: '太短' },
  ]) {
    const { app, projectReady } = await createApp({
      prisma: createFakePrisma(),
      ...options,
      registerProjectRoutes: async () => {},
      logger: false,
    });
    try {
      assert.equal(projectReady, false);
      const response = await injectLocal(app, {
        url: `${PROJECT_ROUTE_PREFIX}/state`,
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      expectErrorResponse(response, 503);
    } finally {
      await app.close();
    }
  }
});

test('配置完整但未注入业务回调时项目路由仍返回 503', async () => {
  const { app, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    logger: false,
  });
  try {
    assert.equal(projectReady, false);
    const response = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expectErrorResponse(response, 503);
  } finally {
    await app.close();
  }
});

test('项目前缀之外的路径不要求密钥，非法 JSON 返回中文 400', async () => {
  const registerProjectRoutes: RegisterProjectRoutes = async (instance) => {
    instance.post('/echo', async (request) => ({ body: request.body }));
  };
  const { app } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    registerProjectRoutes,
    logger: false,
  });
  try {
    // 前缀不完整匹配的路径不走项目守卫，按未找到处理
    const other = await injectLocal(app, { url: '/api/projectx/state' });
    expectErrorResponse(other, 404);

    const noToken = await injectLocal(app, { url: PROJECT_ROUTE_PREFIX });
    expectErrorResponse(noToken, 401);

    // 百分号编码的项目路径同样经过密钥校验，不能被编码绕过
    const encoded = await injectLocal(app, { url: '/api/%70roject/echo' });
    expectErrorResponse(encoded, 401);
    const encodedState = await injectLocal(app, {
      url: '/api/%70roject/echo',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expectErrorResponse(encodedState, 404);

    const malformed = await injectLocal(app, {
      method: 'POST',
      url: `${PROJECT_ROUTE_PREFIX}/echo`,
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      payload: '{"name":',
    });
    const message = expectErrorResponse(malformed, 400);
    assert.equal(message, '请求参数无效');

    const preflight = await injectLocal(app, {
      method: 'OPTIONS',
      url: `${PROJECT_ROUTE_PREFIX}/echo`,
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:5173');
  } finally {
    await app.close();
  }
});

test('项目路由校验 Bearer 密钥并挂载在前缀子实例上', async () => {
  const seen: string[] = [];
  const registerProjectRoutes: RegisterProjectRoutes = async (instance, deps) => {
    assert.equal(deps.root, TEST_ROOT);
    assert.equal(typeof deps.prisma.appMeta.upsert, 'function');
    instance.get('/state', async () => ({ ok: true }));
    instance.post('/echo', async (request) => ({ body: request.body }));
    seen.push('mounted');
  };
  const { app, projectReady } = await createApp({
    prisma: createFakePrisma(),
    projectRoot: TEST_ROOT,
    projectToken: TEST_TOKEN,
    registerProjectRoutes,
    logger: false,
  });
  try {
    assert.equal(projectReady, true);
    assert.deepEqual(seen, ['mounted']);

    const unauthorized = await injectLocal(app, { url: `${PROJECT_ROUTE_PREFIX}/state` });
    expectErrorResponse(unauthorized, 401);

    const wrong = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: { authorization: 'Bearer wrong-token-wrong-token' },
    });
    expectErrorResponse(wrong, 401);

    const malformed = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: { authorization: `Basic ${TEST_TOKEN}` },
    });
    expectErrorResponse(malformed, 401);

    const ok = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/state`,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { ok: true });

    const post = await injectLocal(app, {
      method: 'POST',
      url: `${PROJECT_ROUTE_PREFIX}/echo`,
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: '测试' }),
    });
    assert.equal(post.statusCode, 200);
    assert.deepEqual(post.json(), { body: { name: '测试' } });

    const missing = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/missing`,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expectErrorResponse(missing, 404);
  } finally {
    await app.close();
  }
});

test('项目路由的敏感头不进入日志，5xx 不泄露内部细节', async () => {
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
    projectToken: TEST_TOKEN,
    registerProjectRoutes,
    loggerStream: stream,
  });
  try {
    const bad = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/bad`,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    const badMessage = expectErrorResponse(bad, 400);
    assert.equal(badMessage, '请求参数不合法');

    const boom = await injectLocal(app, {
      url: `${PROJECT_ROUTE_PREFIX}/boom`,
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        cookie: 'session=secret-token-cookie-value',
      },
    });
    expectErrorResponse(boom, 500);
    assert.equal(bodyOf(boom).message, '服务器内部错误');
    assert.equal(boom.body.includes('secret-db-path'), false);

    // 等待日志刷新后核对：密钥与 Cookie 不出现在日志中，内部错误只进日志
    await new Promise((resolve) => setTimeout(resolve, 50));
    const logText = entries.join('');
    assert.equal(logText.includes(TEST_TOKEN), false);
    assert.equal(logText.includes('secret-token-cookie-value'), false);
    assert.match(logText, /请求处理失败/);
  } finally {
    await app.close();
  }
});

test('工具函数覆盖回环判断与密钥校验的边界', () => {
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

  assert.equal(isValidProjectToken(TEST_TOKEN), true);
  assert.equal(isValidProjectToken('short'), false);
  assert.equal(isValidProjectToken('has space inside token'), false);
  assert.equal(isValidProjectToken(null), false);
  assert.equal(isValidProjectToken('中文占位密钥中文占位密钥'), false);
});
