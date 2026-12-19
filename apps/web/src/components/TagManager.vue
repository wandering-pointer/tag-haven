<script setup lang="ts">
/**
 * 标签与快捷组管理面板：只用于真实项目模式，接入 useWorkspaceReal 暴露的词典操作。
 *
 * 界面按层级分成三块：顶部说明，上半区「预设标签」（暂存区与已保存预设），
 * 下半区「常用组」（新建、组卡片、组成员）。组的成员在组卡片内以缩进与竖线嵌套展示：
 * 收起时展示只读的成员标签，展开后变成可排序、可移出的成员编辑区。
 *
 * 新建预设标签只写入模块级内存暂存区，不立即请求服务端；暂存标签可改名称、改颜色与移出，
 * 也可从暂存区直接选择常用组一键加入。它有两种保存路径：暂存标签行里的「加入」直接加入所选常用组；
 * 或者先把暂存标签加入某个组的成员草稿，再点「保存成员」。两条路径都先按规范化名称复用同名预设，
 * 没有同名预设时才按暂存颜色调用「新建标签」，最后以真实标签标识保存组成员；成功后才移出暂存区。
 * 任一步失败都保留暂存标签与成员草稿，并在面板内提示重试；重试时同名预设直接复用，不会重复创建。
 *
 * 暂存区跨弹窗关闭保留（弹窗关闭时本组件卸载，状态在 tagDrafts.ts 的模块级单例里），
 * 退出项目时由父组件调用 clearTagDrafts() 清空。已保存预设区默认折叠，点开后才展开改名、改色与删除；
 * 已保存预设的编辑表单放在折叠区之外：从左侧标签区点击标签（`editName`）与在已保存预设里点标签或「编辑」
 * 共用同一个表单，打开时展开已保存预设区并滚到表单，收起列表不会关闭表单或丢掉输入。
 * 命中暂存标签则打开暂存编辑面板，都未命中则打开同名的新建暂存表单并先按纯白调色。
 * 删除预设与快捷组前会讲清影响并等待确认；每个服务端写入都带调用者所见的清单修订号，冲突由状态层重新载入。
 * 内存示例模式不使用本组件，示例数据保持独立。
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import type { ProjectGroup, ProjectTag, TagColor } from '../api/project';
import { t } from '../i18n';
import type { LexiconController } from '../workspace/useWorkspaceReal';
import { normalizeText } from '../workspace/normalize';
import { DEFAULT_TAG_COLOR, tagColorStyleVariables } from '../workspace/tagPalette';
import TagPill from '../workspace/components/TagPill.vue';
import AppIcon from './AppIcon.vue';
import TagPalette from './TagPalette.vue';
import {
  addTagDraft,
  currentDrafts,
  findDraftById,
  findSavedTagByName,
  joinDraftToGroup,
  removeTagDrafts,
  resolveMemberDraft,
  updateTagDraft,
  type DraftSaveContext,
  type MemberDraftEntry,
  type TagDraft,
} from './tagDrafts';

/** 成员候选下拉里已保存预设选项的取值前缀。 */
const SAVED_OPTION_PREFIX = 'tag:';

/** 成员候选下拉里暂存标签选项的取值前缀。 */
const DRAFT_OPTION_PREFIX = 'draft:';

/** 面板内的一条本地提示。 */
interface LocalNotice {
  /** 是否成功。 */
  ok: boolean;
  /** 给用户看的中文提示。 */
  message: string;
}

const props = defineProps<{
  /** 全部已保存预设标签。 */
  tags: ProjectTag[];
  /** 全部快捷组，按清单顺序。 */
  groups: ProjectGroup[];
  /** 每个标签标识对应的文件数。 */
  tagFileCounts: Record<string, number>;
  /** 是否正在执行操作。 */
  busy: boolean;
  /** 索引是否可用；不可用时服务端会拒绝写入。 */
  indexReady: boolean;
  /** 词典操作。 */
  lexicon: LexiconController;
  /** 从左侧标签区请求编辑的标签名；命中已保存预设打开编辑，否则命中暂存或打开同名新建。 */
  editName?: string;
}>();

/** 组件实例内唯一的标识前缀，用于输入框与标签的关联。 */
const instanceId = useId();

/** 输入框标识。 */
function fieldId(name: string): string {
  return `${instanceId}-${name}`;
}

/** 暂存区草稿列表；模块级单例，组件重新挂载后沿用。 */
const drafts = currentDrafts();

/** 新建暂存标签的输入内容。 */
const newTagName = ref('');

/** 新建暂存标签选中的颜色；默认纯白。 */
const newTagColor = ref<TagColor>(DEFAULT_TAG_COLOR);

/** 新建快捷组的输入内容。 */
const newGroupName = ref('');

/** 正在编辑的已保存预设标识；没有时为空串。 */
const editingTagId = ref('');

/** 已保存预设的编辑输入内容。 */
const editingTagName = ref('');

/** 已保存预设的编辑颜色；默认纯白。 */
const editingTagColor = ref<TagColor>(DEFAULT_TAG_COLOR);

/** 正在编辑的暂存标签标识；没有时为空串。 */
const editingDraftId = ref('');

/** 暂存标签的编辑输入内容。 */
const editingDraftName = ref('');

/** 暂存标签的编辑颜色；默认纯白。 */
const editingDraftColor = ref<TagColor>(DEFAULT_TAG_COLOR);

/** 已保存预设区是否展开；默认折叠。 */
const savedExpanded = ref(false);

/** 暂存区与快捷加入操作的本地提示。 */
const draftNotice = ref<LocalNotice | null>(null);

/** 保存组成员操作的本地提示。 */
const groupNotice = ref<LocalNotice | null>(null);

/** 正在通过暂存行快捷入口加入常用组的暂存标签标识；没有时为空串。 */
const joiningDraftId = ref('');

/** 是否正在保存组成员草稿。 */
const savingMembers = ref(false);

/** 每个暂存标签在快捷加入里选中的常用组标识。 */
const joinTargets = ref<Record<string, string>>({});

/** 正在改名的快捷组标识；没有时为空串。 */
const editingGroupId = ref('');

/** 快捷组改名输入内容。 */
const editingGroupName = ref('');

/** 正在编辑成员的快捷组标识；没有时为空串。 */
const memberGroupId = ref('');

/** 成员草稿：已保存预设或暂存标签，顺序即组内顺序。 */
const memberDraft = ref<MemberDraftEntry[]>([]);

/** 准备加入成员的候选选项取值。 */
const memberCandidate = ref('');

/** 等待确认删除的标签标识；没有时为空串。 */
const deletingTagId = ref('');

/** 等待确认删除的快捷组标识；没有时为空串。 */
const deletingGroupId = ref('');

/** 已保存预设的编辑表单；从已保存列表或左侧标签区打开编辑时都滚到它。 */
const editorEl = ref<HTMLElement | null>(null);

/** 暂存标签的编辑面板，用于从左侧点入时滚到可见位置。 */
const draftEditorEl = ref<HTMLElement | null>(null);

/** 新建暂存标签表单，用于同名新建时滚到可见位置。 */
const newTagFormEl = ref<HTMLElement | null>(null);

/** 标签显示名索引。 */
const tagNameById = computed(() => new Map(props.tags.map((tag) => [tag.id, tag.name])));

/** 正在编辑的已保存预设；没有时为 null。 */
const editingTag = computed(
  () => props.tags.find((tag) => tag.id === editingTagId.value) ?? null,
);

/** 正在编辑的暂存标签；没有时为 null。 */
const editingDraft = computed(() => findDraftById(drafts.value, editingDraftId.value));

/** 本地是否正在执行保存或快捷加入；用于互斥。 */
const localBusy = computed(() => joiningDraftId.value !== '' || savingMembers.value);

/** 能否编辑暂存区；只改内存，不依赖索引可用。 */
const canStage = computed(() => !props.busy && !localBusy.value);

/** 写入是否被服务端允许。 */
const canWrite = computed(() => !props.busy && !localBusy.value && props.indexReady);

/** 成员草稿是否与清单里的组成员一致；含暂存标签时一定视为有改动。 */
const memberDirty = computed(() => {
  const group = props.groups.find((item) => item.id === memberGroupId.value);
  if (!group) {
    return false;
  }
  if (group.tagIds.length !== memberDraft.value.length) {
    return true;
  }
  return memberDraft.value.some(
    (entry, index) => entry.kind !== 'tag' || entry.tagId !== group.tagIds[index],
  );
});

/** 成员草稿里是否还有暂存标签。 */
const memberHasDraft = computed(() =>
  memberDraft.value.some((entry) => entry.kind === 'draft'),
);

/** 成员候选里还没放进草稿的已保存预设。 */
const savedMemberCandidates = computed(() =>
  props.tags.filter(
    (tag) =>
      !memberDraft.value.some((entry) => entry.kind === 'tag' && entry.tagId === tag.id),
  ),
);

/** 成员候选里还没放进草稿的暂存标签。 */
const draftMemberCandidates = computed(() =>
  drafts.value.filter(
    (draft) =>
      !memberDraft.value.some(
        (entry) => entry.kind === 'draft' && entry.draftId === draft.id,
      ),
  ),
);

/** 等待确认删除的标签。 */
const deletingTag = computed(() =>
  props.tags.find((tag) => tag.id === deletingTagId.value) ?? null,
);

/** 删除这个标签会波及的范围。 */
const deletingImpact = computed(() =>
  deletingTag.value === null
    ? { groupNames: [], fileCount: 0 }
    : props.lexicon.deleteImpact(deletingTag.value.id),
);

/** 真实词典操作适配出的暂存保存上下文；每次调用读取最新清单。 */
const saveContext: DraftSaveContext = {
  tags: () => props.lexicon.tags.value,
  groups: () => props.lexicon.groups.value,
  createTag: (name, color) => props.lexicon.createTag(name, color),
  setGroupTags: (groupId, tagIds) => props.lexicon.setGroupTags(groupId, tagIds),
};

/** 标签名。 */
function tagName(tagId: string): string {
  return tagNameById.value.get(tagId) ?? tagId;
}

/** 按标识取暂存标签；没有时返回 null。 */
function draftOf(draftId: string): TagDraft | null {
  return findDraftById(drafts.value, draftId);
}

/** 暂存标签是否有同名已保存预设（入组时会直接复用）。 */
function hasSavedSameName(draft: TagDraft): boolean {
  return findSavedTagByName(props.tags, draft.name) !== null;
}

/** 标签胶囊样式变量；暂存标签也按自己的颜色预览。 */
function draftColorStyle(draft: TagDraft): Record<string, string> {
  return tagColorStyleVariables(draft.color);
}

/** 成员草稿项在界面上显示的名称。 */
function memberEntryName(entry: MemberDraftEntry): string {
  if (entry.kind === 'tag') {
    return tagName(entry.tagId);
  }
  return draftOf(entry.draftId)?.name ?? t('tagManager.removedDraft');
}

/** 成员草稿项的颜色预览样式。 */
function memberEntryStyle(entry: MemberDraftEntry): Record<string, string> {
  const draft = entry.kind === 'draft' ? draftOf(entry.draftId) : null;
  return tagColorStyleVariables(draft?.color ?? DEFAULT_TAG_COLOR);
}

/** 成员草稿项的列表 key；同一草稿或预设不会重复出现。 */
function memberEntryKey(entry: MemberDraftEntry): string {
  return entry.kind === 'tag' ? `tag:${entry.tagId}` : `draft:${entry.draftId}`;
}

/** 成员候选里已保存预设的取值。 */
function savedOptionValue(tagId: string): string {
  return `${SAVED_OPTION_PREFIX}${tagId}`;
}

/** 成员候选里暂存标签的取值。 */
function draftOptionValue(draftId: string): string {
  return `${DRAFT_OPTION_PREFIX}${draftId}`;
}

/** 把成员候选下拉的取值解析成成员草稿项；无法识别时返回 null。 */
function parseMemberCandidate(value: string): MemberDraftEntry | null {
  if (value.startsWith(SAVED_OPTION_PREFIX)) {
    const tagId = value.slice(SAVED_OPTION_PREFIX.length);
    return tagId === '' ? null : { kind: 'tag', tagId };
  }
  if (value.startsWith(DRAFT_OPTION_PREFIX)) {
    const draftId = value.slice(DRAFT_OPTION_PREFIX.length);
    return draftId === '' ? null : { kind: 'draft', draftId };
  }
  return null;
}

/** 标签的同名文件数文案；预设与文件标签相互独立，这里只统计同名数量。 */
function fileCountText(tagId: string): string {
  const count = props.tagFileCounts[tagId] ?? 0;
  return count === 0
    ? t('tagManager.fileCount.zero')
    : t('tagManager.fileCount.count', { count });
}

/** 删除影响文案：只影响常用组与预设建议，不改动文件上已有的标签。 */
const deleteImpactText = computed(() => {
  const impact = deletingImpact.value;
  const groups =
    impact.groupNames.length === 0
      ? t('tagManager.impact.notInGroups')
      : t('tagManager.impact.inGroups', {
          groups: impact.groupNames
            .map((name) => t('tagManager.groupQuoted', { name }))
            .join(t('common.listSeparator')),
        });
  const files =
    impact.fileCount === 0
      ? t('tagManager.impact.noFiles')
      : t('tagManager.impact.files', { count: impact.fileCount });
  return `${groups}${files}`;
});

/** 把新建标签放入内存暂存区，不请求服务端。 */
function submitNewTag(): void {
  if (!canStage.value) {
    return;
  }
  const result = addTagDraft(newTagName.value, newTagColor.value, props.tags);
  if (!result.ok) {
    draftNotice.value = { ok: false, message: result.message };
    return;
  }
  newTagName.value = '';
  newTagColor.value = DEFAULT_TAG_COLOR;
  draftNotice.value = {
    ok: true,
    message: t('tagManager.staged', { name: result.draft.name }),
  };
}

/** 新建快捷组。 */
async function submitNewGroup(): Promise<void> {
  if (await props.lexicon.createGroup(newGroupName.value)) {
    newGroupName.value = '';
  }
}

/** 开始编辑已保存预设：名称与颜色都对齐到清单里的当前值，展开已保存预设区并滚到编辑表单。 */
function startTagEdit(tag: ProjectTag): void {
  cancelDraftEdit();
  savedExpanded.value = true;
  editingTagId.value = tag.id;
  editingTagName.value = tag.name;
  editingTagColor.value = tag.color ?? DEFAULT_TAG_COLOR;
  revealEditor();
}

/** 提交已保存预设的编辑：名称与颜色一起写入。 */
async function submitTagEdit(): Promise<void> {
  const tagId = editingTagId.value;
  if (tagId === '') {
    return;
  }
  if (await props.lexicon.renameTag(tagId, editingTagName.value, editingTagColor.value)) {
    cancelTagEdit();
  }
}

/** 取消已保存预设编辑，清空草稿。 */
function cancelTagEdit(): void {
  editingTagId.value = '';
  editingTagName.value = '';
  editingTagColor.value = DEFAULT_TAG_COLOR;
}

/** 开始编辑暂存标签：名称与颜色都对齐到暂存区里的当前值。 */
function startDraftEdit(draft: TagDraft): void {
  cancelTagEdit();
  editingDraftId.value = draft.id;
  editingDraftName.value = draft.name;
  editingDraftColor.value = draft.color;
}

/** 提交暂存标签编辑：只改内存暂存区，不请求服务端。 */
function submitDraftEdit(): void {
  const draftId = editingDraftId.value;
  if (draftId === '' || !canStage.value) {
    return;
  }
  const result = updateTagDraft(draftId, editingDraftName.value, editingDraftColor.value, props.tags);
  if (!result.ok) {
    draftNotice.value = { ok: false, message: result.message };
    return;
  }
  draftNotice.value = { ok: true, message: t('tagManager.updatedDraft', { name: result.draft.name }) };
  cancelDraftEdit();
}

/** 取消暂存标签编辑，清空草稿。 */
function cancelDraftEdit(): void {
  editingDraftId.value = '';
  editingDraftName.value = '';
  editingDraftColor.value = DEFAULT_TAG_COLOR;
}

/** 切换已保存预设区的展开状态；编辑表单在折叠区之外，收起或展开都不打断正在进行的编辑。 */
function toggleSaved(): void {
  savedExpanded.value = !savedExpanded.value;
}

/** 把已保存预设的编辑表单滚到可见位置；从已保存列表或左侧标签区进入都走这里，没有挂载时什么也不做。 */
function revealEditor(): void {
  void nextTick(() => {
    editorEl.value?.scrollIntoView({ block: 'start' });
  });
}

/** 把暂存标签的编辑面板滚到可见位置；没有挂载到页面时什么也不做。 */
function revealDraftEditor(): void {
  void nextTick(() => {
    draftEditorEl.value?.scrollIntoView({ block: 'nearest' });
  });
}

/** 把新建暂存标签表单滚到可见位置；没有挂载到页面时什么也不做。 */
function revealNewTagForm(): void {
  void nextTick(() => {
    newTagFormEl.value?.scrollIntoView({ block: 'nearest' });
  });
}

/**
 * 响应左侧标签区的编辑请求：
 * 名称命中已保存预设时展开已保存预设区，打开与已保存列表共用的编辑表单并滚到表单；
 * 命中暂存标签时打开暂存编辑面板；
 * 都未命中时按同名新建暂存处理，颜色先给纯白，等用户选好再进入暂存区。
 */
function openTagEditByName(name: string): void {
  const key = normalizeText(name);
  const existing = props.tags.find((tag) => normalizeText(tag.name) === key);
  if (existing !== undefined) {
    startTagEdit(existing);
    return;
  }
  const staged = drafts.value.find((draft) => normalizeText(draft.name) === key);
  if (staged !== undefined) {
    startDraftEdit(staged);
    revealDraftEditor();
    return;
  }
  cancelTagEdit();
  cancelDraftEdit();
  newTagName.value = name;
  newTagColor.value = DEFAULT_TAG_COLOR;
  revealNewTagForm();
}

// 左侧标签区点标签时把名称传进来；重复点击同一名称由上层在关闭后清空 editName 重新触发。
watch(
  () => props.editName,
  (name) => {
    const requested = name?.trim() ?? '';
    if (requested === '') {
      return;
    }
    openTagEditByName(requested);
  },
  { immediate: true },
);

/** 把指定暂存标签移出暂存区，并清掉界面上对它们的引用。 */
function dropDrafts(draftIds: readonly string[]): void {
  if (draftIds.length === 0) {
    return;
  }
  removeTagDrafts(draftIds);
  const removing = new Set(draftIds);
  if (removing.has(editingDraftId.value)) {
    cancelDraftEdit();
  }
  memberDraft.value = memberDraft.value.filter(
    (entry) => entry.kind !== 'draft' || !removing.has(entry.draftId),
  );
  const targets = { ...joinTargets.value };
  for (const draftId of draftIds) {
    delete targets[draftId];
  }
  joinTargets.value = targets;
}

/** 从暂存区移出一个暂存标签。 */
function removeDraft(draft: TagDraft): void {
  dropDrafts([draft.id]);
  draftNotice.value = { ok: true, message: t('tagManager.removedFromStage', { name: draft.name }) };
}

/** 读取暂存标签在快捷加入里选中的常用组标识。 */
function joinTarget(draftId: string): string {
  return joinTargets.value[draftId] ?? '';
}

/** 记下暂存标签在快捷加入里选中的常用组标识。 */
function setJoinTarget(draftId: string, event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  joinTargets.value = { ...joinTargets.value, [draftId]: target.value };
}

/** 把单个暂存标签通过快捷入口加入所选常用组；成功后移出暂存区，失败时保留以便重试。 */
async function joinDraftFromStage(draft: TagDraft, groupId: string): Promise<void> {
  if (groupId === '' || localBusy.value || !canWrite.value) {
    return;
  }
  const current = draftOf(draft.id) ?? draft;
  const group = props.groups.find((item) => item.id === groupId);
  if (group === undefined) {
    draftNotice.value = { ok: false, message: t('draft.groupMissing') };
    return;
  }
  const memberOpenForGroup = memberGroupId.value === groupId;
  const dirtyBefore = memberDirty.value;
  const hadDraftEntry = memberDraft.value.some(
    (entry) => entry.kind === 'draft' && entry.draftId === current.id,
  );
  joiningDraftId.value = current.id;
  draftNotice.value = null;
  try {
    const result = await joinDraftToGroup(current, groupId, saveContext);
    if (!result.ok) {
      draftNotice.value = {
        ok: false,
        message:
          result.message ||
          t('tagManager.joinFailed', { name: group.name }),
      };
      return;
    }
    const tagId = result.tagId;
    if (tagId !== null && hadDraftEntry) {
      const alreadyListed = memberDraft.value.some(
        (entry) => entry.kind === 'tag' && entry.tagId === tagId,
      );
      memberDraft.value = memberDraft.value.flatMap((entry) => {
        if (entry.kind !== 'draft' || entry.draftId !== current.id) {
          return [entry];
        }
        return alreadyListed ? [] : [{ kind: 'tag' as const, tagId }];
      });
    } else if (memberOpenForGroup && !dirtyBefore) {
      const latest = props.lexicon.groups.value.find((item) => item.id === groupId);
      if (latest !== undefined) {
        memberDraft.value = latest.tagIds.map((id) => ({ kind: 'tag', tagId: id }));
      }
    }
    dropDrafts([current.id]);
    const latestGroup = props.lexicon.groups.value.find((item) => item.id === groupId);
    const groupName = latestGroup?.name ?? group.name;
    draftNotice.value = {
      ok: true,
      message: result.alreadyMember
        ? t('tagManager.alreadyMember', { tag: current.name, group: groupName })
        : result.reused
          ? t('tagManager.reusedPreset', { tag: current.name, group: groupName })
          : t('tagManager.savedPreset', { tag: current.name, group: groupName }),
    };
  } finally {
    joiningDraftId.value = '';
  }
}

/** 开始给快捷组改名。 */
function startGroupRename(group: ProjectGroup): void {
  editingGroupId.value = group.id;
  editingGroupName.value = group.name;
}

/** 提交快捷组改名。 */
async function submitGroupRename(): Promise<void> {
  const groupId = editingGroupId.value;
  if (groupId === '') {
    return;
  }
  if (await props.lexicon.renameGroup(groupId, editingGroupName.value)) {
    editingGroupId.value = '';
    editingGroupName.value = '';
  }
}

/** 取消快捷组改名。 */
function cancelGroupRename(): void {
  editingGroupId.value = '';
  editingGroupName.value = '';
}

/** 打开成员编辑，并把草稿对齐到清单里的当前成员。 */
function openMembers(group: ProjectGroup): void {
  memberGroupId.value = group.id;
  memberDraft.value = group.tagIds.map((tagId) => ({ kind: 'tag', tagId }));
  memberCandidate.value = '';
  groupNotice.value = null;
}

/** 关闭成员编辑。 */
function closeMembers(): void {
  memberGroupId.value = '';
  memberDraft.value = [];
  memberCandidate.value = '';
  groupNotice.value = null;
}

/** 把选中的候选标签或暂存标签加到成员草稿末尾。 */
function addMember(): void {
  const entry = parseMemberCandidate(memberCandidate.value);
  if (entry === null) {
    return;
  }
  if (entry.kind === 'tag') {
    if (memberDraft.value.some((item) => item.kind === 'tag' && item.tagId === entry.tagId)) {
      return;
    }
  } else {
    if (draftOf(entry.draftId) === null) {
      return;
    }
    if (
      memberDraft.value.some((item) => item.kind === 'draft' && item.draftId === entry.draftId)
    ) {
      return;
    }
  }
  memberDraft.value = [...memberDraft.value, entry];
  memberCandidate.value = '';
}

/** 从成员草稿里移除一项。 */
function removeMember(entry: MemberDraftEntry): void {
  if (entry.kind === 'tag') {
    const tagId = entry.tagId;
    memberDraft.value = memberDraft.value.filter(
      (item) => !(item.kind === 'tag' && item.tagId === tagId),
    );
    return;
  }
  const draftId = entry.draftId;
  memberDraft.value = memberDraft.value.filter(
    (item) => !(item.kind === 'draft' && item.draftId === draftId),
  );
}

/** 成员草稿里上移或下移一位。 */
function shiftMember(index: number, offset: number): void {
  const target = index + offset;
  const next = [...memberDraft.value];
  const moved = next[index];
  const swapped = next[target];
  if (moved === undefined || swapped === undefined) {
    return;
  }
  next[index] = swapped;
  next[target] = moved;
  memberDraft.value = next;
}

/**
 * 保存成员草稿：先把草稿里的暂存标签落为预设，再以真实标签标识保存组成员。
 * 全部成功后才把涉及的暂存标签移出暂存区；任一步失败都保留暂存与成员草稿，可重试。
 */
async function saveMembers(): Promise<void> {
  const groupId = memberGroupId.value;
  if (groupId === '' || localBusy.value || !canWrite.value) {
    return;
  }
  savingMembers.value = true;
  groupNotice.value = null;
  try {
    const resolved = await resolveMemberDraft(memberDraft.value, drafts.value, saveContext);
    if (!resolved.ok) {
      groupNotice.value = {
        ok: false,
        message: resolved.message || t('tagManager.saveMembersFailed'),
      };
      return;
    }
    if (!(await props.lexicon.setGroupTags(groupId, resolved.tagIds))) {
      groupNotice.value = {
        ok: false,
        message: t('tagManager.saveMembersFailed'),
      };
      return;
    }
    dropDrafts(resolved.draftIds);
    closeMembers();
  } finally {
    savingMembers.value = false;
  }
}

/** 放弃成员草稿，回到清单里的成员。 */
function resetMembers(): void {
  const group = props.groups.find((item) => item.id === memberGroupId.value);
  memberDraft.value = group ? group.tagIds.map((tagId) => ({ kind: 'tag', tagId })) : [];
  memberCandidate.value = '';
  groupNotice.value = null;
}

/** 请用户确认删除预设，并先把影响算出来给他看。 */
function askDeleteTag(tag: ProjectTag): void {
  deletingTagId.value = tag.id;
}

/** 确认删除预设标签。 */
async function confirmDeleteTag(): Promise<void> {
  const tagId = deletingTagId.value;
  if (tagId === '') {
    return;
  }
  if (await props.lexicon.deleteTag(tagId)) {
    deletingTagId.value = '';
    if (editingTagId.value === tagId) {
      cancelTagEdit();
    }
    if (memberDraft.value.some((entry) => entry.kind === 'tag' && entry.tagId === tagId)) {
      memberDraft.value = memberDraft.value.filter(
        (entry) => !(entry.kind === 'tag' && entry.tagId === tagId),
      );
    }
  }
}

/** 取消删除预设标签。 */
function cancelDeleteTag(): void {
  deletingTagId.value = '';
}

/** 请用户确认删除快捷组。 */
function askDelete(group: ProjectGroup): void {
  deletingGroupId.value = group.id;
}

/** 确认删除快捷组。 */
async function confirmDelete(): Promise<void> {
  const groupId = deletingGroupId.value;
  if (groupId === '') {
    return;
  }
  if (await props.lexicon.deleteGroup(groupId)) {
    deletingGroupId.value = '';
    if (editingGroupId.value === groupId) {
      cancelGroupRename();
    }
    if (memberGroupId.value === groupId) {
      closeMembers();
    }
  }
}

/** 取消删除快捷组。 */
function cancelDelete(): void {
  deletingGroupId.value = '';
}

/** 上移或下移一个快捷组。 */
async function moveGroup(groupId: string, direction: 'up' | 'down'): Promise<void> {
  await props.lexicon.moveGroup(groupId, direction);
}
</script>

<template>
  <section class="tag-manager" :aria-label="t('tagManager.aria')">
    <div class="tag-manager__intro">
      <p class="tag-manager__hint">
        <AppIcon name="info" :size="14" />
        <span>
          {{ t('tagManager.intro') }}
        </span>
      </p>
      <p v-if="!indexReady" class="tag-manager__warning" role="alert">
        <AppIcon name="alert" :size="14" />
        <span>{{ t('tagManager.indexWarning') }}</span>
      </p>
    </div>

    <section class="tag-manager__panel" :aria-labelledby="fieldId('tags-title')">
      <header class="tag-manager__panel-head">
        <span class="tag-manager__panel-icon" aria-hidden="true">
          <AppIcon name="tags" :size="16" />
        </span>
        <div class="tag-manager__panel-titles">
          <h3 :id="fieldId('tags-title')" class="tag-manager__panel-title">
            {{ t('tagManager.presets') }}
            <span class="tag-manager__badge">{{ tags.length }}</span>
            <span v-if="drafts.length > 0" class="tag-manager__badge tag-manager__badge--draft">
              {{ t('tagManager.stagedBadge', { count: drafts.length }) }}
            </span>
          </h3>
          <p class="tag-manager__panel-desc">
            {{ t('tagManager.presetsDesc') }}
          </p>
        </div>
      </header>

      <div class="tag-manager__subhead">
        <h4 class="tag-manager__subtitle">
          {{ t('tagManager.stageTitle') }}
          <span class="tag-manager__badge">{{ drafts.length }}</span>
        </h4>
        <p class="tag-manager__subdesc">
          {{ t('tagManager.stageDesc') }}
        </p>
      </div>

      <form ref="newTagFormEl" class="tag-manager__creator" @submit.prevent="submitNewTag">
        <label class="tag-manager__label" :for="fieldId('new-tag')">
          {{ editName && newTagName === editName ? t('tagManager.newTagLabelEditing') : t('tagManager.newTagLabel') }}
        </label>
        <div class="tag-manager__row">
          <input
            :id="fieldId('new-tag')"
            v-model="newTagName"
            class="th-input tag-manager__input"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('tagManager.tagNamePlaceholder')"
          />
          <button type="submit" class="th-btn th-btn--primary" :disabled="!canStage">{{ t('tagManager.stage') }}</button>
        </div>
        <TagPalette v-model="newTagColor" :name="newTagName" :disabled="!canStage" />
      </form>

      <section
        v-if="editingDraft"
        ref="draftEditorEl"
        class="tag-manager__editor"
        :aria-label="t('tagManager.editDraftAria')"
      >
        <header class="tag-manager__editor-head">
          <span class="tag-manager__draft-pill" :style="draftColorStyle(editingDraft)">
            {{ editingDraft.name }}
          </span>
          <h4 class="tag-manager__editor-title">{{ t('tagManager.editDraftTitle', { name: editingDraft.name }) }}</h4>
        </header>
        <form class="tag-manager__editor-form" @submit.prevent="submitDraftEdit">
          <label class="tag-manager__label" :for="fieldId('edit-draft')">
            {{ t('tagManager.draftFieldsLabel') }}
          </label>
          <div class="tag-manager__row">
            <input
              :id="fieldId('edit-draft')"
              v-model="editingDraftName"
              class="th-input tag-manager__input"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :aria-label="t('tagManager.renameDraftAria', { name: editingDraft.name })"
            />
            <button type="submit" class="th-btn th-btn--primary" :disabled="!canStage">{{ t('tagManager.save') }}</button>
            <button type="button" class="th-btn th-btn--ghost" @click="cancelDraftEdit">{{ t('tagManager.cancel') }}</button>
          </div>
          <TagPalette
            :key="editingDraft.id"
            v-model="editingDraftColor"
            :name="editingDraftName"
            :disabled="!canStage"
          />
          <p class="tag-manager__note">
            {{ t('tagManager.draftNote') }}
          </p>
        </form>
      </section>

      <p
        v-if="draftNotice"
        class="tag-manager__notice"
        :class="{ 'is-error': !draftNotice.ok }"
        :role="draftNotice.ok ? 'status' : 'alert'"
      >
        <AppIcon :name="draftNotice.ok ? 'check' : 'alert'" :size="13" />
        <span>{{ draftNotice.message }}</span>
      </p>

      <p v-if="drafts.length === 0" class="tag-manager__empty">
        {{ t('tagManager.stageEmpty') }}
      </p>
      <ul v-else class="tag-manager__list">
        <li
          v-for="draft in drafts"
          :key="draft.id"
          class="tag-manager__tag-row tag-manager__draft-row"
          :class="{ 'is-editing': editingDraftId === draft.id }"
        >
          <div class="tag-manager__tag-main">
            <span class="tag-manager__draft-pill" :style="draftColorStyle(draft)">
              {{ draft.name }}
            </span>
            <span class="tag-manager__tag-count">
              {{ hasSavedSameName(draft) ? t('tagManager.sameNamePreset') : t('tagManager.notSavedAsPreset') }}
            </span>
            <span class="tag-manager__actions">
              <button
                type="button"
                class="th-btn th-btn--sm th-btn--ghost"
                :aria-label="t('tagManager.editDraftAriaNamed', { name: draft.name })"
                :aria-expanded="editingDraftId === draft.id"
                :disabled="!canStage"
                @click="startDraftEdit(draft)"
              >
                <AppIcon name="edit" :size="13" />
                <span>{{ t('tagManager.edit') }}</span>
              </button>
              <button
                type="button"
                class="th-btn th-btn--sm th-btn--ghost tag-manager__danger-btn"
                :aria-label="t('tagManager.removeDraftAria', { name: draft.name })"
                :disabled="!canStage"
                @click="removeDraft(draft)"
              >
                <AppIcon name="trash" :size="13" />
                <span>{{ t('tagManager.remove') }}</span>
              </button>
            </span>
          </div>
          <div class="tag-manager__draft-join">
            <label class="tag-manager__label" :for="fieldId(`join-${draft.id}`)">{{ t('tagManager.joinGroupLabel') }}</label>
            <select
              :id="fieldId(`join-${draft.id}`)"
              :value="joinTarget(draft.id)"
              class="tag-manager__select"
              :disabled="!canWrite || groups.length === 0"
              @change="setJoinTarget(draft.id, $event)"
            >
              <option value="">{{ groups.length === 0 ? t('tagManager.createGroupFirst') : t('tagManager.selectGroup') }}</option>
              <option v-for="group in groups" :key="group.id" :value="group.id">
                {{ group.name }}
              </option>
            </select>
            <button
              type="button"
              class="th-btn th-btn--sm th-btn--primary"
              :disabled="!canWrite || joinTarget(draft.id) === ''"
              @click="joinDraftFromStage(draft, joinTarget(draft.id))"
            >
              {{ joiningDraftId === draft.id ? t('tagManager.joining') : t('tagManager.join') }}
            </button>
          </div>
        </li>
      </ul>

      <div class="tag-manager__saved">
        <button
          type="button"
          class="tag-manager__saved-toggle"
          :aria-expanded="savedExpanded"
          :aria-controls="fieldId('saved-panel')"
          @click="toggleSaved"
        >
          <AppIcon :name="savedExpanded ? 'chevron-down' : 'chevron-right'" :size="14" />
          <span class="tag-manager__saved-title">{{ t('tagManager.savedPresets') }}</span>
          <span class="tag-manager__badge">{{ tags.length }}</span>
          <span class="tag-manager__saved-hint">
            {{ savedExpanded ? t('tagManager.collapseSaved') : t('tagManager.expandSaved') }}
          </span>
        </button>

        <section
          v-if="editingTag"
          ref="editorEl"
          class="tag-manager__editor"
          :aria-label="t('tagManager.editTagAria')"
        >
          <header class="tag-manager__editor-head">
            <TagPill :name="editingTag.name" size="md" :interactive="false" />
            <h4 class="tag-manager__editor-title">{{ t('tagManager.editTagTitle', { name: editingTag.name }) }}</h4>
          </header>
          <form class="tag-manager__editor-form" @submit.prevent="submitTagEdit">
            <label class="tag-manager__label" :for="fieldId('edit-tag')">{{ t('tagManager.tagFieldsLabel') }}</label>
            <div class="tag-manager__row">
              <input
                :id="fieldId('edit-tag')"
                v-model="editingTagName"
                class="th-input tag-manager__input"
                type="text"
                autocomplete="off"
                spellcheck="false"
                :aria-label="t('tagManager.renameTagAria', { name: editingTag.name })"
              />
              <button
                type="submit"
                class="th-btn th-btn--primary"
                :disabled="!canWrite"
              >
                {{ t('tagManager.save') }}
              </button>
              <button type="button" class="th-btn th-btn--ghost" @click="cancelTagEdit">
                {{ t('tagManager.cancel') }}
              </button>
            </div>
            <TagPalette
              :key="editingTag.id"
              v-model="editingTagColor"
              :name="editingTagName"
              :disabled="!canWrite"
            />
            <p class="tag-manager__note">
              {{ t('tagManager.savedNote') }}
            </p>
          </form>
        </section>

        <div
          v-if="savedExpanded"
          :id="fieldId('saved-panel')"
          class="tag-manager__saved-body"
        >
          <p v-if="tags.length === 0" class="tag-manager__empty">{{ t('tagManager.noSavedTags') }}</p>
          <ul v-else class="tag-manager__list">
            <li
              v-for="tag in tags"
              :key="tag.id"
              class="tag-manager__tag-row"
              :class="{
                'is-editing': editingTagId === tag.id,
                'is-deleting': deletingTagId === tag.id,
              }"
            >
              <div class="tag-manager__tag-main">
                <TagPill
                  :name="tag.name"
                  size="md"
                  :title="t('tagManager.clickEditTag', { name: tag.name })"
                  @click="startTagEdit(tag)"
                />
                <span class="tag-manager__tag-count">{{ fileCountText(tag.id) }}</span>
                <span class="tag-manager__actions">
                  <button
                    type="button"
                    class="th-btn th-btn--sm th-btn--ghost"
                    :aria-label="t('tagManager.editTagAriaNamed', { name: tag.name })"
                    :aria-expanded="editingTagId === tag.id"
                    @click="startTagEdit(tag)"
                  >
                    <AppIcon name="edit" :size="13" />
                    <span>{{ t('tagManager.edit') }}</span>
                  </button>
                  <button
                    type="button"
                    class="th-btn th-btn--sm th-btn--ghost tag-manager__danger-btn"
                    :aria-label="t('tagManager.deleteTagAria', { name: tag.name })"
                    :aria-expanded="deletingTagId === tag.id"
                    @click="askDeleteTag(tag)"
                  >
                    <AppIcon name="trash" :size="13" />
                    <span>{{ t('tagManager.delete') }}</span>
                  </button>
                </span>
              </div>
              <div
                v-if="deletingTagId === tag.id"
                class="tag-manager__confirm"
                role="group"
                :aria-label="t('tagManager.confirmDeleteTagAria', { name: tag.name })"
              >
                <p class="tag-manager__confirm-title">{{ t('tagManager.confirmDeleteTagTitle', { name: tag.name }) }}</p>
                <p class="tag-manager__confirm-text">
                  {{ t('tagManager.confirmDeleteTagText', { impact: deleteImpactText }) }}
                </p>
                <div class="tag-manager__confirm-actions">
                  <button
                    type="button"
                    class="th-btn th-btn--sm th-btn--danger"
                    :disabled="!canWrite"
                    @click="confirmDeleteTag"
                  >
                    {{ t('tagManager.confirmDelete') }}
                  </button>
                  <button type="button" class="th-btn th-btn--sm" @click="cancelDeleteTag">
                    {{ t('tagManager.cancel') }}
                  </button>
                </div>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <section class="tag-manager__panel" :aria-labelledby="fieldId('groups-title')">
      <header class="tag-manager__panel-head">
        <span class="tag-manager__panel-icon" aria-hidden="true">
          <AppIcon name="star" :size="16" />
        </span>
        <div class="tag-manager__panel-titles">
          <h3 :id="fieldId('groups-title')" class="tag-manager__panel-title">
            {{ t('tagManager.groups') }}
            <span class="tag-manager__badge">{{ groups.length }}</span>
          </h3>
          <p class="tag-manager__panel-desc">
            {{ t('tagManager.groupsDesc') }}
          </p>
        </div>
      </header>

      <form class="tag-manager__creator tag-manager__creator--compact" @submit.prevent="submitNewGroup">
        <label class="tag-manager__label" :for="fieldId('new-group')">{{ t('tagManager.newGroupLabel') }}</label>
        <div class="tag-manager__row">
          <input
            :id="fieldId('new-group')"
            v-model="newGroupName"
            class="th-input tag-manager__input"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('tagManager.groupNamePlaceholder')"
          />
          <button type="submit" class="th-btn th-btn--primary" :disabled="!canWrite">{{ t('tagManager.create') }}</button>
        </div>
      </form>

      <p v-if="groups.length === 0" class="tag-manager__empty">
        {{ t('tagManager.noGroups') }}
      </p>
      <ul v-else class="tag-manager__groups">
        <li
          v-for="(group, index) in groups"
          :key="group.id"
          class="tag-manager__group"
          :class="{
            'is-editing': editingGroupId === group.id,
            'is-members-open': memberGroupId === group.id,
            'is-deleting': deletingGroupId === group.id,
          }"
        >
          <div class="tag-manager__group-head">
            <form
              v-if="editingGroupId === group.id"
              class="tag-manager__group-rename"
              @submit.prevent="submitGroupRename"
            >
              <input
                v-model="editingGroupName"
                class="th-input tag-manager__input"
                type="text"
                autocomplete="off"
                spellcheck="false"
                :aria-label="t('tagManager.renameGroupAria', { name: group.name })"
              />
              <button type="submit" class="th-btn th-btn--sm th-btn--primary" :disabled="!canWrite">
                {{ t('tagManager.save') }}
              </button>
              <button type="button" class="th-btn th-btn--sm th-btn--ghost" @click="cancelGroupRename">
                {{ t('tagManager.cancel') }}
              </button>
            </form>
            <template v-else>
              <span class="tag-manager__group-order" aria-hidden="true">{{ index + 1 }}</span>
              <span class="tag-manager__group-icon" aria-hidden="true">
                <AppIcon name="folder" :size="15" />
              </span>
              <span class="tag-manager__group-name" :title="group.name">{{ group.name }}</span>
              <span class="tag-manager__group-count">{{ t('tagManager.memberCount', { count: group.tagIds.length }) }}</span>
              <span class="tag-manager__actions">
                <button
                  type="button"
                  class="tag-manager__icon-btn"
                  :title="t('tagManager.moveGroupUpTitle')"
                  :aria-label="t('tagManager.moveGroupUpAria', { name: group.name })"
                  :disabled="!canWrite || index === 0"
                  @click="moveGroup(group.id, 'up')"
                >
                  <AppIcon name="chevron-up" :size="14" />
                </button>
                <button
                  type="button"
                  class="tag-manager__icon-btn"
                  :title="t('tagManager.moveGroupDownTitle')"
                  :aria-label="t('tagManager.moveGroupDownAria', { name: group.name })"
                  :disabled="!canWrite || index === groups.length - 1"
                  @click="moveGroup(group.id, 'down')"
                >
                  <AppIcon name="chevron-down" :size="14" />
                </button>
                <button
                  type="button"
                  class="th-btn th-btn--sm th-btn--ghost"
                  :aria-label="t('tagManager.renameGroupAriaNamed', { name: group.name })"
                  @click="startGroupRename(group)"
                >
                  <AppIcon name="edit" :size="13" />
                  <span>{{ t('tagManager.rename') }}</span>
                </button>
                <button
                  type="button"
                  class="th-btn th-btn--sm"
                  :class="memberGroupId === group.id ? 'th-btn--soft' : 'th-btn--ghost'"
                  :aria-expanded="memberGroupId === group.id"
                  :title="t('tagManager.editMembersTitle')"
                  @click="memberGroupId === group.id ? closeMembers() : openMembers(group)"
                >
                  <AppIcon :name="memberGroupId === group.id ? 'chevron-up' : 'chevron-down'" :size="12" />
                  <span>{{ t('tagManager.members') }}</span>
                </button>
                <button
                  type="button"
                  class="th-btn th-btn--sm th-btn--ghost tag-manager__danger-btn"
                  :aria-label="t('tagManager.deleteGroupAria', { name: group.name })"
                  :aria-expanded="deletingGroupId === group.id"
                  @click="askDelete(group)"
                >
                  <AppIcon name="trash" :size="13" />
                  <span>{{ t('tagManager.delete') }}</span>
                </button>
              </span>
            </template>
          </div>

          <div
            v-if="deletingGroupId === group.id"
            class="tag-manager__confirm"
            role="group"
            :aria-label="t('tagManager.confirmDeleteGroupAria', { name: group.name })"
          >
            <p class="tag-manager__confirm-title">{{ t('tagManager.confirmDeleteGroupTitle', { name: group.name }) }}</p>
            <p class="tag-manager__confirm-text">
              {{ t('tagManager.confirmDeleteGroupText') }}
            </p>
            <div class="tag-manager__confirm-actions">
              <button
                type="button"
                class="th-btn th-btn--sm th-btn--danger"
                :disabled="!canWrite"
                @click="confirmDelete"
              >
                {{ t('tagManager.confirmDelete') }}
              </button>
              <button type="button" class="th-btn th-btn--sm" @click="cancelDelete">
                {{ t('tagManager.cancel') }}
              </button>
            </div>
          </div>

          <div class="tag-manager__group-body">
            <section
              v-if="memberGroupId === group.id"
              class="tag-manager__members"
              :aria-label="t('tagManager.membersAria')"
            >
              <header class="tag-manager__members-head">
                <h4 class="tag-manager__members-title">{{ t('tagManager.membersTitle') }}</h4>
                <p class="tag-manager__members-desc">{{ t('tagManager.membersDesc') }}</p>
              </header>
              <p v-if="memberDraft.length === 0" class="tag-manager__empty tag-manager__empty--nested">
                {{ t('tagManager.noMembers') }}
              </p>
              <ol v-else class="tag-manager__member-list">
                <li
                  v-for="(entry, memberIndex) in memberDraft"
                  :key="memberEntryKey(entry)"
                  class="tag-manager__member"
                >
                  <span class="tag-manager__member-index" aria-hidden="true">{{ memberIndex + 1 }}</span>
                  <TagPill
                    v-if="entry.kind === 'tag'"
                    :name="memberEntryName(entry)"
                    size="md"
                    :interactive="false"
                  />
                  <span
                    v-else
                    class="tag-manager__draft-pill"
                    :style="memberEntryStyle(entry)"
                  >
                    {{ memberEntryName(entry) }}
                    <span class="tag-manager__draft-tag">{{ t('tagManager.stagedTag') }}</span>
                  </span>
                  <span class="tag-manager__member-actions">
                    <button
                      type="button"
                      class="tag-manager__icon-btn"
                      :title="t('tagManager.moveMemberUpTitle')"
                      :aria-label="t('tagManager.moveMemberUpAria', { name: memberEntryName(entry) })"
                      :disabled="memberIndex === 0"
                      @click="shiftMember(memberIndex, -1)"
                    >
                      <AppIcon name="chevron-up" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="tag-manager__icon-btn"
                      :title="t('tagManager.moveMemberDownTitle')"
                      :aria-label="t('tagManager.moveMemberDownAria', { name: memberEntryName(entry) })"
                      :disabled="memberIndex === memberDraft.length - 1"
                      @click="shiftMember(memberIndex, 1)"
                    >
                      <AppIcon name="chevron-down" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="tag-manager__icon-btn tag-manager__icon-btn--danger"
                      :title="t('tagManager.removeMemberTitle')"
                      :aria-label="t('tagManager.removeMemberAria', { name: memberEntryName(entry) })"
                      @click="removeMember(entry)"
                    >
                      <AppIcon name="x" :size="13" />
                    </button>
                  </span>
                </li>
              </ol>
              <div class="tag-manager__member-add">
                <label class="tag-manager__label" :for="fieldId('member')">{{ t('tagManager.addMemberLabel') }}</label>
                <select :id="fieldId('member')" v-model="memberCandidate" class="tag-manager__select">
                  <option value="">{{ t('tagManager.selectTag') }}</option>
                  <optgroup
                    v-if="draftMemberCandidates.length > 0"
                    :label="t('tagManager.stagedOption')"
                  >
                    <option
                      v-for="draft in draftMemberCandidates"
                      :key="draft.id"
                      :value="draftOptionValue(draft.id)"
                    >
                      {{ draft.name }}
                    </option>
                  </optgroup>
                  <optgroup
                    v-if="savedMemberCandidates.length > 0"
                    :label="t('tagManager.savedPresetsOption')"
                  >
                    <option
                      v-for="tag in savedMemberCandidates"
                      :key="tag.id"
                      :value="savedOptionValue(tag.id)"
                    >
                      {{ tag.name }}
                    </option>
                  </optgroup>
                </select>
                <button
                  type="button"
                  class="th-btn"
                  :disabled="memberCandidate === ''"
                  @click="addMember"
                >
                  {{ t('tagManager.join') }}
                </button>
              </div>
              <p
                v-if="groupNotice"
                class="tag-manager__notice"
                :class="{ 'is-error': !groupNotice.ok }"
                :role="groupNotice.ok ? 'status' : 'alert'"
              >
                <AppIcon :name="groupNotice.ok ? 'check' : 'alert'" :size="13" />
                <span>{{ groupNotice.message }}</span>
              </p>
              <footer class="tag-manager__members-foot">
                <button
                  type="button"
                  class="th-btn th-btn--sm th-btn--primary"
                  :disabled="!canWrite || !memberDirty"
                  @click="saveMembers"
                >
                  {{ savingMembers ? t('tagManager.savingMembers') : t('tagManager.saveMembers') }}
                </button>
                <button
                  type="button"
                  class="th-btn th-btn--sm"
                  :disabled="!memberDirty"
                  @click="resetMembers"
                >
                  {{ t('tagManager.discardChanges') }}
                </button>
                <button type="button" class="th-btn th-btn--sm th-btn--ghost" @click="closeMembers">
                  {{ t('tagManager.collapse') }}
                </button>
                <span v-if="memberDirty" class="tag-manager__dirty-hint">
                  {{ t('tagManager.dirtyHint') }}<span v-if="memberHasDraft">{{ t('tagManager.dirtyHintDraft') }}</span>
                </span>
              </footer>
            </section>
            <template v-else>
              <div v-if="group.tagIds.length > 0" class="tag-manager__member-preview">
                <span class="tag-manager__member-preview-label">{{ t('tagManager.memberPreviewLabel') }}</span>
                <span class="tag-manager__member-chips">
                  <TagPill
                    v-for="tagId in group.tagIds"
                    :key="tagId"
                    :name="tagName(tagId)"
                    size="md"
                    :interactive="false"
                  />
                </span>
              </div>
              <p v-else class="tag-manager__group-empty">{{ t('tagManager.noMembersHint') }}</p>
            </template>
          </div>
        </li>
      </ul>
    </section>
  </section>
</template>

<style scoped>
/* 主题变量与工作台、设置页一致，使用 theme.css 的 --th-*。 */
.tag-manager {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  color: var(--th-text);
}

/* ---------- 顶部说明 ---------- */

.tag-manager__intro {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tag-manager__hint {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.6;
}

.tag-manager__hint .app-icon {
  margin-top: 2px;
  color: var(--th-accent);
}

.tag-manager__warning {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--th-danger-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-danger-soft);
  color: var(--th-danger);
  font-size: 12.5px;
  line-height: 1.55;
}

.tag-manager__warning .app-icon {
  margin-top: 2px;
}

.tag-manager__note {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.6;
}

/* ---------- 分区面板：预设标签与常用组 ---------- */

.tag-manager__panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-md);
  background: var(--th-surface-muted);
}

.tag-manager__panel-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.tag-manager__panel-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.tag-manager__panel-titles {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.tag-manager__panel-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--th-text);
  font-size: 13.5px;
  font-weight: 600;
}

.tag-manager__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border: 1px solid var(--th-border);
  border-radius: 999px;
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tag-manager__panel-desc {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.55;
}

/* ---------- 新建与编辑卡片 ---------- */

.tag-manager__creator,
.tag-manager__editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
}

.tag-manager__editor {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
  /* 滚到编辑表单时在顶部留一点空隙，避免贴着弹窗滚动区边缘。 */
  scroll-margin-block-start: 8px;
}

.tag-manager__editor-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tag-manager__editor-title {
  margin: 0;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
}

.tag-manager__editor-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tag-manager__label {
  color: var(--th-text-muted);
  font-size: 12px;
}

.tag-manager__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.tag-manager__input {
  flex: 1 1 12em;
  width: auto;
  min-width: 0;
}

.tag-manager__select {
  flex: 1 1 8em;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font-size: 12.5px;
  outline: none;
}

.tag-manager__select:focus {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

/* ---------- 通用按钮样式补充 ---------- */

.tag-manager__danger-btn {
  color: var(--th-danger);
}

.tag-manager__danger-btn:hover:not(:disabled) {
  border-color: var(--th-danger-border);
  background: var(--th-danger-soft);
  color: var(--th-danger);
}

.tag-manager__icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--th-text-muted);
  cursor: pointer;
  transition:
    background-color 0.12s ease,
    color 0.12s ease;
}

.tag-manager__icon-btn:hover:not(:disabled) {
  background: var(--th-nav-hover);
  color: var(--th-text);
}

.tag-manager__icon-btn--danger:hover:not(:disabled) {
  background: var(--th-danger-soft);
  color: var(--th-danger);
}

.tag-manager__icon-btn:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.tag-manager__actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
}

/* ---------- 预设标签列表 ---------- */

.tag-manager__list,
.tag-manager__groups {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tag-manager__tag-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--th-border);
  border-radius: 10px;
  background: var(--th-surface);
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
}

.tag-manager__tag-row:hover {
  border-color: var(--th-border-strong);
}

.tag-manager__tag-row.is-editing {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 2px var(--th-accent-ring);
}

.tag-manager__tag-row.is-deleting {
  border-color: var(--th-danger-border);
}

.tag-manager__tag-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tag-manager__tag-main > .tag-pill {
  flex: 0 1 auto;
  min-width: 0;
}

.tag-manager__tag-count {
  flex: 1 1 8em;
  min-width: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.5;
}

.tag-manager__empty {
  margin: 0;
  padding: 12px;
  border: 1px dashed var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text-faint);
  font-size: 12px;
  line-height: 1.55;
  text-align: center;
}

.tag-manager__empty--nested {
  padding: 8px;
  background: transparent;
}

/* ---------- 常用组卡片与组成员层级 ---------- */

.tag-manager__groups {
  gap: 8px;
}

.tag-manager__group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-md);
  background: var(--th-surface);
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
}

.tag-manager__group:hover {
  border-color: var(--th-border-strong);
}

.tag-manager__group.is-editing,
.tag-manager__group.is-members-open {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 2px var(--th-accent-ring);
}

.tag-manager__group.is-deleting {
  border-color: var(--th-danger-border);
}

.tag-manager__group-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tag-manager__group-order {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tag-manager__group-icon {
  display: inline-flex;
  flex: none;
  color: var(--th-text-muted);
}

.tag-manager__group-name {
  min-width: 0;
  overflow: hidden;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-manager__group-count {
  flex: none;
  color: var(--th-text-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.tag-manager__group-rename {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

/* 组体内的成员区：缩进加左侧竖线，表示从属于上面的组。 */
.tag-manager__group-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-inline-start: 8px;
  padding-inline-start: 12px;
  border-inline-start: 2px solid var(--th-border);
}

.tag-manager__member-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tag-manager__member-preview-label {
  flex: none;
  color: var(--th-text-faint);
  font-size: 11.5px;
}

.tag-manager__member-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.tag-manager__group-empty {
  margin: 0;
  color: var(--th-text-faint);
  font-size: 12px;
  line-height: 1.55;
}

/* ---------- 组员编辑区 ---------- */

.tag-manager__members {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--th-border);
  border-radius: 8px;
  background: var(--th-surface-muted);
}

.tag-manager__members-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
}

.tag-manager__members-title {
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  font-weight: 600;
}

.tag-manager__members-desc {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.tag-manager__member-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tag-manager__member {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--th-border);
  border-radius: 6px;
  background: var(--th-surface);
}

.tag-manager__member > .tag-pill {
  flex: 0 1 auto;
  min-width: 0;
}

.tag-manager__member-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--th-surface-muted);
  color: var(--th-text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.tag-manager__member-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
}

.tag-manager__member-add {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px dashed var(--th-border);
}

.tag-manager__members-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px dashed var(--th-border);
}

.tag-manager__dirty-hint {
  margin-inline-start: auto;
  color: var(--th-text-faint);
  font-size: 11.5px;
}

/* ---------- 删除确认 ---------- */

.tag-manager__confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--th-danger-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-danger-soft);
}

.tag-manager__confirm-title {
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  font-weight: 600;
}

.tag-manager__confirm-text {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.tag-manager__confirm-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

@media (max-width: 560px) {
  .tag-manager__panel {
    padding: 12px;
  }

  .tag-manager__tag-count {
    flex-basis: 100%;
    order: 3;
  }
}

/* ---------- 暂存区与折叠的已保存预设 ---------- */

.tag-manager__subhead {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tag-manager__subtitle {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  font-weight: 600;
}

.tag-manager__subdesc {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.55;
}

.tag-manager__badge--draft {
  border-color: var(--th-accent);
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.tag-manager__notice {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.tag-manager__notice .app-icon {
  flex: none;
  margin-top: 2px;
  color: var(--th-accent);
}

.tag-manager__notice.is-error {
  border-color: var(--th-danger-border);
  background: var(--th-danger-soft);
  color: var(--th-danger);
}

.tag-manager__notice.is-error .app-icon {
  color: var(--th-danger);
}

.tag-manager__draft-row {
  border-style: dashed;
}

.tag-manager__draft-row.is-editing {
  border-style: solid;
  border-color: var(--th-accent);
  box-shadow: 0 0 0 2px var(--th-accent-ring);
}

/* 暂存标签尚未进入工作台调色板，这里按草稿自己的结果色预览。 */
.tag-manager__draft-pill {
  --tag-bg: var(--tag-bg-light, #eef1f4);
  --tag-fg: var(--tag-fg-light, #4c5864);
  --tag-ring: var(--tag-ring-light, transparent);

  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--tag-bg);
  color: var(--tag-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  vertical-align: middle;
  box-shadow: inset 0 0 0 1px var(--tag-ring);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(html.dark .tag-manager__draft-pill) {
  --tag-bg: var(--tag-bg-dark, #3a3a3f);
  --tag-fg: var(--tag-fg-dark, #eef0f7);
  --tag-ring: var(--tag-ring-dark, transparent);
}

.tag-manager__draft-tag {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  background: rgb(0 0 0 / 8%);
  font-size: 10px;
  line-height: 1.4;
}

:global(html.dark .tag-manager__draft-tag) {
  background: rgb(255 255 255 / 14%);
}

.tag-manager__draft-join {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.tag-manager__draft-join .tag-manager__label {
  flex: none;
}

.tag-manager__draft-join .tag-manager__select {
  flex: 1 1 10em;
  max-width: 240px;
  height: 28px;
}

/* ---------- 已保存预设：折叠区 ---------- */

.tag-manager__saved {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 2px;
  padding-top: 12px;
  border-top: 1px dashed var(--th-border);
}

.tag-manager__saved-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font: inherit;
  font-size: 12.5px;
  text-align: start;
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease;
}

.tag-manager__saved-toggle:hover {
  border-color: var(--th-border-strong);
  background: var(--th-surface-muted);
}

.tag-manager__saved-toggle .app-icon {
  flex: none;
  color: var(--th-text-muted);
}

.tag-manager__saved-title {
  font-weight: 600;
}

.tag-manager__saved-hint {
  margin-inline-start: auto;
  color: var(--th-text-faint);
  font-size: 11.5px;
}

.tag-manager__saved-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
</style>
