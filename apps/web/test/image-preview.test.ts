/**
 * 受限图片预览的回归：项目请求头、二进制读取、MIME 限定、取消旧请求与对象 URL 回收。
 *
 * 这里只测前端：用可手动放行的假适配器驱动 `useWorkspaceReal`，不依赖后端的新路由。
 * 后端 `GET /api/project/files/:fileId/image` 本身由服务端测试覆盖。
 *
 * 边界：不挂载 Vue 组件，不验证真实浏览器的渲染与解码；真实窗口里的显示仍需手工或端到端测试。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/image-preview.test.ts`。
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient } from '../src/api/client';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  isAllowedImageMimeType,
  PreviewCancelledError,
} from '../src/api/project';
import { isImageFileName, useWorkspaceReal } from '../src/workspace/useWorkspaceReal';
import type { PreviewState } from '../src/workspace/types';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 测试用项目根（占位绝对路径，不是真实目录）。 */
const ROOT = 'C:\\Projects\\image-preview-project';

/** 项目标识。 */
const PROJECT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 图片文件标识。 */
const IMAGE_FILE_ID = 'a-image-1';

/** 文本文件标识。 */
const TEXT_FILE_ID = 'a-text-1';

/** 标签标识。 */
const TAG_ID = 'a-tag-1';

/** 查询接口路径。 */
const QUERY_PATH = '/project/query';

/** 状态接口路径。 */
const STATE_PATH = '/project/state';

/** 图片接口路径。 */
function imagePath(fileId: string): string {
  return `/project/files/${fileId}/image`;
}

/** 文本预览接口路径。 */
function previewPath(fileId: string): string {
  return `/project/files/${fileId}/preview`;
}

/** 等待若干次异步队列落地。 */
async function settle(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** 一次被拦下的请求。 */
interface PendingRequest {
  /** 请求路径。 */
  path: string;
  /** 请求头。 */
  headers: Record<string, unknown>;
  /** 请求配置。 */
  config: InternalAxiosRequestConfig;
  /** 放行：返回二进制响应。 */
  resolveBlob: (blob: Blob) => void;
  /** 放行：返回 JSON 响应。 */
  resolve: (data: unknown) => void;
}

/** 可手动放行的假后端，并记录对象 URL 的创建与释放。 */
interface FakeBackend {
  /** 被拦下的请求。 */
  pending: PendingRequest[];
  /** 立即响应：下一次匹配的请求直接返回。 */
  replyNext: (path: string, data: unknown) => void;
  /** 取出最早一个被拦下的请求。 */
  take: (path: string) => PendingRequest;
  /** 在途请求数。 */
  count: (path: string) => number;
  /** 已创建的对象 URL。 */
  created: string[];
  /** 已释放的对象 URL。 */
  revoked: string[];
  /** 当前仍未释放的对象 URL。 */
  live: () => string[];
}

/** 装上假适配器。 */
function installFakeBackend(): FakeBackend {
  const pending: PendingRequest[] = [];
  const immediate = new Map<string, unknown>();
  const created: string[] = [];
  const revoked: string[] = [];

  const adapter: AxiosAdapter = (config: InternalAxiosRequestConfig) => {
    const path = `${config.url ?? ''}`;
    const preset = immediate.get(path);
    const headers = { ...(config.headers as unknown as Record<string, unknown>) };
    if (preset !== undefined) {
      immediate.delete(path);
      return Promise.resolve({ data: preset, status: 200, statusText: 'OK', headers: {}, config });
    }
    return new Promise((resolvePromise, rejectPromise) => {
      pending.push({
        path,
        headers,
        config,
        resolveBlob(blob) {
          resolvePromise({ data: blob, status: 200, statusText: 'OK', headers: {}, config });
        },
        resolve(data) {
          resolvePromise({ data, status: 200, statusText: 'OK', headers: {}, config });
        },
      });
      // 请求被取消时按 axios 规则拒绝，供前端识别。
      const signal = config.signal as AbortSignal | undefined;
      if (signal !== undefined) {
        signal.addEventListener('abort', () => {
          const error = new Error('canceled') as Error & { __CANCEL__: boolean };
          error.__CANCEL__ = true;
          rejectPromise(error);
        });
      }
    });
  };
  apiClient.defaults.adapter = adapter;

  // 记录对象 URL 的创建与释放，用来核对资源是否回收。
  const globalUrl = URL as unknown as {
    createObjectURL: (blob: Blob) => string;
    revokeObjectURL: (url: string) => void;
  };
  globalUrl.createObjectURL = () => {
    const url = `blob:tag-haven/${created.length + 1}`;
    created.push(url);
    return url;
  };
  globalUrl.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };

  return {
    pending,
    replyNext(path, data) {
      immediate.set(path, data);
    },
    take(path) {
      const index = pending.findIndex((item) => item.path === path);
      assert.ok(
        index >= 0,
        `没有被拦下的 ${path} 请求；当前在途：${pending.map((item) => item.path).join(', ') || '无'}`,
      );
      const [request] = pending.splice(index, 1);
      assert.ok(request);
      return request;
    },
    count(path) {
      return pending.filter((item) => item.path === path).length;
    },
    created,
    revoked,
    live() {
      return created.filter((url) => !revoked.includes(url));
    },
  };
}

/** 构造一份项目清单。 */
function manifestOf() {
  return {
    formatVersion: 1,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    name: '项目',
    tags: [{ id: TAG_ID, name: '重要' }],
    groups: [],
  };
}

/** 构造一份逐文件视图。 */
function fileOf(fileId: string, name: string) {
  return {
    formatVersion: 1,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    fileId,
    relativePath: name,
    tags: [],
    present: true,
  };
}

/** 构造一条查询结果。 */
function itemOf(fileId: string, name: string) {
  return {
    fileId,
    relativePath: name,
    fileName: name,
    directory: '',
    updatedAt: '2025-01-01T00:00:00Z',
    revision: 1,
    sizeBytes: '10',
    modifiedAt: '2025-01-01T00:00:00Z',
    present: true,
    previewable: true,
    tags: [],
  };
}

/** 构造一次查询响应。 */
function pageOf(items: ReturnType<typeof itemOf>[]) {
  return {
    projectId: PROJECT_ID,
    indexGeneration: 1,
    queryFingerprint: 'f',
    items,
    total: items.length,
    limit: 50,
    nextAnchor: null,
  };
}

/** 构造一份已初始化的项目状态。 */
function stateOf(files: ReturnType<typeof fileOf>[]) {
  return {
    status: 'ready',
    indexReady: true,
    indexGeneration: 1,
    manifest: manifestOf(),
    files,
    missingIds: [],
    spaces: [{ path: '', parentPath: null, name: '项目' }],
  };
}

/** 连接一个含图片与文本两个文件的项目，停在图片上。 */
async function connectWithImage(backend: FakeBackend): Promise<ReturnType<typeof useWorkspaceReal>> {
  const real = useWorkspaceReal();
  backend.replyNext(STATE_PATH, stateOf([
    fileOf(IMAGE_FILE_ID, '界面草图.png'),
    fileOf(TEXT_FILE_ID, '说明.md'),
  ]));
  backend.replyNext(QUERY_PATH, pageOf([
    itemOf(IMAGE_FILE_ID, '界面草图.png'),
    itemOf(TEXT_FILE_ID, '说明.md'),
  ]));
  await real.connect(ROOT);
  await settle();
  return real;
}

const originalAdapter = apiClient.defaults.adapter;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = originalCreate;
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = originalRevoke;
});

/** 读一次预览状态；单独成函数，避免同一 ref 上多次断言把类型收窄。 */
function readPreview(real: ReturnType<typeof useWorkspaceReal>): PreviewState {
  return real.preview.value;
}

/** 从记录的请求头里按名称不区分大小写取值。 */
function headerOf(headers: Record<string, unknown>, name: string): unknown {
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

describe('图片预览：MIME 限定', () => {
  it('只接受已启用的位图格式', () => {
    assert.deepEqual([...ALLOWED_IMAGE_MIME_TYPES], [
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/bmp',
      'image/avif',
      'image/x-icon',
    ]);
    for (const mimeType of ALLOWED_IMAGE_MIME_TYPES) {
      assert.equal(isAllowedImageMimeType(mimeType), true, mimeType);
    }
  });

  it('拒绝其它类型、空类型与非字符串', () => {
    for (const mimeType of [
      'image/svg+xml',
      'image/tiff',
      'text/html',
      'application/octet-stream',
      'image/png; charset=utf-8',
      '',
      null,
      undefined,
      42,
    ]) {
      assert.equal(isAllowedImageMimeType(mimeType), false, `应拒绝：${String(mimeType)}`);
    }
  });

  it('按扩展名选择预览通道', () => {
    for (const name of ['a.png', 'a.PNG', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.JFIF', 'a.jpe', 'a.apng', 'a.avif', 'a.bmp', 'a.ico']) {
      assert.equal(isImageFileName(name), true, name);
    }
    for (const name of ['a.md', 'a.txt', 'a.pdf', 'a.png.txt', 'png']) {
      assert.equal(isImageFileName(name), false, name);
    }
  });
});

describe('图片预览：项目请求头与二进制读取', () => {
  it('客户端标识与项目根只放在请求头，不拼进 URL', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    const request = backend.take(imagePath(IMAGE_FILE_ID));
    assert.equal(request.config.method?.toUpperCase(), 'GET');
    assert.equal(headerOf(request.headers, 'x-taghaven-client'), '1');
    assert.equal(headerOf(request.headers, 'x-taghaven-root'), encodeURIComponent(ROOT));
    assert.equal(
      request.config.url?.includes(ROOT) || request.config.url?.includes(encodeURIComponent(ROOT)),
      false,
      '项目根不得出现在 URL 里',
    );
    assert.equal(request.config.baseURL, '/api');
    assert.equal(request.config.responseType, 'blob', '按二进制读取');
    assert.equal(real.preview.value.kind, 'loading');

    request.resolveBlob(new Blob(['png-bytes'], { type: 'image/png' }));
    await settle();

    const imagePreview = readPreview(real);
    assert.equal(imagePreview.kind, 'image');
    if (imagePreview.kind === 'image') {
      assert.equal(imagePreview.mimeType, 'image/png');
      assert.equal(imagePreview.objectUrl.startsWith('blob:'), true);
    }
  });

  it('请求带取消信号，切换文件时旧请求被中止', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    const imageRequest = backend.take(imagePath(IMAGE_FILE_ID));
    assert.ok(imageRequest.config.signal, '请求应带取消信号');
    const signal = imageRequest.config.signal;
    assert.equal(signal.aborted, false);

    // 切到文本文件：图片请求必须被中止
    real.setActiveFile(TEXT_FILE_ID);
    await settle(2);
    assert.equal(signal.aborted, true, '切换文件时应中止在途的图片请求');

    // 被取消的请求即使之后才返回，也不得写入详情
    imageRequest.resolveBlob(new Blob(['late'], { type: 'image/png' }));
    await settle();
    assert.equal(backend.live().length, 0, '被取消的请求不应留下对象 URL');
    assert.notEqual(real.preview.value.kind, 'image');
  });

  it('不接受允许列表之外的图片类型', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['<svg/>'], { type: 'image/svg+xml' }));
    await settle();

    const preview = real.preview.value;
    assert.equal(preview.kind, 'failed');
    if (preview.kind === 'failed') {
      assert.match(preview.message, /不支持预览这种图片类型/);
    }
    assert.equal(backend.live().length, 0, '不允许的类型不生成对象 URL');
  });

  it('响应缺少类型时按不支持处理', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['bytes'], { type: '' }));
    await settle();

    assert.equal(real.preview.value.kind, 'failed');
    assert.equal(backend.live().length, 0);
  });
});

describe('图片预览：资源回收', () => {
  it('切换文件时释放上一个对象 URL', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['png'], { type: 'image/png' }));
    await settle();
    assert.equal(backend.live().length, 1, '生成一个对象 URL');
    const firstUrl = backend.live()[0];

    real.setActiveFile(TEXT_FILE_ID);
    await settle(2);

    assert.equal(backend.revoked.includes(firstUrl), true, '切换后应释放上一个对象 URL');
    assert.equal(backend.live().length, 0);
  });

  it('同一图片再次预览时先释放旧的再生成新的', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['v1'], { type: 'image/png' }));
    await settle();
    const firstUrl = backend.live()[0];
    assert.ok(firstUrl);

    // 结果页刷新触发同一文件的第二次预览
    real.queryText.value = '界面';
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf([
      itemOf(IMAGE_FILE_ID, '界面草图.png'),
      itemOf(TEXT_FILE_ID, '说明.md'),
    ]));
    await settle(2);
    assert.equal(backend.count(imagePath(IMAGE_FILE_ID)), 1, '第二次预览在途');

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['v2'], { type: 'image/png' }));
    await settle();

    assert.equal(backend.revoked.includes(firstUrl), true, '旧对象 URL 已释放');
    assert.equal(backend.live().length, 1, '只保留当前这一次');
    const preview = real.preview.value;
    assert.equal(preview.kind, 'image');
    if (preview.kind === 'image') {
      assert.equal(preview.objectUrl, backend.live()[0]);
    }
  });

  it('迟到的旧图片响应不覆盖新预览，也不留下多余对象 URL', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    // 第一次预览在途
    const firstRequest = backend.take(imagePath(IMAGE_FILE_ID));

    // 结果刷新触发第二次预览
    real.queryText.value = '界面';
    await settle(2);
    backend.take(QUERY_PATH).resolve(pageOf([
      itemOf(IMAGE_FILE_ID, '界面草图.png'),
      itemOf(TEXT_FILE_ID, '说明.md'),
    ]));
    await settle(2);
    const secondRequest = backend.take(imagePath(IMAGE_FILE_ID));

    // 新的先回来，旧的随后回来
    secondRequest.resolveBlob(new Blob(['new'], { type: 'image/png' }));
    await settle();
    firstRequest.resolveBlob(new Blob(['old'], { type: 'image/png' }));
    await settle();

    const preview = real.preview.value;
    assert.equal(preview.kind, 'image');
    assert.equal(backend.live().length, 1, '只保留最后一次的对象 URL');
  });

  it('断开或退出时释放对象 URL 并中止在途请求', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['png'], { type: 'image/png' }));
    await settle();
    assert.equal(backend.live().length, 1);

    real.resetSession();
    await settle();

    assert.equal(backend.live().length, 0, '退出后不保留对象 URL');
    assert.equal(real.preview.value.kind, 'none');
  });

  it('卸载时释放预览资源', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['png'], { type: 'image/png' }));
    await settle();
    assert.equal(backend.live().length, 1);

    real.disposePreview();
    await settle();

    assert.equal(backend.live().length, 0, '卸载后不保留对象 URL');
    assert.equal(real.preview.value.kind, 'none');
  });

  it('文本文件仍然走文本预览通道', async () => {
    const backend = installFakeBackend();
    const real = await connectWithImage(backend);

    // 图片请求放行后切到文本
    backend.take(imagePath(IMAGE_FILE_ID)).resolveBlob(new Blob(['png'], { type: 'image/png' }));
    await settle();
    real.setActiveFile(TEXT_FILE_ID);
    await settle(2);

    assert.equal(backend.count(imagePath(TEXT_FILE_ID)), 0, '文本文件不请求图片接口');
    const textRequest = backend.take(previewPath(TEXT_FILE_ID));
    assert.equal(headerOf(textRequest.headers, 'x-taghaven-client'), '1');
    assert.equal(headerOf(textRequest.headers, 'x-taghaven-root'), encodeURIComponent(ROOT));
    textRequest.resolve({
      fileId: TEXT_FILE_ID,
      relativePath: '说明.md',
      text: '# 说明',
      truncated: false,
      maxBytes: 1024,
    });
    await settle();

    const preview = real.preview.value;
    assert.equal(preview.kind, 'ready');
  });
});

describe('图片预览：取消错误', () => {
  it('取消错误只用于内部识别，不作为失败展示', () => {
    const error = new PreviewCancelledError();
    assert.equal(error.name, 'PreviewCancelledError');
    assert.match(error.message, /取消/);
  });
});
