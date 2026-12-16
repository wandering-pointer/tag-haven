<script setup lang="ts">
/**
 * 标签与快捷组管理面板：只用于真实项目模式，接入 useWorkspaceReal 暴露的词典操作。
 *
 * 每个操作都带调用者所见的清单修订号，由状态层在冲突后重新载入；这里只负责收集输入、
 * 把停用与删除的影响讲清楚并等用户确认，以及在操作成功后清掉草稿。
 * 内存示例模式不使用本组件，示例数据保持独立。
 */
import { computed, ref, useId } from 'vue';
import type { ProjectGroup, ProjectTag } from '../api/project';
import type { LexiconController } from '../workspace/useWorkspaceReal';

const props = defineProps<{
  /** 全部标签，含已停用。 */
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
}>();

/** 组件实例内唯一的标识前缀，用于输入框与标签的关联。 */
const instanceId = useId();

/** 输入框标识。 */
function fieldId(name: string): string {
  return `${instanceId}-${name}`;
}

/** 新建标签的输入内容。 */
const newTagName = ref('');

/** 新建快捷组的输入内容。 */
const newGroupName = ref('');

/** 正在改名的标签标识；没有时为空串。 */
const editingTagId = ref('');

/** 标签改名输入内容。 */
const editingTagName = ref('');

/** 正在改名的快捷组标识；没有时为空串。 */
const editingGroupId = ref('');

/** 快捷组改名输入内容。 */
const editingGroupName = ref('');

/** 正在编辑成员的快捷组标识；没有时为空串。 */
const memberGroupId = ref('');

/** 成员草稿：标签标识，顺序即组内顺序。 */
const memberDraft = ref<string[]>([]);

/** 准备加入成员的标签标识。 */
const memberCandidate = ref('');

/** 等待确认停用的标签标识；没有时为空串。 */
const retiringTagId = ref('');

/** 等待确认删除的快捷组标识；没有时为空串。 */
const deletingGroupId = ref('');

/** 在用标签。 */
const activeTags = computed(() => props.tags.filter((tag) => !tag.retired));

/** 已停用标签。 */
const retiredTags = computed(() => props.tags.filter((tag) => tag.retired));

/** 标签显示名索引。 */
const tagNameById = computed(() => new Map(props.tags.map((tag) => [tag.id, tag.name])));

/** 写入是否被服务端允许。 */
const canWrite = computed(() => !props.busy && props.indexReady);

/** 成员草稿是否与清单里的组成员一致。 */
const memberDirty = computed(() => {
  const group = props.groups.find((item) => item.id === memberGroupId.value);
  if (!group) {
    return false;
  }
  return (
    group.tagIds.length !== memberDraft.value.length ||
    group.tagIds.some((tagId, index) => memberDraft.value[index] !== tagId)
  );
});

/** 成员草稿里还没放进去的在用标签。 */
const memberCandidates = computed(() =>
  activeTags.value.filter((tag) => !memberDraft.value.includes(tag.id)),
);

/** 等待确认停用的标签。 */
const retiringTag = computed(() =>
  props.tags.find((tag) => tag.id === retiringTagId.value) ?? null,
);

/** 停用这个标签会波及的范围。 */
const retiringImpact = computed(() =>
  retiringTag.value === null
    ? { groupNames: [], fileCount: 0 }
    : props.lexicon.retireImpact(retiringTag.value.id),
);

/** 标签名。 */
function tagName(tagId: string): string {
  return tagNameById.value.get(tagId) ?? tagId;
}

/** 标签的文件数文案。 */
function fileCountText(tagId: string): string {
  const count = props.tagFileCounts[tagId] ?? 0;
  return count === 0 ? '没有文件使用' : `${count} 个文件在用`;
}

/** 停用影响文案。 */
const retireImpactText = computed(() => {
  const impact = retiringImpact.value;
  const groups =
    impact.groupNames.length === 0
      ? '它不在任何快捷组里。'
      : `它会从快捷组${impact.groupNames.map((name) => `「${name}」`).join('、')}里移出。`;
  const files =
    impact.fileCount === 0
      ? '当前没有文件带着这个标签。'
      : `当前有 ${impact.fileCount} 个文件带着它；停用后这些文件上不再显示它，文件下次保存时剔除旧引用。`;
  return `${groups}${files}`;
});

/** 新建标签。 */
async function submitNewTag(): Promise<void> {
  if (await props.lexicon.createTag(newTagName.value)) {
    newTagName.value = '';
  }
}

/** 新建快捷组。 */
async function submitNewGroup(): Promise<void> {
  if (await props.lexicon.createGroup(newGroupName.value)) {
    newGroupName.value = '';
  }
}

/** 开始给标签改名。 */
function startTagRename(tag: ProjectTag): void {
  editingTagId.value = tag.id;
  editingTagName.value = tag.name;
}

/** 提交标签改名。 */
async function submitTagRename(): Promise<void> {
  const tagId = editingTagId.value;
  if (tagId === '') {
    return;
  }
  if (await props.lexicon.renameTag(tagId, editingTagName.value)) {
    editingTagId.value = '';
    editingTagName.value = '';
  }
}

/** 取消标签改名。 */
function cancelTagRename(): void {
  editingTagId.value = '';
  editingTagName.value = '';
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
  memberDraft.value = [...group.tagIds];
  memberCandidate.value = '';
}

/** 关闭成员编辑。 */
function closeMembers(): void {
  memberGroupId.value = '';
  memberDraft.value = [];
  memberCandidate.value = '';
}

/** 把选中的标签加到成员草稿末尾。 */
function addMember(): void {
  const tagId = memberCandidate.value;
  if (tagId === '' || memberDraft.value.includes(tagId)) {
    return;
  }
  memberDraft.value = [...memberDraft.value, tagId];
  memberCandidate.value = '';
}

/** 从成员草稿里移除一个标签。 */
function removeMember(tagId: string): void {
  memberDraft.value = memberDraft.value.filter((id) => id !== tagId);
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

/** 保存成员草稿。 */
async function saveMembers(): Promise<void> {
  const groupId = memberGroupId.value;
  if (groupId === '') {
    return;
  }
  if (await props.lexicon.setGroupTags(groupId, memberDraft.value)) {
    closeMembers();
  }
}

/** 放弃成员草稿，回到清单里的成员。 */
function resetMembers(): void {
  const group = props.groups.find((item) => item.id === memberGroupId.value);
  memberDraft.value = group ? [...group.tagIds] : [];
  memberCandidate.value = '';
}

/** 请用户确认停用，并先把影响算出来给他看。 */
function askRetire(tag: ProjectTag): void {
  retiringTagId.value = tag.id;
}

/** 确认停用。 */
async function confirmRetire(): Promise<void> {
  const tagId = retiringTagId.value;
  if (tagId === '') {
    return;
  }
  if (await props.lexicon.retireTag(tagId)) {
    retiringTagId.value = '';
    if (editingTagId.value === tagId) {
      cancelTagRename();
    }
    if (memberDraft.value.includes(tagId)) {
      memberDraft.value = memberDraft.value.filter((id) => id !== tagId);
    }
  }
}

/** 取消停用。 */
function cancelRetire(): void {
  retiringTagId.value = '';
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
  <section class="tag-manager" aria-label="标签与快捷组管理">
    <h2 class="tag-manager__title">标签与快捷组管理</h2>
    <p class="tag-manager__hint">
      这里的修改直接写入项目清单。停用标签不会删除文件上已有的赋标，但会把它移出所有快捷组。
    </p>
    <p v-if="!indexReady" class="tag-manager__warning" role="alert">
      索引与当前 JSON 事实不同代，写入会被服务端拒绝。请先重建索引。
    </p>

    <form class="tag-manager__form" @submit.prevent="submitNewTag">
      <label class="tag-manager__label" :for="fieldId('new-tag')">新建标签</label>
      <div class="tag-manager__row">
        <input
          :id="fieldId('new-tag')"
          v-model="newTagName"
          class="tag-manager__input"
          type="text"
          autocomplete="off"
          placeholder="标签名"
        />
        <button type="submit" class="tag-manager__button" :disabled="!canWrite">新建</button>
      </div>
    </form>

    <h3 class="tag-manager__subtitle">在用标签（{{ activeTags.length }}）</h3>
    <p v-if="activeTags.length === 0" class="tag-manager__empty">还没有在用标签。</p>
    <ul v-else class="tag-manager__list">
      <li v-for="tag in activeTags" :key="tag.id" class="tag-manager__item">
        <template v-if="editingTagId === tag.id">
          <form class="tag-manager__row" @submit.prevent="submitTagRename">
            <input
              v-model="editingTagName"
              class="tag-manager__input"
              type="text"
              autocomplete="off"
              :aria-label="`把「${tag.name}」改成`"
            />
            <button type="submit" class="tag-manager__button" :disabled="!canWrite">保存</button>
            <button type="button" class="tag-manager__button" @click="cancelTagRename">取消</button>
          </form>
        </template>
        <template v-else>
          <span class="tag-manager__name">{{ tag.name }}</span>
          <span class="tag-manager__count">{{ fileCountText(tag.id) }}</span>
          <span class="tag-manager__actions">
            <button
              type="button"
              class="tag-manager__button"
              :aria-label="`改名「${tag.name}」`"
              @click="startTagRename(tag)"
            >
              改名
            </button>
            <button
              type="button"
              class="tag-manager__button tag-manager__button--danger"
              :aria-label="`停用「${tag.name}」`"
              :aria-expanded="retiringTagId === tag.id"
              @click="askRetire(tag)"
            >
              停用
            </button>
          </span>
        </template>
      </li>
    </ul>

    <div
      v-if="retiringTag"
      class="tag-manager__confirm"
      role="group"
      :aria-label="`确认停用「${retiringTag.name}」`"
    >
      <p class="tag-manager__confirm-title">确认停用「{{ retiringTag.name }}」？</p>
      <p class="tag-manager__confirm-text">
        停用后它不再出现在标签面板、检索与新赋标里，也不会被删除，仍可在这里看到。{{
          retireImpactText
        }}
      </p>
      <div class="tag-manager__row">
        <button
          type="button"
          class="tag-manager__button tag-manager__button--danger"
          :disabled="!canWrite"
          @click="confirmRetire"
        >
          确认停用
        </button>
        <button type="button" class="tag-manager__button" @click="cancelRetire">取消</button>
      </div>
    </div>

    <h3 class="tag-manager__subtitle">已停用标签（{{ retiredTags.length }}）</h3>
    <p v-if="retiredTags.length === 0" class="tag-manager__empty">没有已停用的标签。</p>
    <ul v-else class="tag-manager__list">
      <li
        v-for="tag in retiredTags"
        :key="tag.id"
        class="tag-manager__item tag-manager__item--retired"
      >
        <span class="tag-manager__name">{{ tag.name }}</span>
        <span class="tag-manager__count">已停用，不可用于新操作</span>
      </li>
    </ul>

    <form class="tag-manager__form" @submit.prevent="submitNewGroup">
      <label class="tag-manager__label" :for="fieldId('new-group')">新建快捷组</label>
      <div class="tag-manager__row">
        <input
          :id="fieldId('new-group')"
          v-model="newGroupName"
          class="tag-manager__input"
          type="text"
          autocomplete="off"
          placeholder="快捷组名"
        />
        <button type="submit" class="tag-manager__button" :disabled="!canWrite">新建</button>
      </div>
    </form>

    <h3 class="tag-manager__subtitle">快捷组（{{ groups.length }}）</h3>
    <p v-if="groups.length === 0" class="tag-manager__empty">还没有快捷组。</p>
    <ul v-else class="tag-manager__list">
      <li v-for="(group, index) in groups" :key="group.id" class="tag-manager__item">
        <template v-if="editingGroupId === group.id">
          <form class="tag-manager__row" @submit.prevent="submitGroupRename">
            <input
              v-model="editingGroupName"
              class="tag-manager__input"
              type="text"
              autocomplete="off"
              :aria-label="`把「${group.name}」改成`"
            />
            <button type="submit" class="tag-manager__button" :disabled="!canWrite">保存</button>
            <button type="button" class="tag-manager__button" @click="cancelGroupRename">取消</button>
          </form>
        </template>
        <template v-else>
          <span class="tag-manager__name">{{ group.name }}</span>
          <span class="tag-manager__count">{{ group.tagIds.length }} 个成员</span>
          <span class="tag-manager__actions">
            <button
              type="button"
              class="tag-manager__button"
              :aria-label="`上移「${group.name}」`"
              :disabled="!canWrite || index === 0"
              @click="moveGroup(group.id, 'up')"
            >
              上移
            </button>
            <button
              type="button"
              class="tag-manager__button"
              :aria-label="`下移「${group.name}」`"
              :disabled="!canWrite || index === groups.length - 1"
              @click="moveGroup(group.id, 'down')"
            >
              下移
            </button>
            <button
              type="button"
              class="tag-manager__button"
              :aria-label="`改名「${group.name}」`"
              @click="startGroupRename(group)"
            >
              改名
            </button>
            <button
              type="button"
              class="tag-manager__button"
              :aria-expanded="memberGroupId === group.id"
              @click="memberGroupId === group.id ? closeMembers() : openMembers(group)"
            >
              成员
            </button>
            <button
              type="button"
              class="tag-manager__button tag-manager__button--danger"
              :aria-label="`删除「${group.name}」`"
              :aria-expanded="deletingGroupId === group.id"
              @click="askDelete(group)"
            >
              删除
            </button>
          </span>
        </template>

        <div v-if="memberGroupId === group.id" class="tag-manager__members">
          <p class="tag-manager__confirm-title">成员（按组内顺序）</p>
          <p v-if="memberDraft.length === 0" class="tag-manager__empty">这个组还没有成员。</p>
          <ol v-else class="tag-manager__member-list">
            <li
              v-for="(tagId, memberIndex) in memberDraft"
              :key="tagId"
              class="tag-manager__member"
            >
              <span class="tag-manager__name">{{ tagName(tagId) }}</span>
              <span class="tag-manager__actions">
                <button
                  type="button"
                  class="tag-manager__button"
                  :aria-label="`上移「${tagName(tagId)}」`"
                  :disabled="memberIndex === 0"
                  @click="shiftMember(memberIndex, -1)"
                >
                  上移
                </button>
                <button
                  type="button"
                  class="tag-manager__button"
                  :aria-label="`下移「${tagName(tagId)}」`"
                  :disabled="memberIndex === memberDraft.length - 1"
                  @click="shiftMember(memberIndex, 1)"
                >
                  下移
                </button>
                <button
                  type="button"
                  class="tag-manager__button"
                  :aria-label="`移出「${tagName(tagId)}」`"
                  @click="removeMember(tagId)"
                >
                  移出
                </button>
              </span>
            </li>
          </ol>
          <div class="tag-manager__row">
            <label class="tag-manager__label" :for="fieldId('member')">加入成员</label>
            <select :id="fieldId('member')" v-model="memberCandidate" class="tag-manager__select">
              <option value="">选择标签</option>
              <option v-for="tag in memberCandidates" :key="tag.id" :value="tag.id">
                {{ tag.name }}
              </option>
            </select>
            <button
              type="button"
              class="tag-manager__button"
              :disabled="memberCandidate === ''"
              @click="addMember"
            >
              加入
            </button>
          </div>
          <div class="tag-manager__row">
            <button
              type="button"
              class="tag-manager__button tag-manager__button--primary"
              :disabled="!canWrite || !memberDirty"
              @click="saveMembers"
            >
              保存成员
            </button>
            <button
              type="button"
              class="tag-manager__button"
              :disabled="!memberDirty"
              @click="resetMembers"
            >
              放弃修改
            </button>
            <button type="button" class="tag-manager__button" @click="closeMembers">收起</button>
          </div>
        </div>

        <div
          v-if="deletingGroupId === group.id"
          class="tag-manager__confirm"
          role="group"
          :aria-label="`确认删除「${group.name}」`"
        >
          <p class="tag-manager__confirm-title">确认删除快捷组「{{ group.name }}」？</p>
          <p class="tag-manager__confirm-text">
            删除后组内标签保留，文件上已有的赋标也不受影响；只是不能再用这个组一次赋上一组标签。
          </p>
          <div class="tag-manager__row">
            <button
              type="button"
              class="tag-manager__button tag-manager__button--danger"
              :disabled="!canWrite"
              @click="confirmDelete"
            >
              确认删除
            </button>
            <button type="button" class="tag-manager__button" @click="cancelDelete">取消</button>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
/* 主题变量沿用工作台的 --ws-*，独立使用时退回固定取值。 */
.tag-manager {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  color: var(--ws-color-text, #1f2329);
}

.tag-manager__title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted, #646a73);
}

.tag-manager__subtitle {
  margin: 8px 0 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted, #646a73);
}

.tag-manager__hint,
.tag-manager__empty {
  margin: 0;
  color: var(--ws-color-muted, #646a73);
  font-size: 12px;
}

.tag-manager__warning {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--ws-radius-sm, 4px);
  background: var(--ws-color-danger-soft, #fdecec);
  color: var(--ws-color-danger, #c45656);
  font-size: 13px;
}

.tag-manager__form {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tag-manager__label {
  font-size: 12px;
  color: var(--ws-color-muted, #646a73);
}

.tag-manager__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.tag-manager__input,
.tag-manager__select {
  flex: 1 1 8em;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--ws-color-border, #dcdfe6);
  border-radius: var(--ws-radius-sm, 4px);
  background: var(--ws-color-surface, #ffffff);
  color: inherit;
  font: inherit;
}

.tag-manager__button {
  flex: none;
  padding: 4px 10px;
  border: 1px solid var(--ws-color-border, #dcdfe6);
  border-radius: var(--ws-radius-sm, 4px);
  background: var(--ws-color-surface, #ffffff);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.tag-manager__button--primary {
  border-color: var(--ws-color-accent, #2f6fde);
  background: var(--ws-color-accent, #2f6fde);
  color: var(--ws-color-on-accent, #ffffff);
}

.tag-manager__button--danger {
  border-color: var(--ws-color-danger, #c45656);
  color: var(--ws-color-danger, #c45656);
}

.tag-manager__button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.tag-manager__list,
.tag-manager__member-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tag-manager__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--ws-color-border, #dcdfe6);
  border-radius: var(--ws-radius-sm, 4px);
  background: var(--ws-color-surface, #ffffff);
}

.tag-manager__item--retired {
  background: var(--ws-color-surface-muted, #f0f2f5);
  color: var(--ws-color-muted, #646a73);
}

.tag-manager__name {
  flex: 1 1 6em;
  min-width: 0;
  overflow-wrap: anywhere;
}

.tag-manager__count {
  flex: none;
  color: var(--ws-color-muted, #646a73);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.tag-manager__actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tag-manager__members,
.tag-manager__confirm {
  flex-basis: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px dashed var(--ws-color-border, #dcdfe6);
  border-radius: var(--ws-radius-sm, 4px);
  background: var(--ws-color-surface-muted, #f0f2f5);
}

.tag-manager__confirm {
  border-color: var(--ws-color-danger, #c45656);
}

.tag-manager__confirm-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.tag-manager__confirm-text {
  margin: 0;
  font-size: 12px;
  color: var(--ws-color-muted, #646a73);
}

.tag-manager__member {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.tag-manager__input:focus-visible,
.tag-manager__select:focus-visible,
.tag-manager__button:focus-visible {
  outline: 2px solid var(--ws-color-accent, #2f6fde);
  outline-offset: 1px;
}
</style>
