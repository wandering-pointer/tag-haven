/**
 * 工作台内存示例数据。
 * 全部内容是写死在代码里的演示数据：标识是固定字符串而不是随机 UUID，预览文本是手写的，
 * 没有任何文件来自真实磁盘，也不写回后端。真实项目接入后由接口数据替换本文件。
 *
 * 这些数据只用于「内存示例」模式；真实项目模式不会读取本文件。
 */

import type { ProjectGroup, ProjectManifest, ProjectTag, PublicFile } from '../api/project';

/** 示例项目标识。 */
export const DEMO_PROJECT_ID = 'demo-project';

/** 教程通过稳定标识定位示例文件。 */
export const IMPORTANT_ID = 'tag-important';
export const REPORT_FOLDER = '报告';
export const MEETING_ID = 'file-03';
export const ICON_ID = 'file-04';
/** 语言包使用示例中的实际文件路径。 */
export const MEETING_PATH = '会议纪要-0312.md';
export const ICON_PATH = '设计/项目图标.svg';
/** 随前端分发的项目图标。 */
export const ICON_URL = '/app-icon.svg';

/** 示例项目的固定时间。 */
const DEMO_TIME = '2025-03-16T06:20:00Z';

/** 示例标签词典。 */
const DEMO_TAGS: ProjectTag[] = [
  { id: IMPORTANT_ID, name: '重要' },
  { id: 'tag-report', name: '报告' },
  { id: 'tag-todo', name: '待整理' },
  { id: 'tag-idea', name: '灵感' },
  { id: 'tag-archive', name: '归档' },
  { id: 'tag-reference', name: '参考' },
];

/** 示例快捷组。 */
const DEMO_GROUPS: ProjectGroup[] = [
  { id: 'group-common', name: '常用', tagIds: ['tag-important', 'tag-report'] },
  { id: 'group-inbox', name: '待处理', tagIds: ['tag-todo', 'tag-idea'] },
];

/** 示例文件。 */
const DEMO_FILES: Array<PublicFile & { previewText?: string }> = [
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-14T10:05:00Z',
    updatedAt: '2025-03-14T10:05:00Z',
    fileId: 'file-01',
    relativePath: '报告/季度经营报告.md',
    tags: ['报告', '重要'],
    observation: { sizeBytes: '18432', modifiedAt: '2025-03-14T09:20:00Z' },
    present: true,
    previewText: [
      '# 季度经营报告',
      '',
      '## 摘要',
      '',
      '本季度营收同比增长 12%，主要来自华东与华南两个区域。',
      '成本端受原材料价格影响，毛利率较上季度下降 0.8 个百分点。',
      '',
      '## 重点结论',
      '',
      '1. 华东区域贡献了本季度增量的六成。',
      '2. 新增客户留存率低于预期，需要在下季度复盘。',
      '3. 库存周转天数上升，建议提前安排促销。',
      '',
      '## 后续动作',
      '',
      '- 复盘新增客户留存数据',
      '- 与供应链确认下季度原材料价格',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-02-03T08:30:00Z',
    updatedAt: '2025-02-03T08:30:00Z',
    fileId: 'file-02',
    relativePath: '报告/2025/年度经营报告.pdf',
    tags: ['报告', '归档'],
    observation: { sizeBytes: '2418880', modifiedAt: '2025-02-02T14:00:00Z' },
    present: true,
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-12T17:10:00Z',
    updatedAt: '2025-03-12T17:10:00Z',
    fileId: MEETING_ID,
    relativePath: MEETING_PATH,
    tags: ['待整理'],
    observation: { sizeBytes: '6120', modifiedAt: '2025-03-12T16:40:00Z' },
    present: true,
    previewText: [
      '# 会议纪要 03-12',
      '',
      '参会：产品、设计、研发各一名。',
      '',
      '## 结论',
      '',
      '- 文件列表先做列表视图，网格视图放到下一轮。',
      '- 赋标支持手输、拖拽与快捷组三条入口，行为保持一致。',
      '',
      '## 待办',
      '',
      '- 设计补充空状态与错误状态的样式',
      '- 研发确认分页锚点的排序字段',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-10T11:25:00Z',
    updatedAt: '2025-03-10T11:25:00Z',
    fileId: ICON_ID,
    relativePath: ICON_PATH,
    tags: ['灵感', '参考'],
    observation: { sizeBytes: '832', modifiedAt: '2025-03-10T11:25:00Z' },
    present: true,
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-11T15:48:00Z',
    updatedAt: '2025-03-11T15:48:00Z',
    fileId: 'file-05',
    relativePath: '设计/标签面板说明.md',
    tags: ['参考'],
    observation: { sizeBytes: '9876', modifiedAt: '2025-03-11T13:05:00Z' },
    present: true,
    previewText: [
      '# 标签面板说明',
      '',
      '标签面板分三块：快捷组、预设标签、手输赋标。',
      '',
      '## 快捷组',
      '',
      '点一下把整组标签名追加到选中的文件。组后续变化不影响已经写下的标签。',
      '',
      '## 全部标签',
      '',
      '单个标签可点、可拖。拖到文件行上等于给那个文件追加这个标签。',
      '',
      '## 手输赋标',
      '',
      '输入新名称只写到文件上，不会新建预设标签。',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-09T20:15:00Z',
    updatedAt: '2025-03-09T20:15:00Z',
    fileId: 'file-06',
    relativePath: '代码/query.ts',
    tags: ['参考'],
    observation: { sizeBytes: '4096', modifiedAt: '2025-03-09T20:15:00Z' },
    present: true,
    previewText: [
      "export type QueryNode =",
      "  | { kind: 'tag' | 'keyword' | 'space' | 'dir'; value: string }",
      "  | { kind: 'and' | 'or'; children: QueryNode[] }",
      "  | { kind: 'not'; child: QueryNode };",
      '',
      'export function parseQuery(text: string): QueryNode | null {',
      '  // 空查询返回 null，表示浏览全部。',
      '  return null;',
      '}',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-13T08:02:00Z',
    updatedAt: '2025-03-13T08:02:00Z',
    fileId: 'file-07',
    relativePath: '代码/检索语法笔记.txt',
    tags: ['参考', '灵感'],
    observation: { sizeBytes: '2048', modifiedAt: '2025-03-13T08:02:00Z' },
    present: true,
    previewText: [
      'tag: 表示标签，space: 表示含后代的目录，dir: 表示精确目录。',
      '双引号保留空白和运算符，反斜线转义引号与反斜线。',
      '括号优先，其次是一元 -，然后是 + 或相邻词的隐式与，最后是 |。',
      '',
      '示例：tag:重要 + 报告',
      '取有「重要」标签、并且文件名、目录或标题里含「报告」的文件。',
      '只有「报告」标签而名字里没有该词的文件不命中。',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-07T09:12:00Z',
    updatedAt: '2025-03-07T09:12:00Z',
    fileId: 'file-08',
    relativePath: '搬家清单.md',
    tags: ['待整理'],
    observation: { sizeBytes: '3310', modifiedAt: '2025-03-06T19:30:00Z' },
    present: true,
    previewText: [
      '# 搬家清单',
      '',
      '- 纸箱 20 个',
      '- 胶带 2 卷',
      '- 标签机与标签纸',
      '',
      '## 注意事项',
      '',
      '- 易碎品单独装箱并在外面贴「易碎」',
      '- 证件与硬盘随身带',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-02-18T10:45:00Z',
    updatedAt: '2025-02-18T10:45:00Z',
    fileId: 'file-09',
    relativePath: '报告/2025/供应商报价.csv',
    tags: ['重要'],
    observation: { sizeBytes: '15360', modifiedAt: '2025-02-18T10:45:00Z' },
    present: true,
    previewText: [
      '供应商,品类,报价(元),交期(天)',
      '甲厂,纸箱,3.20,7',
      '乙厂,纸箱,2.95,12',
      '丙厂,标签纸,11.50,5',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2025-03-15T07:55:00Z',
    updatedAt: '2025-03-15T07:55:00Z',
    fileId: 'file-10',
    relativePath: '采集/网页采集-配色参考.md',
    tags: ['灵感', '采集'],
    observation: { sizeBytes: '1792', modifiedAt: '2025-03-15T07:55:00Z' },
    source: {
      captureId: 'demo-capture-1',
      title: '配色参考 - 设计笔记',
      url: 'https://example.com/notes/color',
      capturedAt: '2025-03-15T07:55:00Z',
    },
    present: true,
    previewText: [
      '# 配色参考',
      '',
      '主色用偏冷的蓝灰，强调色只用一处，危险色留给错误提示。',
      '正文与背景的对比度不低于 4.5:1。',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: '2024-11-20T09:00:00Z',
    updatedAt: '2024-11-20T09:00:00Z',
    fileId: 'file-11',
    relativePath: '设计/旧版界面方案.md',
    tags: ['旧版方案', '归档'],
    observation: { sizeBytes: '5120', modifiedAt: '2024-11-20T09:00:00Z' },
    present: true,
    previewText: [
      '# 旧版界面方案',
      '',
      '左侧目录树、右侧详情的三栏布局。',
      '标签用下拉菜单选择，不支持拖拽。',
    ].join('\n'),
  },
  {
    formatVersion: 1,
    projectId: DEMO_PROJECT_ID,
    revision: 1,
    createdAt: DEMO_TIME,
    updatedAt: DEMO_TIME,
    fileId: 'file-12',
    relativePath: '采集/待补标签的草稿.txt',
    tags: [],
    observation: { sizeBytes: '921', modifiedAt: DEMO_TIME },
    present: true,
    previewText: '还没想好怎么归类，先放这里。',
  },
];

/** 示例预览文本，按文件标识索引。 */
const DEMO_PREVIEW_TEXT = new Map(
  DEMO_FILES.filter((file) => file.previewText !== undefined).map((file) => [file.fileId, file.previewText ?? '']),
);

/**
 * 造一份全新的示例项目清单与文件。
 * 每次调用都返回新对象，避免多个页面实例共用同一份内存状态。
 */
export function createDemoProject(): { manifest: ProjectManifest; files: PublicFile[] } {
  return {
    manifest: {
      formatVersion: 1,
      projectId: DEMO_PROJECT_ID,
      revision: 1,
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: DEMO_TIME,
      name: '示例项目',
      tags: DEMO_TAGS.map((tag) => ({ ...tag })),
      groups: DEMO_GROUPS.map((group) => ({ ...group, tagIds: [...group.tagIds] })),
    },
    files: DEMO_FILES.map(({ previewText: _previewText, ...file }) => ({
      ...file,
      tags: [...file.tags],
    })),
  };
}

/** 取示例文件的手写预览文本；没有预览的格式返回 null。 */
export function getDemoPreviewText(fileId: string): string | null {
  return DEMO_PREVIEW_TEXT.get(fileId) ?? null;
}
