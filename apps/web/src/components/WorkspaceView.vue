<script setup lang="ts">
/**
 * 工作台页面：左侧导航（常用组、已使用标签、目录），中间检索与文件区，右侧预览与快速赋标。
 *
 * 布局参考桌面文件管理器：顶栏放项目切换、搜索与维护入口；浅灰导航、白色文件区、
 * 蓝绿点缀；文件区支持列表与网格两种视图，多选后可批量添加、移除标签。
 *
 * 两种数据来源互不混用：
 * - 真实项目：免密打开本机项目目录；未连接、加载中、空目录初始化、失败与后端未就绪
 *   都交给项目选择页如实显示，不自动回到示例数据。
 * - 内存示例：由用户显式开启，用写死的演示数据浏览交互，不发任何请求。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import QueryEditor from './QueryEditor.vue';
import ImageSearch from './ImageSearch.vue';
import TagManager from './TagManager.vue';
import TagEditor from './TagEditor.vue';
import { clearTagDrafts, findSavedTagByName } from './tagDrafts';
import AppIcon from './AppIcon.vue';
import MaintenanceDialog from './MaintenanceDialog.vue';
import ProjectPicker from './ProjectPicker.vue';
import { closeProjectDirectory } from '../api/recent';
import { t } from '../i18n';
import DemoMaintenance from '../workspace/components/DemoMaintenance.vue';
import TutorialGuide from '../workspace/components/TutorialGuide.vue';
import { demoNoticeSuffix } from '../workspace/constants';
import { type FileDrop, getDragPayload, takeDragPayload, type DragPayload } from '../workspace/dragState';
import {
  clampPreviewWidth,
  clampSidebarWidth,
  clampWorkspaceWidths,
  KEYBOARD_RESIZE_FAST_FACTOR,
  KEYBOARD_RESIZE_STEP,
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_MAX_WIDTH,
  PREVIEW_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  type WorkspaceWidths,
} from '../workspace/layout';
import { tagNameOfDragPayload } from '../workspace/tagDrop';
import { useWorkspace } from '../workspace/useWorkspace';
import BatchTagBar from '../workspace/components/BatchTagBar.vue';
import FileDetail from '../workspace/components/FileDetail.vue';
import FileList from '../workspace/components/FileList.vue';
import SpaceTree from '../workspace/components/SpaceTree.vue';
import TagPanel from '../workspace/components/TagPanel.vue';
import { provideTagPalette } from '../workspace/tagPalette';
import { openSettings } from '../styles/appearance';

/** 视图模式。 */
type ViewMode = 'list' | 'grid';

/** 视图偏好在本地存储里的键名。 */
const VIEW_MODE_STORAGE_KEY = 'taghaven:view-mode';

/** 左侧栏宽度在本地存储里的键名。 */
const SIDEBAR_WIDTH_STORAGE_KEY = 'taghaven:sidebar-width';

/** 右侧预览栏宽度在本地存储里的键名。 */
const PREVIEW_WIDTH_STORAGE_KEY = 'taghaven:preview-width';

/** 读取上次使用的视图模式；存储不可用或值非法时回退为列表。 */
function readViewMode(): ViewMode {
  if (typeof window === 'undefined') {
    return 'list';
  }
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

/** 记下视图偏好；存储不可用时静默忽略。 */
function writeViewMode(mode: ViewMode): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // 本地存储不可用时只用当前会话内的偏好。
  }
}

/** 读取已保存的一侧栏宽度；没有、非法或存储不可用时返回默认宽度。 */
function readStoredWidth(key: string, fallback: number): number {
  if (typeof window === 'undefined') {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      return fallback;
    }
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

/** 读取两侧栏宽度并先按固定上下限收窄；窗口实际宽度在挂载后测量。 */
function readWorkspaceWidths(): WorkspaceWidths {
  return clampWorkspaceWidths(
    {
      sidebar: readStoredWidth(SIDEBAR_WIDTH_STORAGE_KEY, SIDEBAR_DEFAULT_WIDTH),
      preview: readStoredWidth(PREVIEW_WIDTH_STORAGE_KEY, PREVIEW_DEFAULT_WIDTH),
    },
    0,
  );
}

/** 记下用户拖动后的两侧栏宽度；存储不可用时静默忽略。 */
function writeWorkspaceWidths(widths: WorkspaceWidths): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(widths.sidebar));
    window.localStorage.setItem(PREVIEW_WIDTH_STORAGE_KEY, String(widths.preview));
  } catch {
    // 本地存储不可用时只用当前会话内的宽度。
  }
}

/** 当前位置导航里的一段。 */
interface SpaceCrumb {
  /** 显示名。 */
  label: string;
  /** 对应目录路径；根为空串。 */
  path: string | null;
}

const switcher = useWorkspace();
/** 当前模式的工作台控制器；真实模式与示例模式都实现同一个接口。 */
const active = switcher.workspace;
provideTagPalette(() => active.value.tagsInUse.value);

/** 当前模式。 */
const mode = computed(() => switcher.mode.value);

/** 真实项目的连接阶段。 */
const phase = computed(() => switcher.phase.value);

/** 真实模式的控制器；示例模式下为 null。 */
const real = computed(() => switcher.real.value);

/** 是否已进入工作台（示例模式或真实项目就绪）。 */
const isReady = computed(() => mode.value === 'demo' || phase.value === 'ready');

/** 是否显示项目选择页。 */
const showPicker = computed(() => mode.value === 'real' && phase.value !== 'ready');

/** 标签管理与拖放始终使用当前会话对应的控制器。 */
const demo = switcher.demo;
const tutorial = switcher.tutorial;
const lexicon = computed(() => real.value?.lexicon ?? demo.value?.lexicon);

/** 真实模式里原件缺失的文件；示例模式没有这一块。 */
const missingFiles = computed(() => real.value?.missingFiles.value ?? []);

/** 已扫描出的未纳管原件路径；没有扫描过时为空数组。 */
const candidatesNewPaths = computed(() => switcher.candidates.value?.newPaths ?? []);

/** 是否已经扫描过未纳管原件（用于区分「尚未扫描」与「没有候选」）。 */
const candidatesScanned = computed(() => switcher.candidates.value !== null);

/** 项目选择页上的操作反馈（例如初始化失败）。 */
const pickerFeedback = computed(() => real.value?.feedback.value ?? null);

/** 项目选择页是否正在执行初始化等操作。 */
const pickerBusy = computed(() => real.value?.busy.value ?? false);

/** 维护入口上的提醒数：缺失原件数与索引不可用各计一项。 */
const maintenanceBadge = computed(() => {
  if (mode.value !== 'real') {
    return 0;
  }
  return missingFiles.value.length + (switcher.indexReady.value ? 0 : 1);
});

/** 操作反馈。 */
const feedback = computed(() => active.value.feedback.value);

/** 操作反馈文案；示例模式带上「仅内存示例」说明。 */
const feedbackText = computed(() => {
  const current = feedback.value;
  if (!current) {
    return '';
  }
  return mode.value === 'demo' ? `${current.message}${demoNoticeSuffix()}` : current.message;
});

/** 没有反馈时状态栏的提示文案。 */
const idleHint = computed(() =>
  mode.value === 'demo'
    ? t('workspace.idle.demo')
    : t('workspace.idle.real'),
);

/** 结果统计文案。 */
const countText = computed(() => {
  const loaded = active.value.visibleCount.value;
  const total = active.value.totalCount.value;
  return loaded === total
    ? t('workspace.count.all', { total })
    : t('workspace.count.partial', { loaded, total });
});

/** 是否部分选中（用于全选框的半选状态）。 */
const someSelected = computed(
  () => active.value.selectedCount.value > 0 && !active.value.allVisibleSelected.value,
);

/** 目录面包屑从文件根开始。 */
const crumbs = computed<SpaceCrumb[]>(() => {
  const space = active.value.selectedSpace.value;
  const list: SpaceCrumb[] = [{ label: t('space.root'), path: '' }];
  if (space === null || space === '') {
    return list;
  }
  let accumulated = '';
  for (const segment of space.split('/')) {
    if (segment === '') {
      continue;
    }
    accumulated = accumulated === '' ? segment : `${accumulated}/${segment}`;
    list.push({ label: segment, path: accumulated });
  }
  return list;
});

/** 当前视图模式；默认列表。 */
const viewMode = ref<ViewMode>(readViewMode());
/** 重建工作台子组件，丢弃目录展开状态、输入草稿和滚动位置。 */
const demoSession = ref(0);
function startTutorial(): void {
  clearTagDrafts();
  queryOpen.value = false;
  selectionAnchor.value = null;
  pendingReveal.value = null;
  hiddenGroups.value = new Set();
  viewMode.value = 'list';
  demoSession.value++;
  switcher.enterDemo();
}

/** 高级查询面板是否展开。 */
const queryOpen = ref(false);

/** 标签与常用组管理弹窗是否打开。 */
const managerOpen = ref(false);
/** 两个入口共享预设编辑状态，按标识跟随最新清单。 */
const editingTagId = ref('');
const editingTag = computed(() => lexicon.value?.tags.value.find((tag) => tag.id === editingTagId.value));

/** 快捷组标识为全局唯一值，本机仅记录被隐藏的组。 */
const HIDDEN_GROUPS_KEY = 'tag-haven.hidden-groups';
function readHiddenGroups(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(HIDDEN_GROUPS_KEY) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === 'string'));
  } catch {
    // 本机存储不可用或格式损坏时默认全部显示。
  }
  return new Set();
}
const hiddenGroups = ref(readHiddenGroups());
const visibleGroups = computed(() =>
  active.value.groupsWithTags.value.filter(({ group }) => !hiddenGroups.value.has(group.id)),
);

/** 显示偏好不改变项目内的成员和组序。 */
function toggleGroup(id: string): void {
  const hidden = hiddenGroups.value;
  if (hidden.has(id)) hidden.delete(id);
  else hidden.add(id);
  if (mode.value === 'demo') return;
  try {
    localStorage.setItem(HIDDEN_GROUPS_KEY, JSON.stringify([...hidden]));
  } catch {
    // 仍保留本次会话中的选择。
  }
}

/** 未保存为预设的标签仍由暂存区接收。 */
const editName = ref<string>();
watch(managerOpen, (open) => { if (!open) editName.value = undefined; });
/** 已用标签可直接打开同名预设，未建预设时自动预填名称。 */
function onEditTag(name: string): void {
  if (!lexicon.value) {
    active.value.feedback.value = { ok: false, message: t('workspace.editTagNoProject') };
    return;
  }
  const saved = findSavedTagByName(lexicon.value.tags.value, name);
  if (saved) {
    editingTagId.value = saved.id;
    return;
  }
  editName.value = name;
  managerOpen.value = true;
}

/** 项目维护弹窗是否打开。 */
const maintenanceOpen = ref(false);
const imageSearchOpen = ref(false);
const imageSearch = ref<InstanceType<typeof ImageSearch>>();
const imageProgress = ref('');

/** 等目标页就绪后再滚动列表。 */
async function revealImage(id: string): Promise<boolean> {
  const current = real.value;
  const path = await current?.revealImage(id);
  if (path === undefined || current !== real.value) return false;
  spaceTree.value?.reveal(path);
  selectionAnchor.value = id;
  pendingReveal.value = id;
  imageSearchOpen.value = false;
  return true;
}

/** 在弹窗任务与工作台拖动之间切换，目录展开只用于移动练习。 */
watch(() => tutorial.value?.step.value, (step) => {
  if (step === 'dragTag') onClearSelection();
  if (step === 'dragFile') spaceTree.value?.reveal('');
  if (step === 'dragGroup' || step === 'free') managerOpen.value = false;
  if (step === 'free') {
    editingTagId.value = '';
    maintenanceOpen.value = false;
  }
});

/** Shift 连选的锚点文件标识。 */
const selectionAnchor = ref<string | null>(null);

/** 搜索输入框，用于快捷键聚焦。 */
const searchInput = ref<HTMLInputElement | null>(null);

/** 标签拖拽物是否正悬停在搜索栏上。 */
const searchDropActive = ref(false);

/** 主体三栏容器，用于测量可用宽度并在窗口变化时重新约束两侧栏。 */
const bodyEl = ref<HTMLElement | null>(null);

/** 两侧栏当前宽度；左侧栏与右侧预览栏可分别拖动分隔线调整。 */
const widths = ref<WorkspaceWidths>(readWorkspaceWidths());

/** 正在拖动的分隔线；未拖动时为 null。 */
const resizing = ref<'left' | 'right' | null>(null);

/** 一次拖动会话的起点，用于按相对位移换算新宽度，避免累计误差。 */
interface ResizeSession {
  /** 正在拖动的分隔线。 */
  side: 'left' | 'right';
  /** 指针标识，只响应同一根指针的移动。 */
  pointerId: number;
  /** 按下时的视口横坐标，像素。 */
  startX: number;
  /** 按下时的两侧栏宽度。 */
  startWidths: WorkspaceWidths;
}

/** 当前拖动会话；没有拖动时为 null。 */
let resizeSession: ResizeSession | null = null;

/** 主体容器的尺寸观察器；环境不支持时退回窗口缩放事件。 */
let bodyObserver: ResizeObserver | null = null;

/** 按主体实际宽度重新约束两侧栏，给中间文件区留出最小宽度。 */
function applyWidthLimits(): void {
  const el = bodyEl.value;
  if (el === null || el.clientWidth <= 0) {
    return;
  }
  const next = clampWorkspaceWidths(widths.value, el.clientWidth);
  if (next.sidebar !== widths.value.sidebar || next.preview !== widths.value.preview) {
    widths.value = next;
  }
}

/** 记录用户调整后的两侧栏宽度。 */
function persistWidths(): void {
  writeWorkspaceWidths(widths.value);
}

/** 开始拖动一条分隔线。 */
function beginResize(side: 'left' | 'right', event: PointerEvent): void {
  if (event.button !== 0 || resizeSession !== null) {
    return;
  }
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) {
    return;
  }
  event.preventDefault();
  target.setPointerCapture(event.pointerId);
  resizeSession = {
    side,
    pointerId: event.pointerId,
    startX: event.clientX,
    startWidths: { ...widths.value },
  };
  resizing.value = side;
}

/** 拖动中：按相对位移换算宽度，并始终满足三栏最小宽度。 */
function onResizeMove(event: PointerEvent): void {
  const session = resizeSession;
  if (session === null || event.pointerId !== session.pointerId) {
    return;
  }
  const total = bodyEl.value?.clientWidth ?? 0;
  const delta = event.clientX - session.startX;
  if (session.side === 'left') {
    widths.value = {
      sidebar: clampSidebarWidth(session.startWidths.sidebar + delta, total, session.startWidths.preview),
      preview: session.startWidths.preview,
    };
  } else {
    widths.value = {
      sidebar: session.startWidths.sidebar,
      preview: clampPreviewWidth(session.startWidths.preview - delta, total, session.startWidths.sidebar),
    };
  }
}

/** 结束拖动：释放指针捕获并保存宽度。 */
function finishResize(event?: PointerEvent): void {
  const session = resizeSession;
  if (session === null) {
    return;
  }
  if (event !== undefined && event.pointerId !== session.pointerId) {
    return;
  }
  resizeSession = null;
  resizing.value = null;
  if (event !== undefined) {
    const target = event.currentTarget;
    if (target instanceof HTMLElement && target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
  }
  persistWidths();
}

/** 分隔线上的方向键：左右移动改变对应一侧栏宽度。 */
function onResizeKeydown(side: 'left' | 'right', event: KeyboardEvent): void {
  let direction = 0;
  if (event.key === 'ArrowLeft') {
    direction = -1;
  } else if (event.key === 'ArrowRight') {
    direction = 1;
  } else {
    return;
  }
  event.preventDefault();
  const step = KEYBOARD_RESIZE_STEP * (event.shiftKey ? KEYBOARD_RESIZE_FAST_FACTOR : 1);
  const delta = direction * step;
  const total = bodyEl.value?.clientWidth ?? 0;
  if (side === 'left') {
    widths.value = {
      sidebar: clampSidebarWidth(widths.value.sidebar + delta, total, widths.value.preview),
      preview: widths.value.preview,
    };
  } else {
    widths.value = {
      sidebar: widths.value.sidebar,
      preview: clampPreviewWidth(widths.value.preview - delta, total, widths.value.sidebar),
    };
  }
  persistWidths();
}

// 主体容器出现或切换时重新观察宽度；切换模式或回到选择页时断开旧观察器。
watch(bodyEl, (el) => {
  bodyObserver?.disconnect();
  bodyObserver = null;
  if (el === null) {
    return;
  }
  if (typeof ResizeObserver !== 'undefined') {
    bodyObserver = new ResizeObserver(() => applyWidthLimits());
    bodyObserver.observe(el);
  }
  applyWidthLimits();
});

// 查询解析失败时自动展开高级查询面板，方便直接修正。
watch(
  () => active.value.queryError.value,
  (error) => {
    if (error) {
      queryOpen.value = true;
    }
  },
);

// 切换数据来源时收起弹窗与选择锚点，避免把上一个模式的界面状态带过去。
watch(mode, () => {
  imageSearchOpen.value = false;
  editingTagId.value = '';
  managerOpen.value = false;
  maintenanceOpen.value = false;
  selectionAnchor.value = null;
});

// 回到项目选择页时收起弹窗与搜索面板。
watch(showPicker, (picker) => {
  if (picker) {
    imageSearchOpen.value = false;
    editingTagId.value = '';
    managerOpen.value = false;
    maintenanceOpen.value = false;
    queryOpen.value = false;
    selectionAnchor.value = null;
  }
});

/** 切换视图模式并记住偏好。 */
function setViewMode(next: ViewMode): void {
  viewMode.value = next;
  if (mode.value === 'real') writeViewMode(next);
}

/** 搜索框输入：写回查询文本。 */
function onQueryInput(event: Event, immediate = false): void {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    if (real.value) real.value.inputQuery(target.value, immediate);
    else if (immediate) active.value.browse({ page: 1 });
    else active.value.queryText.value = target.value;
  }
}

/** 清空搜索与筛选条件。 */
function clearQuery(): void {
  active.value.queryText.value = '';
  active.value.setUntagged(false);
}

/** 展开或收起高级查询面板。 */
function toggleQueryPanel(): void {
  queryOpen.value = !queryOpen.value;
}

/** 等目录结果和虚拟行布局就绪后再滚到目标文件。 */
const spaceTree = ref<InstanceType<typeof SpaceTree>>();
const fileList = ref<InstanceType<typeof FileList>>();
const pendingReveal = ref<string | null>(null);
/** 文件列表使用当前目录，树节点使用松手时的路径。 */
async function transferFiles(payload: FileDrop, path = active.value.selectedSpace.value ?? ''): Promise<void> {
  const current = active.value;
  if (current.busy.value) return;
  const id = demo.value
    ? 'ids' in payload && demo.value.moveFiles(payload.ids, path)
    : await real.value?.transferFiles(payload, path);
  if (!id || current !== active.value) return;
  spaceTree.value?.reveal(path);
  selectionAnchor.value = id;
  pendingReveal.value = id;
}

function revealDirectory(): void {
  const current = active.value;
  const file = current.activeFile.value;
  if (!file || current.busy.value) return;
  current.revealDirectory();
  spaceTree.value?.reveal(file.space);
  selectionAnchor.value = file.id;
  pendingReveal.value = file.id;
}
watch([pendingReveal, () => active.value.busy.value], ([id, busy]) => {
  if (!id || busy) return;
  pendingReveal.value = null;
  if (active.value.activeFileId.value === id) fileList.value?.revealActive();
}, { flush: 'post' });

/** 选中某个目录范围；null 回到全部目录。 */
function onSelectSpace(path: string | null): void {
  active.value.selectedSpace.value = path;
}

/** 点击面包屑切换目录。 */
function onSelectCrumb(path: string | null): void {
  active.value.selectedSpace.value = path;
}

/** 勾选/取消勾选一个文件。 */
function onToggle(fileId: string): void {
  active.value.toggleSelect(fileId);
  selectionAnchor.value = fileId;
}

/** 全选或取消全选当前结果。 */
function onToggleAll(): void {
  active.value.toggleSelectAllVisible();
  selectionAnchor.value = null;
}

/**
 * 点击文件主体：独占选中、Ctrl 追加选中、Shift 连选，并切换右侧详情。
 * 普通点击把选择收敛到当前文件；Ctrl/Cmd 点击只切换该文件；Shift 点击按当前结果顺序连选。
 */
function onActivate(fileId: string, event: MouseEvent): void {
  const current = active.value;
  if (event.shiftKey) {
    const rows = current.rows.value;
    const anchorId = selectionAnchor.value ?? current.activeFileId.value ?? fileId;
    const anchorIndex = rows.findIndex((row) => row.id === anchorId);
    const targetIndex = rows.findIndex((row) => row.id === fileId);
    if (anchorIndex >= 0 && targetIndex >= 0) {
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      current.setSelection(rows.slice(start, end + 1).map((row) => row.id));
    } else {
      current.setSelection([fileId]);
      selectionAnchor.value = fileId;
    }
  } else if (event.ctrlKey || event.metaKey) {
    current.toggleSelect(fileId);
    selectionAnchor.value = fileId;
  } else {
    current.setSelection([fileId]);
    selectionAnchor.value = fileId;
  }
  current.setActiveFile(fileId);
}

/** 清空当前选择。 */
function onClearSelection(): void {
  active.value.setSelection([]);
  selectionAnchor.value = null;
}

/** 拖拽赋标：只作用在松手的那一个文件上。 */
function onDropPayload(fileId: string, payload: DragPayload | null): void {
  if (payload !== null) {
    active.value.dropOnFile(fileId, payload);
  }
}

/** 点击标签按名称筛选（再点一次取消）。 */
function onFilterTag(name: string): void {
  active.value.filterByTag(name);
}

/** 当前拖拽载荷能解析出的单个标签名；不能作为筛选或组标签时返回 null。 */
function draggedTagName(): string | null {
  return tagNameOfDragPayload(
    getDragPayload(),
    active.value.tagsInUse.value.map((entry) => entry.tag),
  );
}

/** 标签拖拽物进入搜索栏：能解析出单个标签名时才允许放下。 */
function onSearchDragOver(event: DragEvent): void {
  if (draggedTagName() === null) {
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  searchDropActive.value = true;
}

/** 拖拽物离开搜索栏：只有真正离开整个搜索栏才取消高亮。 */
function onSearchDragLeave(event: DragEvent): void {
  const current = event.currentTarget;
  if (
    current instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    current.contains(event.relatedTarget)
  ) {
    return;
  }
  searchDropActive.value = false;
}

/** 在搜索栏松手：把拖来的标签设为当前筛选，替换原来的搜索内容。 */
function onSearchDrop(event: DragEvent): void {
  if (draggedTagName() === null) {
    return;
  }
  event.preventDefault();
  searchDropActive.value = false;
  const payload = takeDragPayload();
  const name = tagNameOfDragPayload(
    payload,
    active.value.tagsInUse.value.map((entry) => entry.tag),
  );
  if (name !== null) {
    active.value.searchByTag(name);
  }
}

/** 把标签拖到常用组：解析出单个标签名后交给状态层加入该组，必要时创建同名预设。 */
function onDropTagOnGroup(groupId: string, payload: DragPayload): void {
  const name = tagNameOfDragPayload(
    payload,
    active.value.tagsInUse.value.map((entry) => entry.tag),
  );
  if (name === null) {
    active.value.feedback.value = { ok: false, message: t('workspace.singleTagOnly') };
    return;
  }
  void active.value.addTagToGroup(groupId, name);
}

/** 拖拽结束或取消时清除搜索栏的可放下高亮。 */
function onWindowDragEnd(): void {
  searchDropActive.value = false;
}

/** 侧栏标签的加号：追加给当前选中的文件。 */
function onAssignTag(name: string): void {
  void active.value.applyNames([name], 'append');
}

/** 右侧移除当前文件的一个标签。 */
function onRemoveActiveTag(name: string): void {
  active.value.removeActiveTag(name);
}

/** 多选时右侧快捷添加与批量工具条使用相同的目标集合。 */
function onAddTagToActive(name: string): void {
  const fileId = active.value.activeFileId.value;
  if (fileId === null) {
    return;
  }
  const targets = active.value.selectedCount.value > 1 ? active.value.selectedIds.value : [fileId];
  void active.value.applyNames([name], 'append', targets);
}

/** 拖到右侧预览面板：赋给当前文件。 */
function onPreviewDrop(payload: DragPayload | null): void {
  const fileId = active.value.activeFileId.value;
  if (payload !== null && fileId !== null) {
    active.value.dropOnFile(fileId, payload);
  }
}

/** 右键编辑标签时聚焦当前选择对应的工具条。 */
const batchBar = ref<InstanceType<typeof BatchTagBar>>();
function showFileFeedback(ok: boolean, message: string): void {
  active.value.feedback.value = { ok, message };
}

/** 用系统默认程序打开当前文件；示例模式没有本机原件，不提供入口。 */
function onOpenActiveFile(): void {
  const fileId = active.value.activeFileId.value;
  if (fileId === null) {
    return;
  }
  void real.value?.openFile(fileId);
}

/** 切换项目：关闭当前项目并回到项目选择页。 */
const closingProject = ref(false);
async function onSwitchProject(): Promise<void> {
  if (closingProject.value || active.value.busy.value) return;
  if (mode.value === 'demo') {
    clearTagDrafts();
    switcher.closeProject();
    hiddenGroups.value = readHiddenGroups();
    viewMode.value = readViewMode();
    switcher.enterReal();
    return;
  }
  closingProject.value = true;
  try {
    await closeProjectDirectory(switcher.projectPath.value);
  } catch {
    window.alert(t('workspace.closeConfirmFailed'));
  } finally {
    closingProject.value = false;
    clearTagDrafts();
    switcher.closeProject();
  }
}

/** 项目选择页：按输入路径打开项目。 */
function onOpenProject(path: string): void {
  void switcher.openProject(path);
}

/** 项目选择页：打开默认项目目录。 */
function onOpenDefaultProject(): void {
  void switcher.openDefaultProject();
}

/** 项目选择页：调起桌面目录选择器，选中后直接打开。 */
async function onPickDirectory(): Promise<void> {
  const picked = await switcher.pickProjectDirectory();
  if (picked !== null) {
    await switcher.openProject(picked);
  }
}

/** 项目选择页：按当前项目根重试。 */
function onRetryProject(): void {
  void switcher.retry();
}

/** 项目选择页：初始化当前空项目。 */
function onInitializeProject(): void {
  void switcher.real.value?.initialize();
}

/** 项目选择页：重新选择目录（关闭当前选择回到输入状态）。 */
function onBackToPicker(): void {
  clearTagDrafts();
  switcher.closeProject();
}

/** 维护弹窗：重新扫描。 */
/** 手工刷新后让主进程按磁盘实际修改时间复核缓存。 */
const thumbnailEpoch = ref(0);
async function onMaintenanceRefresh(): Promise<void> {
  await real.value?.refresh();
  thumbnailEpoch.value++;
}

/** 维护弹窗：扫描未纳管原件。 */
function onMaintenanceLoadCandidates(): void {
  void real.value?.loadCandidates();
}

/** 维护弹窗：统一提交本次勾选。 */
function onMaintenanceAdopt(paths: string[]): void {
  void real.value?.adopt(paths);
}

/** 维护弹窗：重建索引。 */
function onMaintenanceRebuild(): void {
  void real.value?.rebuild();
}

/** 维护弹窗：提交缺失原件的重新绑定。 */
function onMaintenanceRebind(fileId: string, relativePath: string): void {
  void real.value?.rebind(fileId, relativePath);
}

/** 全局按键：Esc 关闭管理弹窗；Ctrl/Cmd+F 聚焦搜索框。 */
function onWindowKeydown(event: KeyboardEvent): void {
  if (imageSearchOpen.value) return;
  if (editingTag.value) return;
  if (event.key === 'Escape' && managerOpen.value) {
    managerOpen.value = false;
    return;
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    event.key.toLowerCase() === 'f' &&
    isReady.value &&
    !managerOpen.value &&
    !maintenanceOpen.value
  ) {
    event.preventDefault();
    searchInput.value?.focus();
    searchInput.value?.select();
  }
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown);
  window.addEventListener('dragend', onWindowDragEnd);
  window.addEventListener('resize', applyWidthLimits);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown);
  window.removeEventListener('dragend', onWindowDragEnd);
  window.removeEventListener('resize', applyWidthLimits);
  bodyObserver?.disconnect();
  bodyObserver = null;
  switcher.real.value?.invalidateSession();
});
</script>

<template>
  <div class="workspace">
    <ProjectPicker
      v-if="showPicker"
      :phase="switcher.phase.value"
      :failure="switcher.failure.value"
      :location-draft="switcher.locationDraft.value"
      :project-path="switcher.projectPath.value"
      :project-name="switcher.projectName.value"
      :init-name="switcher.initName.value"
      :busy="pickerBusy"
      :feedback="pickerFeedback"
      @update:location-draft="(value) => (switcher.locationDraft.value = value)"
      @update:init-name="(value) => (switcher.initName.value = value)"
      @open="onOpenProject"
      @open-default="onOpenDefaultProject"
      @pick="onPickDirectory"
      @retry="onRetryProject"
      @initialize="onInitializeProject"
      @back="onBackToPicker"
      @demo="startTutorial"
    />

    <template v-else-if="isReady">
      <header class="ws-topbar">
        <div class="ws-topbar__lead">
          <button
            type="button"
            class="ws-project"
            :disabled="closingProject || active.busy.value"
            :aria-label="t('workspace.switchProject')"
            :title="
              switcher.projectPath.value
                ? t('workspace.switchProjectTitle', { path: switcher.projectPath.value })
                : t('workspace.switchProject')
            "
            @click="onSwitchProject"
          >
            <span class="ws-project__icon" aria-hidden="true"><AppIcon name="arrow-left" :size="16" /></span>
            <span class="ws-project__name">{{ switcher.projectName.value }}</span>
            <span v-if="mode === 'demo'" class="ws-project__tag">{{ t('workspace.demoOnly') }}</span>
          </button>
        </div>

        <div
          class="ws-search"
          :class="{ 'is-drop-target': searchDropActive }"
          @dragover="onSearchDragOver"
          @dragleave="onSearchDragLeave"
          @drop="onSearchDrop"
        >
          <AppIcon name="search" :size="15" class="ws-search__icon" />
          <input
            ref="searchInput"
            class="ws-search__input"
            type="text"
            :value="active.queryText.value"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('workspace.searchPlaceholder')"
            :aria-label="t('workspace.searchAria')"
            @input="onQueryInput($event)"
            @keydown.enter="!$event.isComposing && onQueryInput($event, true)"
          />
          <button
            v-if="active.queryText.value || active.untagged.value"
            type="button"
            class="ws-search__clear" data-tutorial="clear"
            :title="t('workspace.clearSearch')"
            :aria-label="t('workspace.clearSearch')"
            @click="clearQuery"
          >
            <AppIcon name="x" :size="13" />
          </button>
          <button type="button" class="ws-search__advanced ws-untagged"
            :class="{ 'is-active': active.untagged.value }" :aria-pressed="active.untagged.value"
            :title="t('workspace.untaggedTitle')" @click="active.setUntagged(!active.untagged.value)">{{ t('workspace.untagged') }}</button>
          <button
            type="button"
            class="ws-search__advanced"
            :class="{ 'is-active': queryOpen }"
            :aria-expanded="queryOpen"
            aria-controls="ws-query-panel"
            :title="t('workspace.advancedQuery')"
            @click="toggleQueryPanel"
          >
            <AppIcon name="sliders" :size="14" />
            <span>{{ t('workspace.advancedQuery') }}</span>
            <span v-if="active.queryError.value" class="ws-search__dot" aria-hidden="true"></span>
          </button>
        </div>

        <button v-if="real" type="button" class="th-btn th-btn--sm ws-image-search"
          :title="t('visual.title')" :aria-label="t('visual.title')" aria-haspopup="dialog"
          :disabled="!switcher.indexReady.value || active.busy.value" @click="imageSearchOpen = true">
          <AppIcon name="image" :size="16" />
          <span>{{ t('visual.title') }}</span>
          <small v-if="imageProgress">{{ imageProgress }}</small>
        </button>

        <div class="ws-topbar__actions">
            <button
              data-tutorial="manage"
              type="button"
              class="th-btn th-btn--ghost th-btn--sm"
              :title="t('workspace.manageTagsTitle')"
              @click="editName = undefined; managerOpen = true; tutorial?.openManager()"
            >
              <AppIcon name="tag" :size="14" />
              <span>{{ t('workspace.manageTags') }}</span>
            </button>
            <button
              type="button"
              class="th-btn th-btn--ghost th-btn--sm"
              data-tutorial="scan"
              :title="demo ? t('tutorial.simulation') : t('workspace.maintenanceTitle')"
              @click="maintenanceOpen = true"
            >
              <AppIcon name="wrench" :size="14" />
              <span>{{ t('workspace.maintenance') }}</span>
              <span v-if="maintenanceBadge > 0" class="th-badge th-badge--warn">{{ maintenanceBadge }}</span>
            </button>
          <button class="th-btn th-btn--ghost th-btn--sm" :title="t('workspace.settings')" @click="openSettings()">
            <AppIcon name="settings" :size="14" />{{ t('workspace.settings') }}
          </button>
        </div>
      </header>

      <TutorialGuide v-if="tutorial" :key="demoSession" :tutorial="tutorial"
        :suspended="!!editingTag || maintenanceOpen"
        @exit="onSwitchProject" @restart="startTutorial" />
      <div :key="'body-' + demoSession" ref="bodyEl" class="ws-body"
        :class="{ 'is-resizing': resizing !== null, 'is-guided': tutorial && tutorial.step.value !== 'free' }">
        <aside class="ws-sidebar" :aria-label="t('workspace.navAria')" :style="{ width: `${widths.sidebar}px` }">
          <SpaceTree ref="spaceTree"
            :allow-transfer="!!demo || switcher.indexReady.value" :internal-only="!!demo"
            @transfer="transferFiles"
            :node="active.spaceTree.value"
            :selected-space="active.selectedSpace.value"
            :busy="active.busy.value"
            :add-space="active.addSpace"
            @select="onSelectSpace"
          />
          <TagPanel
            :groups="visibleGroups"
            :used-tags="active.usedTags.value"
            :query-text="active.queryText.value"
            :add-group-tag="active.addTagToGroup"
            @edit-tag="onEditTag"
            :busy="active.busy.value"
            @filter-tag="onFilterTag"
            @assign-tag="onAssignTag"
            @drop-tag="onDropTagOnGroup"
          />
        </aside>

        <div
          class="ws-resizer"
          :class="{ 'is-active': resizing === 'left' }"
          role="separator"
          aria-orientation="vertical"
          :aria-label="t('workspace.resizerLeft')"
          :aria-valuenow="widths.sidebar"
          :aria-valuemin="SIDEBAR_MIN_WIDTH"
          :aria-valuemax="SIDEBAR_MAX_WIDTH"
          tabindex="0"
          @pointerdown="beginResize('left', $event)"
          @pointermove="onResizeMove"
          @pointerup="finishResize($event)"
          @pointercancel="finishResize($event)"
          @lostpointercapture="finishResize($event)"
          @keydown="onResizeKeydown('left', $event)"
        ></div>

        <main class="ws-main">
          <section
            v-if="queryOpen"
            id="ws-query-panel"
            class="ws-query-panel"
            :aria-label="t('workspace.advancedQuery')"
          >
            <div class="ws-query-panel__head">
              <h2 class="ws-query-panel__title">
                <AppIcon name="sliders" :size="14" />
                {{ t('workspace.advancedQuery') }}
              </h2>
              <button
                type="button"
                class="th-icon-btn"
                :title="t('workspace.collapseAdvanced')"
                :aria-label="t('workspace.collapseAdvanced')"
                @click="queryOpen = false"
              >
                <AppIcon name="x" :size="14" />
              </button>
            </div>
            <QueryEditor
              v-model="active.queryText.value"
              :tags="active.tagOptions.value"
              :spaces="active.spaceOptions.value"
            />
            <p v-if="active.queryError.value" class="ws-query-panel__error" role="alert">
              {{ t('workspace.queryErrorSuffix', { error: active.queryError.value }) }}
            </p>
          </section>

          <div
            v-if="mode === 'real' && !switcher.indexReady.value"
            class="ws-banner ws-banner--warn"
            role="alert"
          >
            <AppIcon name="alert" :size="15" />
            <span>{{ t('maint.index.notReadyText') }}</span>
            <button
              type="button"
              class="th-btn th-btn--sm"
              :disabled="active.busy.value"
              @click="onMaintenanceRebuild"
            >
              {{ t('maint.index.rebuild') }}
            </button>
          </div>

          <section class="ws-files" :aria-label="t('workspace.filesAria')">
            <header class="ws-files__head">
              <nav class="ws-crumbs" :aria-label="t('workspace.crumbsAria')">
                <template v-for="(crumb, index) in crumbs" :key="crumb.path ?? 'root'">
                  <AppIcon
                    v-if="index > 0"
                    name="chevron-right"
                    :size="12"
                    class="ws-crumbs__sep"
                  />
                  <button
                    type="button"
                    class="ws-crumbs__item"
                    :class="{ 'is-current': index === crumbs.length - 1 }"
                    :title="crumb.path || t('space.root')"
                    @click="onSelectCrumb(crumb.path)"
                  >
                    {{ crumb.label }}
                  </button>
                </template>
              </nav>

              <span class="ws-files__count">{{ countText }}</span>

              <label class="ws-select-all" :title="t('workspace.selectAllTitle')">
                <input
                  type="checkbox"
                  :checked="active.allVisibleSelected.value"
                  :indeterminate.prop="someSelected"
                  :disabled="active.rows.value.length === 0"
                  :aria-label="t('workspace.selectAllTitle')"
                  @change="onToggleAll"
                />
                <span>{{ t('workspace.selectAll') }}</span>
              </label>

              <div class="ws-view-toggle" role="group" :aria-label="t('workspace.viewGroupAria')">
                <button
                  type="button"
                  :class="{ 'is-active': viewMode === 'list' }"
                  :aria-pressed="viewMode === 'list'"
                  :title="t('workspace.viewList')"
                  :aria-label="t('workspace.viewList')"
                  @click="setViewMode('list')"
                >
                  <AppIcon name="list" :size="15" />
                </button>
                <button
                  type="button"
                  :class="{ 'is-active': viewMode === 'grid' }"
                  :aria-pressed="viewMode === 'grid'"
                  :title="t('workspace.viewGrid')"
                  :aria-label="t('workspace.viewGrid')"
                  @click="setViewMode('grid')"
                >
                  <AppIcon name="grid" :size="15" />
                </button>
              </div>
            </header>

            <FileList ref="fileList"
              :allow-transfer="!!real && switcher.indexReady.value"
              @transfer="transferFiles"
              :thumbnail-epoch="thumbnailEpoch"
              :real-project="mode === 'real'"
              :rename-file="real?.renameFile"
              :delete-file="real?.deleteFile"
              :operation-error="feedback && !feedback.ok ? feedback.message : ''"
              @open="real?.openFile($event)"
              @edit-tags="batchBar?.begin($event)"
              @feedback="showFileFeedback"
              :browsing="active.browsing.value"
              @browse="active.browse"
              :rows="active.rows.value"
              :selected-ids="active.selectedIds.value"
              :active-file-id="active.activeFileId.value"
              :has-more="active.hasMore.value"
              :busy="active.busy.value"
              :view-mode="viewMode"
              @toggle="onToggle"
              @activate="onActivate"
              @drop-payload="onDropPayload"
              @load-more="active.loadMore"
            >
              <template v-if="real && !active.selectedSpace.value && !active.untagged.value && !active.queryText.value && switcher.indexReady.value" #empty>
                <strong>{{ t('workspace.empty.title') }}</strong>
                <p>{{ t('workspace.empty.text') }}</p>
                <button type="button" class="th-btn th-btn--primary" :disabled="active.busy.value"
                  @click="maintenanceOpen = true; onMaintenanceLoadCandidates()">
                  <AppIcon name="folder-open" :size="16" /> {{ t('workspace.empty.scan') }}
                </button>
              </template>
            </FileList>
            <!-- 工具条出现在列表下方，首次单击不推移文件行，避免第二次点击选中另一行。 -->
            <BatchTagBar v-if="active.selectedCount.value > 0" ref="batchBar"
              :selected-count="active.selectedCount.value" :busy="active.busy.value"
              :apply="active.applyNames" @clear-selection="onClearSelection" />
          </section>
        </main>

        <div
          class="ws-resizer"
          :class="{ 'is-active': resizing === 'right' }"
          role="separator"
          aria-orientation="vertical"
          :aria-label="t('workspace.resizerRight')"
          :aria-valuenow="widths.preview"
          :aria-valuemin="PREVIEW_MIN_WIDTH"
          :aria-valuemax="PREVIEW_MAX_WIDTH"
          tabindex="0"
          @pointerdown="beginResize('right', $event)"
          @pointermove="onResizeMove"
          @pointerup="finishResize($event)"
          @pointercancel="finishResize($event)"
          @lostpointercapture="finishResize($event)"
          @keydown="onResizeKeydown('right', $event)"
        ></div>

        <aside class="ws-preview" :aria-label="t('workspace.previewAria')" :style="{ width: `${widths.preview}px` }">
          <FileDetail @reveal="revealDirectory"
            :save-note="active.saveNote"
            :selected-count="active.selectedCount.value"
            :file="active.activeFile.value"
            :tags="active.activeFileTags.value"
            :preview="active.preview.value"
            :busy="active.busy.value"
            :can-open="mode === 'real'"
            @remove-tag="onRemoveActiveTag"
            @reorder-tags="active.activeFileId.value && active.reorderTags(active.activeFileId.value, $event)"
            @add-tag="onAddTagToActive"
            @drop-payload="onPreviewDrop"
            @open="onOpenActiveFile"
          />
        </aside>
      </div>

      <footer class="ws-statusbar">
        <p
          class="ws-statusbar__feedback"
          :class="{ 'is-error': feedback && !feedback.ok }"
          role="status"
        >
          <AppIcon v-if="feedback" :name="feedback.ok ? 'check' : 'alert'" :size="12" />
          <AppIcon v-else name="info" :size="12" />
          <span>{{ feedbackText || idleHint }}</span>
        </p>
        <span class="ws-statusbar__meta">
          <span v-if="active.selectedCount.value > 0" class="ws-statusbar__sel">
            {{ t('workspace.selectedCount', { count: active.selectedCount.value }) }}
          </span>
          <span>{{ countText }}</span>
        </span>
      </footer>

      <Teleport to="body">
        <div
          v-if="managerOpen && lexicon"
          class="th-modal"
          role="presentation"
          @click.self="managerOpen = false"
        >
          <section
            class="th-modal__panel th-modal__panel--wide"
            role="dialog"
            aria-modal="true"
            :aria-label="t('workspace.managerAria')"
          >
            <header class="th-modal__head">
              <h2 class="th-modal__title">
                <AppIcon name="settings" :size="16" />
                {{ t('workspace.managerAria') }}
              </h2>
              <button
                type="button"
                class="th-icon-btn"
                :title="t('workspace.close')"
                :aria-label="t('workspace.managerCloseAria')"
                @click="managerOpen = false"
              >
                <AppIcon name="x" :size="15" />
              </button>
            </header>
            <div class="th-modal__body ws-manager-modal">
              <TagManager
                :edit-name="editName"
                :tags="lexicon.tags.value"
                :groups="lexicon.groups.value"
                :hidden-groups="hiddenGroups"
                @toggle-group="toggleGroup"
                @edit-tag="editingTagId = $event"
                :busy="active.busy.value"
                :index-ready="!!demo || switcher.indexReady.value"
                :lexicon="lexicon"
              />
            </div>
          </section>
        </div>
      </Teleport>

      <TagEditor
        v-if="editingTag && lexicon"
        :key="editingTag.id"
        :tag="editingTag"
        :lexicon="lexicon"
        :busy="active.busy.value"
        :index-ready="!!demo || switcher.indexReady.value"
        :guided="tutorial?.step.value === 'edit'"
        :error="feedback && !feedback.ok ? feedback.message : ''"
        @saved="tutorial?.savedTag()"
        @close="editingTagId = ''"
      >
        <div v-if="tutorial?.step.value === 'edit'" class="th-alert">
          <span>{{ t('tutorial.edit.hint') }}</span>
          <button type="button" class="th-btn th-btn--sm" @click="tutorial.skip">{{ t('tutorial.skip') }}</button>
          <button type="button" class="th-btn th-btn--sm" @click="onSwitchProject">{{ t('tutorial.exit') }}</button>
        </div>
      </TagEditor>

      <ImageSearch v-if="real && isReady" ref="imageSearch" v-model="imageSearchOpen"
        :project-id="real.projectId.value" :maintenance-open="maintenanceOpen"
        @maintenance="maintenanceOpen = true"
        v-model:background="imageProgress"
        :files="real.imageFiles.value" :root="real.projectRoot.value" :locate="revealImage" />

      <DemoMaintenance v-if="maintenanceOpen && tutorial" :guided="tutorial.step.value === 'scan'"
        @close="maintenanceOpen = false" @finish="maintenanceOpen = false; tutorial.finishScan()"
        @skip="tutorial.skip" @exit="onSwitchProject" />

      <MaintenanceDialog
        v-if="maintenanceOpen && real"
        :image-index="imageSearch"
        :image-count="real.imageFiles.value.length"
        @image-action="imageSearch?.maintain($event)"
        :missing-files="missingFiles"
        :candidates="candidatesNewPaths"
        :candidates-scanned="candidatesScanned"
        :progress="real.progress.value"
        @stop="real.stopMaintenance()"
        :busy="active.busy.value"
        :index-ready="switcher.indexReady.value"
        :feedback="feedback"
        @close="maintenanceOpen = false"
        @refresh="onMaintenanceRefresh"
        @load-candidates="onMaintenanceLoadCandidates"
        @adopt="onMaintenanceAdopt"
        @rebuild="onMaintenanceRebuild"
        @rebind="onMaintenanceRebind"
      />
    </template>
  </div>
</template>

<style scoped>
.workspace {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  background: var(--th-bg);
  color: var(--th-text);
  font-size: 13px;
  line-height: 1.5;
  overflow: hidden;
}

/* ---------- 顶栏 ---------- */

.ws-topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
  height: var(--th-toolbar-height);
  padding: 0 10px 0 8px;
  border-bottom: 1px solid var(--th-border);
  background: var(--th-surface);
}

.ws-topbar__lead {
  display: flex;
  align-items: center;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 240px;
}

.ws-project {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  height: 32px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--th-text);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease;
}

button.ws-project:hover {
  border-color: var(--th-border);
  background: var(--th-surface-muted);
}

button.ws-project:disabled {
  cursor: default;
}

.ws-project__icon {
  display: inline-flex;
  flex: none;
  color: var(--th-accent);
}

.ws-project__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-project__tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--th-warning-soft);
  color: var(--th-warning);
  font-size: 10.5px;
  font-weight: 600;
}

.ws-search {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 280px;
  max-width: 640px;
  height: 32px;
  margin-inline: auto;
  padding: 0 4px 0 9px;
  border: 1px solid var(--th-border);
  border-radius: 8px;
  background: var(--th-surface-muted);
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease,
    background-color 0.12s ease;
}

.ws-search:has(+ .ws-image-search) {
  margin-inline-end: 0;
}

.ws-image-search {
  flex: none;
  margin-inline-end: auto;
}

.ws-search:focus-within {
  border-color: var(--th-accent);
  background: var(--th-surface);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.ws-search.is-drop-target {
  border-color: var(--th-accent);
  background: var(--th-accent-softer);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.ws-search__icon {
  flex: none;
  color: var(--th-text-faint);
}

.ws-search__input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--th-text);
  font-size: 12.5px;
  outline: none;
}

.ws-search__input::placeholder {
  color: var(--th-text-faint);
}

.ws-search__clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--th-text-faint);
  cursor: pointer;
}

.ws-search__clear:hover {
  background: var(--th-nav-hover);
  color: var(--th-text);
}

.ws-search__advanced {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--th-text-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  position: relative;
}

.ws-untagged { white-space: nowrap; }
.ws-search__advanced:hover {
  background: var(--th-nav-hover);
  color: var(--th-text);
}

.ws-search__advanced.is-active {
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.ws-search__dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--th-danger);
}

.ws-topbar__actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: none;
}

/* ---------- 主体三栏 ---------- */

.ws-body {
  display: flex;
  flex: 1;
  align-items: stretch;
  min-height: 0;
  overflow-x: auto;
  overflow-y: hidden;
}

/* 教学目标居中时，窄窗口中换行的排序和分页栏不能盖住文件。 */
.ws-body.is-guided :deep(.file-list__toolbar),
.ws-body.is-guided :deep(.file-list__pager) {
  position: static;
}

.ws-body.is-resizing {
  cursor: col-resize;
  user-select: none;
}

/* 左右侧栏宽度由拖动状态以内联宽度给出；这里保留最小宽度，防止拖过头或窗口过窄。 */
.ws-sidebar {
  flex: none;
  width: var(--th-sidebar-width);
  min-width: 180px;
  overflow-y: auto;
  background: var(--th-nav);
  padding-bottom: 12px;
}

.ws-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-width: 360px;
  min-height: 0;
  background: var(--th-surface);
}

.ws-preview {
  display: flex;
  flex: none;
  width: var(--th-preview-width);
  min-width: 260px;
  min-height: 0;
  background: var(--th-surface);
}

.ws-resizer {
  position: relative;
  flex: none;
  width: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: col-resize;
  touch-action: none;
  outline: none;
}

.ws-resizer::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--th-border);
  transition:
    width 0.12s ease,
    background-color 0.12s ease;
}

.ws-resizer:hover::before,
.ws-resizer:focus-visible::before,
.ws-resizer.is-active::before {
  width: 2px;
  background: var(--th-accent);
}

.ws-resizer:focus-visible {
  background: var(--th-accent-softer);
}

.ws-preview > * {
  flex: 1;
  min-width: 0;
}

/* ---------- 高级查询面板 ---------- */

.ws-query-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 0 1 auto;
  max-height: 52%;
  padding: 8px 12px 12px;
  overflow-y: auto;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-surface);
  box-shadow: var(--th-shadow-sm);
}

.ws-query-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ws-query-panel__title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.ws-query-panel__title .app-icon {
  color: var(--th-accent);
}

.ws-query-panel__error {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--th-radius-sm);
  background: var(--th-danger-soft);
  color: var(--th-danger);
  font-size: 12.5px;
  line-height: 1.55;
}

/* ---------- 提示条 ---------- */

.ws-banner {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  flex: none;
  padding: 7px 10px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.55;
}

.ws-banner .app-icon {
  margin-top: 2px;
  flex: none;
}

.ws-banner strong {
  margin-inline-end: 4px;
}

.ws-banner--warn {
  align-items: center;
  border: 1px solid #f0d7b0;
  background: var(--th-warning-soft);
  color: var(--th-warning);
}

.ws-banner--warn .th-btn {
  margin-inline-start: auto;
  flex: none;
}

/* ---------- 文件区 ---------- */

.ws-files {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.ws-files__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 40px;
  padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--th-border);
  background: var(--th-surface);
}

.ws-crumbs {
  display: flex;
  align-items: center;
  gap: 0;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
}

.ws-crumbs__sep {
  flex: none;
  color: var(--th-text-faint);
}

.ws-crumbs__item {
  flex: 0 1 auto;
  min-width: 0;
  height: 26px;
  padding: 0 6px;
  overflow: hidden;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--th-text-muted);
  font: inherit;
  font-size: 12.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.ws-crumbs__item:hover {
  background: var(--th-surface-muted);
  color: var(--th-text);
}

.ws-crumbs__item.is-current {
  color: var(--th-text);
  font-weight: 600;
}

.ws-files__count {
  flex: none;
  color: var(--th-text-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ws-select-all {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  height: 26px;
  padding: 0 6px;
  border-radius: 6px;
  color: var(--th-text-muted);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.ws-select-all:hover {
  background: var(--th-surface-muted);
}

.ws-select-all input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--th-accent);
  cursor: pointer;
}

.ws-select-all input:disabled {
  cursor: default;
  opacity: 0.5;
}

.ws-view-toggle {
  display: inline-flex;
  gap: 2px;
  flex: none;
  padding: 2px;
  border: 1px solid var(--th-border);
  border-radius: 8px;
  background: var(--th-surface-muted);
}

.ws-view-toggle button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--th-text-muted);
  cursor: pointer;
}

.ws-view-toggle button:hover {
  color: var(--th-text);
}

.ws-view-toggle button.is-active {
  background: var(--th-surface);
  color: var(--th-accent-strong);
  box-shadow: var(--th-shadow-sm);
}

/* ---------- 状态栏 ---------- */

.ws-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex: none;
  height: var(--th-statusbar-height);
  padding: 0 12px;
  border-top: 1px solid var(--th-border);
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 11.5px;
}

.ws-statusbar__feedback {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.ws-statusbar__feedback .app-icon {
  flex: none;
  color: var(--th-accent);
}

.ws-statusbar__feedback span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.ws-statusbar__feedback.is-error {
  color: var(--th-danger);
}

.ws-statusbar__feedback.is-error .app-icon {
  color: var(--th-danger);
}

.ws-statusbar__meta {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: none;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ws-statusbar__sel {
  color: var(--th-accent-strong);
  font-weight: 600;
}

.ws-statusbar__dot {
  color: var(--th-text-faint);
}

/* ---------- 管理弹窗内容 ---------- */

.ws-manager-modal :deep(.tag-manager__title) {
  display: none;
}

/* ---------- 窄屏 ---------- */

@media (max-width: 1180px) {
  .ws-search__advanced span,
  .ws-image-search span {
    display: none;
  }
}

@media (max-width: 960px) {
  .ws-topbar__actions .th-btn span {
    display: none;
  }
}
</style>
