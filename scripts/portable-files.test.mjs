/** 免安装版过滤范围回归，覆盖运行资源和开发资源同名的情形。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { exclusion } from './portable-files.mjs';

test('精简仅匹配 Chromium 语言包与已知 Prisma 内嵌引擎', () => {
  for (const name of ['locales/zh-CN.pak', 'locales/en-US.pak', 'languages/ja-JP.json',
    'node_modules/.prisma/client/query_engine-windows.dll.node',
    'node_modules/@prisma/client/runtime/library.js',
    'node_modules/other/query_engine_bg.sqlite.wasm-base64.js']) {
    assert.equal(exclusion(name), null, name);
  }
  assert.equal(exclusion('locales/ja.pak'), 'Chromium 语言包');
  for (const database of ['sqlite', 'mysql', 'cockroachdb', 'sqlserver', 'postgresql']) {
    for (const kind of ['compiler', 'engine']) {
      for (const ext of ['js', 'mjs']) {
        const file = 'node_modules/@prisma/client/runtime/query_' + kind + '_bg.' +
          database + '.wasm-base64.' + ext;
        assert.equal(exclusion(file), database === 'sqlite' ? 'SQLite WASM' : '其他数据库 WASM');
      }
    }
  }
});

test('共享包、后端与嵌套依赖过滤开发资源，保留许可和未知目录', () => {
  for (const name of ['dist/index.js.map', 'dist/app.d.ts', 'node_modules/@tag-haven/shared/dist/index.d.mts',
    'node_modules/fastify/test/server.js', 'node_modules/pino/node_modules/sonic-boom/test/test.js',
    'node_modules/fastify/docs/Guide.md']) {
    assert.ok(exclusion(name), name);
  }
  for (const name of ['dist/seed.db', 'dist/test/index.js', 'node_modules/other/test/runtime.js',
    'node_modules/fastify/docs/LICENSE.md', 'node_modules/pino/test/NOTICE',
    'node_modules/pino/examples/COPYING', 'node_modules/pino/test/node_modules/other/index.js']) {
    assert.equal(exclusion(name), null, name);
  }
});
