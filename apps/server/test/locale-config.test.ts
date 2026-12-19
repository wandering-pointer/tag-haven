/**
 * 服务端语言配置测试：覆盖 locale.json 与 TAGHAVEN_LOCALE 的解析优先级、
 * 候选目录规则，以及 GET /api/locale 在免项目头、CORS 与错误输入下的响应。
 * 不连接数据库、不启动真实端口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import {
  findLocaleConfig,
  parseLocaleTag,
  readLocaleConfigFile,
  resolveServerLocale,
} from '../src/lib/locale-config.js';

/** 创建独立临时目录并在用例结束后删除 */
function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-server-locale-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('语言标签不限制语种并保留原始写法', () => {
  assert.equal(parseLocaleTag('zh-CN'), 'zh-CN');
  assert.equal(parseLocaleTag(' en-us '), 'en-us');
  assert.equal(parseLocaleTag('zh-Hans'), 'zh-Hans');
  assert.equal(parseLocaleTag('fr-FR'), 'fr-FR');
  assert.equal(parseLocaleTag(''), null);
  assert.equal(parseLocaleTag(42), null);
});

test('locale.json 读取与候选目录规则', () => {
  withTempDir((dir) => {
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    mkdirSync(first);
    mkdirSync(second);
    const valid = path.join(first, 'locale.json');
    writeFileSync(valid, '\uFEFF{"locale":"zh-TW"}', 'utf8');
    writeFileSync(path.join(second, 'locale.json'), '{"locale":"en-US"}', 'utf8');

    assert.equal(readLocaleConfigFile(valid), 'zh-TW');
    assert.deepEqual(findLocaleConfig([first, second]), { locale: 'zh-TW', filePath: valid });
    assert.equal(findLocaleConfig([second]).locale, 'en-US');

    writeFileSync(path.join(first, 'locale.json'), 'not json', 'utf8');
    const invalidFirst = findLocaleConfig([first, second]);
    assert.equal(invalidFirst.locale, null);
    assert.equal(invalidFirst.filePath, valid);

    writeFileSync(path.join(first, 'locale.json'), '{"locale":"de-DE"}', 'utf8');
    assert.equal(findLocaleConfig([first]).locale, 'de-DE');

    assert.deepEqual(findLocaleConfig([]), { locale: null, filePath: null });
  });
});

test('服务端配置：环境变量 > 文件；Electron 托管态只读环境变量', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'locale.json'), '{"locale":"zh-CN"}', 'utf8');
    const resourceRoot = path.join(dir, 'resource-root');
    mkdirSync(resourceRoot);
    writeFileSync(path.join(resourceRoot, 'locale.json'), '{"locale":"en-US"}', 'utf8');

    const env = resolveServerLocale({
      env: { TAGHAVEN_LOCALE: 'en-US' },
      cwd: dir,
      resourceRoot,
      appMode: 'web',
    });
    assert.deepEqual(env, { locale: 'en-US', source: 'env', filePath: null });

    const fromCwd = resolveServerLocale({ env: {}, cwd: dir, resourceRoot, appMode: 'web' });
    assert.equal(fromCwd.locale, 'zh-CN');
    assert.equal(fromCwd.source, 'file');
    assert.equal(fromCwd.filePath, path.join(dir, 'locale.json'));

    const fromResource = resolveServerLocale({
      env: {},
      cwd: path.join(dir, 'empty'),
      resourceRoot,
      appMode: 'web',
    });
    assert.equal(fromResource.locale, 'en-US');
    assert.equal(fromResource.source, 'file');

    // Electron 模式下不读取后端目录里的 locale.json，避免误用残留配置。
    const electron = resolveServerLocale({ env: {}, cwd: dir, resourceRoot, appMode: 'electron' });
    assert.deepEqual(electron, { locale: null, source: 'none', filePath: null });
    const electronEnv = resolveServerLocale({
      env: { TAGHAVEN_LOCALE: 'zh-CN' },
      cwd: dir,
      resourceRoot,
      appMode: 'electron',
    });
    assert.equal(electronEnv.locale, 'zh-CN');

    const none = resolveServerLocale({
      env: { TAGHAVEN_LOCALE: 'fr--FR' },
      cwd: path.join(dir, 'empty'),
      resourceRoot: path.join(dir, 'empty-root'),
      appMode: 'web',
    });
    assert.deepEqual(none, { locale: null, source: 'none', filePath: null });
  });
});

test('GET /api/locale 不需要项目客户端标识，返回原始配置或 null', async () => {
  const { app } = await createApp({
    projectRoot: null,
    locale: ' zh-Hans ',
    trustedOrigins: ['http://127.0.0.1:5173'],
    logger: false,
  });
  try {
    const response = await app.inject({
      url: '/api/locale',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:5173' },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { locale: 'zh-Hans' });
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');

    // 不可信来源仍受本机边界拒绝。
    const untrusted = await app.inject({
      url: '/api/locale',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:9999' },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(untrusted.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('GET /api/locale 未配置或配置非法时返回 null', async () => {
  for (const locale of [undefined, null, '', 'fr--FR', 'not a locale']) {
    const { app } = await createApp({ projectRoot: null, locale, logger: false });
    try {
      const response = await app.inject({
        url: '/api/locale',
        headers: { host: '127.0.0.1:3000' },
        remoteAddress: '127.0.0.1',
      });
      assert.equal(response.statusCode, 200, String(locale));
      assert.deepEqual(response.json(), { locale: null }, String(locale));
    } finally {
      await app.close();
    }
  }
});
