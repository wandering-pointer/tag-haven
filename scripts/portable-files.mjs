/** Windows 目录版的文件筛选与体积统计。路径规则统一使用正斜杠。 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 与用户可扩展的 languages 目录分开处理。 */
const LOCALES = ['en-US.pak', 'zh-CN.pak'];
/** 仅匹配当前 Prisma 原生客户端随附的内嵌引擎。 */
const WASM = /^@prisma\/client\/runtime\/query_(?:engine|compiler)_bg\.(sqlite|mysql|postgresql|cockroachdb|sqlserver)\.wasm-base64\.m?js$/;
/** 仅处理核对过的包根目录，避免误伤其他模块中的同名目录。 */
const TEST_PACKAGES = new Set([
  '@fastify/ajv-compiler', '@fastify/cors', '@fastify/error', '@fastify/fast-json-stringify-compiler',
  '@fastify/merge-json-schemas', '@fastify/proxy-addr', '@pinojs/redact', 'avvio',
  'fast-json-stringify', 'fast-uri', 'fastify', 'fastify-plugin', 'fastq', 'find-my-way',
  'json-schema-ref-resolver', 'light-my-request', 'minimist', 'on-exit-leak-free', 'pino',
  'pino-pretty', 'pino-abstract-transport', 'pino-std-serializers', 'process-warning',
  'quick-format-unescaped', 'rfdc', 'safe-regex2', 'secure-json-parse', 'sonic-boom', 'thread-stream',
]);

/** 非标准测试目录和独立测试入口。 */
const EXTRA_TESTS = [
  /^(?:json-schema-traverse\/spec|sonic-boom\/(?:fixtures|types\/tests)|help-me\/fixture)\//,
  /^fastify\/integration\/test\.sh$/,
  /^pino-pretty\/lib\/.*\.test\.js$/,
  /\.test-d\.ts$/,
  /^(?:abstract-logging|atomic-sleep|fast-decode-uri-component|help-me|reusify|split2)\/test\.js$/,
  /^fast-safe-stringify\/test(?:-stable)?\.js$/,
  /^pump\/test-(?:browser|node)\.js$/,
];

/** 已确认不供应用加载的文档、示例和仓库配置。 */
const DEVELOPMENT = [
  /^(?:fastify|pino|pino-pretty)\/docs\//,
  /^(?:avvio|fast-json-stringify|fastify|pino|process-warning)\/examples\//,
  /^(?:minimist|safe-regex2)\/example\//,
  /^(?:@[^/]+\/)?[^/]+\/\.github\//,
];
/** 返回排除原因。未知资源默认保留，许可证优先于目录规则。 */
export function exclusion(file) {
  if (/^locales\/[^/]+\.pak$/i.test(file)) {
    return LOCALES.includes(path.posix.basename(file)) ? null : 'Chromium 语言包';
  }
  if (!file.startsWith('node_modules/') && !file.startsWith('dist/')) return null;
  if (/licen[cs]e|notice|copyright|copying|attribution/i.test(path.posix.basename(file))) return null;
  if (/\.(?:[cm]?js|css|d\.[cm]?ts)\.map$/.test(file)) return 'Source Map';
  if (/\.d\.[cm]?ts$/.test(file)) return '类型声明';
  if (!file.startsWith('node_modules/')) return null;

  // 嵌套依赖按其自身的包目录识别。
  const relative = file.slice(file.lastIndexOf('node_modules/') + 'node_modules/'.length);
  // 只裁剪当前后端直接使用的客户端，嵌套的其他版本保持原样。
  const engine = WASM.exec(file.slice('node_modules/'.length));
  if (engine) return engine[1] === 'sqlite' ? 'SQLite WASM' : '其他数据库 WASM';
  const testPackage = relative.match(/^((?:@[^/]+\/)?[^/]+)\/test\//)?.[1];
  if (TEST_PACKAGES.has(testPackage) || EXTRA_TESTS.some((rule) => rule.test(relative))) {
    return '测试资源';
  }
  if (DEVELOPMENT.some((rule) => rule.test(relative))) return '开发资源';
  return null;
}

/** 按文件统计，保留原始字节数至显示时再换算。 */
function record(groups, name, bytes) {
  const group = groups.get(name) ?? { count: 0, bytes: 0 };
  group.count++;
  group.bytes += bytes;
  groups.set(name, group);
}

/** 从当前工作区的编译产物替换物化依赖中的旧共享包。 */
function assemble(runtime, modules, dest, mode) {
  if (!['full', 'slim'].includes(mode)) throw new Error('未知组装模式');
  const server = path.join(dest, 'resources/server');
  const shared = 'node_modules/@tag-haven/shared';
  const skipped = new Map();
  const client = path.join(modules, '.prisma/client/index.js');
  if (mode === 'slim' && !/"engineType"\s*:\s*"library"/.test(readFileSync(client, 'utf8'))) {
    throw new Error('未确认 Prisma 使用原生库引擎，请核查客户端或使用 -Full');
  }

  /** 只为保留的文件创建目录，不改动输入文件。 */
  function copy(source, prefix, root) {
    for (const file of readdirSync(source, { recursive: true, withFileTypes: true })) {
      if (file.isDirectory()) continue;
      const input = path.join(file.parentPath, file.name);
      const name = prefix + '/' + path.relative(source, input).split(path.sep).join('/');
      if (!file.isFile()) throw new Error('不支持的资源类型：' + name);
      if (prefix === 'node_modules' &&
          (name.startsWith(shared + '/dist/') || name === shared + '/package.json')) continue;
      const reason = mode === 'slim' && exclusion(name);
      if (reason) {
        record(skipped, reason, statSync(input).size);
        continue;
      }
      const output = path.join(root, name);
      mkdirSync(path.dirname(output), { recursive: true });
      copyFileSync(input, output);
    }
  }

  copy(path.join(runtime, 'locales'), 'locales', dest);
  copy(modules, 'node_modules', server);
  copy('apps/server/dist', 'dist', server);
  copy('packages/shared/dist', shared + '/dist', server);
  copyFileSync('packages/shared/package.json', path.join(server, shared, 'package.json'));

  // 检查组装结果，避免输出只有窗口、缺少后端或数据库的成品。
  for (const name of [
    'TagHaven.exe', 'icudtl.dat', 'LICENSE', 'LICENSES.chromium.html',
    ...LOCALES.map((locale) => 'locales/' + locale),
    'languages/en-US.json', 'languages/zh-CN.json', 'resources/app/web/index.html',
    'resources/app/portable-main.cjs', 'resources/server/dist/index.js',
    'resources/server/dist/seed.db', 'resources/server/' + shared + '/dist/index.js',
    'resources/server/node_modules/@prisma/client/runtime/library.js',
    'resources/server/node_modules/.prisma/client/query_engine-windows.dll.node',
  ]) {
    const info = statSync(path.join(dest, name));
    if (!info.isFile() || !info.size) throw new Error('缺少必要资源：' + name);
  }
  return skipped;
}

/** 对实际输出目录计量，原始体积为输出与本次跳过的文件之和。 */
function report(dest, skipped) {
  const parts = new Map();
  const files = [];
  for (const item of readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const file = path.join(item.parentPath, item.name);
    const name = path.relative(dest, file).split(path.sep).join('/');
    const bytes = statSync(file).size;
    const part = name.match(/^(resources\/(?:app|server)|languages|locales)\//)?.[1];
    record(parts, part ?? '程序与运行库', bytes);
    files.push({ name, bytes });
  }
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  const removed = [...skipped.values()].reduce((sum, group) => sum + group.bytes, 0);
  const count = [...skipped.values()].reduce((sum, group) => sum + group.count, 0);
  const size = (bytes) => (bytes / 1024 ** 2).toFixed(2) + ' MiB';
  console.log('原始体积', size(total + removed));
  for (const [action, groups] of [['排除', skipped], ['保留', parts]]) {
    for (const [name, group] of groups) console.log(action, name, group.count, '个文件', size(group.bytes));
  }
  console.log('共排除', count, '个文件', size(removed), (100 * removed / (total + removed)).toFixed(2) + '%');
  console.log('最终体积', size(total), files.length, '个文件');
  console.log('语言包和原生引擎', files.filter(({ name }) =>
    /^locales\/.*\.pak$|\/query_engine-.*\.node$/.test(name)).map(({ name }) => path.posix.basename(name)).join(', '));
  console.log('最大的十个文件');
  for (const file of files.sort((a, b) => b.bytes - a.bytes).slice(0, 10)) console.log(size(file.bytes), file.name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [runtime, modules, dest, mode] = process.argv.slice(2);
  report(dest, assemble(runtime, modules, dest, mode));
}
