/**
 * 标签管理暂存区的状态与入组保存回归测试。
 *
 * 覆盖范围：新建标签只进入内存暂存区、名称合法性与重名校验（已保存预设、其他暂存标签、
 * 大小写与全角差异）、暂存标签改名改色、移出与清空、单个暂存标签快捷加入常用组、
 * 成员草稿里的暂存标签按顺序解析为预设并保留顺序、入组失败时保留暂存与成员草稿、
 * 重试复用同名已保存预设而不重复创建，以及清空后暂存区为空。
 *
 * 边界：这里不挂载 Vue 组件，也不启动后端；项目清单与写入用内存假实现替代，
 * 不验证模板渲染、配色外观与真实窗口交互。真实接口约束由服务端测试覆盖。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/web/test/tag-drafts.test.ts`
 * （共享包需已构建，前端源码按相对路径直接引用，不需要构建前端）。
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { ProjectGroup, ProjectTag, TagColor } from '../src/api/project';
import {
  addTagDraft,
  checkDraftName,
  clearTagDrafts,
  currentDrafts,
  findSavedTagByName,
  joinDraftToGroup,
  removeTagDrafts,
  resolveMemberDraft,
  updateTagDraft,
  type DraftSaveContext,
  type MemberDraftEntry,
  type TagDraft,
} from '../src/components/tagDrafts';
import { createTagColor } from '../src/workspace/tagPalette';
import { setLocalePreference } from './test-languages';

// 既有断言针对中文文案；显式固定为中文，避免依赖 Node 环境的语言回退。
setLocalePreference('zh-CN');

/** 测试用标签颜色：红。 */
const RED: TagColor = createTagColor('#D93025');

/** 测试用标签颜色：蓝。 */
const BLUE: TagColor = createTagColor('#09B3D0');

/** 已保存预设标识：重要。 */
const TAG_IMPORTANT = 'tag-important';

/** 已保存预设标识：Report。 */
const TAG_REPORT = 'tag-report';

/** 快捷组标识：待处理（成员里已有「重要」）。 */
const GROUP_INBOX = 'group-inbox';

/** 构造初始已保存预设。 */
function initialTags(): ProjectTag[] {
  return [
    { id: TAG_IMPORTANT, name: '重要', color: RED },
    { id: TAG_REPORT, name: 'Report', color: BLUE },
  ];
}

/** 构造初始快捷组。 */
function initialGroups(): ProjectGroup[] {
  return [{ id: GROUP_INBOX, name: '待处理', tagIds: [TAG_IMPORTANT] }];
}

/** 假后端的可选故障注入。 */
interface FakeOptions {
  /** 返回 true 表示这次新建预设失败；参数是名称与第几次调用（从 1 开始）。 */
  createFails?: (name: string, callIndex: number) => boolean;
  /** 返回 true 表示这次保存组成员失败；参数是组标识与第几次调用（从 1 开始）。 */
  setGroupTagsFails?: (groupId: string, callIndex: number) => boolean;
  /** 为 true 时模拟新建成功但清单里读不到新标签。 */
  dropCreatedTag?: boolean;
}

/** 记下一次新建预设调用。 */
interface CreateCall {
  /** 提交的名称。 */
  name: string;
  /** 提交的颜色。 */
  color: TagColor;
}

/** 记下一次组成员保存调用。 */
interface GroupSaveCall {
  /** 目标组标识。 */
  groupId: string;
  /** 提交的成员标识顺序。 */
  tagIds: string[];
}

/** 假后端的可变状态与调用记录。 */
interface FakeState {
  /** 当前清单里的预设。 */
  tags: ProjectTag[];
  /** 当前清单里的快捷组。 */
  groups: ProjectGroup[];
  /** 收到的全部新建预设调用。 */
  createCalls: CreateCall[];
  /** 收到的全部组成员保存调用。 */
  groupSaves: GroupSaveCall[];
}

/** 建一个内存假后端与对应的保存上下文。 */
function createFakeContext(options: FakeOptions = {}): {
  state: FakeState;
  context: DraftSaveContext;
} {
  const state: FakeState = {
    tags: initialTags(),
    groups: initialGroups(),
    createCalls: [],
    groupSaves: [],
  };
  let createdSerial = 0;
  const context: DraftSaveContext = {
    tags: () => state.tags,
    groups: () => state.groups,
    async createTag(name, color) {
      state.createCalls.push({ name, color });
      if (options.createFails?.(name, state.createCalls.length) === true) {
        return false;
      }
      createdSerial += 1;
      if (options.dropCreatedTag !== true) {
        state.tags = [
          ...state.tags,
          { id: `tag-created-${createdSerial}`, name, color },
        ];
      }
      return true;
    },
    async setGroupTags(groupId, tagIds) {
      state.groupSaves.push({ groupId, tagIds: [...tagIds] });
      if (options.setGroupTagsFails?.(groupId, state.groupSaves.length) === true) {
        return false;
      }
      state.groups = state.groups.map((group) =>
        group.id === groupId ? { ...group, tagIds: [...tagIds] } : group,
      );
      return true;
    },
  };
  return { state, context };
}

/** 直接造一个暂存标签（绕过新建校验，用于构造重名等边界）。 */
function draftOf(id: string, name: string, color: TagColor = RED): TagDraft {
  return { id, name, color };
}

beforeEach(() => {
  clearTagDrafts();
});

describe('暂存区：新建、编辑与名称校验', () => {
  it('新建标签只进入内存暂存区并修剪名称，不改已保存预设', () => {
    const saved = initialTags();
    const result = addTagDraft('  待办  ', RED, saved);
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.draft.name : '', '待办');
    assert.equal(result.ok ? result.draft.color : null, RED);
    assert.equal(currentDrafts().value.length, 1);
    assert.deepEqual(saved, initialTags(), '不修改已保存预设');
    assert.deepEqual(
      initialTags().map((tag) => tag.name),
      ['重要', 'Report'],
    );
  });

  it('空名称、控制字符、已保存同名与暂存重名都拒绝，且不改动暂存区', () => {
    const saved = initialTags();
    assert.deepEqual(addTagDraft('   ', RED, saved), {
      ok: false,
      message: '标签名不能为空。',
    });
    assert.deepEqual(addTagDraft('待\u0007办', RED, saved), {
      ok: false,
      message: '标签名不能包含控制字符。',
    });
    assert.deepEqual(addTagDraft(' 重要 ', RED, saved), {
      ok: false,
      message: '已存在同名预设标签「重要」，请在已保存预设中编辑。',
    });
    assert.deepEqual(addTagDraft(' report ', RED, saved), {
      ok: false,
      message: '已存在同名预设标签「Report」，请在已保存预设中编辑。',
    });
    assert.equal(addTagDraft('待办', RED, saved).ok, true);
    assert.deepEqual(addTagDraft(' 待办 ', BLUE, saved), {
      ok: false,
      message: '暂存区已有同名标签「待办」，请直接编辑它。',
    });
    assert.equal(currentDrafts().value.length, 1, '只有第一次暂存成功');
  });

  it('名称判定忽略大小写与全角半角差异', () => {
    const saved = initialTags();
    assert.equal(checkDraftName('ＲＥＰＯＲＴ', saved, []).ok, false);
    assert.equal(checkDraftName('Report', saved, []).ok, false);
    assert.equal(checkDraftName('report', saved, []).ok, false);
    assert.deepEqual(checkDraftName('  新标签  ', saved, []), { ok: true, name: '新标签' });
  });

  it('编辑暂存标签可改名改色，并拒绝与其他预设或暂存项重名', () => {
    const saved = initialTags();
    const first = addTagDraft('待办', RED, saved);
    const second = addTagDraft('稍后', BLUE, saved);
    assert.equal(first.ok && second.ok, true);
    const firstId = first.ok ? first.draft.id : '';
    const secondId = second.ok ? second.draft.id : '';

    const updated = updateTagDraft(firstId, '  本周待办  ', BLUE, saved);
    assert.equal(updated.ok, true);
    assert.equal(updated.ok ? updated.draft.name : '', '本周待办');
    assert.equal(updated.ok ? updated.draft.color : null, BLUE);
    assert.equal(currentDrafts().value[0]?.name, '本周待办');

    assert.deepEqual(updateTagDraft(firstId, '稍后', RED, saved), {
      ok: false,
      message: `暂存区已有同名标签「稍后」，请直接编辑它。`,
    });
    assert.deepEqual(updateTagDraft(firstId, '重要', RED, saved), {
      ok: false,
      message: '已存在同名预设标签「重要」，请在已保存预设中编辑。',
    });
    assert.equal(updateTagDraft(secondId, '稍后', RED, saved).ok, true, '保留自己的名称可以保存');
    assert.deepEqual(updateTagDraft('draft-missing', '新名字', RED, saved), {
      ok: false,
      message: '这个暂存标签已不在暂存区。',
    });
  });

  it('移出与清空只影响暂存区，清空后再次新建仍可正常判重', () => {
    const saved = initialTags();
    const first = addTagDraft('待办', RED, saved);
    const second = addTagDraft('稍后', BLUE, saved);
    assert.equal(first.ok && second.ok, true);
    const firstId = first.ok ? first.draft.id : '';
    const secondId = second.ok ? second.draft.id : '';

    removeTagDrafts([firstId]);
    assert.deepEqual(
      currentDrafts().value.map((draft) => draft.id),
      [secondId],
    );
    clearTagDrafts();
    assert.deepEqual(currentDrafts().value, []);
    assert.equal(addTagDraft('待办', RED, saved).ok, true, '清空后可以重新使用同名名称');
    assert.deepEqual(saved, initialTags(), '全程不修改已保存预设');
  });
});

describe('暂存区：单个标签加入常用组', () => {
  it('新建预设带草稿颜色并追加到组成员末尾，暂存区由调用方在成功后移出', () => {
    const { state, context } = createFakeContext();
    const draft = draftOf('draft-1', '待办', RED);
    return joinDraftToGroup(draft, GROUP_INBOX, context).then((result) => {
      assert.equal(result.ok, true);
      assert.equal(result.reused, false);
      assert.equal(result.alreadyMember, false);
      assert.deepEqual(state.createCalls, [{ name: '待办', color: RED }]);
      const created = state.tags.find((tag) => tag.name === '待办');
      assert.ok(created);
      assert.equal(result.tagId, created.id);
      assert.deepEqual(state.groupSaves, [
        { groupId: GROUP_INBOX, tagIds: [TAG_IMPORTANT, created.id] },
      ]);
      assert.deepEqual(
        state.groups.find((group) => group.id === GROUP_INBOX)?.tagIds,
        [TAG_IMPORTANT, created.id],
      );
    });
  });

  it('同名已保存预设直接复用，不重复创建', async () => {
    const { state, context } = createFakeContext();
    const result = await joinDraftToGroup(draftOf('draft-1', 'Report', RED), GROUP_INBOX, context);
    assert.equal(result.ok, true);
    assert.equal(result.reused, true);
    assert.equal(result.tagId, TAG_REPORT);
    assert.equal(state.createCalls.length, 0, '不新建同名预设');
    assert.deepEqual(state.groupSaves, [
      { groupId: GROUP_INBOX, tagIds: [TAG_IMPORTANT, TAG_REPORT] },
    ]);
  });

  it('标签已在组里时不再重复提交成员', async () => {
    const { state, context } = createFakeContext();
    const result = await joinDraftToGroup(draftOf('draft-1', '重要', RED), GROUP_INBOX, context);
    assert.equal(result.ok, true);
    assert.equal(result.reused, true);
    assert.equal(result.alreadyMember, true);
    assert.equal(result.tagId, TAG_IMPORTANT);
    assert.equal(state.groupSaves.length, 0);
  });

  it('新建失败或组不存在时返回失败，暂存标签保留供重试', async () => {
    let failCreate = true;
    const { state, context } = createFakeContext({
      createFails: () => failCreate,
    });
    assert.equal(addTagDraft('待办', RED, state.tags).ok, true);
    const draft = currentDrafts().value[0];
    assert.ok(draft);

    const failed = await joinDraftToGroup(draft, GROUP_INBOX, context);
    assert.deepEqual(failed, {
      ok: false,
      tagId: null,
      reused: false,
      alreadyMember: false,
      message: '',
    });
    assert.equal(currentDrafts().value.length, 1, '失败后暂存标签仍保留');
    assert.deepEqual(state.groupSaves, [], '不提交组成员');

    failCreate = false;
    const retried = await joinDraftToGroup(draft, GROUP_INBOX, context);
    assert.equal(retried.ok, true);
    assert.equal(state.createCalls.length, 2);
    assert.equal(currentDrafts().value.length, 1, '移出暂存区由组件在成功后执行');

    const missingGroup = await joinDraftToGroup(draft, 'group-missing', context);
    assert.equal(missingGroup.ok, false);
    assert.equal(missingGroup.tagId, null);
    assert.match(missingGroup.message, /快捷组已不存在/);
  });

  it('预设已创建但保存组成员失败时暂存保留，重试复用同名不重复创建', async () => {
    let failGroupSave = true;
    const { state, context } = createFakeContext({
      setGroupTagsFails: () => failGroupSave,
    });
    assert.equal(addTagDraft('待办', RED, state.tags).ok, true);
    const draft = currentDrafts().value[0];
    assert.ok(draft);

    const first = await joinDraftToGroup(draft, GROUP_INBOX, context);
    assert.equal(first.ok, false);
    assert.equal(first.tagId, 'tag-created-1');
    assert.equal(state.createCalls.length, 1);
    assert.equal(currentDrafts().value.length, 1, '入组失败时暂存标签必须保留');
    assert.equal(state.tags.some((tag) => tag.name === '待办'), true, '预设已存在');
    assert.deepEqual(
      state.groups.find((group) => group.id === GROUP_INBOX)?.tagIds,
      [TAG_IMPORTANT],
      '组成员没有改动',
    );

    failGroupSave = false;
    const retried = await joinDraftToGroup(draft, GROUP_INBOX, context);
    assert.equal(retried.ok, true);
    assert.equal(retried.reused, true, '重试时复用同名预设');
    assert.equal(retried.tagId, 'tag-created-1');
    assert.equal(state.createCalls.length, 1, '没有重复创建同名预设');
    assert.deepEqual(
      state.groupSaves,
      [
        { groupId: GROUP_INBOX, tagIds: [TAG_IMPORTANT, 'tag-created-1'] },
        { groupId: GROUP_INBOX, tagIds: [TAG_IMPORTANT, 'tag-created-1'] },
      ],
      '两次都提交同一组员，第二次成功',
    );
  });
});

describe('暂存区：保存成员草稿', () => {
  it('保持成员顺序，逐个创建暂存标签并返回涉及的草稿标识', async () => {
    const { state, context } = createFakeContext();
    assert.equal(addTagDraft('待办', RED, state.tags).ok, true);
    assert.equal(addTagDraft('稍后', BLUE, state.tags).ok, true);
    const drafts = currentDrafts().value;
    const firstDraft = drafts[0];
    const secondDraft = drafts[1];
    assert.ok(firstDraft && secondDraft);
    const entries: MemberDraftEntry[] = [
      { kind: 'tag', tagId: TAG_IMPORTANT },
      { kind: 'draft', draftId: firstDraft.id },
      { kind: 'tag', tagId: TAG_REPORT },
      { kind: 'draft', draftId: secondDraft.id },
    ];

    const resolved = await resolveMemberDraft(entries, drafts, context);
    assert.equal(resolved.ok, true);
    if (!resolved.ok) {
      return;
    }
    const createdA = state.tags.find((tag) => tag.name === '待办');
    const createdB = state.tags.find((tag) => tag.name === '稍后');
    assert.ok(createdA && createdB);
    assert.deepEqual(resolved.tagIds, [TAG_IMPORTANT, createdA.id, TAG_REPORT, createdB.id]);
    assert.deepEqual(resolved.draftIds, [firstDraft.id, secondDraft.id]);
    assert.deepEqual(state.createCalls, [
      { name: '待办', color: RED },
      { name: '稍后', color: BLUE },
    ]);
    assert.equal(currentDrafts().value.length, 2, '解析本身不移出暂存区');
  });

  it('保存成员中途失败后暂存保留，重试复用已创建的预设且不重复创建', async () => {
    let failSecond = true;
    const { state, context } = createFakeContext({
      createFails: (name, callIndex) => name === '稍后' && callIndex === 2 && failSecond,
    });
    assert.equal(addTagDraft('待办', RED, state.tags).ok, true);
    assert.equal(addTagDraft('稍后', BLUE, state.tags).ok, true);
    const drafts = currentDrafts().value;
    const entries: MemberDraftEntry[] = drafts.map((draft) => ({
      kind: 'draft' as const,
      draftId: draft.id,
    }));

    const failed = await resolveMemberDraft(entries, drafts, context);
    assert.deepEqual(failed, {
      ok: false,
      message: '',
    });
    assert.equal(currentDrafts().value.length, 2, '失败后暂存标签全部保留');
    assert.equal(state.tags.some((tag) => tag.name === '待办'), true, '第一个预设已创建');
    assert.equal(state.tags.some((tag) => tag.name === '稍后'), false);
    assert.equal(state.createCalls.length, 2);

    failSecond = false;
    const retried = await resolveMemberDraft(entries, drafts, context);
    assert.equal(retried.ok, true);
    if (!retried.ok) {
      return;
    }
    const createdA = state.tags.find((tag) => tag.name === '待办');
    const createdB = state.tags.find((tag) => tag.name === '稍后');
    assert.ok(createdA && createdB);
    assert.deepEqual(retried.tagIds, [createdA.id, createdB.id]);
    assert.deepEqual(retried.draftIds, [drafts[0]?.id, drafts[1]?.id]);
    assert.deepEqual(
      state.createCalls.map((call) => call.name),
      ['待办', '稍后', '稍后'],
      '重试时「待办」按同名复用，只重新创建「稍后」',
    );
  });

  it('成员已全部解析但保存组成员失败时，重试直接复用同名预设', async () => {
    let failGroupSave = true;
    const { state, context } = createFakeContext({
      setGroupTagsFails: () => failGroupSave,
    });
    assert.equal(addTagDraft('待办', RED, state.tags).ok, true);
    const drafts = currentDrafts().value;
    const entries: MemberDraftEntry[] = [
      { kind: 'tag', tagId: TAG_IMPORTANT },
      { kind: 'draft', draftId: drafts[0]?.id ?? '' },
    ];

    const first = await resolveMemberDraft(entries, drafts, context);
    assert.equal(first.ok, true);
    if (!first.ok) {
      return;
    }
    assert.equal(state.createCalls.length, 1);
    assert.equal(
      await context.setGroupTags(GROUP_INBOX, first.tagIds),
      false,
      '第一次保存组成员失败',
    );
    assert.equal(currentDrafts().value.length, 1, '保存成员失败时暂存标签保留');

    failGroupSave = false;
    const second = await resolveMemberDraft(entries, drafts, context);
    assert.equal(second.ok, true);
    if (!second.ok) {
      return;
    }
    assert.equal(state.createCalls.length, 1, '重试复用同名预设，不重复创建');
    assert.deepEqual(second.tagIds, first.tagIds);
    assert.equal(await context.setGroupTags(GROUP_INBOX, second.tagIds), true);
    assert.deepEqual(
      state.groups.find((group) => group.id === GROUP_INBOX)?.tagIds,
      first.tagIds,
    );
  });

  it('草稿缺失、新建后读不到标签时给出本地提示', async () => {
    const { context } = createFakeContext();
    const missing = await resolveMemberDraft(
      [{ kind: 'draft', draftId: 'draft-missing' }],
      currentDrafts().value,
      context,
    );
    assert.deepEqual(missing, {
      ok: false,
      message: '成员草稿里的暂存标签已不存在，请重新加入后再保存。',
    });

    const dropped = createFakeContext({ dropCreatedTag: true });
    const draft = draftOf('draft-1', '待办', RED);
    const resolved = await resolveMemberDraft(
      [{ kind: 'draft', draftId: draft.id }],
      [draft],
      dropped.context,
    );
    assert.deepEqual(resolved, {
      ok: false,
      message: '新建标签「待办」后没有找到它，请重试。',
    });
  });

  it('按规范化名称查找已保存预设', () => {
    const saved = initialTags();
    assert.equal(findSavedTagByName(saved, ' report ')?.id, TAG_REPORT);
    assert.equal(findSavedTagByName(saved, 'ＲＥＰＯＲＴ')?.id, TAG_REPORT);
    assert.equal(findSavedTagByName(saved, '不存在'), null);
  });
});
