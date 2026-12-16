import test from 'node:test';
import assert from 'node:assert/strict';

import {
  METADATA_FORMAT_VERSION,
  MetadataValidationError,
  normalizeDisplayName,
  normalizeName,
  parseFileMetadata,
  parseProjectManifest,
  serializeFileMetadata,
  serializeProjectManifest,
  deserializeFileMetadata,
  deserializeProjectManifest,
  validateFileMetadata,
  validateFileReferences,
  validateFileSet,
  validateProjectManifest,
  getParentDirectory,
} from '../src/lib/metadata.js';
import type { FileMetadata, MetadataIssue, ProjectManifest } from '../src/lib/metadata.js';

/** 测试用项目标识，UUID 文本本身没有业务含义。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用标签标识：重要（在用）。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用标签标识：报告（在用）。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用标签标识：旧标签（已停用）。 */
const TAG_RETIRED = 'aaaaaaaa-0000-4000-8000-000000000003';

/** 测试用快捷组标识。 */
const GROUP_ID = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 测试用文件标识 A。 */
const FILE_ID_A = 'cccccccc-0000-4000-8000-000000000001';

/** 测试用文件标识 B。 */
const FILE_ID_B = 'cccccccc-0000-4000-8000-000000000002';

/** 测试用 UTC 时间。 */
const UTC_TIME = '2025-01-02T03:04:05Z';

/** 规范化后的 UTC 时间写法。 */
const CANONICAL_TIME = '2025-01-02T03:04:05.000Z';

/** 测试用 SHA-256 摘要（64 位小写十六进制）。 */
const SHA256_SAMPLE = 'a'.repeat(64);

/** 构造一份合法的项目清单。 */
function createManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: CANONICAL_TIME,
    updatedAt: CANONICAL_TIME,
    name: '示例项目',
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '报告', retired: false },
      { id: TAG_RETIRED, name: '旧标签', retired: true },
    ],
    groups: [{ id: GROUP_ID, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] }],
    ...overrides,
  };
}

/** 构造一份合法的逐文件文档。 */
function createFile(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: CANONICAL_TIME,
    updatedAt: CANONICAL_TIME,
    fileId: FILE_ID_A,
    relativePath: 'docs/报告.pdf',
    tagIds: [TAG_IMPORTANT],
    observation: {
      sizeBytes: '1024',
      modifiedAt: CANONICAL_TIME,
      sha256: SHA256_SAMPLE,
    },
    source: {
      captureId: 'cap-0001',
      title: '页面标题',
      url: 'https://example.com/article?id=1',
      capturedAt: CANONICAL_TIME,
    },
    ...overrides,
  };
}

/** 调用并捕获 MetadataValidationError，返回其中的问题列表。 */
function captureIssues(fn: () => unknown): readonly MetadataIssue[] {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof MetadataValidationError, '应当抛出 MetadataValidationError');
  assert.ok(caught.issues.length > 0, '错误应至少携带一条问题');
  return caught.issues;
}

/** 断言问题列表中包含指定路径。 */
function hasIssueAt(issues: readonly MetadataIssue[], path: string): boolean {
  return issues.some((issue) => issue.path === path);
}

test('normalizeName 使用 NFKC 与小写作为比较键，不裁剪空白', () => {
  assert.equal(normalizeName('ＡＢＣ'), 'abc');
  assert.equal(normalizeName('Straße'), 'straße');
  assert.equal(normalizeName(' 重要 '), ' 重要 ');
  assert.equal(normalizeName(''), '');
  assert.equal(normalizeName('ＡＢＣ'), normalizeName('abc'));
});

test('normalizeDisplayName 裁剪显示名并拒绝空值和控制字符', () => {
  assert.equal(normalizeDisplayName('  重要  '), '重要');
  for (const invalid of ['', '   ', 'a\nb', 'a\tb', 'a\u0000b', '\u0007']) {
    const issues = captureIssues(() => normalizeDisplayName(invalid));
    assert.ok(issues.length > 0);
  }
});

test('parseProjectManifest 规范化有效清单且不修改入参', () => {
  const input = structuredClone(createManifest());
  input.projectId = input.projectId.toUpperCase();
  input.name = '  示例项目  ';
  input.tags[0].id = TAG_IMPORTANT.toUpperCase();
  input.tags[0].name = ' 重要 ';
  input.groups[0].id = GROUP_ID.toUpperCase();
  input.groups[0].name = ' 常用 ';
  input.groups[0].tagIds = [TAG_REPORT.toUpperCase(), TAG_IMPORTANT.toUpperCase()];
  input.createdAt = UTC_TIME;
  const snapshot = structuredClone(input);

  const parsed = parseProjectManifest(input);

  assert.deepEqual(input, snapshot, '入参不应被修改');
  assert.equal(parsed.projectId, PROJECT_ID);
  assert.equal(parsed.name, '示例项目');
  assert.equal(parsed.createdAt, CANONICAL_TIME);
  assert.equal(parsed.tags[0]?.id, TAG_IMPORTANT);
  assert.equal(parsed.tags[0]?.name, '重要');
  assert.equal(parsed.groups[0]?.id, GROUP_ID);
  assert.equal(parsed.groups[0]?.name, '常用');
  assert.deepEqual(parsed.groups[0]?.tagIds, [TAG_REPORT, TAG_IMPORTANT], '组内顺序应保持展示顺序');
  assert.equal(parsed.formatVersion, METADATA_FORMAT_VERSION);
  assert.deepEqual(parsed.tags[2], { id: TAG_RETIRED, name: '旧标签', retired: true });
  assert.deepEqual(validateProjectManifest(parsed), []);
});

test('parseProjectManifest 接受空的标签与快捷组集合', () => {
  const parsed = parseProjectManifest(createManifest({ tags: [], groups: [] }));
  assert.deepEqual(parsed.tags, []);
  assert.deepEqual(parsed.groups, []);
});

test('serializeProjectManifest 输出可读缩进 JSON 并可往返', () => {
  const manifest = parseProjectManifest(createManifest());
  const text = serializeProjectManifest(manifest);

  assert.ok(text.startsWith('{\n  "formatVersion": 1,\n'), '应使用 2 空格缩进');
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(text), manifest);
  assert.deepEqual(deserializeProjectManifest(text), manifest);
});

test('serializeProjectManifest 会规范化传入值，不写出未裁剪名字', () => {
  const unnormalized = structuredClone(createManifest());
  unnormalized.name = '  示例项目  ';
  const text = serializeProjectManifest(unnormalized);
  assert.ok(text.includes('"name": "示例项目"'));
});

test('deserializeProjectManifest 对非法 JSON 与非法结构抛出 MetadataValidationError', () => {
  assert.ok(captureIssues(() => deserializeProjectManifest('{')).length > 0);
  assert.ok(captureIssues(() => deserializeProjectManifest('[]')).length > 0);
  assert.ok(captureIssues(() => deserializeProjectManifest('null')).length > 0);
  const wrongVersion = createManifest({ formatVersion: 2 });
  assert.ok(captureIssues(() => deserializeProjectManifest(JSON.stringify(wrongVersion))).length > 0);
});

test('parseProjectManifest 拒绝缺失字段、未知字段与错误类型，并给出字段路径', () => {
  const raw: Record<string, unknown> = { ...createManifest() };
  delete raw.name;
  raw.extra = true;
  raw.revision = '1';
  const issues = captureIssues(() => parseProjectManifest(raw));
  assert.ok(hasIssueAt(issues, '$.name'));
  assert.ok(hasIssueAt(issues, '$.extra'));
  assert.ok(hasIssueAt(issues, '$.revision'));

  assert.ok(captureIssues(() => parseProjectManifest(null)).length > 0);
  assert.ok(captureIssues(() => parseProjectManifest([])).length > 0);
  assert.ok(captureIssues(() => parseProjectManifest('manifest')).length > 0);
});

test('parseProjectManifest 校验格式代次、修订号与 UUID', () => {
  assert.ok(captureIssues(() => parseProjectManifest(createManifest({ formatVersion: 2 }))).length > 0);
  for (const revision of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const issues = captureIssues(() => parseProjectManifest(createManifest({ revision })));
    assert.ok(hasIssueAt(issues, '$.revision'));
  }
  for (const projectId of ['not-a-uuid', '', '11111111-2222-4333-8444-55555555555']) {
    const issues = captureIssues(() => parseProjectManifest(createManifest({ projectId })));
    assert.ok(hasIssueAt(issues, '$.projectId'));
  }
});

test('parseProjectManifest 只接受带 Z 的合法 UTC 日期时间并规范为毫秒形式', () => {
  const withFraction = parseProjectManifest(createManifest({ createdAt: '2025-01-02T03:04:05.5Z' }));
  assert.equal(withFraction.createdAt, '2025-01-02T03:04:05.500Z');

  for (const badTime of [
    '2025-01-02T03:04:05+08:00',
    '2025-01-02 03:04:05Z',
    '2025-01-02T03:04:05',
    '2025-02-30T03:04:05Z',
    '2025-01-02T24:00:00Z',
    '2025-13-01T00:00:00Z',
    '2025-01-02T03:04:05.1234Z',
    '0000-00-00T00:00:00Z',
  ]) {
    const issues = captureIssues(() => parseProjectManifest(createManifest({ createdAt: badTime })));
    assert.ok(hasIssueAt(issues, '$.createdAt'), `应拒绝时间：${badTime}`);
  }
});

test('parseProjectManifest 拒绝空项目名与控制字符', () => {
  for (const badName of ['', '   ', '项\u0000目', '项\n目']) {
    const issues = captureIssues(() => parseProjectManifest(createManifest({ name: badName })));
    assert.ok(hasIssueAt(issues, '$.name'));
  }
  assert.ok(captureIssues(() => parseProjectManifest(createManifest({ name: 1 as unknown as string }))).length > 0);
});

test('parseProjectManifest 检查标签标识唯一与在用标签名唯一', () => {
  const duplicateId = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_IMPORTANT.toUpperCase(), name: '报告', retired: false },
    ],
  });
  const idIssues = captureIssues(() => parseProjectManifest(duplicateId));
  assert.ok(hasIssueAt(idIssues, '$.tags[1].id'));

  const duplicateName = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: ' 重要 ', retired: false },
    ],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(duplicateName)), '$.tags[1].name'));

  const fullWidthDuplicate = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: 'abc', retired: false },
      { id: TAG_REPORT, name: 'ＡＢＣ', retired: false },
    ],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(fullWidthDuplicate)), '$.tags[1].name'));
});

test('parseProjectManifest 允许已停用标签与在用标签同名，停用项之间也可同名', () => {
  const manifest = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '重要', retired: true },
      { id: TAG_RETIRED, name: '重要', retired: true },
    ],
    groups: [],
  });
  const parsed = parseProjectManifest(manifest);
  assert.equal(parsed.tags.length, 3);
});

test('parseProjectManifest 要求标签名去空白后非空并拒绝控制字符', () => {
  const emptyName = createManifest({
    tags: [{ id: TAG_IMPORTANT, name: '  ', retired: false }],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(emptyName)), '$.tags[0].name'));

  const controlName = createManifest({
    tags: [{ id: TAG_IMPORTANT, name: '重\t要', retired: false }],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(controlName)), '$.tags[0].name'));
});

test('parseProjectManifest 要求标签必填 retired 布尔值且拒绝未知字段', () => {
  const missingRetired = createManifest({
    tags: [{ id: TAG_IMPORTANT, name: '重要' } as unknown as ProjectManifest['tags'][number]],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(missingRetired)), '$.tags[0].retired'));

  const wrongRetired = createManifest({
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: 'false' } as unknown as ProjectManifest['tags'][number]],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(wrongRetired)), '$.tags[0].retired'));

  const extraField = createManifest({
    tags: [{ id: TAG_IMPORTANT, name: '重要', retired: false, color: 'red' } as unknown as ProjectManifest['tags'][number]],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(extraField)), '$.tags[0].color'));

  const nonObjectTag = createManifest({
    tags: ['not-an-object' as unknown as ProjectManifest['tags'][number]],
    groups: [],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(nonObjectTag)), '$.tags[0]'));
});

test('parseProjectManifest 检查快捷组标识、组名与组内标签引用', () => {
  const duplicateGroupId = createManifest({
    groups: [
      { id: GROUP_ID, name: '常用', tagIds: [] },
      { id: GROUP_ID, name: '备用', tagIds: [] },
    ],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(duplicateGroupId)), '$.groups[1].id'));

  const duplicateGroupName = createManifest({
    groups: [
      { id: GROUP_ID, name: 'ABC', tagIds: [] },
      { id: 'bbbbbbbb-0000-4000-8000-000000000002', name: 'ａｂｃ', tagIds: [] },
    ],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(duplicateGroupName)), '$.groups[1].name'));

  const duplicateTagIds = createManifest({
    groups: [{ id: GROUP_ID, name: '常用', tagIds: [TAG_IMPORTANT, TAG_IMPORTANT.toUpperCase()] }],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(duplicateTagIds)), '$.groups[0].tagIds[1]'));

  const missingTag = createManifest({
    groups: [{ id: GROUP_ID, name: '常用', tagIds: ['dddddddd-0000-4000-8000-000000000001'] }],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(missingTag)), '$.groups[0].tagIds[0]'));

  const retiredTag = createManifest({
    groups: [{ id: GROUP_ID, name: '常用', tagIds: [TAG_RETIRED] }],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(retiredTag)), '$.groups[0].tagIds[0]'));

  const badTagId = createManifest({
    groups: [{ id: GROUP_ID, name: '常用', tagIds: ['not-a-uuid'] }],
  });
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(badTagId)), '$.groups[0].tagIds[0]'));

  const emptyTagIds = createManifest({ groups: [{ id: GROUP_ID, name: '常用', tagIds: [] }] });
  assert.deepEqual(parseProjectManifest(emptyTagIds).groups[0]?.tagIds, []);

  const missingGroups = { ...createManifest() } as Record<string, unknown>;
  delete missingGroups.groups;
  assert.ok(hasIssueAt(captureIssues(() => parseProjectManifest(missingGroups)), '$.groups'));
});

test('parseFileMetadata 规范化有效文档且不修改入参', () => {
  const input = structuredClone(createFile());
  input.fileId = FILE_ID_A.toUpperCase();
  input.tagIds = [TAG_REPORT.toUpperCase(), TAG_IMPORTANT.toUpperCase()];
  input.createdAt = UTC_TIME;
  input.observation!.sha256 = SHA256_SAMPLE;
  const snapshot = structuredClone(input);

  const parsed = parseFileMetadata(input);

  assert.deepEqual(input, snapshot, '入参不应被修改');
  assert.equal(parsed.fileId, FILE_ID_A);
  assert.deepEqual(parsed.tagIds, [TAG_IMPORTANT, TAG_REPORT], '标签标识应去重并按标识排序');
  assert.equal(parsed.createdAt, CANONICAL_TIME);
  assert.deepEqual(parsed.observation, {
    sizeBytes: '1024',
    modifiedAt: CANONICAL_TIME,
    sha256: SHA256_SAMPLE,
  });
  assert.deepEqual(parsed.source, input.source);
  assert.deepEqual(validateFileMetadata(parsed), []);
});

test('parseFileMetadata 允许省略 observation 与 source，并允许停用标签的旧引用', () => {
  const minimal: unknown = {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 3,
    createdAt: UTC_TIME,
    updatedAt: UTC_TIME,
    fileId: FILE_ID_A,
    relativePath: 'note.txt',
    tagIds: [TAG_RETIRED],
  };
  const parsed = parseFileMetadata(minimal);
  assert.equal(parsed.observation, undefined);
  assert.equal(parsed.source, undefined);
  assert.ok(!('observation' in parsed));
  assert.ok(!('source' in parsed));
  assert.deepEqual(parsed.tagIds, [TAG_RETIRED]);
  assert.equal(parsed.createdAt, CANONICAL_TIME);
});

test('parseFileMetadata 拒绝缺失字段、未知字段与重复或非法标签标识', () => {
  const raw: Record<string, unknown> = { ...createFile() };
  delete raw.relativePath;
  delete raw.tagIds;
  raw.extra = 1;
  const issues = captureIssues(() => parseFileMetadata(raw));
  assert.ok(hasIssueAt(issues, '$.relativePath'));
  assert.ok(hasIssueAt(issues, '$.tagIds'));
  assert.ok(hasIssueAt(issues, '$.extra'));

  const duplicateTagIds = captureIssues(() =>
    parseFileMetadata(createFile({ tagIds: [TAG_IMPORTANT, TAG_IMPORTANT.toUpperCase()] })),
  );
  assert.ok(hasIssueAt(duplicateTagIds, '$.tagIds[1]'));

  const badTagId = captureIssues(() => parseFileMetadata(createFile({ tagIds: ['bad'] })));
  assert.ok(hasIssueAt(badTagId, '$.tagIds[0]'));

  assert.ok(captureIssues(() => parseFileMetadata(null)).length > 0);
  assert.ok(captureIssues(() => parseFileMetadata([])).length > 0);
});

test('parseFileMetadata 校验相对路径语法', () => {
  for (const badPath of [
    '',
    '/abs.txt',
    'trailing/',
    'a//b.txt',
    'a/./b.txt',
    'a/../b.txt',
    '..',
    '.',
    'a\\b.txt',
    'C:note.txt',
    'dir/C:/note.txt',
    'bad\u0000name.txt',
    'bad\nname.txt',
  ]) {
    const issues = captureIssues(() => parseFileMetadata(createFile({ relativePath: badPath })));
    assert.ok(hasIssueAt(issues, '$.relativePath'), `应拒绝路径：${JSON.stringify(badPath)}`);
  }
  const accepted = parseFileMetadata(createFile({ relativePath: 'a/b/.hidden.txt' }));
  assert.equal(accepted.relativePath, 'a/b/.hidden.txt');
});

test('parseFileMetadata 校验观察值的大小、修改时间与摘要', () => {
  const withNoSha = parseFileMetadata(
    createFile({ observation: { sizeBytes: '0', modifiedAt: UTC_TIME } }),
  );
  assert.deepEqual(withNoSha.observation, { sizeBytes: '0', modifiedAt: CANONICAL_TIME });

  for (const badSize of ['', '-1', '+1', '1.5', '01', ' 1', '1e3', 'abc']) {
    const issues = captureIssues(() =>
      parseFileMetadata(createFile({ observation: { sizeBytes: badSize, modifiedAt: UTC_TIME } })),
    );
    assert.ok(hasIssueAt(issues, '$.observation.sizeBytes'), `应拒绝大小：${JSON.stringify(badSize)}`);
  }
  for (const badSha of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '']) {
    const issues = captureIssues(() =>
      parseFileMetadata(
        createFile({ observation: { sizeBytes: '1', modifiedAt: UTC_TIME, sha256: badSha } }),
      ),
    );
    assert.ok(hasIssueAt(issues, '$.observation.sha256'), `应拒绝摘要：${badSha}`);
  }
  const badTime = captureIssues(() =>
    parseFileMetadata(createFile({ observation: { sizeBytes: '1', modifiedAt: '2025-01-02' } })),
  );
  assert.ok(hasIssueAt(badTime, '$.observation.modifiedAt'));

  const extraField = captureIssues(() =>
    parseFileMetadata({
      ...createFile(),
      observation: { sizeBytes: '1', modifiedAt: UTC_TIME, extra: true },
    }),
  );
  assert.ok(hasIssueAt(extraField, '$.observation.extra'));

  const notObject = captureIssues(() =>
    parseFileMetadata({ ...createFile(), observation: 'big' }),
  );
  assert.ok(hasIssueAt(notObject, '$.observation'));
});

test('parseFileMetadata 校验网页采集来源的地址与字段', () => {
  const source = createFile().source!;
  const acceptedUrls = [
    'https://example.com/',
    'http://example.com/a/b?c=1#d',
    'HTTPS://Example.com/path',
  ];
  for (const url of acceptedUrls) {
    const parsed = parseFileMetadata(createFile({ source: { ...source, url } }));
    assert.equal(parsed.source?.url, url);
  }

  for (const badUrl of [
    'ftp://example.com/file',
    'file:///C:/note.txt',
    'example.com/a',
    '/relative',
    'https://user:pass@example.com/',
    'https://user@example.com/',
    'https://@example.com/',
    'https://example.com/a b',
    'https://example.com/\u0000',
    'https://',
    'javascript:alert(1)',
  ]) {
    const issues = captureIssues(() =>
      parseFileMetadata(createFile({ source: { ...source, url: badUrl } })),
    );
    assert.ok(hasIssueAt(issues, '$.source.url'), `应拒绝地址：${JSON.stringify(badUrl)}`);
  }

  const blankTitle = captureIssues(() =>
    parseFileMetadata(createFile({ source: { ...source, title: '   ' } })),
  );
  assert.ok(hasIssueAt(blankTitle, '$.source.title'));

  const titleKeepsWhitespace = parseFileMetadata(
    createFile({ source: { ...source, title: '  保留  原写法 ' } }),
  );
  assert.equal(titleKeepsWhitespace.source?.title, '  保留  原写法 ');

  const badCaptureId = captureIssues(() =>
    parseFileMetadata(createFile({ source: { ...source, captureId: '  ' } })),
  );
  assert.ok(hasIssueAt(badCaptureId, '$.source.captureId'));

  const badCapturedAt = captureIssues(() =>
    parseFileMetadata(createFile({ source: { ...source, capturedAt: '2025-01-02T03:04:05+00:00' } })),
  );
  assert.ok(hasIssueAt(badCapturedAt, '$.source.capturedAt'));

  const rawSource: Record<string, unknown> = { ...source };
  delete rawSource.url;
  const missingUrl = captureIssues(() => parseFileMetadata(createFile({ source: rawSource as never })));
  assert.ok(hasIssueAt(missingUrl, '$.source.url'));

  const extraField = captureIssues(() =>
    parseFileMetadata({ ...createFile(), source: { ...source, cookie: 'x' } }),
  );
  assert.ok(hasIssueAt(extraField, '$.source.cookie'));

  const notObject = captureIssues(() => parseFileMetadata({ ...createFile(), source: [] }));
  assert.ok(hasIssueAt(notObject, '$.source'));
});

test('serializeFileMetadata 输出可读缩进 JSON 并可往返，不写可选字段为 null', () => {
  const file = parseFileMetadata(createFile());
  const text = serializeFileMetadata(file);
  assert.ok(text.startsWith('{\n  "formatVersion": 1,\n'));
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(text), file);
  assert.deepEqual(deserializeFileMetadata(text), file);

  const minimal = parseFileMetadata({
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: UTC_TIME,
    updatedAt: UTC_TIME,
    fileId: FILE_ID_A,
    relativePath: 'a.txt',
    tagIds: [],
  });
  const minimalText = serializeFileMetadata(minimal);
  assert.ok(!minimalText.includes('observation'));
  assert.ok(!minimalText.includes('source'));
});

test('deserializeFileMetadata 对非法 JSON 与非法结构抛出 MetadataValidationError', () => {
  assert.ok(captureIssues(() => deserializeFileMetadata('not-json')).length > 0);
  assert.ok(captureIssues(() => deserializeFileMetadata('[]')).length > 0);
  const bad = { ...createFile(), formatVersion: 99 };
  assert.ok(captureIssues(() => deserializeFileMetadata(JSON.stringify(bad))).length > 0);
});

test('validateFileReferences 检查项目归属与标签存在性，允许已停用标签的旧引用', () => {
  const manifest = parseProjectManifest(createManifest());
  const valid = parseFileMetadata(createFile({ tagIds: [TAG_IMPORTANT, TAG_RETIRED] }));
  assert.deepEqual(validateFileReferences(valid, manifest), []);

  const wrongProject = parseFileMetadata(
    createFile({ projectId: '99999999-0000-4000-8000-000000000001' }),
  );
  const projectIssues = validateFileReferences(wrongProject, manifest);
  assert.ok(hasIssueAt(projectIssues, '$.projectId'));

  const unknownTag = 'dddddddd-0000-4000-8000-000000000001';
  const withUnknown = parseFileMetadata(createFile({ tagIds: [TAG_IMPORTANT, unknownTag] }));
  const unknownIssues = validateFileReferences(withUnknown, manifest);
  assert.equal(unknownIssues.length, 1);
  assert.ok(hasIssueAt(unknownIssues, '$.tagIds[1]'));
});

test('validateFileSet 接受一致的文件集合，空集合也合法', () => {
  const manifest = parseProjectManifest(createManifest());
  const fileA = parseFileMetadata(createFile());
  const fileB = parseFileMetadata(
    createFile({
      fileId: FILE_ID_B,
      relativePath: 'docs/其他.pdf',
      source: { ...createFile().source!, captureId: 'cap-0002' },
    }),
  );
  assert.deepEqual(validateFileSet(manifest, [fileA, fileB]), []);
  assert.deepEqual(validateFileSet(manifest, []), []);
});

test('validateFileSet 检查文件标识、相对路径与采集标识唯一性', () => {
  const manifest = parseProjectManifest(createManifest());
  const fileA = parseFileMetadata(createFile());
  const duplicateBoth = parseFileMetadata(createFile());
  const issues = validateFileSet(manifest, [fileA, duplicateBoth]);
  assert.ok(hasIssueAt(issues, '$.files[1].fileId'));
  assert.ok(hasIssueAt(issues, '$.files[1].relativePath'));
  assert.ok(hasIssueAt(issues, '$.files[1].source.captureId'));

  const duplicateIdDifferentPath = parseFileMetadata(createFile({ relativePath: 'docs/另一个.pdf' }));
  const idIssues = validateFileSet(manifest, [fileA, duplicateIdDifferentPath]);
  assert.ok(hasIssueAt(idIssues, '$.files[1].fileId'));
  assert.ok(!hasIssueAt(idIssues, '$.files[1].relativePath'));

  const duplicatePathDifferentId = parseFileMetadata(createFile({ fileId: FILE_ID_B }));
  const pathIssues = validateFileSet(manifest, [fileA, duplicatePathDifferentId]);
  assert.ok(hasIssueAt(pathIssues, '$.files[1].relativePath'));
  assert.ok(!hasIssueAt(pathIssues, '$.files[1].fileId'));

  // 本项目路径按精确字符串比较；大小写不同在纯元数据层不算冲突，由调用方按卷规则处理。
  const differentCasePath = parseFileMetadata(
    createFile({
      fileId: FILE_ID_B,
      relativePath: 'DOCS/报告.pdf',
      source: { ...createFile().source!, captureId: 'cap-0003' },
    }),
  );
  assert.deepEqual(validateFileSet(manifest, [fileA, differentCasePath]), []);
});

test('validateFileSet 汇总项目归属、未知标签与结构问题', () => {
  const manifest = parseProjectManifest(createManifest());
  const wrongProject = parseFileMetadata(
    createFile({ projectId: '99999999-0000-4000-8000-000000000001' }),
  );
  const unknownTag = 'dddddddd-0000-4000-8000-000000000001';
  const withUnknown = parseFileMetadata(
    createFile({
      fileId: FILE_ID_B,
      relativePath: 'docs/另一个.pdf',
      tagIds: [unknownTag],
    }),
  );
  const malformed = { ...createFile(), fileId: 'bad' } as unknown as FileMetadata;
  const issues = validateFileSet(manifest, [wrongProject, withUnknown, malformed]);
  assert.ok(hasIssueAt(issues, '$.files[0].projectId'));
  assert.ok(hasIssueAt(issues, '$.files[1].tagIds[0]'));
  assert.ok(hasIssueAt(issues, '$.files[2].fileId'));

  const badManifest = { ...manifest, revision: 0 } as ProjectManifest;
  const manifestIssues = validateFileSet(badManifest, []);
  assert.ok(hasIssueAt(manifestIssues, '$.manifest.revision'));
});

test('getParentDirectory 返回父目录，根层文件返回空串', () => {
  assert.equal(getParentDirectory('note.txt'), '');
  assert.equal(getParentDirectory('docs/report.pdf'), 'docs');
  assert.equal(getParentDirectory('a/b/c.txt'), 'a/b');
  assert.equal(getParentDirectory('目录/文件.txt'), '目录');
  for (const badPath of ['', '/a.txt', 'a/', 'a//b', 'a\\b', '../a', 'a/./b', 'a:b', 'a\u0000b']) {
    assert.ok(captureIssues(() => getParentDirectory(badPath)).length > 0, `应拒绝路径：${JSON.stringify(badPath)}`);
  }
});

test('MetadataValidationError 消息包含问题路径与多条计数', () => {
  const error = captureIssues(() => parseProjectManifest(null));
  assert.ok(error.length > 0);
  const single = new MetadataValidationError([{ path: '$.name', message: '缺少必填字段' }]);
  assert.equal(single.name, 'MetadataValidationError');
  assert.ok(single instanceof Error);
  assert.ok(single.message.includes('$.name'));
  assert.ok(!('statusCode' in single));
  const multiple = new MetadataValidationError([
    { path: '$.a', message: '第一条' },
    { path: '$.b', message: '第二条' },
  ]);
  assert.ok(multiple.message.includes('共 2 项'));
});
