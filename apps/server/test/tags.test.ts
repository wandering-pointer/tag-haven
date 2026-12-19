import test from 'node:test';
import assert from 'node:assert/strict';

import {
  METADATA_FORMAT_VERSION,
  parseFileMetadata,
  parseProjectManifest,
  serializeProjectManifest,
} from '../src/lib/metadata.js';
import type { FileMetadata, ProjectManifest } from '../src/lib/metadata.js';
import * as tagsModule from '../src/services/tags.js';
import {
  TagOperationError,
  assignGroupToFile,
  assignTagNamesToFile,
  assignTagsToFile,
  createGroup,
  createTag,
  deleteGroup,
  deleteTag,
  findTagByName,
  getGroupTagIds,
  removeTagsFromFile,
  renameGroup,
  renameTag,
  reorderFileTags,
  reorderGroups,
  setFileNote,
  setFileTags,
  setGroupTags,
} from '../src/services/tags.js';

/** 测试用项目标识，UUID 文本本身没有业务含义。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用标签标识：重要（在用）。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用标签标识：报告（在用）。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用标签标识：已从清单删除的旧标签。 */
const TAG_RETIRED = 'aaaaaaaa-0000-4000-8000-000000000003';

/** 测试用快捷组标识：常用。 */
const GROUP_COMMON = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 测试用快捷组标识：归档。 */
const GROUP_ARCHIVE = 'bbbbbbbb-0000-4000-8000-000000000002';

/** 测试用文件标识。 */
const FILE_ID = 'cccccccc-0000-4000-8000-000000000001';

/** 另一个测试用文件标识，用于同时保留两份文件。 */
const OTHER_FILE_ID = 'cccccccc-0000-4000-8000-000000000002';

/** 测试用 UTC 时间。 */
const CANONICAL_TIME = '2025-01-02T03:04:05.000Z';

/** 本次变更使用的 UTC 时间。 */
const NOW = new Date('2025-02-03T04:05:06.789Z');

/** 本次变更期望写回的 UTC 时间字符串。 */
const NOW_TEXT = '2025-02-03T04:05:06.789Z';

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
      { id: TAG_IMPORTANT, name: '重要' },
      { id: TAG_REPORT, name: '报告' },
    ],
    groups: [
      { id: GROUP_COMMON, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] },
      { id: GROUP_ARCHIVE, name: '归档', tagIds: [] },
    ],
    ...overrides,
  };
}

/** 构造一份合法的逐文件文档；文件标签是独立文本，默认含「报告」。 */
function createFile(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    formatVersion: METADATA_FORMAT_VERSION,
    projectId: PROJECT_ID,
    revision: 1,
    createdAt: CANONICAL_TIME,
    updatedAt: CANONICAL_TIME,
    fileId: FILE_ID,
    relativePath: 'docs/report.md',
    tags: ['报告'],
    ...overrides,
  };
}

/** 断言一次操作抛出指定类别与状态码的 TagOperationError。 */
function expectTagError(
  action: () => unknown,
  code: string,
  statusCode: number,
): TagOperationError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TagOperationError, '应当抛出 TagOperationError');
  assert.equal(caught.code, code);
  assert.equal(caught.statusCode, statusCode);
  return caught;
}

/** 断言逐文件操作结果只包含 `file` 与 `changed`，不再携带清单或标签列表。 */
function expectFileResultKeys(result: object): void {
  assert.deepEqual(Object.keys(result).sort(), ['changed', 'file']);
}

test('createTag 创建标签、裁剪名称并推进清单修订', () => {
  const manifest = createManifest();
  const before = structuredClone(manifest);
  const result = createTag(manifest, { name: '  新标签  ', expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.tag.name, '新标签');
  assert.equal('retired' in result.tag, false);
  assert.match(result.tag.id, /^[0-9a-f-]{36}$/);
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.manifest.updatedAt, NOW_TEXT);
  assert.equal(result.manifest.createdAt, CANONICAL_TIME);
  assert.equal(result.manifest.tags.length, manifest.tags.length + 1);
  assert.deepEqual(manifest, before, '入参不得被修改');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
});

test('createTag 按比较键拒绝重复名称', () => {
  const manifest = createManifest();
  expectTagError(
    () => createTag(manifest, { name: '重要', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
  expectTagError(
    () => createTag(manifest, { name: '  重要  ', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
  // 全角写法经 NFKC 规范化后与半角视为同名
  expectTagError(
    () => createTag(manifest, { name: '重要\u3000', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
  // 拉丁字母按不依赖地区的小写比较键判重
  const withAscii = createManifest({
    tags: [
      ...manifest.tags,
      { id: 'aaaaaaaa-0000-4000-8000-0000000000aa', name: 'Report' },
    ],
  });
  expectTagError(
    () => createTag(withAscii, { name: 'report', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
});

test('createTag 拒绝空名称、控制字符与非字符串', () => {
  const manifest = createManifest();
  expectTagError(() => createTag(manifest, { name: '', expectedRevision: 1 }), 'INVALID_INPUT', 400);
  expectTagError(
    () => createTag(manifest, { name: '   ', expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createTag(manifest, { name: '标\u0007签', expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createTag(manifest, { name: 42 as unknown as string, expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
});

test('createTag 可复用已删除预置的名称并生成新标识', () => {
  const manifest = createManifest();
  const deleted = deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW }).manifest;
  const result = createTag(deleted, { name: '报告', expectedRevision: deleted.revision, now: NOW });
  assert.equal(result.changed, true);
  assert.notEqual(result.tag.id, TAG_REPORT);
  assert.equal('retired' in result.tag, false);
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  // 旧标识不会恢复，查找返回新标签
  assert.equal(result.manifest.tags.some((tag) => tag.id === TAG_REPORT), false);
  assert.equal(findTagByName(result.manifest, '报告')?.id, result.tag.id);
});

test('createTag 拒绝过期的清单修订', () => {
  const manifest = createManifest();
  expectTagError(
    () => createTag(manifest, { name: '新标签', expectedRevision: 2 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('renameTag 改名成功并拒绝与其他标签重名', () => {
  const manifest = createManifest();
  const renamed = renameTag(manifest, {
    tagId: TAG_REPORT,
    name: ' 文档 ',
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(renamed.changed, true);
  assert.equal(renamed.tag.name, '文档');
  assert.equal(renamed.manifest.revision, 2);
  assert.equal(manifest.tags.find((tag) => tag.id === TAG_REPORT)?.name, '报告');

  expectTagError(
    () => renameTag(manifest, { tagId: TAG_REPORT, name: '重要', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
  // 按比较键判重：全角与大小写都视为同名
  expectTagError(
    () => renameTag(manifest, { tagId: TAG_REPORT, name: ' 重要\u3000', expectedRevision: 1 }),
    'TAG_NAME_CONFLICT',
    409,
  );
});

test('renameTag 相同显示名不变化；仅改变大小写显示形式允许且推进修订', () => {
  const manifest = createManifest();
  const same = renameTag(manifest, { tagId: TAG_REPORT, name: '报告', expectedRevision: 1 });
  assert.equal(same.changed, false);
  assert.equal(same.manifest, manifest);
  assert.equal(same.tag.id, TAG_REPORT);

  const recased = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: 'Report' },
      { id: TAG_REPORT, name: 'Other' },
    ],
    groups: [],
  });
  const result = renameTag(recased, {
    tagId: TAG_IMPORTANT,
    name: 'report',
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(result.changed, true);
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.tag.name, 'report');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
});

test('renameTag 拒绝不存在的标签（含已删除标签）', () => {
  const manifest = createManifest();
  expectTagError(
    () => renameTag(manifest, {
      tagId: 'aaaaaaaa-0000-4000-8000-0000000000ff',
      name: '新名',
      expectedRevision: 1,
    }),
    'TAG_NOT_FOUND',
    404,
  );
  const deleted = deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1 }).manifest;
  expectTagError(
    () => renameTag(deleted, { tagId: TAG_REPORT, name: '新名', expectedRevision: deleted.revision }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => renameTag(manifest, { tagId: TAG_REPORT, name: '报告', expectedRevision: 9 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('deleteTag 从清单物理删除标签并移出所有快捷组', () => {
  const manifest = createManifest();
  const result = deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.tag.id, TAG_REPORT);
  assert.equal(result.tag.name, '报告');
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.manifest.tags.length, manifest.tags.length - 1);
  assert.equal(result.manifest.tags.some((tag) => tag.id === TAG_REPORT), false);
  assert.deepEqual(result.manifest.groups[0]?.tagIds, [TAG_IMPORTANT]);
  assert.deepEqual(result.manifest.groups[1]?.tagIds, []);
  assert.deepEqual(manifest.groups[0]?.tagIds, [TAG_REPORT, TAG_IMPORTANT], '入参不得被修改');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  assert.deepEqual(getGroupTagIds(result.manifest, GROUP_COMMON), [TAG_IMPORTANT]);
});

test('deleteTag 拒绝不存在的标签，删除后再次删除返回 TAG_NOT_FOUND', () => {
  const manifest = createManifest();
  expectTagError(
    () => deleteTag(manifest, { tagId: 'aaaaaaaa-0000-4000-8000-0000000000ff', expectedRevision: 1 }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 2 }),
    'REVISION_CONFLICT',
    409,
  );
  const deleted = deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW });
  expectTagError(
    () => deleteTag(deleted.manifest, { tagId: TAG_REPORT, expectedRevision: deleted.manifest.revision }),
    'TAG_NOT_FOUND',
    404,
  );
});

test('清单预设改名、删除与删除快捷组都不改写已有文件标签', () => {
  const manifest = createManifest();
  const file = createFile({ tags: ['报告', '重要', '手写标签'] });
  const before = structuredClone(file);

  // 删除预设：只改清单与组，文件里的同名文本原样保留
  const deletedManifest = deleteTag(manifest, {
    tagId: TAG_REPORT,
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  assert.deepEqual(file, before, '删除预设不得改写文件');

  // 已删除预设名仍作为文件文本被移除，移除按名称匹配而非预设是否存在
  const removed = removeTagsFromFile(deletedManifest, file, {
    tags: ['报告'],
    expectedManifestRevision: deletedManifest.revision,
    expectedFileRevision: file.revision,
    now: NOW,
  });
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.file.tags, ['重要', '手写标签']);

  // 预设改名后，只有后续赋标使用新名称；旧文件保持已有文本
  const renamedManifest = renameTag(manifest, {
    tagId: TAG_REPORT,
    name: '文档',
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  assert.deepEqual(file, before, '改名预设不得改写文件');
  const otherFile = createFile({ fileId: OTHER_FILE_ID, tags: [] });
  const assigned = assignTagsToFile(renamedManifest, otherFile, {
    tags: ['文档', '手写标签'],
    expectedManifestRevision: renamedManifest.revision,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.deepEqual(assigned.file.tags, ['文档', '手写标签']);

  // 删除快捷组只改清单；之后按组赋标会因组不存在被拒绝，文件本身不受影响
  const withoutGroup = deleteGroup(manifest, {
    groupId: GROUP_COMMON,
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  assert.deepEqual(file, before, '删除快捷组不得改写文件');
  expectTagError(
    () => assignGroupToFile(withoutGroup, file, {
      groupId: GROUP_COMMON,
      expectedManifestRevision: withoutGroup.revision,
      expectedFileRevision: file.revision,
    }),
    'GROUP_NOT_FOUND',
    404,
  );
});

test('createGroup 创建快捷组，校验组名唯一与成员合法性', () => {
  const manifest = createManifest();
  const created = createGroup(manifest, {
    name: ' 待办 ',
    tagIds: [TAG_IMPORTANT, TAG_REPORT],
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(created.changed, true);
  assert.equal(created.group.name, '待办');
  assert.deepEqual(created.group.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  assert.equal(created.manifest.revision, 2);
  assert.equal(created.manifest.groups.length, 3);
  assert.doesNotThrow(() => parseProjectManifest(created.manifest));

  const empty = createGroup(manifest, { name: '空组', expectedRevision: 1 });
  assert.deepEqual(empty.group.tagIds, []);

  expectTagError(
    () => createGroup(manifest, { name: ' 常用 ', expectedRevision: 1 }),
    'GROUP_NAME_CONFLICT',
    409,
  );
  expectTagError(
    () => createGroup(manifest, { name: '', expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createGroup(manifest, {
      name: '新组',
      tagIds: [TAG_IMPORTANT, TAG_IMPORTANT],
      expectedRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createGroup(manifest, { name: '新组', tagIds: [TAG_RETIRED], expectedRevision: 1 }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => createGroup(manifest, {
      name: '新组',
      tagIds: ['aaaaaaaa-0000-4000-8000-0000000000ff'],
      expectedRevision: 1,
    }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => createGroup(manifest, { name: '新组', expectedRevision: 3 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('renameGroup 改名与重名拒绝', () => {
  const manifest = createManifest();
  const renamed = renameGroup(manifest, {
    groupId: GROUP_ARCHIVE,
    name: '已归档',
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(renamed.changed, true);
  assert.equal(renamed.group.name, '已归档');
  assert.equal(renamed.group.id, GROUP_ARCHIVE);
  assert.equal(renamed.manifest.revision, 2);
  assert.equal(manifest.groups[1]?.name, '归档');

  const same = renameGroup(manifest, { groupId: GROUP_ARCHIVE, name: '归档', expectedRevision: 1 });
  assert.equal(same.changed, false);
  assert.equal(same.manifest, manifest);
  assert.equal(same.group.id, GROUP_ARCHIVE);

  expectTagError(
    () => renameGroup(manifest, { groupId: GROUP_ARCHIVE, name: '常用', expectedRevision: 1 }),
    'GROUP_NAME_CONFLICT',
    409,
  );
  expectTagError(
    () => renameGroup(manifest, {
      groupId: 'bbbbbbbb-0000-4000-8000-0000000000ff',
      name: 'x',
      expectedRevision: 1,
    }),
    'GROUP_NOT_FOUND',
    404,
  );
});

test('setGroupTags 替换成员并保持顺序；相同顺序幂等', () => {
  const manifest = createManifest();
  const updated = setGroupTags(manifest, {
    groupId: GROUP_COMMON,
    tagIds: [TAG_IMPORTANT, TAG_REPORT],
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.group.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  assert.equal(updated.manifest.revision, 2);
  assert.deepEqual(manifest.groups[0]?.tagIds, [TAG_REPORT, TAG_IMPORTANT]);

  // 同一集合、不同顺序属于变化
  const reordered = setGroupTags(manifest, {
    groupId: GROUP_COMMON,
    tagIds: [TAG_IMPORTANT, TAG_REPORT],
    expectedRevision: 1,
  });
  assert.equal(reordered.changed, true);

  const same = setGroupTags(manifest, {
    groupId: GROUP_COMMON,
    tagIds: [TAG_REPORT, TAG_IMPORTANT],
    expectedRevision: 1,
  });
  assert.equal(same.changed, false);
  assert.equal(same.manifest, manifest);

  expectTagError(
    () => setGroupTags(manifest, { groupId: GROUP_COMMON, tagIds: [TAG_RETIRED], expectedRevision: 1 }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => setGroupTags(manifest, {
      groupId: GROUP_COMMON,
      tagIds: [TAG_REPORT, TAG_REPORT],
      expectedRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => setGroupTags(manifest, { groupId: GROUP_COMMON, tagIds: [TAG_REPORT], expectedRevision: 5 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('reorderGroups 重排展示顺序并拒绝缺漏或重复的组标识', () => {
  const manifest = createManifest();
  const reordered = reorderGroups(manifest, {
    groupIds: [GROUP_ARCHIVE, GROUP_COMMON],
    expectedRevision: 1,
    now: NOW,
  });
  assert.equal(reordered.changed, true);
  assert.deepEqual(reordered.manifest.groups.map((group) => group.id), [
    GROUP_ARCHIVE,
    GROUP_COMMON,
  ]);
  assert.equal(reordered.manifest.revision, 2);
  assert.deepEqual(manifest.groups.map((group) => group.id), [GROUP_COMMON, GROUP_ARCHIVE]);

  const same = reorderGroups(manifest, {
    groupIds: [GROUP_COMMON, GROUP_ARCHIVE],
    expectedRevision: 1,
  });
  assert.equal(same.changed, false);
  assert.equal(same.manifest, manifest);

  expectTagError(
    () => reorderGroups(manifest, { groupIds: [GROUP_COMMON], expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => reorderGroups(manifest, { groupIds: [GROUP_COMMON, GROUP_COMMON], expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => reorderGroups(manifest, {
      groupIds: [GROUP_COMMON, 'bbbbbbbb-0000-4000-8000-0000000000ff'],
      expectedRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
});

test('deleteGroup 删除快捷组且不影响标签与组标识以外的顺序', () => {
  const manifest = createManifest();
  const removed = deleteGroup(manifest, { groupId: GROUP_COMMON, expectedRevision: 1, now: NOW });
  assert.equal(removed.changed, true);
  assert.equal(removed.group.id, GROUP_COMMON);
  assert.deepEqual(removed.manifest.groups.map((group) => group.id), [GROUP_ARCHIVE]);
  assert.equal(removed.manifest.tags.length, manifest.tags.length);
  assert.deepEqual(manifest.groups.map((group) => group.id), [GROUP_COMMON, GROUP_ARCHIVE]);
  expectTagError(
    () => deleteGroup(manifest, { groupId: GROUP_COMMON, expectedRevision: 7 }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => getGroupTagIds(manifest, 'bbbbbbbb-0000-4000-8000-0000000000ff'),
    'GROUP_NOT_FOUND',
    404,
  );
});

test('assignTagsToFile 追加标签名称，按比较键去重并保留首次写法与顺序', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['报告', 'Report'] });
  const fileBefore = structuredClone(file);
  const assigned = assignTagsToFile(manifest, file, {
    tags: [' 重要 ', '报告', 'report', '重要', 'ＲＥＰＯＲＴ'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(assigned);
  assert.equal(assigned.changed, true);
  assert.equal(assigned.file.revision, 2);
  assert.equal(assigned.file.updatedAt, NOW_TEXT);
  // 已有「Report」保留写法，输入「report」与全角「ＲＥＰＯＲＴ」视为重复
  assert.deepEqual(assigned.file.tags, ['报告', 'Report', '重要']);
  assert.equal(assigned.file.fileId, FILE_ID);
  assert.equal(assigned.file.relativePath, 'docs/report.md');
  assert.equal(assigned.file.createdAt, CANONICAL_TIME);
  assert.deepEqual(file, fileBefore, '入参文件不得被修改');
  assert.deepEqual(manifest, manifestBefore, '文件赋标不得修改清单预设');
  assert.equal(manifest.revision, 1);
  assert.equal('manifest' in assigned, false);
  assert.doesNotThrow(() => parseFileMetadata(assigned.file));

  // 已包含全部名称时返回原对象、不推进修订
  const repeat = assignTagsToFile(manifest, assigned.file, {
    tags: ['重要', '报告'],
    expectedManifestRevision: 1,
    expectedFileRevision: 2,
  });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.file, assigned.file);
  assert.equal(repeat.file.revision, 2);
  expectFileResultKeys(repeat);
});

test('assignTagsToFile 不要求名称存在于预设，也不拒绝文件上的任意旧名称', () => {
  const manifest = createManifest();
  const file = createFile({ tags: ['自定义', '旧标签', '任意文本'] });
  const assigned = assignTagsToFile(manifest, file, {
    tags: ['新文本'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(assigned.changed, true);
  assert.deepEqual(assigned.file.tags, ['自定义', '旧标签', '任意文本', '新文本']);
  assert.equal(assigned.file.revision, 2);
  assert.equal(manifest.tags.length, 2, '手输名称不得新建预设');
  assert.doesNotThrow(() => parseFileMetadata(assigned.file));
});

test('removeTagsFromFile 按名称比较键移除，保留其余标签顺序与写法', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['报告', 'Report', '重要', '自定义'] });
  const removed = removeTagsFromFile(manifest, file, {
    tags: [' 重要 ', 'report', '不存在的名称'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(removed);
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.file.tags, ['报告', '自定义']);
  assert.equal(removed.file.revision, 2);
  assert.equal(removed.file.updatedAt, NOW_TEXT);
  assert.deepEqual(file.tags, ['报告', 'Report', '重要', '自定义'], '入参文件不得被修改');
  assert.deepEqual(manifest, manifestBefore, '移除标签不得修改清单预设');
  assert.doesNotThrow(() => parseFileMetadata(removed.file));

  // 移除文件上不存在的名称（含已删除预设名）不改变文件、不推进修订
  const absent = removeTagsFromFile(manifest, file, {
    tags: ['旧标签', '不存在的名称'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(absent.changed, false);
  assert.equal(absent.file, file);
  expectFileResultKeys(absent);

  // 文件持有非预设的同名文本时，按名称仍可移除
  const oldNameFile = createFile({ tags: ['旧标签', '其他'] });
  const oldRemoved = removeTagsFromFile(manifest, oldNameFile, {
    tags: ['旧标签'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(oldRemoved.changed, true);
  assert.deepEqual(oldRemoved.file.tags, ['其他']);
});

test('setFileTags 按给定顺序与写法整体替换并去重，空数组表示清空', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['报告', '旧文本'] });

  const replaced = setFileTags(manifest, file, {
    tags: ['重要', '手写新标签', '重要'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(replaced);
  assert.equal(replaced.changed, true);
  assert.deepEqual(replaced.file.tags, ['重要', '手写新标签']);
  assert.equal(replaced.file.revision, 2);
  assert.equal(replaced.file.updatedAt, NOW_TEXT);
  assert.deepEqual(file.tags, ['报告', '旧文本'], '入参文件不得被修改');
  assert.deepEqual(manifest, manifestBefore, '整体替换不得修改清单预设');
  assert.doesNotThrow(() => parseFileMetadata(replaced.file));

  // 顺序变化属于实际变化，保持给定顺序而不排序
  const reordered = setFileTags(manifest, replaced.file, {
    tags: ['手写新标签', '重要'],
    expectedManifestRevision: 1,
    expectedFileRevision: 2,
    now: NOW,
  });
  assert.equal(reordered.changed, true);
  assert.deepEqual(reordered.file.tags, ['手写新标签', '重要']);
  assert.equal(reordered.file.revision, 3);

  // 相同名称序列（输入带多余空白）不推进修订，返回原对象
  const same = setFileTags(manifest, reordered.file, {
    tags: [' 手写新标签 ', '重要'],
    expectedManifestRevision: 1,
    expectedFileRevision: 3,
  });
  assert.equal(same.changed, false);
  assert.equal(same.file, reordered.file);
  expectFileResultKeys(same);

  // 大小写与全角不同的同名写法视为同一标签，保留首个写法
  const folded = setFileTags(manifest, file, {
    tags: ['Report', 'report', 'ＲＥＰＯＲＴ'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(folded.changed, true);
  assert.deepEqual(folded.file.tags, ['Report']);

  // 空数组清空文件标签
  const cleared = setFileTags(manifest, file, {
    tags: [],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(cleared.changed, true);
  assert.deepEqual(cleared.file.tags, []);
  assert.equal(cleared.file.revision, 2);
});

test('reorderFileTags 只重排现有标签，保留写法与顺序并推进文件修订', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['报告', 'ＡＢＣ', '重要'] });
  const fileBefore = structuredClone(file);

  const reordered = reorderFileTags(manifest, file, {
    tags: ['重要', '报告', 'ＡＢＣ'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(reordered);
  assert.equal(reordered.changed, true);
  assert.deepEqual(reordered.file.tags, ['重要', '报告', 'ＡＢＣ']);
  assert.equal(reordered.file.revision, 2);
  assert.equal(reordered.file.updatedAt, NOW_TEXT);
  assert.equal(reordered.file.fileId, FILE_ID);
  assert.equal(reordered.file.relativePath, 'docs/report.md');
  assert.deepEqual(file, fileBefore, '入参文件不得被修改');
  assert.deepEqual(manifest, manifestBefore, '重排文件标签不得修改清单');
  assert.equal('manifest' in reordered, false);
  assert.doesNotThrow(() => parseFileMetadata(reordered.file));

  // 顺序未变化时幂等，返回原对象且不推进修订
  const same = reorderFileTags(manifest, reordered.file, {
    tags: ['重要', '报告', 'ＡＢＣ'],
    expectedManifestRevision: 1,
    expectedFileRevision: 2,
    now: NOW,
  });
  assert.equal(same.changed, false);
  assert.equal(same.file, reordered.file);
  assert.equal(same.file.revision, 2);
  expectFileResultKeys(same);

  // 空标签集合保持为空
  const empty = createFile({ tags: [] });
  const emptyResult = reorderFileTags(manifest, empty, {
    tags: [],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(emptyResult.changed, false);
  assert.equal(emptyResult.file, empty);
});

test('reorderFileTags 拒绝新增、缺失、重复、改名或改写写法的标签集合', () => {
  const manifest = createManifest();
  const file = createFile({ tags: ['报告', 'Report', '重要'] });
  const fileBefore = structuredClone(file);
  const invalidInputs: unknown[] = [
    ['Report', '重要'],
    ['报告', 'Report', '重要', '新标签'],
    ['报告', 'Report', '重要', '重要'],
    ['报告', '重要', '新标签'],
    ['报告', 'report', '重要'],
    ['报告', 'ＲＥＰＯＲＴ', '重要'],
    ['报告', ' Report ', '重要'],
    ['报告', 'Report'],
    ['报告', '', '重要'],
    ['报告', '标\u0007签', '重要'],
    ['报告', 42, '重要'],
    '报告',
  ];
  for (const tags of invalidInputs) {
    expectTagError(
      () => reorderFileTags(manifest, file, {
        tags: tags as string[],
        expectedManifestRevision: 1,
        expectedFileRevision: 1,
      }),
      'INVALID_INPUT',
      400,
    );
  }
  assert.deepEqual(file, fileBefore, '失败操作不得修改入参');

  // 修订过期、跨项目与非法文件文档均不产生结果
  expectTagError(
    () => reorderFileTags(manifest, file, {
      tags: ['重要', 'Report', '报告'],
      expectedManifestRevision: 1,
      expectedFileRevision: 2,
    }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => reorderFileTags(manifest, file, {
      tags: ['重要', 'Report', '报告'],
      expectedManifestRevision: 2,
      expectedFileRevision: 1,
    }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => reorderFileTags(manifest, createFile({ projectId: 'eeeeeeee-0000-4000-8000-000000000001' }), {
      tags: ['报告'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'PROJECT_MISMATCH',
    409,
  );
  expectTagError(
    () => reorderFileTags(manifest, createFile({ tags: [42 as unknown as string] }), {
      tags: ['报告'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
});

test('assignTagNamesToFile 按名称追加、去重保序且不新增预设', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['重要'] });
  const result = assignTagNamesToFile(manifest, file, {
    names: [' 新标签 ', '报告', '新标签', '旧标签', 'Another', 'another'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(result);
  assert.equal(result.changed, true);
  assert.equal(result.file.revision, 2);
  assert.equal(result.file.updatedAt, NOW_TEXT);
  assert.deepEqual(result.file.tags, ['重要', '新标签', '报告', '旧标签', 'Another']);
  assert.deepEqual(manifest, manifestBefore, '按名称赋标不得修改清单预设');
  assert.equal(manifest.tags.length, 2);
  assert.equal(manifest.revision, 1);
  assert.equal('manifest' in result, false);
  assert.equal('manifestChanged' in result, false);
  assert.equal('tags' in result, false);
  assert.doesNotThrow(() => parseFileMetadata(result.file));
  assert.doesNotThrow(() => parseProjectManifest(manifest));

  // 全部名称已在文件上时保持不变，且不改写已有顺序
  const existing = createFile({ tags: ['重要', '报告'] });
  const unchanged = assignTagNamesToFile(manifest, existing, {
    names: [' 报告 ', '重要'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.file, existing);
  expectFileResultKeys(unchanged);

  // 使用已删除预设的同名文本只写文件，不重新创建预设
  const oldNameFile = assignTagNamesToFile(manifest, createFile({ tags: [] }), {
    names: ['旧标签'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(oldNameFile.changed, true);
  assert.deepEqual(oldNameFile.file.tags, ['旧标签']);
  assert.deepEqual(manifest, manifestBefore);
  assert.equal(manifest.tags.some((tag) => tag.name === '旧标签'), false);

  // 非法名称或非数组整体拒绝，不产生部分结果
  const target = createFile({ tags: ['报告'] });
  const targetBefore = structuredClone(target);
  expectTagError(
    () => assignTagNamesToFile(manifest, target, {
      names: ['合法新名', '  '],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagNamesToFile(manifest, target, {
      names: 'bad' as unknown as string[],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagNamesToFile(manifest, target, {
      names: ['合法新名', '标\u0007签'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagNamesToFile(manifest, target, {
      names: ['新标签'],
      expectedManifestRevision: 1,
      expectedFileRevision: 5,
    }),
    'REVISION_CONFLICT',
    409,
  );
  assert.deepEqual(target, targetBefore, '失败操作不得产生部分结果');
});

test('assignGroupToFile 按组内顺序展开当前预设名称并追加到文件', () => {
  const manifest = createManifest();
  const manifestBefore = structuredClone(manifest);
  const file = createFile({ tags: ['自定义'] });
  const assigned = assignGroupToFile(manifest, file, {
    groupId: GROUP_COMMON,
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  expectFileResultKeys(assigned);
  assert.equal(assigned.changed, true);
  assert.equal(assigned.file.revision, 2);
  assert.equal(assigned.file.updatedAt, NOW_TEXT);
  // 组内顺序为「报告」「重要」，文件已有标签保持在前
  assert.deepEqual(assigned.file.tags, ['自定义', '报告', '重要']);
  assert.deepEqual(file.tags, ['自定义'], '入参文件不得被修改');
  assert.deepEqual(manifest, manifestBefore, '组赋标不得修改清单');
  assert.doesNotThrow(() => parseFileMetadata(assigned.file));

  // 文件已有同比较键标签时保留原写法，不重复追加
  const mixedManifest = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: 'Report' },
      { id: TAG_REPORT, name: '重要' },
    ],
    groups: [{ id: GROUP_COMMON, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] }],
  });
  const mixedFile = createFile({ tags: ['report'] });
  const mixed = assignGroupToFile(mixedManifest, mixedFile, {
    groupId: GROUP_COMMON,
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.deepEqual(mixed.file.tags, ['report', '重要']);

  // 赋标后改名预设与清空组：文件保留赋标当时的文本，不追溯改写
  const renamedManifest = renameTag(manifest, {
    tagId: TAG_REPORT,
    name: '文档',
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  assert.deepEqual(assigned.file.tags, ['自定义', '报告', '重要']);
  const clearedManifest = setGroupTags(renamedManifest, {
    groupId: GROUP_COMMON,
    tagIds: [],
    expectedRevision: renamedManifest.revision,
    now: NOW,
  }).manifest;
  assert.deepEqual(assigned.file.tags, ['自定义', '报告', '重要']);
  const repeat = assignGroupToFile(clearedManifest, assigned.file, {
    groupId: GROUP_COMMON,
    expectedManifestRevision: clearedManifest.revision,
    expectedFileRevision: assigned.file.revision,
  });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.file, assigned.file);
  expectFileResultKeys(repeat);

  // 删除预设会移出快捷组，之后按组赋标只展开剩余预设
  const deletedManifest = deleteTag(manifest, {
    tagId: TAG_REPORT,
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  const afterDelete = assignGroupToFile(deletedManifest, createFile({ tags: [] }), {
    groupId: GROUP_COMMON,
    expectedManifestRevision: deletedManifest.revision,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.deepEqual(afterDelete.file.tags, ['重要']);

  expectTagError(
    () => assignGroupToFile(manifest, file, {
      groupId: 'bbbbbbbb-0000-4000-8000-0000000000ff',
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'GROUP_NOT_FOUND',
    404,
  );
  expectTagError(
    () => assignGroupToFile(manifest, file, {
      groupId: GROUP_COMMON,
      expectedManifestRevision: 1,
      expectedFileRevision: 2,
    }),
    'REVISION_CONFLICT',
    409,
  );
});

test('文件操作拒绝跨项目、过期修订与非法名称输入', () => {
  const manifest = createManifest();
  const file = createFile();
  const otherProjectFile = createFile({ projectId: 'dddddddd-0000-4000-8000-000000000001' });
  expectTagError(
    () => assignTagsToFile(manifest, otherProjectFile, {
      tags: ['重要'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'PROJECT_MISMATCH',
    409,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: ['重要'],
      expectedManifestRevision: 2,
      expectedFileRevision: 1,
    }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: ['重要'],
      expectedManifestRevision: 1,
      expectedFileRevision: 2,
    }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: 'bad' as unknown as string[],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: ['合法', '  '],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: ['标\u0007签'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tags: [42 as unknown as string],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => removeTagsFromFile(manifest, file, {
      tags: 'bad' as unknown as string[],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => setFileTags(manifest, file, {
      tags: ['合法', ''],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  // 非法列表整体拒绝，不产生部分结果
  const before = structuredClone(file);
  assert.throws(
    () => setFileTags(manifest, file, {
      tags: ['合法', '标\u0007签'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    TagOperationError,
  );
  assert.deepEqual(file, before);
});

test('非法修订号、无效时间与非法清单或文件文档被包装为 INVALID_INPUT', () => {
  const manifest = createManifest();
  expectTagError(
    () => renameTag(manifest, { tagId: TAG_REPORT, name: '报告', expectedRevision: 0 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createTag(manifest, { name: '新标签', expectedRevision: 1, now: new Date('invalid') }),
    'INVALID_INPUT',
    400,
  );

  const broken = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: '重复' },
      { id: TAG_REPORT, name: '重复' },
    ],
  });
  const error = expectTagError(
    () => createTag(broken, { name: '新标签', expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  assert.equal(error.name, 'TagOperationError');
  assert.ok(error.message.includes('不合法'));

  const brokenFile = createFile({ tags: [42 as unknown as string] });
  const fileError = expectTagError(
    () => assignTagsToFile(manifest, brokenFile, {
      tags: ['重要'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
  assert.ok(fileError.message.includes('文件元数据'));
});

test('getGroupTagIds 与 findTagByName 只处理清单预设；不再导出 getFileActiveTagIds', () => {
  const manifest = createManifest();
  const file = createFile({ tags: ['报告', '重要', '旧标签'] });
  assert.deepEqual(getGroupTagIds(manifest, GROUP_COMMON), [TAG_REPORT, TAG_IMPORTANT]);
  assert.deepEqual(getGroupTagIds(manifest, GROUP_ARCHIVE), []);
  assert.equal(getGroupTagIds(manifest, GROUP_COMMON).includes(TAG_RETIRED), false);
  assert.deepEqual(file.tags, ['报告', '重要', '旧标签']);

  // 查找预设标签不裁剪输入，也不匹配非预设或已删除的预设
  assert.equal(findTagByName(manifest, '重要'), manifest.tags[0]);
  assert.equal(findTagByName(manifest, ' 重要'), undefined);
  assert.equal(findTagByName(manifest, '不存在'), undefined);
  assert.equal(findTagByName(manifest, '旧标签'), undefined);

  // 文件标签直接来自文件，不再提供按清单过滤文件标签的辅助函数
  assert.equal('getFileActiveTagIds' in tagsModule, false);
});

/** 测试用标签颜色。 */
const SAMPLE_COLOR = {
  base: '#336699',
  light: { bg: '#eef4fb', fg: '#1f3a5f' },
  dark: { bg: '#12253a', fg: '#cfe2f5' },
};

test('createTag 支持可选颜色并保留原写法；非法颜色被拒绝', () => {
  const manifest = createManifest();
  const withColor = createTag(manifest, {
    name: '带颜色',
    color: SAMPLE_COLOR,
    expectedRevision: 1,
    now: NOW,
  });
  assert.deepEqual(withColor.tag.color, SAMPLE_COLOR);
  assert.deepEqual(withColor.manifest.tags.at(-1)?.color, SAMPLE_COLOR);
  // 不提供颜色时不写出 color 字段
  const withoutColor = createTag(manifest, { name: '无颜色', expectedRevision: 1, now: NOW });
  assert.equal('color' in withoutColor.tag, false);
  for (const badColor of [
    { ...SAMPLE_COLOR, base: '#12345' },
    { ...SAMPLE_COLOR, light: { bg: '#fff', fg: '#000' } },
    'red',
    null,
  ]) {
    expectTagError(
      () => createTag(manifest, {
        name: '坏颜色',
        color: badColor as never,
        expectedRevision: 1,
        now: NOW,
      }),
      'INVALID_INPUT',
      400,
    );
  }
});

test('renameTag 允许只改颜色、同时改名改色，并保留未改字段', () => {
  const manifest = createManifest();
  const created = createTag(manifest, {
    name: '带颜色',
    color: SAMPLE_COLOR,
    expectedRevision: 1,
    now: NOW,
  });
  const afterCreate = created.manifest;
  const tagId = created.tag.id;

  // 只改颜色：名称保持不变，清单修订推进
  const recolorOnly = renameTag(afterCreate, {
    tagId,
    color: { ...SAMPLE_COLOR, base: '#112233' },
    expectedRevision: 2,
    now: NOW,
  });
  assert.equal(recolorOnly.changed, true);
  assert.equal(recolorOnly.tag.name, '带颜色');
  assert.equal(recolorOnly.tag.color?.base, '#112233');
  assert.deepEqual(recolorOnly.tag.color?.light, SAMPLE_COLOR.light);
  assert.equal(recolorOnly.manifest.revision, 3);

  // 只改名：原颜色保留
  const renameOnly = renameTag(recolorOnly.manifest, {
    tagId,
    name: '改名后',
    expectedRevision: 3,
    now: NOW,
  });
  assert.equal(renameOnly.changed, true);
  assert.equal(renameOnly.tag.name, '改名后');
  assert.equal(renameOnly.tag.color?.base, '#112233');

  // 同名称同颜色幂等，不推进修订
  const noop = renameTag(renameOnly.manifest, {
    tagId,
    name: '改名后',
    color: renameOnly.tag.color,
    expectedRevision: 4,
    now: NOW,
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.manifest, renameOnly.manifest);

  // 两者都不提供视为非法输入
  expectTagError(
    () => renameTag(renameOnly.manifest, { tagId, expectedRevision: 4, now: NOW }),
    'INVALID_INPUT',
    400,
  );
});

test('renameTag 删除后再改名返回 TAG_NOT_FOUND', () => {
  const manifest = createManifest();
  const deleted = deleteTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW }).manifest;
  expectTagError(
    () => renameTag(deleted, {
      tagId: TAG_REPORT,
      name: '新名',
      color: SAMPLE_COLOR,
      expectedRevision: deleted.revision,
      now: NOW,
    }),
    'TAG_NOT_FOUND',
    404,
  );
});

test('setFileNote 设置、更新、清除备注，保留其他字段并核对文件修订', () => {
  const manifest = createManifest();
  const original = createFile({
    note: '旧备注',
    observation: { sizeBytes: '10', modifiedAt: CANONICAL_TIME },
    source: {
      captureId: 'cap-1',
      title: '标题',
      url: 'https://example.com/a',
      capturedAt: CANONICAL_TIME,
    },
  });

  const updated = setFileNote(manifest, original, {
    note: '  新备注\n第二行  ',
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(updated.changed, true);
  assert.equal(updated.file.note, '新备注\n第二行');
  assert.equal(updated.file.revision, 2);
  assert.equal(updated.file.updatedAt, NOW_TEXT);
  assert.deepEqual(updated.file.tags, original.tags);
  assert.deepEqual(updated.file.observation, original.observation);
  assert.deepEqual(updated.file.source, original.source);
  assert.equal(original.note, '旧备注', '不修改入参');

  // 内容未变化时不推进修订
  const noop = setFileNote(manifest, updated.file, {
    note: '新备注\n第二行',
    expectedFileRevision: 2,
    now: NOW,
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.file, updated.file);

  // 空文本或纯空白清除备注，其他字段保留
  const cleared = setFileNote(manifest, updated.file, {
    note: '   ',
    expectedFileRevision: 2,
    now: NOW,
  });
  assert.equal(cleared.changed, true);
  assert.equal('note' in cleared.file, false);
  assert.equal(cleared.file.revision, 3);
  assert.deepEqual(cleared.file.observation, original.observation);

  // 清空后再清空幂等
  const clearedAgain = setFileNote(manifest, cleared.file, {
    note: '',
    expectedFileRevision: 3,
  });
  assert.equal(clearedAgain.changed, false);

  // 修订冲突、非法输入与跨项目
  expectTagError(
    () => setFileNote(manifest, original, { note: '新', expectedFileRevision: 2 }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => setFileNote(manifest, original, { note: 42 as never, expectedFileRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => setFileNote(manifest, original, { note: '含\u0000', expectedFileRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => setFileNote(manifest, createFile({ projectId: '99999999-0000-4000-8000-000000000001' }), {
      note: '新',
      expectedFileRevision: 1,
    }),
    'PROJECT_MISMATCH',
    409,
  );
});
