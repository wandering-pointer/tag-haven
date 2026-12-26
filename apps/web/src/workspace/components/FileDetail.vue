<script setup lang="ts">
/**
 * 右侧预览面板：预览内容、快速赋标与详细信息。
 *
 * - 预览只按原样展示文本或受限图片，不解析、不执行；图片可放大、缩小与恢复适应面板。
 *   滚轮以光标为中心缩放，拖动图片可查看放大后的局部。
 * - 快速赋标：输入框在标签列表上方，输入标签名回车添加到此文件；
 *   标签胶囊不再点击筛选，可在列表内拖动调整顺序，也可拖到搜索栏、常用组等位置，也可点 × 移除；
 *   也接受从左侧拖来的标签或常用组。
 * - 详细信息默认展开，可折叠。
 * - 真实项目的原件可用系统默认程序打开；缺失原件的文件不提供入口。
 */
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import { canOpenDocument } from '@tag-haven/shared';
import { fileKindLabel, fileKindOf } from '../../components/ui';
import { t } from '../../i18n';
import type { ProjectTag } from '../../api/project';
import { ROOT_SPACE_PATH, rootSpaceText } from '../constants';
import { clearDragPayload, startNameDrag, takeDragPayload, type DragPayload } from '../dragState';
import {
  formatImageZoom,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  imageStageFitBox,
  stepImageZoom,
  zoomedImageSize,
  type ImageNaturalSize,
} from '../imageZoom';
import type { DetailFile, PreviewState } from '../types';
import FileTypeIcon from './FileTypeIcon.vue';
import TagPill from './TagPill.vue';

const props = defineProps<{
  /** 正在展示的文件。 */
  file: DetailFile | null;
  /** 文件上实际携带的标签。 */
  tags: ProjectTag[];
  /** 预览状态。 */
  preview: PreviewState;
  /** 是否正在执行写入。 */
  busy: boolean;
  saveNote: (id: string, text: string) => Promise<boolean>;
  selectedCount: number;
  /** 是否允许用系统默认程序打开当前原件；示例模式没有本机原件，不提供入口。 */
  canOpen?: boolean;
}>();

const emit = defineEmits<{
  /** 移除当前文件上的一个标签。 */
  removeTag: [name: string];
  /** 给当前文件添加一个标签。 */
  addTag: [name: string];
  /** 拖到面板上的赋标载荷。 */
  dropPayload: [payload: DragPayload | null];
  /** 文件标签在列表内拖动后的完整新顺序（标签名称数组）。 */
  reorderTags: [tags: string[]];
  /** 请求用系统默认程序打开当前原件。 */
  open: [];
  reveal: [];
}>();

/** 图片展示区域外框的最大高度（像素），与样式里的 max-height 保持一致。 */
const IMAGE_STAGE_MAX_HEIGHT = 300;

/** 图片展示区域的边框宽度（像素），与样式里的 border 保持一致。 */
const IMAGE_STAGE_BORDER_WIDTH = 1;

/** 详细信息是否展开。 */
const detailsOpen = ref(true);

/** 当前图片缩放倍数；1 表示适应面板。 */
const zoom = ref(1);

/** 图片原始像素尺寸；图片尚未解码时为 null。 */
const naturalSize = ref<ImageNaturalSize | null>(null);

/** 图片展示区域元素，用于测量可用宽度并观察面板拖动后的宽度变化。 */
const imageStageEl = ref<HTMLElement | null>(null);

/** 图片展示区域外框宽度（含边框，不受内部滚动条影响），像素。 */
const stageWidth = ref(0);

/** 图片展示区域的尺寸观察器。 */
let stageObserver: ResizeObserver | null = null;

/** 适应面板的可用内容区域：由外框尺寸扣除边框得到，不读取会被滚动条挤占的内容宽度。 */
const imageFitBox = computed(() =>
  imageStageFitBox({
    width: stageWidth.value,
    maxHeight: IMAGE_STAGE_MAX_HEIGHT,
    borderWidth: IMAGE_STAGE_BORDER_WIDTH,
  }),
);

/** 缩放后的展示尺寸；无法计算时返回 null，由样式退回自适应展示。 */
const imageDisplaySize = computed(() => {
  if (naturalSize.value === null) {
    return null;
  }
  return zoomedImageSize(naturalSize.value, imageFitBox.value, zoom.value);
});

/** 相对视口中心的平移量和当前捕获的指针。 */
const pan = reactive({ x: 0, y: 0 });
const drag = ref<{ id: number; x: number; y: number } | null>(null);
/** 图片解码失败时结束加载提示。 */
const decodeFailed = ref(false);

/** 放大时最多拖到图片边缘，小图保持在框内。 */
function moveImage(x: number, y: number): void {
  const size = imageDisplaySize.value;
  if (!size) return;
  const limitX = Math.abs(size.width - imageFitBox.value.maxWidth) / 2;
  const limitY = Math.abs(size.height - imageFitBox.value.maxHeight) / 2;
  pan.x = Math.min(limitX, Math.max(-limitX, x));
  pan.y = Math.min(limitY, Math.max(-limitY, y));
}

watch(stageWidth, () => moveImage(pan.x, pan.y));

/** 捕获指针后即使移出预览框也能持续拖动。 */
function startDrag(event: PointerEvent): void {
  if (!naturalSize.value || event.button !== 0 || drag.value) return;
  imageStageEl.value?.setPointerCapture(event.pointerId);
  drag.value = { id: event.pointerId, x: event.clientX - pan.x, y: event.clientY - pan.y };
}

/** 根据按下位置计算偏移，避免拖动时图片跳到指针中心。 */
function dragImage(event: PointerEvent): void {
  const origin = drag.value;
  if (origin?.id === event.pointerId) {
    moveImage(event.clientX - origin.x, event.clientY - origin.y);
  }
}

/** 以图片中心为原点定位，超出预览框的部分裁切。 */
const imageStyle = computed<Record<string, string>>(() => {
  const size = imageDisplaySize.value;
  if (size === null) {
    const empty: Record<string, string> = {};
    return empty;
  }
  return {
    width: `${size.width}px`,
    height: `${size.height}px`,
    transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px))`,
    maxWidth: 'none',
    maxHeight: 'none',
  };
});

/** 缩放百分比文案。 */
const zoomText = computed(() => formatImageZoom(zoom.value));

/** 是否还能继续缩小。 */
const canZoomOut = computed(() => zoom.value > IMAGE_ZOOM_MIN);

/** 是否还能继续放大。 */
const canZoomIn = computed(() => zoom.value < IMAGE_ZOOM_MAX);

/**
 * 测量图片展示区域外框宽度。
 * 取 border-box 尺寸而不是 clientWidth，避免内部滚动条出现后压缩可用宽度、再次触发图片重算。
 */
function measureStage(): void {
  const width = imageStageEl.value?.getBoundingClientRect().width ?? 0;
  if (width !== stageWidth.value) {
    stageWidth.value = width;
  }
}

// 图片展示区域出现或切换时重新观察宽度。
watch(imageStageEl, (el) => {
  stageObserver?.disconnect();
  stageObserver = null;
  if (el !== null && typeof ResizeObserver !== 'undefined') {
    stageObserver = new ResizeObserver(() => measureStage());
    stageObserver.observe(el);
  }
  measureStage();
});

// 切换图片或重新载入预览时回到适应面板，并忘掉上一张图片的原始尺寸。
watch(
  () => (props.preview.kind === 'image' ? props.preview.objectUrl : null),
  () => {
    resetZoom();
    decodeFailed.value = false;
    naturalSize.value = null;
    measureStage();
  },
);

onBeforeUnmount(() => {
  stageObserver?.disconnect();
  stageObserver = null;
});

/** 图片解码完成：记下原始尺寸，按面板可用区域重新计算展示尺寸。 */
function onImageLoad(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLImageElement) {
    naturalSize.value = {
      width: target.naturalWidth,
      height: target.naturalHeight,
    };
  }
  measureStage();
}

/** 调整缩放并让焦点附近的像素留在原位。 */
function changeZoom(direction: 1 | -1, x = 0, y = 0): void {
  const next = stepImageZoom(zoom.value, direction);
  const ratio = next / zoom.value;
  zoom.value = next;
  moveImage(x + (pan.x - x) * ratio, y + (pan.y - y) * ratio);
}

/** 恢复适应面板。 */
function resetZoom(): void {
  pan.x = pan.y = 0;
  drag.value = null;
  zoom.value = 1;
}

/** 普通滚轮和带修饰键的滚轮均可缩放。 */
function onImageWheel(event: WheelEvent): void {
  const rect = imageStageEl.value?.getBoundingClientRect();
  if (!rect || !event.deltaY || !naturalSize.value || drag.value) return;
  changeZoom(event.deltaY < 0 ? 1 : -1,
    event.clientX - rect.left - rect.width / 2,
    event.clientY - rect.top - rect.height / 2,
  );
}

/** 切换预览保留草稿，保存时固定文件标识，避免迟到响应覆盖其他文件。 */
const drafts = reactive(new Map<string, string>());
const note = computed({
  get: () => props.file ? drafts.get(props.file.id) ?? props.file.note ?? '' : '',
  set: (value: string) => { if (props.file) drafts.set(props.file.id, value); },
});
async function commitNote(): Promise<void> {
  const id = props.file?.id;
  const text = note.value;
  if (id && !props.busy && await props.saveNote(id, text) && drafts.get(id) === text) drafts.delete(id);
}

/** 快速赋标输入框内容。 */
const quickInput = ref('');

/** 拖拽物是否悬停在面板上。 */
const dragOver = ref(false);

/** 正在面板内拖动的文件标签名；null 表示当前不是文件标签内部拖动。 */
const draggingTagName = ref<string | null>(null);

/** 内部拖动时的落点：目标标签名与落在目标之前还是之后。 */
const reorderTarget = ref<{ name: string; after: boolean } | null>(null);

/** 当前界面语言下的文件类型名。 */
const kindLabel = computed(() => (props.file ? fileKindLabel(fileKindOf(props.file.name)) : ''));

/** 文件所在目录的显示名。 */
const spaceText = computed(() =>
  props.file && props.file.space !== ROOT_SPACE_PATH ? props.file.space : rootSpaceText(),
);

/** 详情行。 */
const details = computed(() => {
  const file = props.file;
  if (!file) {
    return [];
  }
  const rows = [
    { label: t('detail.field.space'), value: spaceText.value, directory: true },
    { label: t('detail.field.size'), value: file.sizeText },
    { label: t('detail.field.modified'), value: file.modifiedText },
    { label: t('detail.field.updated'), value: file.updatedText },
    {
      label: t('detail.field.present'),
      value: file.present ? t('detail.field.online') : t('detail.field.missing'),
    },
  ];
  if (file.source) {
    rows.push({ label: t('detail.field.sourceTitle'), value: file.source.title });
    rows.push({ label: t('detail.field.sourceUrl'), value: file.source.url });
    rows.push({ label: t('detail.field.sourceTime'), value: file.source.capturedText });
  }
  return rows;
});

/** 提交快速赋标：空输入直接忽略。 */
function onSubmitAdd(): void {
  if (props.busy || props.file === null) {
    return;
  }
  const name = quickInput.value.trim();
  if (name === '') {
    return;
  }
  emit('addTag', name);
  quickInput.value = '';
}

/** 拖拽物进入面板。 */
function onDragOver(): void {
  if (draggingTagName.value !== null) {
    return;
  }
  dragOver.value = true;
}

/** 拖拽物离开面板：只有真正离开整个面板才取消高亮。 */
function onDragLeave(event: DragEvent): void {
  const current = event.currentTarget;
  if (current instanceof HTMLElement && event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) {
    return;
  }
  dragOver.value = false;
}

/** 在面板上松手：把载荷交给上层赋给当前文件。 */
function onDrop(): void {
  dragOver.value = false;
  if (draggingTagName.value !== null) {
    clearDragPayload();
    draggingTagName.value = null;
    reorderTarget.value = null;
    return;
  }
  emit('dropPayload', takeDragPayload());
}

/** 开始拖动文件标签：既保留对外拖出的标签名载荷，也记录内部换序状态。 */
function onTagDragStart(event: DragEvent, name: string): void {
  startNameDrag(event, name);
  if (event.dataTransfer) {
    // 列表内换序用 move，拖到搜索栏或常用组仍按 copy 接收。
    event.dataTransfer.effectAllowed = 'copyMove';
  }
  draggingTagName.value = name;
  reorderTarget.value = null;
  dragOver.value = false;
}

/** 结束拖动文件标签：清理载荷与换序状态。 */
function onTagDragEnd(): void {
  clearDragPayload();
  draggingTagName.value = null;
  reorderTarget.value = null;
}

/** 内部拖动经过某个标签：按指针落在目标左半或右半决定插入位置。 */
function onTagDragOver(event: DragEvent, name: string): void {
  if (draggingTagName.value === null) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (draggingTagName.value === name) {
    reorderTarget.value = null;
    return;
  }
  const current = event.currentTarget;
  if (!(current instanceof HTMLElement)) {
    return;
  }
  const rect = current.getBoundingClientRect();
  const after = event.clientX > rect.left + rect.width / 2;
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move';
  }
  if (reorderTarget.value?.name !== name || reorderTarget.value.after !== after) {
    reorderTarget.value = { name, after };
  }
}

/** 内部拖动离开标签：仅清除属于该标签的落点提示。 */
function onTagDragLeave(event: DragEvent, name: string): void {
  if (draggingTagName.value === null) {
    return;
  }
  const current = event.currentTarget;
  if (
    current instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    current.contains(event.relatedTarget)
  ) {
    return;
  }
  if (reorderTarget.value?.name === name) {
    reorderTarget.value = null;
  }
}

/** 内部拖动落到标签上：按落点重排并通知上层；外部拖入不在此拦截。 */
function onTagDrop(event: DragEvent, targetName: string): void {
  const sourceName = draggingTagName.value;
  if (sourceName === null) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const target = reorderTarget.value;
  const after = target?.name === targetName ? target.after : false;
  draggingTagName.value = null;
  reorderTarget.value = null;
  clearDragPayload();
  if (props.busy || sourceName === targetName) {
    return;
  }
  const names = props.tags.map((tag) => tag.name);
  const from = names.indexOf(sourceName);
  if (from === -1) {
    return;
  }
  names.splice(from, 1);
  const targetIndex = names.indexOf(targetName);
  if (targetIndex === -1) {
    return;
  }
  names.splice(after ? targetIndex + 1 : targetIndex, 0, sourceName);
  if (names.every((name, index) => name === props.tags[index]?.name)) {
    return;
  }
  emit('reorderTags', names);
}

/** 标签项的落点提示样式。 */
function reorderClass(name: string): Record<string, boolean> {
  const target = reorderTarget.value;
  const active = target?.name === name && draggingTagName.value !== null;
  return {
    'is-reorder-before': active && target?.after === false,
    'is-reorder-after': active && target?.after === true,
  };
}
</script>

<template>
  <section
    class="detail"
    :class="{ 'is-drop-target': dragOver }"
    :aria-label="t('detail.aria')"
    @dragover.prevent="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <div v-if="!props.file" class="detail__empty-state">
      <span class="detail__empty-icon" aria-hidden="true"><AppIcon name="eye" :size="28" /></span>
      <p class="detail__empty-title">{{ t('detail.empty.title') }}</p>
      <p class="detail__empty-hint">{{ t('detail.empty.hint') }}</p>
    </div>

    <template v-else>
      <header class="detail__head">
        <FileTypeIcon :file-name="props.file.name" size="lg" />
        <div class="detail__head-text">
          <h2 class="detail__name" :title="props.file.name">{{ props.file.name }}</h2>
          <p class="detail__sub">
            <span>{{ kindLabel }}</span>
            <span class="detail__sep" aria-hidden="true">·</span>
            <span class="detail__space" :title="spaceText">{{ spaceText }}</span>
            <span v-if="!props.file.present" class="detail__missing">
              <AppIcon name="alert" :size="11" />
              {{ t('file.originalMissing') }}
            </span>
          </p>
        </div>
        <button
          v-if="props.canOpen && props.file.present && canOpenDocument(props.file.name)"
          type="button"
          class="th-btn th-btn--sm detail__open"
          :disabled="props.busy"
          :title="t('detail.openTitle')"
          @click="emit('open')"
        >
          <AppIcon name="folder-open" :size="14" />
          {{ t('detail.open') }}
        </button>
      </header>

      <section class="detail__preview" data-tutorial="preview" :aria-label="t('workspace.previewAria')">
        <div class="detail__section-head">
          <h3>{{ t('detail.preview.title') }}</h3>
          <span v-if="props.preview.kind === 'ready' && props.preview.truncated" class="detail__hint">
            {{ t('detail.preview.truncated') }}
          </span>
        </div>
        <div v-if="props.preview.kind === 'loading'" class="detail__preview-message">
          <span class="detail__spinner" aria-hidden="true"></span>
          {{ t('detail.preview.loading') }}
        </div>
        <p v-else-if="props.preview.kind === 'failed'" class="detail__preview-message">
          <AppIcon name="alert" :size="14" />
          {{ props.preview.message }}
        </p>
        <pre v-else-if="props.preview.kind === 'ready'" class="detail__preview-text">{{ props.preview.text }}</pre>
        <figure v-else-if="props.preview.kind === 'image'" class="detail__preview-image">
          <div class="detail__zoom" role="group" :aria-label="t('detail.zoom.aria')">
            <span class="detail__mime">{{ props.preview.mimeType }}</span>
            <button
              type="button"
              class="th-icon-btn detail__zoom-btn"
              :disabled="!canZoomOut"
              :title="t('detail.zoom.outTitle')"
              :aria-label="t('detail.zoom.outTitle')"
              @click="changeZoom(-1)"
            >
              <AppIcon name="minus" :size="14" />
            </button>
            <span class="detail__zoom-value" aria-live="polite">{{ zoomText }}</span>
            <button
              type="button"
              class="th-icon-btn detail__zoom-btn"
              :disabled="!canZoomIn"
              :title="t('detail.zoom.inTitle')"
              :aria-label="t('detail.zoom.inTitle')"
              @click="changeZoom(1)"
            >
              <AppIcon name="plus" :size="14" />
            </button>
            <button
              type="button"
              class="th-btn th-btn--sm"
              :disabled="zoom === 1 && !pan.x && !pan.y"
              :title="t('detail.zoom.resetTitle')"
              :aria-label="t('detail.zoom.resetAria')"
              @click="resetZoom"
            >
              {{ t('detail.zoom.fit') }}
            </button>
          </div>
          <div ref="imageStageEl" class="detail__image-stage" :class="{ 'is-dragging': drag }"
            @wheel.prevent="onImageWheel" @pointerdown="startDrag" @pointermove="dragImage"
            @lostpointercapture="drag = null">
            <div v-if="!naturalSize" class="detail__preview-message">
              <span v-if="!decodeFailed" class="detail__spinner" aria-hidden="true"></span>
              {{ decodeFailed ? t('real.previewUnavailable') : t('detail.preview.loading') }}
            </div>
            <img
              v-show="naturalSize"
              :key="props.preview.objectUrl"
              :src="props.preview.objectUrl"
              draggable="false"
              @error="decodeFailed = true"
              :alt="t('detail.zoom.alt', { name: props.file.name })"
              :style="imageStyle"
              @load="onImageLoad"
            />
          </div>
        </figure>
        <p v-else class="detail__preview-message">{{ t('detail.preview.none') }}</p>
      </section>

      <section class="detail__tags" :aria-label="t('detail.tags.aria')">
        <div class="detail__section-head">
          <h3>{{ selectedCount > 1 ? t('detail.tags.titleMany', { count: selectedCount }) : t('detail.tags.title') }}</h3>
          <span v-if="props.busy" class="detail__hint">{{ t('detail.saving') }}</span>
        </div>

        <form class="detail__tag-form" data-tutorial="tag" @submit.prevent="onSubmitAdd">
          <input
            v-model="quickInput"
            class="th-input detail__tag-input"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="t('detail.tagInputPlaceholder')"
            :aria-label="t('detail.tagInputAria')"
          />
          <button
            type="submit"
            class="th-btn th-btn--soft detail__tag-submit"
            :disabled="props.busy || quickInput.trim() === ''"
            :title="t('detail.addTagTitle')"
            :aria-label="t('detail.addTagTitle')"
          >
            <AppIcon name="plus" :size="14" />
          </button>
        </form>

        <ul class="detail__tag-list">
          <li
            v-for="tag in props.tags"
            :key="tag.id"
            :class="reorderClass(tag.name)"
            @dragover="onTagDragOver($event, tag.name)"
            @dragleave="onTagDragLeave($event, tag.name)"
            @drop="onTagDrop($event, tag.name)"
          >
            <TagPill
              :name="tag.name"
              size="md"
              removable
              draggable
              :interactive="false"
              :title="t('detail.tagDragTitle')"
              @dragstart="onTagDragStart($event, tag.name)"
              @dragend="onTagDragEnd"
              @remove="emit('removeTag', tag.name)"
            />
          </li>
          <li v-if="props.tags.length === 0" class="detail__no-tags">{{ t('detail.noTags') }}</li>
        </ul>

        <p class="detail__hint detail__drop-hint">
          {{ t('detail.tagsHint') }}
        </p>
      </section>

      <form class="detail__tags" @submit.prevent="commitNote">
        <div class="detail__section-head">
          <h3>{{ t('detail.note.title') }}</h3>
          <button type="submit" class="th-btn th-btn--sm th-btn--soft"
            :disabled="busy || note === (file?.note ?? '')">{{ t('detail.note.save') }}</button>
        </div>
        <textarea v-model="note" class="th-input" rows="3" :aria-label="t('detail.note.aria')" spellcheck="false"
          :placeholder="t('detail.note.placeholder')" style="width:100%; height:auto; resize:vertical; padding:8px"
          @keydown.ctrl.enter.prevent="commitNote" />
      </form>

      <section class="detail__info">
        <button
          type="button"
          class="detail__info-toggle"
          :aria-expanded="detailsOpen"
          @click="detailsOpen = !detailsOpen"
        >
          <AppIcon :name="detailsOpen ? 'chevron-down' : 'chevron-right'" :size="13" />
          {{ t('detail.info') }}
        </button>
        <dl v-if="detailsOpen" class="detail__list">
          <div v-for="item in details" :key="item.label" class="detail__pair">
            <dt>{{ item.label }}</dt>
            <dd>
              <button v-if="item.directory" type="button" class="detail__directory"
                :disabled="busy" @click="emit('reveal')">{{ item.value }}</button>
              <template v-else>{{ item.value }}</template>
            </dd>
          </div>
        </dl>
      </section>
    </template>
  </section>
</template>

<style scoped>
.detail {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--th-surface);
  overflow-y: auto;
  /* 始终预留纵向滚动条位置，避免内容高度变化引起滚动条反复出现，反向挤压图片宽度。 */
  scrollbar-gutter: stable;
  transition: background-color 0.12s ease;
}

.detail.is-drop-target {
  background: var(--th-accent-softer);
  box-shadow: inset 0 0 0 2px var(--th-accent);
}

.detail__empty-state {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 40px 20px;
  color: var(--th-text-muted);
  text-align: center;
}

.detail__empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  margin-bottom: 8px;
  border-radius: 50%;
  background: var(--th-surface-muted);
  color: var(--th-text-faint);
}

.detail__empty-title {
  margin: 0;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 600;
}

.detail__empty-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
}

.detail__head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  flex: none;
  padding: 14px 14px 12px;
  border-bottom: 1px solid var(--th-border);
}

.detail__head-text {
  min-width: 0;
  flex: 1;
}

.detail__open {
  flex: none;
  margin-top: 1px;
}

.detail__name {
  margin: 0 0 3px;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.detail__sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
}

.detail__sep {
  color: var(--th-text-faint);
}

.detail__space {
  overflow-wrap: anywhere;
}

.detail__missing {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--th-danger);
}

.detail__preview {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: none;
  padding: 12px 14px;
  border-bottom: 1px solid var(--th-border);
}

.detail__section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.detail__section-head h3 {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.detail__hint {
  margin: 0;
  color: var(--th-text-faint);
  font-size: 11.5px;
  line-height: 1.55;
}

.detail__directory {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--th-accent-strong);
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.detail__directory:hover { text-decoration: underline; }

/* 预留相同的内容高度与工具栏空间，切换文件时保持下方信息位置。 */
.detail__preview > .detail__preview-message,
.detail__preview-text,
.detail__image-stage {
  height: 300px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-md);
  background: var(--th-surface-muted);
}
.detail__preview > .detail__preview-message,
.detail__preview-text {
  margin-top: 32px;
}
.detail__preview-message {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  height: 100%;
  padding: 18px 10px;
  color: var(--th-text-muted);
  font-size: 12.5px;
  line-height: 1.6;
  text-align: center;
  justify-content: center;
}

.detail__preview-text {
  margin-bottom: 0;
  padding: 10px 12px;
  overflow: auto;
  color: var(--th-text);
  font-family: var(--th-font-mono);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.detail__preview-image {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  margin: 0;
}

.detail__zoom {
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  width: 100%;
}

.detail__zoom-btn {
  width: 26px;
  height: 26px;
}

.detail__zoom-value {
  min-width: 44px;
  color: var(--th-text-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.detail__image-stage {
  position: relative;
  width: 100%;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.detail__image-stage.is-dragging { cursor: grabbing; }
.detail__image-stage img {
  position: absolute;
  top: 50%;
  left: 50%;
  pointer-events: none;
}

.detail__mime {
  margin-right: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--th-text-faint);
  font-size: 11px;
}

.detail__spinner {
  width: 15px;
  height: 15px;
  border: 2px solid var(--th-border-strong);
  border-top-color: var(--th-accent);
  border-radius: 50%;
  animation: detail-spin 0.8s linear infinite;
}

@keyframes detail-spin {
  to {
    transform: rotate(360deg);
  }
}

.detail__tags {
  flex: none;
  padding: 12px 14px;
  border-bottom: 1px solid var(--th-border);
}

.detail__tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 9px 0 0;
  padding: 0;
  list-style: none;
}

.detail__tag-list > li {
  position: relative;
  max-width: 100%;
}

.detail__tag-list > li.is-reorder-before::before,
.detail__tag-list > li.is-reorder-after::before {
  position: absolute;
  top: 1px;
  bottom: 1px;
  z-index: 1;
  width: 3px;
  border-radius: 2px;
  background: var(--th-accent);
  content: '';
  pointer-events: none;
}

.detail__tag-list > li.is-reorder-before::before {
  left: -4px;
}

.detail__tag-list > li.is-reorder-after::before {
  right: -4px;
}

.detail__no-tags {
  color: var(--th-text-faint);
  font-size: 12.5px;
}

.detail__tag-form {
  display: flex;
  gap: 5px;
}

.detail__tag-input {
  flex: 1;
  min-width: 0;
  height: 29px;
}

.detail__tag-submit {
  flex: none;
  width: 32px;
  height: 29px;
  padding: 0;
}

.detail__drop-hint {
  margin-top: 8px;
}

.detail__info {
  flex: none;
  padding: 10px 14px 16px;
}

.detail__info-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--th-text-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  cursor: pointer;
}

.detail__info-toggle:hover {
  color: var(--th-text);
}

.detail__list {
  display: grid;
  gap: 5px;
  margin: 8px 0 0;
}

.detail__pair {
  display: grid;
  grid-template-columns: 6.4rem minmax(0, 1fr);
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;
}

.detail__pair dt {
  color: var(--th-text-faint);
}

.detail__pair dd {
  margin: 0;
  color: var(--th-text);
  overflow-wrap: anywhere;
}
</style>
