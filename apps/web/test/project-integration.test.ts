/**
 * 真实前后端联调回归：把 task-13 验证过的业务流程固化成持久测试。
 *
 * 后端是进程内的真实 Fastify 应用（createApp + registerProjectRoutes），项目根与 SQLite
 * 都落在仓库的 `.temp/` 下隔离，测试结束后关闭应用、断开 Prisma 并删除临时目录。
 * 前端是 `apps/web/src` 里的真实模块：请求走 `api/project.ts`，状态走 `useWorkspaceReal.ts`，
 * 只把 axios 的适配器换成对本进程应用的 inject 调用，不启动任何常驻服务。
 *
 * 边界：不挂载 Vue 组件，不验证模板渲染、拖拽手势与样式；真实窗口与端到端界面行为
 * 仍需手工或端到端测试，本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/project-integration.test.ts`。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { createApp } from '../../server/src/app.js';
import { registerProjectRoutes } from '../../server/src/routes/project.js';
import { apiClient } from '../src/api/client';
import { fetchImagePreview, ProjectRequestError } from '../src/api/project';
import { useWorkspaceReal, type RealWorkspace } from '../src/workspace/useWorkspaceReal';

/** 仓库根目录。 */
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 后端 workspace 自己的依赖目录；前端测试不新增依赖，从这里加载后端实际安装的 Prisma Client。 */
const serverRequire = createRequire(fileURLToPath(new URL('../../server/package.json', import.meta.url)));

/** 后端实际安装的 Prisma Client；用后端自己的类型，前端不重复声明一份。 */
const { PrismaClient } = serverRequire('@prisma/client') as typeof import('../../server/node_modules/@prisma/client');

/** 隔离用的临时目录，位于仓库的 .temp 下（该目录不入库）。 */
const TEMP_ROOT = path.join(REPOSITORY_ROOT, '.temp');

/** Prisma schema。 */
const SCHEMA_PATH = path.join(REPOSITORY_ROOT, 'apps', 'server', 'prisma', 'schema.prisma');

/** Prisma CLI 入口：从后端 workspace 的依赖里解析，不写死 pnpm 目录名。 */
const PRISMA_CLI = serverRequire.resolve('prisma/build/index.js');

/** 测试用项目访问密钥（占位，不是真实密钥）。 */
const TEST_TOKEN = 'integration-project-token-123456';

/** 故意写错的密钥，用来核对 401。 */
const WRONG_TOKEN = 'integration-wrong-token-000000';

/** 原件一：带标签的文本文件。 */
const ORIGINAL_REPORT = '季度报告.md';

/** 原件二：没有标签的文本文件。 */
const ORIGINAL_NOTE = '笔记.txt';

/** 手输赋标时使用的标签名。 */
const TAG_NAME = '重要';

/** 等待若干次异步队列落地。 */
async function settle(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** 删除临时目录；Windows 上句柄释放可能延迟，重试几次。 */
async function removeDirectoryWithRetry(target: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** 一次联调测试的隔离环境。 */
interface IntegrationContext {
  /** 临时项目根。 */
  projectRoot: string;
  /** 真实模式的工作台状态。 */
  real: RealWorkspace;
  /** 用同一个项目根与数据库重启后端，模拟服务重启；返回新的工作台状态。 */
  restart: () => Promise<RealWorkspace>;
  /** 释放全部资源：关闭应用、断开数据库、还原适配器、删除临时目录。 */
  dispose: () => Promise<void>;
}

/** 建一个隔离环境：临时项目根、临时 SQLite、进程内应用与真实前端状态。 */
async function createContext(): Promise<IntegrationContext> {
  await fs.mkdir(TEMP_ROOT, { recursive: true });
  const tempParent = await fs.mkdtemp(path.join(TEMP_ROOT, 'tag-haven-integration-'));
  const projectRoot = path.join(tempParent, 'project');
  const databasePath = path.join(tempParent, 'integration.db');
  await fs.mkdir(projectRoot, { recursive: true });
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

  const migration = spawnSync(
    process.execPath,
    [PRISMA_CLI, 'migrate', 'deploy', '--schema', SCHEMA_PATH],
    {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
    },
  );
  assert.equal(migration.status, 0, `临时库迁移失败：${migration.stdout}\n${migration.stderr}`);

  /** 当前后端实例；重启时整体替换。 */
  let prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  let app = (
    await createApp({
      prisma,
      projectRoot,
      projectToken: TEST_TOKEN,
      registerProjectRoutes,
      logger: false,
    })
  ).app;

  // 把前端 axios 的适配器换成本进程应用；非 2xx 按 axios 规则拒绝，交给前端的错误转换。
  // 适配器始终转向「当前」应用实例，重启后自动落到新实例上。
  apiClient.defaults.adapter = async (config) => {
    const response = await app.inject({
      method: (config.method ?? 'get').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE',
      url: `${config.baseURL ?? ''}${config.url ?? ''}`,
      headers: { host: '127.0.0.1:3000', ...(config.headers as Record<string, string>) },
      remoteAddress: '127.0.0.1',
      payload: config.data === undefined ? undefined : JSON.parse(String(config.data)),
    });
    // 按请求声明的响应类型还原响应体：二进制请求给 Blob，其余给 JSON。
    const contentType = String(response.headers['content-type'] ?? '');
    const data =
      config.responseType === 'blob'
        ? new Blob([response.rawPayload], { type: contentType.split(';')[0]?.trim() ?? '' })
        : response.statusCode === 204
          ? null
          : response.json();
    const result = {
      data,
      status: response.statusCode,
      statusText: response.statusMessage ?? '',
      headers: {},
      config,
    };
    const validate = config.validateStatus ?? ((status: number) => status >= 200 && status < 300);
    if (!validate(response.statusCode)) {
      const error = new Error(`请求失败，状态码 ${response.statusCode}`) as Error & {
        isAxiosError: boolean;
        response: unknown;
        config: unknown;
      };
      error.isAxiosError = true;
      error.response = result;
      error.config = config;
      throw error;
    }
    return result;
  };

  /** 关闭当前后端并用同一个项目根与数据库重新启动，返回全新的前端状态。 */
  const restart = async (): Promise<RealWorkspace> => {
    await app.close();
    await prisma.$disconnect();
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    app = (
      await createApp({
        prisma,
        projectRoot,
        projectToken: TEST_TOKEN,
        registerProjectRoutes,
        logger: false,
      })
    ).app;
    return useWorkspaceReal();
  };

  /** 只释放一次。 */
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    apiClient.defaults.adapter = undefined;
    await app.close();
    await prisma.$disconnect();
    await removeDirectoryWithRetry(tempParent);
  };

  return { projectRoot, real: useWorkspaceReal(), restart, dispose };
}

test('真实前后端联调：初始化、纳管、检索、赋标、预览与失败分流', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  // 1. 连接未初始化的项目根
  await real.connect(TEST_TOKEN);
  assert.equal(real.phase.value, 'uninitialized', `期望未初始化，实际 ${real.phase.value}`);
  assert.equal(real.rows.value.length, 0);

  // 2. 显式初始化空项目
  real.initName.value = '联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);

  // 3. 写入原件 → 扫描候选 → 显式纳管
  await fs.writeFile(
    path.join(context.projectRoot, 'files', ORIGINAL_REPORT),
    '# 季度报告\n\n营收增长 12%。\n',
    'utf8',
  );
  await fs.writeFile(path.join(context.projectRoot, 'files', ORIGINAL_NOTE), '随手记。\n', 'utf8');
  await real.loadCandidates();
  const newPaths = [...(real.candidates.value?.newPaths ?? [])].sort();
  assert.deepEqual(newPaths, [ORIGINAL_NOTE, ORIGINAL_REPORT].sort(), '候选应列出两个未纳管原件');
  for (const candidate of newPaths) {
    await real.adopt(candidate);
  }
  assert.equal(real.totalCount.value, 2, `纳管后总数应为 2：${real.failure.value}`);

  // 4. 空查询浏览全部
  await real.reload();
  assert.equal(real.visibleCount.value, 2);
  assert.equal(real.queryError.value, null);

  // 5. 手输赋标：由服务端新建标签
  real.toggleSelect(real.rows.value[0].id);
  real.tagDraft.value = TAG_NAME;
  real.submitDraft();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.equal(real.tagOptions.value.includes(TAG_NAME), true, '服务端应新建标签');
  assert.equal(real.tagDraft.value, '', '提交后清空输入');

  // 6. 按标签检索
  real.queryText.value = `tag:${TAG_NAME}`;
  await settle();
  await settle();
  assert.equal(real.queryError.value, null);
  assert.equal(real.visibleCount.value, 1, '只有带该标签的文件命中');

  // 7. 语法错误：不发请求，保留上一次结果
  real.queryText.value = 'tag:';
  await settle();
  assert.notEqual(real.queryError.value, null);
  assert.equal(real.visibleCount.value, 1, '解析失败时保留上一次结果');
  real.queryText.value = '';
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 2);

  // 8. 空间范围由服务端附加；根空间是空串，必须整体不带 space 字段
  real.selectedSpace.value = '';
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 2, '根空间覆盖全部');
  assert.equal(real.failure.value, '', `根空间不应报错：${real.failure.value}`);

  // 9. 详情与受限文本预览
  const reportRow = real.rows.value.find((row) => row.name === ORIGINAL_REPORT);
  assert.ok(reportRow, '应有季度报告这一行');
  real.setActiveFile(reportRow.id);
  await settle();
  await settle();
  await settle();
  const preview = real.preview.value;
  assert.equal(preview.kind, 'ready', `预览状态：${preview.kind} ${JSON.stringify(preview)}`);
  if (preview.kind === 'ready') {
    assert.match(preview.text, /季度报告/);
  }

  // 10. 解除标签
  const tagged = real.rows.value.find((row) => row.tags.length > 0);
  assert.ok(tagged, '应有带标签的文件');
  real.setActiveFile(tagged.id);
  await settle();
  const tagId = real.activeFileTags.value[0]?.id;
  assert.ok(tagId, '详情应带一个在用标签');
  real.removeActiveTag(tagId);
  await settle();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.equal(real.activeFileTags.value.length, 0, '解除后不再有标签');

  // 11. 密钥无效：明确失败，不回退示例数据
  const rowsBefore = real.rows.value.length;
  await real.connect(WRONG_TOKEN);
  assert.equal(real.phase.value, 'auth-failed', `期望密钥无效，实际 ${real.phase.value}`);
  assert.match(real.failure.value, /密钥/);
  assert.equal(real.rows.value.length, rowsBefore, '失败后列表保持原样，没有示例数据混入');

  // 12. 重新用正确密钥连接可恢复
  await real.connect(TEST_TOKEN);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.visibleCount.value, 2);
});

/** 最小合法 PNG（1×1 透明像素）的字节。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** 伪装成图片的 SVG：文件头不是受支持的图片，必须被服务端拒绝。 */
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

test('真实前后端联调：图片预览的 MIME、字节、错误与文本预览互不影响', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect(TEST_TOKEN);
  real.initName.value = '图片联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);

  // 写入三种原件：PNG、伪装成图片的 SVG、文本
  await fs.writeFile(path.join(context.projectRoot, 'files', '界面草图.png'), PNG_BYTES);
  await fs.writeFile(path.join(context.projectRoot, 'files', '矢量图.png'), SVG_BYTES);
  await fs.writeFile(path.join(context.projectRoot, 'files', ORIGINAL_REPORT), '# 季度报告\n', 'utf8');
  await real.loadCandidates();
  for (const candidate of [...(real.candidates.value?.newPaths ?? [])]) {
    await real.adopt(candidate);
  }
  assert.equal(real.totalCount.value, 3, `纳管后总数应为 3：${real.failure.value}`);
  await settle();

  // 1. PNG：返回真实字节与识别出的 MIME
  const imageRow = real.rows.value.find((row) => row.name === '界面草图.png');
  assert.ok(imageRow, `应有图片这一行：${real.rows.value.map((row) => row.name).join(', ')}`);
  real.setActiveFile(imageRow.id);
  await settle();
  await settle();
  const imagePreview = real.preview.value;
  assert.equal(imagePreview.kind, 'image', `预览状态：${imagePreview.kind}`);
  if (imagePreview.kind === 'image') {
    assert.equal(imagePreview.mimeType, 'image/png', '类型应由服务端按文件头识别');
    assert.equal(imagePreview.objectUrl.startsWith('blob:'), true, '用对象 URL 承载，不把密钥放进 URL');
  }

  // 2. 伪装成图片的 SVG：服务端按文件头拒绝，中文原因如实展示
  const svgRow = real.rows.value.find((row) => row.name === '矢量图.png');
  assert.ok(svgRow);
  real.setActiveFile(svgRow.id);
  await settle();
  await settle();
  const svgPreview = real.preview.value;
  assert.equal(svgPreview.kind, 'failed', `SVG 应被拒绝，实际：${svgPreview.kind}`);
  if (svgPreview.kind === 'failed') {
    assert.match(svgPreview.message, /[\u4e00-\u9fff]/, '失败原因应为中文');
    assert.equal(/不支持预览这种图片类型/.test(svgPreview.message), false, '原因来自服务端，不是前端兜底文案');
  }

  // 3. 文本文件仍走文本预览，与图片互不影响
  const textRow = real.rows.value.find((row) => row.name === ORIGINAL_REPORT);
  assert.ok(textRow);
  real.setActiveFile(textRow.id);
  await settle();
  await settle();
  const textPreview = real.preview.value;
  assert.equal(textPreview.kind, 'ready', `文本预览状态：${textPreview.kind}`);
  if (textPreview.kind === 'ready') {
    assert.match(textPreview.text, /季度报告/);
  }

  // 4. 不存在的文件标识：404 中文原因，且不带任何密钥在 URL 里
  await assert.rejects(
    () => fetchImagePreview(TEST_TOKEN, 'ffffffff-0000-4000-8000-000000000000'),
    (error: unknown) => {
      assert.ok(error instanceof ProjectRequestError);
      assert.equal(error.statusCode, 404);
      assert.match(error.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
});

test('真实前后端联调：外部移动后重新绑定，标签与预览随身份保留', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect(TEST_TOKEN);
  real.initName.value = '重绑定项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);

  // 纳管一个原件并给它赋标签
  const originalPath = path.join(context.projectRoot, 'files', ORIGINAL_REPORT);
  await fs.writeFile(originalPath, '# 季度报告\n\n营收增长 12%。\n', 'utf8');
  await real.loadCandidates();
  await real.adopt(ORIGINAL_REPORT);
  await settle();
  const fileId = real.rows.value.find((row) => row.name === ORIGINAL_REPORT)?.id;
  assert.ok(fileId, '应纳管季度报告');

  real.toggleSelect(fileId);
  real.tagDraft.value = TAG_NAME;
  real.submitDraft();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.equal(real.tagOptions.value.includes(TAG_NAME), true);

  // 1. 在外部把原件移到另一个目录：身份不变，原件缺失
  const movedPath = path.join(context.projectRoot, 'files', '归档', ORIGINAL_REPORT);
  await fs.mkdir(path.dirname(movedPath), { recursive: true });
  await fs.rename(originalPath, movedPath);
  await real.loadCandidates();
  await settle();

  // 候选扫描只更新缺失标记；列表行来自查询快照，需要重新读取状态才会反映缺失
  await real.reload();
  await settle();
  const missingRow = real.rows.value.find((row) => row.id === fileId);
  assert.equal(missingRow?.present, false, '移动后原件应标记为缺失');
  assert.equal(real.rebindCandidates.value.includes(`归档/${ORIGINAL_REPORT}`), true, '新路径应出现在候选里');

  // 2. 未显式指定时不自动绑定；目标不在候选里时只在本地提示
  assert.equal(await real.rebind(fileId, '不存在的路径.md'), false);
  assert.equal(real.feedback.value?.ok, false);

  // 3. 显式重新绑定：标识、标签不变，路径更新
  const rebound = await real.rebind(fileId, `归档/${ORIGINAL_REPORT}`);
  assert.equal(rebound, true, real.feedback.value?.message);
  await settle();
  const reboundRow = real.rows.value.find((row) => row.id === fileId);
  assert.ok(reboundRow, '文件标识保持不变');
  assert.equal(reboundRow.name, ORIGINAL_REPORT);
  assert.equal(reboundRow.spaceText, '归档', '所在空间随新路径更新');
  assert.equal(reboundRow.present, true, '绑定后原件重新在线');
  assert.deepEqual(
    reboundRow.tags.map((tag) => tag.name),
    [TAG_NAME],
    '标签随身份保留',
  );

  // 4. 绑定后预览恢复正常
  real.setActiveFile(fileId);
  await settle();
  await settle();
  const preview = real.preview.value;
  assert.equal(preview.kind, 'ready', `绑定后预览状态：${preview.kind}`);
  if (preview.kind === 'ready') {
    assert.match(preview.text, /季度报告/);
  }
});

test('真实前后端联调：重启后标签、空间与预览仍然一致', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect(TEST_TOKEN);
  real.initName.value = '重启项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);

  await fs.writeFile(
    path.join(context.projectRoot, 'files', ORIGINAL_REPORT),
    '# 季度报告\n\n营收增长 12%。\n',
    'utf8',
  );
  await real.loadCandidates();
  await real.adopt(ORIGINAL_REPORT);
  await settle();

  const fileId = real.rows.value.find((row) => row.name === ORIGINAL_REPORT)?.id;
  assert.ok(fileId);
  real.toggleSelect(fileId);
  real.tagDraft.value = TAG_NAME;
  real.submitDraft();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);

  // 重启后端：同一项目根、同一数据库，前端状态全新建立
  const restarted = await context.restart();
  await restarted.connect(TEST_TOKEN);
  assert.equal(restarted.phase.value, 'ready', restarted.failure.value);
  await settle();

  const row = restarted.rows.value.find((item) => item.id === fileId);
  assert.ok(row, `重启后文件仍在：${restarted.rows.value.map((item) => item.id).join(', ')}`);
  assert.equal(row.name, ORIGINAL_REPORT);
  assert.deepEqual(row.tags.map((tag) => tag.name), [TAG_NAME], '重启后标签仍在');
  assert.equal(restarted.tagOptions.value.includes(TAG_NAME), true, '重启后词典仍在');
  assert.equal(restarted.indexReady.value, true, '重启后索引与 JSON 同代');

  // 重启后按标签检索仍然命中
  restarted.queryText.value = `tag:${TAG_NAME}`;
  await settle();
  await settle();
  assert.equal(restarted.visibleCount.value, 1, '重启后按标签检索仍命中');

  // 重启后预览仍可读
  restarted.setActiveFile(fileId);
  await settle();
  await settle();
  const preview = restarted.preview.value;
  assert.equal(preview.kind, 'ready', `重启后预览状态：${preview.kind}`);
  if (preview.kind === 'ready') {
    assert.match(preview.text, /季度报告/);
  }
});

after(() => {
  // 兜底：任何未释放的环境都还原适配器，避免影响同进程里的其它测试。
  apiClient.defaults.adapter = undefined;
});