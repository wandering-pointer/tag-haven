import test from 'node:test';
import assert from 'node:assert/strict';

import {
  METADATA_FORMAT_VERSION,
  parseFileMetadata,
  parseProjectManifest,
  serializeProjectManifest,
} from '../src/lib/metadata.js';
import type { FileMetadata, ProjectManifest, Tag, TagGroup } from '../src/lib/metadata.js';
import {
  TagOperationError,
  assignGroupToFile,
  assignTagNamesToFile,
  assignTagsToFile,
  createGroup,
  createTag,
  deleteGroup,
  findActiveTagByName,
  getFileActiveTagIds,
  getGroupTagIds,
  removeTagsFromFile,
  renameGroup,
  renameTag,
  reorderGroups,
  retireTag,
  setFileTags,
  setGroupTags,
} from '../src/services/tags.js';

/** 测试用项目标识，UUID 文本本身没有业务含义。 */
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** 测试用标签标识：重要（在用）。 */
const TAG_IMPORTANT = 'aaaaaaaa-0000-4000-8000-000000000001';

/** 测试用标签标识：报告（在用）。 */
const TAG_REPORT = 'aaaaaaaa-0000-4000-8000-000000000002';

/** 测试用标签标识：旧标签（已停用）。 */
const TAG_RETIRED = 'aaaaaaaa-0000-4000-8000-000000000003';

/** 测试用快捷组标识：常用。 */
const GROUP_COMMON = 'bbbbbbbb-0000-4000-8000-000000000001';

/** 测试用快捷组标识：归档。 */
const GROUP_ARCHIVE = 'bbbbbbbb-0000-4000-8000-000000000002';

/** 测试用文件标识。 */
const FILE_ID = 'cccccccc-0000-4000-8000-000000000001';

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
      { id: TAG_IMPORTANT, name: '重要', retired: false },
      { id: TAG_REPORT, name: '报告', retired: false },
      { id: TAG_RETIRED, name: '旧标签', retired: true },
    ],
    groups: [
      { id: GROUP_COMMON, name: '常用', tagIds: [TAG_REPORT, TAG_IMPORTANT] },
      { id: GROUP_ARCHIVE, name: '归档', tagIds: [] },
    ],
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
    fileId: FILE_ID,
    relativePath: 'docs/report.md',
    tagIds: [TAG_REPORT],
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

test('createTag 创建标签、裁剪名称并推进清单修订', () => {
  const manifest = createManifest();
  const before = structuredClone(manifest);
  const result = createTag(manifest, { name: '  新标签  ', expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.tag.name, '新标签');
  assert.equal(result.tag.retired, false);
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
  expectTagError(() => createTag(manifest, { name: '重要', expectedRevision: 1 }), 'TAG_NAME_CONFLICT', 409);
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
    tags: [...manifest.tags, { id: 'aaaaaaaa-0000-4000-8000-0000000000aa', name: 'Report', retired: false }],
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
  expectTagError(() => createTag(manifest, { name: '   ', expectedRevision: 1 }), 'INVALID_INPUT', 400);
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

test('createTag 可复用已停用标签的名称并生成新标识', () => {
  const manifest = createManifest();
  const result = createTag(manifest, { name: '旧标签', expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.notEqual(result.tag.id, TAG_RETIRED);
  assert.equal(result.tag.retired, false);
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  // 旧标签保持停用，不恢复旧关联
  const retired = result.manifest.tags.find((tag) => tag.id === TAG_RETIRED);
  assert.equal(retired?.retired, true);
  // 两个同名标签一个在用、一个已停用，查找返回在用项
  assert.equal(findActiveTagByName(result.manifest, '旧标签')?.id, result.tag.id);
});

test('createTag 拒绝过期的清单修订', () => {
  const manifest = createManifest();
  expectTagError(
    () => createTag(manifest, { name: '新标签', expectedRevision: 2 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('renameTag 改名成功并拒绝与其他在用标签重名', () => {
  const manifest = createManifest();
  const renamed = renameTag(manifest, { tagId: TAG_REPORT, name: ' 文档 ', expectedRevision: 1, now: NOW });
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
      { id: TAG_IMPORTANT, name: 'Report', retired: false },
      { id: TAG_REPORT, name: 'Other', retired: false },
    ],
    groups: [],
  });
  const result = renameTag(recased, { tagId: TAG_IMPORTANT, name: 'report', expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.tag.name, 'report');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
});

test('renameTag 拒绝不存在的标签与已停用标签', () => {
  const manifest = createManifest();
  expectTagError(
    () => renameTag(manifest, { tagId: 'aaaaaaaa-0000-4000-8000-0000000000ff', name: '新名', expectedRevision: 1 }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => renameTag(manifest, { tagId: TAG_RETIRED, name: '新名', expectedRevision: 1 }),
    'TAG_RETIRED',
    409,
  );
  expectTagError(
    () => renameTag(manifest, { tagId: TAG_REPORT, name: '报告', expectedRevision: 9 }),
    'REVISION_CONFLICT',
    409,
  );
});

test('retireTag 停用标签并移出所有快捷组', () => {
  const manifest = createManifest();
  const result = retireTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.tag.retired, true);
  assert.equal(result.tag.name, '报告');
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.manifest.tags.length, manifest.tags.length);
  assert.deepEqual(result.manifest.groups[0]?.tagIds, [TAG_IMPORTANT]);
  assert.deepEqual(result.manifest.groups[1]?.tagIds, []);
  assert.deepEqual(manifest.groups[0]?.tagIds, [TAG_REPORT, TAG_IMPORTANT], '入参不得被修改');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  assert.deepEqual(getGroupTagIds(result.manifest, GROUP_COMMON), [TAG_IMPORTANT]);
});

test('retireTag 对已停用标签幂等，不推进修订', () => {
  const manifest = createManifest();
  const result = retireTag(manifest, { tagId: TAG_RETIRED, expectedRevision: 1 });
  assert.equal(result.changed, false);
  assert.equal(result.manifest, manifest);
  assert.equal(result.tag.id, TAG_RETIRED);
  assert.equal(result.tag.retired, true);
  expectTagError(
    () => retireTag(manifest, { tagId: 'aaaaaaaa-0000-4000-8000-0000000000ff', expectedRevision: 1 }),
    'TAG_NOT_FOUND',
    404,
  );
});

test('retireTag 之后文件旧引用不展示，下次实际保存时剔除', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_REPORT, TAG_IMPORTANT] });
  const retiredManifest = retireTag(manifest, { tagId: TAG_REPORT, expectedRevision: 1, now: NOW }).manifest;

  // 读视图隐藏停用引用，不改文件
  assert.deepEqual(getFileActiveTagIds(retiredManifest, file), [TAG_IMPORTANT]);
  assert.deepEqual(file.tagIds, [TAG_REPORT, TAG_IMPORTANT]);

  // 再次对含有旧停用引用的文件执行赋标保存：在用集合没变，但存储的旧引用被清理并推进修订
  const noop = assignTagsToFile(retiredManifest, file, {
    tagIds: [TAG_IMPORTANT],
    expectedManifestRevision: retiredManifest.revision,
    expectedFileRevision: file.revision,
  });
  assert.equal(noop.changed, true);
  assert.deepEqual(noop.file.tagIds, [TAG_IMPORTANT]);
  assert.equal(noop.file.revision, 2);
  assert.notEqual(noop.file, file);

  // 清理后的文件再次执行同一赋标才是真正的幂等：不推进修订
  const saved = assignTagsToFile(retiredManifest, noop.file, {
    tagIds: [TAG_IMPORTANT],
    expectedManifestRevision: retiredManifest.revision,
    expectedFileRevision: noop.file.revision,
    now: NOW,
  });
  assert.equal(saved.changed, false);
  assert.equal(saved.file, noop.file);
  assert.doesNotThrow(() => parseFileMetadata(noop.file));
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
    () => createGroup(manifest, { name: '新组', tagIds: [TAG_IMPORTANT, TAG_IMPORTANT], expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  expectTagError(
    () => createGroup(manifest, { name: '新组', tagIds: [TAG_RETIRED], expectedRevision: 1 }),
    'TAG_RETIRED',
    409,
  );
  expectTagError(
    () => createGroup(manifest, { name: '新组', tagIds: ['aaaaaaaa-0000-4000-8000-0000000000ff'], expectedRevision: 1 }),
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
  const renamed = renameGroup(manifest, { groupId: GROUP_ARCHIVE, name: '已归档', expectedRevision: 1, now: NOW });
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
    () => renameGroup(manifest, { groupId: 'bbbbbbbb-0000-4000-8000-0000000000ff', name: 'x', expectedRevision: 1 }),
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
    'TAG_RETIRED',
    409,
  );
  expectTagError(
    () => setGroupTags(manifest, { groupId: GROUP_COMMON, tagIds: [TAG_REPORT, TAG_REPORT], expectedRevision: 1 }),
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
  assert.deepEqual(reordered.manifest.groups.map((group) => group.id), [GROUP_ARCHIVE, GROUP_COMMON]);
  assert.equal(reordered.manifest.revision, 2);
  assert.deepEqual(manifest.groups.map((group) => group.id), [GROUP_COMMON, GROUP_ARCHIVE]);

  const same = reorderGroups(manifest, { groupIds: [GROUP_COMMON, GROUP_ARCHIVE], expectedRevision: 1 });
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

test('assignTagsToFile 赋标去重、按标识排序且同集合重复赋标无变化', () => {
  const manifest = createManifest();
  const file = createFile();
  const assigned = assignTagsToFile(manifest, file, {
    tagIds: [TAG_IMPORTANT, TAG_IMPORTANT, TAG_REPORT],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(assigned.changed, true);
  assert.equal(assigned.file.revision, 2);
  assert.equal(assigned.file.updatedAt, NOW_TEXT);
  assert.deepEqual(assigned.file.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  assert.deepEqual(file.tagIds, [TAG_REPORT]);

  const repeat = assignTagsToFile(manifest, assigned.file, {
    tagIds: [TAG_REPORT, TAG_IMPORTANT],
    expectedManifestRevision: 1,
    expectedFileRevision: 2,
  });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.file, assigned.file);
  assert.equal(repeat.file.revision, 2);

  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tagIds: [TAG_RETIRED],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'TAG_RETIRED',
    409,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tagIds: ['aaaaaaaa-0000-4000-8000-0000000000ff'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'TAG_NOT_FOUND',
    404,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: 1,
      expectedFileRevision: 5,
    }),
    'REVISION_CONFLICT',
    409,
  );
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: 4,
      expectedFileRevision: 1,
    }),
    'REVISION_CONFLICT',
    409,
  );
});

test('removeTagsFromFile 移除标签；移除不在文件上的标签不改变文件', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_REPORT, TAG_IMPORTANT] });
  const removed = removeTagsFromFile(manifest, file, {
    tagIds: [TAG_IMPORTANT],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.file.tagIds, [TAG_REPORT]);
  assert.equal(removed.file.revision, 2);

  // 移除文件上没有的在用标签：保持无变化，不推进修订
  const notOnFile = removeTagsFromFile(manifest, createFile(), {
    tagIds: [TAG_IMPORTANT],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(notOnFile.changed, false);
  assert.equal(notOnFile.file.tagIds.length, 1);
  // 重复给出的标签只移除一次；已停用标签不参与在用集合，移除它不改变文件
  const onlyRetired = removeTagsFromFile(manifest, file, {
    tagIds: [TAG_RETIRED],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(onlyRetired.changed, false);
  assert.equal(onlyRetired.file, file);

  expectTagError(
    () => removeTagsFromFile(manifest, file, {
      tagIds: ['aaaaaaaa-0000-4000-8000-0000000000ff'],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'TAG_NOT_FOUND',
    404,
  );
});

test('setFileTags 用给定在用标签集合整体替换文件标签', () => {
  const manifest = createManifest();
  const file = createFile();
  const replaced = setFileTags(manifest, file, {
    tagIds: [TAG_IMPORTANT],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(replaced.changed, true);
  assert.deepEqual(replaced.file.tagIds, [TAG_IMPORTANT]);
  assert.equal(replaced.file.revision, 2);

  const clear = setFileTags(manifest, file, {
    tagIds: [],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(clear.changed, true);
  assert.deepEqual(clear.file.tagIds, []);

  const same = setFileTags(manifest, file, {
    tagIds: [TAG_REPORT],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(same.changed, false);
  assert.equal(same.file, file);

  expectTagError(
    () => setFileTags(manifest, file, {
      tagIds: [TAG_RETIRED],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'TAG_RETIRED',
    409,
  );
});

test('assignTagNamesToFile 复用已有标签、新建缺失标签并去重', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [] });
  const result = assignTagNamesToFile(manifest, file, {
    names: [' 报告 ', '新标签', '报告', '新标签', 'Another'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(result.manifestChanged, true);
  assert.equal(result.fileChanged, true);
  assert.equal(result.manifest.revision, 2);
  assert.equal(result.manifest.tags.length, manifest.tags.length + 2);
  assert.equal(result.file.revision, 2);
  assert.equal(result.file.updatedAt, NOW_TEXT);
  assert.equal(result.tags.length, 3);
  assert.equal(result.tags[0]?.id, TAG_REPORT);
  assert.equal(result.tags[1]?.name, '新标签');
  assert.equal(result.tags[2]?.name, 'Another');
  assert.ok(result.tags.slice(1).every((tag) => !manifest.tags.some((old) => old.id === tag.id)));
  // 文件标签按标识排序
  assert.deepEqual(result.file.tagIds, [...result.file.tagIds].sort());
  assert.deepEqual(result.file.tagIds, result.tags.map((tag) => tag.id).sort());
  assert.equal(manifest.tags.length, 3, '入参不得被修改');
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  assert.doesNotThrow(() => parseFileMetadata(result.file));
  // 新旧清单都能 serialize
  assert.ok(serializeProjectManifest(result.manifest).includes('新标签'));
});

test('assignTagNamesToFile 全部已有且文件已含这些标签时清单与文件都不变化', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_REPORT] });
  const result = assignTagNamesToFile(manifest, file, {
    names: ['报告'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(result.manifestChanged, false);
  assert.equal(result.fileChanged, false);
  assert.equal(result.manifest, manifest);
  assert.equal(result.file, file);
  assert.equal(result.tags.length, 1);
  assert.equal(result.tags[0]?.id, TAG_REPORT);
});

test('assignTagNamesToFile 复用已停用标签名时新建标签而非复活旧关联', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_RETIRED] });
  const result = assignTagNamesToFile(manifest, file, {
    names: ['旧标签'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(result.manifestChanged, true);
  assert.equal(result.tags.length, 1);
  const newTag = result.tags[0];
  assert.ok(newTag !== undefined);
  assert.notEqual(newTag.id, TAG_RETIRED);
  assert.equal(newTag.retired, false);
  // 新标签加入文件，旧引用在本次实际保存中剔除
  assert.deepEqual(result.file.tagIds, [newTag.id]);
  assert.equal(result.file.revision, 2);
  assert.doesNotThrow(() => parseProjectManifest(result.manifest));
  assert.doesNotThrow(() => parseFileMetadata(result.file));
});

test('assignTagNamesToFile 全部名称都已在文件上时不改清单也不改文件', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_IMPORTANT, TAG_REPORT] });
  const result = assignTagNamesToFile(manifest, file, {
    names: ['重要', '报告'],
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
  });
  assert.equal(result.fileChanged, false);
  assert.equal(result.file, file);
  assert.equal(result.manifest, manifest);
  // 新标签名非法时整体拒绝，不产生半套结果
  expectTagError(
    () => assignTagNamesToFile(manifest, file, {
      names: ['合法新名', '  '],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
});

test('assignGroupToFile 展开组内标签；组的后续变化不影响已写入文件的赋标', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [] });
  const assigned = assignGroupToFile(manifest, file, {
    groupId: GROUP_COMMON,
    expectedManifestRevision: 1,
    expectedFileRevision: 1,
    now: NOW,
  });
  assert.equal(assigned.changed, true);
  assert.equal(assigned.file.revision, 2);
  assert.deepEqual(assigned.file.tagIds, [TAG_IMPORTANT, TAG_REPORT]);

  // 组被清空后，文件仍保有已写入的标签
  const clearedGroup = setGroupTags(manifest, {
    groupId: GROUP_COMMON,
    tagIds: [],
    expectedRevision: 1,
    now: NOW,
  }).manifest;
  assert.deepEqual(assigned.file.tagIds, [TAG_IMPORTANT, TAG_REPORT]);
  const repeat = assignGroupToFile(clearedGroup, assigned.file, {
    groupId: GROUP_COMMON,
    expectedManifestRevision: clearedGroup.revision,
    expectedFileRevision: assigned.file.revision,
  });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.file, assigned.file);

  expectTagError(
    () => assignGroupToFile(manifest, file, {
      groupId: 'bbbbbbbb-0000-4000-8000-0000000000ff',
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'GROUP_NOT_FOUND',
    404,
  );
});

test('文件操作拒绝跨项目文档、未知标签引用与非数组输入', () => {
  const manifest = createManifest();
  const otherProjectFile = createFile({ projectId: 'dddddddd-0000-4000-8000-000000000001' });
  expectTagError(
    () => assignTagsToFile(manifest, otherProjectFile, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'PROJECT_MISMATCH',
    409,
  );

  const orphanFile = createFile({ tagIds: ['aaaaaaaa-0000-4000-8000-0000000000ff'] });
  expectTagError(
    () => assignTagsToFile(manifest, orphanFile, {
      tagIds: [TAG_IMPORTANT],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'UNKNOWN_TAG_REFERENCE',
    409,
  );

  const file = createFile();
  expectTagError(
    () => assignTagsToFile(manifest, file, {
      tagIds: 'bad' as unknown as string[],
      expectedManifestRevision: 1,
      expectedFileRevision: 1,
    }),
    'INVALID_INPUT',
    400,
  );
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
});

test('非法清单输入被包装为 INVALID_INPUT，不泄漏内部错误类型', () => {
  const broken = createManifest({
    tags: [
      { id: TAG_IMPORTANT, name: '重复', retired: false },
      { id: TAG_REPORT, name: '重复', retired: false },
    ],
  });
  const error = expectTagError(
    () => createTag(broken, { name: '新标签', expectedRevision: 1 }),
    'INVALID_INPUT',
    400,
  );
  assert.equal(error.name, 'TagOperationError');
  assert.ok(error.message.includes('不合法'));
});

test('getFileActiveTagIds 与 getGroupTagIds 只返回在用标签并按约定排序', () => {
  const manifest = createManifest();
  const file = createFile({ tagIds: [TAG_REPORT, TAG_IMPORTANT, TAG_RETIRED, TAG_IMPORTANT] });
  assert.deepEqual(getFileActiveTagIds(manifest, file), [TAG_IMPORTANT, TAG_REPORT]);
  assert.deepEqual(getGroupTagIds(manifest, GROUP_COMMON), [TAG_REPORT, TAG_IMPORTANT]);
  assert.deepEqual(file.tagIds, [TAG_REPORT, TAG_IMPORTANT, TAG_RETIRED, TAG_IMPORTANT]);

  // 查找在用标签不裁剪输入
  assert.equal(findActiveTagByName(manifest, '重要'), manifest.tags[0]);
  assert.equal(findActiveTagByName(manifest, ' 重要'), undefined);
  assert.equal(findActiveTagByName(manifest, '不存在'), undefined);
});
