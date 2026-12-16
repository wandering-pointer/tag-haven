/**
 * 工作台内存示例模式的状态与操作。
 * 全部数据来自 `demoData.ts`，只在当前页面的内存里读写，不发任何请求、不写磁盘。
 *
 * 真实项目模式（`useWorkspaceReal.ts`）与本文件实现同一个 `WorkspaceController`，
 * 界面组件不区分数据来源；两者的数据只在模式选择处分开，示例数据不会进入真实项目。
 */

import { computed, ref, watch } from 'vue';
import type { ProjectManifest, ProjectTag, PublicFile } from '../api/project';
import { createDemoProject, getDemoPreviewText } from './demoData';
import { filterFileIds } from './filter';
import {
  activeTagsOf,
  activeTagsOfFile,
  buildSpaceTree,
  compareByUpdatedAt,
  countFilesBySpace,
  groupsOf,
  isSpaceUnder,
  parentDirectoryOf,
  spaceOptionsOf,
  tagCountsOf,
  toDetailFile,
  toFileRow,
  type WorkspaceController,
} from './model';
import { normalizeText } from './normalize';
import { ROOT_SPACE_TEXT } from './constants';
import type { Feedback, PreviewState } from './types';

/** 没有文件被选中时的提示。 */
const NO_TARGET_MESSAGE = '没有选中文件：请先选中文件，或把标签拖到某个文件行上。';

/** 新建标签标识的前缀。 */
const NEW_TAG_ID_PREFIX = 'tag-new-';

/** 生成示例里的新标识；优先用随机 UUID，取不到时退回计数序号。 */
let fallbackIdSerial = 0;
function createEntityId(prefix: string): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) {
    return `${prefix}${randomUuid}`;
  }
  fallbackIdSerial += 1;
  return `${prefix}${fallbackIdSerial}`;
}

/** 赋标结果：是否成功与给用户看的文案。 */
interface DemoOutcome {
  /** 是否成功。 */
  ok: boolean;
  /** 结果文案。 */
  message: string;
}

/** 拼出赋标结果文案。 */
function toOutcome(label: string, changedCount: number, total: number): DemoOutcome {
  if (total === 0) {
    return { ok: false, message: NO_TARGET_MESSAGE };
  }
  if (changedCount === 0) {
    return { ok: true, message: `${total} 个文件都已有${label}，重复赋标无变化` };
  }
  const skipped = total - changedCount;
  return {
    ok: true,
    message: `已给 ${changedCount} 个文件赋上${label}${skipped > 0 ? `，另有 ${skipped} 个已有` : ''}`,
  };
}

/** 创建一份独立的内存示例状态。 */
export function useWorkspaceDemo(): WorkspaceController {
  const initial = createDemoProject();
  const manifest = ref<ProjectManifest>(initial.manifest);
  const files = ref<PublicFile[]>(initial.files);
  const queryText = ref('');
  const selectedSpace = ref<string | null>(null);
  const selectedIds = ref<string[]>([]);
  const activeFileId = ref<string | null>(null);
  const tagDraft = ref('');
  const feedback = ref<Feedback | null>(null);

  const activeTags = computed(() => activeTagsOf(manifest.value));

  const filterResult = computed(() =>
    filterFileIds(queryText.value, { files: files.value, tags: manifest.value.tags }),
  );

  const visibleFiles = computed(() => {
    const scope = selectedSpace.value;
    return files.value
      .filter((file) => filterResult.value.ids.has(file.fileId))
      .filter((file) => scope === null || isSpaceUnder(parentDirectoryOf(file.relativePath), scope))
      .sort(compareByUpdatedAt);
  });

  watch(
    visibleFiles,
    (list) => {
      const visible = new Set(list.map((file) => file.fileId));
      selectedIds.value = selectedIds.value.filter((id) => visible.has(id));
      if (activeFileId.value === null || !visible.has(activeFileId.value)) {
        activeFileId.value = list[0]?.fileId ?? null;
      }
    },
    { immediate: true },
  );

  const spaceTree = computed(() =>
    buildSpaceTree(
      files.value.map((file) => parentDirectoryOf(file.relativePath)),
      countFilesBySpace(files.value),
      ROOT_SPACE_TEXT,
    ),
  );

  const activeFile = computed(() => {
    const file = files.value.find((item) => item.fileId === activeFileId.value);
    return file ? toDetailFile(file, file.present) : null;
  });

  const activeFileTags = computed(() => {
    const file = files.value.find((item) => item.fileId === activeFileId.value);
    return file ? activeTagsOfFile(manifest.value, file.tagIds) : [];
  });

  const preview = computed<PreviewState>(() => {
    const fileId = activeFileId.value;
    if (fileId === null) {
      return { kind: 'none' };
    }
    const text = getDemoPreviewText(fileId);
    return text === null
      ? { kind: 'failed', message: '这个格式暂不支持预览，只展示基本信息。' }
      : { kind: 'ready', text, truncated: false };
  });

  /** 把一组标签标识并入一组文件，返回发生变化的文件数。 */
  function applyTagsToFiles(tagIds: string[], fileIds: string[]): number {
    const targets = new Set(fileIds);
    const now = new Date().toISOString();
    let changedCount = 0;
    files.value = files.value.map((file) => {
      if (!targets.has(file.fileId)) {
        return file;
      }
      const merged = Array.from(new Set([...file.tagIds, ...tagIds])).sort();
      if (merged.length === file.tagIds.length) {
        return file;
      }
      changedCount += 1;
      return { ...file, tagIds: merged, updatedAt: now, revision: file.revision + 1 };
    });
    return changedCount;
  }

  /** 按名称取在用标签；没有同名在用标签时新建，停用的同名标签不复用。 */
  function resolveTagByName(name: string): ProjectTag {
    const target = normalizeText(name);
    const existing = activeTags.value.find((tag) => normalizeText(tag.name) === target);
    if (existing) {
      return existing;
    }
    const created: ProjectTag = { id: createEntityId(NEW_TAG_ID_PREFIX), name, retired: false };
    manifest.value = { ...manifest.value, tags: [...manifest.value.tags, created] };
    return created;
  }

  function assignTag(tagId: string, fileIds: string[]): DemoOutcome {
    const tag = activeTags.value.find((item) => item.id === tagId);
    if (!tag) {
      return { ok: false, message: '这个标签不存在或已停用。' };
    }
    return toOutcome(`「${tag.name}」`, applyTagsToFiles([tagId], fileIds), fileIds.length);
  }

  function assignTagByName(input: string, fileIds: string[]): DemoOutcome {
    const name = input.trim();
    if (name === '') {
      return { ok: false, message: '标签名不能为空。' };
    }
    if (fileIds.length === 0) {
      return { ok: false, message: NO_TARGET_MESSAGE };
    }
    const tag = resolveTagByName(name);
    return toOutcome(`「${tag.name}」`, applyTagsToFiles([tag.id], fileIds), fileIds.length);
  }

  function assignGroup(groupId: string, fileIds: string[]): DemoOutcome {
    const entry = groupsOf(manifest.value).find((item) => item.group.id === groupId);
    if (!entry) {
      return { ok: false, message: '这个快捷组不存在。' };
    }
    const tagIds = entry.tags.map((tag) => tag.id);
    if (tagIds.length === 0) {
      return { ok: false, message: `快捷组「${entry.group.name}」里没有在用标签。` };
    }
    return toOutcome(
      `快捷组「${entry.group.name}」的 ${tagIds.length} 个标签`,
      applyTagsToFiles(tagIds, fileIds),
      fileIds.length,
    );
  }

  function removeTagFromFile(fileId: string, tagId: string): DemoOutcome {
    const file = files.value.find((item) => item.fileId === fileId);
    const tag = manifest.value.tags.find((item) => item.id === tagId);
    if (!file || !tag) {
      return { ok: false, message: '找不到这个文件或标签。' };
    }
    const name = file.relativePath.slice(file.relativePath.lastIndexOf('/') + 1);
    const nextTagIds = file.tagIds.filter((id) => id !== tagId);
    if (nextTagIds.length === file.tagIds.length) {
      return { ok: true, message: `「${name}」上没有「${tag.name}」` };
    }
    files.value = files.value.map((item) =>
      item.fileId === fileId
        ? {
            ...item,
            tagIds: nextTagIds,
            updatedAt: new Date().toISOString(),
            revision: item.revision + 1,
          }
        : item,
    );
    return { ok: true, message: `已从「${name}」解除「${tag.name}」` };
  }

  return {
    mode: 'demo',
    queryText,
    selectedSpace,
    selectedIds,
    activeFileId,
    tagDraft,
    feedback,
    queryError: computed(() => filterResult.value.error),
    spaceTree,
    spaceOptions: computed(() =>
      spaceOptionsOf(files.value.map((file) => parentDirectoryOf(file.relativePath))),
    ),
    tagOptions: computed(() => activeTags.value.map((tag) => tag.name)),
    rows: computed(() => visibleFiles.value.map((file) => toFileRow(file, manifest.value, file.present))),
    visibleCount: computed(() => visibleFiles.value.length),
    totalCount: computed(() => files.value.length),
    selectedCount: computed(() => selectedIds.value.length),
    allVisibleSelected: computed(
      () => visibleFiles.value.length > 0 && selectedIds.value.length === visibleFiles.value.length,
    ),
    activeFile,
    activeFileTags,
    preview,
    tagsInUse: computed(() => tagCountsOf(manifest.value, files.value)),
    groupsWithTags: computed(() => groupsOf(manifest.value)),
    busy: computed(() => false),
    hasMore: computed(() => false),
    toggleSelect(fileId) {
      selectedIds.value = selectedIds.value.includes(fileId)
        ? selectedIds.value.filter((id) => id !== fileId)
        : [...selectedIds.value, fileId];
    },
    toggleSelectAllVisible() {
      selectedIds.value =
        selectedIds.value.length === visibleFiles.value.length
          ? []
          : visibleFiles.value.map((file) => file.fileId);
    },
    setActiveFile(fileId) {
      activeFileId.value = fileId;
    },
    assignTagToSelection(tagId) {
      feedback.value = assignTag(tagId, selectedIds.value);
    },
    assignGroupToSelection(groupId) {
      feedback.value = assignGroup(groupId, selectedIds.value);
    },
    submitDraft() {
      feedback.value = assignTagByName(tagDraft.value, selectedIds.value);
      tagDraft.value = '';
    },
    dropOnFile(fileId, payload) {
      feedback.value =
        payload.kind === 'tag'
          ? assignTag(payload.tagId, [fileId])
          : assignGroup(payload.groupId, [fileId]);
      activeFileId.value = fileId;
    },
    removeActiveTag(tagId) {
      if (activeFileId.value !== null) {
        feedback.value = removeTagFromFile(activeFileId.value, tagId);
      }
    },
    loadMore() {
      // 示例模式一次性给出全部结果，没有翻页。
    },
  };
}
