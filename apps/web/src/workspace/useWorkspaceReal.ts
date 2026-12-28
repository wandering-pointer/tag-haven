/**
 * 工作台真实项目模式的状态与操作。
 *
 * 数据全部来自本机后端：项目状态来自 `/api/project/state`，列表来自 `/api/project/query`，
 * 赋标走 `/api/project/assign`，预览走 `/api/project/files/:fileId/preview`。
 * 连接不再需要访问密钥：每次请求带客户端标识，选中非默认项目目录时再带绝对路径项目根。
 *
 * 失败时不回退到内存示例：真实模式的任何失败都如实显示，示例模式只由用户显式开启。
 */

import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from 'vue';
import { parseQuery, type MaintenanceProgress, type QueryNode } from '@tag-haven/shared';
import type { FileDrop } from './dragState';
import { DEFAULT_BROWSING_STATE, type BrowsingState } from './useBrowsing';
import {
  moveFile,
  uploadFile,
  maintenanceProgress,
  adoptFile,
  adoptFiles,
  createSpace,
  deleteFile as requestDeleteFile,
  updateNote,
  type TagColor,
  assignBatch,
  fetchCandidates,
  fetchImagePreview,
  fetchPreview,
  fetchProjectState,
  initializeProject,
  openFileWithSystem,
  PreviewCancelledError,
  ProjectRequestError,
  queryProject,
  rebuildIndex,
  rebindFile,
  refreshProject,
  renameFile as requestRenameFile,
  removeFileTags,
  reorderFileTags as requestReorderFileTags,
  type BatchFileResult,
  type BatchTarget,
  type CandidatesResponse,
  type LexiconMutationResponse,
  type ProjectGroup,
  type ProjectManifest,
  type ProjectQueryItem,
  type ProjectState,
  type ProjectTag,
  type PublicFile,
  type SearchAnchor,
  type SpaceEntry,
} from '../api/project';
import {
  createGroup as requestCreateGroup,
  createTag as requestCreateTag,
  deleteGroup as requestDeleteGroup,
  deleteTag as requestDeleteTag,
  HTTP_CONFLICT,
  renameGroup as requestRenameGroup,
  renameTag as requestRenameTag,
  reorderGroups as requestReorderGroups,
  setGroupTags as requestSetGroupTags,
} from '../api/tag-manager';
import { ApiNotReadyError } from '../api/client';
import {
  buildSpaceTree,
  cleanNames,
  countFilesBySpace,
  fileTagsOf,
  fileNameOf,
  groupsOf,
  isTagPermutation,
  nextQueryTextForTag,
  parentDirectoryOf,
  presetTagsOf,
  sizeTextOf,
  spaceTextOf,
  spaceOptionsOf,
  tagCountsOf,
  tagFilterTextOf,
  tagOptionsOf,
  thumbnailKeyOf,
  timeTextOf,
  toDetailFile,
  usedTagsOf,
  type AssignMode,
  type AssignOutcome,
  type UsedTag,
  type WorkspaceController,
} from './model';
import { rootSpaceText } from './constants';
import { normalizeText, sanitizeTagName } from './normalize';
import { t } from '../i18n';
import type { DetailFile, Feedback, FileRowItem, PreviewState } from './types';

/** 没有文件被选中时的提示。 */
function noTargetMessage(): string {
  return t('common.noTarget');
}

/** 替换标签时没有给出任何名称的展示文案。 */
function emptyTagLabel(): string {
  return t('common.empty');
}

/** 走图片预览的文件扩展名；服务端按内容判定，前端只决定用哪条预览通道。 */
const IMAGE_FILE_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.jfif', '.jpe', '.gif', '.webp', '.apng', '.bmp', '.avif', '.ico',
] as const;

/** 判断文件名是否是图片；只用于选择预览通道，不作为安全判断。 */
export function isImageFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return IMAGE_FILE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** 真实项目模式的连接阶段。 */
export type RealPhase =
  | 'idle'
  | 'loading'
  | 'uninitialized'
  | 'ready'
  | 'failed'
  | 'not-ready';

/** 上下移动快捷组的方向。 */
export type MoveDirection = 'up' | 'down';

/** 删除一个预设标签会波及的范围。 */
export interface DeleteImpact {
  /** 预设会被移出的快捷组显示名，按清单顺序。 */
  groupNames: string[];
  /** 仍带着同名文件标签的文件数；删除预设不会改动这些文件标签。 */
  fileCount: number;
}

/** 一个等待重新绑定的缺失文件：原件不在原位置，身份与标签仍保留。 */
export interface MissingFile {
  /** 文件标识；重新绑定后保持不变。 */
  fileId: string;
  /** 清单里记录的旧相对路径。 */
  relativePath: string;
  /** 调用者看到的文件修订号；重新绑定要带它做并发校验。 */
  revision: number;
}

/** 标签与快捷组管理面板用到的状态与操作。 */
export interface LexiconController {
  /** 全部预设标签。 */
  tags: ComputedRef<ProjectTag[]>;
  /** 全部快捷组，按清单顺序。 */
  groups: ComputedRef<ProjectGroup[]>;
  /** 每个预设标签标识对应的同名文件数。 */
  tagFileCounts: ComputedRef<Record<string, number>>;
  /** 删除一个预设标签会波及的范围，用来在确认前把影响讲清楚。 */
  deleteImpact: (tagId: string) => DeleteImpact;
  /** 新建标签；成功返回 true。 */
  createTag: (name: string, color?: TagColor) => Promise<boolean>;
  /** 标签改名；成功返回 true。 */
  renameTag: (tagId: string, name: string, color?: TagColor) => Promise<boolean>;
  /** 删除预设标签；成功返回 true。 */
  deleteTag: (tagId: string) => Promise<boolean>;
  /** 新建快捷组；成功返回 true。 */
  createGroup: (name: string) => Promise<boolean>;
  /** 快捷组改名；成功返回 true。 */
  renameGroup: (groupId: string, name: string) => Promise<boolean>;
  /** 整体替换快捷组成员；成功返回 true。 */
  setGroupTags: (groupId: string, tagIds: string[]) => Promise<boolean>;
  /** 把快捷组移动一位或拖到指定位置；成功返回 true。 */
  moveGroup: (groupId: string, direction: MoveDirection | number) => Promise<boolean>;
  /** 删除快捷组；成功返回 true。 */
  deleteGroup: (groupId: string) => Promise<boolean>;
}

/** 真实项目模式对外暴露的状态与操作。 */
export interface RealWorkspace extends WorkspaceController {
  /** 空图库也能按清单标识维护项目缓存。 */
  projectId: ComputedRef<string>;
  /** 项目内可尝试读取的图片，独立于当前筛选和分页。 */
  imageFiles: ComputedRef<PublicFile[]>;
  /** 从图片候选定位原文件，返回实际展开的目录。 */
  revealImage: (id: string) => Promise<string | undefined>;
  /** 文件拖放能力，返回成功定位的首个文件标识。 */
  transferFiles: (payload: FileDrop, directory: string) => Promise<string | undefined>;
  /** 仅键入时延迟检索，回车立即提交。 */
  inputQuery: (text: string, immediate?: boolean) => void;
  /** 连接阶段。 */
  phase: Ref<RealPhase>;
  /** 失败原因；`not-ready` 时是桌面端后端未就绪的说明。 */
  failure: Ref<string>;
  /** 项目尚未初始化时的项目名输入。 */
  initName: Ref<string>;
  /** 索引是否可用；不可用时只能先重建索引。 */
  indexReady: Ref<boolean>;
  /** 未纳管的新原件与缺失文件。 */
  candidates: Ref<CandidatesResponse | null>;
  /** 后端确认的阶段与完成数。 */
  progress: Ref<MaintenanceProgress | null>;
  stopMaintenance: () => void;
  /** 当前选中的项目根覆盖；null 表示使用后端配置的默认项目根。 */
  projectRoot: ComputedRef<string | null>;
  /** 当前项目显示名；未连接时为提示文案。 */
  projectName: ComputedRef<string>;
  /** 当前选中的项目绝对路径；使用默认根或未连接时为空串。 */
  projectPath: ComputedRef<string>;
  /** 打开项目并读取状态；不传或传空表示使用默认项目根。 */
  connect: (projectRoot?: string | null) => Promise<void>;
  /** 重新读取当前项目状态。 */
  reload: () => Promise<void>;
  /** 断开当前项目并清空已载入的数据。 */
  close: () => void;
  /** 显式初始化空项目。 */
  initialize: () => Promise<void>;
  /** 重新扫描原件并同步索引。 */
  refresh: () => Promise<void>;
  /** 列出未纳管原件与缺失文件。 */
  loadCandidates: () => Promise<void>;
  /** 显式确认纳管一个原件。 */
  adopt: (relativePath: string | string[]) => Promise<void>;
  /** 重建索引。 */
  rebuild: () => Promise<void>;
  /** 原件缺失的文件，按清单顺序。 */
  missingFiles: ComputedRef<MissingFile[]>;
  /** 已扫描出的未纳管原件路径；没有扫描过时为空数组。 */
  rebindCandidates: ComputedRef<string[]>;
  /** 把一个缺失文件重新绑定到选定的未纳管原件；成功返回 true。 */
  rebind: (fileId: string, relativePath: string) => Promise<boolean>;
  /** 用系统默认程序打开原件；成功返回 true。 */
  openFile: (fileId: string) => Promise<boolean>;
  /** 标签与快捷组管理。 */
  lexicon: LexiconController;
  /** 作废所有在途响应，但不改动已载入的数据（切换模式时用）。 */
  invalidateSession: () => void;
  /** 作废所有在途响应，并清空已载入的数据（断开或退出时用）。 */
  resetSession: () => void;
  /** 释放预览占用的资源（对象 URL 与在途请求）；组件卸载时调用。 */
  disposePreview: () => void;
}

/** 把接口错误转成给用户看的原因。 */
function toMessage(error: unknown): string {
  if (error instanceof ProjectRequestError || error instanceof ApiNotReadyError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 判断错误是否是桌面端后端未就绪。 */
function isNotReady(error: unknown): boolean {
  return error instanceof ApiNotReadyError;
}

/** 取绝对路径最后一段作为项目目录显示名；没有可用段时原样返回。 */
function baseNameOf(absolutePath: string): string {
  const segments = absolutePath.split(/[\\/]/).filter((segment) => segment !== '');
  return segments[segments.length - 1] ?? absolutePath;
}

/** 把用户输入的项目根规范成覆盖值或 null；空白表示使用默认根。 */
function normalizeRootInput(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/** 把标签名加上当前语言的引号。 */
function quoteName(name: string): string {
  return t('tagManager.groupQuoted', { name });
}

/** 把多个标签名按当前语言连接。 */
function labelOfNames(names: readonly string[]): string {
  return names.map(quoteName).join(t('common.listSeparator'));
}

/**
 * 删除一个预设标签会波及的范围：它会被移出哪些快捷组，以及仍有多少文件带着同名标签。
 * 文件标签不受删除影响；这个数字用于在确认前说明仍有文件使用同名名称。
 */
export function deleteImpactOf(
  manifest: ProjectManifest,
  files: ReadonlyArray<{ tags: string[] }>,
  tagId: string,
): DeleteImpact {
  const tag = manifest.tags.find((item) => item.id === tagId);
  const key = tag === undefined ? '' : normalizeText(tag.name);
  return {
    groupNames: manifest.groups
      .filter((group) => group.tagIds.includes(tagId))
      .map((group) => group.name),
    fileCount:
      tag === undefined
        ? 0
        : files.filter((file) => file.tags.some((name) => normalizeText(name) === key)).length,
  };
}

/**
 * 按方向移动一位，或拖动到指定下标，返回完整组序。
 * 已经在两端、找不到该组或只有一个组时返回 null，表示没有可提交的顺序。
 */
export function movedGroupIds(
  groupIds: readonly string[],
  groupId: string,
  direction: MoveDirection | number,
): string[] | null {
  const index = groupIds.indexOf(groupId);
  if (index < 0) {
    return null;
  }
  const target = typeof direction === 'number' ? direction : direction === 'up' ? index - 1 : index + 1;
  if (!Number.isInteger(target) || target === index || target < 0 || target >= groupIds.length) {
    return null;
  }
  const next = [...groupIds];
  next.splice(index, 1);
  next.splice(target, 0, groupId);
  return next;
}

/** 按状态码把连接失败归类：桌面端未就绪与其它失败。 */
function phaseOfError(error: unknown): RealPhase {
  return isNotReady(error) ? 'not-ready' : 'failed';
}

/** 批量赋标结果汇总成一句话，按模式与文件区分完成、冲突与未处理。 */
function summarizeBatch(
  mode: AssignMode,
  targetLabel: string,
  results: BatchFileResult[],
): AssignOutcome {
  const completed = results.filter((item) => item.status === 'completed');
  const changedCount = completed.filter((item) => item.changed).length;
  const conflict = results.filter((item) => item.status === 'conflict');
  const unprocessed = results.filter((item) => item.status === 'unprocessed');
  const parts: string[] = [];
  if (mode === 'remove') {
    if (changedCount > 0) {
      parts.push(t('batchOutcome.removed', { count: changedCount, label: targetLabel, suffix: '' }));
    } else if (completed.length > 0) {
      parts.push(t('batchOutcome.allNoRemove', { total: completed.length, label: targetLabel }));
    }
  } else if (mode === 'replace') {
    if (changedCount > 0) {
      parts.push(t('batchOutcome.set', { count: changedCount, label: targetLabel, suffix: '' }));
    } else if (completed.length > 0) {
      parts.push(t('batchOutcome.noneChanged', { total: completed.length }));
    }
  } else if (changedCount > 0) {
    parts.push(t('batchOutcome.added', { count: changedCount, label: targetLabel, suffix: '' }));
  } else if (completed.length > 0) {
    parts.push(t('batchOutcome.allHad', { total: completed.length, label: targetLabel }));
  }
  if (conflict.length > 0) {
    parts.push(t('batchOutcome.conflicts', { count: conflict.length }));
  }
  if (unprocessed.length > 0) {
    const reason = unprocessed[0]?.message ?? t('batchOutcome.retryLater');
    parts.push(t('batchOutcome.unprocessed', { count: unprocessed.length, reason }));
  }
  return {
    ok: conflict.length === 0 && unprocessed.length === 0,
    message: parts.join(t('common.sentenceJoin')) || t('batchOutcome.none'),
  };
}

/** 创建真实项目模式的状态与操作。 */
export function useWorkspaceReal(): RealWorkspace {
  const phase = ref<RealPhase>('idle');
  const failure = ref('');
  const busy = ref(false);
  /** 当前选中的项目根覆盖；null 表示默认根。 */
  const selectedRoot = ref<string | null>(null);
  const manifest = ref<ProjectManifest | null>(null);
  const files = ref<PublicFile[]>([]);
  const spaces = ref<SpaceEntry[]>([]);
  const indexReady = ref(true);
  const candidates = ref<CandidatesResponse | null>(null);
  const initName = ref('');

  const queryText = ref('');
  /** 当前目录范围；默认根目录（空串），根目录含全部后代文件。 */
  const selectedSpace = ref<string | null>('');
  /** 是否只看没有任何标签的文件。 */
  const untagged = ref(false);
  const selectedIds = ref<string[]>([]);
  const activeFileId = ref<string | null>(null);
  const tagDraft = ref('');
  const feedback = ref<Feedback | null>(null);

  /** 当前已载入的结果行。 */
  const items = ref<ProjectQueryItem[]>([]);
  /** 满足条件的总数。 */
  const total = ref(0);
  /** 分页模式用偏移量，无限滚动用绑定当前排序的锚点。 */
  const options = ref<BrowsingState>({ ...DEFAULT_BROWSING_STATE });
  /** 下一页锚点。 */
  const nextAnchor = ref<SearchAnchor | null>(null);
  // 标签写入会使旧锚点失效。已编辑行可能不再命中，也可能因更新时间改变位置。
  const editedIds = new Set<string>();
  let anchorStale = false;

  function applyTagEdit(file: PublicFile): void {
    applyUpdatedFile(file);
    editedIds.add(file.fileId);
    anchorStale = true;
  }

  /** 当前查询条件树；`undefined` 表示文本解析失败，不发请求。 */
  const queryTree = ref<QueryNode | null | undefined>(null);
  /** 文本解析失败的原因。 */
  const parseError = ref<string | null>(null);

  const previewState = ref<PreviewState>({ kind: 'none' });
  /** 当前图片预览的对象 URL；切换、断开或卸载时必须释放。 */
  const previewObjectUrl = ref<string | null>(null);
  /** 当前在途的图片预览请求；切换文件或离开时中止。 */
  const previewAbort = ref<AbortController | null>(null);

  /** 释放当前图片预览占用的对象 URL。 */
  function revokePreviewUrl(): void {
    if (previewObjectUrl.value !== null) {
      URL.revokeObjectURL(previewObjectUrl.value);
      previewObjectUrl.value = null;
    }
  }

  /**
   * 会话代次：每次连接、断开、切换项目或切换模式都会加一。
   * 任何异步响应在回写状态前都必须核对自己发出时的代次；代次已变说明用户意图已经改变，
   * 该响应一律丢弃，不再覆盖当前界面。
   */
  let sessionEpoch = 0;
  /** 查询完成不能提前解除尚在传输的文件写入状态。 */
  const transferring = ref(false);
  /** 查询请求序号：同一会话里后发的查询会让先发的响应失效。 */
  let querySerial = 0;
  /** 键盘连续输入只发送末次有效查询。 */
  const QUERY_DELAY_MS = 250;
  let pendingText: string | undefined;
  let queryTimer: ReturnType<typeof setTimeout> | undefined;
  let queryAbort: AbortController | undefined;

  /** 清除定时与在途请求，同时防止已到达的响应覆盖新查询。 */
  function cancelQuery(): void {
    clearTimeout(queryTimer);
    queryTimer = undefined;
    pendingText = undefined;
    querySerial += 1;
    if (queryAbort) {
      queryAbort.abort();
      queryAbort = undefined;
      busy.value = false;
    }
  }

  /** 预览请求序号：同一文件后发的预览会让先发的响应失效。 */
  let previewSerial = 0;
  /** 文件写操作序号：同一会话里后发的写操作会让先发的写响应不再覆盖反馈或重跑查询。 */
  let fileMutationSerial = 0;

  /** 作废所有在途响应；`clear` 为真时同时清空已载入的数据。 */
  function invalidate(clear: boolean): void {
    sessionEpoch += 1;
    progress.value = null;
    transferring.value = false;
    cancelQuery();
    previewSerial += 1;
    busy.value = false;
    // 预览资源随会话一起回收：中止在途图片请求并释放对象 URL。
    previewAbort.value?.abort();
    previewAbort.value = null;
    revokePreviewUrl();
    if (!clear) {
      return;
    }
    manifest.value = null;
    files.value = [];
    spaces.value = [];
    items.value = [];
    total.value = 0;
    options.value.page = 1;
    nextAnchor.value = null;
    candidates.value = null;
    indexReady.value = true;
    selectedIds.value = [];
    activeFileId.value = null;
    previewState.value = { kind: 'none' };
    feedback.value = null;
  }

  const rows = computed<FileRowItem[]>(() =>
    items.value.map((item) => ({
      id: item.fileId,
      relativePath: item.relativePath,
      name: item.fileName,
      spaceText: spaceTextOf(item.directory, selectedSpace.value),
      sizeText: sizeTextOf(item.sizeBytes),
      updatedText: timeTextOf(item.updatedAt),
      thumbnailKey: thumbnailKeyOf(
        item.modifiedAt === null || item.sizeBytes === null
          ? undefined
          : { modifiedAt: item.modifiedAt, sizeBytes: item.sizeBytes },
        item.present,
      ),
      tags: fileTagsOf(item.tags),
      present: item.present,
      previewable: item.previewable,
    })),
  );

  const activeItem = computed(
    () => items.value.find((item) => item.fileId === activeFileId.value) ?? null,
  );

  const activeFile = computed<DetailFile | null>(() => {
    const item = activeItem.value;
    if (item === null) {
      return null;
    }
    const file = files.value.find((entry) => entry.fileId === item.fileId);
    if (file) {
      return toDetailFile(file, item.previewable);
    }
    return {
      id: item.fileId,
      relativePath: item.relativePath,
      name: item.fileName,
      space: item.directory,
      sizeText: sizeTextOf(item.sizeBytes),
      modifiedText: timeTextOf(item.modifiedAt),
      updatedText: timeTextOf(item.updatedAt),
      present: item.present,
      previewable: item.previewable,
    };
  });

  const activeFileTags = computed(() => {
    const file = files.value.find((entry) => entry.fileId === activeFileId.value);
    if (file !== undefined) {
      return fileTagsOf(file.tags);
    }
    const item = activeItem.value;
    return item === null ? [] : fileTagsOf(item.tags);
  });

  /** 拖放后选择可能跨页，不能只比较数量。 */
  const allVisibleSelected = computed(() => {
    const selected = new Set(selectedIds.value);
    return items.value.length > 0 && items.value.every((item) => selected.has(item.fileId));
  });

  /** 项目内全部文件携带的实际标签使用量，不依赖预设。 */
  const usedTags = computed<UsedTag[]>(() => usedTagsOf(files.value));

  const spaceTree = computed(() =>
    buildSpaceTree(
      spaces.value.map((space) => space.path),
      countFilesBySpace(files.value),
      rootSpaceText(),
    ),
  );

  const projectRoot = computed(() => selectedRoot.value);
  const projectPath = computed(() => selectedRoot.value ?? '');
  const projectName = computed(() => {
    if (manifest.value !== null) {
      return manifest.value.name;
    }
    if (selectedRoot.value !== null) {
      return baseNameOf(selectedRoot.value);
    }
    return phase.value === 'idle' ? t('real.notConnectedProject') : t('real.defaultProject');
  });

  /** 把接口返回的项目状态写进内存；未初始化时清空已载入的数据。 */
  function applyState(state: ProjectState): void {
    if (state.status === 'uninitialized') {
      phase.value = 'uninitialized';
      manifest.value = null;
      files.value = [];
      spaces.value = [];
      items.value = [];
      total.value = 0;
      nextAnchor.value = null;
      candidates.value = null;
      selectedIds.value = [];
      activeFileId.value = null;
      previewState.value = { kind: 'none' };
      return;
    }
    phase.value = 'ready';
    manifest.value = state.manifest;
    files.value = state.files;
    spaces.value = state.spaces;
    indexReady.value = state.indexReady;
  }

  /**
   * 把服务端返回的单个文件按修订号合并进已载入状态。
   * 修订号比本地旧的响应不覆盖文件与列表行；较新的文件同时刷新详情与列表行的路径、时间与标签顺序。
   */
  function applyUpdatedFile(file: PublicFile): void {
    const current = files.value.find((entry) => entry.fileId === file.fileId);
    if (current !== undefined) {
      if (file.revision < current.revision) {
        return;
      }
      files.value = files.value.map((entry) => (entry.fileId === file.fileId ? file : entry));
    }
    items.value = items.value.map((item) => {
      if (item.fileId !== file.fileId) {
        return item;
      }
      if (item.revision !== null && file.revision < item.revision) {
        return item;
      }
      return {
        ...item,
        relativePath: file.relativePath,
        fileName: fileNameOf(file.relativePath),
        directory: parentDirectoryOf(file.relativePath),
        updatedAt: file.updatedAt,
        revision: file.revision,
        sizeBytes: file.observation?.sizeBytes ?? null,
        modifiedAt: file.observation?.modifiedAt ?? null,
        present: file.present,
        tags: [...file.tags],
      };
    });
  }

  /** 合并写响应里的清单与索引可用状态；清单修订比本地旧时不回退。 */
  function applyWriteMeta(response: { manifest: ProjectManifest; indexReady: boolean }): void {
    if (manifest.value === null || response.manifest.revision >= manifest.value.revision) {
      manifest.value = response.manifest;
    }
    indexReady.value = response.indexReady;
  }

  /** 删除成功后从文件、当前结果与选择里移除该文件，并把详情收敛到仍可见的第一行。 */
  function applyDeletedFile(fileId: string): void {
    files.value = files.value.filter((entry) => entry.fileId !== fileId);
    items.value = items.value.filter((item) => item.fileId !== fileId);
    selectedIds.value = selectedIds.value.filter((id) => id !== fileId);
    if (activeFileId.value === fileId) {
      activeFileId.value = items.value[0]?.fileId ?? null;
    }
  }

  /**
   * 把一次查询响应写进列表。
   * 先核对会话代次与请求序号，再核对响应所属项目；任何一项不符都直接丢弃，
   * 不覆盖当前结果，也不清空当前失败原因。响应缺字段时保留上一次的结果。
   */
  function applyQueryPage(
    page: Awaited<ReturnType<typeof queryProject>>,
    append: boolean,
    epoch: number,
    serial: number,
  ): void {
    if (epoch !== sessionEpoch || serial !== querySerial) {
      return;
    }
    if (manifest.value !== null && page.projectId !== manifest.value.projectId) {
      return;
    }
    if (!Array.isArray(page.items)) {
      failure.value = t('real.queryMissingResults');
      return;
    }
    if (!append) editedIds.clear();
    anchorStale = false;
    items.value = append ? [...items.value, ...page.items] : page.items;
    if (!editedIds.size) total.value = typeof page.total === 'number' ? page.total : items.value.length;
    nextAnchor.value = page.nextAnchor ?? null;
    failure.value = '';
  }

  /**
   * 后端已断开：作废所有在途响应，清空已载入的数据，并进入未就绪阶段。
   * 断开后不再保留任何旧项目数据，也不会有旧请求继续向新会话发后续操作。
   */
  function markDisconnected(reason: string): void {
    invalidate(true);
    phase.value = 'not-ready';
    failure.value = reason;
  }

  /** 记录一次操作失败；桌面端未就绪时按断开处理。 */
  function reportFailure(error: unknown, epoch: number): void {
    if (epoch !== sessionEpoch) {
      return;
    }
    if (isNotReady(error)) {
      markDisconnected(toMessage(error));
      return;
    }
    feedback.value = { ok: false, message: toMessage(error) };
  }

  /**
   * 执行查询；文本解析失败时不发请求，列表保留上一次的结果。
   * 发出时记下会话代次与请求序号，响应回来先核对再回写。
   */
  async function runQuery(append = false, revealIds?: readonly string[]): Promise<void> {
    if (append && queryTimer !== undefined) return;
    cancelQuery();
    if (manifest.value === null || queryTree.value === undefined) {
      return;
    }
    const epoch = sessionEpoch;
    const controller = new AbortController();
    queryAbort = controller;
    const serial = querySerial;
    busy.value = true;
    try {
      const request = {
        query: queryTree.value,
        // 空串是根目录（含全部后代文件）；null 时省略，不限制目录。
        space: selectedSpace.value ?? undefined,
        ...(untagged.value ? { untagged: true } : {}),
        limit: options.value.pageSize,
        sortBy: options.value.sortBy,
        sortOrder: options.value.sortOrder,
      };
      // 续读时从未编辑行数开始，避免跳过因前面文件退出筛选而前移的结果。
      const resumeOffset = append && anchorStale
        ? items.value.filter((item) => !editedIds.has(item.fileId)).length
        : undefined;
      let page = await queryProject(selectedRoot.value, {
        ...request,
        offset: options.value.mode === 'pages' ? (options.value.page - 1) * options.value.pageSize : resumeOffset,
        anchor: append && !anchorStale && nextAnchor.value !== null ? nextAnchor.value : undefined,
      }, controller.signal);
      if (serial !== querySerial || epoch !== sessionEpoch) return;
      if (append && editedIds.size) {
        const loaded = new Set(items.value.map((item) => item.fileId));
        // 重叠页与按更新时间移到后面的已编辑行都不能重复追加。
        while (true) {
          page = { ...page, items: page.items.filter((item) => !loaded.has(item.fileId)) };
          if (page.items.length || !page.nextAnchor || page.projectId !== manifest.value?.projectId) break;
          page = await queryProject(selectedRoot.value, { ...request, anchor: page.nextAnchor }, controller.signal);
          if (serial !== querySerial || epoch !== sessionEpoch) return;
        }
      }
      // 定位期间暂存中间页，避免每次翻页都切换详情和选择。
      if (revealIds?.length) {
        const paged = options.value.mode === 'pages';
        const preceding: typeof page.items = [];
        let number = 1;
        // 分页定位首项，无限滚动则读到全部目标出现。
        const pending = new Set(paged ? revealIds.slice(0, 1) : revealIds);
        while (page.nextAnchor && page.items.length) {
          for (const item of page.items) pending.delete(item.fileId);
          if (!pending.size) break;
          if (page.projectId !== manifest.value?.projectId) return;
          if (!paged) preceding.push(...page.items);
          page = await queryProject(selectedRoot.value, {
            ...request,
            anchor: page.nextAnchor,
          }, controller.signal);
          if (serial !== querySerial || epoch !== sessionEpoch) return;
          number++;
        }
        if (paged) options.value.page = number;
        else page = { ...page, items: preceding.concat(page.items) };
      }
      // 写入后最后一页可能已空，自动回到仍有数据的最后一页。
      const last = Math.max(1, Math.ceil(page.total / options.value.pageSize));
      if (options.value.mode === 'pages' && options.value.page > last) {
        options.value.page = last;
        await runQuery();
        return;
      }
      applyQueryPage(page, append, epoch, serial);
      if (revealIds?.length && page.projectId === manifest.value?.projectId) {
        const visible = new Set(items.value.map((item) => item.fileId));
        selectedIds.value = revealIds.filter((id) => visible.has(id));
        activeFileId.value = selectedIds.value[0] ?? items.value[0]?.fileId ?? null;
      }
    } catch (error) {
      if (epoch !== sessionEpoch || serial !== querySerial) {
        return;
      }
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return;
      }
      failure.value = toMessage(error);
      feedback.value = { ok: false, message: failure.value };
      if (append) nextAnchor.value = null;
    } finally {
      if (epoch === sessionEpoch && serial === querySerial) {
        queryAbort = undefined;
        busy.value = false;
      }
    }
  }

  /** 解析查询文本；失败时记录原因，查询不发请求、列表保留上一次的结果。 */
  function parseQueryText(text: string): void {
    try {
      queryTree.value = parseQuery(text);
      parseError.value = null;
    } catch (error) {
      queryTree.value = undefined;
      parseError.value = toMessage(error);
    }
  }

  // 跨目录定位时统一更新三个筛选项，只发一次定位查询。
  let resettingFilters = false;
  watch(queryText, (text) => {
    if (resettingFilters) return;
    options.value.page = 1;
    const delay = pendingText === text && text.length > 0;
    cancelQuery();
    parseQueryText(text);
    nextAnchor.value = null;
    if (delay && queryTree.value !== undefined) {
      queryTimer = setTimeout(() => void runQuery(), QUERY_DELAY_MS);
    } else {
      void runQuery();
    }
  });

  /** 仅从详情进入目录时续读至目标，普通切换仍从第一页开始。 */
  let revealId: string | undefined;
  watch(selectedSpace, () => {
    if (resettingFilters) return;
    options.value.page = 1;
    void runQuery(false, revealId ? [revealId] : undefined);
    revealId = undefined;
  });

  watch(untagged, () => {
    if (resettingFilters) return;
    options.value.page = 1;
    void runQuery();
  });

  /** 结果变化后，把选择与详情收敛到当前结果。 */
  watch(
    () => items.value,
    (list) => {
      const current = list ?? [];
      const visible = new Set(current.map((item) => item.fileId));
      selectedIds.value = selectedIds.value.filter((id) => visible.has(id));
      if (activeFileId.value === null || !visible.has(activeFileId.value)) {
        activeFileId.value = current[0]?.fileId ?? null;
      }
    },
  );

  /**
   * 载入受限纯文本预览。
   * 响应回来时必须同时满足：会话代次未变、这是最新一次预览请求、详情仍停在该文件；
   * 否则丢弃，不覆盖当前详情里的预览。
   */
  async function loadPreview(fileId: string, epoch: number, serial: number): Promise<void> {
    try {
      const result = await fetchPreview(selectedRoot.value, fileId);
      if (epoch !== sessionEpoch || serial !== previewSerial || activeFileId.value !== fileId) {
        return;
      }
      previewState.value = { kind: 'ready', text: result.text, truncated: result.truncated };
    } catch (error) {
      if (epoch !== sessionEpoch || serial !== previewSerial || activeFileId.value !== fileId) {
        return;
      }
      previewState.value = { kind: 'failed', message: toMessage(error) };
    }
  }

  /**
   * 载入受限图片预览。
   * 请求带头部项目标识、取回二进制、核对类型后才生成对象 URL；
   * 生成前先释放上一个对象 URL，响应作废时同样释放刚生成的 URL，避免泄漏。
   */
  async function loadImagePreview(fileId: string, epoch: number, serial: number): Promise<void> {
    const controller = new AbortController();
    previewAbort.value = controller;
    let createdUrl: string | null = null;
    try {
      const result = await fetchImagePreview(selectedRoot.value, fileId, controller.signal);
      if (epoch !== sessionEpoch || serial !== previewSerial || activeFileId.value !== fileId) {
        return;
      }
      createdUrl = URL.createObjectURL(result.blob);
      previewObjectUrl.value = createdUrl;
      previewState.value = { kind: 'image', objectUrl: createdUrl, mimeType: result.mimeType };
    } catch (error) {
      if (createdUrl !== null && previewObjectUrl.value !== createdUrl) {
        // 状态已被新一轮预览接管：刚生成的对象 URL 没有人用，立即释放。
        URL.revokeObjectURL(createdUrl);
      }
      if (error instanceof PreviewCancelledError) {
        // 用户已切走或离开：当前预览由新一轮请求负责，这里不写状态。
        return;
      }
      if (epoch !== sessionEpoch || serial !== previewSerial || activeFileId.value !== fileId) {
        return;
      }
      previewState.value = { kind: 'failed', message: toMessage(error) };
    } finally {
      if (previewAbort.value === controller) {
        previewAbort.value = null;
      }
    }
  }

  /** 详情切到新文件、或当前页结果刷新后载入预览。 */
  watch(
    [activeFileId, activeItem],
    ([fileId]) => {
      // 无论是否发起请求，都先作废上一轮预览：取消旧请求、释放旧对象 URL，
      // 否则它的迟到响应会盖住这一次的结果并泄漏资源。
      previewSerial += 1;
      const serial = previewSerial;
      const epoch = sessionEpoch;
      previewAbort.value?.abort();
      previewAbort.value = null;
      revokePreviewUrl();
      if (fileId === null) {
        previewState.value = { kind: 'none' };
        return;
      }
      const item = items.value.find((entry) => entry.fileId === fileId);
      if (item === undefined || !item.previewable) {
        previewState.value = {
          kind: 'failed',
          message: t('real.previewUnavailable'),
        };
        return;
      }
      previewState.value = { kind: 'loading' };
      if (isImageFileName(item.fileName)) {
        void loadImagePreview(fileId, epoch, serial);
      } else {
        void loadPreview(fileId, epoch, serial);
      }
    },
    { immediate: true },
  );

  /**
   * 打开一个项目根并读取项目状态，返回会话结束时所处的代次。
   * 切换到不同根时先清空旧项目数据；同一根重新载入时保留旧数据直到新状态到达。
   * 新会话开始时作废旧会话的全部在途响应（它们的回写与后续操作一律失效）。
   */
  async function openRoot(nextRoot: string | null): Promise<number> {
    const rootChanged = nextRoot !== selectedRoot.value;
    if (rootChanged) {
      initName.value = nextRoot ? baseNameOf(nextRoot) : '';
      // 切换项目根时清空旧项目的筛选条件，避免把上一个项目的查询带到新项目。
      queryText.value = '';
      selectedSpace.value = '';
      untagged.value = false;
    }
    invalidate(rootChanged);
    selectedRoot.value = nextRoot;
    const epoch = sessionEpoch;
    phase.value = 'loading';
    failure.value = '';
    busy.value = true;
    try {
      const state = await fetchProjectState(nextRoot);
      if (epoch !== sessionEpoch) {
        return sessionEpoch;
      }
      applyState(state);
      if (state.status === 'ready') {
        parseQueryText(queryText.value);
        await runQuery();
      }
    } catch (error) {
      if (epoch !== sessionEpoch) {
        return sessionEpoch;
      }
      phase.value = phaseOfError(error);
      failure.value = toMessage(error);
      if (isNotReady(error)) {
        // 断开：已载入的数据都不保留。
        invalidate(true);
        phase.value = 'not-ready';
      }
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
    return sessionEpoch;
  }

  /** 打开项目并读取状态；不传或传空表示使用默认项目根。 */
  async function connect(projectRootInput?: string | null): Promise<void> {
    await openRoot(normalizeRootInput(projectRootInput));
  }

  /** 重新读取当前项目状态；沿用当前项目根。 */
  async function reload(): Promise<void> {
    await openRoot(selectedRoot.value);
  }

  /** 断开当前项目并清空已载入的数据，回到未连接阶段。 */
  function close(): void {
    invalidate(true);
    selectedRoot.value = null;
    queryText.value = '';
    selectedSpace.value = '';
    untagged.value = false;
    phase.value = 'idle';
    failure.value = '';
    initName.value = '';
  }

  /** 显式初始化空项目。 */
  async function initialize(): Promise<void> {
    const name = initName.value.trim();
    if (name === '') {
      feedback.value = { ok: false, message: t('real.displayNameRequired') };
      return;
    }
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await initializeProject(selectedRoot.value, name);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: t('real.initialized', { name }) };
      parseQueryText(queryText.value);
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 只保留一个轮询请求。用户在任务入队前按下终止时，重试至服务端确认。 */
  const progress = ref<MaintenanceProgress | null>(null);
  const POLL_INTERVAL_MS = 400;
  let stopMaintenanceRequest: (() => void) | undefined;

  /** 不在客户端中断写请求，以便收到最终落盘状态。 */
  function stopMaintenance(): void {
    stopMaintenanceRequest?.();
  }

  /** 主请求决定最终结果，进度请求短暂失败时继续轮询。 */
  async function trackMaintenance<T>(run: (id: string) => Promise<T>): Promise<T> {
    const id = crypto.randomUUID();
    const root = selectedRoot.value;
    const epoch = sessionEpoch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let stopConfirmed = false;
    let polling = false;
    let finished = false;
    feedback.value = null;
    progress.value = { phase: 'queued', done: 0, total: 0, stopping: false };
    const poll = async () => {
      if (finished || polling || epoch !== sessionEpoch) return;
      polling = true;
      try {
        const result = await maintenanceProgress(root, id, stopped && !stopConfirmed);
        if (!finished && epoch === sessionEpoch && result.progress) {
          stopConfirmed = result.progress.stopping;
          progress.value = { ...result.progress, stopping: stopped || result.progress.stopping };
        }
      } catch {
        // 轮询失败不代表主请求失败。
      } finally {
        polling = false;
        if (!finished && epoch === sessionEpoch) timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    };
    stopMaintenanceRequest = () => {
      if (!progress.value || progress.value.phase === 'indexing') return;
      stopped = true;
      progress.value.stopping = true;
      clearTimeout(timer);
      void poll();
    };
    timer = setTimeout(poll, POLL_INTERVAL_MS);
    try {
      return await run(id);
    } finally {
      finished = true;
      clearTimeout(timer);
      if (epoch === sessionEpoch) {
        progress.value = null;
        stopMaintenanceRequest = undefined;
      }
    }
  }

  /** 重新扫描原件并同步索引。 */
  async function refresh(): Promise<void> {
    if (progress.value) return;
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await trackMaintenance((id) => refreshProject(selectedRoot.value, id));
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: t('real.rescanned') };
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 列出未纳管原件与缺失文件。 */
  async function loadCandidates(): Promise<void> {
    if (progress.value) return;
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const result = await trackMaintenance((id) => fetchCandidates(selectedRoot.value, id));
      if (epoch !== sessionEpoch) {
        return;
      }
      candidates.value = result;
      indexReady.value = result.indexReady;
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 批量纳入后保留未勾选的候选，方便继续操作。 */
  async function adopt(relativePath: string | string[]): Promise<void> {
    if (progress.value) return;
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const result = Array.isArray(relativePath)
        ? await trackMaintenance((id) => adoptFiles(selectedRoot.value, relativePath, id))
        : await adoptFile(selectedRoot.value, relativePath);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(result.state);
      if (Array.isArray(relativePath)) {
        // 以服务端最终状态为准，终止后保留未写入项供再次提交。
        const managed = new Set(result.state.files.map((file) => file.relativePath));
        const count = relativePath.filter((path) => managed.has(path)).length;
        if (candidates.value) {
          candidates.value.newPaths = candidates.value.newPaths.filter((path) => !managed.has(path));
        }
        feedback.value = { ok: true, message: count === relativePath.length
          ? t('real.adoptedMany', { count })
          : t('maint.stopped', { count, total: relativePath.length }) };
      } else {
        candidates.value = null;
        feedback.value = { ok: true, message: t('real.adoptedOne', { path: relativePath }) };
      }
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 只修改目标文件的备注，保留同一时刻其他文件的选择。 */
  async function saveNote(id: string, note: string): Promise<boolean> {
    const file = files.value.find((entry) => entry.fileId === id);
    if (!file || busy.value) return false;
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const response = await updateNote(selectedRoot.value, file, note);
      if (epoch !== sessionEpoch) return false;
      files.value = files.value.map((entry) => entry.fileId === id ? response.file : entry);
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      feedback.value = { ok: true, message: note ? t('common.noteSaved') : t('common.noteCleared') };
      await runQuery();
      return epoch === sessionEpoch;
    } catch (error) {
      reportFailure(error, epoch);
      return false;
    } finally {
      if (epoch === sessionEpoch) busy.value = false;
    }
  }

  /** 用系统默认程序打开原件；与当前会话解耦，迟到的失败不覆盖已切换的界面。 */
  async function openFile(fileId: string): Promise<boolean> {
    const epoch = sessionEpoch;
    try {
      await openFileWithSystem(selectedRoot.value, fileId);
      if (epoch !== sessionEpoch) return false;
      feedback.value = { ok: true, message: t('real.openedWithSystem') };
      return true;
    } catch (error) {
      if (epoch !== sessionEpoch) return false;
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return false;
      }
      feedback.value = { ok: false, message: toMessage(error) };
      return false;
    }
  }

  /** 从服务端返回的真实目录树更新目录，不能只在界面插入临时节点。 */
  async function addSpace(path: string): Promise<boolean> {
    const epoch = sessionEpoch;
    if (busy.value) return false;
    busy.value = true;
    try {
      const state = await createSpace(selectedRoot.value, path);
      if (epoch !== sessionEpoch) return false;
      applyState(state);
      feedback.value = { ok: true, message: t('real.folderCreated', { path }) };
      selectedSpace.value = path;
      return true;
    } catch (error) {
      reportFailure(error, epoch);
      return false;
    } finally {
      if (epoch === sessionEpoch) busy.value = false;
    }
  }

  /** 重建索引。 */
  async function rebuild(): Promise<void> {
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await rebuildIndex(selectedRoot.value);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: t('real.indexRebuilt') };
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /**
   * 执行一次文件写操作（改名、删除或标签重排）并把结果写回状态；成功返回 true。
   *
   * 发出时记下会话代次、项目标识与写操作序号：
   * - 会话已变（断开、换项目、切换模式）或响应属于别的项目：整块丢弃；
   * - 同一会话里已被更晚的写操作取代：只按修订号合并较新的文件状态，不覆盖反馈、不重跑查询；
   * - 409 修订冲突：以服务端为准重新载入最新状态，原操作不写回旧数据。
   */
  async function runFileMutation<T extends { manifest: ProjectManifest; indexReady: boolean }>(
    request: () => Promise<T>,
    apply: (response: T) => string | null,
    refreshList = true,
  ): Promise<boolean> {
    const projectId = manifest.value?.projectId;
    const epoch = sessionEpoch;
    fileMutationSerial += 1;
    const serial = fileMutationSerial;
    busy.value = true;
    try {
      const response = await request();
      if (epoch !== sessionEpoch) {
        return false;
      }
      if (projectId !== undefined && response.manifest.projectId !== projectId) {
        return false;
      }
      if (serial !== fileMutationSerial) {
        // 已被更晚的写操作取代：不覆盖清单元数据中的索引状态与反馈，只合并较新的文件。
        if (manifest.value === null || response.manifest.revision > manifest.value.revision) {
          manifest.value = response.manifest;
        }
        apply(response);
        return true;
      }
      applyWriteMeta(response);
      const message = apply(response);
      if (message !== null) {
        feedback.value = { ok: true, message };
      }
      if (refreshList) await runQuery();
      return epoch === sessionEpoch;
    } catch (error) {
      if (epoch !== sessionEpoch || serial !== fileMutationSerial) {
        return false;
      }
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return false;
      }
      if (error instanceof ProjectRequestError && error.statusCode === HTTP_CONFLICT) {
        const afterReload = await openRoot(selectedRoot.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        const tail = indexReady.value
          ? t('real.reloadedLatest')
          : t('real.reloadedRebuild');
        feedback.value = { ok: false, message: t('real.reloadedTail', { error: error.message, tail }) };
        return false;
      }
      feedback.value = { ok: false, message: toMessage(error) };
      return false;
    } finally {
      if (epoch === sessionEpoch && serial === fileMutationSerial) {
        busy.value = false;
      }
    }
  }

  /** 图片检索和拖放共用跨页定位，迟到的响应不能改变新会话的选择。 */
  async function locateFiles(directory: string, ids: string[]): Promise<boolean> {
    const epoch = sessionEpoch;
    resettingFilters = true;
    queryText.value = '';
    parseQueryText('');
    untagged.value = false;
    selectedSpace.value = directory;
    options.value.page = 1;
    await nextTick();
    resettingFilters = false;
    if (epoch !== sessionEpoch) return false;
    const locating = runQuery(false, ids);
    const serial = querySerial;
    await locating;
    return epoch === sessionEpoch && serial === querySerial && !failure.value &&
      activeFileId.value === ids[0] && selectedIds.value.includes(ids[0]);
  }

  /** 逐个处理文件，保留成功项并汇总失败；离开项目立即停止发送后续请求。 */
  const transferFiles: RealWorkspace['transferFiles'] = async (payload, directory) => {
    if (transferring.value || busy.value || !manifest.value || progress.value) return;
    const epoch = sessionEpoch;
    const root = selectedRoot.value;
    const projectId = manifest.value.projectId;
    const byId = new Map(files.value.map((file) => [file.fileId, file]));
    const sources = 'files' in payload ? payload.files : payload.ids.map((id) => byId.get(id));
    const completed: PublicFile[] = [];
    let reason = '';
    cancelQuery();
    transferring.value = true;
    try {
      for (const [index, source] of sources.entries()) {
        if (!source || !indexReady.value) {
          reason ||= t(!source ? 'common.fileMissing' : 'real.indexUnavailableRetry');
          continue;
        }
        feedback.value = { ok: true, message: t('real.transferring', {
          current: index + 1, total: sources.length,
        }) };
        try {
          const response = 'fileId' in source
            ? await moveFile(root, directory, source)
            : await uploadFile(root, directory, source);
          if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) return;
          applyWriteMeta(response);
          completed.push(response.file);
        } catch (error) {
          if (epoch !== sessionEpoch) return;
          if (isNotReady(error)) {
            markDisconnected(toMessage(error));
            return;
          }
          reason ||= toMessage(error);
        }
      }
      if (!sources.length) reason = t('real.dropFilesOnly');
      if (!indexReady.value) reason = t('real.indexUnavailableRetry');
      feedback.value = {
        ok: !reason,
        message: reason ? t('real.transferFailed', {
          count: completed.length, skipped: sources.length - completed.length, reason,
        }) : t('real.transferred', { count: completed.length }),
      };
      if (!completed.length) return;
      const merged = new Map(files.value.map((file) => [file.fileId, file]));
      for (const file of completed) merged.set(file.fileId, file);
      files.value = [...merged.values()];
      candidates.value = null;
      if (!indexReady.value) return;
      const ids = completed.map((file) => file.fileId);
      if (await locateFiles(directory, ids) && epoch === sessionEpoch) {
        // 分页时首项所在页可能只包含部分成功项，仍允许对整批继续赋标。
        selectedIds.value = ids;
        return ids[0];
      }
    } finally {
      if (epoch === sessionEpoch) transferring.value = false;
    }
  };

  /** 重命名文件原件；只改名称不换目录，成功返回 true。 */
  async function renameFile(fileId: string, name: string): Promise<boolean> {
    const file = files.value.find((entry) => entry.fileId === fileId);
    if (file === undefined) {
      feedback.value = { ok: false, message: t('common.fileMissing') };
      return false;
    }
    const trimmed = name.trim();
    if (trimmed === '') {
      feedback.value = { ok: false, message: t('common.fileNameEmpty') };
      return false;
    }
    const oldName = fileNameOf(file.relativePath);
    return runFileMutation(
      () =>
        requestRenameFile(selectedRoot.value, fileId, {
          name: trimmed,
          expectedRevision: file.revision,
        }),
      (response) => {
        if (response.file !== undefined) {
          applyUpdatedFile(response.file);
        }
        if (!response.changed) {
          return t('common.fileNameUnchanged');
        }
        return t('common.renamed', {
          oldName,
          newName: fileNameOf(response.file?.relativePath ?? trimmed),
        });
      },
    );
  }

  /** 永久删除文件原件与元数据；成功返回 true。 */
  async function deleteFile(fileId: string): Promise<boolean> {
    const file = files.value.find((entry) => entry.fileId === fileId);
    if (file === undefined) {
      feedback.value = { ok: false, message: t('common.fileMissing') };
      return false;
    }
    const name = fileNameOf(file.relativePath);
    return runFileMutation(
      () =>
        requestDeleteFile(selectedRoot.value, fileId, {
          expectedRevision: file.revision,
        }),
      (response) => {
        applyDeletedFile(response.fileId);
        return t('common.deleted', { name });
      },
    );
  }

  /** 按给定顺序保存文件标签；`tags` 必须恰好是当前标签集合的排列，成功返回 true。 */
  async function reorderTags(fileId: string, tags: string[]): Promise<boolean> {
    const file = files.value.find((entry) => entry.fileId === fileId);
    if (file === undefined) {
      feedback.value = { ok: false, message: t('common.fileMissing') };
      return false;
    }
    if (!isTagPermutation(file.tags, tags)) {
      feedback.value = { ok: false, message: t('common.tagOrderMismatch') };
      return false;
    }
    return runFileMutation(
      () =>
        requestReorderFileTags(selectedRoot.value, fileId, {
          tags: [...tags],
          expectedRevision: file.revision,
        }),
      (response) => {
        if (response.file !== undefined) {
          applyTagEdit(response.file);
        }
        return response.changed ? t('common.tagOrderSaved') : t('common.tagOrderUnchanged');
      },
      false,
    );
  }

  /** 原件缺失的文件，按清单顺序；重新绑定只能从这些文件里选。 */
  const missingFiles = computed<MissingFile[]>(() =>
    files.value
      .filter((file) => !file.present)
      .map((file) => ({
        fileId: file.fileId,
        relativePath: file.relativePath,
        revision: file.revision,
      })),
  );

  /** 已扫描出的未纳管原件路径；没有扫描过时为空数组。 */
  const rebindCandidates = computed<string[]>(() => candidates.value?.newPaths ?? []);

  /**
   * 把一个缺失原件的文件重新绑定到用户选定的未纳管原件；成功返回 true。
   *
   * 只在用户明确指定「哪个缺失文件」和「哪个新路径」时发请求，不做任何自动匹配或自动绑定。
   * 目标路径必须来自已扫描的候选，文件必须确实缺失，否则只在本地给出提示。
   * 修订冲突（409）时以服务端为准重新载入，并作废候选，要求用户重新扫描后再选；
   * 会话代次已变（断开、换项目、切换模式）时结果一律丢弃，不回写状态。
   */
  async function rebind(fileId: string, relativePath: string): Promise<boolean> {
    const file = files.value.find((item) => item.fileId === fileId);
    if (file === undefined) {
      feedback.value = { ok: false, message: t('common.fileMissing') };
      return false;
    }
    if (file.present) {
      feedback.value = { ok: false, message: t('real.rebindSamePlace') };
      return false;
    }
    if (!rebindCandidates.value.includes(relativePath)) {
      feedback.value = { ok: false, message: t('real.rebindChoose') };
      return false;
    }
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await rebindFile(selectedRoot.value, {
        fileId,
        relativePath,
        expectedRevision: file.revision,
        confirm: true,
      });
      if (epoch !== sessionEpoch) {
        return false;
      }
      applyState(state);
      // 候选随绑定结果失效：路径已被占用，再选只会撞上冲突。
      candidates.value = null;
      feedback.value = {
        ok: true,
        message: t('real.rebindDone', { oldPath: file.relativePath, newPath: relativePath }),
      };
      await runQuery();
      return true;
    } catch (error) {
      if (epoch !== sessionEpoch) {
        return false;
      }
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return false;
      }
      if (error instanceof ProjectRequestError && error.statusCode === HTTP_CONFLICT) {
        // 冲突后以服务端为准重新载入；候选同时作废，避免继续用已过期的路径重试。
        candidates.value = null;
        const afterReload = await openRoot(selectedRoot.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        // 索引不可用也会以 409 返回：这时先重建索引，再重新扫描候选。
        const tail = indexReady.value
          ? t('real.rescanBeforeRebind')
          : t('real.indexUnavailableRetry');
        feedback.value = {
          ok: false,
          message: t('real.reloadedTail', { error: error.message, tail }),
        };
        return false;
      }
      feedback.value = { ok: false, message: toMessage(error) };
      return false;
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /**
   * 发一次批量赋标并把结果写回状态。
   * 发出时记下会话代次与清单修订：代次已变（断开、换项目、切换模式）时结果一律丢弃，
   * 不再回写清单、文件或反馈；修订号已变说明期间另有写入，交给服务端冲突分支处理。
   */
  async function runBatch(
    target: BatchTarget,
    mode: AssignMode,
    targetLabel: string,
    fileIds: string[],
  ): Promise<boolean> {
    if (manifest.value === null) {
      return false;
    }
    if (fileIds.length === 0) {
      feedback.value = { ok: false, message: noTargetMessage() };
      return false;
    }
    const revisionById = new Map(files.value.map((file) => [file.fileId, file.revision]));
    const targets = fileIds
      .map((fileId) => ({ fileId, expectedFileRevision: revisionById.get(fileId) }))
      .filter(
        (entry): entry is { fileId: string; expectedFileRevision: number } =>
          entry.expectedFileRevision !== undefined,
      );
    if (targets.length === 0) {
      feedback.value = { ok: false, message: t('real.selectedGone') };
      return false;
    }
    const epoch = sessionEpoch;
    const projectId = manifest.value.projectId;
    busy.value = true;
    try {
      const response = await assignBatch(selectedRoot.value, {
        mode,
        expectedManifestRevision: manifest.value.revision,
        target,
        files: targets,
      });
      if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) {
        return false;
      }
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      const updated = new Map(
        response.results
          .filter((item) => item.file !== undefined)
          .map((item) => [item.fileId, item.file as PublicFile]),
      );
      for (const file of updated.values()) {
        applyTagEdit(file);
      }
      feedback.value = summarizeBatch(mode, targetLabel, response.results);
      if (response.results.some((item) => item.status === 'conflict')) {
        // 有文件版本已变：以服务端为准重新对齐，再让用户重试。
        const afterReload = await openRoot(selectedRoot.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        const reason = response.results[0]?.message ?? t('real.versionChanged');
        feedback.value = { ok: false, message: t('real.reloadedAfterBatch', { reason }) };
        return false;
      }
      return feedback.value?.ok ?? true;
    } catch (error) {
      reportFailure(error, epoch);
      return false;
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 找当前清单里的预设；不存在时给出提示。 */
  function presetNameOf(tagId: string): string | null {
    const tag = manifest.value === null ? undefined : presetTagsOf(manifest.value).find((item) => item.id === tagId);
    if (tag === undefined) {
      feedback.value = { ok: false, message: t('common.tagMissing') };
      return null;
    }
    return tag.name;
  }

  /** 取快捷组里的预设名称，按组内顺序；不存在或为空时给出提示。 */
  function groupNamesOf(groupId: string): { name: string; names: string[] } | null {
    const entry = manifest.value === null ? undefined : groupsOf(manifest.value).find((item) => item.group.id === groupId);
    if (entry === undefined) {
      feedback.value = { ok: false, message: t('common.groupMissing') };
      return null;
    }
    const names = entry.tags.map((tag) => tag.name);
    if (names.length === 0) {
      feedback.value = { ok: false, message: t('common.groupNoTags', { name: entry.group.name }) };
      return null;
    }
    return { name: entry.group.name, names };
  }

  /**
   * 按名称批量修改文件的标签（追加、移除或替换），不创建、不改名预设。
   * 默认作用于选中的文件；显式传入文件标识时只改这些文件。
   */
  async function applyNames(
    names: string[],
    mode: AssignMode = 'append',
    fileIds?: string[],
  ): Promise<boolean> {
    if (names.some((name) => sanitizeTagName(name) === null)) {
      feedback.value = { ok: false, message: t('common.tagNameInvalid') };
      return false;
    }
    if (mode !== 'replace' && names.length === 0) {
      feedback.value = { ok: false, message: t('common.tagNameEmpty') };
      return false;
    }
    const cleaned = cleanNames(names, mode);
    if (cleaned === null) {
      feedback.value = { ok: false, message: t('common.tagNameEmpty') };
      return false;
    }
    const label = cleaned.length > 0 ? labelOfNames(cleaned) : emptyTagLabel();
    return runBatch({ kind: 'names', names: cleaned }, mode, label, fileIds ?? selectedIds.value);
  }

  /** 从指定文件移除一个标签名，走单文件标签接口。 */
  async function removeTagForFile(fileId: string, name: string): Promise<void> {
    const current = manifest.value;
    const file = files.value.find((item) => item.fileId === fileId);
    if (current === null || file === undefined) {
      return;
    }
    const trimmed = sanitizeTagName(name);
    if (trimmed === null) {
      feedback.value = { ok: false, message: t('common.tagNameEmpty') };
      return;
    }
    const epoch = sessionEpoch;
    const projectId = current.projectId;
    busy.value = true;
    try {
      const response = await removeFileTags(selectedRoot.value, fileId, {
        tags: [trimmed],
        expectedManifestRevision: current.revision,
        expectedFileRevision: file.revision,
      });
      if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) {
        return;
      }
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      applyTagEdit(response.file);
      feedback.value = {
        ok: true,
        message: response.changed
          ? t('real.removedTag', { name: trimmed })
          : t('real.tagNotOnFile', { name: trimmed }),
      };
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /**
   * 发一次词典写入并把结果写回状态；成功返回 true。
   * 清单或名称冲突（409）时以服务端为准重新载入，再让用户决定是否重试；
   * 桌面端未就绪时切到未就绪阶段。写入后重跑查询，让列表与新的预设集合一致。
   *
   * 发出时记下会话代次与项目标识：代次已变（断开、换项目、切换模式）或响应属于别的项目时
   * 一律丢弃，不回写清单、不重跑查询，也不再发后续请求。
   */
  async function runLexicon(
    request: (projectRoot: string | null, expectedRevision: number) => Promise<LexiconMutationResponse>,
    describe: (response: LexiconMutationResponse) => string,
  ): Promise<boolean> {
    const current = manifest.value;
    if (current === null) {
      feedback.value = { ok: false, message: t('real.projectNotLoaded') };
      return false;
    }
    const epoch = sessionEpoch;
    const projectId = current.projectId;
    busy.value = true;
    try {
      const response = await request(selectedRoot.value, current.revision);
      if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) {
        return false;
      }
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      feedback.value = { ok: true, message: describe(response) };
      await runQuery();
      return true;
    } catch (error) {
      if (epoch !== sessionEpoch) {
        return false;
      }
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return false;
      }
      if (error instanceof ProjectRequestError && error.statusCode === HTTP_CONFLICT) {
        // 冲突后以服务端为准重新载入；重载本身会开启新代次，
        // 因此按「重载后仍属同一会话」判断，而不是按发起时的代次。
        const afterReload = await openRoot(selectedRoot.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        feedback.value = { ok: false, message: t('real.reloadedList', { error: error.message }) };
        return false;
      }
      feedback.value = { ok: false, message: toMessage(error) };
      return false;
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 名称为空时给出提示，不发请求。 */
  function requireName(name: string, label: string): string | null {
    const trimmed = name.trim();
    if (trimmed === '') {
      feedback.value = { ok: false, message: t('real.nameRequired', { label }) };
      return null;
    }
    return trimmed;
  }

  /** 每个预设标签标识对应的同名文件数；文件标签独立统计，删除预设不影响它们。 */
  const tagFileCounts = computed<Record<string, number>>(() => {
    const current = manifest.value;
    const counts: Record<string, number> = {};
    if (current === null) {
      return counts;
    }
    for (const entry of tagCountsOf(current, usedTags.value)) {
      counts[entry.tag.id] = entry.fileCount;
    }
    return counts;
  });

  /** 标签与快捷组管理：每个操作都带当前清单修订号，冲突后重新载入。 */
  const lexicon: LexiconController = {
    tags: computed(() => manifest.value?.tags ?? []),
    groups: computed(() => manifest.value?.groups ?? []),
    tagFileCounts,
    deleteImpact(tagId) {
      const current = manifest.value;
      if (current === null) {
        return { groupNames: [], fileCount: 0 };
      }
      return deleteImpactOf(current, files.value, tagId);
    },
    async createTag(name, color) {
      const trimmed = requireName(name, t('real.tagNameLabel'));
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestCreateTag(projectRoot, { name: trimmed, expectedRevision, color }),
        (response) => t('real.tagCreated', { name: response.tag?.name ?? trimmed }),
      );
    },
    async renameTag(tagId, name, color) {
      const trimmed = requireName(name, t('real.tagNameLabel'));
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestRenameTag(projectRoot, tagId, { name: trimmed, expectedRevision, color }),
        (response) =>
          response.changed
            ? t('real.tagUpdated', { name: response.tag?.name ?? trimmed })
            : t('real.tagUnchanged'),
      );
    },
    async deleteTag(tagId) {
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestDeleteTag(projectRoot, tagId, { expectedRevision }),
        (response) => t('real.tagDeleted', { name: response.tag?.name ?? tagId }),
      );
    },
    async createGroup(name) {
      const trimmed = requireName(name, t('real.groupNameLabel'));
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestCreateGroup(projectRoot, { name: trimmed, expectedRevision }),
        (response) => t('real.groupCreated', { name: response.group?.name ?? trimmed }),
      );
    },
    async renameGroup(groupId, name) {
      const trimmed = requireName(name, t('real.groupNameLabel'));
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestRenameGroup(projectRoot, groupId, { name: trimmed, expectedRevision }),
        (response) =>
          response.changed
            ? t('real.groupRenamed', { name: response.group?.name ?? trimmed })
            : t('real.nameUnchanged'),
      );
    },
    async setGroupTags(groupId, tagIds) {
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestSetGroupTags(projectRoot, groupId, { tagIds, expectedRevision }),
        (response) =>
          response.changed
            ? t('real.groupMembersUpdated', { name: response.group?.name ?? groupId })
            : t('real.membersUnchanged'),
      );
    },
    async moveGroup(groupId, direction) {
      const groupIds = (manifest.value?.groups ?? []).map((group) => group.id);
      const next = movedGroupIds(groupIds, groupId, direction);
      if (next === null) {
        return false;
      }
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestReorderGroups(projectRoot, { groupIds: next, expectedRevision }),
        (response) =>
          response.changed ? t('real.groupOrderAdjusted') : t('real.orderUnchanged'),
      );
    },
    async deleteGroup(groupId) {
      return runLexicon(
        (projectRoot, expectedRevision) =>
          requestDeleteGroup(projectRoot, groupId, { expectedRevision }),
        (response) => t('real.groupDeleted', { name: response.group?.name ?? groupId }),
      );
    },
  };

  return {
    mode: 'real',
    inputQuery(text, immediate = false) {
      if (text !== queryText.value) {
        pendingText = immediate ? undefined : text;
        queryText.value = text;
      } else if (immediate) {
        pendingText = undefined;
        options.value.page = 1;
        void runQuery();
      }
    },
    saveNote,
    transferFiles,
    addSpace,
    renameFile,
    deleteFile,
    reorderTags,
    browsing: computed(() => ({ ...options.value, total: total.value })),
    browse(patch) {
      options.value = { ...options.value, ...patch, page: patch.page ?? 1 };
      void runQuery();
    },
    phase,
    failure,
    initName,
    progress,
    stopMaintenance,
    candidates,
    indexReady,
    projectId: computed(() => manifest.value?.projectId ?? ''),
    imageFiles: computed(() => files.value.filter((file) =>
      file.present && isImageFileName(file.relativePath))),
    async revealImage(id) {
      const file = files.value.find((entry) => entry.fileId === id && entry.present);
      if (!file || busy.value || !indexReady.value || !isImageFileName(file.relativePath)) return;
      const directory = parentDirectoryOf(file.relativePath);
      if (await locateFiles(directory, [id])) return directory;
    },
    projectRoot,
    projectName,
    projectPath,
    queryText,
    selectedSpace,
    revealDirectory() {
      const file = activeFile.value;
      if (!file || busy.value) return;
      selectedIds.value = [file.id];
      if (selectedSpace.value === file.space) return;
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
    queryError: computed(() => parseError.value),
    spaceTree,
    spaceOptions: computed(() => spaceOptionsOf(spaces.value.map((space) => space.path))),
    tagOptions: computed(() =>
      manifest.value === null ? [] : tagOptionsOf(manifest.value, usedTags.value),
    ),
    rows,
    visibleCount: computed(() => items.value.length),
    totalCount: computed(() => total.value),
    selectedCount: computed(() => selectedIds.value.length),
    allVisibleSelected,
    activeFile,
    activeFileTags,
    preview: computed(() => previewState.value),
    usedTags,
    tagsInUse: computed(() =>
      manifest.value === null ? [] : tagCountsOf(manifest.value, usedTags.value),
    ),
    groupsWithTags: computed(() => (manifest.value === null ? [] : groupsOf(manifest.value))),
    busy: computed(() => busy.value || transferring.value || progress.value !== null),
    hasMore: computed(() => options.value.mode === 'infinite' && nextAnchor.value !== null && !parseError.value),
    lexicon,
    connect,
    reload,
    close,
    initialize,
    refresh,
    loadCandidates,
    adopt,
    rebuild,
    missingFiles,
    rebindCandidates,
    rebind,
    openFile,
    invalidateSession() {
      invalidate(false);
    },
    resetSession() {
      invalidate(true);
    },
    disposePreview() {
      previewSerial += 1;
      previewAbort.value?.abort();
      previewAbort.value = null;
      revokePreviewUrl();
      previewState.value = { kind: 'none' };
    },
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
        allVisibleSelected.value
          ? []
          : items.value.map((item) => item.fileId);
    },
    setActiveFile(fileId) {
      activeFileId.value = fileId;
    },
    assignTagToSelection(tagId) {
      const name = presetNameOf(tagId);
      if (name === null) {
        return;
      }
      void runBatch({ kind: 'names', names: [name] }, 'append', quoteName(name), selectedIds.value);
    },
    assignGroupToSelection(groupId) {
      const group = groupNamesOf(groupId);
      if (group === null) {
        return;
      }
      void runBatch(
        { kind: 'group', groupId },
        'append',
        t('common.groupPresetTags', { name: group.name, count: group.names.length }),
        selectedIds.value,
      );
    },
    async addTagToGroup(groupId, name) {
      const trimmed = sanitizeTagName(name);
      if (trimmed === null) {
        feedback.value = { ok: false, message: t('common.tagNameInvalid') };
        return false;
      }
      const current = manifest.value;
      if (current === null) {
        feedback.value = { ok: false, message: t('real.projectNotLoaded') };
        return false;
      }
      const group = current.groups.find((item) => item.id === groupId);
      if (group === undefined) {
        feedback.value = { ok: false, message: t('common.groupMissing') };
        return false;
      }
      const key = normalizeText(trimmed);
      let tag = current.tags.find((item) => normalizeText(item.name) === key);
      if (tag === undefined) {
        if (!(await lexicon.createTag(trimmed))) {
          return false;
        }
        tag = manifest.value?.tags.find((item) => normalizeText(item.name) === key);
        if (tag === undefined) {
          feedback.value = { ok: false, message: t('real.tagNotFoundAfterCreate') };
          return false;
        }
      }
      const latestGroup = manifest.value?.groups.find((item) => item.id === groupId) ?? group;
      if (latestGroup.tagIds.includes(tag.id)) {
        feedback.value = {
          ok: true,
          message: t('common.alreadyInGroup', { tag: tag.name, group: latestGroup.name }),
        };
        return true;
      }
      if (!(await lexicon.setGroupTags(groupId, [...latestGroup.tagIds, tag.id]))) {
        return false;
      }
      feedback.value = {
        ok: true,
        message: t('common.addedToGroup', { tag: tag.name, group: latestGroup.name }),
      };
      return true;
    },
    applyNames,
    submitDraft() {
      const name = sanitizeTagName(tagDraft.value);
      if (name === null) {
        feedback.value = { ok: false, message: t('common.tagNameEmpty') };
        return;
      }
      tagDraft.value = '';
      void applyNames([name], 'append');
    },
    dropOnFile(fileId, payload) {
      activeFileId.value = fileId;
      if (payload.kind === 'tag') {
        const name = presetNameOf(payload.tagId);
        if (name === null) {
          return;
        }
        void runBatch({ kind: 'names', names: [name] }, 'append', quoteName(name), [fileId]);
        return;
      }
      if (payload.kind === 'name') {
        void applyNames([payload.name], 'append', [fileId]);
        return;
      }
      const group = groupNamesOf(payload.groupId);
      if (group === null) {
        return;
      }
      void runBatch(
        { kind: 'group', groupId: payload.groupId },
        'append',
        t('common.groupPresetTags', { name: group.name, count: group.names.length }),
        [fileId],
      );
    },
    filterByTag(name) {
      queryText.value = nextQueryTextForTag(queryText.value, name);
    },
    searchByTag(name) {
      queryText.value = tagFilterTextOf(name);
    },
    removeTagFromFile(fileId, name) {
      void removeTagForFile(fileId, name);
    },
    removeActiveTag(name) {
      if (activeFileId.value !== null) {
        void removeTagForFile(activeFileId.value, name);
      }
    },
    loadMore() {
      if (nextAnchor.value !== null) {
        void runQuery(true);
      }
    },
  };
}
