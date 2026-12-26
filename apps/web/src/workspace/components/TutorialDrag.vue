<script setup lang="ts">
/** 同时露出拖动起点和落点，路径中间不放置气泡。 */
import { computed, ref, watchPostEffect } from 'vue';
import { t } from '../../i18n';
import { IMPORTANT_ID, MEETING_ID, MEETING_PATH, REPORT_FOLDER } from '../demoData';
import type { useTutorial } from '../useTutorial';

const props = defineProps<{ tutorial: ReturnType<typeof useTutorial> }>();
const { step, newGroup, preset, demonstrate, skip } = props.tutorial;
const boxes = ref<DOMRect[]>([]);
const action = ref<HTMLButtonElement>();
const retry = ref(0);
const viewport = ref({ width: innerWidth, height: innerHeight });
/** 两端通过业务标识定位，编辑预设名称后仍可拖到新组。 */
const endpoints = computed(() => {
  const tag = `[data-preset-id="${IMPORTANT_ID}"] .tag-pill`;
  const file = `[data-file-id="${MEETING_ID}"]`;
  if (step.value === 'dragFile') return [file, `[data-folder="${REPORT_FOLDER}"]`];
  if (step.value === 'dragGroup') return [tag, `[data-group-id="${newGroup.value?.id}"]`];
  return [tag, file];
});

/** 原生拖放事件穿过两个开孔，普通点击不会误开编辑器或切换目录。 */
watchPostEffect((cleanup) => {
  void retry.value;
  const elements = endpoints.value.map((selector) => document.querySelector<HTMLElement>(selector));
  const measure = () => {
    boxes.value = elements.flatMap((el) => el?.offsetWidth ? [el.getBoundingClientRect()] : []);
  };
  const locate = () => {
    viewport.value = { width: innerWidth, height: innerHeight };
    for (const el of elements) el?.scrollIntoView({ block: el.hasAttribute('data-file-id') ? 'center' : 'nearest', inline: 'nearest' });
    measure();
  };
  const blockClick = (event: Event) => {
    if (elements.some((el) => el?.contains(event.target as Node))) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  function onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') skip();
    if (event.key === 'Tab' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f')) {
      event.preventDefault();
      event.stopPropagation();
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.tutorial-bar button'));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    }
  }
  action.value?.focus({ preventScroll: true });
  locate();
  const observer = new ResizeObserver(locate);
  // 说明文字换行也会推动整个工作台，下方控件自身的宽高可能不变。
  const bar = action.value?.closest('.tutorial-bar');
  if (bar) observer.observe(bar);
  for (const el of elements) if (el) observer.observe(el);
  window.addEventListener('resize', locate);
  window.addEventListener('scroll', measure, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('click', blockClick, true);
  window.addEventListener('contextmenu', blockClick, true);
  cleanup(() => {
    observer.disconnect();
    window.removeEventListener('resize', locate);
    window.removeEventListener('scroll', measure, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('click', blockClick, true);
    window.removeEventListener('contextmenu', blockClick, true);
  });
});
/** 偶奇填充在两个目标位置留下可交互的孔。 */
const mask = computed(() => `M0 0H${viewport.value.width}V${viewport.value.height}H0Z ` + boxes.value.map(
  (box) => `M${box.left} ${box.top}H${box.right}V${box.bottom}H${box.left}Z`,
).join(' '));
</script>

<template>
  <div v-if="step === 'dragTag' || step === 'dragFile' || step === 'dragGroup'" class="drag-tip">
    <strong>{{ t(`tutorial.${step}.title`) }}</strong>
    <span>{{ t(`tutorial.${step}.body`, {
      name: preset?.name ?? '', folder: REPORT_FOLDER, group: newGroup?.name ?? '', meeting: MEETING_PATH,
    }) }}</span>
    <button class="th-btn th-btn--sm" @click="retry++">
      {{ t('tutorial.retry') }}
    </button>
    <button ref="action" class="th-btn th-btn--sm" @click="demonstrate">{{ t('tutorial.show') }}</button>
  </div>
  <Teleport to="body">
    <svg class="drag-mask" @wheel.prevent aria-hidden="true">
      <path :d="mask" fill-rule="evenodd" fill="rgb(10 22 35 / 48%)" pointer-events="fill" />
      <rect v-for="(box, i) in boxes" :key="i" :x="box.left" :y="box.top"
        :width="box.width" :height="box.height" rx="5" fill="none"
        stroke="var(--th-accent)" stroke-width="3" :stroke-dasharray="i ? '6 3' : undefined" />
    </svg>
  </Teleport>
</template>

<style scoped>
.drag-tip { flex-basis: 100%; display: flex; align-items: center; gap: 10px; }
.drag-tip span { flex: 1; color: var(--th-text); }
.drag-mask { position: fixed; inset: 0; width: 100%; height: 100%; z-index: 4000; pointer-events: none; }
</style>
