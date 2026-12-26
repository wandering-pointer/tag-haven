/**
 * 工作台内存示例模式的状态与操作。
 * 全部数据来自 `demoData.ts`，只在当前页面的内存里读写，不发任何请求、不写磁盘。
 *
 * 文件标签是文件自己的名称数组；清单里的标签只是预设，手输、追加、移除、替换都只改文件，
 * 不会新建、改名或删除预设；只有从常用组就地添加标签时才会新建或复用预设并加入该组。
 * 真实项目模式（`useWorkspaceReal.ts`）与本文件实现同一个
 * `WorkspaceController`，界面组件不区分数据来源；两者的数据只在模式选择处分开。
 */

import { computed, ref, watch } from 'vue';
import type { ProjectManifest, PublicFile } from '../api/project';
import { demoLexicon } from './demoLexicon';
import { createDemoProject, getDemoPreviewText, ICON_ID, ICON_URL } from './demoData';
import { DEFAULT_BROWSING_STATE, type BrowsingState } from './useBrowsing';
import { filterFileIds } from './filter';
import {
  buildSpaceTree,
  cleanNames,
  fileNameOf,
  fileTagsOf,
  countFilesBySpace,
  groupsOf,
  isTagPermutation,
  isSpaceUnder,
  nextQueryTextForTag,
  parentDirectoryOf,
  presetTagsOf,
  sameTagOrder,
  spaceOptionsOf,
  tagCountsOf,
  tagFilterTextOf,
  tagOptionsOf,
  toDetailFile,
  toFileRow,
  usedTagsOf,
  type AssignMode,
  type WorkspaceController,
} from './model';
import { normalizeText, sanitizeTagName } from './normalize';
import { rootSpaceText } from './constants';
import { t } from '../i18n';
import type { Feedback, PreviewState } from './types';

/** 没有文件被选中时的提示。 */
function noTargetMessage(): string {
  return t('common.noTarget');
}

/** 赋标结果：是否成功与给用户看的文案。 */
interface DemoOutcome {
  /** 是否成功。 */
  ok: boolean;
  /** 结果文案。 */
  message: string;
}

/** 预设名称查询结果：找到时给显示名，否则给失败原因。 */
type PresetNameLookup = { ok: true; name: string } | { ok: false; message: string };

/** 快捷组名称查询结果：找到时给组名与展开后的名称，否则给失败原因。 */
type GroupNamesLookup =
  | { ok: true; name: string; names: string[] }
  | { ok: false; message: string };

/** 给标签名加上当前语言的引号，便于在反馈文案里辨认。 */
function quoteName(name: string): string {
  return t('tagManager.groupQuoted', { name });
}

/** 把多个名称按当前语言连接。 */
function quoteNames(names: readonly string[]): string {
  return names.map(quoteName).join(t('common.listSeparator'));
}

  /** 取相对路径的文件名。 */
  function nameOfPath(relativePath: string): string {
    return relativePath.slice(relativePath.lastIndexOf('/') + 1);
  }

  /**
   * 校验示例模式的新文件名：去首尾空白后不能为空，不能含控制字符、
   * 路径分隔符、冒号，也不能是 `.` 或 `..`；通过时返回裁剪后的名称。
   */
  function cleanFileName(raw: string): { ok: true; name: string } | { ok: false; message: string } {
    const name = raw.trim();
    if (name === '') {
      return { ok: false, message: t('common.fileNameEmpty') };
    }
    if (name === '.' || name === '..') {
      return { ok: false, message: t('common.fileNameDots') };
    }
    if (/[\u0000-\u001f\u007f-\u009f/\\:]/.test(name)) {
      return { ok: false, message: t('common.fileNameInvalid') };
    }
    return { ok: true, name };
  }

/** 按标签名计算某一模式下的新标签数组；追加与替换都按比较键去重并保留首个显示写法。 */
function tagsAfterMode(existing: readonly string[], names: readonly string[], mode: AssignMode): string[] {
  if (mode === 'remove') {
    const removals = new Set(names.map((name) => normalizeText(name)));
    return existing.filter((name) => !removals.has(normalizeText(name)));
  }
  const base = mode === 'replace' ? [] : existing;
  const seen = new Set(base.map((name) => normalizeText(name)));
  const next = [...base];
  for (const name of names) {
    const key = normalizeText(name);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(name);
    }
  }
  return next;
}

/** 判断两个标签数组是否完全一致（含顺序与显示写法）。 */
function sameTags(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

/** 拼出赋标结果文案，按模式区分追加、移除与替换。 */
function toOutcome(
  mode: AssignMode,
  label: string,
  changedCount: number,
  total: number,
): DemoOutcome {
  if (total === 0) {
    return { ok: false, message: noTargetMessage() };
  }
  const skipped = total - changedCount;
  const suffix =
    skipped > 0
      ? t(
          mode === 'remove'
            ? 'batchOutcome.suffixNo'
            : mode === 'replace'
              ? 'batchOutcome.suffixUnchanged'
              : 'batchOutcome.suffixHas',
          { count: skipped },
        )
      : '';
  if (changedCount === 0) {
    if (mode === 'remove') {
      return { ok: true, message: t('batchOutcome.allNoRemove', { total, label }) };
    }
    if (mode === 'replace') {
      return { ok: true, message: t('batchOutcome.noneChanged', { total }) };
    }
    return { ok: true, message: t('batchOutcome.allHad', { total, label }) };
  }
  if (mode === 'remove') {
    return { ok: true, message: t('batchOutcome.removed', { count: changedCount, label, suffix }) };
  }
  if (mode === 'replace') {
    return { ok: true, message: t('batchOutcome.set', { count: changedCount, label, suffix }) };
  }
  return { ok: true, message: t('batchOutcome.added', { count: changedCount, label, suffix }) };
}

/** 示例工作台只接受已有文件标识，不接收系统文件。 */
export interface DemoWorkspace extends WorkspaceController {
  lexicon: ReturnType<typeof demoLexicon>;
  moveFiles: (ids: string[], directory: string) => string | undefined;
}

/** 每次进入示例都创建单独的文件集合与词典。 */
export function useWorkspaceDemo(): DemoWorkspace {
  const initial = createDemoProject();
  const manifest = ref<ProjectManifest>(initial.manifest);
  /** 示例里就地新建预设标签时的序号，用来生成不与现有标识冲突的标识。 */
  let createdTagSerial = 0;
  const files = ref<PublicFile[]>(initial.files);
  const queryText = ref('');
  const selectedSpace = ref<string | null>('');
  const untagged = ref(false);
  const selectedIds = ref<string[]>([]);
  const activeFileId = ref<string | null>(null);
  const tagDraft = ref('');
  const feedback = ref<Feedback | null>(null);

  const presetTags = computed(() => presetTagsOf(manifest.value));
  const usedTags = computed(() => usedTagsOf(files.value));

  // 标签操作替换文件对象。筛选与排序沿用上次查询的对象，展示时按标识取最新内容。
  const queryFiles = ref(files.value);
  watch([queryText, selectedSpace, untagged], () => {
    queryFiles.value = files.value;
  }, { flush: 'sync' });
  const filterResult = computed(() => filterFileIds(queryText.value, { files: queryFiles.value }));

  const options = ref<BrowsingState>({ ...DEFAULT_BROWSING_STATE });
  const directories = ref<string[]>([]);
  const allSpaces = computed(() => [...directories.value, ...files.value.map((file) => parentDirectoryOf(file.relativePath))]);

  /** 示例使用与项目浏览一致的排序口径。 */
  function sortValue(file: PublicFile) {
    const name = fileNameOf(file.relativePath);
    switch (options.value.sortBy) {
      case 'name': return normalizeText(name);
      case 'path': return normalizeText(file.relativePath);
      case 'type': return name.lastIndexOf('.') > 0 ? normalizeText(name.slice(name.lastIndexOf('.') + 1)) : '';
      case 'size': return file.observation ? BigInt(file.observation.sizeBytes) : null;
      case 'modifiedAt': return file.observation?.modifiedAt ?? null;
      default: return file.updatedAt;
    }
  }
  const matches = computed(() => {
    const scope = selectedSpace.value;
    return queryFiles.value
      .filter((file) => filterResult.value.ids.has(file.fileId))
      .filter((file) => !untagged.value || file.tags.length === 0)
      .filter(
        (file) =>
          scope === null || isSpaceUnder(parentDirectoryOf(file.relativePath), scope),
      )
      .sort((left, right) => {
        const a = sortValue(left);
        const b = sortValue(right);
        if (a === b) return left.fileId.localeCompare(right.fileId);
        if (a === null || b === null) return a === null ? 1 : -1;
        return (a < b ? -1 : 1) * (options.value.sortOrder === 'asc' ? 1 : -1);
      });
  });
  /** 从详情定位时直接展示目标所在页，避免中途选中第一页首项。 */
  let revealId: string | undefined;
  watch([queryText, selectedSpace, untagged], () => {
    const index = revealId ? matches.value.findIndex((file) => file.fileId === revealId) : 0;
    revealId = undefined;
    options.value.page = 1 + Math.floor(Math.max(0, index) / options.value.pageSize);
  });
  const visibleFiles = computed(() => {
    const { mode, page, pageSize } = options.value;
    const latest = new Map(files.value.map((file) => [file.fileId, file]));
    return matches.value.slice(mode === 'pages' ? (page - 1) * pageSize : 0, page * pageSize)
      .map((file) => latest.get(file.fileId) ?? file);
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
      allSpaces.value,
      countFilesBySpace(files.value),
      rootSpaceText(),
    ),
  );

  const activeFile = computed(() => {
    const file = files.value.find((item) => item.fileId === activeFileId.value);
    return file ? toDetailFile(file, file.present) : null;
  });

  const activeFileTags = computed(() => {
    const file = files.value.find((item) => item.fileId === activeFileId.value);
    return file ? fileTagsOf(file.tags) : [];
  });

  const preview = computed<PreviewState>(() => {
    const fileId = activeFileId.value;
    if (fileId === null) {
      return { kind: 'none' };
    }
    if (fileId === ICON_ID) {
      return { kind: 'image', objectUrl: ICON_URL, mimeType: 'image/svg+xml' };
    }
    const text = getDemoPreviewText(fileId);
    return text === null
      ? { kind: 'failed', message: t('common.previewUnsupported') }
      : { kind: 'ready', text, truncated: false };
  });

  /**
   * 按名称修改目标文件的标签，只改文件本身，不触碰清单预设。
   * `labelOverride` 用于快捷组等场景，让反馈文案能指出标签来源。
   */
  function applyNamesInternal(
    names: string[],
    mode: AssignMode,
    fileIds?: string[],
    labelOverride?: string,
  ): DemoOutcome {
    if (names.some((name) => sanitizeTagName(name) === null)) {
      return { ok: false, message: t('common.tagNameInvalid') };
    }
    if (mode !== 'replace' && names.length === 0) {
      return { ok: false, message: t('common.tagNameEmpty') };
    }
    const cleaned = cleanNames(names, mode);
    if (cleaned === null) {
      return { ok: false, message: t('common.tagNameEmpty') };
    }
    const targets = fileIds ?? selectedIds.value;
    if (targets.length === 0) {
      return { ok: false, message: noTargetMessage() };
    }
    const targetSet = new Set(targets);
    const now = new Date().toISOString();
    let matched = 0;
    let changedCount = 0;
    files.value = files.value.map((file) => {
      if (!targetSet.has(file.fileId)) {
        return file;
      }
      matched += 1;
      const nextTags = tagsAfterMode(file.tags, cleaned, mode);
      if (sameTags(nextTags, file.tags)) {
        return file;
      }
      changedCount += 1;
      return { ...file, tags: nextTags, updatedAt: now, revision: file.revision + 1 };
    });
    const label = labelOverride ?? (quoteNames(cleaned) || t('common.empty'));
    return toOutcome(mode, label, changedCount, matched);
  }

  /** 取快捷组里的预设名称，按组内顺序。 */
  function groupNamesOf(groupId: string): GroupNamesLookup {
    const entry = groupsOf(manifest.value).find((item) => item.group.id === groupId);
    if (!entry) {
      return { ok: false, message: t('common.groupMissing') };
    }
    const names = entry.tags.map((tag) => tag.name);
    if (names.length === 0) {
      return { ok: false, message: t('common.groupNoTags', { name: entry.group.name }) };
    }
    return { ok: true, name: entry.group.name, names };
  }

  /** 取预设标签的显示名；不存在时给出原因。 */
  function presetNameOf(tagId: string): PresetNameLookup {
    const tag = presetTags.value.find((item) => item.id === tagId);
    if (!tag) {
      return { ok: false, message: t('common.tagMissing') };
    }
    return { ok: true, name: tag.name };
  }

  /** 从指定文件移除一个标签名。 */
  function removeTagFromFile(fileId: string, name: string): DemoOutcome {
    const file = files.value.find((item) => item.fileId === fileId);
    if (!file) {
      return { ok: false, message: t('common.fileNotFound') };
    }
    const trimmed = name.trim();
    if (trimmed === '') {
      return { ok: false, message: t('common.tagNameEmpty') };
    }
    const nextTags = file.tags.filter((tag) => normalizeText(tag) !== normalizeText(trimmed));
    const fileName = nameOfPath(file.relativePath);
    if (nextTags.length === file.tags.length) {
      return { ok: true, message: t('common.tagNotOnFile', { file: fileName, tag: trimmed }) };
    }
    files.value = files.value.map((item) =>
      item.fileId === fileId
        ? {
            ...item,
            tags: nextTags,
            updatedAt: new Date().toISOString(),
            revision: item.revision + 1,
          }
        : item,
    );
    return { ok: true, message: t('common.removedTag', { file: fileName, tag: trimmed }) };
  }

  return {
    mode: 'demo',
    lexicon: demoLexicon(manifest, files, feedback),
    /** 只接收示例文件标识，移动前检查整组选中文件是否重名。 */
    moveFiles(ids, directory) {
      if (directory && !allSpaces.value.includes(directory)) return;
      const moving = new Set(ids);
      const paths = new Set(files.value.filter((file) => !moving.has(file.fileId))
        .map((file) => normalizeText(file.relativePath)));
      const replacements = new Map<string, string>();
      for (const id of moving) {
        const file = files.value.find((item) => item.fileId === id);
        if (!file?.present) return;
        const name = fileNameOf(file.relativePath);
        const path = directory ? directory + '/' + name : name;
        if (paths.has(normalizeText(path))) {
          feedback.value = { ok: false, message: t('common.renameConflict') };
          return;
        }
        paths.add(normalizeText(path));
        replacements.set(id, path);
      }
      if (!ids.length) return;
      const updatedAt = new Date().toISOString();
      files.value = files.value.map((file) => {
        const relativePath = replacements.get(file.fileId);
        return relativePath ? { ...file, relativePath, updatedAt, revision: file.revision + 1 } : file;
      });
      queryFiles.value = files.value;
      selectedSpace.value = directory;
      selectedIds.value = [...moving];
      activeFileId.value = ids[0];
      feedback.value = { ok: true, message: t('real.transferred', { count: moving.size }) };
      return ids[0];
    },
    browsing: computed(() => ({ ...options.value, total: matches.value.length })),
    browse(patch) {
      queryFiles.value = files.value;
      options.value = { ...options.value, ...patch, page: patch.page ?? 1 };
    },
    async addSpace(path) {
      directories.value.push(path);
      selectedSpace.value = path;
      return true;
    },
    async saveNote(id, note) {
      const file = files.value.find((item) => item.fileId === id);
      if (!file) return false;
      file.note = note.trim();
      file.updatedAt = new Date().toISOString();
      queryFiles.value = files.value;
      feedback.value = { ok: true, message: t('common.noteUpdated') };
      return true;
    },
    async renameFile(fileId, name) {
      const file = files.value.find((item) => item.fileId === fileId);
      if (!file) {
        feedback.value = { ok: false, message: t('common.fileMissing') };
        return false;
      }
      const cleaned = cleanFileName(name);
      if (!cleaned.ok) {
        feedback.value = { ok: false, message: cleaned.message };
        return false;
      }
      if (file.present === false) {
        feedback.value = { ok: false, message: t('common.originalMissingRename') };
        return false;
      }
      const oldName = fileNameOf(file.relativePath);
      if (cleaned.name === oldName) {
        feedback.value = { ok: true, message: t('common.fileNameUnchanged') };
        return true;
      }
      const directory = parentDirectoryOf(file.relativePath);
      const relativePath =
        directory === '' ? cleaned.name : `${directory}/${cleaned.name}`;
      const duplicate = files.value.some(
        (item) => item.fileId !== fileId && item.relativePath === relativePath,
      );
      if (duplicate) {
        feedback.value = { ok: false, message: t('common.renameConflict') };
        return false;
      }
      files.value = files.value.map((item) =>
        item.fileId === fileId
          ? {
              ...item,
              relativePath,
              updatedAt: new Date().toISOString(),
              revision: item.revision + 1,
            }
          : item,
      );
      queryFiles.value = files.value;
      feedback.value = { ok: true, message: t('common.renamed', { oldName, newName: cleaned.name }) };
      return true;
    },
    async deleteFile(fileId) {
      const file = files.value.find((item) => item.fileId === fileId);
      if (!file) {
        feedback.value = { ok: false, message: t('common.fileMissing') };
        return false;
      }
      if (file.present === false) {
        feedback.value = { ok: false, message: t('common.originalMissingDelete') };
        return false;
      }
      const name = fileNameOf(file.relativePath);
      files.value = files.value.filter((item) => item.fileId !== fileId);
      queryFiles.value = files.value;
      selectedIds.value = selectedIds.value.filter((id) => id !== fileId);
      feedback.value = { ok: true, message: t('common.deleted', { name }) };
      return true;
    },
    async reorderTags(fileId, tags) {
      const file = files.value.find((item) => item.fileId === fileId);
      if (!file) {
        feedback.value = { ok: false, message: t('common.fileMissing') };
        return false;
      }
      if (!isTagPermutation(file.tags, tags)) {
        feedback.value = { ok: false, message: t('common.tagOrderMismatch') };
        return false;
      }
      if (sameTagOrder(file.tags, tags)) {
        feedback.value = { ok: true, message: t('common.tagOrderUnchanged') };
        return true;
      }
      files.value = files.value.map((item) =>
        item.fileId === fileId
          ? {
              ...item,
              tags: [...tags],
              updatedAt: new Date().toISOString(),
              revision: item.revision + 1,
            }
          : item,
      );
      feedback.value = { ok: true, message: t('common.tagOrderSaved') };
      return true;
    },
    queryText,
    selectedSpace,
    revealDirectory() {
      const file = activeFile.value;
      if (!file) return;
      selectedIds.value = [file.id];
      if (file.space === selectedSpace.value) return;
      revealId = file.id;
      selectedSpace.value = file.space;
    },
    untagged,
    setUntagged(value) {
      untagged.value = value;
    },
    selectedIds,
    activeFileId,
    tagDraft,
    feedback,
    queryError: computed(() => filterResult.value.error),
    spaceTree,
    spaceOptions: computed(() =>
      spaceOptionsOf(allSpaces.value),
    ),
    tagOptions: computed(() => tagOptionsOf(manifest.value, usedTags.value)),
    rows: computed(() =>
      visibleFiles.value.map((file) => toFileRow(file, file.present, selectedSpace.value)),
    ),
    visibleCount: computed(() => visibleFiles.value.length),
    totalCount: computed(() => matches.value.length),
    selectedCount: computed(() => selectedIds.value.length),
    allVisibleSelected: computed(
      () => visibleFiles.value.length > 0 && selectedIds.value.length === visibleFiles.value.length,
    ),
    activeFile,
    activeFileTags,
    preview,
    usedTags,
    tagsInUse: computed(() => tagCountsOf(manifest.value, usedTags.value)),
    groupsWithTags: computed(() => groupsOf(manifest.value)),
    busy: computed(() => false),
    hasMore: computed(() => options.value.mode === 'infinite' && visibleFiles.value.length < matches.value.length),
    toggleSelect(fileId) {
      selectedIds.value = selectedIds.value.includes(fileId)
        ? selectedIds.value.filter((id) => id !== fileId)
        : [...selectedIds.value, fileId];
    },
    setSelection(ids) {
      selectedIds.value = [...new Set(ids)];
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
      const preset = presetNameOf(tagId);
      if (!preset.ok) {
        feedback.value = preset;
        return;
      }
      feedback.value = applyNamesInternal([preset.name], 'append', selectedIds.value);
    },
    assignGroupToSelection(groupId) {
      const group = groupNamesOf(groupId);
      if (!group.ok) {
        feedback.value = group;
        return;
      }
      feedback.value = applyNamesInternal(
        group.names,
        'append',
        selectedIds.value,
        t('common.groupPresetTags', { name: group.name, count: group.names.length }),
      );
    },
    async addTagToGroup(groupId, name) {
      const trimmed = sanitizeTagName(name);
      if (trimmed === null) {
        feedback.value = { ok: false, message: t('common.tagNameInvalid') };
        return false;
      }
      const current = manifest.value;
      const group = current.groups.find((item) => item.id === groupId);
      if (group === undefined) {
        feedback.value = { ok: false, message: t('common.groupMissing') };
        return false;
      }
      const key = normalizeText(trimmed);
      let tag = current.tags.find((item) => normalizeText(item.name) === key);
      let tags = current.tags;
      if (tag === undefined) {
        createdTagSerial += 1;
        tag = { id: `tag-demo-added-${createdTagSerial}`, name: trimmed };
        tags = [...current.tags, tag];
      }
      if (group.tagIds.includes(tag.id)) {
        feedback.value = { ok: true, message: t('common.alreadyInGroup', { tag: tag.name, group: group.name }) };
        return true;
      }
      const groups = current.groups.map((item) =>
        item.id === groupId ? { ...item, tagIds: [...item.tagIds, tag.id] } : item,
      );
      manifest.value = {
        ...current,
        tags,
        groups,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      feedback.value = { ok: true, message: t('common.addedToGroup', { tag: tag.name, group: group.name }) };
      return true;
    },
    async applyNames(names, mode = 'append', fileIds) {
      const outcome = applyNamesInternal(names, mode, fileIds);
      feedback.value = outcome;
      return outcome.ok;
    },
    submitDraft() {
      const name = sanitizeTagName(tagDraft.value);
      if (name === null) {
        feedback.value = { ok: false, message: t('common.tagNameEmpty') };
        return;
      }
      tagDraft.value = '';
      feedback.value = applyNamesInternal([name], 'append', selectedIds.value);
    },
    dropOnFile(fileId, payload) {
      activeFileId.value = fileId;
      if (payload.kind === 'tag') {
        const preset = presetNameOf(payload.tagId);
        if (!preset.ok) {
          feedback.value = preset;
          return;
        }
        feedback.value = applyNamesInternal([preset.name], 'append', [fileId]);
        return;
      }
      if (payload.kind === 'name') {
        feedback.value = applyNamesInternal([payload.name], 'append', [fileId]);
        return;
      }
      const group = groupNamesOf(payload.groupId);
      if (!group.ok) {
        feedback.value = group;
        return;
      }
      feedback.value = applyNamesInternal(
        group.names,
        'append',
        [fileId],
        t('common.groupPresetTags', { name: group.name, count: group.names.length }),
      );
    },
    filterByTag(name) {
      queryText.value = nextQueryTextForTag(queryText.value, name);
    },
    searchByTag(name) {
      queryText.value = tagFilterTextOf(name);
    },
    removeTagFromFile(fileId, name) {
      feedback.value = removeTagFromFile(fileId, name);
    },
    removeActiveTag(name) {
      if (activeFileId.value !== null) {
        feedback.value = removeTagFromFile(activeFileId.value, name);
      }
    },
    loadMore() {
      if (visibleFiles.value.length < matches.value.length) options.value.page++;
      // 示例模式一次性给出全部结果，没有翻页。
    },
  };
}
