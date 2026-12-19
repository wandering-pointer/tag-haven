/**
 * 标签管理暂存区：新建的预设标签先只保存在内存里，加入常用组时才创建为项目预设。
 *
 * 暂存状态放在模块级单例里：标签管理弹窗关闭、组件卸载后重新打开仍然保留；
 * 退出项目时由父组件调用 `clearTagDrafts()` 清空。名称规则与项目清单一致：
 * 去首尾空白、拒绝空名称与控制字符，并按规范化文本与已保存预设、其他暂存标签判重。
 *
 * 入组保存的顺序固定为「先确保预设存在，再替换组成员」：已有同名预设时直接复用，
 * 否则按暂存颜色调用 `createTag`。任一步失败都不改动暂存区，由调用方保留标签以便重试；
 * 重试时同名预设继续复用，不会重复创建。
 */
import { ref, type Ref } from 'vue';
import type { ProjectGroup, ProjectTag, TagColor } from '../api/project';
import { t } from '../i18n';
import { normalizeText, sanitizeTagName } from '../workspace/normalize';

/** 暂存标签：尚未保存为项目预设的新建标签。 */
export interface TagDraft {
  /** 暂存区本地标识，用于组件 key 与操作定位。 */
  id: string;
  /** 显示名，可随时修改。 */
  name: string;
  /** 随预设保存的结果色，可随时修改。 */
  color: TagColor;
}

/** 成员草稿里的一项：已保存预设或暂存标签。 */
export type MemberDraftEntry =
  | { kind: 'tag'; tagId: string }
  | { kind: 'draft'; draftId: string };

/** 暂存标签操作的结果：成功返回草稿，失败返回给用户看的原因。 */
export type DraftResult =
  | { ok: true; draft: TagDraft }
  | { ok: false; message: string };

/** 校验名称的结果：通过时返回规范名称，否则返回中文原因。 */
export type DraftNameCheck =
  | { ok: true; name: string }
  | { ok: false; message: string };

/** 草稿本地标识前缀。 */
const DRAFT_ID_PREFIX = 'draft-';

/** 当前暂存区草稿；模块级单例，弹窗关闭后不丢失。 */
const drafts: Ref<TagDraft[]> = ref([]);

/** 草稿本地标识序号；每次创建递增，只在本次页面会话内保证唯一。 */
let draftSerial = 0;

/** 读取暂存区列表（响应式引用）；标签管理组件直接绑定它。 */
export function currentDrafts(): Ref<TagDraft[]> {
  return drafts;
}

/** 在已保存预设里按规范化名称查找同名标签；没有时返回 null。 */
export function findSavedTagByName(
  savedTags: readonly ProjectTag[],
  name: string,
): ProjectTag | null {
  const key = normalizeText(name.trim());
  return savedTags.find((tag) => normalizeText(tag.name) === key) ?? null;
}

/** 在暂存区里按标识查找草稿；没有时返回 null。 */
export function findDraftById(
  draftList: readonly TagDraft[],
  draftId: string,
): TagDraft | null {
  return draftList.find((draft) => draft.id === draftId) ?? null;
}

/**
 * 校验暂存标签名称：去首尾空白并拒绝空名称、控制字符，
 * 同时检查已保存预设与其他暂存标签里的同名项；编辑时用 `editingDraftId` 排除自己。
 */
export function checkDraftName(
  input: string,
  savedTags: readonly ProjectTag[],
  existingDrafts: readonly TagDraft[],
  editingDraftId = '',
): DraftNameCheck {
  const name = sanitizeTagName(input);
  if (name === null) {
    return {
      ok: false,
      message: input.trim() === '' ? t('draft.emptyName') : t('draft.controlChars'),
    };
  }
  const saved = findSavedTagByName(savedTags, name);
  if (saved !== null) {
    return {
      ok: false,
      message: t('draft.samePreset', { name: saved.name }),
    };
  }
  const key = normalizeText(name);
  const duplicate = existingDrafts.find(
    (draft) => draft.id !== editingDraftId && normalizeText(draft.name) === key,
  );
  if (duplicate !== undefined) {
    return {
      ok: false,
      message: t('draft.sameDraft', { name: duplicate.name }),
    };
  }
  return { ok: true, name };
}

/** 把新建标签放入暂存区；只改内存，不访问服务端。 */
export function addTagDraft(
  input: string,
  color: TagColor,
  savedTags: readonly ProjectTag[],
): DraftResult {
  const checked = checkDraftName(input, savedTags, drafts.value);
  if (!checked.ok) {
    return checked;
  }
  draftSerial += 1;
  const draft: TagDraft = {
    id: `${DRAFT_ID_PREFIX}${draftSerial}`,
    name: checked.name,
    color,
  };
  drafts.value = [...drafts.value, draft];
  return { ok: true, draft };
}

/** 修改暂存标签的名称与颜色；名称仍要通过合法性与重名校验。 */
export function updateTagDraft(
  draftId: string,
  input: string,
  color: TagColor,
  savedTags: readonly ProjectTag[],
): DraftResult {
  const target = findDraftById(drafts.value, draftId);
  if (target === null) {
    return { ok: false, message: t('draft.missingDraft') };
  }
  const checked = checkDraftName(input, savedTags, drafts.value, draftId);
  if (!checked.ok) {
    return checked;
  }
  const updated: TagDraft = { ...target, name: checked.name, color };
  drafts.value = drafts.value.map((draft) => (draft.id === draftId ? updated : draft));
  return { ok: true, draft: updated };
}

/** 把一个或多个暂存标签移出暂存区；只改内存，不访问服务端。 */
export function removeTagDrafts(draftIds: readonly string[]): void {
  if (draftIds.length === 0) {
    return;
  }
  const removing = new Set(draftIds);
  drafts.value = drafts.value.filter((draft) => !removing.has(draft.id));
}

/** 清空暂存区；退出项目时由父组件调用。 */
export function clearTagDrafts(): void {
  drafts.value = [];
}

/** 保存暂存标签或成员草稿所需的最小操作接口；真实模式由 lexicon 适配。 */
export interface DraftSaveContext {
  /** 当前已保存预设（每次调用读取最新清单）。 */
  tags: () => readonly ProjectTag[];
  /** 当前全部快捷组（每次调用读取最新清单）。 */
  groups: () => readonly ProjectGroup[];
  /** 按名称与颜色新建预设；成功返回 true。 */
  createTag: (name: string, color: TagColor) => Promise<boolean>;
  /** 整体替换一个快捷组的成员；成功返回 true。 */
  setGroupTags: (groupId: string, tagIds: string[]) => Promise<boolean>;
}

/** 确保暂存标签对应的预设存在后的结果。 */
export interface EnsurePresetResult {
  /** 可用的预设标识；失败时为 null。 */
  tagId: string | null;
  /** 是否复用了同名已保存预设而没有新建。 */
  reused: boolean;
  /** 失败时的本地提示；空串表示沿用 lexicon 给出的反馈。 */
  message: string;
}

/**
 * 确保暂存标签对应的项目预设已存在：当前清单里已有同名预设时直接复用；
 * 否则按草稿颜色新建，再从最新清单按名称取回。失败时不改动暂存区。
 */
export async function ensureDraftPreset(
  draft: TagDraft,
  context: DraftSaveContext,
): Promise<EnsurePresetResult> {
  const existing = findSavedTagByName(context.tags(), draft.name);
  if (existing !== null) {
    return { tagId: existing.id, reused: true, message: '' };
  }
  if (!(await context.createTag(draft.name, draft.color))) {
    return { tagId: null, reused: false, message: '' };
  }
  const saved = findSavedTagByName(context.tags(), draft.name);
  if (saved === null) {
    return {
      tagId: null,
      reused: false,
      message: t('draft.missingCreated', { name: draft.name }),
    };
  }
  return { tagId: saved.id, reused: false, message: '' };
}

/** 解析成员草稿的结果：成功时给出按顺序的真实成员标识与涉及的暂存标签标识。 */
export type ResolveMemberDraftResult =
  | { ok: true; tagIds: string[]; draftIds: string[] }
  | { ok: false; message: string };

/**
 * 把成员草稿里的暂存标签逐个落为项目预设，并按草稿顺序解析出真实成员标识。
 * 只读暂存区与草稿参数：任一步失败都返回 ok=false，由调用方保留暂存标签与成员草稿以便重试；
 * 重试时已有同名预设直接复用，不会重复创建。
 */
export async function resolveMemberDraft(
  entries: readonly MemberDraftEntry[],
  draftList: readonly TagDraft[],
  context: DraftSaveContext,
): Promise<ResolveMemberDraftResult> {
  const tagIds: string[] = [];
  const draftIds: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'tag') {
      if (!tagIds.includes(entry.tagId)) {
        tagIds.push(entry.tagId);
      }
      continue;
    }
    const draft = findDraftById(draftList, entry.draftId);
    if (draft === null) {
      return { ok: false, message: t('draft.memberMissing') };
    }
    const ensured = await ensureDraftPreset(draft, context);
    if (ensured.tagId === null) {
      return { ok: false, message: ensured.message };
    }
    if (!draftIds.includes(draft.id)) {
      draftIds.push(draft.id);
    }
    if (!tagIds.includes(ensured.tagId)) {
      tagIds.push(ensured.tagId);
    }
  }
  return { ok: true, tagIds, draftIds };
}

/** 把单个暂存标签加入快捷组的结果。 */
export interface JoinDraftResult {
  /** 是否已成功加入快捷组。 */
  ok: boolean;
  /** 已解析出的预设标识；只有找不到组或新建失败时为 null。 */
  tagId: string | null;
  /** 是否复用了同名已保存预设。 */
  reused: boolean;
  /** 成功时该标签是否本来就在组里（没有重复提交成员）。 */
  alreadyMember: boolean;
  /** 失败时的本地提示；空串表示沿用 lexicon 给出的反馈。 */
  message: string;
}

/**
 * 把一个暂存标签加入指定快捷组：先确保同名预设存在（没有则按草稿颜色创建），
 * 再把预设追加到组员末尾；组里已有该标签时不再重复提交成员。
 * 任一步失败都返回 ok=false，调用方保留暂存标签以便重试；重试时同名预设直接复用。
 */
export async function joinDraftToGroup(
  draft: TagDraft,
  groupId: string,
  context: DraftSaveContext,
): Promise<JoinDraftResult> {
  const group = context.groups().find((item) => item.id === groupId);
  if (group === undefined) {
    return {
      ok: false,
      tagId: null,
      reused: false,
      alreadyMember: false,
      message: t('draft.groupMissing'),
    };
  }
  const ensured = await ensureDraftPreset(draft, context);
  if (ensured.tagId === null) {
    return {
      ok: false,
      tagId: null,
      reused: false,
      alreadyMember: false,
      message: ensured.message,
    };
  }
  const latest = context.groups().find((item) => item.id === groupId);
  if (latest === undefined) {
    return {
      ok: false,
      tagId: ensured.tagId,
      reused: ensured.reused,
      alreadyMember: false,
      message: t('draft.groupMissing'),
    };
  }
  if (latest.tagIds.includes(ensured.tagId)) {
    return {
      ok: true,
      tagId: ensured.tagId,
      reused: ensured.reused,
      alreadyMember: true,
      message: '',
    };
  }
  if (!(await context.setGroupTags(groupId, [...latest.tagIds, ensured.tagId]))) {
    return {
      ok: false,
      tagId: ensured.tagId,
      reused: ensured.reused,
      alreadyMember: false,
      message: '',
    };
  }
  return {
    ok: true,
    tagId: ensured.tagId,
    reused: ensured.reused,
    alreadyMember: false,
    message: '',
  };
}
