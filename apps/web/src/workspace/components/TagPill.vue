<script setup lang="ts">
/**
 * 彩色标签胶囊：按标签名从工作台注入的调色板取颜色，可点击、可拖拽赋标、可移除。
 * 侧栏、文件列表、右侧预览与标签管理共用同一个外观，保证标签在各处显示同色同名。
 *
 * 颜色来自预设标签随项目保存的结果色：同时带日间与夜间两套底色和文字色，
 * 由 `html.dark` 切换；没有对应预设的标签（例如快捷赋标）统一显示纯白配色。
 */
import { computed } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import { t } from '../../i18n';
import { tagColorStyleVariables, useTagPalette } from '../tagPalette';

const props = withDefaults(
  defineProps<{
    /** 标签名。 */
    name: string;
    /** 文件数或使用次数；不传时不显示计数。 */
    count?: number;
    /** 是否是当前筛选中的标签。 */
    active?: boolean;
    /** 是否显示移除按钮。 */
    removable?: boolean;
    /** 是否可拖拽。 */
    draggable?: boolean;
    /** 主体是否可点击（按钮）；为假时是静态展示。 */
    interactive?: boolean;
    /** 尺寸：sm 用于文件行/卡片，md 用于侧栏与预览。 */
    size?: 'sm' | 'md';
    /** 悬浮提示文字；不传时用标签名。 */
    title?: string;
  }>(),
  {
    active: false,
    removable: false,
    draggable: false,
    interactive: true,
    size: 'sm',
    title: undefined,
  },
);

const emit = defineEmits<{
  /** 点击标签主体。 */
  click: [];
  /** 点击移除按钮。 */
  remove: [];
  /** 开始拖拽。 */
  dragstart: [event: DragEvent];
  /** 结束拖拽。 */
  dragend: [];
}>();

/** 当前工作台注入的标签调色板。 */
const palette = useTagPalette();

/** 这个标签名对应的结果色；没有匹配预设时为纯白。 */
const color = computed(() => palette.colorOf(props.name));

/** 胶囊的日间与夜间颜色变量。 */
const colorStyle = computed(() => tagColorStyleVariables(color.value));
</script>

<template>
  <span
    class="tag-pill"
    :class="[`tag-pill--${props.size}`, { 'is-active': props.active, 'is-draggable': props.draggable }]"
    :style="colorStyle"
    :draggable="props.draggable || undefined"
    :title="props.title ?? props.name"
    @dragstart="emit('dragstart', $event)"
    @dragend="emit('dragend')"
  >
    <button
      v-if="props.interactive"
      type="button"
      class="tag-pill__body"
      :aria-pressed="props.active ? 'true' : undefined"
      :aria-label="props.title ?? props.name"
      @click="emit('click')"
    >
      <span class="tag-pill__name">{{ props.name }}</span>
      <span v-if="props.count !== undefined" class="tag-pill__count">{{ props.count }}</span>
    </button>
    <span v-else class="tag-pill__body tag-pill__body--static">
      <span class="tag-pill__name">{{ props.name }}</span>
      <span v-if="props.count !== undefined" class="tag-pill__count">{{ props.count }}</span>
    </span>
    <button
      v-if="props.removable"
      type="button"
      class="tag-pill__remove"
      :aria-label="t('tagPill.removeAria', { name: props.name })"
      :title="t('tagPill.removeTitle')"
      @click.stop="emit('remove')"
    >
      <AppIcon name="x" :size="11" :stroke-width="2.2" />
    </button>
  </span>
</template>

<style scoped>
.tag-pill {
  --tag-bg: var(--tag-bg-light, #eef1f4);
  --tag-fg: var(--tag-fg-light, #4c5864);
  --tag-ring: var(--tag-ring-light, transparent);

  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  border-radius: 999px;
  background: var(--tag-bg);
  color: var(--tag-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  vertical-align: middle;
  box-shadow: inset 0 0 0 1px var(--tag-ring);
  transition:
    box-shadow 0.12s ease,
    background-color 0.12s ease;
}

:global(html.dark .tag-pill) {
  --tag-bg: var(--tag-bg-dark, #3a3a3f);
  --tag-fg: var(--tag-fg-dark, #eef0f7);
  --tag-ring: var(--tag-ring-dark, transparent);
}

.tag-pill--sm {
  height: 21px;
  padding: 0 7px;
  font-size: 11.5px;
}

.tag-pill--md {
  height: 25px;
  padding: 0 9px;
  font-size: 12.5px;
}

.tag-pill.is-active {
  outline: 1.5px solid var(--tag-fg);
  outline-offset: 1px;
}

.tag-pill.is-draggable {
  cursor: grab;
}

.tag-pill.is-draggable:active {
  cursor: grabbing;
}

.tag-pill__body {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.tag-pill__body--static {
  cursor: inherit;
}

.tag-pill__body:not(.tag-pill__body--static):hover .tag-pill__name {
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

.tag-pill__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-pill__count {
  flex: none;
  margin-inline-start: 1px;
  color: var(--tag-fg);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  opacity: 0.68;
}

.tag-pill__remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  margin-inline-end: 1px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.62;
}

.tag-pill__remove:hover {
  background: rgba(18, 38, 50, 0.12);
  opacity: 1;
}
</style>
