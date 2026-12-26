<script setup lang="ts">
/**
 * 文件行/卡片的标签区：按标签实际渲染宽度与可用空间自动压缩。
 *
 * - 标签全部放得下时全部展示；挤不下时才把末尾的收进「+N」，并提示被收起的标签名。
 * - 文件上的标签不再点击筛选，而是可拖到搜索栏、常用组等接收标签的位置。
 * - 隐藏的测量层用同一套 TagPill 与「+N」样式量出实际宽度，外层宽度由 ResizeObserver 跟踪；
 *   窗口缩放、切换列表/网格或标签变化后都会重新计算。
 * - 没有标签时显示「无标签」（网格视图由文件列表隐藏这句提示）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import TagPill from './TagPill.vue';
import { clearDragPayload, startNameDrag } from '../dragState';
import { fitTagCount, TAG_GAP_PX } from '../tagFit';
import { t } from '../../i18n';

/** 标签项类型：文件自己的标签，id 与 name 都来自标签名。 */
interface FileTag {
  /** 标签标识。 */
  id: string;
  /** 标签显示名。 */
  name: string;
}

const props = defineProps<{
  /** 当前文件自己的标签。 */
  tags: FileTag[];
  /** 网格允许第二行。 */
  grid?: boolean;
}>();

/** 标签区外壳，用来读取当前可用宽度。 */
const rootEl = ref<HTMLElement | null>(null);

/** 隐藏的测量层内容容器，子元素与正常标签同一套样式。 */
const measureInnerEl = ref<HTMLElement | null>(null);

/** 当前可用宽度（像素）；未挂载或未测量时为 0。 */
const availableWidth = ref(0);

/** 每个标签的实际渲染宽度（像素）。 */
const tagWidths = ref<number[]>([]);

/** 「+N」胶囊的最大宽度（像素）；按标签总数测量，留足位数。 */
const moreWidth = ref(0);

/** 当前布局可直接展示的标签数量。 */
const visibleCount = computed(() =>
  fitTagCount(tagWidths.value, availableWidth.value, TAG_GAP_PX, moreWidth.value, props.grid ? 2 : 1),
);

/** 直接展示的标签。 */
const visibleTags = computed(() => props.tags.slice(0, visibleCount.value));

/** 被收进「+N」的标签数。 */
const hiddenCount = computed(() => props.tags.length - visibleCount.value);

/** 被收起标签的名称提示。 */
const hiddenTitle = computed(() =>
  props.tags
    .slice(visibleCount.value)
    .map((tag) => tag.name)
    .join(t('common.listSeparator')),
);

/** 读取可用宽度与各标签（含「+N」）的实际宽度。 */
function measure(): void {
  const root = rootEl.value;
  const probe = measureInnerEl.value;
  if (root === null || probe === null) {
    return;
  }
  const children = Array.from(probe.children);
  const widths: number[] = [];
  for (let index = 0; index < props.tags.length; index += 1) {
    const node = children[index];
    widths.push(node === undefined ? 0 : node.getBoundingClientRect().width);
  }
  const moreNode = children[props.tags.length];
  tagWidths.value = widths;
  moreWidth.value = moreNode === undefined ? 0 : moreNode.getBoundingClientRect().width;
  availableWidth.value = root.getBoundingClientRect().width;
}

/** DOM 更新后重新测量；需要等一帧让浏览器完成布局。 */
async function remeasure(): Promise<void> {
  await nextTick();
  measure();
}

/** 宽度变化的观察器；不支持 ResizeObserver 时退回窗口缩放事件。 */
let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  measure();
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => measure());
    if (rootEl.value !== null) {
      resizeObserver.observe(rootEl.value);
    }
    if (measureInnerEl.value) resizeObserver.observe(measureInnerEl.value);
  } else {
    window.addEventListener('resize', measure);
  }
  void remeasure();
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (typeof ResizeObserver === 'undefined') {
    window.removeEventListener('resize', measure);
  }
});

watch(
  [() => props.tags, () => props.grid],
  () => {
    void remeasure();
  },
  { deep: true },
);
</script>

<template>
  <div ref="rootEl" class="file-tag-list">
    <ul v-if="props.tags.length > 0" class="file-tag-list__visible" :class="{ 'is-grid': grid }">
      <li v-for="tag in visibleTags" :key="tag.id" class="file-tag-list__item">
        <TagPill
          :name="tag.name"
          :draggable="true"
          :interactive="false"
          :title="t('fileTagList.dragTitle')"
          @dragstart="startNameDrag($event, tag.name)"
          @dragend="clearDragPayload"
        />
      </li>
      <li v-if="hiddenCount > 0" class="file-tag-list__item">
        <span class="file-tag-list__more" :title="hiddenTitle">+{{ hiddenCount }}</span>
      </li>
    </ul>
    <span v-else class="file-tag-list__empty">{{ t('fileTagList.empty') }}</span>

    <div class="file-tag-list__measure" aria-hidden="true">
      <div ref="measureInnerEl" class="file-tag-list__measure-inner">
        <span v-for="tag in props.tags" :key="tag.id" class="file-tag-list__measure-item">
          <TagPill :name="tag.name" :interactive="false" />
        </span>
        <span class="file-tag-list__more">+{{ props.tags.length }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.file-tag-list {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}

.file-tag-list__visible {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
  list-style: none;
}

.file-tag-list__visible.is-grid {
  width: 100%;
  /* 首次测量完成前也只占两行胶囊和一处间距。 */
  max-height: calc(2 * 21px + 4px);
  flex-wrap: wrap;
  justify-content: center;
}

.file-tag-list__item {
  display: flex;
  flex: none;
  min-width: 0;
  max-width: 100%;
}

.file-tag-list__more {
  display: inline-flex;
  align-items: center;
  height: 21px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--th-surface-muted);
  color: var(--th-text-muted);
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: default;
}

.file-tag-list__empty {
  color: var(--th-text-faint);
  font-size: 11.5px;
  white-space: nowrap;
}

/* 不影响布局与滚动范围的隐藏测量层。 */
.file-tag-list__measure {
  position: absolute;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  overflow: hidden;
  visibility: hidden;
  pointer-events: none;
}

.file-tag-list__measure-inner {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  width: max-content;
}

.file-tag-list__measure-item {
  display: inline-flex;
  flex: none;
}
</style>
