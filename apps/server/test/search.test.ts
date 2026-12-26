import test from 'node:test';
import assert from 'node:assert/strict';

import type { QueryNode } from '@tag-haven/shared';
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  SearchError,
  searchFiles,
} from '../src/services/search.js';
import type {
  SearchAnchor,
  SearchFileRecord,
  SearchPage,
  SearchSnapshot,
  SearchSortBy,
  SearchSortOrder,
  SearchTagRecord,
} from '../src/services/search.js';

/** 测试用项目标识 A。 */
const PROJECT_A = '11111111-1111-4111-8111-111111111111';

/** 测试用项目标识 B。 */
const PROJECT_B = '22222222-2222-4222-8222-222222222222';

/** 项目 A 的在用标签：重要。按名称规则名称为「重要」。 */
const TAG_IMPORTANT_A = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 项目 A 的在用标签：报告。注意它是标签，不出现在关键词字段中。 */
const TAG_REPORT_A = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 项目 A 已删除的旧标签标识；文件仍可能引用它，但标签快照中已不存在。 */
const TAG_RETIRED_A = 'aaaaaaaa-0000-4000-8000-000000000003';

/** 项目 B 的在用标签：与项目 A 同名「重要」，但标识不同。 */
const TAG_IMPORTANT_B = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 测试用文件标识。 */
const FILE_A1 = 'cccccccc-0000-4000-8000-000000000001';
const FILE_A2 = 'cccccccc-0000-4000-8000-000000000002';
const FILE_A3 = 'cccccccc-0000-4000-8000-000000000003';
const FILE_B1 = 'dddddddd-0000-4000-8000-000000000001';

/** 常用 UTC 时间。 */
const TIME_OLD = '2025-01-01T00:00:00.000Z';
const TIME_MID = '2025-01-02T00:00:00.000Z';
const TIME_NEW = '2025-01-03T00:00:00.000Z';

/** 项目 A 的标签记录。 */
function tagsA(): SearchTagRecord[] {
  return [
    { projectId: PROJECT_A, id: TAG_IMPORTANT_A, name: '重要' },
    { projectId: PROJECT_A, id: TAG_REPORT_A, name: '报告' },
    { projectId: PROJECT_B, id: TAG_IMPORTANT_B, name: '重要' },
  ];
}

/** 构造一条文件记录，默认属于项目 A、原件在线。 */
function createFile(overrides: Partial<SearchFileRecord> = {}): SearchFileRecord {
  return {
    projectId: PROJECT_A,
    fileId: FILE_A1,
    relativePath: 'docs/报告.pdf',
    tagIds: [],
    updatedAt: TIME_MID,
    present: true,
    ...overrides,
  };
}

/** 构造项目 A 的默认快照：三个文件分别覆盖不同目录、标签、关键字和目标字段。 */
function snapshotA(files?: readonly SearchFileRecord[]): SearchSnapshot {
  return {
    projectId: PROJECT_A,
    indexGeneration: 7,
    tags: tagsA(),
    files:
      files ??
      [
        createFile({
          fileId: FILE_A1,
          relativePath: 'docs/报告.pdf',
          tagIds: [TAG_IMPORTANT_A],
          updatedAt: TIME_NEW,
        }),
        createFile({
          fileId: FILE_A2,
          relativePath: 'docs/sub/notes.md',
          tagIds: [TAG_REPORT_A],
          updatedAt: TIME_MID,
          sourceTitle: '季度报告',
        }),
        createFile({
          fileId: FILE_A3,
          relativePath: 'docs-archive/readme.txt',
          tagIds: [TAG_IMPORTANT_A, TAG_REPORT_A, TAG_RETIRED_A],
          updatedAt: TIME_OLD,
        }),
      ],
  };
}

/** 以指定查询执行检索，项目默认为 A。 */
function run(
  query: unknown,
  options: {
    snapshot?: SearchSnapshot;
    limit?: number;
    anchor?: SearchAnchor;
    offset?: number;
    sortBy?: SearchSortBy;
    sortOrder?: SearchSortOrder;
    space?: string;
    untagged?: boolean;
  } = {},
): SearchPage {
  return searchFiles(options.snapshot ?? snapshotA(), {
    projectId: PROJECT_A,
    query,
    limit: options.limit,
    anchor: options.anchor,
    offset: options.offset,
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    space: options.space,
    untagged: options.untagged,
  });
}

/** 断言抛出指定错误码的 SearchError，并返回该错误。 */
function captureSearchError(fn: () => unknown, code: string): SearchError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SearchError, `应当抛出 SearchError（期望 ${code}）`);
  assert.equal(caught.code, code);
  return caught;
}

test('空查询浏览项目内全部可查询文件，修改时间缺失时按文件标识升序排序', () => {
  const page = run(null);
  assert.deepEqual(
    page.items.map((item) => item.fileId),
    [FILE_A1, FILE_A2, FILE_A3],
  );
  assert.equal(page.total, 3);
});

test('默认排序下原件修改时间相同时按文件标识升序排序', () => {
  const page = run(null, {
    snapshot: snapshotA([
      createFile({ fileId: FILE_A3, relativePath: 'a.txt', modifiedAt: TIME_MID }),
      createFile({ fileId: FILE_A1, relativePath: 'b.txt', modifiedAt: TIME_MID }),
      createFile({ fileId: FILE_A2, relativePath: 'c.txt', modifiedAt: TIME_MID }),
    ]),
  });
  assert.deepEqual(
    page.items.map((item) => item.fileId),
    [FILE_A1, FILE_A2, FILE_A3],
  );
});

test('标签条件按规范化后的名称精确解析为在用标识；未知名称命中空集', () => {
  assert.deepEqual(
    run({ kind: 'tag', value: '重要' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A3],
  );
  // 标签名按名称规则裁剪首尾空白，查询值也按同样规则解析。
  assert.deepEqual(
    run({ kind: 'tag', value: ' 重要 ' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A3],
  );
  assert.deepEqual(
    run({ kind: 'tag', value: '不存在' }).items.map((item) => item.fileId),
    [],
  );
});

test('标签名比较键使用 NFKC 与小写，不区分全角与大小写', () => {
  const snapshot: SearchSnapshot = {
    projectId: PROJECT_A,
    indexGeneration: 1,
    tags: [{ projectId: PROJECT_A, id: TAG_IMPORTANT_A, name: 'Report' }],
    files: [
      createFile({
        fileId: FILE_A1,
        relativePath: 'docs/a.txt',
        tagIds: [TAG_IMPORTANT_A],
        updatedAt: TIME_NEW,
      }),
    ],
  };
  assert.deepEqual(
    run({ kind: 'tag', value: 'ＲＥＰＯＲＴ' }, { snapshot }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'tag', value: 'report' }, { snapshot }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'tag', value: '其他' }, { snapshot }).items.map((item) => item.fileId),
    [],
  );
});

test('关键字只在文件名、相对目录或网页标题任一字段连续匹配，不跨字段拼接', () => {
  // 报告.pdf 的文件名与「季度报告」的标题都能命中「报告」。
  assert.deepEqual(
    run({ kind: 'keyword', value: '报告' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2],
  );
  // 「docs」只在相对目录里出现，docs-archive 也是目录名。
  assert.deepEqual(
    run({ kind: 'keyword', value: 'docs' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2, FILE_A3],
  );
  // 「报告.pdf」只存在于 FILE_A1 的文件名，不把目录和文件名之外的字段拼接起来。
  assert.deepEqual(
    run({ kind: 'keyword', value: '报告.pdf' }).items.map((item) => item.fileId),
    [FILE_A1],
  );
});

test('关键字不匹配标签名称，也不把不同字段拼接成命中', () => {
  // FILE_A2 只有「报告」标签，标题是「季度报告」；去掉标题中的词后就只剩标签。
  const files = [
    createFile({
      fileId: FILE_A1,
      relativePath: 'note.txt',
      tagIds: [TAG_REPORT_A],
      updatedAt: TIME_NEW,
    }),
  ];
  assert.deepEqual(run({ kind: 'tag', value: '报告' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId), [
    FILE_A1,
  ]);
  assert.deepEqual(
    run({ kind: 'keyword', value: '报告' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [],
  );
});

test('关键词对字段做 NFKC 与小写规范化后匹配', () => {
  const files = [
    createFile({ fileId: FILE_A1, relativePath: 'Docs/ＡＢＣ.txt', updatedAt: TIME_NEW }),
    createFile({
      fileId: FILE_A2,
      relativePath: 'docs/apple.md',
      updatedAt: TIME_MID,
      sourceTitle: 'ＡＰＰＬＥ Pie',
    }),
  ];
  assert.deepEqual(
    run({ kind: 'keyword', value: 'abc' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'keyword', value: 'Apple' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A2],
  );
});

test('关键词保留引号内空白，不做 trim', () => {
  assert.deepEqual(
    run({ kind: 'keyword', value: '报告 ' }).items.map((item) => item.fileId),
    [],
  );
  const files = [
    createFile({ fileId: FILE_A1, relativePath: 'docs/报告 .pdf', updatedAt: TIME_NEW }),
  ];
  assert.deepEqual(
    run({ kind: 'keyword', value: '报告 ' }, { snapshot: snapshotA(files) }).items.map(
      (item) => item.fileId,
    ),
    [FILE_A1],
  );
});

test('空间条件按完整路径段包含后代，不误收同名前缀的兄弟目录', () => {
  assert.deepEqual(
    run({ kind: 'space', value: 'docs' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2],
  );
  assert.deepEqual(
    run({ kind: 'space', value: 'docs/sub' }).items.map((item) => item.fileId),
    [FILE_A2],
  );
  // docs-archive 是兄弟目录，不是 docs 的后代。
  assert.deepEqual(
    run({ kind: 'space', value: 'docs-archive' }).items.map((item) => item.fileId),
    [FILE_A3],
  );
});

test('精确目录条件只匹配直接位于该目录的文件，不含后代', () => {
  assert.deepEqual(
    run({ kind: 'dir', value: 'docs' }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'dir', value: 'docs/sub' }).items.map((item) => item.fileId),
    [FILE_A2],
  );
});

test('空间与目录条件忽略首尾斜杠，根空间包含全部文件', () => {
  assert.deepEqual(
    run({ kind: 'dir', value: '/docs/' }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'space', value: 'docs/' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2],
  );
  assert.deepEqual(
    run({ kind: 'space', value: '/' }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2, FILE_A3],
  );
  assert.deepEqual(
    run({ kind: 'dir', value: '/' }).items.map((item) => item.fileId),
    [],
  );
});

test('根层文件属于根目录，精确目录 / 只匹配根层文件', () => {
  const files = [
    createFile({ fileId: FILE_A1, relativePath: 'root.txt', updatedAt: TIME_NEW }),
    createFile({ fileId: FILE_A2, relativePath: 'docs/inner.txt', updatedAt: TIME_MID }),
  ];
  assert.deepEqual(
    run({ kind: 'dir', value: '/' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A1],
  );
  assert.deepEqual(
    run({ kind: 'space', value: 'docs' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A2],
  );
});

test('全部与任一按集合求交、求并，多个必选标签分别求交', () => {
  const andNode: QueryNode = {
    kind: 'and',
    children: [
      { kind: 'tag', value: '重要' },
      { kind: 'keyword', value: '报告' },
    ],
  };
  assert.deepEqual(
    run(andNode).items.map((item) => item.fileId),
    [FILE_A1],
  );
  const twoTags: QueryNode = {
    kind: 'and',
    children: [
      { kind: 'tag', value: '重要' },
      { kind: 'tag', value: '报告' },
    ],
  };
  assert.deepEqual(
    run(twoTags).items.map((item) => item.fileId),
    [FILE_A3],
  );
  const orNode: QueryNode = {
    kind: 'or',
    children: [
      { kind: 'dir', value: 'docs/sub' },
      { kind: 'dir', value: 'docs-archive' },
    ],
  };
  assert.deepEqual(
    run(orNode).items.map((item) => item.fileId),
    [FILE_A2, FILE_A3],
  );
});

test('非条件对项目可查询文件全集求补集，可与其他条件组合', () => {
  const notKeyword: QueryNode = {
    kind: 'and',
    children: [
      { kind: 'not', child: { kind: 'keyword', value: '报告' } },
    ],
  };
  assert.deepEqual(
    run(notKeyword).items.map((item) => item.fileId),
    [FILE_A3],
  );
  const notAnd: QueryNode = {
    kind: 'not',
    child: {
      kind: 'and',
      children: [
        { kind: 'tag', value: '重要' },
        { kind: 'space', value: 'docs' },
      ],
    },
  };
  assert.deepEqual(
    run(notAnd).items.map((item) => item.fileId),
    [FILE_A2, FILE_A3],
  );
  // 未知标签的条件命中空集，取反后得到全部可查询文件。
  assert.deepEqual(
    run({ kind: 'not', child: { kind: 'tag', value: '不存在' } }).items.map((item) => item.fileId),
    [FILE_A1, FILE_A2, FILE_A3],
  );
});

test('项目隔离：其他项目同名标签与文件不参与结果，也不进入否定补集', () => {
  const snapshot: SearchSnapshot = {
    projectId: PROJECT_A,
    indexGeneration: 1,
    tags: [
      ...tagsA(),
      { projectId: PROJECT_B, id: TAG_IMPORTANT_B, name: '专属B' },
    ],
    files: [
      createFile({ fileId: FILE_A1, relativePath: 'a.txt', updatedAt: TIME_NEW }),
      createFile({
        projectId: PROJECT_B,
        fileId: FILE_B1,
        relativePath: 'b.txt',
        tagIds: [TAG_IMPORTANT_B],
        updatedAt: TIME_NEW,
      }),
    ],
  };
  // 项目 B 的标签名不能在项目 A 中解析。
  assert.deepEqual(run({ kind: 'tag', value: '专属B' }, { snapshot }).items, []);
  // 项目 A 的文件即便带有项目 B 的同名标签引用，也不会因标签名命中。
  const filesWithForeignTag = [
    createFile({
      fileId: FILE_A1,
      relativePath: 'a.txt',
      tagIds: [TAG_IMPORTANT_B],
      updatedAt: TIME_NEW,
    }),
  ];
  assert.deepEqual(
    run({ kind: 'tag', value: '重要' }, { snapshot: snapshotA(filesWithForeignTag) }).items,
    [],
  );
  // 全部结果只包含项目 A 的文件。
  assert.deepEqual(
    run(null, { snapshot }).items.map((item) => item.fileId),
    [FILE_A1],
  );
});

test('快照中不存在的标签引用不参与匹配，但文件其他已知标签正常参与', () => {
  assert.deepEqual(run({ kind: 'tag', value: '旧标签' }).items, []);
  const page = run(null);
  assert.deepEqual(page.items.find((item) => item.fileId === FILE_A3)?.tagIds, [
    TAG_IMPORTANT_A,
    TAG_REPORT_A,
  ]);
});

test('文件只返回一次，跨项目或不存在的标签引用被忽略且不重复输出', () => {
  const files = [
    createFile({
      fileId: FILE_A1,
      relativePath: 'docs/a.txt',
      tagIds: [TAG_IMPORTANT_A, TAG_IMPORTANT_A, 'missing-tag'],
      updatedAt: TIME_NEW,
    }),
  ];
  assert.deepEqual(
    run({ kind: 'tag', value: '重要' }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A1],
  );
});

test('原件缺失但元数据完好的文件仍可检索，并标记为不可预览', () => {
  const files = [
    createFile({ fileId: FILE_A1, present: false, relativePath: 'docs/offline.txt', updatedAt: TIME_NEW }),
  ];
  const page = run({ kind: 'dir', value: 'docs' }, { snapshot: snapshotA(files) });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].previewable, false);
});

test('身份冲突记录不进入结果，也不进入否定补集', () => {
  const files = [
    createFile({ fileId: FILE_A1, relativePath: 'a.txt', updatedAt: TIME_MID }),
    createFile({
      fileId: FILE_A2,
      relativePath: 'b.txt',
      updatedAt: TIME_NEW,
      identityConflict: true,
    }),
  ];
  const page = run(null, { snapshot: snapshotA(files) });
  assert.deepEqual(page.items.map((item) => item.fileId), [FILE_A1]);
  assert.deepEqual(
    run({ kind: 'not', child: { kind: 'keyword', value: 'nothing' } }, { snapshot: snapshotA(files) }).items.map((item) => item.fileId),
    [FILE_A1],
  );
});

test('分页从锚点续读，遍历后每个结果只出现一次，且 total 恒为命中总数', () => {
  const first = run(null, { limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.total, 3);
  assert.ok(first.nextAnchor !== null);
  const second = run(null, { limit: 2, anchor: first.nextAnchor });
  assert.deepEqual(second.items.map((item) => item.fileId), [FILE_A3]);
  assert.equal(second.total, 3);
  assert.equal(second.nextAnchor, null);
  const all = [...first.items, ...second.items].map((item) => item.fileId);
  assert.deepEqual(all, [FILE_A1, FILE_A2, FILE_A3]);
});

test('分页条数缺省为 DEFAULT_SEARCH_LIMIT，最大为 MAX_SEARCH_LIMIT，非法值被拒绝', () => {
  assert.equal(DEFAULT_SEARCH_LIMIT, 50);
  assert.equal(MAX_SEARCH_LIMIT, 200);
  assert.equal(run(null).limit, DEFAULT_SEARCH_LIMIT);
  assert.equal(run(null, { limit: MAX_SEARCH_LIMIT }).limit, MAX_SEARCH_LIMIT);
  captureSearchError(() => run(null, { limit: 0 }), 'INVALID_LIMIT');
  captureSearchError(() => run(null, { limit: MAX_SEARCH_LIMIT + 1 }), 'INVALID_LIMIT');
  captureSearchError(() => run(null, { limit: 1.5 }), 'INVALID_LIMIT');
});

test('最后一个结果不产生下一页锚点', () => {
  const page = run(null, { limit: 3 });
  assert.equal(page.items.length, 3);
  assert.equal(page.nextAnchor, null);
});

test('以最后一项为锚点续读得到空页，不重复也不丢项', () => {
  const first = run(null, { limit: 3 });
  const anchor: SearchAnchor = {
    projectId: PROJECT_A,
    queryFingerprint: first.queryFingerprint,
    indexGeneration: first.indexGeneration,
    sortBy: 'modifiedAt',
    sortOrder: 'desc',
    sortValue: null,
    updatedAt: first.items[2].updatedAt,
    fileId: first.items[2].fileId,
  };
  const after = run(null, { limit: 3, anchor });
  assert.deepEqual(after.items, []);
  assert.equal(after.total, 3);
  assert.equal(after.nextAnchor, null);
});

test('锚点绑定项目、查询条件与索引代次，任一不匹配时拒绝翻页', () => {
  const first = run(null, { limit: 1 });
  assert.ok(first.nextAnchor !== null);
  const anchor = first.nextAnchor;

  const otherProjectSnapshot: SearchSnapshot = {
    ...snapshotA(),
    projectId: PROJECT_B,
    tags: [{ projectId: PROJECT_B, id: TAG_IMPORTANT_B, name: '重要' }],
    files: [createFile({ projectId: PROJECT_B, fileId: FILE_B1, updatedAt: TIME_NEW })],
  };
  captureSearchError(
    () =>
      searchFiles(otherProjectSnapshot, {
        projectId: PROJECT_B,
        query: null,
        limit: 1,
        anchor,
      }),
    'ANCHOR_MISMATCH',
  );

  captureSearchError(
    () => run({ kind: 'tag', value: '重要' }, { limit: 1, anchor }),
    'ANCHOR_MISMATCH',
  );

  const nextGeneration = { ...snapshotA(), indexGeneration: 8 };
  captureSearchError(
    () => run(null, { snapshot: nextGeneration, limit: 1, anchor }),
    'ANCHOR_MISMATCH',
  );

  const staleAnchor: SearchAnchor = { ...anchor, fileId: 'not-in-results', queryFingerprint: anchor.queryFingerprint };
  captureSearchError(() => run(null, { limit: 1, anchor: staleAnchor }), 'ANCHOR_MISMATCH');
});

test('锚点形状非法时返回 INVALID_ANCHOR', () => {
  const first = run(null, { limit: 1 });
  const anchor = first.nextAnchor;
  assert.ok(anchor !== null);
  captureSearchError(
    () => run(null, { limit: 1, anchor: { ...anchor, updatedAt: 'not-a-date' } }),
    'INVALID_ANCHOR',
  );
  captureSearchError(
    () => run(null, { limit: 1, anchor: { ...anchor, indexGeneration: 1.5 } }),
    'INVALID_ANCHOR',
  );
  captureSearchError(
    () => run(null, { limit: 1, anchor: { ...anchor, fileId: '' } }),
    'INVALID_ANCHOR',
  );
});

test('请求项目与快照项目不一致时拒绝，不跨项目读取数据', () => {
  const error = captureSearchError(
    () =>
      searchFiles(snapshotA(), {
        projectId: PROJECT_B,
        query: null,
      }),
    'PROJECT_MISMATCH',
  );
  assert.equal(error.statusCode, 400);
});

test('非法查询树（含超出共享层上限的深度）被拒绝，不降级为全选', () => {
  captureSearchError(() => run({ kind: 'unknown', value: 'x' }), 'INVALID_QUERY');
  captureSearchError(() => run({ kind: 'tag', value: '' }), 'INVALID_QUERY');
  captureSearchError(() => run({ kind: 'and', children: [] }), 'INVALID_QUERY');
  let deep: QueryNode = { kind: 'tag', value: '重要' };
  for (let index = 0; index < 40; index += 1) {
    deep = { kind: 'not', child: deep };
  }
  captureSearchError(() => run(deep), 'INVALID_QUERY');
  const cyclic: Record<string, unknown> = { kind: 'not' };
  cyclic.child = cyclic;
  captureSearchError(() => run(cyclic), 'INVALID_QUERY');
});

test('快照数据不合法时返回 INVALID_SNAPSHOT，不静默跳过或按空集处理', () => {
  captureSearchError(
    () =>
      searchFiles(
        {
          ...snapshotA(),
          indexGeneration: -1,
        },
        { projectId: PROJECT_A, query: null },
      ),
    'INVALID_SNAPSHOT',
  );
  captureSearchError(
    () =>
      searchFiles(
        snapshotA([createFile({ fileId: FILE_A1, relativePath: '/absolute.txt' })]),
        { projectId: PROJECT_A, query: null },
      ),
    'INVALID_SNAPSHOT',
  );
  captureSearchError(
    () =>
      searchFiles(
        snapshotA([createFile({ fileId: FILE_A1, updatedAt: 'invalid' })]),
        { projectId: PROJECT_A, query: null },
      ),
    'INVALID_SNAPSHOT',
  );
});

test('自定义目录比较键用于空间与精确目录判断，并保留路径段边界', () => {
  const page = searchFiles(snapshotA(), {
    projectId: PROJECT_A,
    query: { kind: 'space', value: 'DOCS' },
    toDirectoryKey: (directory) => directory,
  });
  assert.deepEqual(page.items, []);
});

test('输入查询树与快照记录不被修改', () => {
  const snapshot = snapshotA();
  const record = snapshot.files[0];
  const before = JSON.stringify(snapshot);
  const query: QueryNode = {
    kind: 'and',
    children: [
      { kind: 'tag', value: '重要' },
      { kind: 'keyword', value: '报告' },
    ],
  };
  const queryBefore = JSON.stringify(query);
  run(query, { snapshot });
  assert.equal(JSON.stringify(snapshot), before);
  assert.equal(JSON.stringify(query), queryBefore);
  assert.equal(record.tagIds.includes(TAG_IMPORTANT_A), true);
});

test('组合条件与锚点翻页在过滤后保持一致', () => {
  const query: QueryNode = {
    kind: 'and',
    children: [
      { kind: 'space', value: 'docs' },
      { kind: 'not', child: { kind: 'tag', value: '报告' } },
    ],
  };
  const full = run(query);
  assert.deepEqual(full.items.map((item) => item.fileId), [FILE_A1]);
  const anchored = run(query, { limit: 1 });
  assert.equal(anchored.nextAnchor, null);
});

/** 构造排序测试用的快照：包含根层与嵌套文件、不同大小、修改时间与扩展名。 */
function sortSnapshot(): SearchSnapshot {
  return snapshotA([
    createFile({
      fileId: FILE_A1,
      relativePath: 'alpha/Beta.txt',
      updatedAt: TIME_MID,
      sizeBytes: '300',
      modifiedAt: TIME_MID,
    }),
    createFile({
      fileId: FILE_A2,
      relativePath: 'docs/alpha.md',
      updatedAt: TIME_NEW,
      sizeBytes: '100',
      modifiedAt: TIME_OLD,
    }),
    createFile({
      fileId: FILE_A3,
      relativePath: 'root.png',
      updatedAt: TIME_OLD,
      sizeBytes: '200',
      modifiedAt: TIME_NEW,
    }),
    createFile({
      fileId: 'cccccccc-0000-4000-8000-000000000004',
      relativePath: 'docs/unknown',
      updatedAt: TIME_NEW,
    }),
  ]);
}

test('sortBy 支持名称、大小、修改时间、更新时间、路径与类型，sortOrder 控制升降序', () => {
  const snapshot = sortSnapshot();
  const ids = (sortBy: SearchSortBy, sortOrder: SearchSortOrder): string[] =>
    run(null, { snapshot, sortBy, sortOrder }).items.map((item) => item.fileId);
  const UNKNOWN = 'cccccccc-0000-4000-8000-000000000004';

  // 名称：按文件名规范化比较键排序
  assert.deepEqual(ids('name', 'asc'), [FILE_A2, FILE_A1, FILE_A3, UNKNOWN]);
  assert.deepEqual(ids('name', 'desc'), [UNKNOWN, FILE_A3, FILE_A1, FILE_A2]);
  // 路径：按完整相对路径
  assert.deepEqual(ids('path', 'asc'), [FILE_A1, FILE_A2, UNKNOWN, FILE_A3]);
  assert.deepEqual(ids('path', 'desc'), [FILE_A3, UNKNOWN, FILE_A2, FILE_A1]);
  // 类型：扩展名小写比较，无扩展名为空串排最前（升序）
  assert.deepEqual(ids('type', 'asc'), [UNKNOWN, FILE_A2, FILE_A3, FILE_A1]);
  assert.deepEqual(ids('type', 'desc'), [FILE_A1, FILE_A3, FILE_A2, UNKNOWN]);
  // 大小：数值比较，未知大小始终排在最后
  assert.deepEqual(ids('size', 'asc'), [FILE_A2, FILE_A3, FILE_A1, UNKNOWN]);
  assert.deepEqual(ids('size', 'desc'), [FILE_A1, FILE_A3, FILE_A2, UNKNOWN]);
  // 修改时间：时间比较，未知修改时间始终排在最后
  assert.deepEqual(ids('modifiedAt', 'asc'), [FILE_A2, FILE_A1, FILE_A3, UNKNOWN]);
  assert.deepEqual(ids('modifiedAt', 'desc'), [FILE_A3, FILE_A1, FILE_A2, UNKNOWN]);
  // 业务更新时间：显式请求时按该字段比较，平局按文件标识升序
  assert.deepEqual(ids('updatedAt', 'desc'), [FILE_A2, UNKNOWN, FILE_A1, FILE_A3]);
  assert.deepEqual(ids('updatedAt', 'asc'), [FILE_A3, FILE_A1, FILE_A2, UNKNOWN]);
  // 省略排序参数时默认按原件修改时间降序，缺失修改时间排最后
  assert.deepEqual(run(null, { snapshot }).items.map((item) => item.fileId), ids('modifiedAt', 'desc'));
});

test('各排序字段下锚点续读覆盖全部结果且不重不漏，排序方式变化时拒绝锚点', () => {
  const snapshot = sortSnapshot();
  for (const sortBy of ['name', 'size', 'modifiedAt', 'updatedAt', 'path', 'type'] as const) {
    for (const sortOrder of ['asc', 'desc'] as const) {
      const first = run(null, { snapshot, sortBy, sortOrder, limit: 1 });
      const second = run(null, { snapshot, sortBy, sortOrder, limit: 2, anchor: first.nextAnchor! });
      const third = run(null, { snapshot, sortBy, sortOrder, limit: 2, anchor: second.nextAnchor! });
      const all = [...first.items, ...second.items, ...third.items].map((item) => item.fileId);
      assert.deepEqual(
        [...all].sort(),
        snapshot.files.map((file) => file.fileId).sort(),
        `${sortBy}/${sortOrder} 应遍历全部文件`,
      );
      assert.equal(new Set(all).size, all.length, `${sortBy}/${sortOrder} 不应重复`);
      assert.equal(third.nextAnchor, null);
    }
  }
  const first = run(null, { snapshot, sortBy: 'name', sortOrder: 'asc', limit: 1 });
  assert.ok(first.nextAnchor !== null);
  captureSearchError(
    () => run(null, { snapshot, sortBy: 'name', sortOrder: 'desc', anchor: first.nextAnchor! }),
    'ANCHOR_MISMATCH',
  );
  captureSearchError(
    () => run(null, { snapshot, sortBy: 'path', sortOrder: 'asc', anchor: first.nextAnchor! }),
    'ANCHOR_MISMATCH',
  );
  // 旧式锚点只带 updatedAt/fileId，等价于 updatedAt 降序；默认排序与其他排序均拒绝
  const legacy: SearchAnchor = {
    projectId: PROJECT_A,
    queryFingerprint: first.queryFingerprint,
    indexGeneration: snapshot.indexGeneration,
    updatedAt: TIME_MID,
    fileId: FILE_A1,
  };
  captureSearchError(
    () => run(null, { snapshot, sortBy: 'name', sortOrder: 'asc', anchor: legacy }),
    'ANCHOR_MISMATCH',
  );
  captureSearchError(
    () => run(null, { snapshot, anchor: legacy }),
    'ANCHOR_MISMATCH',
  );
  const legacyNext = run(null, { snapshot, sortBy: 'updatedAt', sortOrder: 'desc', anchor: legacy });
  assert.deepEqual(legacyNext.items.map((item) => item.fileId), [FILE_A3]);
});

test('offset 支持任意跳页，非负整数校验，且不能与 anchor 同时使用', () => {
  const snapshot = sortSnapshot();
  const full = run(null, { snapshot, sortBy: 'name', sortOrder: 'asc' });
  const allIds = full.items.map((item) => item.fileId);
  const second = run(null, { snapshot, sortBy: 'name', sortOrder: 'asc', offset: 1, limit: 2 });
  assert.deepEqual(second.items.map((item) => item.fileId), allIds.slice(1, 3));
  assert.equal(second.total, allIds.length);
  assert.ok(second.nextAnchor !== null);
  const last = run(null, { snapshot, sortBy: 'name', sortOrder: 'asc', offset: 3, limit: 10 });
  assert.deepEqual(last.items.map((item) => item.fileId), allIds.slice(3));
  assert.equal(last.nextAnchor, null);
  const beyond = run(null, { snapshot, offset: 99 });
  assert.deepEqual(beyond.items, []);
  assert.equal(beyond.total, allIds.length);
  assert.equal(beyond.nextAnchor, null);

  for (const badOffset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    captureSearchError(
      () => run(null, { snapshot, offset: badOffset as never }),
      'INVALID_OFFSET',
    );
  }
  const firstPage = run(null, { snapshot, limit: 1 });
  captureSearchError(
    () =>
      run(null, {
        snapshot,
        limit: 1,
        offset: 1,
        anchor: firstPage.nextAnchor!,
      }),
    'INVALID_OFFSET',
  );
  captureSearchError(() => run(null, { snapshot, sortBy: 'bad' as never }), 'INVALID_SORT');
  captureSearchError(() => run(null, { snapshot, sortOrder: 'bad' as never }), 'INVALID_SORT');
});

test('请求级 space 含自身与全部后代，省略、空串与 / 均表示根目录，且纳入查询指纹', () => {
  const snapshot = snapshotA();
  const allIds = [FILE_A1, FILE_A2, FILE_A3];
  const ids = (options: { space?: string; anchor?: SearchAnchor } = {}): string[] =>
    run(null, { snapshot, ...options }).items.map((item) => item.fileId);

  // 根目录：省略、空串与 / 都包含全部文件与全部后代。
  assert.deepEqual(ids(), allIds);
  assert.deepEqual(ids({ space: '' }), allIds);
  assert.deepEqual(ids({ space: '/' }), allIds);
  // 子目录包含自身与后代，且不误收同名前缀的兄弟目录。
  assert.deepEqual(ids({ space: 'docs' }), [FILE_A1, FILE_A2]);
  assert.deepEqual(ids({ space: '/docs/' }), [FILE_A1, FILE_A2]);
  assert.deepEqual(ids({ space: 'docs/sub' }), [FILE_A2]);
  assert.deepEqual(ids({ space: 'docs-archive' }), [FILE_A3]);

  const root = run(null, { snapshot, space: '' });
  const rootSlash = run(null, { snapshot, space: '/' });
  assert.equal(rootSlash.queryFingerprint, root.queryFingerprint);
  assert.equal(run(null, { snapshot }).queryFingerprint, root.queryFingerprint);
  const docs = run(null, { snapshot, space: 'docs' });
  assert.notEqual(root.queryFingerprint, docs.queryFingerprint);
  assert.notEqual(run(null, { snapshot, space: 'docs/sub' }).queryFingerprint, docs.queryFingerprint);
  // 目录范围不同的锚点不可复用。
  const docsPage = run(null, { snapshot, space: 'docs', limit: 1 });
  assert.ok(docsPage.nextAnchor !== null);
  captureSearchError(() => run(null, { snapshot, space: '', anchor: docsPage.nextAnchor! }), 'ANCHOR_MISMATCH');
});

test('untagged 为 true 时只保留无在用标签的文件，并与查询条件、目录范围取交集', () => {
  const files = [
    createFile({
      fileId: FILE_A1,
      relativePath: 'docs/tagged.md',
      tagIds: [TAG_IMPORTANT_A],
      updatedAt: TIME_NEW,
    }),
    createFile({
      fileId: FILE_A2,
      relativePath: 'docs/sub/untagged.md',
      tagIds: [],
      updatedAt: TIME_MID,
    }),
    createFile({
      fileId: FILE_A3,
      relativePath: 'docs-archive/retired.md',
      tagIds: [TAG_RETIRED_A],
      updatedAt: TIME_OLD,
    }),
  ];
  const snapshot = snapshotA(files);
  const ids = (query: unknown, options: { space?: string; untagged?: boolean } = {}): string[] =>
    run(query, { snapshot, ...options }).items.map((item) => item.fileId);

  // 只引用已删除标签的文件按无标签处理。
  assert.deepEqual(ids(null, { untagged: true }), [FILE_A2, FILE_A3]);
  // false 与省略均不做额外限制。
  assert.deepEqual(ids(null, { untagged: false }), [FILE_A1, FILE_A2, FILE_A3]);
  assert.deepEqual(ids(null), [FILE_A1, FILE_A2, FILE_A3]);
  // 与目录范围和查询条件（含否定条件）取交集。
  assert.deepEqual(ids(null, { untagged: true, space: 'docs' }), [FILE_A2]);
  assert.deepEqual(ids({ kind: 'keyword', value: 'untagged' }, { untagged: true }), [FILE_A2]);
  assert.deepEqual(ids({ kind: 'space', value: 'docs' }, { untagged: true }), [FILE_A2]);
  assert.deepEqual(ids({ kind: 'tag', value: '重要' }, { untagged: true }), []);
  assert.deepEqual(ids({ kind: 'not', child: { kind: 'tag', value: '重要' } }, { untagged: true }), [
    FILE_A2,
    FILE_A3,
  ]);

  // 开启无标签筛选改变查询指纹，翻页锚点不可跨筛选复用。
  const untaggedPage = run(null, { snapshot, untagged: true, limit: 1 });
  assert.ok(untaggedPage.nextAnchor !== null);
  assert.notEqual(
    run(null, { snapshot, untagged: true }).queryFingerprint,
    run(null, { snapshot }).queryFingerprint,
  );
  captureSearchError(
    () => run(null, { snapshot, limit: 1, anchor: untaggedPage.nextAnchor! }),
    'ANCHOR_MISMATCH',
  );
  // 非布尔类型按参数错误拒绝。
  captureSearchError(() => run(null, { snapshot, untagged: 'yes' as never }), 'INVALID_QUERY');
});

test('分页缓存与独立计算一致，切换排序、目录和快照后不沿用旧结果', () => {
  const cache = {};
  const snapshot = snapshotA();
  const request = { projectId: PROJECT_A, query: null, limit: 1 };
  const first = searchFiles(snapshot, request, cache);
  assert.ok(first.nextAnchor);
  for (const change of [{ anchor: first.nextAnchor }, { sortBy: 'name' as const }, { space: 'docs' }]) {
    const page = { ...request, ...change };
    assert.deepEqual(searchFiles(snapshot, page, cache), searchFiles(snapshot, page));
  }
  assert.equal(searchFiles(snapshotA([]), request, cache).total, 0);
});
