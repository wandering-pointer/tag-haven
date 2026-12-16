/**
 * 工作台内存示例模式与筛选核心的交互回归测试。
 *
 * 覆盖范围：条件树在内存里的求值、名称与路径规则、列表展示数据，以及选择、赋标、快捷组、
 * 解除标签这些页面状态操作。这些都是纯状态逻辑，断言的是「给定输入应得到什么结果」。
 *
 * 边界：这里没有挂载任何 Vue 组件，也没有临时占位组件，不验证模板渲染、拖拽手势、
 * 样式与响应式布局，也不验证真实项目的接口数据。真实 UI 与端到端行为仍需浏览器里的手工或
 * 端到端测试，本文件不替代它们。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/workspace.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterFileIds } from '../src/workspace/filter';
import { formatByteSize, formatUtcDateTime } from '../src/workspace/format';
import {
  clearDragPayload,
  getDragPayload,
  setDragPayload,
  takeDragPayload,
} from '../src/workspace/dragState';
import {
  isInSpace,
  normalizeText,
  sanitizeTagName,
  toQuotedLeaf,
  toSpaceSegments,
} from '../src/workspace/normalize';
import {
  countFilesBySpace,
  buildSpaceTree,
  groupsOf,
  parentDirectoryOf,
  tagCountsOf,
  toFileRow,
} from '../src/workspace/model';
import { createDemoProject } from '../src/workspace/demoData';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import type { WorkspaceController } from '../src/workspace/model';

/** 示例文件标识：季度经营报告，带「报告」「重要」。 */
const FILE_QUARTER_REPORT = 'file-01';

/** 示例文件标识：年度经营报告，位于「报告/2025」，带「报告」「归档」。 */
const FILE_ANNUAL_REPORT = 'file-02';

/** 示例文件标识：会议纪要，位于文件根，带「待整理」。 */
const FILE_MEETING = 'file-03';

/** 示例文件标识：界面草图，位于「设计」。 */
const FILE_SKETCH = 'file-04';

/** 示例文件标识：搬家清单，位于文件根，带「待整理」。 */
const FILE_MOVING = 'file-08';

/** 示例文件标识：供应商报价，位于「报告/2025」，带「重要」。 */
const FILE_QUOTE = 'file-09';

/** 示例文件标识：旧版界面方案，带已停用的「旧版方案」与在用的「归档」。 */
const FILE_OLD_DESIGN = 'file-11';

/** 示例文件标识：没有任何标签的草稿。 */
const FILE_UNTAGGED = 'file-12';

/** 示例文件总数。 */
const TOTAL_FILE_COUNT = 12;

/** 标签标识：重要。 */
const TAG_IMPORTANT = 'tag-important';

/** 标签标识：待整理。 */
const TAG_TODO = 'tag-todo';

/** 标签标识：灵感。 */
const TAG_IDEA = 'tag-idea';

/** 标签标识：已停用的旧版方案。 */
const TAG_RETIRED = 'tag-old';

/** 快捷组标识：待处理（待整理 + 灵感）。 */
const GROUP_INBOX = 'group-inbox';

/** 等待一次预刷新队列落地，让依赖结果变化的选择收敛生效。 */
async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** 取出当前结果里的文件标识，按标识升序排列，便于比较。 */
function resultIds(demo: WorkspaceController): string[] {
  return demo.rows.value.map((row) => row.id).sort();
}

/** 新建一份独立的内存演示状态；每个用例各自持有，互不影响。 */
function createDemo(): WorkspaceController {
  return useWorkspaceDemo();
}

/** 给选中的文件赋一个已有标签，并返回反馈。 */
function assignTag(demo: WorkspaceController, tagId: string, fileIds: string[]): string {
  demo.selectedIds.value = fileIds;
  demo.assignTagToSelection(tagId);
  return demo.feedback.value?.message ?? '';
}

/** 给选中的文件赋一个快捷组，并返回反馈。 */
function assignGroup(demo: WorkspaceController, groupId: string, fileIds: string[]): string {
  demo.selectedIds.value = fileIds;
  demo.assignGroupToSelection(groupId);
  return demo.feedback.value?.message ?? '';
}

/** 手输赋标，并返回反馈。 */
function assignByName(demo: WorkspaceController, name: string, fileIds: string[]): string {
  demo.selectedIds.value = fileIds;
  demo.tagDraft.value = name;
  demo.submitDraft();
  return demo.feedback.value?.message ?? '';
}

/** 从示例项目里取一个文件。 */
function fileOf(files: ReturnType<typeof createDemoProject>['files'], fileId: string) {
  return files.find((file) => file.fileId === fileId);
}

describe('工作台：名称与路径规则', () => {
  it('比较键做 NFKC 归一化与不依赖地区的小写转换', () => {
    assert.equal(normalizeText('ＡＢＣ'), 'abc');
    assert.equal(normalizeText('Report'), 'report');
    assert.equal(normalizeText('报告'), '报告');
    assert.equal(normalizeText(' 报告 '), ' 报告 ', '比较键不裁剪首尾空白');
  });

  it('标签名去首尾空白后非空且不含控制字符', () => {
    assert.equal(sanitizeTagName('  重要  '), '重要');
    assert.equal(sanitizeTagName('待 整理'), '待 整理', '中间空白保留');
    assert.equal(sanitizeTagName('第一行\n第二行'), '第一行 第二行', '换行按空白处理');
    assert.equal(sanitizeTagName(''), null);
    assert.equal(sanitizeTagName('   '), null);
    assert.equal(sanitizeTagName('带\u0000控制符'), null);
    assert.equal(sanitizeTagName('带\u007F控制符'), null);
  });

  it('空间按完整路径段比较，不误收同名前缀的兄弟目录', () => {
    assert.deepEqual(toSpaceSegments('报告/2025'), ['报告', '2025']);
    assert.deepEqual(toSpaceSegments(''), []);
    assert.deepEqual(toSpaceSegments('/报告//2025/'), ['报告', '2025']);

    assert.equal(isInSpace('报告', '报告', false), true);
    assert.equal(isInSpace('报告', '报告', true), true);
    assert.equal(isInSpace('报告/2025', '报告', true), true, '含后代');
    assert.equal(isInSpace('报告/2025', '报告', false), false, '精确目录不含后代');
    assert.equal(isInSpace('报告归档', '报告', true), false, '同名前缀的兄弟目录不命中');
    assert.equal(isInSpace('报告', '报告/2025', true), false, '父目录不在子目录内');
    assert.equal(isInSpace('', '', false), true, '文件根自身');
    assert.equal(isInSpace('报告', '', true), true, '空目标覆盖全部空间');
  });

  it('引号叶子保留空白与运算符，并转义引号与反斜线', () => {
    assert.equal(toQuotedLeaf('重要 文件'), '"重要 文件"');
    assert.equal(toQuotedLeaf('a+b-c|d'), '"a+b-c|d"');
    assert.equal(toQuotedLeaf('带"引号"'), '"带\\"引号\\""');
    assert.equal(toQuotedLeaf('路径\\分隔'), '"路径\\\\分隔"');
  });

  it('相对路径拆成目录与文件名', () => {
    assert.equal(parentDirectoryOf('报告/2025/年度经营报告.pdf'), '报告/2025');
    assert.equal(parentDirectoryOf('会议纪要-0312.md'), '');
  });
});

describe('工作台：展示格式化', () => {
  it('文件大小按二进制单位换算', () => {
    assert.equal(formatByteSize(0), '0 B');
    assert.equal(formatByteSize(921), '921 B');
    assert.equal(formatByteSize(1024), '1.0 KB');
    assert.equal(formatByteSize(18_432), '18.0 KB');
    assert.equal(formatByteSize(2_418_880), '2.3 MB');
  });

  it('时间按 UTC 展示，解析不了时原样返回', () => {
    assert.equal(formatUtcDateTime('2025-03-14T10:05:00Z'), '2025/03/14 10:05 UTC');
    assert.equal(formatUtcDateTime('不是时间'), '不是时间');
  });
});

describe('工作台：条件树求值', () => {
  it('空查询浏览全部', () => {
    const demo = createDemo();
    const { manifest, files } = createDemoProject();
    const result = filterFileIds('', { files, tags: manifest.tags });
    assert.equal(result.ids.size, TOTAL_FILE_COUNT);
    assert.equal(result.error, null);
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('业务示例 tag:重要 + 报告 取标签与关键词的交集', () => {
    const { manifest, files } = createDemoProject();
    const result = filterFileIds('tag:重要 + 报告', { files, tags: manifest.tags });
    assert.deepEqual([...result.ids].sort(), [FILE_QUARTER_REPORT, FILE_QUOTE].sort());
  });

  it('只有标签而文件名、目录、标题都不含关键词时不命中', () => {
    const { manifest, files } = createDemoProject();
    const result = filterFileIds('tag:报告 + 年度', { files, tags: manifest.tags });
    assert.deepEqual([...result.ids], [FILE_ANNUAL_REPORT]);
  });

  it('关键词在文件名、目录、网页标题任一字段做子串匹配，不跨字段拼接', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };

    assert.deepEqual([...filterFileIds('季度', context).ids], [FILE_QUARTER_REPORT]);
    assert.deepEqual(
      [...filterFileIds('2025', context).ids].sort(),
      [FILE_ANNUAL_REPORT, FILE_QUOTE].sort(),
    );
    assert.deepEqual([...filterFileIds('配色参考', context).ids], ['file-10']);
    assert.deepEqual([...filterFileIds('csv报告', context).ids], [], '文件名与目录不拼成一个词');
  });

  it('关键词匹配不区分大小写与全角半角', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };
    assert.deepEqual([...filterFileIds('QUERY', context).ids], ['file-06']);
    assert.deepEqual([...filterFileIds('ｑｕｅｒｙ', context).ids], ['file-06']);
  });

  it('标签按名称精确解析，未知名称与已停用名称命中空集', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };

    assert.equal(filterFileIds('tag:重要', context).ids.size, 2);
    assert.deepEqual([...filterFileIds('tag:不存在的标签', context).ids], []);
    assert.deepEqual([...filterFileIds('tag:旧版方案', context).ids], [], '停用标签不检索');
    assert.deepEqual([...filterFileIds('tag:重要文件', context).ids], [], '不做模糊匹配');
  });

  it('space: 含后代目录，dir: 只含本目录', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };

    assert.deepEqual(
      [...filterFileIds('space:报告', context).ids].sort(),
      [FILE_QUARTER_REPORT, FILE_ANNUAL_REPORT, FILE_QUOTE].sort(),
    );
    assert.deepEqual([...filterFileIds('dir:报告', context).ids], [FILE_QUARTER_REPORT]);
    assert.deepEqual(
      [...filterFileIds('space:报告/2025', context).ids].sort(),
      [FILE_ANNUAL_REPORT, FILE_QUOTE].sort(),
    );
  });

  it('非、或、括号分组按设计语义求值', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };

    const negated = filterFileIds('-tag:重要', context);
    assert.equal(negated.ids.has(FILE_QUARTER_REPORT), false);
    assert.equal(negated.ids.has(FILE_MEETING), true);
    assert.equal(negated.ids.size, TOTAL_FILE_COUNT - 2);

    assert.deepEqual(
      [...filterFileIds('tag:重要 | tag:待整理', context).ids].sort(),
      [FILE_QUARTER_REPORT, FILE_MEETING, FILE_MOVING, FILE_QUOTE].sort(),
    );
    assert.deepEqual(
      [...filterFileIds('(tag:重要 | tag:待整理) + 报告', context).ids].sort(),
      [FILE_QUARTER_REPORT, FILE_QUOTE].sort(),
    );
  });

  it('语法错误不降级成全选，结果为空并给出中文原因', () => {
    const { manifest, files } = createDemoProject();
    const context = { files, tags: manifest.tags };

    const missingValue = filterFileIds('tag:', context);
    assert.equal(missingValue.ids.size, 0);
    assert.match(missingValue.error ?? '', /查询语法错误/);
    assert.match(missingValue.error ?? '', /[\u4e00-\u9fff]/);

    assert.equal(filterFileIds('(tag:重要', context).ids.size, 0);
    assert.notEqual(filterFileIds('(tag:重要', context).error, null);
    assert.equal(filterFileIds('unknown:值', context).ids.size, 0);
    assert.notEqual(filterFileIds('unknown:值', context).error, null);
  });
});

describe('工作台：空间范围与列表展示', () => {
  it('初始状态浏览全部，并按业务更新时间降序、文件标识升序', () => {
    const demo = createDemo();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
    assert.equal(demo.totalCount.value, TOTAL_FILE_COUNT);
    assert.equal(demo.queryError.value, null);

    const ids = demo.rows.value.map((row) => row.id);
    const updatedAt = demo.rows.value.map((row) => row.updatedText);
    assert.equal(ids[0], FILE_UNTAGGED, '业务更新时间最新的文件排在最前');
    assert.ok(
      updatedAt.every((text, index) => index === 0 || updatedAt[index - 1] >= text),
      '更新时间的展示文案随结果单调不增',
    );
  });

  it('空间范围收窄结果，根行回到全部空间', async () => {
    const demo = createDemo();
    demo.selectedSpace.value = '设计';
    await settle();
    assert.deepEqual(resultIds(demo), ['file-04', 'file-05', FILE_OLD_DESIGN].sort());

    demo.selectedSpace.value = null;
    await settle();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('查询与空间范围叠加', async () => {
    const demo = createDemo();
    demo.queryText.value = 'tag:报告';
    demo.selectedSpace.value = '报告/2025';
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_ANNUAL_REPORT]);
  });

  it('文件行展示空间、大小、更新时间与在用标签，停用标签不展示', () => {
    const { manifest, files } = createDemoProject();
    const file = fileOf(files, FILE_OLD_DESIGN);
    assert.ok(file);
    const row = toFileRow(file, manifest, true);
    assert.equal(row.name, '旧版界面方案.md');
    assert.equal(row.spaceText, '设计');
    assert.equal(row.sizeText, '5.0 KB');
    assert.deepEqual(
      row.tags.map((tag) => tag.name),
      ['归档'],
      '停用标签不展示',
    );

    assert.equal(toFileRow(fileOf(files, FILE_MEETING)!, manifest, true).spaceText, '（文件根）');
    assert.deepEqual(toFileRow(fileOf(files, FILE_UNTAGGED)!, manifest, true).tags, []);
  });

  it('空间树按比较键排序并统计子树文件数', () => {
    const demo = createDemo();
    const tree = demo.spaceTree.value;
    assert.equal(tree.path, '');
    assert.equal(tree.name, '（文件根）');
    assert.equal(tree.fileCount, TOTAL_FILE_COUNT);
    assert.deepEqual(
      tree.children.map((child) => child.name),
      ['代码', '报告', '设计', '采集'],
    );

    const report = tree.children.find((child) => child.name === '报告');
    assert.equal(report?.fileCount, 3, '含后代目录的文件数');
    assert.deepEqual(
      report?.children.map((child) => child.name),
      ['2025'],
    );
    assert.equal(report?.children[0]?.fileCount, 2);
  });

  it('空间计数覆盖每一层祖先目录', () => {
    const { files } = createDemoProject();
    const counts = countFilesBySpace(files);
    assert.equal(counts.get(''), TOTAL_FILE_COUNT);
    assert.equal(counts.get('报告'), 3);
    assert.equal(counts.get('报告/2025'), 2);
    assert.equal(counts.get('设计'), 3);

    const tree = buildSpaceTree(['报告/2025'], counts, '根');
    assert.equal(tree.children[0]?.name, '报告');
  });

  it('候选项只给在用标签与非根空间', () => {
    const demo = createDemo();
    assert.deepEqual(demo.tagOptions.value, ['重要', '报告', '待整理', '灵感', '归档', '参考']);
    assert.equal(demo.tagOptions.value.includes('旧版方案'), false);
    assert.deepEqual(demo.spaceOptions.value, ['代码', '报告', '报告/2025', '设计', '采集']);
    assert.equal(demo.spaceOptions.value.includes(''), false);
  });

  it('标签面板给出标签文件数与展开后的快捷组', () => {
    const demo = createDemo();
    const counts = demo.tagsInUse.value;
    assert.equal(counts.find((entry) => entry.tag.id === TAG_IMPORTANT)?.fileCount, 2);
    assert.equal(counts.find((entry) => entry.tag.id === TAG_TODO)?.fileCount, 2);
    assert.equal(
      counts.some((entry) => entry.tag.retired),
      false,
      '面板不展示停用标签',
    );

    const groups = demo.groupsWithTags.value;
    assert.deepEqual(
      groups.map((entry) => entry.group.name),
      ['常用', '待处理'],
    );
    assert.deepEqual(
      groups.find((entry) => entry.group.id === GROUP_INBOX)?.tags.map((tag) => tag.id),
      [TAG_TODO, TAG_IDEA],
    );

    const { manifest, files } = createDemoProject();
    assert.equal(tagCountsOf(manifest, files).length, 6);
    assert.equal(groupsOf(manifest).length, 2);
  });
});

describe('工作台：选择', () => {
  it('勾选、取消勾选与全选当前结果', () => {
    const demo = createDemo();
    demo.toggleSelect(FILE_MEETING);
    demo.toggleSelect(FILE_MOVING);
    assert.deepEqual(demo.selectedIds.value, [FILE_MEETING, FILE_MOVING]);
    assert.equal(demo.selectedCount.value, 2);
    assert.equal(demo.allVisibleSelected.value, false);

    demo.toggleSelect(FILE_MEETING);
    assert.deepEqual(demo.selectedIds.value, [FILE_MOVING]);

    demo.toggleSelectAllVisible();
    assert.equal(demo.selectedCount.value, TOTAL_FILE_COUNT);
    assert.equal(demo.allVisibleSelected.value, true);

    demo.toggleSelectAllVisible();
    assert.deepEqual(demo.selectedIds.value, []);
  });

  it('全选只覆盖当前结果，不包含被筛掉的文件', async () => {
    const demo = createDemo();
    demo.queryText.value = 'tag:重要';
    await settle();
    demo.toggleSelectAllVisible();
    assert.deepEqual(demo.selectedIds.value.sort(), [FILE_QUARTER_REPORT, FILE_QUOTE].sort());
  });

  it('结果变化后选择与详情面板收敛到当前结果', async () => {
    const demo = createDemo();
    demo.toggleSelect(FILE_MEETING);
    demo.toggleSelect(FILE_SKETCH);
    demo.setActiveFile(FILE_SKETCH);

    demo.queryText.value = 'tag:重要';
    await settle();
    assert.deepEqual(demo.selectedIds.value, [], '被筛掉的文件不再选中');
    assert.equal(demo.activeFileId.value, FILE_QUARTER_REPORT, '详情回落到结果里的第一行');

    demo.queryText.value = '';
    await settle();
    assert.equal(
      demo.activeFileId.value,
      FILE_QUARTER_REPORT,
      '回到全部后详情停留在仍可见的那一行，不回跳',
    );
  });

  it('结果为空时详情面板没有文件', async () => {
    const demo = createDemo();
    demo.queryText.value = 'tag:不存在的标签';
    await settle();
    assert.equal(demo.visibleCount.value, 0);
    assert.equal(demo.activeFile.value, null);
    assert.deepEqual(demo.activeFileTags.value, []);
    assert.equal(demo.preview.value.kind, 'none');
  });

  it('示例模式一次性给出全部结果，没有翻页与忙碌状态', () => {
    const demo = createDemo();
    assert.equal(demo.mode, 'demo');
    assert.equal(demo.hasMore.value, false);
    assert.equal(demo.busy.value, false);
    demo.loadMore();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });
});

describe('工作台：赋标', () => {
  it('给选中的文件赋已有标签，重复赋标无变化', () => {
    const demo = createDemo();
    assert.equal(assignTag(demo, TAG_IDEA, [FILE_MEETING]), '已给 1 个文件赋上「灵感」');
    assert.equal(demo.feedback.value?.ok, true);

    const again = assignTag(demo, TAG_IDEA, [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, true);
    assert.match(again, /重复赋标无变化/);
  });

  it('一次赋给多个文件时区分已变化与已有', () => {
    const demo = createDemo();
    const message = assignTag(demo, TAG_TODO, [FILE_MEETING, FILE_MOVING, FILE_UNTAGGED]);
    assert.match(message, /已给 1 个文件赋上「待整理」/);
    assert.match(message, /另有 2 个已有/);
  });

  it('赋标会更新业务更新时间并把标签并入文件', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_UNTAGGED);
    const before = demo.activeFile.value?.updatedText;
    assignTag(demo, TAG_IMPORTANT, [FILE_UNTAGGED]);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id),
      [TAG_IMPORTANT],
    );
    assert.notEqual(demo.activeFile.value?.updatedText, before);
  });

  it('没有目标文件、标签不存在或已停用时拒绝', () => {
    const demo = createDemo();
    const noTarget = assignTag(demo, TAG_IMPORTANT, []);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(noTarget, /没有选中文件/);

    assignTag(demo, 'tag-不存在', [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);

    assignTag(demo, TAG_RETIRED, [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(demo.feedback.value?.message ?? '', /不存在或已停用/);

    demo.setActiveFile(FILE_MEETING);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id),
      [TAG_TODO],
      '拒绝时不应改文件',
    );
  });

  it('手输赋标复用同名在用标签，没有同名才新建', () => {
    const demo = createDemo();
    const tagCount = demo.tagOptions.value.length;

    const reused = assignByName(demo, '  待整理 ', [FILE_UNTAGGED]);
    assert.match(reused, /已给 1 个文件赋上「待整理」/);
    assert.equal(demo.tagOptions.value.length, tagCount, '同名不新建');

    const created = assignByName(demo, '新标签', [FILE_UNTAGGED]);
    assert.match(created, /「新标签」/);
    assert.equal(demo.tagOptions.value.length, tagCount + 1);
    assert.equal(demo.tagOptions.value.includes('新标签'), true);
    assert.equal(demo.tagDraft.value, '', '提交后清空输入框');

    const again = assignByName(demo, '新标签', [FILE_UNTAGGED]);
    assert.match(again, /重复赋标无变化/, '新建后再次输入同名不再新建');
    assert.equal(demo.tagOptions.value.length, tagCount + 1);
  });

  it('手输赋标不恢复已停用的同名标签', () => {
    const demo = createDemo();
    const tagCount = demo.tagOptions.value.length;
    const message = assignByName(demo, '旧版方案', [FILE_MEETING]);
    assert.match(message, /「旧版方案」/);
    assert.equal(demo.tagOptions.value.length, tagCount + 1, '生成新标识，不复用停用项');
  });

  it('手输名称为空时拒绝', () => {
    const demo = createDemo();
    const tagCount = demo.tagOptions.value.length;
    for (const input of ['', '   ']) {
      const message = assignByName(demo, input, [FILE_MEETING]);
      assert.equal(demo.feedback.value?.ok, false);
      assert.match(message, /标签名不能为空/);
    }
    assert.equal(demo.tagOptions.value.length, tagCount);

    const noTarget = assignByName(demo, '新标签', []);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(noTarget, /没有选中文件/);
    assert.equal(demo.tagOptions.value.length, tagCount, '没有目标文件时不新建标签');
  });

  it('快捷组展开成独立标签写入文件', () => {
    const demo = createDemo();
    const message = assignGroup(demo, GROUP_INBOX, [FILE_UNTAGGED]);
    assert.match(message, /快捷组「待处理」的 2 个标签/);
    demo.setActiveFile(FILE_UNTAGGED);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id).sort(),
      [TAG_IDEA, TAG_TODO].sort(),
    );
  });

  it('快捷组不存在或没有目标文件时拒绝', () => {
    const demo = createDemo();
    assignGroup(demo, 'group-不存在', [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);
    assignGroup(demo, GROUP_INBOX, []);
    assert.equal(demo.feedback.value?.ok, false);
  });

  it('解除文件上的标签只改该文件', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_MOVING);
    demo.removeActiveTag(TAG_TODO);
    assert.equal(demo.feedback.value?.ok, true);
    assert.equal(demo.activeFileTags.value.length, 0);

    demo.setActiveFile(FILE_MEETING);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id),
      [TAG_TODO],
      '其他文件不受影响',
    );
  });

  it('详情面板可以解除当前文件上的标签', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_QUARTER_REPORT);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.name).sort(),
      ['报告', '重要'].sort(),
    );
    demo.removeActiveTag(TAG_IMPORTANT);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.name),
      ['报告'],
    );
  });

  it('拖拽赋标只作用在松手的那一行', () => {
    const demo = createDemo();
    demo.dropOnFile(FILE_UNTAGGED, { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.equal(demo.feedback.value?.ok, true);
    assert.equal(demo.activeFileId.value, FILE_UNTAGGED, '松手后详情切到该文件');
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id),
      [TAG_IMPORTANT],
    );

    demo.dropOnFile(FILE_MEETING, { kind: 'group', groupId: GROUP_INBOX });
    assert.equal(demo.activeFileId.value, FILE_MEETING);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.id).sort(),
      [TAG_IDEA, TAG_TODO].sort(),
    );
  });

  it('预览按文件给出文本，不支持的格式给出原因', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_QUARTER_REPORT);
    const ready = demo.preview.value;
    assert.equal(ready.kind, 'ready');
    if (ready.kind === 'ready') {
      assert.match(ready.text, /# 季度经营报告/);
      assert.equal(ready.truncated, false);
    }

    demo.setActiveFile(FILE_ANNUAL_REPORT);
    const failed = demo.preview.value;
    assert.equal(failed.kind, 'failed');
  });
});

describe('工作台：拖拽载荷', () => {
  it('标签与快捷组载荷可读取、松手时取出并清除', () => {
    setDragPayload({ kind: 'tag', tagId: TAG_IMPORTANT });
    assert.deepEqual(getDragPayload(), { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.deepEqual(takeDragPayload(), { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.equal(getDragPayload(), null, '松手后载荷清空');

    setDragPayload({ kind: 'group', groupId: GROUP_INBOX });
    assert.deepEqual(takeDragPayload(), { kind: 'group', groupId: GROUP_INBOX });
    assert.equal(takeDragPayload(), null);
  });

  it('拖拽取消时清除载荷', () => {
    setDragPayload({ kind: 'tag', tagId: TAG_TODO });
    clearDragPayload();
    assert.equal(getDragPayload(), null);
    assert.equal(takeDragPayload(), null);
  });
});
