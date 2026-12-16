/**
 * 工作台真实项目模式的状态与操作。
 *
 * 数据全部来自本机后端：清单与文件来自 `/api/project/state`，列表来自 `/api/project/query`，
 * 赋标走 `/api/project/assign`，预览走 `/api/project/files/:fileId/preview`。
 * 密钥由用户在页面输入，只保存在这次会话的内存里，不写存储、不随其它请求发送。
 *
 * 失败时不回退到内存示例：真实模式的任何失败都如实显示，示例模式只由用户显式开启。
 */

import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';
import { parseQuery, type QueryNode } from '@tag-haven/shared';
import {
  adoptFile,
  assignBatch,
  fetchCandidates,
  fetchImagePreview,
  fetchPreview,
  fetchProjectState,
  initializeProject,
  PreviewCancelledError,
  ProjectRequestError,
  queryProject,
  rebuildIndex,
  rebindFile,
  refreshProject,
  removeFileTags,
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
  HTTP_CONFLICT,
  renameGroup as requestRenameGroup,
  renameTag as requestRenameTag,
  reorderGroups as requestReorderGroups,
  retireTag as requestRetireTag,
  setGroupTags as requestSetGroupTags,
} from '../api/tag-manager';
import { ApiNotReadyError } from '../api/client';
import {
  activeTagsOf,
  activeTagsOfFile,
  buildSpaceTree,
  countFilesBySpace,
  groupsOf,
  sizeTextOf,
  spaceOptionsOf,
  tagCountsOf,
  timeTextOf,
  toDetailFile,
  type AssignOutcome,
  type WorkspaceController,
} from './model';
import type { DetailFile, Feedback, FileRowItem, PreviewState } from './types';

/** 没有文件被选中时的提示。 */
const NO_TARGET_MESSAGE = '没有选中文件：请先选中文件，或把标签拖到某个文件行上。';

/** 每页条数。 */
const PAGE_LIMIT = 50;

/** 后端表示项目服务未配置的 HTTP 状态码。 */
const HTTP_SERVICE_UNAVAILABLE = 503;

/** 后端表示密钥无效的 HTTP 状态码。 */
const HTTP_UNAUTHORIZED = 401;

/** 走图片预览的文件扩展名；服务端按内容判定，前端只决定用哪条预览通道。 */
const IMAGE_FILE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;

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
  | 'unconfigured'
  | 'auth-failed'
  | 'failed'
  | 'not-ready';

/** 上下移动快捷组的方向。 */
export type MoveDirection = 'up' | 'down';

/** 停用一个标签会波及的范围。 */
export interface RetireImpact {
  /** 标签会被移出的快捷组显示名，按清单顺序。 */
  groupNames: string[];
  /** 当前仍带着这个标签的文件数。 */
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
  /** 全部标签，含已停用。 */
  tags: ComputedRef<ProjectTag[]>;
  /** 全部快捷组，按清单顺序。 */
  groups: ComputedRef<ProjectGroup[]>;
  /** 每个标签标识对应的文件数。 */
  tagFileCounts: ComputedRef<Record<string, number>>;
  /** 停用一个标签会波及的范围，用来在确认前把影响讲清楚。 */
  retireImpact: (tagId: string) => RetireImpact;
  /** 新建标签；成功返回 true。 */
  createTag: (name: string) => Promise<boolean>;
  /** 标签改名；成功返回 true。 */
  renameTag: (tagId: string, name: string) => Promise<boolean>;
  /** 停用标签；成功返回 true。 */
  retireTag: (tagId: string) => Promise<boolean>;
  /** 新建快捷组；成功返回 true。 */
  createGroup: (name: string) => Promise<boolean>;
  /** 快捷组改名；成功返回 true。 */
  renameGroup: (groupId: string, name: string) => Promise<boolean>;
  /** 整体替换快捷组成员；成功返回 true。 */
  setGroupTags: (groupId: string, tagIds: string[]) => Promise<boolean>;
  /** 把快捷组上移或下移一位；成功返回 true。 */
  moveGroup: (groupId: string, direction: MoveDirection) => Promise<boolean>;
  /** 删除快捷组；成功返回 true。 */
  deleteGroup: (groupId: string) => Promise<boolean>;
}

/** 真实项目模式对外暴露的状态与操作。 */
export interface RealWorkspace extends WorkspaceController {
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
  /** 用给定密钥读取项目状态。 */
  connect: (token: string) => Promise<void>;
  /** 重新读取项目状态。 */
  reload: () => Promise<void>;
  /** 显式初始化空项目。 */
  initialize: () => Promise<void>;
  /** 重新扫描原件并同步索引。 */
  refresh: () => Promise<void>;
  /** 列出未纳管原件与缺失文件。 */
  loadCandidates: () => Promise<void>;
  /** 显式确认纳管一个原件。 */
  adopt: (relativePath: string) => Promise<void>;
  /** 重建索引。 */
  rebuild: () => Promise<void>;
  /** 原件缺失的文件，按清单顺序。 */
  missingFiles: ComputedRef<MissingFile[]>;
  /** 已扫描出的未纳管原件路径；没有扫描过时为空数组。 */
  rebindCandidates: ComputedRef<string[]>;
  /** 把一个缺失文件重新绑定到选定的未纳管原件；成功返回 true。 */
  rebind: (fileId: string, relativePath: string) => Promise<boolean>;
  /** 标签与快捷组管理。 */
  lexicon: LexiconController;
  /** 作废所有在途响应，但不改动已载入的数据（切换模式时用）。 */
  invalidateSession: () => void;
  /** 作废所有在途响应，并清空密钥与已载入的数据（断开或退出时用）。 */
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

/**
 * 停用一个标签会波及的范围：它会被移出哪些快捷组，以及当前有多少文件仍带着它。
 * 只读计算，用来在确认前把影响讲清楚；真正的变更由服务端完成。
 */
export function retireImpactOf(
  manifest: ProjectManifest,
  files: ReadonlyArray<{ tagIds: string[] }>,
  tagId: string,
): RetireImpact {
  return {
    groupNames: manifest.groups
      .filter((group) => group.tagIds.includes(tagId))
      .map((group) => group.name),
    fileCount: files.filter((file) => file.tagIds.includes(tagId)).length,
  };
}

/**
 * 把一个快捷组上移或下移一位后的全部组标识顺序。
 * 已经在两端、找不到该组或只有一个组时返回 null，表示没有可提交的顺序。
 */
export function movedGroupIds(
  groupIds: readonly string[],
  groupId: string,
  direction: MoveDirection,
): string[] | null {
  const index = groupIds.indexOf(groupId);
  if (index < 0) {
    return null;
  }
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= groupIds.length) {
    return null;
  }
  const next = [...groupIds];
  const moved = next[index];
  const swapped = next[target];
  if (moved === undefined || swapped === undefined) {
    return null;
  }
  next[index] = swapped;
  next[target] = moved;
  return next;
}

/** 按状态码把连接失败归类：未配置、密钥无效、桌面端未就绪与其它失败。 */
function phaseOfError(error: unknown): RealPhase {
  if (isNotReady(error)) {
    return 'not-ready';
  }
  if (error instanceof ProjectRequestError) {
    if (error.statusCode === HTTP_SERVICE_UNAVAILABLE) {
      return 'unconfigured';
    }
    if (error.statusCode === HTTP_UNAUTHORIZED) {
      return 'auth-failed';
    }
  }
  return 'failed';
}

/** 批量赋标结果汇总成一句话，按文件区分完成、冲突与未处理。 */
function summarizeBatch(targetLabel: string, results: BatchFileResult[]): AssignOutcome {
  const completed = results.filter((item) => item.status === 'completed');
  const changedCount = completed.filter((item) => item.changed).length;
  const conflict = results.filter((item) => item.status === 'conflict');
  const unprocessed = results.filter((item) => item.status === 'unprocessed');
  const parts: string[] = [];
  if (changedCount > 0) {
    parts.push(`已给 ${changedCount} 个文件赋上${targetLabel}`);
  } else if (completed.length > 0) {
    parts.push(`${completed.length} 个文件都已有${targetLabel}，重复赋标无变化`);
  }
  if (conflict.length > 0) {
    parts.push(`${conflict.length} 个文件版本已变，需重新加载`);
  }
  if (unprocessed.length > 0) {
    const reason = unprocessed[0]?.message ?? '请稍后重试';
    parts.push(`${unprocessed.length} 个文件未处理：${reason}`);
  }
  return {
    ok: conflict.length === 0 && unprocessed.length === 0,
    message: parts.join('；') || '没有可处理的文件',
  };
}

/** 创建真实项目模式的状态与操作。 */
export function useWorkspaceReal(): RealWorkspace {
  const phase = ref<RealPhase>('idle');
  const failure = ref('');
  const busy = ref(false);
  const token = ref('');
  const manifest = ref<ProjectManifest | null>(null);
  const files = ref<PublicFile[]>([]);
  const spaces = ref<SpaceEntry[]>([]);
  const indexReady = ref(true);
  const candidates = ref<CandidatesResponse | null>(null);
  const initName = ref('');

  const queryText = ref('');
  const selectedSpace = ref<string | null>(null);
  const selectedIds = ref<string[]>([]);
  const activeFileId = ref<string | null>(null);
  const tagDraft = ref('');
  const feedback = ref<Feedback | null>(null);

  /** 当前已载入的结果行。 */
  const items = ref<ProjectQueryItem[]>([]);
  /** 满足条件的总数。 */
  const total = ref(0);
  /** 下一页锚点。 */
  const nextAnchor = ref<SearchAnchor | null>(null);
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
  /** 查询请求序号：同一会话里后发的查询会让先发的响应失效。 */
  let querySerial = 0;
  /** 预览请求序号：同一文件后发的预览会让先发的响应失效。 */
  let previewSerial = 0;

  /** 作废所有在途响应；`clear` 为真时同时清空密钥与已载入的数据。 */
  function invalidate(clear: boolean): void {
    sessionEpoch += 1;
    querySerial += 1;
    previewSerial += 1;
    busy.value = false;
    // 预览资源随会话一起回收：中止在途图片请求并释放对象 URL。
    previewAbort.value?.abort();
    previewAbort.value = null;
    revokePreviewUrl();
    if (!clear) {
      return;
    }
    token.value = '';
    manifest.value = null;
    files.value = [];
    spaces.value = [];
    items.value = [];
    total.value = 0;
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
      name: item.fileName,
      spaceText: item.directory === '' ? '（文件根）' : item.directory,
      sizeText: sizeTextOf(item.sizeBytes),
      updatedText: timeTextOf(item.updatedAt),
      tags: item.tags,
      present: item.present,
      previewable: item.previewable,
    })),
  );

  const activeItem = computed(() => items.value.find((item) => item.fileId === activeFileId.value) ?? null);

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
    const item = activeItem.value;
    if (item === null || manifest.value === null) {
      return [];
    }
    return activeTagsOfFile(manifest.value, item.tagIds);
  });

  const spaceTree = computed(() =>
    buildSpaceTree(
      spaces.value.map((space) => space.path),
      countFilesBySpace(files.value),
      manifest.value?.name ?? '（文件根）',
    ),
  );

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
      failure.value = '查询响应缺少结果列表，已保留上一次的结果。';
      return;
    }
    items.value = append ? [...items.value, ...page.items] : page.items;
    total.value = typeof page.total === 'number' ? page.total : items.value.length;
    nextAnchor.value = page.nextAnchor ?? null;
    failure.value = '';
  }

  /**
   * 后端已断开：作废所有在途响应，清空密钥与已载入的数据，并进入未就绪阶段。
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
  async function runQuery(append = false): Promise<void> {
    if (manifest.value === null || queryTree.value === undefined) {
      return;
    }
    const epoch = sessionEpoch;
    querySerial += 1;
    const serial = querySerial;
    busy.value = true;
    try {
      const page = await queryProject(token.value, {
        query: queryTree.value,
        // 根空间是空串，后端要求 space 条件非空；全部空间时干脆不带这个字段。
        space: selectedSpace.value === null || selectedSpace.value === '' ? undefined : selectedSpace.value,
        limit: PAGE_LIMIT,
        anchor: append && nextAnchor.value !== null ? nextAnchor.value : undefined,
      });
      applyQueryPage(page, append, epoch, serial);
    } catch (error) {
      if (epoch !== sessionEpoch || serial !== querySerial) {
        return;
      }
      if (isNotReady(error)) {
        markDisconnected(toMessage(error));
        return;
      }
      failure.value = toMessage(error);
    } finally {
      if (epoch === sessionEpoch && serial === querySerial) {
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

  watch(queryText, (text) => {
    parseQueryText(text);
    void runQuery();
  });

  watch(selectedSpace, () => {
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
      const result = await fetchPreview(token.value, fileId);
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
   * 请求带密钥头、取回二进制、核对类型后才生成对象 URL；
   * 生成前先释放上一个对象 URL，响应作废时同样释放刚生成的 URL，避免泄漏。
   */
  async function loadImagePreview(fileId: string, epoch: number, serial: number): Promise<void> {
    const controller = new AbortController();
    previewAbort.value = controller;
    let createdUrl: string | null = null;
    try {
      const result = await fetchImagePreview(token.value, fileId, controller.signal);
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
    [() => activeFileId.value, () => items.value],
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
          message: '这个文件当前不能预览（原件缺失或格式不支持）。',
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

  /** 用给定密钥读取项目状态并跑第一页查询。 */
  /**
   * 用给定密钥建立新会话并读取项目状态，返回会话结束时所处的代次。
   * 新会话开始时作废旧会话的全部在途响应（它们的回写与后续操作一律失效）；
   * 已载入的数据留到新状态到达或确认断开时才替换，连接失败期间不展示旧项目的工作区。
   */
  async function connectWith(nextToken: string): Promise<number> {
    invalidate(false);
    token.value = nextToken;
    const epoch = sessionEpoch;
    phase.value = 'loading';
    failure.value = '';
    busy.value = true;
    try {
      const state = await fetchProjectState(nextToken);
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
        // 断开：密钥与已载入的数据都不保留。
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

  /** 用给定密钥读取项目状态。 */
  async function connect(nextToken: string): Promise<void> {
    await connectWith(nextToken);
  }

  /** 重新读取项目状态；沿用当前密钥。 */
  async function reload(): Promise<void> {
    if (token.value !== '') {
      await connectWith(token.value);
    }
  }

  /** 显式初始化空项目。 */
  async function initialize(): Promise<void> {
    const name = initName.value.trim();
    if (name === '') {
      feedback.value = { ok: false, message: '请填写项目显示名。' };
      return;
    }
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await initializeProject(token.value, name);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: `已初始化项目「${name}」` };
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

  /** 重新扫描原件并同步索引。 */
  async function refresh(): Promise<void> {
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await refreshProject(token.value);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: '已重新扫描原件并同步索引' };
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
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const result = await fetchCandidates(token.value);
      if (epoch !== sessionEpoch) {
        return;
      }
      candidates.value = result;
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 显式确认纳管一个原件。 */
  async function adopt(relativePath: string): Promise<void> {
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const result = await adoptFile(token.value, relativePath);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(result.state);
      candidates.value = null;
      feedback.value = { ok: true, message: `已纳管「${relativePath}」` };
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 重建索引。 */
  async function rebuild(): Promise<void> {
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await rebuildIndex(token.value);
      if (epoch !== sessionEpoch) {
        return;
      }
      applyState(state);
      feedback.value = { ok: true, message: '已按 JSON 事实重建索引' };
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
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
      feedback.value = { ok: false, message: '这个文件已不在当前项目里，请重新加载。' };
      return false;
    }
    if (file.present) {
      feedback.value = { ok: false, message: '这个文件的原件在原位置，不需要重新绑定。' };
      return false;
    }
    if (!rebindCandidates.value.includes(relativePath)) {
      feedback.value = { ok: false, message: '请从已扫描出的未纳管原件里选择新路径。' };
      return false;
    }
    const epoch = sessionEpoch;
    busy.value = true;
    try {
      const state = await rebindFile(token.value, {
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
        message: `已把「${file.relativePath}」重新绑定到「${relativePath}」，标签与来源保持不变`,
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
        const afterReload = await connectWith(token.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        // 索引不可用也会以 409 返回：这时先重建索引，再重新扫描候选。
        const tail = indexReady.value
          ? '请重新扫描候选后再选'
          : '索引不可用，请先重建索引后再试';
        feedback.value = {
          ok: false,
          message: `${error.message}；已重新载入最新状态，${tail}`,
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
  async function runBatch(target: BatchTarget, targetLabel: string, fileIds: string[]): Promise<void> {
    if (manifest.value === null) {
      return;
    }
    if (fileIds.length === 0) {
      feedback.value = { ok: false, message: NO_TARGET_MESSAGE };
      return;
    }
    const revisionById = new Map(files.value.map((file) => [file.fileId, file.revision]));
    const targets = fileIds
      .map((fileId) => ({ fileId, expectedFileRevision: revisionById.get(fileId) }))
      .filter(
        (entry): entry is { fileId: string; expectedFileRevision: number } =>
          entry.expectedFileRevision !== undefined,
      );
    if (targets.length === 0) {
      feedback.value = { ok: false, message: '选中的文件已不在当前项目里，请重新加载。' };
      return;
    }
    const epoch = sessionEpoch;
    const projectId = manifest.value.projectId;
    busy.value = true;
    try {
      const response = await assignBatch(token.value, {
        expectedManifestRevision: manifest.value.revision,
        target,
        files: targets,
      });
      if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) {
        return;
      }
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      const updated = new Map(
        response.results
          .filter((item) => item.file !== undefined)
          .map((item) => [item.fileId, item.file as PublicFile]),
      );
      files.value = files.value.map((file) => updated.get(file.fileId) ?? file);
      feedback.value = summarizeBatch(targetLabel, response.results);
      if (response.results.some((item) => item.status === 'conflict')) {
        // 有文件版本已变：以服务端为准重新对齐，再让用户重试。
        const afterReload = await connectWith(token.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return;
        }
        const reason = response.results[0]?.message ?? '文件版本已变';
        feedback.value = { ok: false, message: `${reason}；已重新载入最新状态` };
      } else {
        await runQuery();
      }
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 取标签显示名，用于结果文案。 */
  function labelOfTag(tagId: string): string {
    const tag = manifest.value?.tags.find((item) => item.id === tagId);
    return tag ? `「${tag.name}」` : '所选标签';
  }

  /** 取快捷组显示名，用于结果文案。 */
  function labelOfGroup(groupId: string): string {
    const group = manifest.value?.groups.find((item) => item.id === groupId);
    return group ? `快捷组「${group.name}」` : '所选快捷组';
  }

  /** 解除当前文件上的一个标签。 */
  async function removeActiveTag(tagId: string): Promise<void> {
    const fileId = activeFileId.value;
    const file = files.value.find((item) => item.fileId === fileId);
    if (fileId === null || file === undefined || manifest.value === null) {
      return;
    }
    const epoch = sessionEpoch;
    const projectId = manifest.value.projectId;
    busy.value = true;
    try {
      const response = await removeFileTags(token.value, fileId, {
        tagIds: [tagId],
        expectedManifestRevision: manifest.value.revision,
        expectedFileRevision: file.revision,
      });
      if (epoch !== sessionEpoch || response.manifest.projectId !== projectId) {
        return;
      }
      manifest.value = response.manifest;
      indexReady.value = response.indexReady;
      files.value = files.value.map((item) => (item.fileId === fileId ? response.file : item));
      feedback.value = {
        ok: true,
        message: response.changed ? '已解除标签' : '文件上没有这个标签',
      };
      await runQuery();
    } catch (error) {
      reportFailure(error, epoch);
    } finally {
      if (epoch === sessionEpoch) {
        busy.value = false;
      }
    }
  }

  /** 每个标签标识对应的文件数；停用标签的旧引用不在文件视图里，计为 0。 */
  const tagFileCounts = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const file of files.value) {
      for (const tagId of file.tagIds) {
        counts[tagId] = (counts[tagId] ?? 0) + 1;
      }
    }
    return counts;
  });

  /**
   * 发一次词典写入并把结果写回状态；成功返回 true。
   * 清单或名称冲突（409）时以服务端为准重新载入，再让用户决定是否重试；
   * 桌面端未就绪时切到未就绪阶段。写入后重跑查询，让列表与新的标签集合一致。
   *
   * 发出时记下会话代次与项目标识：代次已变（断开、换项目、切换模式）或响应属于别的项目时
   * 一律丢弃，不回写清单、不重跑查询，也不再发后续请求。
   */
  async function runLexicon(
    request: (token: string, expectedRevision: number) => Promise<LexiconMutationResponse>,
    describe: (response: LexiconMutationResponse) => string,
  ): Promise<boolean> {
    const current = manifest.value;
    if (current === null) {
      feedback.value = { ok: false, message: '项目尚未载入，不能修改标签。' };
      return false;
    }
    const epoch = sessionEpoch;
    const projectId = current.projectId;
    busy.value = true;
    try {
      const response = await request(token.value, current.revision);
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
        const afterReload = await connectWith(token.value);
        if (afterReload !== sessionEpoch || phase.value !== 'ready') {
          return false;
        }
        feedback.value = { ok: false, message: `${error.message}；已重新载入最新清单` };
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
      feedback.value = { ok: false, message: `${label}不能为空。` };
      return null;
    }
    return trimmed;
  }

  /** 标签与快捷组管理：每个操作都带当前清单修订号，冲突后重新载入。 */
  const lexicon: LexiconController = {
    tags: computed(() => manifest.value?.tags ?? []),
    groups: computed(() => manifest.value?.groups ?? []),
    tagFileCounts,
    retireImpact(tagId) {
      const current = manifest.value;
      if (current === null) {
        return { groupNames: [], fileCount: 0 };
      }
      return retireImpactOf(current, files.value, tagId);
    },
    async createTag(name) {
      const trimmed = requireName(name, '标签名');
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (token, expectedRevision) => requestCreateTag(token, { name: trimmed, expectedRevision }),
        (response) => `已新建标签「${response.tag?.name ?? trimmed}」`,
      );
    },
    async renameTag(tagId, name) {
      const trimmed = requireName(name, '标签名');
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (token, expectedRevision) =>
          requestRenameTag(token, tagId, { name: trimmed, expectedRevision }),
        (response) =>
          response.changed ? `已改名为「${response.tag?.name ?? trimmed}」` : '名称没有变化',
      );
    },
    async retireTag(tagId) {
      return runLexicon(
        (token, expectedRevision) => requestRetireTag(token, tagId, { expectedRevision }),
        (response) => `已停用标签「${response.tag?.name ?? tagId}」`,
      );
    },
    async createGroup(name) {
      const trimmed = requireName(name, '快捷组名');
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (token, expectedRevision) =>
          requestCreateGroup(token, { name: trimmed, expectedRevision }),
        (response) => `已新建快捷组「${response.group?.name ?? trimmed}」`,
      );
    },
    async renameGroup(groupId, name) {
      const trimmed = requireName(name, '快捷组名');
      if (trimmed === null) {
        return false;
      }
      return runLexicon(
        (token, expectedRevision) =>
          requestRenameGroup(token, groupId, { name: trimmed, expectedRevision }),
        (response) =>
          response.changed
            ? `已改名为「${response.group?.name ?? trimmed}」`
            : '名称没有变化',
      );
    },
    async setGroupTags(groupId, tagIds) {
      return runLexicon(
        (token, expectedRevision) =>
          requestSetGroupTags(token, groupId, { tagIds, expectedRevision }),
        (response) =>
          response.changed
            ? `已更新快捷组「${response.group?.name ?? groupId}」的成员`
            : '成员没有变化',
      );
    },
    async moveGroup(groupId, direction) {
      const groupIds = (manifest.value?.groups ?? []).map((group) => group.id);
      const next = movedGroupIds(groupIds, groupId, direction);
      if (next === null) {
        return false;
      }
      return runLexicon(
        (token, expectedRevision) =>
          requestReorderGroups(token, { groupIds: next, expectedRevision }),
        (response) => (response.changed ? '已调整快捷组顺序' : '顺序没有变化'),
      );
    },
    async deleteGroup(groupId) {
      return runLexicon(
        (token, expectedRevision) => requestDeleteGroup(token, groupId, { expectedRevision }),
        (response) => `已删除快捷组「${response.group?.name ?? groupId}」`,
      );
    },
  };

  return {
    mode: 'real',
    phase,
    failure,
    initName,
    candidates,
    indexReady,
    queryText,
    selectedSpace,
    selectedIds,
    activeFileId,
    tagDraft,
    feedback,
    queryError: computed(() => parseError.value),
    spaceTree,
    spaceOptions: computed(() => spaceOptionsOf(spaces.value.map((space) => space.path))),
    tagOptions: computed(() =>
      manifest.value === null ? [] : activeTagsOf(manifest.value).map((tag) => tag.name),
    ),
    rows,
    visibleCount: computed(() => items.value.length),
    totalCount: computed(() => total.value),
    selectedCount: computed(() => selectedIds.value.length),
    allVisibleSelected: computed(
      () => items.value.length > 0 && selectedIds.value.length === items.value.length,
    ),
    activeFile,
    activeFileTags,
    preview: computed(() => previewState.value),
    tagsInUse: computed(() =>
      manifest.value === null ? [] : tagCountsOf(manifest.value, files.value),
    ),
    groupsWithTags: computed(() => (manifest.value === null ? [] : groupsOf(manifest.value))),
    busy: computed(() => busy.value),
    hasMore: computed(() => nextAnchor.value !== null),
    lexicon,
    connect,
    reload,
    initialize,
    refresh,
    loadCandidates,
    adopt,
    rebuild,
    missingFiles,
    rebindCandidates,
    rebind,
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
    toggleSelectAllVisible() {
      selectedIds.value =
        selectedIds.value.length === items.value.length ? [] : items.value.map((item) => item.fileId);
    },
    setActiveFile(fileId) {
      activeFileId.value = fileId;
    },
    assignTagToSelection(tagId) {
      void runBatch({ kind: 'tags', tagIds: [tagId] }, labelOfTag(tagId), selectedIds.value);
    },
    assignGroupToSelection(groupId) {
      void runBatch({ kind: 'group', groupId }, labelOfGroup(groupId), selectedIds.value);
    },
    submitDraft() {
      const name = tagDraft.value.trim();
      if (name === '') {
        feedback.value = { ok: false, message: '标签名不能为空。' };
        return;
      }
      if (selectedIds.value.length === 0) {
        feedback.value = { ok: false, message: NO_TARGET_MESSAGE };
        return;
      }
      tagDraft.value = '';
      void runBatch({ kind: 'names', names: [name] }, `「${name}」`, selectedIds.value);
    },
    dropOnFile(fileId, payload) {
      if (payload.kind === 'tag') {
        void runBatch({ kind: 'tags', tagIds: [payload.tagId] }, labelOfTag(payload.tagId), [fileId]);
      } else {
        void runBatch(
          { kind: 'group', groupId: payload.groupId },
          labelOfGroup(payload.groupId),
          [fileId],
        );
      }
      activeFileId.value = fileId;
    },
    removeActiveTag(tagId) {
      void removeActiveTag(tagId);
    },
    loadMore() {
      if (nextAnchor.value !== null) {
        void runQuery(true);
      }
    },
  };
}
