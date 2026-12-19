/**
 * 桌面执行目录语言配置测试：覆盖 locale.json 解析与优先级、候选目录、
 * 主进程文案与系统语言兜底，以及便携/开发态一致的托管后端语言传递。
 * 不启动 Electron 窗口；托管端到端用例依赖先构建后端（pnpm test 会构建）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import chinese from '../../../languages/zh-CN.json';
import english from '../../../languages/en-US.json';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServerLauncher, resolveServerPaths } from '../src/server-host';
import {
  DEFAULT_FALLBACK_LOCALE,
  findLocaleConfig,
  getDesktopTexts,
  normalizeSupportedLocale,
  parseLocaleTag,
  readLocaleConfigFile,
  resolveConfiguredLocale,
  resolveDesktopLocale,
  resolveDesktopLocaleContext,
  resolveLocaleSearchDirs,
} from '../src/locale-config';

/** 仓库内 desktop 目录（测试文件位于 apps/desktop/test） */
const DESKTOP_DIR = path.resolve(__dirname, '..');

/** 创建独立临时目录并在用例结束后删除 */
function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-locale-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('桌面只读取磁盘包，无包或全部损坏时拒绝启动，单包可独立启动', () => {
  withTempDir(root => {
    const dir = path.join(root, 'languages');
    mkdirSync(dir);
    const options = {
      packaged: true, execPath: path.join(root, 'TagHaven.exe'), appPath: root, cwd: root,
      repoRoot: '', env: {}, systemLocale: 'ja-JP',
    };
    const messages = { 'app.title': 'テスト', 'desktop.selectDirectoryTitle': '選択' };
    const pack = { locale: 'ja-JP', name: '日本語', description: '日本語で表示', messages };
    const put = (name: string, body: string) => writeFileSync(path.join(dir, name + '.json'), body);
    assert.throws(() => resolveDesktopLocaleContext(options), /No valid language packs/);
    put('fr-FR', JSON.stringify(pack));
    put('de-DE', '{');
    put('it-IT', JSON.stringify({ ...pack, locale: 'it-IT', name: 'x'.repeat(524288) }));
    assert.throws(() => resolveDesktopLocaleContext(options), /No valid language packs/);
    put('ja-JP', '\uFEFF' + JSON.stringify(pack));
    const context = resolveDesktopLocaleContext({ ...options, systemLocale: 'zh-CN' });
    assert.deepEqual(context.packs, [pack]);
    assert.equal(context.effective, 'ja-JP');
    assert.equal(context.texts.selectDirectoryTitle, '選択');
    put('en-US', JSON.stringify(english));
    assert.equal(resolveDesktopLocaleContext(options).texts.startupFailedTitle, 'Startup failed');
    put('zh-CN', JSON.stringify({ ...chinese, messages: { 'app.title': '修改后的标题' } }));
    assert.equal(resolveDesktopLocaleContext({ ...options, systemLocale: 'zh-CN' }).texts.windowTitle, '修改后的标题');
    writeFileSync(path.join(root, 'locale.json'), '{"locale":"ja-JP"}');
    assert.equal(resolveDesktopLocaleContext({ ...options, systemLocale: 'zh-CN' }).effective, 'ja-JP');
  });
});

const packs = [chinese, english];
test('配置保留合法语言标识，匹配时只使用磁盘上存在的包', () => {
  assert.equal(parseLocaleTag('zh-CN'), 'zh-CN');
  assert.equal(parseLocaleTag('  en-us  '), 'en-us');
  assert.equal(parseLocaleTag('zh'), 'zh');
  assert.equal(parseLocaleTag('zh-Hans-CN'), 'zh-Hans-CN');
  assert.equal(parseLocaleTag('en_GB'), 'en_GB');
  assert.equal(parseLocaleTag(''), null);
  assert.equal(parseLocaleTag('   '), null);
  assert.equal(parseLocaleTag('fr-FR'), 'fr-FR');
  assert.equal(parseLocaleTag('english'), null);
  assert.equal(parseLocaleTag('zh--CN'), null);
  assert.equal(parseLocaleTag('zh-CN-'), null);
  assert.equal(parseLocaleTag(`zh-${'a'.repeat(40)}`), null);
  assert.equal(parseLocaleTag(123), null);
  assert.equal(parseLocaleTag(null), null);
  assert.equal(normalizeSupportedLocale('zh-TW', packs), null);
  assert.equal(normalizeSupportedLocale('en-GB', packs), 'en-US');
  assert.equal(normalizeSupportedLocale('fr-FR', packs), null);
  assert.equal(normalizeSupportedLocale(undefined, packs), null);
});

test('locale.json 支持 BOM 与原始值，格式、字段或大小非法时返回 null', () => {
  withTempDir((dir) => {
    const valid = path.join(dir, 'valid.json');
    writeFileSync(valid, '{"locale":"en-US"}', 'utf8');
    assert.equal(readLocaleConfigFile(valid), 'en-US');

    const bom = path.join(dir, 'bom.json');
    writeFileSync(bom, '\uFEFF{"locale":" zh-TW "}', 'utf8');
    assert.equal(readLocaleConfigFile(bom), 'zh-TW');

    const cases: Record<string, string> = {
      'broken.json': '{"locale":',
      'array.json': '["zh-CN"]',
      'missing-field.json': '{}',
      'number-field.json': '{"locale":1}',
      'invalid.json': '{"locale":"fr--FR"}',
      'oversize.json': JSON.stringify({ locale: 'zh-CN', padding: 'x'.repeat(5000) }),
    };
    for (const [name, content] of Object.entries(cases)) {
      const file = path.join(dir, name);
      writeFileSync(file, content, 'utf8');
      assert.equal(readLocaleConfigFile(file), null, `${name} 应视为无效`);
    }
    assert.equal(readLocaleConfigFile(path.join(dir, 'missing.json')), null);
    const asDirectory = path.join(dir, 'dir.json');
    mkdirSync(asDirectory);
    assert.equal(readLocaleConfigFile(asDirectory), null);
  });
});

test('候选目录只认第一个存在的 locale.json，无效文件不再向下回退', () => {
  withTempDir((dir) => {
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(path.join(first, 'locale.json'), '{"locale":"zh-CN"}', 'utf8');
    writeFileSync(path.join(second, 'locale.json'), '{"locale":"en-US"}', 'utf8');

    const both = findLocaleConfig([first, second]);
    assert.equal(both.locale, 'zh-CN');
    assert.equal(both.filePath, path.join(first, 'locale.json'));

    // 只命中第二个目录时读取第二个文件。
    const onlySecond = findLocaleConfig([path.join(dir, 'missing'), second]);
    assert.equal(onlySecond.locale, 'en-US');
    assert.equal(onlySecond.filePath, path.join(second, 'locale.json'));

    // 重复目录、空目录会去重或跳过。
    assert.equal(findLocaleConfig([first, first, '']).locale, 'zh-CN');

    // 第一个存在的文件无效时返回 null，不回退到第二个。
    writeFileSync(path.join(first, 'locale.json'), '{"locale":"fr--FR"}', 'utf8');
    const invalidFirst = findLocaleConfig([first, second]);
    assert.equal(invalidFirst.locale, null);
    assert.equal(invalidFirst.filePath, path.join(first, 'locale.json'));

    assert.deepEqual(findLocaleConfig([]), { locale: null, filePath: null });
  });
});

test('环境变量 TAGHAVEN_LOCALE 有效时优先于文件，无效时继续读文件', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'locale.json'), '{"locale":"zh-CN"}', 'utf8');

    const fromEnv = resolveConfiguredLocale({
      env: { TAGHAVEN_LOCALE: ' en-US ' },
      dirs: [dir],
    });
    assert.deepEqual(fromEnv, { locale: 'en-US', source: 'env', filePath: null });

    const fromFile = resolveConfiguredLocale({ env: {}, dirs: [dir] });
    assert.deepEqual(fromFile, {
      locale: 'zh-CN',
      source: 'file',
      filePath: path.join(dir, 'locale.json'),
    });

    const invalidEnv = resolveConfiguredLocale({
      env: { TAGHAVEN_LOCALE: 'fr--FR' },
      dirs: [dir],
    });
    assert.equal(invalidEnv.locale, 'zh-CN');
    assert.equal(invalidEnv.source, 'file');

    const none = resolveConfiguredLocale({ env: {}, dirs: [] });
    assert.deepEqual(none, { locale: null, source: 'none', filePath: null });
  });
});

test('候选目录：打包态依次为 exe 同级、应用目录、cwd，开发态依次为应用目录、cwd、仓库根并去重', () => {
  const portableDir = path.resolve('/opt/TagHaven');
  const workDir = path.resolve('/work');
  const repoDir = path.resolve('/repo');
  const desktopDir = path.join(repoDir, 'apps', 'desktop');
  const packaged = resolveLocaleSearchDirs({
    packaged: true,
    execPath: path.join(portableDir, 'TagHaven.exe'),
    cwd: portableDir,
    appPath: path.join(portableDir, 'resources', 'app'),
    repoRoot: repoDir,
  });
  assert.deepEqual(packaged, [portableDir, path.join(portableDir, 'resources', 'app')]);

  const packagedOtherCwd = resolveLocaleSearchDirs({
    packaged: true,
    execPath: path.join(portableDir, 'TagHaven.exe'),
    cwd: workDir,
    appPath: '',
    repoRoot: '',
  });
  assert.deepEqual(packagedOtherCwd, [portableDir, workDir]);

  const dev = resolveLocaleSearchDirs({
    packaged: false,
    execPath: path.join(repoDir, 'node_modules', 'electron', 'dist', 'electron'),
    cwd: desktopDir,
    appPath: desktopDir,
    repoRoot: repoDir,
  });
  assert.deepEqual(dev, [desktopDir, repoDir]);

  const devRootCwd = resolveLocaleSearchDirs({
    packaged: false,
    execPath: path.join(repoDir, 'node_modules', 'electron', 'dist', 'electron'),
    cwd: repoDir,
    appPath: desktopDir,
    repoRoot: repoDir,
  });
  assert.deepEqual(devRootCwd, [desktopDir, repoDir]);
});

test('主进程有效语言按配置 > 系统语言 > 兜底，并返回对应中英文文案', () => {
  assert.equal(resolveDesktopLocale('en-US', 'zh-CN', packs), 'en-US');
  assert.equal(resolveDesktopLocale('zh-TW', 'en-US', packs), 'en-US');
  assert.equal(resolveDesktopLocale(null, 'zh-Hant', packs), 'en-US');
  assert.equal(resolveDesktopLocale(null, 'zh-Hans-CN', packs), 'zh-CN');
  assert.equal(resolveDesktopLocale(null, 'en-GB', packs), 'en-US');
  assert.equal(resolveDesktopLocale(null, 'fr-FR', packs), DEFAULT_FALLBACK_LOCALE);
  assert.equal(resolveDesktopLocale(null, null, packs), 'en-US');

  const zh = getDesktopTexts(chinese, english);
  assert.equal(zh.windowTitle, 'TagHaven 文件标签工作台');
  assert.equal(zh.selectDirectoryTitle, '选择项目目录');
  assert.equal(zh.startupFailedTitle, '启动失败');
  assert.match(zh.startupFailedMessage, /程序目录/);

  const en = getDesktopTexts(english, english);
  assert.equal(en.windowTitle, 'TagHaven File Tagging Workspace');
  assert.equal(en.selectDirectoryTitle, 'Select Project Folder');
  assert.equal(en.startupFailedTitle, 'Startup failed');
  assert.match(en.startupFailedMessage, /program folder/);
});

test('语言上下文在文件、环境变量、系统兜底与无配置间给出一致结果', () => {
  withTempDir((dir) => {
    const base = {
      packaged: false,
      execPath: process.execPath,
      cwd: dir,
      appPath: '',
      repoRoot: path.resolve(DESKTOP_DIR, '../..'),
    };

    const fromSystem = resolveDesktopLocaleContext({ ...base, env: {}, systemLocale: 'zh-CN' });
    assert.equal(fromSystem.configured, null);
    assert.equal(fromSystem.effective, 'zh-CN');
    assert.equal(fromSystem.source, 'none');
    assert.equal(fromSystem.texts.windowTitle, 'TagHaven 文件标签工作台');

    writeFileSync(path.join(dir, 'locale.json'), '{"locale":"en-US"}', 'utf8');
    const fromFile = resolveDesktopLocaleContext({ ...base, env: {}, systemLocale: 'zh-CN' });
    assert.equal(fromFile.configured, 'en-US');
    assert.equal(fromFile.effective, 'en-US');
    assert.equal(fromFile.source, 'file');
    assert.equal(fromFile.filePath, path.join(dir, 'locale.json'));
    assert.equal(fromFile.texts.windowTitle, 'TagHaven File Tagging Workspace');

    const fromEnv = resolveDesktopLocaleContext({
      ...base,
      env: { TAGHAVEN_LOCALE: 'zh-Hans' },
      systemLocale: 'en-US',
    });
    assert.equal(fromEnv.configured, 'zh-Hans');
    assert.equal(fromEnv.effective, 'zh-CN');
    assert.equal(fromEnv.source, 'env');
  });
});

test('便携版项目结构可解析：locale.json 位于 exe 同级目录并随环境变量传给后端', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'tag-haven-locale-portable-'));
  const exePath = path.join(temp, 'TagHaven.exe');
  cpSync(path.resolve(DESKTOP_DIR, '../../languages'), path.join(temp, 'languages'), { recursive: true });
  const context = resolveDesktopLocaleContext({
    packaged: true,
    execPath: exePath,
    cwd: temp,
    appPath: '',
    repoRoot: '',
    env: {},
    systemLocale: 'zh-CN',
  });
  // 尚未写文件：按系统语言兜底。
  assert.equal(context.configured, null);
  assert.equal(context.effective, 'zh-CN');

  writeFileSync(path.join(temp, 'locale.json'), '{"locale":"en-US"}', 'utf8');
  const configured = resolveDesktopLocaleContext({
    packaged: true,
    execPath: exePath,
    cwd: temp,
    appPath: path.join(temp, 'resources', 'app'),
    repoRoot: '',
    env: {},
    systemLocale: 'zh-CN',
  });
  assert.equal(configured.configured, 'en-US');
  assert.equal(configured.effective, 'en-US');

  // 文件中的配置交给托管后端后，可通过同源接口读取（不要求项目客户端标识）。
  const server = createDesktopServerLauncher(DESKTOP_DIR, {
    env: {
      TAGHAVEN_PROJECT_ROOT: '',
      TAGHAVEN_TRUSTED_ORIGINS: 'http://127.0.0.1:5173',
      TAGHAVEN_LOCALE: configured.configured ?? '',
    },
  });
  try {
    const address = await server.waitUntilReady();
    const response = await fetch(`${address.origin}/api/locale`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { locale: 'en-US' });
  } finally {
    await server.stop();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('桌面测试使用的后端入口与解析路径一致', () => {
  const paths = resolveServerPaths(DESKTOP_DIR);
  assert.equal(paths.serverDir, path.join(DESKTOP_DIR, '..', 'server'));
});
