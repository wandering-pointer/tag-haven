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
import { createApp, type RegisterProjectRoutes } from '../../server/src/app.js';
import { registerProjectRoutes } from '../../server/src/routes/project.js';
import { apiClient } from '../src/api/client';
import {
  addFileTags,
  fetchImagePreview,
  fetchProjectState,
  ProjectRequestError,
  reorderFileTags,
  removeFileTags,
  replaceFileTags,
} from '../src/api/project';
import { toFileRow } from '../src/workspace/model';
import { createDemoProject } from '../src/workspace/demoData';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import { useWorkspaceReal, type RealWorkspace } from '../src/workspace/useWorkspaceReal';
import { createTagColor } from '../src/workspace/tagPalette';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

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
async function createContext(
  options: { openFile?: (absolutePath: string) => Promise<void> } = {},
): Promise<IntegrationContext> {
  await fs.mkdir(TEMP_ROOT, { recursive: true });
  const tempParent = await fs.mkdtemp(path.join(TEMP_ROOT, 'tag-haven-integration-'));
  const projectRoot = path.join(tempParent, 'project');
  const databasePath = path.join(tempParent, 'integration.db');
  await fs.writeFile(databasePath, '', { flag: 'wx' });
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
  /** 注入系统打开替身，避免联调测试真正调起外部程序。 */
  const registerRoutes: RegisterProjectRoutes =
    options.openFile === undefined
      ? registerProjectRoutes
      : (instance, deps) =>
          registerProjectRoutes(instance, { ...deps, openFile: options.openFile });
  let app = (
    await createApp({
      prisma,
      projectRoot,
      registerProjectRoutes: registerRoutes,
      logger: false,
    })
  ).app;

  // 把前端 axios 的适配器换成本进程应用；非 2xx 按 axios 规则拒绝，交给前端的错误转换。
  // 适配器始终转向「当前」应用实例，重启后自动落到新实例上。
  apiClient.defaults.adapter = async (config) => {
    const response = await app.inject({
      method: (config.method ?? 'get').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE',
      url: `${config.baseURL ?? ''}${config.url ?? ''}`,
      query: config.params,
      headers: { host: '127.0.0.1:3000', ...(config.headers as Record<string, string>) },
      remoteAddress: '127.0.0.1',
      payload: config.data instanceof Blob ? Buffer.from(await config.data.arrayBuffer())
        : config.data === undefined ? undefined : JSON.parse(String(config.data)),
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
        registerProjectRoutes: registerRoutes,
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

test('拖入多文件自动纳管，重名不覆盖，移动后保留标识和选择', async (t) => {
  const context = await createContext();
  t.after(context.dispose);
  const { real, projectRoot } = context;
  await real.connect();
  real.initName.value = '拖放';
  await real.initialize();
  await real.addSpace('收藏/资料');
  await settle();
  real.browse({ mode: 'pages', pageSize: 1 });
  await settle();
  const files = [new File(['内容'], '甲.txt'), new File(['二'], '乙.txt'), new File(['重复'], '甲.txt')];
  const first = await real.transferFiles({ files }, '');
  assert.ok(first, real.feedback.value?.message);
  assert.equal(real.feedback.value?.ok, false);
  const ids = [...real.selectedIds.value];
  assert.equal(ids.length, 2);
  assert.equal(await fs.readFile(path.join(projectRoot, 'files/甲.txt'), 'utf8'), '内容');
  await real.applyNames(['保留标签'], 'append', ids);
  await settle();
  assert.equal(await real.transferFiles({ ids }, '收藏/资料'), first, real.feedback.value?.message);
  assert.equal(real.selectedSpace.value, '收藏/资料');
  assert.deepEqual(real.selectedIds.value, ids);
  assert.equal(real.activeFileId.value, first);
  assert.equal(real.rows.value[0]?.tags[0]?.name, '保留标签');
  await assert.rejects(fs.stat(path.join(projectRoot, 'files/甲.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(projectRoot, 'files/收藏/资料/甲.txt'), 'utf8'), '内容');
  assert.equal(await real.transferFiles({ files: [files[0]!] }, '../'), undefined);
  await context.restart();
  await real.connect();
  real.browse({ pageSize: 20 });
  await settle();
  assert.equal(real.rows.value.length, 2);
  assert.ok(real.rows.value.every((row) => ids.includes(row.id) && row.relativePath.startsWith('收藏/资料/')));
});

test('目录、勾选纳管、列表翻页、文件备注与标签配色跨重启联调', async (t) => {
  const context = await createContext();
  t.after(context.dispose);
  const { real, projectRoot } = context;
  await real.connect();
  real.initName.value = '工作台回归';
  await real.initialize();
  assert.ok(await real.addSpace('图集/封面'));
  await settle();
  assert.ok(real.spaceOptions.value.includes('图集/封面'));
  const paths = ['b.txt', 'a.txt', '图集/封面/c.txt', 'd.txt'];
  for (const name of paths) await fs.writeFile(path.join(projectRoot, 'files', name), name);
  await real.loadCandidates();
  await real.adopt(paths.slice(0, 3));
  assert.deepEqual(real.candidates.value?.newPaths, ['d.txt']);
  assert.equal(real.visibleCount.value, 1);
  real.selectedSpace.value = '图集';
  await settle();
  assert.equal(real.visibleCount.value, 1, '选中「图集」递归包含「图集/封面」下的后代文件');
  real.selectedSpace.value = '';
  await settle();
  assert.equal(real.visibleCount.value, 3, '根目录包含根层与全部后代文件');
  real.toggleSelectAllVisible();
  assert.ok(await real.applyNames(['选中', '待审']));
  const id = real.rows.value[0].id;
  assert.ok(await real.saveNote(id, '一行\n二行'));
  const color = createTagColor('#1477AB');
  assert.ok(await real.lexicon.createTag('选中', color));
  const reopened = await context.restart();
  await reopened.connect();
  assert.deepEqual(reopened.lexicon.tags.value[0].color, color);
  assert.equal(reopened.usedTags.value.find((tag) => tag.name === '选中')?.count, 3);
  assert.equal(reopened.selectedSpace.value, '', '重连后默认选中根目录');
  assert.equal(reopened.totalCount.value, 3, '根目录递归浏览全部后代文件');
  reopened.setActiveFile(id);
  assert.equal(reopened.activeFile.value?.note, '一行\n二行');
  reopened.browse({ mode: 'pages', pageSize: 1, sortBy: 'name', sortOrder: 'asc', page: 2 });
  await settle();
  assert.deepEqual(reopened.rows.value.map((row) => row.name), ['b.txt']);
  reopened.browse({ mode: 'infinite' });
  await settle();
  reopened.loadMore();
  await settle();
  assert.deepEqual(reopened.rows.value.map((row) => row.name), ['a.txt', 'b.txt']);
});

test('真实前后端联调：初始化、纳管、检索、赋标、预览与失败分流', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  // 1. 免密连接未初始化的默认项目根
  await real.connect();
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

  // 5. 手输赋标：只写文件标签，不创建预设
  real.toggleSelect(real.rows.value[0].id);
  real.tagDraft.value = TAG_NAME;
  real.submitDraft();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.equal(real.tagOptions.value.includes(TAG_NAME), true, '手输标签应出现在候选中');
  assert.equal(
    real.lexicon.tags.value.some((tag) => tag.name === TAG_NAME),
    false,
    '手输赋标不创建预设标签',
  );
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

  // 8. 根目录是空串，递归范围覆盖全部后代；两份文件都在根层。
  real.selectedSpace.value = '';
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 2, '根目录包含两个直属文件');
  assert.equal(real.failure.value, '', `根目录不应报错：${real.failure.value}`);

  // 9. 只看无标签：与根目录、查询条件取交集
  real.setUntagged(true);
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 1, '无标签筛选只保留没有标签的文件');
  assert.equal(real.rows.value[0]?.tags.length, 0);
  real.queryText.value = `tag:${TAG_NAME}`;
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 0, '带标签的条件与无标签筛选交集为空');
  real.queryText.value = '';
  real.setUntagged(false);
  await settle();
  await settle();
  assert.equal(real.visibleCount.value, 2);
  const rootRow = real.rows.value.find((row) => row.name === ORIGINAL_REPORT);
  assert.equal(rootRow?.relativePath, ORIGINAL_REPORT, '列表行保留完整相对路径');
  assert.equal(rootRow?.spaceText, '当前目录', '根目录下直属文件显示当前目录');

  // 10. 详情与受限文本预览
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

  // 11. 解除标签
  const tagged = real.rows.value.find((row) => row.tags.length > 0);
  assert.ok(tagged, '应有带标签的文件');
  real.setActiveFile(tagged.id);
  await settle();
  const tagName = real.activeFileTags.value[0]?.name;
  assert.ok(tagName, '详情应带一个标签');
  real.removeActiveTag(tagName);
  await settle();
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.equal(real.activeFileTags.value.length, 0, '解除后不再有标签');

  // 12. 切换到另一个未初始化目录：按请求头切换项目根，旧项目数据被清空
  const otherRoot = path.join(path.dirname(context.projectRoot), 'other-project');
  await fs.mkdir(otherRoot, { recursive: true });
  await real.connect(otherRoot);
  assert.equal(real.phase.value, 'uninitialized', `期望未初始化，实际 ${real.phase.value}`);
  assert.equal(real.rows.value.length, 0, '切换项目后不保留旧项目列表');
  assert.equal(real.initName.value, 'other-project');
  real.initName.value = '第二个项目';
  await real.connect(otherRoot);
  assert.equal(real.initName.value, '第二个项目', '重试同一目录保留手填名称');
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.totalCount.value, 0, '新项目没有旧项目的文件');

  // 13. 切回默认根与显式传入当前项目绝对路径都能恢复
  await real.connect();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.visibleCount.value, 2);
  await real.connect(context.projectRoot);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.visibleCount.value, 2);
  assert.equal(
    real.rows.value.some((row) => row.name === ORIGINAL_REPORT),
    true,
    '显式项目根能找到原项目文件',
  );

  // 14. 非法的相对路径项目根：明确失败，不回退示例数据
  await real.connect('relative/project');
  assert.equal(real.phase.value, 'failed', `期望失败，实际 ${real.phase.value}`);
  assert.match(real.failure.value, /[\u4e00-\u9fff]/);
  assert.equal(real.rows.value.length, 0, '失败后不展示任何项目或示例数据');
});

test('真实前后端联调：批量模式、快捷组、预设独立与单文件标签契约', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect();
  real.initName.value = '赋标联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);

  // 两个原件，全部纳管
  await fs.writeFile(path.join(context.projectRoot, 'files', '甲.txt'), '甲', 'utf8');
  await fs.writeFile(path.join(context.projectRoot, 'files', '乙.txt'), '乙', 'utf8');
  await real.loadCandidates();
  for (const candidate of [...(real.candidates.value?.newPaths ?? [])].sort()) {
    await real.adopt(candidate);
  }
  assert.equal(real.totalCount.value, 2, `纳管后总数应为 2：${real.failure.value}`);
  const fileIds = real.rows.value.map((row) => row.id);
  assert.equal(fileIds.length, 2);

  // 预设标签与快捷组仍由清单维护
  assert.equal(await real.lexicon.createTag('预设甲'), true);
  assert.equal(await real.lexicon.createTag('预设乙'), true);
  const presetA = real.lexicon.tags.value.find((tag) => tag.name === '预设甲');
  const presetB = real.lexicon.tags.value.find((tag) => tag.name === '预设乙');
  assert.ok(presetA && presetB);
  assert.equal(await real.lexicon.createGroup('组合'), true);
  const group = real.lexicon.groups.value.find((item) => item.name === '组合');
  assert.ok(group);
  assert.equal(await real.lexicon.setGroupTags(group.id, [presetA.id, presetB.id]), true);

  // 手输标签只写文件，不新增预设
  real.setSelection(fileIds);
  const presetCount = real.lexicon.tags.value.length;
  assert.equal(await real.applyNames(['手输标签'], 'append'), true, real.feedback.value?.message);
  assert.equal(real.lexicon.tags.value.length, presetCount, '手输不创建预设');
  for (const id of fileIds) {
    assert.deepEqual(
      real.rows.value.find((row) => row.id === id)?.tags.map((tag) => tag.name),
      ['手输标签'],
    );
  }

  // 批量追加、移除与替换
  assert.equal(await real.applyNames(['批量甲', '批量乙'], 'append'), true, real.feedback.value?.message);
  assert.deepEqual(
    real.rows.value.find((row) => row.id === fileIds[0])?.tags.map((tag) => tag.name),
    ['手输标签', '批量甲', '批量乙'],
  );
  assert.equal(await real.applyNames(['批量乙'], 'remove'), true, real.feedback.value?.message);
  assert.deepEqual(
    real.rows.value.find((row) => row.id === fileIds[0])?.tags.map((tag) => tag.name),
    ['手输标签', '批量甲'],
  );
  const targetId = fileIds[0] as string;
  assert.equal(
    await real.applyNames(['替换后'], 'replace', [targetId]),
    true,
    real.feedback.value?.message,
  );
  assert.deepEqual(
    real.rows.value.find((row) => row.id === targetId)?.tags.map((tag) => tag.name),
    ['替换后'],
  );

  // 按快捷组赋标：组展开成预设名称追加到文件
  real.setSelection([targetId]);
  real.assignGroupToSelection(group.id);
  await settle();
  await settle();
  assert.equal(real.feedback.value?.ok, true, real.feedback.value?.message);
  assert.deepEqual(
    real.rows.value.find((row) => row.id === targetId)?.tags.map((tag) => tag.name),
    ['替换后', '预设甲', '预设乙'],
  );

  // 常用组就地添加新标签：不存在则先创建预设再加入，已有同名标签直接复用
  assert.equal(
    await real.addTagToGroup(group.id, '组内新标签'),
    true,
    real.feedback.value?.message,
  );
  const addedTag = real.lexicon.tags.value.find((tag) => tag.name === '组内新标签');
  assert.ok(addedTag);
  assert.ok(
    real.lexicon.groups.value.find((item) => item.id === group.id)?.tagIds.includes(addedTag.id),
  );
  assert.equal(await real.addTagToGroup(group.id, '预设甲'), true);
  assert.equal(
    real.lexicon.groups.value
      .find((item) => item.id === group.id)
      ?.tagIds.filter((tagId) => tagId === presetA.id).length,
    1,
    '同名标签不重复加入',
  );

  // 预设改名与物理删除都不改写已有文件标签
  assert.equal(await real.lexicon.renameTag(presetA.id, '预设甲改'), true);
  assert.equal(await real.lexicon.deleteTag(presetB.id), true);
  assert.equal(
    real.lexicon.tags.value.some((tag) => tag.id === presetB.id),
    false,
    '删除后预设从清单中移除',
  );
  assert.equal(
    real.lexicon.groups.value.find((item) => item.id === group.id)?.tagIds.includes(presetB.id),
    false,
    '删除后预设从快捷组移出',
  );
  assert.deepEqual(
    real.rows.value.find((row) => row.id === targetId)?.tags.map((tag) => tag.name),
    ['替换后', '预设甲', '预设乙'],
    '改名或删除预设不影响文件标签',
  );

  // 单文件增、删、改统一传 tags:string[]
  const state = await fetchProjectState(null);
  assert.equal(state.status, 'ready');
  if (state.status !== 'ready') {
    return;
  }
  const file = state.files.find((item) => item.fileId === targetId);
  assert.ok(file);
  const added = await addFileTags(null, targetId, {
    tags: ['单加'],
    expectedManifestRevision: state.manifest.revision,
    expectedFileRevision: file.revision,
  });
  assert.equal(added.manifestChanged, false);
  assert.deepEqual(added.file.tags, ['替换后', '预设甲', '预设乙', '单加']);
  const replaced = await replaceFileTags(null, targetId, {
    tags: ['只留'],
    expectedManifestRevision: state.manifest.revision,
    expectedFileRevision: added.file.revision,
  });
  assert.deepEqual(replaced.file.tags, ['只留']);
  const removed = await removeFileTags(null, targetId, {
    tags: ['只留'],
    expectedManifestRevision: state.manifest.revision,
    expectedFileRevision: replaced.file.revision,
  });
  assert.deepEqual(removed.file.tags, []);

  // 重新载入后界面与 JSON 事实一致
  await real.reload();
  await settle();
  assert.deepEqual(
    real.rows.value.find((row) => row.id === targetId)?.tags.map((tag) => tag.name),
    [],
  );
  assert.equal(real.phase.value, 'ready');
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

  await real.connect();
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
  // 文件名仅决定候选资格，实际内容仍由图片预览通道核验。
  assert.equal(real.imageFiles.value.length, 2);
  assert.equal(await real.revealImage(imageRow.id), '');
  assert.equal(real.activeFileId.value, imageRow.id);
  await settle();
  await settle();
  const imagePreview = real.preview.value;
  assert.equal(imagePreview.kind, 'image', `预览状态：${imagePreview.kind}`);
  if (imagePreview.kind === 'image') {
    assert.equal(imagePreview.mimeType, 'image/png', '类型应由服务端按文件头识别');
    assert.equal(imagePreview.objectUrl.startsWith('blob:'), true, '用对象 URL 承载，不把项目根放进 URL');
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

  // 4. 不存在的文件标识：404 中文原因，且不把项目根放进 URL
  await assert.rejects(
    () => fetchImagePreview(null, 'ffffffff-0000-4000-8000-000000000000'),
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

  await real.connect();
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
  assert.equal(reboundRow.relativePath, `归档/${ORIGINAL_REPORT}`, '完整相对路径随新路径更新');
  assert.equal(reboundRow.spaceText, '归档', '所在目录随新路径更新');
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

test('真实前后端联调：用系统默认程序打开原件并显示成功或失败反馈', async (t) => {
  const openedPaths: string[] = [];
  let failOpen = false;
  const context = await createContext({
    openFile: async (absolutePath) => {
      if (failOpen) {
        throw new Error('spawn failed');
      }
      openedPaths.push(absolutePath);
    },
  });
  t.after(async () => {
    await context.dispose();
  });
  const { real } = context;

  await real.connect();
  real.initName.value = '系统打开联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  await fs.writeFile(
    path.join(context.projectRoot, 'files', ORIGINAL_REPORT),
    '# 季度报告\n',
    'utf8',
  );
  await real.loadCandidates();
  await real.adopt(ORIGINAL_REPORT);
  await settle();
  const fileId = real.rows.value.find((row) => row.name === ORIGINAL_REPORT)?.id;
  assert.ok(fileId);
  real.setActiveFile(fileId);

  // 前端按钮走真实控制器与接口：成功后把经核验的绝对路径交给系统打开程序。
  assert.equal(await real.openFile(fileId), true, real.feedback.value?.message);
  assert.equal(real.feedback.value?.ok, true);
  assert.match(real.feedback.value?.message ?? '', /系统默认程序/);
  assert.deepEqual(openedPaths, [path.join(context.projectRoot, 'files', ORIGINAL_REPORT)]);

  // 系统打开程序失败：前端如实展示服务端中文原因，连接保持可用。
  failOpen = true;
  assert.equal(await real.openFile(fileId), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.match(real.feedback.value?.message ?? '', /无法用系统默认程序打开/);
  assert.equal(real.phase.value, 'ready');
});

test('真实前后端联调：重启后标签、目录与预览仍然一致', async (t) => {
  const context = await createContext();
  const { real } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect();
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
  await restarted.connect();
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

test('真实前后端联调：原件改名、删除、标签重排保序与缩略图刷新键', async (t) => {
  const context = await createContext();
  const { real, projectRoot } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect();
  real.initName.value = '文件操作联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);

  const filesDir = path.join(projectRoot, 'files');
  await fs.writeFile(path.join(filesDir, '甲.txt'), '甲原文', 'utf8');
  await fs.writeFile(path.join(filesDir, '乙.txt'), '乙原文', 'utf8');
  await fs.writeFile(path.join(filesDir, '丙.txt'), '丙原文', 'utf8');
  await real.loadCandidates();
  for (const candidate of [...(real.candidates.value?.newPaths ?? [])].sort()) {
    await real.adopt(candidate);
  }
  await settle();
  assert.equal(real.totalCount.value, 3, `纳管后总数应为 3：${real.failure.value}`);

  const rowOf = (name: string) => real.rows.value.find((row) => row.name === name);
  const idA = rowOf('甲.txt')?.id;
  const idB = rowOf('乙.txt')?.id;
  const idC = rowOf('丙.txt')?.id;
  assert.ok(idA && idB && idC, '应能按名称找到三个文件');

  // 1. 缩略图刷新键由原件修改时间与大小组成，原件变化后随刷新更新；缺失原件时为空串。
  const stateBefore = await fetchProjectState(null);
  assert.equal(stateBefore.status, 'ready');
  if (stateBefore.status !== 'ready') {
    return;
  }
  const fileA = stateBefore.files.find((item) => item.fileId === idA);
  assert.ok(fileA?.observation);
  const rowA = rowOf('甲.txt');
  assert.equal(
    rowA?.thumbnailKey,
    `${fileA.observation.modifiedAt}|${fileA.observation.sizeBytes}`,
    '列表行的缩略图键来自原件 mtime 与 size',
  );
  const oldKeyB = rowOf('乙.txt')?.thumbnailKey ?? '';

  // 2. 赋标顺序写入后列表、详情与示例都按文件标签顺序展示，不按名称重排。
  assert.equal(
    await real.applyNames(['甲一', '甲二'], 'append', [idA]),
    true,
    real.feedback.value?.message,
  );
  assert.equal(
    await real.applyNames(['乙一', '乙二'], 'append', [idB]),
    true,
    real.feedback.value?.message,
  );
  await settle();
  assert.deepEqual(
    rowOf('甲.txt')?.tags.map((tag) => tag.name),
    ['甲一', '甲二'],
    '列表行保持赋标顺序',
  );
  real.setActiveFile(idA);
  assert.deepEqual(
    real.activeFileTags.value.map((tag) => tag.name),
    ['甲一', '甲二'],
    '详情保持文件标签顺序',
  );

  // 3. 重排标签：列表与详情立即采用服务端返回的新顺序，顺序不变时不推进修订。
  assert.equal(await real.reorderTags(idA, ['甲二', '甲一']), true, real.feedback.value?.message);
  assert.deepEqual(
    rowOf('甲.txt')?.tags.map((tag) => tag.name),
    ['甲二', '甲一'],
    '重排后列表行顺序更新',
  );
  assert.deepEqual(
    real.activeFileTags.value.map((tag) => tag.name),
    ['甲二', '甲一'],
    '重排后详情顺序更新',
  );
  const afterReorder = await fetchProjectState(null);
  assert.equal(afterReorder.status, 'ready');
  if (afterReorder.status !== 'ready') {
    return;
  }
  const reorderedA = afterReorder.files.find((item) => item.fileId === idA);
  assert.deepEqual(reorderedA?.tags, ['甲二', '甲一'], '新顺序已持久化到逐文件事实');
  await assert.rejects(
    () =>
      reorderFileTags(null, idA, {
        tags: ['甲一', '甲二'],
        expectedRevision: (reorderedA?.revision ?? 1) - 1,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ProjectRequestError);
      assert.equal(error.statusCode, 409, '旧修订号的重排请求应被拒绝');
      assert.match(error.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(
    await real.reorderTags(idA, ['甲二', '甲一']),
    true,
    real.feedback.value?.message,
  );
  assert.equal(real.feedback.value?.message, '标签顺序没有变化');
  const afterSame = await fetchProjectState(null);
  assert.equal(afterSame.status, 'ready');
  if (afterSame.status !== 'ready') {
    return;
  }
  assert.equal(
    afterSame.files.find((item) => item.fileId === idA)?.revision,
    reorderedA?.revision,
    '顺序未变时不推进文件修订',
  );

  // 4. 非法重排（增删、重复、改名）不请求服务端且不改动本地顺序。
  assert.equal(await real.reorderTags(idA, ['甲二', '不存在']), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.equal(await real.reorderTags(idA, ['甲二', '甲二']), false);
  assert.deepEqual(
    rowOf('甲.txt')?.tags.map((tag) => tag.name),
    ['甲二', '甲一'],
    '非法重排不改动本地顺序',
  );

  // 5. 重排后继续追加标签仍保留既有顺序，新标签排在末尾。
  assert.equal(
    await real.applyNames(['甲三'], 'append', [idA]),
    true,
    real.feedback.value?.message,
  );
  await settle();
  assert.deepEqual(
    rowOf('甲.txt')?.tags.map((tag) => tag.name),
    ['甲二', '甲一', '甲三'],
    '追加赋标保留既有标签顺序',
  );
  assert.deepEqual(
    real.activeFileTags.value.map((tag) => tag.name),
    ['甲二', '甲一', '甲三'],
  );

  // 6. 重命名：只换文件名不换目录，fileId 与标签保留，磁盘原件改名。
  // 先改写乙的原件内容，让重命名时重新观察到的 mtime/size 变化反映到缩略图键。
  await fs.writeFile(path.join(filesDir, '乙.txt'), '乙原文已经被改写得更长一些', 'utf8');
  assert.equal(
    await real.renameFile(idB, '乙改名.txt'),
    true,
    real.feedback.value?.message,
  );
  await settle();
  const renamedB = real.rows.value.find((row) => row.id === idB);
  assert.ok(renamedB);
  assert.equal(renamedB.name, '乙改名.txt');
  assert.equal(renamedB.relativePath, '乙改名.txt');
  assert.deepEqual(renamedB.tags.map((tag) => tag.name), ['乙一', '乙二'], '改名保留标签顺序');
  assert.notEqual(
    renamedB.thumbnailKey,
    oldKeyB,
    '原件 mtime/size 变化后缩略图键应随新观察值变化',
  );
  assert.match(renamedB.thumbnailKey, /\|/);
  assert.equal(
    (await fs.stat(path.join(filesDir, '乙改名.txt'))).isFile(),
    true,
    '磁盘上是新名称',
  );
  await assert.rejects(() => fs.stat(path.join(filesDir, '乙.txt')));

  // 名称未变：成功但提示没有变化。
  assert.equal(await real.renameFile(idB, '乙改名.txt'), true, real.feedback.value?.message);
  assert.equal(real.feedback.value?.message, '文件名没有变化');

  // 非法名称：失败反馈，原件与列表不变。
  assert.equal(await real.renameFile(idB, '非法/名称.txt'), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.equal(
    real.rows.value.find((row) => row.id === idB)?.relativePath,
    '乙改名.txt',
    '非法名称不改动当前路径',
  );

  // 目标名被占用：409 冲突后重新载入，不写回旧数据。
  assert.equal(await real.renameFile(idC, '甲.txt'), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.equal(real.rows.value.find((row) => row.id === idC)?.name, '丙.txt');
  assert.equal(real.rows.value.find((row) => row.id === idB)?.name, '乙改名.txt');

  // 7. 删除：原件、元数据与列表项一起移除，详情与选择收敛，重启后仍不存在。
  const idBeforeDelete = real.rows.value.find((row) => row.id === idC)?.id;
  assert.ok(idBeforeDelete);
  real.setActiveFile(idBeforeDelete);
  real.setSelection([idBeforeDelete, idB]);
  assert.equal(await real.deleteFile(idBeforeDelete), true, real.feedback.value?.message);
  await settle();
  assert.equal(
    real.rows.value.some((row) => row.id === idBeforeDelete),
    false,
    '删除后列表不再包含该文件',
  );
  assert.equal(real.selectedIds.value.includes(idBeforeDelete), false, '删除后选择移除该文件');
  assert.notEqual(real.activeFileId.value, idBeforeDelete, '删除后详情切到仍可见的文件');
  assert.equal(real.selectedIds.value.includes(idB), true, '其他文件选择保留');
  assert.equal(
    (await fs.readdir(filesDir)).includes('丙.txt'),
    false,
    '磁盘原件已永久删除',
  );
  assert.equal(real.phase.value, 'ready', real.failure.value);

  // 重复删除同一文件：404 中文反馈，不破坏当前状态。
  assert.equal(await real.deleteFile(idBeforeDelete), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.match(real.feedback.value?.message ?? '', /[\u4e00-\u9fff]/);

  // 8. 原件已缺失时不允许永久删除：列表保留缺失文件，缩略图键为空串，删除请求失败且不改状态。
  await fs.rm(path.join(filesDir, '甲.txt'));
  await real.refresh();
  await settle();
  assert.equal(real.rows.value.find((row) => row.id === idA)?.present, false, '原件缺失标记生效');
  assert.equal(
    real.rows.value.find((row) => row.id === idA)?.thumbnailKey,
    '',
    '原件缺失时缩略图键为空串',
  );
  assert.equal(await real.deleteFile(idA), false);
  assert.equal(real.feedback.value?.ok, false);
  assert.match(real.feedback.value?.message ?? '', /[\u4e00-\u9fff]/);
  await settle();
  assert.equal(
    real.rows.value.find((row) => row.id === idA)?.present,
    false,
    '缺失原件无法删除，列表仍保留该文件',
  );
  assert.equal(real.phase.value, 'ready', real.failure.value);

  // 9. 重启后改名与删除结果保持，剩余文件标签顺序不变。
  const restarted = await context.restart();
  await restarted.connect();
  assert.equal(restarted.phase.value, 'ready', restarted.failure.value);
  await settle();
  assert.deepEqual(
    restarted.rows.value.map((row) => row.name).sort(),
    ['乙改名.txt', '甲.txt'].sort(),
    '重启后删除结果保持，缺失原件仍保留元数据',
  );
  assert.equal(restarted.rows.value.find((row) => row.id === idA)?.present, false);
  assert.deepEqual(
    restarted.rows.value.find((row) => row.id === idB)?.tags.map((tag) => tag.name),
    ['乙一', '乙二'],
  );
});

test('真实前后端联调：同一会话内较早写响应晚到不覆盖较新结果', async (t) => {
  const context = await createContext();
  const { real, projectRoot } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect();
  real.initName.value = '并发写联调项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  const filesDir = path.join(projectRoot, 'files');
  await fs.writeFile(path.join(filesDir, '甲.txt'), '甲', 'utf8');
  await fs.writeFile(path.join(filesDir, '乙.txt'), '乙', 'utf8');
  await real.loadCandidates();
  for (const candidate of [...(real.candidates.value?.newPaths ?? [])].sort()) {
    await real.adopt(candidate);
  }
  await settle();
  const idA = real.rows.value.find((row) => row.name === '甲.txt')?.id;
  const idB = real.rows.value.find((row) => row.name === '乙.txt')?.id;
  assert.ok(idA && idB);
  assert.equal(await real.applyNames(['甲一', '甲二'], 'append', [idA]), true);
  assert.equal(await real.applyNames(['乙一', '乙二'], 'append', [idB]), true);
  await settle();

  // 把改名请求的响应扣住：服务端已处理改名，但前端暂时收不到响应。
  const baseAdapter = apiClient.defaults.adapter;
  assert.ok(baseAdapter);
  let markRenameHandled: (() => void) | null = null;
  const renameHandled = new Promise<void>((resolve) => {
    markRenameHandled = resolve;
  });
  let releaseRename: (() => void) | null = null;
  const renameGate = new Promise<void>((resolve) => {
    releaseRename = resolve;
  });
  let renameHeld = false;
  let queryCount = 0;
  apiClient.defaults.adapter = async (config) => {
    if ((config.method ?? '').toUpperCase() === 'POST' && (config.url ?? '').endsWith('/query')) {
      queryCount += 1;
    }
    const result = await baseAdapter(config);
    if (
      !renameHeld &&
      (config.method ?? '').toUpperCase() === 'PATCH' &&
      (config.url ?? '').endsWith('/name')
    ) {
      renameHeld = true;
      markRenameHandled?.();
      await renameGate;
    }
    return result;
  };

  // 先发改名（响应被扣住），再发另一文件的标签重排；重排响应先回到前端。
  const renamePromise = real.renameFile(idA, '甲改名.txt');
  await renameHandled;
  const reorderPromise = real.reorderTags(idB, ['乙二', '乙一']);
  assert.equal(await reorderPromise, true, real.feedback.value?.message);
  assert.equal(real.feedback.value?.message, '已保存标签顺序');
  assert.deepEqual(
    real.rows.value.find((row) => row.id === idB)?.tags.map((tag) => tag.name),
    ['乙二', '乙一'],
  );
  const queriesBeforeRelease = queryCount;

  // 扣住的旧改名响应此时才回来：合并文件状态，但不覆盖较新的反馈，也不重跑查询。
  releaseRename?.();
  assert.equal(await renamePromise, true, '改名本身在服务端已成功');
  await settle();
  assert.equal(real.feedback.value?.message, '已保存标签顺序', '迟到响应不覆盖较新反馈');
  assert.equal(queryCount, queriesBeforeRelease, '迟到响应不再触发后续查询');
  assert.equal(
    real.rows.value.find((row) => row.id === idA)?.name,
    '甲改名.txt',
    '迟到的成功响应仍按修订号合并文件状态',
  );
  real.setActiveFile(idB);
  assert.deepEqual(
    real.activeFileTags.value.map((tag) => tag.name),
    ['乙二', '乙一'],
    '重排结果在列表与详情保持一致',
  );
  assert.equal(real.phase.value, 'ready', real.failure.value);
});

test('真实前后端联调：旧会话的写响应晚到不污染新项目', async (t) => {
  const context = await createContext();
  const { real, projectRoot } = context;
  t.after(async () => {
    await context.dispose();
  });

  await real.connect();
  real.initName.value = '旧会话项目';
  await real.initialize();
  const filesDir = path.join(projectRoot, 'files');
  await fs.writeFile(path.join(filesDir, '旧文件.txt'), '旧内容', 'utf8');
  await real.loadCandidates();
  await real.adopt('旧文件.txt');
  await settle();
  const oldId = real.rows.value.find((row) => row.name === '旧文件.txt')?.id;
  assert.ok(oldId);

  // 扣住旧项目改名请求的响应，期间切换到另一个项目。
  const baseAdapter = apiClient.defaults.adapter;
  assert.ok(baseAdapter);
  let markRenameHandled: (() => void) | null = null;
  const renameHandled = new Promise<void>((resolve) => {
    markRenameHandled = resolve;
  });
  let releaseRename: (() => void) | null = null;
  const renameGate = new Promise<void>((resolve) => {
    releaseRename = resolve;
  });
  let renameHeld = false;
  let queryCount = 0;
  apiClient.defaults.adapter = async (config) => {
    if ((config.method ?? '').toUpperCase() === 'POST' && (config.url ?? '').endsWith('/query')) {
      queryCount += 1;
    }
    const result = await baseAdapter(config);
    if (
      !renameHeld &&
      (config.method ?? '').toUpperCase() === 'PATCH' &&
      (config.url ?? '').endsWith('/name')
    ) {
      renameHeld = true;
      markRenameHandled?.();
      await renameGate;
    }
    return result;
  };
  const staleRename = real.renameFile(oldId, '旧文件改名.txt');
  await renameHandled;

  // 切换到另一个项目并初始化、纳管一个文件。
  const otherRoot = path.join(path.dirname(projectRoot), 'other-session-project');
  await fs.mkdir(otherRoot, { recursive: true });
  await real.connect(otherRoot);
  real.initName.value = '新会话项目';
  await real.initialize();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  await fs.writeFile(path.join(otherRoot, 'files', '新文件.txt'), '新内容', 'utf8');
  await real.loadCandidates();
  await real.adopt('新文件.txt');
  await settle();
  const feedbackBefore = real.feedback.value;
  const rowsBefore = real.rows.value.map((row) => ({ id: row.id, name: row.name }));
  const queriesBeforeRelease = queryCount;

  // 旧会话的改名响应现在才回来：必须整块丢弃，不写状态、不覆盖反馈、不触发查询。
  releaseRename?.();
  assert.equal(await staleRename, false, '旧会话的响应不回报成功');
  await settle();
  assert.equal(real.phase.value, 'ready', real.failure.value);
  assert.deepEqual(
    real.rows.value.map((row) => ({ id: row.id, name: row.name })),
    rowsBefore,
    '新项目列表不被旧响应改动',
  );
  assert.deepEqual(real.feedback.value, feedbackBefore, '新项目反馈不被旧响应覆盖');
  assert.equal(queryCount, queriesBeforeRelease, '旧响应不触发新项目的后续查询');
});

test('前端状态：示例模式的重命名、删除、标签保序与缩略图键', async () => {
  const demo = useWorkspaceDemo();
  assert.equal(demo.mode, 'demo');

  // 缩略图刷新键：在线原件取 mtime|size，缺失原件与无观察值为空串。
  const { files } = createDemoProject();
  const sample = files[0];
  assert.ok(sample);
  assert.ok(sample.observation);
  assert.equal(
    toFileRow(sample, true).thumbnailKey,
    `${sample.observation.modifiedAt}|${sample.observation.sizeBytes}`,
  );
  assert.equal(toFileRow({ ...sample, present: false }, true).thumbnailKey, '');
  assert.equal(toFileRow({ ...sample, observation: undefined }, true).thumbnailKey, '');

  // 示例行与详情的标签顺序一致；重排后立即更新，追加标签排在末尾。
  const target = demo.rows.value.find((row) => row.tags.length >= 2);
  assert.ok(target, '示例里应有带多个标签的文件');
  const originalTags = target.tags.map((tag) => tag.name);
  demo.setActiveFile(target.id);
  assert.deepEqual(
    demo.activeFileTags.value.map((tag) => tag.name),
    originalTags,
    '示例列表与详情标签顺序一致',
  );
  const reversed = [...originalTags].reverse();
  assert.equal(await demo.reorderTags(target.id, reversed), true, demo.feedback.value?.message);
  assert.deepEqual(
    demo.rows.value.find((row) => row.id === target.id)?.tags.map((tag) => tag.name),
    reversed,
  );
  assert.deepEqual(
    demo.activeFileTags.value.map((tag) => tag.name),
    reversed,
    '示例重排后详情顺序更新',
  );
  assert.equal(await demo.reorderTags(target.id, ['不存在', ...reversed.slice(1)]), false);
  assert.equal(await demo.reorderTags(target.id, [reversed[0] as string, reversed[0] as string]), false);
  assert.equal(await demo.applyNames(['追加入口'], 'append', [target.id]), true);
  assert.deepEqual(
    demo.rows.value.find((row) => row.id === target.id)?.tags.map((tag) => tag.name),
    [...reversed, '追加入口'],
  );

  // 重命名只改名称不换目录，保留标签；删除把文件从示例结果移除。
  const renameTarget = demo.rows.value.find(
    (row) => row.id !== target.id && row.relativePath.includes('/'),
  );
  assert.ok(renameTarget, '示例里应有位于子目录的文件');
  const directory = renameTarget.relativePath.slice(0, renameTarget.relativePath.lastIndexOf('/'));
  const renamed = '示例新名称.txt';
  assert.equal(
    await demo.renameFile(renameTarget.id, renamed),
    true,
    demo.feedback.value?.message,
  );
  const renamedRow = demo.rows.value.find((row) => row.id === renameTarget.id);
  assert.equal(renamedRow?.relativePath, `${directory}/${renamed}`);
  assert.deepEqual(renamedRow?.tags.map((tag) => tag.name), renameTarget.tags.map((tag) => tag.name));
  assert.equal(await demo.renameFile(renameTarget.id, '  '), false);
  const totalBeforeDelete = demo.totalCount.value;
  assert.equal(await demo.deleteFile(renameTarget.id), true, demo.feedback.value?.message);
  assert.equal(demo.rows.value.some((row) => row.id === renameTarget.id), false);
  assert.equal(demo.totalCount.value, totalBeforeDelete - 1);
  assert.equal(await demo.deleteFile(renameTarget.id), false);
});

after(() => {
  // 兜底：任何未释放的环境都还原适配器，避免影响同进程里的其它测试。
  apiClient.defaults.adapter = undefined;
});
