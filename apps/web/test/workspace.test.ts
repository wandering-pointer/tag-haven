/**
 * 工作台内存示例模式与筛选核心的交互回归测试。
 *
 * 覆盖范围：条件树在内存里的求值、名称与路径规则、列表展示数据，以及选择、多选、
 * 按名称赋标（追加、移除、替换）、快捷组、手输不建预设、实际标签使用量与计数、按标签快速筛选、
 * 拖拽这些页面状态操作。这些都是纯状态逻辑，断言的是「给定输入应得到什么结果」。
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
import { formatByteSize, formatLocalDateTime } from '../src/workspace/format';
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
  isTagFilterActive,
  nextQueryTextForTag,
  parentDirectoryOf,
  spaceTextOf,
  tagCountsOf,
  tagFilterTextOf,
  tagOptionsOf,
  toFileRow,
  usedTagsOf,
} from '../src/workspace/model';
import { createDemoProject } from '../src/workspace/demoData';
import { useWorkspaceDemo } from '../src/workspace/useWorkspaceDemo';
import type { WorkspaceController } from '../src/workspace/model';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 示例文件标识：季度经营报告，带「报告」「重要」。 */
const FILE_QUARTER_REPORT = 'file-01';

/** 示例文件标识：年度经营报告，位于「报告/2025」，带「报告」「归档」。 */
const FILE_ANNUAL_REPORT = 'file-02';

/** 示例文件标识：会议纪要，位于文件根，带「待整理」。 */
const FILE_MEETING = 'file-03';

/** 示例文件标识：界面草图，位于「设计」，带「灵感」「参考」。 */
const FILE_SKETCH = 'file-04';

/** 示例文件标识：搬家清单，位于文件根，带「待整理」。 */
const FILE_MOVING = 'file-08';

/** 示例文件标识：供应商报价，位于「报告/2025」，带「重要」。 */
const FILE_QUOTE = 'file-09';

/** 示例文件标识：网页采集-配色参考，带「灵感」与非预设标签「采集」。 */
const FILE_CAPTURE = 'file-10';

/** 示例文件标识：旧版界面方案，带非预设文件标签「旧版方案」与「归档」。 */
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

/** 标签标识：归档。 */
const TAG_ARCHIVE = 'tag-archive';

/** 标签标识：已删除的旧版方案预设。 */
const TAG_REMOVED = 'tag-old';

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

/** 给选中的文件追加一个预设标签，并返回反馈。 */
function assignTag(demo: WorkspaceController, tagId: string, fileIds: string[]): string {
  demo.selectedIds.value = fileIds;
  demo.assignTagToSelection(tagId);
  return demo.feedback.value?.message ?? '';
}

/** 给选中的文件追加一个快捷组，并返回反馈。 */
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

/** 取演示文件上的标签名。 */
function tagsOf(demo: WorkspaceController, fileId: string): string[] {
  demo.setActiveFile(fileId);
  return demo.activeFileTags.value.map((tag) => tag.name);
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

  it('目录按完整路径段比较，不误收同名前缀的兄弟目录', () => {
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
    assert.equal(isInSpace('报告', '', true), true, '空目标覆盖全部目录');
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

  it('标签筛选文本对名称做引号转义，激活判断接受等价手写', () => {
    assert.equal(tagFilterTextOf('重要'), 'tag:"重要"');
    assert.equal(tagFilterTextOf('待 整理'), 'tag:"待 整理"');
    assert.equal(tagFilterTextOf('a+b'), 'tag:"a+b"');
    assert.equal(tagFilterTextOf('带"引号"'), 'tag:"带\\"引号\\""');
    assert.equal(isTagFilterActive('tag:"重要"', '重要'), true);
    assert.equal(isTagFilterActive(' tag:重要 ', '重要'), true);
    assert.equal(isTagFilterActive('tag:重要 + 报告', '重要'), false);
    assert.equal(nextQueryTextForTag('', '待 整理'), 'tag:"待 整理"');
    assert.equal(nextQueryTextForTag('tag:"待 整理"', '待 整理'), '');
    assert.equal(nextQueryTextForTag('tag:重要', '重要'), '');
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

  it('时间按本地时区展示，解析不了时原样返回', () => {
    const local = new Date(2025, 2, 14, 10, 5);
    assert.equal(formatLocalDateTime(local.toISOString()), '2025/03/14 10:05');
    assert.equal(formatLocalDateTime('不是时间'), '不是时间');
  });
});

describe('工作台：条件树求值', () => {
  it('空查询浏览全部', () => {
    const demo = createDemo();
    const { files } = createDemoProject();
    const result = filterFileIds('', { files });
    assert.equal(result.ids.size, TOTAL_FILE_COUNT);
    assert.equal(result.error, null);
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('业务示例 tag:重要 + 报告 取标签与关键词的交集', () => {
    const { files } = createDemoProject();
    const result = filterFileIds('tag:重要 + 报告', { files });
    assert.deepEqual([...result.ids].sort(), [FILE_QUARTER_REPORT, FILE_QUOTE].sort());
  });

  it('只有标签而文件名、目录、标题都不含关键词时不命中', () => {
    const { files } = createDemoProject();
    const result = filterFileIds('tag:报告 + 年度', { files });
    assert.deepEqual([...result.ids], [FILE_ANNUAL_REPORT]);
  });

  it('关键词在文件名、目录、网页标题任一字段做子串匹配，不跨字段拼接', () => {
    const { files } = createDemoProject();
    const context = { files };

    assert.deepEqual([...filterFileIds('季度', context).ids], [FILE_QUARTER_REPORT]);
    assert.deepEqual(
      [...filterFileIds('2025', context).ids].sort(),
      [FILE_ANNUAL_REPORT, FILE_QUOTE].sort(),
    );
    assert.deepEqual([...filterFileIds('配色参考', context).ids], [FILE_CAPTURE]);
    assert.deepEqual([...filterFileIds('csv报告', context).ids], [], '文件名与目录不拼成一个词');
  });

  it('关键词匹配不区分大小写与全角半角', () => {
    const { files } = createDemoProject();
    const context = { files };
    assert.deepEqual([...filterFileIds('QUERY', context).ids], ['file-06']);
    assert.deepEqual([...filterFileIds('ｑｕｅｒｙ', context).ids], ['file-06']);
  });

  it('标签按文件标签精确匹配，未知名称命中空集；非预设的文件标签仍可命中', () => {
    const { files } = createDemoProject();
    const context = { files };

    assert.equal(filterFileIds('tag:重要', context).ids.size, 2);
    assert.deepEqual([...filterFileIds('tag:不存在的标签', context).ids], []);
    assert.deepEqual(
      [...filterFileIds('tag:旧版方案', context).ids],
      [FILE_OLD_DESIGN],
      '文件带着非预设的同名标签时仍按文件标签命中',
    );
    assert.deepEqual(
      [...filterFileIds('tag:采集', context).ids],
      [FILE_CAPTURE],
      '非预设的文件标签同样可以筛选',
    );
    assert.deepEqual([...filterFileIds('tag:重要文件', context).ids], [], '不做模糊匹配');
  });

  it('space: 含后代目录，dir: 只含本目录', () => {
    const { files } = createDemoProject();
    const context = { files };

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
    const { files } = createDemoProject();
    const context = { files };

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
    const { files } = createDemoProject();
    const context = { files };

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

describe('工作台：目录范围与列表展示', () => {
  /** 示例文件按原件修改时间降序的预期顺序（修改时间相同按文件标识升序）。 */
  const MODIFIED_DESC_IDS = [
    'file-12',
    'file-10',
    'file-01',
    'file-07',
    'file-03',
    'file-05',
    'file-04',
    'file-06',
    'file-08',
    'file-09',
    'file-02',
    'file-11',
  ];

  it('初始状态选中根目录并浏览全部，按原件修改时间降序、文件标识升序', () => {
    const demo = createDemo();
    assert.equal(demo.selectedSpace.value, '', '默认选中根目录');
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
    assert.equal(demo.totalCount.value, TOTAL_FILE_COUNT);
    assert.equal(demo.queryError.value, null);
    assert.equal(demo.browsing.value.sortBy, 'modifiedAt');
    assert.equal(demo.browsing.value.sortOrder, 'desc');

    const ids = demo.rows.value.map((row) => row.id);
    assert.deepEqual(ids, MODIFIED_DESC_IDS, '按原件修改时间倒序排列');
  });

  it('从详情跳转到嵌套目录时选中原文件', async () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_ANNUAL_REPORT);
    demo.revealDirectory();
    await settle();
    assert.equal(demo.selectedSpace.value, '报告/2025');
    assert.equal(demo.activeFileId.value, FILE_ANNUAL_REPORT);
    assert.deepEqual(demo.selectedIds.value, [FILE_ANNUAL_REPORT]);
  });

  it('目录范围含后代目录，根目录默认包含全部文件', async () => {
    const demo = createDemo();
    demo.selectedSpace.value = '报告';
    await settle();
    assert.deepEqual(
      resultIds(demo),
      [FILE_QUARTER_REPORT, FILE_ANNUAL_REPORT, FILE_QUOTE].sort(),
      '选中「报告」同时包含「报告/2025」下的后代文件',
    );

    demo.selectedSpace.value = '报告/2025';
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_ANNUAL_REPORT, FILE_QUOTE].sort());

    demo.selectedSpace.value = '设计';
    await settle();
    assert.deepEqual(resultIds(demo), ['file-04', 'file-05', FILE_OLD_DESIGN].sort());

    demo.selectedSpace.value = '';
    await settle();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT, '根目录包含全部后代文件');

    demo.selectedSpace.value = null;
    await settle();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('查询与目录范围叠加', async () => {
    const demo = createDemo();
    demo.queryText.value = 'tag:报告';
    demo.selectedSpace.value = '报告/2025';
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_ANNUAL_REPORT]);
  });

  it('文件行按当前目录截去前缀，保留完整相对路径，并展示大小、更新时间与文件自己的标签', () => {
    const { files } = createDemoProject();
    const file = fileOf(files, FILE_OLD_DESIGN);
    assert.ok(file);
    const row = toFileRow(file, true);
    assert.equal(row.name, '旧版界面方案.md');
    assert.equal(row.spaceText, '设计');
    assert.equal(row.relativePath, '设计/旧版界面方案.md');
    assert.equal(row.sizeText, '5.0 KB');
    assert.deepEqual(
      row.tags.map((tag) => tag.name),
      ['旧版方案', '归档'],
      '文件标签独立于预设，不因预设删除而被过滤',
    );

    const rootFile = fileOf(files, FILE_MEETING)!;
    assert.equal(toFileRow(rootFile, true).spaceText, '根目录');
    assert.deepEqual(toFileRow(fileOf(files, FILE_UNTAGGED)!, true).tags, []);

    assert.equal(spaceTextOf('', ''), '当前目录', '根目录下直属文件显示当前目录');
    assert.equal(spaceTextOf('报告/2025', '报告'), '2025', '后代文件显示相对当前目录的剩余路径');
    assert.equal(spaceTextOf('Docs/Sub', 'Docs'), 'Sub', '截取后保留目录名原始大小写');
    assert.equal(spaceTextOf('报告/2025', '报告/2025'), '当前目录');
    assert.equal(spaceTextOf('设计', '报告'), '设计', '不属于当前目录时退回完整目录');
    assert.equal(spaceTextOf('', null), '根目录', '未限定目录时根层文件显示根目录');
    assert.equal(spaceTextOf('报告/2025', null), '报告/2025');

    const demo = createDemo();
    const reportRow = demo.rows.value.find((item) => item.id === FILE_ANNUAL_REPORT);
    assert.equal(reportRow?.spaceText, '报告/2025', '默认根目录下显示完整相对目录');
    demo.selectedSpace.value = '报告';
    const nestedRow = demo.rows.value.find((item) => item.id === FILE_ANNUAL_REPORT);
    assert.equal(nestedRow?.spaceText, '2025');
    const directRow = demo.rows.value.find((item) => item.id === FILE_QUARTER_REPORT);
    assert.equal(directRow?.spaceText, '当前目录');
  });

  it('目录树按比较键排序并统计子树文件数', () => {
    const demo = createDemo();
    const tree = demo.spaceTree.value;
    assert.equal(tree.path, '');
    assert.equal(tree.name, '根目录');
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

  it('目录计数覆盖每一层祖先目录', () => {
    const { files } = createDemoProject();
    const counts = countFilesBySpace(files);
    assert.equal(counts.get(''), TOTAL_FILE_COUNT);
    assert.equal(counts.get('报告'), 3);
    assert.equal(counts.get('报告/2025'), 2);
    assert.equal(counts.get('设计'), 3);

    const tree = buildSpaceTree(['报告/2025'], counts, '根');
    assert.equal(tree.children[0]?.name, '报告');
  });

  it('候选项包含预设与实际文件标签，已删除的预设不单独出现', () => {
    const demo = createDemo();
    assert.deepEqual(demo.tagOptions.value, [
      '重要',
      '报告',
      '待整理',
      '灵感',
      '归档',
      '参考',
      '采集',
      '旧版方案',
    ]);
    assert.equal(demo.tagOptions.value.includes('旧版方案'), true, '文件仍带着该名称');
    assert.deepEqual(demo.spaceOptions.value, ['代码', '报告', '报告/2025', '设计', '采集']);
    assert.equal(demo.spaceOptions.value.includes(''), false);
  });

  it('实际使用量按文件标签派生，预设计数只算清单里的同名预设', () => {
    const demo = createDemo();
    const used = demo.usedTags.value;
    const countOf = (name: string): number => used.find((entry) => entry.name === name)?.count ?? 0;
    assert.equal(countOf('参考'), 4);
    assert.equal(countOf('灵感'), 3);
    assert.equal(countOf('重要'), 2);
    assert.equal(countOf('报告'), 2);
    assert.equal(countOf('待整理'), 2);
    assert.equal(countOf('归档'), 2);
    assert.equal(countOf('采集'), 1, '非预设的文件标签也计入');
    assert.equal(countOf('旧版方案'), 1, '非预设的文件标签也计入');

    const counts = demo.tagsInUse.value;
    assert.equal(counts.find((entry) => entry.tag.id === TAG_IMPORTANT)?.fileCount, 2);
    assert.equal(counts.find((entry) => entry.tag.id === TAG_TODO)?.fileCount, 2);
    assert.equal(counts.some((entry) => entry.tag.name === '旧版方案'), false, '已删除的预设不在面板里');
    assert.equal(counts.length, 6, '只展示清单里的预设');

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
    const usedFromFiles = usedTagsOf(files);
    assert.equal(tagCountsOf(manifest, usedFromFiles).length, 6);
    assert.equal(tagOptionsOf(manifest, usedFromFiles).length, 8);
    assert.equal(groupsOf(manifest).length, 2);
  });
});

describe('工作台：无标签筛选', () => {
  it('默认关闭；开启后只保留没有标签的文件，关闭后恢复全部', async () => {
    const demo = createDemo();
    assert.equal(demo.untagged.value, false);

    demo.setUntagged(true);
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_UNTAGGED]);
    assert.equal(demo.totalCount.value, 1);
    assert.equal(demo.browsing.value.total, 1);

    demo.setUntagged(false);
    await settle();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('无标签与查询条件、目录范围取交集', async () => {
    const demo = createDemo();
    demo.setUntagged(true);

    demo.selectedSpace.value = '采集';
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_UNTAGGED], '采集目录里只有草稿没有标签');

    demo.selectedSpace.value = '报告';
    await settle();
    assert.deepEqual(resultIds(demo), [], '报告目录下没有无标签文件');

    demo.selectedSpace.value = '';
    demo.queryText.value = '草稿';
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_UNTAGGED], '关键词与无标签取交集');

    demo.queryText.value = 'tag:参考';
    await settle();
    assert.deepEqual(resultIds(demo), [], '带标签的文件与无标签条件交集为空');

    demo.queryText.value = '';
    demo.setUntagged(false);
    await settle();
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('无标签文件赋标后保留在原位，重新筛选时才移出', async () => {
    const demo = createDemo();
    demo.setUntagged(true);
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_UNTAGGED]);

    demo.dropOnFile(FILE_UNTAGGED, { kind: 'tag', tagId: TAG_IMPORTANT });
    await settle();
    assert.deepEqual(resultIds(demo), [FILE_UNTAGGED]);
    assert.equal(demo.rows.value[0].tags.length, 1);
    demo.setUntagged(false);
    await settle();
    demo.setUntagged(true);
    await settle();
    assert.equal(demo.visibleCount.value, 0);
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

  it('setSelection 整体替换选择并去重，支持独占与范围选择', () => {
    const demo = createDemo();
    demo.setSelection([FILE_MEETING, FILE_SKETCH, FILE_MEETING]);
    assert.deepEqual(demo.selectedIds.value, [FILE_MEETING, FILE_SKETCH]);
    assert.equal(demo.selectedCount.value, 2);

    demo.setSelection([FILE_MOVING]);
    assert.deepEqual(demo.selectedIds.value, [FILE_MOVING]);

    demo.setSelection([]);
    assert.equal(demo.selectedCount.value, 0);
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

describe('工作台：按标签快速筛选', () => {
  it('点击标签写入精确条件，再次点击清空', async () => {
    const demo = createDemo();
    demo.filterByTag('重要');
    await settle();
    assert.equal(demo.queryText.value, 'tag:"重要"');
    assert.equal(demo.queryError.value, null);
    assert.deepEqual(resultIds(demo), [FILE_QUARTER_REPORT, FILE_QUOTE].sort());

    demo.filterByTag('重要');
    await settle();
    assert.equal(demo.queryText.value, '');
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });

  it('标签名含空格与运算符时正确转义，筛选结果与手动查询一致', async () => {
    const demo = createDemo();
    demo.filterByTag('灵感 + 参考');
    await settle();
    assert.equal(demo.queryText.value, 'tag:"灵感 + 参考"');
    assert.equal(demo.visibleCount.value, 0, '不存在的复合名称按精确名称匹配');
    assert.equal(demo.queryError.value, null);

    demo.filterByTag('参考');
    await settle();
    assert.deepEqual(
      resultIds(demo),
      ['file-04', 'file-05', 'file-06', 'file-07'].sort(),
    );
  });

  it('手输等价查询时点击同名标签会清空筛选', async () => {
    const demo = createDemo();
    demo.queryText.value = 'tag:重要';
    await settle();
    demo.filterByTag('重要');
    await settle();
    assert.equal(demo.queryText.value, '');
    assert.equal(demo.visibleCount.value, TOTAL_FILE_COUNT);
  });
});

describe('工作台：赋标', () => {
  it('给选中的文件追加预设标签，重复赋标无变化', () => {
    const demo = createDemo();
    assert.equal(assignTag(demo, TAG_IDEA, [FILE_MEETING]), '已给 1 个文件赋上「灵感」');
    assert.equal(demo.feedback.value?.ok, true);
    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理', '灵感']);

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

  it('赋标会更新业务更新时间并把标签并入文件，不创建预设', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_UNTAGGED);
    const before = demo.activeFile.value?.updatedText;
    assignTag(demo, TAG_IMPORTANT, [FILE_UNTAGGED]);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['重要']);
    assert.notEqual(demo.activeFile.value?.updatedText, before);
    assert.equal(
      demo.tagsInUse.value.some((entry) => entry.tag.name === '重要'),
      true,
    );
  });

  it('没有目标文件或标签不存在时拒绝', () => {
    const demo = createDemo();
    const noTarget = assignTag(demo, TAG_IMPORTANT, []);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(noTarget, /没有选中文件/);

    assignTag(demo, 'tag-不存在', [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(demo.feedback.value?.message ?? '', /不存在/);

    assignTag(demo, TAG_REMOVED, [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(demo.feedback.value?.message ?? '', /不存在/);

    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理'], '拒绝时不应改文件');
  });

  it('手输赋标只改文件标签，不新建或复活预设', () => {
    const demo = createDemo();
    const presetCount = demo.tagsInUse.value.length;

    const added = assignByName(demo, '  待整理 ', [FILE_UNTAGGED]);
    assert.match(added, /已给 1 个文件赋上「待整理」/);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['待整理']);

    const created = assignByName(demo, '新标签', [FILE_UNTAGGED]);
    assert.match(created, /「新标签」/);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['待整理', '新标签']);
    assert.equal(demo.tagOptions.value.includes('新标签'), true, '新名称成为筛选候选');
    assert.equal(
      demo.tagsInUse.value.some((entry) => entry.tag.name === '新标签'),
      false,
      '手输不创建预设',
    );
    assert.equal(
      demo.usedTags.value.some((entry) => entry.name === '新标签' && entry.count === 1),
      true,
      '实际使用量派生出新名称',
    );
    assert.equal(demo.tagDraft.value, '', '提交后清空输入框');

    const again = assignByName(demo, '新标签', [FILE_UNTAGGED]);
    assert.match(again, /重复赋标无变化/, '再次输入同名不会重复写入');
    assert.equal(demo.tagsInUse.value.length, presetCount, '预设数量始终不变');
  });

  it('手输已删除的预设名不会重新创建预设，只把名称写到文件上', () => {
    const demo = createDemo();
    const message = assignByName(demo, '旧版方案', [FILE_MEETING]);
    assert.match(message, /「旧版方案」/);
    assert.equal(tagsOf(demo, FILE_MEETING).includes('旧版方案'), true);
    assert.equal(
      demo.tagsInUse.value.some((entry) => entry.tag.name === '旧版方案'),
      false,
      '已删除的预设不会复活',
    );
  });

  it('手输名称为空时拒绝', () => {
    const demo = createDemo();
    for (const input of ['', '   ']) {
      const message = assignByName(demo, input, [FILE_MEETING]);
      assert.equal(demo.feedback.value?.ok, false);
      assert.match(message, /标签名不能为空/);
    }
    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理']);

    const noTarget = assignByName(demo, '新标签', []);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(noTarget, /没有选中文件/);
    assert.equal(demo.tagOptions.value.includes('新标签'), false, '没有目标文件时不写入');
  });

  it('applyNames 默认追加到选中项，支持移除与替换', async () => {
    const demo = createDemo();
    demo.selectedIds.value = [FILE_UNTAGGED];

    assert.equal(await demo.applyNames(['甲', '乙']), true);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['甲', '乙']);
    assert.match(demo.feedback.value?.message ?? '', /已给 1 个文件赋上「甲」、「乙」/);

    assert.equal(await demo.applyNames(['乙'], 'remove'), true);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['甲']);
    assert.match(demo.feedback.value?.message ?? '', /已从 1 个文件移除「乙」/);

    assert.equal(await demo.applyNames(['丙'], 'replace'), true);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['丙']);
    assert.match(demo.feedback.value?.message ?? '', /已把 1 个文件的标签设为「丙」/);

    assert.equal(await demo.applyNames([], 'replace'), true);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), []);
    assert.match(demo.feedback.value?.message ?? '', /设为（空）/);

    assert.equal(
      demo.tagsInUse.value.some((entry) => ['甲', '乙', '丙'].includes(entry.tag.name)),
      false,
      '批量操作不创建预设',
    );
    assert.equal(
      demo.usedTags.value.some((entry) => entry.name === '丙'),
      false,
      '清空后实际使用量不再包含旧标签',
    );
  });

  it('applyNames 显式指定文件时只操作这些文件，空名称与非法名称拒绝', async () => {
    const demo = createDemo();
    demo.selectedIds.value = [FILE_MEETING];
    assert.equal(await demo.applyNames(['临时'], 'append', [FILE_MOVING]), true);
    assert.deepEqual(tagsOf(demo, FILE_MOVING), ['待整理', '临时']);
    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理'], '未指定的选中项不受影响');

    assert.equal(await demo.applyNames([], 'append'), false);
    assert.match(demo.feedback.value?.message ?? '', /标签名不能为空/);
    assert.equal(await demo.applyNames([], 'remove'), false);
    assert.equal(await demo.applyNames(['带\u0000控制符'], 'append'), false);
    assert.match(demo.feedback.value?.message ?? '', /控制字符/);

    assert.equal(await demo.applyNames(['没有目标'], 'append', []), false);
    assert.match(demo.feedback.value?.message ?? '', /没有选中文件/);
  });

  it('移除不存在的标签时提示无需移除且不改文件', async () => {
    const demo = createDemo();
    const ok = await demo.applyNames(['不存在'], 'remove', [FILE_UNTAGGED]);
    assert.equal(ok, true);
    assert.match(demo.feedback.value?.message ?? '', /没有「不存在」，无需移除/);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), []);
  });

  it('快捷组展开成独立标签名写入文件', () => {
    const demo = createDemo();
    const message = assignGroup(demo, GROUP_INBOX, [FILE_UNTAGGED]);
    assert.match(message, /快捷组「待处理」的 2 个标签/);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['待整理', '灵感']);
  });

  it('快捷组不存在或没有目标文件时拒绝', () => {
    const demo = createDemo();
    assignGroup(demo, 'group-不存在', [FILE_MEETING]);
    assert.equal(demo.feedback.value?.ok, false);
    assignGroup(demo, GROUP_INBOX, []);
    assert.equal(demo.feedback.value?.ok, false);
    assert.match(demo.feedback.value?.message ?? '', /没有选中文件/);
  });

  it('常用组可就地创建新标签加入，已有同名标签时直接复用', async () => {
    const demo = createDemo();
    assert.equal(await demo.addTagToGroup(GROUP_INBOX, '组内新标签'), true);
    const inbox = demo.groupsWithTags.value.find((entry) => entry.group.id === GROUP_INBOX);
    assert.ok(inbox?.tags.some((tag) => tag.name === '组内新标签'));
    assert.match(demo.feedback.value?.message ?? '', /已把标签「组内新标签」加入快捷组/);

    assert.equal(await demo.addTagToGroup(GROUP_INBOX, '组内新标签'), true);
    assert.match(demo.feedback.value?.message ?? '', /已在快捷组/);
    assert.equal(
      demo.groupsWithTags.value.find((entry) => entry.group.id === GROUP_INBOX)?.tags
        .filter((tag) => tag.name === '组内新标签').length,
      1,
      '同名标签不重复加入',
    );

    assert.equal(await demo.addTagToGroup('group-不存在', '任意'), false);
    assert.equal(demo.feedback.value?.ok, false);
    assert.equal(await demo.addTagToGroup(GROUP_INBOX, '  '), false);
    assert.match(demo.feedback.value?.message ?? '', /标签名不能为空/);
  });

  it('解除文件上的标签只改该文件，按名称匹配', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_MOVING);
    demo.removeActiveTag('待整理');
    assert.equal(demo.feedback.value?.ok, true);
    assert.equal(demo.activeFileTags.value.length, 0);

    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理'], '其他文件不受影响');

    demo.removeTagFromFile(FILE_MOVING, '不存在的标签');
    assert.equal(demo.feedback.value?.ok, true);
    assert.match(demo.feedback.value?.message ?? '', /上没有/);
  });

  it('replace 可整体改写文件标签；追加保留已有顺序', async () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_QUARTER_REPORT);
    assert.deepEqual(tagsOf(demo, FILE_QUARTER_REPORT), ['报告', '重要']);

    assert.equal(await demo.applyNames(['重要'], 'append', [FILE_QUARTER_REPORT]), true);
    assert.deepEqual(tagsOf(demo, FILE_QUARTER_REPORT), ['报告', '重要'], '已有同名标签不重复写入');

    assert.equal(
      await demo.applyNames(['归档', '报告'], 'replace', [FILE_QUARTER_REPORT]),
      true,
    );
    assert.deepEqual(tagsOf(demo, FILE_QUARTER_REPORT), ['归档', '报告']);
  });

  it('详情面板可以按名称解除当前文件上的标签', () => {
    const demo = createDemo();
    demo.setActiveFile(FILE_QUARTER_REPORT);
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.name).sort(),
      ['报告', '重要'].sort(),
    );
    demo.removeActiveTag('重要');
    assert.deepEqual(
      demo.activeFileTags.value.map((tag) => tag.name),
      ['报告'],
    );
  });

  it('拖拽赋标支持预设标签、手输名称与快捷组，只作用在松手的那一行', () => {
    const demo = createDemo();
    demo.dropOnFile(FILE_UNTAGGED, { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.equal(demo.feedback.value?.ok, true);
    assert.equal(demo.activeFileId.value, FILE_UNTAGGED, '松手后详情切到该文件');
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['重要']);

    demo.dropOnFile(FILE_UNTAGGED, { kind: 'name', name: '拖拽名称' });
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['重要', '拖拽名称']);
    assert.equal(
      demo.tagsInUse.value.some((entry) => entry.tag.name === '拖拽名称'),
      false,
      '拖拽名称不创建预设',
    );

    demo.dropOnFile(FILE_MEETING, { kind: 'group', groupId: GROUP_INBOX });
    assert.equal(demo.activeFileId.value, FILE_MEETING);
    assert.deepEqual(tagsOf(demo, FILE_MEETING), ['待整理', '灵感']);

    demo.dropOnFile(FILE_UNTAGGED, { kind: 'tag', tagId: TAG_REMOVED });
    assert.equal(demo.feedback.value?.ok, false);
    assert.deepEqual(tagsOf(demo, FILE_UNTAGGED), ['重要', '拖拽名称'], '已删除预设的拖拽被拒绝');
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
  it('预设标签、手输名称与快捷组载荷可读取、松手时取出并清除', () => {
    setDragPayload({ kind: 'tag', tagId: TAG_IMPORTANT });
    assert.deepEqual(getDragPayload(), { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.deepEqual(takeDragPayload(), { kind: 'tag', tagId: TAG_IMPORTANT });
    assert.equal(getDragPayload(), null, '松手后载荷清空');

    setDragPayload({ kind: 'name', name: '手输名称' });
    assert.deepEqual(takeDragPayload(), { kind: 'name', name: '手输名称' });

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
