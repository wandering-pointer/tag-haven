<script setup lang="ts">
/** 在真实控件上开孔，气泡与目标独立定位，保留输入框和按钮的原生交互。 */
import { computed, ref, watch } from 'vue';
import { t } from '../../i18n';
import { demoNoticeText } from '../constants';
import TutorialDrag from './TutorialDrag.vue';
import { ICON_PATH, IMPORTANT_ID, MEETING_ID, MEETING_PATH } from '../demoData';
import { STEPS, useTutorial } from '../useTutorial';

const props = defineProps<{ tutorial: ReturnType<typeof useTutorial>; suspended: boolean }>();
defineEmits<{ exit: []; restart: [] }>();
const { step, tag, assigned, progress, wrongTag, next, skip, preset, feedback } = props.tutorial;
const dragging = computed(() => ['dragTag', 'dragFile', 'dragGroup'].includes(step.value));
/** 使用文件标识和实际标签名，定位不依赖行号或翻译。 */
const selectors = {
  welcome: '',
  select: `[data-file-id="${MEETING_ID}"]`,
  preview: '[data-tutorial="preview"]',
  assign: '[data-tutorial="tag"]',
  get filter() { return `[data-filter-tag="${CSS.escape(assigned.value ?? tag)}"]`; },
  clear: '[data-tutorial="clear"]',
  dragTag: '',
  dragFile: '',
  dragGroup: '',
  edit: `[data-preset-id="${IMPORTANT_ID}"] .tag-pill__body`,
  manage: '[data-tutorial="manage"]',
  createGroup: '[data-tutorial="createGroup"]',
  scan: '[data-tutorial="scan"]',
  done: '',
  free: '',
};
const card = ref<HTMLElement>();
const focusBox = ref<DOMRect>();
const position = ref<{ left: string; top: string }>();
const attempt = ref(0);
const missing = computed(() => !!selectors[step.value] && !focusBox.value);
const reading = computed(() => step.value === 'welcome' || step.value === 'preview');
/** 气泡离目标与窗口边缘的最小间距。 */
const GAP = 16;

/** 优先靠近目标，在空间不足时换到另一侧。 */
function layout(target: HTMLElement | null): void {
  const box = target?.getBoundingClientRect();
  focusBox.value = box?.width && box.height ? box : undefined;
  if (!focusBox.value || !card.value) {
    position.value = undefined;
    return;
  }
  const { left, right, top, bottom, width, height } = focusBox.value;
  const w = card.value.offsetWidth;
  const h = card.value.offsetHeight;
  const maxX = innerWidth - w - GAP;
  const maxY = innerHeight - h - GAP;
  let x = left + (width - w) / 2;
  let y = top + (height - h) / 2;
  if (['clear', 'manage', 'scan'].includes(step.value)) y = bottom + GAP;
  else if (right + GAP <= maxX) x = right + GAP;
  else if (left - w - GAP >= GAP) x = left - w - GAP;
  else if (bottom + GAP <= maxY) y = bottom + GAP;
  else y = top - h - GAP;
  position.value = {
    left: Math.max(GAP, Math.min(x, maxX)) + 'px',
    top: Math.max(GAP, Math.min(y, maxY)) + 'px',
  };
}

/** 切换步骤时重新定位，销毁旧监听，避免重开后键盘事件重复执行。 */
watch([step, attempt, card], ([current], _, cleanup) => {
  const panel = card.value;
  if (!panel || current === 'free') return;
  const selector = selectors[current];
  const target = selector ? document.querySelector<HTMLElement>(selector) : null;
  // 筛选按钮平时悬停才出现，教学期间即使焦点移到气泡也保持可见。
  if (current === 'filter') target?.setAttribute('data-guided', '');
  const control = target?.querySelector('input') ?? target;
  const refresh = () => layout(target);
  const relocate = () => {
    target?.scrollIntoView({ block: current === 'select' ? 'center' : 'nearest', inline: 'nearest' });
    refresh();
  };
  relocate();
  const primary = panel.querySelector<HTMLElement>('.th-btn--primary');
  (reading.value || !control ? primary ?? panel : control).focus({ preventScroll: true });

  /** Tab 仅在当前目标和教程操作之间移动，输入法选词优先。 */
  function keydown(event: KeyboardEvent): void {
    if (event.isComposing || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      skip();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      const buttons = Array.from(panel!.querySelectorAll('button'));
      const stops: HTMLElement[] = control && !reading.value ? [control, ...buttons] : buttons;
      const index = stops.indexOf(document.activeElement as HTMLElement);
      stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  const observer = new ResizeObserver(refresh);
  observer.observe(panel);
  if (target) observer.observe(target);
  window.addEventListener('resize', relocate);
  window.addEventListener('scroll', refresh, true);
  window.addEventListener('keydown', keydown, true);
  cleanup(() => {
    target?.removeAttribute('data-guided');
    observer.disconnect();
    window.removeEventListener('resize', relocate);
    window.removeEventListener('scroll', refresh, true);
    window.removeEventListener('keydown', keydown, true);
  });
}, { flush: 'post' });
</script>

<template>
  <div class="tutorial-bar" :class="{ guiding: !suspended && step !== 'free' && step !== 'createGroup' }">
    <strong>{{ step === 'free' ? t('tutorial.free') : t('picker.demo.title') }}</strong>
    <progress v-if="progress" :value="progress" :max="STEPS.length" />
    <span v-if="progress">{{ progress }} / {{ STEPS.length }}</span>
    <span class="tutorial-note">{{ demoNoticeText() }}</span>
    <button v-if="step === 'free'" class="th-btn th-btn--sm" @click="$emit('restart')">{{ t('tutorial.restart') }}</button>
    <button v-else-if="step !== 'done'" class="th-btn th-btn--sm" @click="skip">{{ t('tutorial.skip') }}</button>
    <button class="th-btn th-btn--ghost th-btn--sm" @click="$emit('exit')">{{ t('tutorial.exit') }}</button>
    <TutorialDrag v-if="dragging" :tutorial="tutorial" />
  </div>
  <Teleport to="body">
    <div v-if="step !== 'free' && !dragging && !suspended" class="guide" @contextmenu.prevent>
      <div v-if="focusBox" class="spot" :style="{
        left: focusBox.left + 'px', top: focusBox.top + 'px',
        width: focusBox.width + 'px', height: focusBox.height + 'px',
      }" />
      <div class="shield" :style="focusBox ? {
        clipPath: `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,
          ${focusBox.left}px ${focusBox.top}px,${focusBox.right}px ${focusBox.top}px,
          ${focusBox.right}px ${focusBox.bottom}px,${focusBox.left}px ${focusBox.bottom}px,
          ${focusBox.left}px ${focusBox.top}px)`
      } : { background: 'var(--shade)' }" @wheel.prevent />
      <section ref="card" role="dialog" aria-labelledby="guide-title" tabindex="-1"
        class="guide-card" :class="{ centered: !position }" :style="position">
        <div class="guide-label">
          {{ t('picker.demo.title') }}
          <span v-if="progress">{{ progress }} / {{ STEPS.length }}</span>
          <span v-else>✓</span>
        </div>
        <div aria-live="polite">
          <h2 id="guide-title">{{ t(`tutorial.${step}.title`) }}</h2>
          <p>{{ missing ? t('tutorial.missing') : t(`tutorial.${step}.body`, { tag: assigned ?? tag, meeting: MEETING_PATH, icon: ICON_PATH, name: preset?.name ?? '' }) }}</p>
          <p v-if="step === 'createGroup' && feedback && !feedback.ok" class="hint">{{ feedback.message }}</p>
          <p v-if="wrongTag && step === 'assign'" class="hint">{{ t('tutorial.retryTag', { tag }) }}</p>
          <small v-if="!missing && !reading && progress">{{ t('tutorial.wait') }}</small>
        </div>
        <div class="actions">
          <button v-if="progress" class="th-btn th-btn--ghost" @click="skip">{{ t('tutorial.skip') }}</button>
          <button class="th-btn th-btn--ghost" @click="$emit('exit')">{{ t('tutorial.exit') }}</button>
          <button v-if="missing" class="th-btn th-btn--primary" @click="attempt++">{{ t('tutorial.retry') }}</button>
          <button v-else-if="reading" class="th-btn th-btn--primary" @click="next">
            {{ step === 'welcome' ? t('tutorial.start') : t('tutorial.next') }}
          </button>
          <button v-else-if="step === 'done'" class="th-btn th-btn--primary" @click="skip">{{ t('tutorial.free') }}</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.guiding { position: relative; z-index: 4001; }
.tutorial-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
  padding: 6px 16px; background: var(--th-accent-softer); color: var(--th-accent-strong);
  border-bottom: 1px solid var(--th-border);
}
.tutorial-note { flex: 1; color: var(--th-text-muted); }
progress { width: 100px; height: 6px; accent-color: var(--th-accent); }
.guide { --shade: rgb(10 22 35 / 48%); pointer-events: none; }
.shield, .spot { position: fixed; z-index: 4000; }
.shield { inset: 0; pointer-events: auto; }
.spot {
  border-radius: 6px; outline: 3px solid var(--th-accent);
  box-shadow: 0 0 0 100vmax var(--shade);
}
.guide-card {
  position: fixed; z-index: 4002; pointer-events: auto; box-sizing: border-box; width: min(372px, 100vw - 32px);
  max-height: calc(100vh - 32px); overflow: auto; padding: 20px;
  border-radius: var(--th-radius-lg); background: var(--th-surface); color: var(--th-text);
  box-shadow: 0 14px 44px rgb(0 0 0 / 22%); font-size: 14px; line-height: 1.6;
}
.centered { top: 50%; left: 50%; transform: translate(-50%, -50%); }
.guide-label { display: flex; justify-content: space-between; font-size: 12px; font-weight: 600; color: var(--th-accent-strong); }
h2 { margin: 10px 0 6px; font-size: 19px; }
p { margin: 0; color: var(--th-text-muted); }
small, .hint { display: block; margin-top: 8px; color: var(--th-accent-strong); }
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 18px; }
.actions .th-btn--primary { margin-left: auto; }
</style>
