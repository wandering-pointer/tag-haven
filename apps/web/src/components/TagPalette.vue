<script setup lang="ts">
/**
 * 标签调色板：选择主色，按配色实验室的规则实时生成日间与夜间两套标签结果色。
 *
 * 受控组件：`modelValue` 是随标签保存的 TagColor，内部只改主色，再通过 `update:modelValue`
 * 回传由 `createTagColor` 重算的结果色。色板拖拽、方向键、色相滑杆、HEX 输入与预设色板都只改主色；
 * 预览同时展示日间与夜间两套底色、文字与对比度。
 */
import { computed, ref, useId, watch } from 'vue';
import type { TagColor } from '../api/project';
import { t } from '../i18n';
import {
  clamp01,
  contrastRatio,
  createTagColor,
  DEFAULT_TAG_BASE,
  hexToRgb,
  HSV_KEY_STEP,
  HUE_FULL_CIRCLE,
  HUE_SLIDER_STEP,
  hsvToRgb,
  normalizeTagBase,
  rgbToHex,
  rgbToHsv,
  tagRingColors,
  TAG_COLOR_PRESETS,
  type HsvColor,
} from '../workspace/tagPalette';

/** HEX 输入框允许的最大字符数：可选的井号加六位十六进制。 */
const HEX_INPUT_MAX_LENGTH = 7;

/** 百分比换算倍数。 */
const PERCENT = 100;

/** 对比度展示保留的小数位数。 */
const CONTRAST_DECIMAL_PLACES = 2;

const props = withDefaults(
  defineProps<{
    /** 当前随标签保存的结果色。 */
    modelValue: TagColor;
    /** 预览里显示的标签名。 */
    name?: string;
    /** 是否禁用全部操作。 */
    disabled?: boolean;
  }>(),
  {
    name: '',
    disabled: false,
  },
);

const emit = defineEmits<{
  /** 主色变化后重新计算出的结果色。 */
  'update:modelValue': [color: TagColor];
}>();

/** 组件实例内唯一的标识前缀，用于滑杆与输入框的标签关联。 */
const instanceId = useId();

/** 色板元素引用，拖拽时用来换算位置。 */
const svArea = ref<HTMLDivElement | null>(null);

/** 当前主色对应的 HSV；保留色相，拖到灰阶时不会丢失。 */
const hsv = ref<HsvColor>(rgbToHsv(hexToRgb(props.modelValue.base)));

/** 十六进制输入框内容；输入过程中保留用户写法，失焦后回到规范写法。 */
const hexInput = ref(props.modelValue.base);

/** 最近一次与父组件对齐或自己发出的主色，用于避免双向同步互相覆盖。 */
let syncedBase = props.modelValue.base;

// 父组件切换了标签或重置颜色时，把内部色板与输入框对齐到新的主色。
watch(
  () => props.modelValue.base,
  (base) => {
    const normalized = normalizeTagBase(base) ?? DEFAULT_TAG_BASE;
    if (normalized === syncedBase) {
      return;
    }
    syncedBase = normalized;
    hsv.value = rgbToHsv(hexToRgb(normalized));
    hexInput.value = normalized;
  },
);

/** 预览用的标签名；空白时退回当前语言下的「标签」。 */
const previewName = computed(() => props.name.trim() || t('palette.defaultTag'));

/** 当前主色对应的 HSL 写法，用于色板底部的色相背景。 */
const hueBackground = computed(() => `hsl(${hsv.value.h} ${HUE_FULL_CIRCLE}% 50%)`);

/** 当前十六进制输入是否可解析。 */
const hexValid = computed(() => normalizeTagBase(hexInput.value) !== null);

/** 两种主题下标签是否需要描边。 */
const ring = computed(() => tagRingColors(props.modelValue.base));

/** 日间与夜间预览标签的样式。 */
const lightPreviewStyle = computed(() =>
  previewStyle(props.modelValue.light, ring.value.light),
);
const darkPreviewStyle = computed(() => previewStyle(props.modelValue.dark, ring.value.dark));

/** 日间与夜间文字对比度，保留两位小数。 */
const lightContrastText = computed(() => contrastText(props.modelValue.light));
const darkContrastText = computed(() => contrastText(props.modelValue.dark));

/** 一条主题结果的预览样式：底色、文字色与可选描边。 */
function previewStyle(theme: { bg: string; fg: string }, ringColor: string | null): Record<string, string> {
  return {
    background: theme.bg,
    color: theme.fg,
    boxShadow: ringColor === null ? 'none' : `inset 0 0 0 1px ${ringColor}`,
  };
}

/** 计算一条主题结果的文字与底色对比度文案。 */
function contrastText(theme: { bg: string; fg: string }): string {
  return contrastRatio(hexToRgb(theme.bg), hexToRgb(theme.fg)).toFixed(CONTRAST_DECIMAL_PLACES);
}

/** 用当前 HSV 生成主色并把结果色回传给父组件。 */
function commitHsv(): void {
  const base = rgbToHex(hsvToRgb(hsv.value));
  syncedBase = base;
  hexInput.value = base;
  emit('update:modelValue', createTagColor(base));
}

/** 直接指定一个主色（预设、HEX 输入或重置）：对齐 HSV 与输入框并回传结果色。 */
function applyBase(input: string): void {
  const normalized = normalizeTagBase(input);
  if (normalized === null) {
    return;
  }
  if (normalized === syncedBase) {
    hexInput.value = normalized;
    return;
  }
  syncedBase = normalized;
  hsv.value = rgbToHsv(hexToRgb(normalized));
  hexInput.value = normalized;
  emit('update:modelValue', createTagColor(normalized));
}

/** 按指针位置更新饱和度与明度。 */
function setFromPointer(event: PointerEvent): void {
  const area = svArea.value;
  if (area === null) {
    return;
  }
  const rect = area.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return;
  }
  const s = clamp01((event.clientX - rect.left) / rect.width);
  const v = clamp01(1 - (event.clientY - rect.top) / rect.height);
  hsv.value = { ...hsv.value, s, v };
  commitHsv();
}

/** 在色板上按下：捕获指针并立即取色。 */
function onSvPointerDown(event: PointerEvent): void {
  if (props.disabled) {
    return;
  }
  event.preventDefault();
  const area = event.currentTarget as HTMLElement;
  area.focus();
  area.setPointerCapture(event.pointerId);
  setFromPointer(event);
}

/** 拖动中：只有仍持有指针捕获时才继续取色。 */
function onSvPointerMove(event: PointerEvent): void {
  if (props.disabled) {
    return;
  }
  const area = event.currentTarget as HTMLElement;
  if (!area.hasPointerCapture(event.pointerId)) {
    return;
  }
  setFromPointer(event);
}

/** 结束拖动：释放指针捕获。 */
function onSvPointerUp(event: PointerEvent): void {
  const area = event.currentTarget as HTMLElement;
  if (area.hasPointerCapture(event.pointerId)) {
    area.releasePointerCapture(event.pointerId);
  }
}

/** 色板方向键：左右调饱和度，上下调明度。 */
function onSvKeydown(event: KeyboardEvent): void {
  if (props.disabled) {
    return;
  }
  let s = hsv.value.s;
  let v = hsv.value.v;
  if (event.key === 'ArrowLeft') {
    s = clamp01(s - HSV_KEY_STEP);
  } else if (event.key === 'ArrowRight') {
    s = clamp01(s + HSV_KEY_STEP);
  } else if (event.key === 'ArrowUp') {
    v = clamp01(v + HSV_KEY_STEP);
  } else if (event.key === 'ArrowDown') {
    v = clamp01(v - HSV_KEY_STEP);
  } else {
    return;
  }
  event.preventDefault();
  hsv.value = { ...hsv.value, s, v };
  commitHsv();
}

/** 色相滑杆变化。 */
function onHueInput(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(value)) {
    return;
  }
  hsv.value = { ...hsv.value, h: Math.min(HUE_FULL_CIRCLE, Math.max(0, value)) };
  commitHsv();
}

/** HEX 输入：能解析成六位十六进制时立即生效，否则等用户继续输入。 */
function onHexInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  hexInput.value = value;
  const normalized = normalizeTagBase(value);
  if (normalized === null || normalized === syncedBase) {
    return;
  }
  syncedBase = normalized;
  hsv.value = rgbToHsv(hexToRgb(normalized));
  emit('update:modelValue', createTagColor(normalized));
}

/** HEX 输入失焦：把不完整或非法的写法恢复成当前主色。 */
function onHexBlur(): void {
  hexInput.value = props.modelValue.base;
}
</script>

<template>
  <section class="tag-palette" :aria-label="t('palette.aria')">
    <div class="tag-palette__picker">
      <header class="tag-palette__head">
        <h4 class="tag-palette__title">{{ t('palette.pickTitle') }}</h4>
        <button
          type="button"
          class="tag-palette__reset"
          :disabled="props.disabled"
          @click="applyBase(DEFAULT_TAG_BASE)"
        >
          {{ t('palette.color.white') }}
        </button>
      </header>

      <div
        ref="svArea"
        class="tag-palette__sv"
        :class="{ 'is-disabled': props.disabled }"
        :style="{ '--tag-hue': hueBackground }"
        role="slider"
        tabindex="0"
        :aria-label="t('palette.svAria')"
        :aria-valuenow="Math.round(hsv.v * PERCENT)"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuetext="t('palette.svValue', { saturation: Math.round(hsv.s * PERCENT), value: Math.round(hsv.v * PERCENT) })"
        :aria-disabled="props.disabled ? 'true' : undefined"
        @pointerdown="onSvPointerDown"
        @pointermove="onSvPointerMove"
        @pointerup="onSvPointerUp"
        @pointercancel="onSvPointerUp"
        @keydown="onSvKeydown"
      >
        <span
          class="tag-palette__pin"
          :style="{ left: `${hsv.s * PERCENT}%`, top: `${(1 - hsv.v) * PERCENT}%` }"
          aria-hidden="true"
        ></span>
      </div>

      <label class="tag-palette__label" :for="`${instanceId}-hue`">{{ t('palette.hue') }}</label>
      <input
        :id="`${instanceId}-hue`"
        class="tag-palette__hue"
        :style="{ '--tag-hue': hueBackground }"
        type="range"
        min="0"
        :max="HUE_FULL_CIRCLE"
        :step="HUE_SLIDER_STEP"
        :value="hsv.h"
        :disabled="props.disabled"
        :aria-label="t('palette.hue')"
        @input="onHueInput"
      />

      <div class="tag-palette__hex-row">
        <span class="tag-palette__chip" :style="{ background: props.modelValue.base }" aria-hidden="true"></span>
        <label class="tag-palette__label" :for="`${instanceId}-hex`">HEX</label>
        <input
          :id="`${instanceId}-hex`"
          class="tag-palette__hex"
          :class="{ 'is-invalid': !hexValid }"
          type="text"
          :value="hexInput"
          :maxlength="HEX_INPUT_MAX_LENGTH"
          spellcheck="false"
          autocomplete="off"
          :disabled="props.disabled"
          :aria-invalid="hexValid ? 'false' : 'true'"
          :aria-label="t('palette.hexAria')"
          @input="onHexInput"
          @blur="onHexBlur"
        />
      </div>

      <div class="tag-palette__presets" role="group" :aria-label="t('palette.presetsAria')">
        <button
          v-for="preset in TAG_COLOR_PRESETS"
          :key="preset.base"
          type="button"
          class="tag-palette__preset"
          :class="{ 'is-active': props.modelValue.base === preset.base }"
          :style="{ '--preset-base': preset.base }"
          :title="t(preset.labelKey)"
          :aria-label="t('palette.usePreset', { name: t(preset.labelKey) })"
          :aria-pressed="props.modelValue.base === preset.base"
          :disabled="props.disabled"
          @click="applyBase(preset.base)"
        >
          <span class="tag-palette__preset-dot" aria-hidden="true"></span>
          <span>{{ t(preset.labelKey) }}</span>
        </button>
      </div>
    </div>

    <div class="tag-palette__preview">
      <h4 class="tag-palette__title">{{ t('palette.preview') }}</h4>
      <div class="tag-palette__stage tag-palette__stage--light">
        <span class="tag-palette__sample" :style="lightPreviewStyle">
          <span class="tag-palette__sample-name">{{ previewName }}</span>
          <span class="tag-palette__sample-count">1</span>
        </span>
        <span class="tag-palette__stage-tag">{{ t('palette.day') }}</span>
      </div>
      <div class="tag-palette__stage tag-palette__stage--dark">
        <span class="tag-palette__sample" :style="darkPreviewStyle">
          <span class="tag-palette__sample-name">{{ previewName }}</span>
          <span class="tag-palette__sample-count">1</span>
        </span>
        <span class="tag-palette__stage-tag">{{ t('palette.night') }}</span>
      </div>
      <p class="tag-palette__score">
        {{ t('palette.contrast', { light: lightContrastText, dark: darkContrastText }) }}
      </p>
      <dl class="tag-palette__values">
        <div class="tag-palette__value">
          <dt>{{ t('palette.base') }}</dt>
          <dd><code :style="{ borderColor: props.modelValue.base }">{{ props.modelValue.base }}</code></dd>
        </div>
        <div class="tag-palette__value">
          <dt>{{ t('palette.dayBg') }}</dt>
          <dd><code>{{ props.modelValue.light.bg }}</code></dd>
        </div>
        <div class="tag-palette__value">
          <dt>{{ t('palette.dayFg') }}</dt>
          <dd><code>{{ props.modelValue.light.fg }}</code></dd>
        </div>
        <div class="tag-palette__value">
          <dt>{{ t('palette.nightBg') }}</dt>
          <dd><code>{{ props.modelValue.dark.bg }}</code></dd>
        </div>
        <div class="tag-palette__value">
          <dt>{{ t('palette.nightFg') }}</dt>
          <dd><code>{{ props.modelValue.dark.fg }}</code></dd>
        </div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
.tag-palette {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 14px;
  padding: 10px 12px 12px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-md);
  background: var(--th-surface-muted);
  color: var(--th-text);
}

.tag-palette__picker,
.tag-palette__preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tag-palette__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.tag-palette__title {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.tag-palette__reset {
  padding: 2px 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 11.5px;
  cursor: pointer;
}

.tag-palette__reset:hover:not(:disabled) {
  border-color: var(--th-accent);
  color: var(--th-accent-strong);
}

.tag-palette__reset:disabled,
.tag-palette__preset:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.tag-palette__sv {
  position: relative;
  height: 140px;
  margin-top: 2px;
  border-radius: 10px;
  background:
    linear-gradient(transparent, black),
    linear-gradient(90deg, white, transparent),
    var(--tag-hue, #ff0000);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.08);
  cursor: crosshair;
  touch-action: none;
}

.tag-palette__sv.is-disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.tag-palette__sv:focus-visible {
  outline: 2px solid var(--th-accent);
  outline-offset: 2px;
}

.tag-palette__pin {
  position: absolute;
  width: 15px;
  height: 15px;
  border: 2px solid #ffffff;
  border-radius: 50%;
  box-shadow:
    0 1px 5px rgba(0, 0, 0, 0.5),
    inset 0 0 1px rgba(0, 0, 0, 0.5);
  transform: translate(-50%, -50%);
  pointer-events: none;
}

.tag-palette__label {
  color: var(--th-text-muted);
  font-size: 11.5px;
}

.tag-palette__hue {
  width: 100%;
  height: 12px;
  margin: 0;
  padding: 0;
  border-radius: 999px;
  appearance: none;
  background: linear-gradient(
    90deg,
    red,
    #ffff00,
    lime,
    cyan,
    blue,
    #ff00ff,
    red
  );
  cursor: pointer;
}

.tag-palette__hue::-webkit-slider-thumb {
  width: 17px;
  height: 17px;
  border: 2px solid #ffffff;
  border-radius: 50%;
  appearance: none;
  background: var(--tag-hue, #ff0000);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}

.tag-palette__hue::-moz-range-thumb {
  width: 15px;
  height: 15px;
  border: 2px solid #ffffff;
  border-radius: 50%;
  background: var(--tag-hue, #ff0000);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}

.tag-palette__hex-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tag-palette__chip {
  flex: none;
  width: 28px;
  height: 28px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 7px;
}

.tag-palette__hex {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: inherit;
  font-family: var(--th-font-mono);
  font-size: 12.5px;
  text-transform: uppercase;
}

.tag-palette__hex:focus {
  outline: none;
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.tag-palette__hex.is-invalid {
  border-color: var(--th-danger);
  box-shadow: 0 0 0 2px var(--th-danger-soft);
}

.tag-palette__presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}

.tag-palette__preset {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px 0 5px;
  border: 1px solid var(--th-border);
  border-radius: 999px;
  background: var(--th-surface);
  color: var(--th-text-muted);
  font-size: 11px;
  cursor: pointer;
}

.tag-palette__preset:hover:not(:disabled) {
  border-color: var(--th-border-strong);
  color: var(--th-text);
}

.tag-palette__preset.is-active {
  border-color: var(--th-accent);
  color: var(--th-accent-strong);
  box-shadow: 0 0 0 2px var(--th-accent-ring);
}

.tag-palette__preset-dot {
  flex: none;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--preset-base, #ffffff);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12);
}

.tag-palette__stage {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 46px;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid transparent;
}

.tag-palette__stage--light {
  background:
    radial-gradient(#dae1ed 0.8px, transparent 1px) 0 0 / 14px 14px,
    #f8fafd;
  border-color: #e7ebf1;
}

.tag-palette__stage--dark {
  background:
    radial-gradient(#33343f 0.8px, transparent 1px) 0 0 / 14px 14px,
    #141519;
  border-color: #2b2c33;
}

.tag-palette__stage-tag {
  flex: none;
  color: #8b97a2;
  font-size: 10.5px;
}

.tag-palette__sample {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
}

.tag-palette__sample-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-palette__sample-count {
  flex: none;
  font-size: 0.82em;
  font-variant-numeric: tabular-nums;
  opacity: 0.68;
}

.tag-palette__score {
  margin: 2px 0 0;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.55;
}

.tag-palette__score strong {
  color: var(--th-success);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tag-palette__values {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(72px, 1fr));
  gap: 4px 8px;
  margin: 2px 0 0;
}

.tag-palette__value {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.tag-palette__value dt {
  color: var(--th-text-faint);
  font-size: 10.5px;
}

.tag-palette__value dd {
  margin: 0;
  min-width: 0;
}

.tag-palette__value code {
  display: inline-block;
  padding: 1px 5px;
  border: 1px solid var(--th-border);
  border-radius: 4px;
  color: var(--th-text-muted);
  font-family: var(--th-font-mono);
  font-size: 10.5px;
}

@media (max-width: 640px) {
  .tag-palette {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
