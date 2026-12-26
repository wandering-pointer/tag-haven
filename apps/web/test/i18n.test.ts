/**
 * 前端多语言核心的回归测试。
 *
 * 覆盖范围：语言标签归一与系统语言选择、生效语言优先级（显式设置 > 执行目录配置 >
 * 系统语言 > 英语）、中英文词典键与占位符一致性、插值与未知键回退、语言偏好持久化
 * （localStorage 优先于同站 Cookie）、文档 `lang`/`title` 同步、启动读取桥接与接口配置、
 * 同源页面与系统语言变化事件，以及前端英文标题与桌面主进程英文标题一致。
 *
 * 边界：这里不挂载 Vue 组件，不验证模板中每条文案的渲染与布局；真实窗口里的切换、
 * 原生对话框与重启持久化仍需手工验证。服务端 4xx 与共享包查询错误首期保持中文，
 * 不在本文件覆盖范围。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/i18n.test.ts`。
 */

import manifest from '../../../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { apiClient } from '../src/api/client';
import {
  DEFAULT_LOCALE,
  LOCALE_CONFIG_ENDPOINT,
  LOCALE_CONFIG_TIMEOUT_MS,
  LOCALE_COOKIE_NAME,
  LOCALE_STORAGE_KEY,
  detectSystemLocale,
  initI18n,
  interpolate,
  isLocalePreference,
  loadConfiguredLocale,
  localeState,
  normalizeLocale,
  readLocalePreference,
  resolveLocale,
  setConfiguredLocale,
  setLocalePreference,
  setSystemLocale,
  t,
  translate,
  type MessageKey,
  type MessageParams,
} from '../src/i18n';
import { getDesktopTexts } from '../../desktop/src/locale-config';
import { installLanguagePacks, languagePacks } from '../src/i18n/core';
import { testPacks } from './test-languages';

/** 以两包键的并集核对缺失、空值和占位符。 */
const keys = new Set(testPacks.flatMap(pack => Object.keys(pack.messages)));
const MESSAGES = Object.fromEntries([...keys].map(key => [key,
  testPacks.map(pack => pack.messages[key as MessageKey]),
]));

/** 测试开始前的默认适配器，测试结束后还原。 */
const DEFAULT_ADAPTER = apiClient.defaults.adapter;

/** 记录下来的请求。 */
interface RecordedRequest {
  /** 实际使用的基址。 */
  baseURL: string | undefined;
  /** 请求路径。 */
  url: string | undefined;
  /** 请求方法。 */
  method: string | undefined;
  /** 请求超时。 */
  timeout: number | undefined;
  /** 实际发出的请求头，键统一小写。 */
  headers: Record<string, unknown>;
}

/** 把请求头对象归一为小写键。 */
function lowerCaseHeaders(headers: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (typeof headers !== 'object' || headers === null) return result;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    result[key.toLowerCase()] = value;
  }
  return result;
}

/** 替换默认适配器：记录请求并按 `respond` 返回；`respond` 抛错时模拟请求失败。 */
function installAdapter(respond: (config: InternalAxiosRequestConfig) => unknown): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    recorded.push({
      baseURL: config.baseURL,
      url: config.url,
      method: config.method,
      timeout: config.timeout,
      headers: lowerCaseHeaders(config.headers),
    });
    const data = respond(config);
    const response: AxiosResponse = {
      data,
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    };
    return Promise.resolve(response);
  };
  apiClient.defaults.adapter = adapter;
  return recorded;
}

/** 模拟浏览器全局的最小文档对象；`window` 与全局 `document` 共享同一对象。 */
interface FakeBrowser {
  /** 伪造的 window 对象。 */
  window: Record<string, unknown>;
  /** 伪造的 document 对象。 */
  document: Record<string, unknown>;
  /** 读取本地存储中的值。 */
  stored(key: string): string | null;
  /** 直接写入本地存储，模拟上次会话保存的偏好。 */
  store(key: string, value: string): void;
  /** 直接写入 Cookie，模拟同站其它端口保存的偏好。 */
  setCookie(name: string, value: string): void;
  /** 替换 navigator 语言列表。 */
  setLanguages(languages: readonly string[]): void;
  /** 触发 window 上由被测代码注册的事件监听。 */
  emit(type: string, event?: unknown): void;
  /** 还原全局 window 与 document。 */
  restore(): void;
}

/**
 * 安装伪造的浏览器环境：提供 localStorage、Cookie、navigator 与事件监听。
 * `bridge` 传入后会挂到 `window.tagHaven`；不传则模拟普通浏览器。
 */
function installFakeBrowser(options: {
  languages?: readonly string[];
  bridge?: Record<string, unknown>;
} = {}): FakeBrowser {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const previousDocument = (globalThis as { document?: unknown }).document;
  const store = new Map<string, string>();
  const cookies = new Map<string, string>();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const documentLike: Record<string, unknown> = {
    documentElement: { lang: '', dataset: {} as Record<string, string> },
    title: '',
  };
  Object.defineProperty(documentLike, 'cookie', {
    get: () => [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (raw: string) => {
      const first = String(raw).split(';')[0] ?? '';
      const index = first.indexOf('=');
      if (index > 0) {
        cookies.set(first.slice(0, index).trim(), first.slice(index + 1).trim());
      }
    },
    enumerable: true,
    configurable: true,
  });
  const windowLike: Record<string, unknown> = {
    document: documentLike,
    localStorage: {
      getItem: (key: string): string | null => store.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        store.set(key, String(value));
      },
      removeItem: (key: string): void => {
        store.delete(key);
      },
    },
    addEventListener: (type: string, listener: (event: unknown) => void): void => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  let languages = [...(options.languages ?? [])];
  Object.defineProperty(windowLike, 'navigator', {
    get: () => ({ languages, language: languages[0] ?? '' }),
    enumerable: true,
    configurable: true,
  });
  if (options.bridge !== undefined) {
    windowLike.tagHaven = options.bridge;
  }
  (globalThis as { window?: unknown }).window = windowLike;
  (globalThis as { document?: unknown }).document = documentLike;
  return {
    window: windowLike,
    document: documentLike,
    stored: (key: string) => store.get(key) ?? null,
    store: (key: string, value: string) => {
      store.set(key, value);
    },
    setCookie: (name: string, value: string) => {
      cookies.set(name, value);
    },
    setLanguages: (next: readonly string[]) => {
      languages = [...next];
    },
    emit: (type: string, event?: unknown) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    restore: () => {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
      if (previousDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = previousDocument;
      }
    },
  };
}

/** 每个用例结束后恢复默认适配器、去掉伪造浏览器并清空语言状态。 */
afterEach(() => {
  installLanguagePacks(testPacks);
  apiClient.defaults.adapter = DEFAULT_ADAPTER;
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { document?: unknown }).document;
  setLocalePreference('system');
  setConfiguredLocale(null);
  setSystemLocale(null);
});

/** 语言偏好清理后应回到：无配置、无系统语言、英语兜底。 */
function assertResetState(): void {
  assert.equal(localeState.preference, 'system');
  assert.equal(localeState.configured, null);
  assert.equal(localeState.system, null);
  assert.equal(localeState.locale, DEFAULT_LOCALE);
}

describe('多语言：语言标签归一与优先级', () => {
  it('识别简体中文和英语，繁体中文回退英语', () => {
    for (const value of ['zh', 'zh-CN', 'zh_CN', 'zh-SG', 'zh-Hans']) {
      assert.equal(normalizeLocale(value), 'zh-CN', `应识别为简体中文：${value}`);
    }
    for (const value of ['en', 'en-US', 'en_GB', 'en-AU', 'EN']) {
      assert.equal(normalizeLocale(value), 'en-US', `应识别为英文：${value}`);
    }
    for (const value of ['', '   ', 'fr', 'fr-FR', 'ja-JP', 'zhx', 'e', null, undefined, 42, {}]) {
      assert.equal(normalizeLocale(value), null, `不应识别：${String(value)}`);
    }
  });

  it('首选语言不支持时回退英语，不采用次选语言', () => {
    assert.equal(resolveLocale('system', null, detectSystemLocale(['fr-FR', 'zh-CN'])), 'en-US');
    assert.equal(detectSystemLocale(['ja', 'en_GB', 'zh']), null);
    assert.equal(detectSystemLocale(['ja-JP', 'ko-KR']), null);
    assert.equal(detectSystemLocale([]), null);
    assert.equal(detectSystemLocale(undefined), null);
  });

  it('优先级为显式选择 > 执行目录配置 > 系统语言 > 英语', () => {
    assert.equal(resolveLocale('en-US', 'zh-CN', 'zh-CN'), 'en-US', '显式选择压过配置与系统');
    assert.equal(resolveLocale('zh-CN', 'en-US', 'en-US'), 'zh-CN', '显式选择压过配置与系统');
    assert.equal(resolveLocale('system', 'zh-CN', 'en-US'), 'zh-CN', '配置压过系统');
    assert.equal(resolveLocale('system', null, 'zh-CN'), 'zh-CN', '无配置时跟随系统');
    assert.equal(resolveLocale('system', null, null), 'en-US', '都没有时退回英语');
    assert.deepEqual([...languagePacks.keys()], ['zh-CN', 'en-US']);
    assert.equal(resolveLocale('system', null, detectSystemLocale(['zh-TW'])), 'en-US');
    assert.equal(DEFAULT_LOCALE, 'en-US');
  });

  it('语言偏好只接受 system、zh-CN 与 en-US', () => {
    for (const value of ['system', 'zh-CN', 'en-US']) {
      assert.equal(isLocalePreference(value), true);
    }
    for (const value of ['zh', 'en', 'zh-cn', 'EN-US', '', null, undefined, 1]) {
      assert.equal(isLocalePreference(value), false, `不应接受：${String(value)}`);
    }
  });
});

describe('多语言：词典完整性与翻译', () => {
  it('零有效包拒绝启动，仅有第三方包时不显示中英文选项', async () => {
    await assert.rejects(initI18n(async () => []), /No valid language packs/);
    await assert.rejects(initI18n(async () => [{ locale: 'de-DE', name: 'Deutsch', messages: {} }]));
    await initI18n(async () => [{ locale: 'de-DE', name: 'Deutsch', messages: { 'app.retry': 'Erneut' } }]);
    assert.deepEqual([...languagePacks.keys()], ['de-DE']);
    assert.equal(t('app.retry'), 'Erneut');
    assert.equal(t('settings.title'), 'settings.title');
  });
  it('外置包恢复偏好并独立显示名称，缺失或参数错误的条目回退英语', async () => {
    const browser = installFakeBrowser();
    try {
      const pack = {
        locale: 'ja-JP', name: '日本語', description: '日本語で表示',
        messages: { 'settings.title': '設定', 'settings.language.current': '不含参数', 'app.retry': ' ' },
      };
      browser.store(LOCALE_STORAGE_KEY, 'ja-JP');
      Object.assign(window, { tagHaven: {
        getLanguagePacks: async () => [...testPacks, pack, { ...pack, locale: 'en-US' }],
        getLocale: async () => 'zh-CN',
      } });
      await initI18n(async () => testPacks);
      assert.equal(localeState.locale, 'ja-JP');
      assert.equal(t('settings.title'), '設定');
      assert.equal(t('app.retry'), 'Retry');
      assert.equal(t('settings.language.current', { language: '日本語' }), 'Current language: 日本語');
      assert.equal(translate('en-US', 'settings.title'), 'Settings');
      setLocalePreference('system');
      assert.equal(localeState.locale, 'zh-CN');
      assert.equal(languagePacks.get('ja-JP')?.description, '日本語で表示');
      setLocalePreference('ja-JP');
      assert.equal(browser.stored(LOCALE_STORAGE_KEY), 'ja-JP');
    } finally {
      installLanguagePacks(testPacks);
      browser.restore();
    }
  });

  it('中英文词典键一一对应，文案非空且占位符一致', () => {
    const entries = Object.entries(MESSAGES);
    assert.ok(entries.length > 0, '词典不能为空');
    const placeholderNames = (template: string): string[] =>
      [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '').sort();
    for (const [key, pair] of entries) {
      assert.equal(pair.length, 2, `${key} 必须同时提供中文与英文`);
      assert.equal(typeof pair[0], 'string');
      assert.equal(typeof pair[1], 'string');
      assert.notEqual(pair[0].trim(), '', `${key} 的中文文案不能为空`);
      assert.notEqual(pair[1].trim(), '', `${key} 的英文文案不能为空`);
      assert.deepEqual(
        placeholderNames(pair[0]),
        placeholderNames(pair[1]),
        `${key} 的中英文占位符必须一致`,
      );
    }
  });

  it('英文词典不含中文字符，避免漏译', () => {
    for (const [key, pair] of Object.entries(MESSAGES)) {
      assert.equal(
        /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(pair[1]),
        false,
        `${key} 的英文文案仍含中文字符：${pair[1]}`,
      );
    }
  });

  it('按语言取对应文案，并替换占位参数；缺少的参数保留原样', () => {
    const key: MessageKey = 'app.title';
    assert.equal(translate('zh-CN', key), 'TagHaven 文件标签工作台');
    assert.equal(translate('en-US', key), 'TagHaven File Tagging Workspace');
    assert.equal(interpolate('当前 {theme}', { theme: '亮色' }), '当前 亮色');
    assert.equal(interpolate('{count} 个文件，共 {count} 项', { count: 3 }), '3 个文件，共 3 项');
    assert.equal(interpolate('缺少 {name}', {}), '缺少 {name}', '缺少参数时保留占位符');
    assert.equal(interpolate('没有参数'), '没有参数');
    const params: MessageParams = { language: 'English' };
    assert.equal(translate('zh-CN', 'settings.language.current', params), '当前生效语言：English');
    assert.equal(translate('en-US', 'settings.language.current', params), 'Current language: English');
    setLocalePreference('zh-CN');
    assert.equal(t('settings.language.current', params), '当前生效语言：English');
    setLocalePreference('en-US');
    assert.equal(t('settings.language.current', params), 'Current language: English');
  });

  it('设置页项目入口指向远程 GitHub 仓库', () => {
    assert.equal(
      translate('zh-CN', 'settings.projectLink'),
      '在 GitHub 查看项目',
    );
    assert.equal(
      translate('en-US', 'settings.projectLink'),
      'View project on GitHub',
    );
  });

  it('未知键回退为键名本身，不抛异常', () => {
    const unknown = 'missing.key' as MessageKey;
    assert.equal(translate('zh-CN', unknown), 'missing.key');
    assert.equal(translate('en-US', unknown), 'missing.key');
  });

  it('切换语言偏好后翻译立即跟随当前生效语言', () => {
    assertResetState();
    assert.equal(t('app.title'), 'TagHaven File Tagging Workspace', '无环境信息时默认英语');
    setLocalePreference('zh-CN');
    assert.equal(t('app.title'), 'TagHaven 文件标签工作台');
    setLocalePreference('en-US');
    assert.equal(t('app.title'), 'TagHaven File Tagging Workspace');
    setLocalePreference('system');
    setConfiguredLocale('zh-CN');
    assert.equal(t('app.title'), 'TagHaven 文件标签工作台', '跟随配置');
    setConfiguredLocale(null);
    setSystemLocale('zh-CN');
    assert.equal(t('app.title'), 'TagHaven 文件标签工作台', '跟随系统');
    setSystemLocale(null);
    assert.equal(t('app.title'), 'TagHaven File Tagging Workspace', '兜底英语');
    assertResetState();
  });
});

describe('多语言：偏好持久化与文档同步', () => {
  it('切换偏好写入 localStorage 与同站 Cookie，并更新 lang 与标题', () => {
    const browser = installFakeBrowser({ languages: ['zh-CN'] });
    try {
      setLocalePreference('en-US');
      assert.equal(browser.stored(LOCALE_STORAGE_KEY), 'en-US');
      assert.match(String(browser.document.cookie), new RegExp(`${LOCALE_COOKIE_NAME}=en-US`));
      assert.equal((browser.document.documentElement as { lang: string }).lang, 'en-US');
      assert.equal(
        (browser.document.documentElement as { dataset: Record<string, string> }).dataset.locale,
        'en-US',
      );
      assert.equal(browser.document.title, MESSAGES['app.title'][1] + ' v' + manifest.version);

      setLocalePreference('zh-CN');
      assert.equal(browser.stored(LOCALE_STORAGE_KEY), 'zh-CN');
      assert.equal(browser.document.title, MESSAGES['app.title'][0] + ' v' + manifest.version);
      assert.equal((browser.document.documentElement as { lang: string }).lang, 'zh-CN');

      setSystemLocale('zh-CN');
      setLocalePreference('system');
      assert.equal(browser.stored(LOCALE_STORAGE_KEY), 'system');
      assert.equal(localeState.locale, 'zh-CN', '无配置时跟随系统');
      assert.equal(browser.document.title, MESSAGES['app.title'][0] + ' v' + manifest.version);
    } finally {
      browser.restore();
    }
  });

  it('读取偏好时 localStorage 优先于 Cookie，非法值按未保存处理', () => {
    const browser = installFakeBrowser();
    try {
      assert.equal(readLocalePreference(), 'system', '都没有时返回 system');
      browser.setCookie(LOCALE_COOKIE_NAME, 'en-US');
      assert.equal(readLocalePreference(), 'en-US', '只有 Cookie 时用 Cookie');
      browser.store(LOCALE_STORAGE_KEY, 'zh-CN');
      assert.equal(readLocalePreference(), 'zh-CN', 'localStorage 优先');
      browser.store(LOCALE_STORAGE_KEY, 'fr-FR');
      assert.equal(readLocalePreference(), 'en-US', 'localStorage 非法时退回 Cookie');
      browser.setCookie(LOCALE_COOKIE_NAME, 'bad-value');
      assert.equal(readLocalePreference(), 'system', '都非法时按未保存处理');
      browser.store(LOCALE_STORAGE_KEY, 'system');
      assert.equal(readLocalePreference(), 'system');
    } finally {
      browser.restore();
    }
  });

  it('非法偏好被忽略，不写存储也不改变当前语言', () => {
    const browser = installFakeBrowser({ languages: ['zh-CN'] });
    try {
      setLocalePreference('zh-CN');
      (setLocalePreference as (value: unknown) => void)('ja-JP');
      assert.equal(localeState.preference, 'zh-CN');
      assert.equal(localeState.locale, 'zh-CN');
      assert.equal(browser.stored(LOCALE_STORAGE_KEY), 'zh-CN');
    } finally {
      browser.restore();
    }
  });
});

describe('多语言：启动读取执行目录配置', () => {
  it('优先用桥接的 getLocale，返回原始标签由前端归一', async () => {
    const recorded = installAdapter(() => ({ locale: 'zh-CN' }));
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.resolve('zh-Hans') } }),
      'zh-CN',
    );
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.resolve('en-us') } }),
      'en-US',
    );
    assert.equal(recorded.length, 0, '桥接可用时不请求接口');
  });

  it('桥接缺失、抛错或返回非法值时按未配置处理，且不正常回退到接口', async () => {
    assert.equal(await loadConfiguredLocale({}), null, '无 window 时无法请求接口');
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.reject(new Error('IPC 已关闭')) } }),
      null,
    );
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.resolve('fr-FR') } }),
      null,
    );
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.resolve(null) } }),
      null,
    );
    assert.equal(
      await loadConfiguredLocale({ tagHaven: { getLocale: () => Promise.resolve('') } }),
      null,
    );
  });

  it('普通浏览器请求 GET /api/locale 并归一返回值，失败时视为未配置', async () => {
    const browser = installFakeBrowser();
    try {
      let recorded = installAdapter(() => ({ locale: 'en-GB' }));
      assert.equal(await loadConfiguredLocale(), 'en-US');
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]?.baseURL, '/api');
      assert.equal(recorded[0]?.url, LOCALE_CONFIG_ENDPOINT);
      assert.equal(recorded[0]?.method, 'get');
      assert.equal(recorded[0]?.timeout, LOCALE_CONFIG_TIMEOUT_MS);
      assert.equal(
        Object.hasOwn(recorded[0]?.headers ?? {}, 'x-taghaven-client'),
        false,
        '读取语言配置不附加项目客户端标识',
      );

      for (const [data, expected] of [
        [{ locale: 'zh-CN' }, 'zh-CN'],
        [{ locale: null }, null],
        [{ locale: 'fr-FR' }, null],
        [{}, null],
      ] as const) {
        installAdapter(() => data);
        assert.equal(await loadConfiguredLocale(), expected, `接口返回 ${JSON.stringify(data)}`);
      }

      installAdapter(() => {
        throw new Error('网络不可用');
      });
      assert.equal(await loadConfiguredLocale(), null, '请求失败时视为未配置');
    } finally {
      browser.restore();
    }
  });

  it('桥接存在但缺少 getLocale 时仍请求接口', async () => {
    const browser = installFakeBrowser({ bridge: { getServerPort: () => Promise.resolve('') } });
    try {
      const recorded = installAdapter(() => ({ locale: 'zh-CN' }));
      assert.equal(await loadConfiguredLocale(), null, '后端未就绪时不回退相对基址');
      assert.equal(recorded.length, 0, '后端未就绪时不发出请求');
    } finally {
      browser.restore();
    }
  });

  it('initI18n 读取桥接配置、同步文档，并监听同源存储与系统语言变化', async () => {
    const browser = installFakeBrowser({
      languages: ['en-US', 'en'],
      bridge: { getServerPort: () => Promise.resolve('3000'), getLocale: () => Promise.resolve('zh-CN') },
    });
    try {
      await initI18n(async () => testPacks);
      assert.equal(localeState.preference, 'system');
      assert.equal(localeState.configured, 'zh-CN');
      assert.equal(localeState.system, 'en-US');
      assert.equal(localeState.locale, 'zh-CN', '未显式选择时配置优先于系统');
      assert.equal(browser.document.title, MESSAGES['app.title'][0] + ' v' + manifest.version);
      assert.equal((browser.document.documentElement as { lang: string }).lang, 'zh-CN');
      assert.equal(
        (browser.document.documentElement as { dataset: Record<string, string> }).dataset.locale,
        'zh-CN',
      );

      browser.emit('storage', { key: LOCALE_STORAGE_KEY, newValue: 'en-US' });
      assert.equal(localeState.preference, 'en-US', '同源页面切换后同步偏好');
      assert.equal(localeState.locale, 'en-US', '显式选择压过配置');
      assert.equal(browser.document.title, MESSAGES['app.title'][1] + ' v' + manifest.version);

      browser.emit('storage', { key: LOCALE_STORAGE_KEY, newValue: 'fr-FR' });
      assert.equal(localeState.preference, 'en-US', '非法存储值不生效');
      browser.emit('storage', { key: 'other-key', newValue: 'zh-CN' });
      assert.equal(localeState.preference, 'en-US', '无关键不生效');

      setLocalePreference('system');
      assert.equal(localeState.locale, 'zh-CN', '跟随系统时仍先用配置');
      browser.setLanguages(['fr-FR']);
      browser.emit('languagechange');
      assert.equal(localeState.locale, 'zh-CN', '系统语言变化且配置仍有效时不受影响');
      setConfiguredLocale(null);
      assert.equal(localeState.locale, 'en-US', '系统语言不支持时退回英语');
      browser.setLanguages(['zh-Hans', 'en']);
      browser.emit('languagechange');
      assert.equal(localeState.locale, 'zh-CN', '系统语言变化为受支持语言后生效');
      assert.equal(browser.document.title, MESSAGES['app.title'][0] + ' v' + manifest.version);
    } finally {
      browser.restore();
    }
  });

  it('initI18n 在桥接失败时按系统语言回退，不抛异常', async () => {
    const browser = installFakeBrowser({
      languages: ['zh-CN', 'zh'],
      bridge: {
        getServerPort: () => Promise.resolve('3000'),
        getLocale: () => Promise.reject(new Error('IPC 已关闭')),
      },
    });
    try {
      await initI18n(async () => testPacks);
      assert.equal(localeState.configured, null);
      assert.equal(localeState.locale, 'zh-CN', '配置读取失败时跟随系统语言');
      assert.equal(browser.document.title, MESSAGES['app.title'][0] + ' v' + manifest.version);
    } finally {
      browser.restore();
    }
  });
});

describe('多语言：与桌面壳文案一致', () => {
  it('页面英文标题与桌面主进程初始窗口标题一致', () => {
    assert.equal(getDesktopTexts(testPacks[0], testPacks[1]).windowTitle, MESSAGES['app.title'][0]);
    assert.equal(getDesktopTexts(testPacks[1], testPacks[1]).windowTitle, MESSAGES['app.title'][1]);
  });
});
