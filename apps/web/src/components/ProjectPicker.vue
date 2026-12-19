<script setup lang="ts">
/**
 * 项目选择页：免密打开本机项目目录。
 *
 * - 本机 Web：输入项目目录的绝对路径后打开；留空使用后端配置的默认项目目录。
 * - 桌面端：可调起系统目录选择器，选中后直接打开该目录。
 * - 未初始化目录：填写项目显示名后初始化。
 * - 失败、后端未就绪、加载中：如实显示原因与重试入口，不自动改用内存示例。
 */
import { computed, ref, watch } from 'vue';
import { recentProjects, type RecentProject } from '../api/recent';
import AppIcon from './AppIcon.vue';
import { directoryNameOf } from './ui';
import { localeState, t } from '../i18n';
import { openSettings } from '../styles/appearance';
import type { RealPhase } from '../workspace/useWorkspaceReal';

const props = defineProps<{
  /** 真实项目连接阶段。 */
  phase: RealPhase;
  /** 失败原因。 */
  failure: string;
  /** 项目目录输入框内容。 */
  locationDraft: string;
  /** 当前选中的项目绝对路径；使用默认根或未连接时为空串。 */
  projectPath: string;
  /** 项目显示名。 */
  projectName: string;
  /** 初始化时的项目显示名输入。 */
  initName: string;
  /** 是否正在执行初始化等操作。 */
  busy: boolean;
  /** 最近一次操作反馈（例如初始化失败或项目名为空）。 */
  feedback: { ok: boolean; message: string } | null;
}>();

const emit = defineEmits<{
  /** 更新项目目录输入。 */
  'update:locationDraft': [value: string];
  /** 更新项目显示名输入。 */
  'update:initName': [value: string];
  /** 按输入框内容打开项目；空串表示使用默认项目目录。 */
  open: [path: string];
  /** 打开后端配置的默认项目目录。 */
  openDefault: [];
  /** 调起桌面端目录选择器。 */
  pick: [];
  /** 按当前项目根重试连接。 */
  retry: [];
  /** 初始化当前空项目。 */
  initialize: [];
  /** 重新选择项目目录。 */
  back: [];
  /** 改用内存示例。 */
  demo: [];
}>();

/** 当前环境是否提供桌面端目录选择器。 */
const hasDirectoryPicker =
  typeof window !== 'undefined' && typeof window.tagHaven?.selectProjectDirectory === 'function';

/** 首页历史按实际打开顺序排列，不在浏览器存储中复制本机路径。 */
const history = ref<RecentProject[]>([]);
const historyBusy = ref(false);
const historyError = ref('');
/** 最近项目时间格式随当前界面语言变化。 */
const dateFormat = computed(
  () => new Intl.DateTimeFormat(localeState.locale, { dateStyle: 'medium', timeStyle: 'short' }),
);
let generation = 0;

/** 在切换页面期间，较早完成的读取不能覆盖新的移除结果。 */
async function loadHistory(forget?: string): Promise<void> {
  const ticket = ++generation;
  historyBusy.value = true;
  historyError.value = '';
  try {
    const items = await recentProjects(forget);
    if (ticket === generation) history.value = items;
  } catch {
    if (ticket === generation) historyError.value = t('picker.recent.error');
  } finally {
    if (ticket === generation) historyBusy.value = false;
  }
}
watch(() => props.phase, (phase) => {
  if (phase === 'idle' && typeof window !== 'undefined') void loadHistory();
}, { immediate: true });

/** 未初始化时展示的项目目录文案。 */
const selectedDirectoryText = computed(() =>
  props.projectPath === '' ? t('picker.defaultProjectName') : props.projectPath,
);

/** 未初始化时展示的目录名。 */
const selectedDirectoryName = computed(() =>
  props.projectPath === ''
    ? props.projectName || t('picker.defaultProjectName')
    : directoryNameOf(props.projectPath),
);

/** 输入框内容变化。 */
function onPathInput(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    emit('update:locationDraft', target.value);
  }
}

/** 项目名输入变化。 */
function onInitNameInput(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    emit('update:initName', target.value);
  }
}

/** 提交目录输入。 */
function onSubmit(): void {
  emit('open', props.locationDraft);
}

/** 打开默认项目目录。 */
function openDefault(): void {
  emit('openDefault');
}

/** 调起桌面端目录选择。 */
function pickDirectory(): void {
  emit('pick');
}
</script>

<template>
  <div class="picker">
    <div class="picker__glow" aria-hidden="true"></div>
    <div class="picker__card">
      <header class="picker__brand">
        <span class="picker__mark" aria-hidden="true"><AppIcon name="tags" :size="22" /></span>
        <div class="picker__brand-text">
          <h1 class="picker__title">{{ t('picker.title') }}</h1>
          <p class="picker__subtitle">
            {{ t('picker.subtitle') }}
          </p>
        </div>
        <button
          type="button"
          class="th-icon-btn picker__settings"
          :title="t('picker.settingsTitle')"
          :aria-label="t('picker.settingsAria')"
          @click="openSettings"
        >
          <AppIcon name="settings" :size="16" />
        </button>
      </header>

      <div v-if="props.phase === 'idle'" class="picker__body">
        <section class="recent" :aria-label="t('picker.recent.aria')">
          <h2>{{ t('picker.recent.title') }} <small v-if="history.length">{{ history.length }}</small></h2>
          <p v-if="historyError" role="status" class="picker__hint">{{ historyError }}
            <button type="button" class="th-btn th-btn--sm" @click="loadHistory()">{{ t('picker.recent.retry') }}</button>
          </p>
          <p v-else-if="!history.length" class="picker__hint">
            {{ historyBusy ? t('picker.recent.loading') : t('picker.recent.empty') }}
          </p>
          <ul v-if="history.length">
            <li v-for="item in history" :key="item.root">
              <button type="button" class="recent-open" :title="item.root" @click="emit('open', item.root)">
                <AppIcon name="folder" :size="19" />
                <span><strong>{{ item.name }}</strong><small>{{ item.root }}</small></span>
                <time :datetime="item.openedAt">{{ dateFormat.format(new Date(item.openedAt)) }}</time>
              </button>
              <button type="button" class="recent-remove" :disabled="historyBusy" :title="t('picker.recent.removeTitle')"
                :aria-label="t('picker.recent.removeAria', { name: item.name })" @click="loadHistory(item.root)">×</button>
            </li>
          </ul>
        </section>
        <form class="picker__form" @submit.prevent="onSubmit">
          <label class="picker__label" for="picker-location">{{ t('picker.location.label') }}</label>
          <div class="picker__path-row">
            <span class="picker__path-icon" aria-hidden="true"><AppIcon name="folder-open" :size="16" /></span>
            <input
              id="picker-location"
              class="picker__path-input"
              type="text"
              :value="props.locationDraft"
              autocomplete="off"
              spellcheck="false"
              :placeholder="t('picker.location.placeholder')"
              @input="onPathInput"
            />
          </div>
          <div class="picker__actions">
            <button
              v-if="hasDirectoryPicker"
              type="button"
              class="th-btn th-btn--primary"
              :title="t('picker.pick.title')"
              @click="pickDirectory"
            >
              <AppIcon name="folder" :size="14" />
              {{ t('picker.pick.action') }}
            </button>
            <button type="submit" class="th-btn picker__open" :class="{ 'th-btn--primary': !hasDirectoryPicker }" :disabled="!props.locationDraft.trim()">
              <AppIcon name="arrow-right" :size="15" />
              {{ t('picker.open') }}
            </button>
            <button v-if="!hasDirectoryPicker" type="button" class="th-btn" @click="openDefault">
              <AppIcon name="hard-drive" :size="14" />
              {{ t('picker.openDefault') }}
            </button>
          </div>
          <p class="picker__hint">
            {{ t('picker.hint.dirs') }}
          </p>
        </form>

        <div class="picker__divider" role="separator"><span>{{ t('picker.or') }}</span></div>

        <section class="picker__demo" :aria-label="t('picker.demo.aria')">
          <span class="picker__demo-icon" aria-hidden="true"><AppIcon name="monitor" :size="18" /></span>
          <div class="picker__demo-text">
            <h2>{{ t('picker.demo.title') }}</h2>
            <p>{{ t('picker.demo.desc') }}</p>
          </div>
          <button type="button" class="th-btn picker__demo-btn" @click="emit('demo')">
              {{ t('picker.demo.open') }}
          </button>
        </section>
      </div>

      <div v-else-if="props.phase === 'loading'" class="picker__state" role="status">
        <span class="picker__spinner" aria-hidden="true"></span>
        <div>
          <p class="picker__state-title">{{ t('picker.loading.title') }}</p>
          <p class="picker__state-text">{{ t('picker.loading.desc') }}</p>
        </div>
        <button type="button" class="th-btn picker__state-btn" @click="emit('back')">{{ t('picker.cancel') }}</button>
      </div>

      <div v-else-if="props.phase === 'uninitialized'" class="picker__body">
        <div class="picker__target">
          <span class="picker__target-icon" aria-hidden="true"><AppIcon name="folder-plus" :size="20" /></span>
          <div class="picker__target-text">
            <p class="picker__target-label">{{ t('picker.uninit.label') }}</p>
            <p class="picker__target-name">{{ selectedDirectoryName }}</p>
            <p class="picker__target-path" :title="selectedDirectoryText">{{ selectedDirectoryText }}</p>
          </div>
        </div>

        <p class="picker__hint picker__hint--block">
          {{ t('picker.uninit.hint') }}
        </p>

        <div v-if="props.failure" class="th-alert th-alert--error" role="alert">
          <AppIcon name="alert" :size="15" />
          <span>{{ props.failure }}</span>
        </div>

        <div
          v-if="props.feedback"
          class="th-alert"
          :class="props.feedback.ok ? 'th-alert--success' : 'th-alert--error'"
          role="status"
        >
          <AppIcon :name="props.feedback.ok ? 'check' : 'alert'" :size="15" />
          <span>{{ props.feedback.message }}</span>
        </div>

        <form class="picker__form" @submit.prevent="emit('initialize')">
          <label class="picker__label" for="picker-init-name">{{ t('picker.init.nameLabel') }}</label>
          <input
            id="picker-init-name"
            class="th-input picker__name-input"
            type="text"
            :value="props.initName"
            autocomplete="off"
            spellcheck="false"
            :disabled="props.busy"
            :placeholder="t('picker.init.namePlaceholder')"
            @input="onInitNameInput"
          />
          <div class="picker__actions">
            <button type="submit" class="th-btn th-btn--primary" :disabled="props.busy">
              <AppIcon name="check" :size="15" />
              {{ props.busy ? t('picker.init.busy') : t('picker.init.submit') }}
            </button>
            <button type="button" class="th-btn" :disabled="props.busy" @click="emit('back')">
              {{ t('picker.chooseAgain') }}
            </button>
            <button type="button" class="th-btn th-btn--ghost" @click="emit('demo')">{{ t('picker.useDemo') }}</button>
          </div>
        </form>
      </div>

      <div v-else-if="props.phase === 'failed' || props.phase === 'not-ready'" class="picker__body">
        <div class="th-alert th-alert--error picker__error" role="alert">
          <AppIcon name="alert" :size="16" />
          <div>
            <p class="picker__error-title">
              {{ props.phase === 'not-ready' ? t('picker.failed.titleNotReady') : t('picker.failed.title') }}
            </p>
            <p class="picker__error-text">
              {{
                props.phase === 'not-ready'
                  ? t('picker.failed.notReadyHint')
                  : props.failure || t('picker.failed.hint')
              }}
            </p>
          </div>
        </div>
        <div class="picker__actions">
          <button type="button" class="th-btn th-btn--primary" @click="emit('retry')">
            <AppIcon name="refresh" :size="14" />
            {{ t('picker.retry') }}
          </button>
          <button type="button" class="th-btn" @click="emit('back')">{{ t('picker.chooseAgain') }}</button>
          <button type="button" class="th-btn" @click="openDefault">{{ t('picker.openDefaultShort') }}</button>
          <button type="button" class="th-btn th-btn--ghost" @click="emit('demo')">{{ t('picker.useDemo') }}</button>
        </div>
        <p class="picker__hint">
          {{ t('picker.failed.tail') }}
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.recent { margin-bottom: 18px; padding-bottom: 16px; border-bottom: 1px solid var(--th-border); }
.recent h2 { margin: 0 0 8px; font-size: 14px; }
.recent ul { margin: 0; padding: 0; max-height: 30vh; overflow: auto; }
.recent li { display: flex; align-items: center; border-radius: 8px; }
.recent li:hover, .recent li:focus-within { background: var(--th-surface-hover); }
.recent button { cursor: pointer; border: none; background: transparent; color: var(--th-accent-strong); }
.recent-open { display: flex; align-items: center; gap: 12px; padding: 9px; flex: 1; min-width: 0; text-align: left; }
.recent-open span { flex: 1; min-width: 0; }
.recent-open strong, .recent-open small { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.recent-open strong { color: var(--th-text); font-size: 14px; }
.recent time, .recent small { color: var(--th-text-muted); font-size: 12px; font-weight: normal; }
.recent-remove { font-size: 19px; padding: 6px 10px; }
.recent-remove:hover { color: var(--th-danger); }
@media (max-width: 560px) { .recent time { display: none; } }
.picker {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  align-items: flex-start;
  justify-content: center;
  padding: 7vh 20px 40px;
  overflow-y: auto;
  background:
    radial-gradient(900px 420px at 12% -10%, var(--th-picker-glow-a), transparent 65%),
    radial-gradient(800px 420px at 95% 0%, var(--th-picker-glow-b), transparent 60%),
    var(--th-bg);
}

.picker__glow {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image: radial-gradient(var(--th-picker-dots) 1px, transparent 1px);
  background-size: 22px 22px;
  mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.55), transparent 70%);
}

.picker__card {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(660px, 100%);
  border: 1px solid var(--th-border);
  border-radius: 18px;
  background: var(--th-surface);
  box-shadow: var(--th-card-shadow);
  overflow: hidden;
}

.picker__brand {
  display: flex;
  align-items: center;
  gap: 13px;
  padding: 22px 24px 18px;
  border-bottom: 1px solid var(--th-border);
  background: var(--th-brand-panel-bg);
}

.picker__mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--th-accent-gradient);
  color: var(--th-on-accent);
  box-shadow: var(--th-mark-shadow-lg);
}

.picker__brand-text {
  flex: 1;
  min-width: 0;
}

.picker__settings {
  flex: none;
  margin-inline-start: auto;
}

.picker__title {
  margin: 0 0 2px;
  color: var(--th-text);
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.picker__subtitle {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12.5px;
  line-height: 1.55;
}

.picker__body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px 24px 24px;
}

.picker__form {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.picker__label {
  color: var(--th-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.picker__path-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 10px;
  border: 1px solid var(--th-border-strong);
  border-radius: 10px;
  background: var(--th-surface);
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
}

.picker__path-row:focus-within {
  border-color: var(--th-accent);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.picker__path-icon {
  display: inline-flex;
  color: var(--th-accent);
}

.picker__path-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--th-text);
  font-size: 13.5px;
  outline: none;
}

.picker__path-input::placeholder {
  color: var(--th-text-faint);
  font-size: 12.5px;
}

.picker__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.picker__open {
  height: 34px;
  padding: 0 16px;
  font-size: 13px;
}

.picker__hint {
  margin: 0;
  color: var(--th-text-faint);
  font-size: 11.5px;
  line-height: 1.6;
}

.picker__hint--block {
  color: var(--th-text-muted);
  font-size: 12.5px;
}

.picker__divider {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--th-text-faint);
  font-size: 11.5px;
}

.picker__divider::before,
.picker__divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--th-border);
}

.picker__demo {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-surface-muted);
}

.picker__demo-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: var(--th-warning-soft);
  color: var(--th-warning);
}

.picker__demo-text {
  flex: 1;
  min-width: 0;
}

.picker__demo-text h2 {
  margin: 0 0 2px;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
}

.picker__demo-text p {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.picker__demo-btn {
  flex: none;
}

.picker__state {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 30px 24px;
}

.picker__spinner {
  flex: none;
  width: 24px;
  height: 24px;
  border: 2.5px solid var(--th-border-strong);
  border-top-color: var(--th-accent);
  border-radius: 50%;
  animation: picker-spin 0.8s linear infinite;
}

@keyframes picker-spin {
  to {
    transform: rotate(360deg);
  }
}

.picker__state-title {
  margin: 0 0 2px;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 600;
}

.picker__state-text {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12.5px;
}

.picker__state-btn {
  margin-inline-start: auto;
}

.picker__target {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-surface-muted);
}

.picker__target-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: var(--th-accent-soft);
  color: var(--th-accent-strong);
}

.picker__target-text {
  min-width: 0;
}

.picker__target-label {
  margin: 0;
  color: var(--th-text-faint);
  font-size: 11px;
}

.picker__target-name {
  margin: 1px 0;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 600;
}

.picker__target-path {
  margin: 0;
  overflow: hidden;
  color: var(--th-text-muted);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker__name-input {
  height: 36px;
  font-size: 13.5px;
}

.picker__error {
  align-items: flex-start;
}

.picker__error-title {
  margin: 0 0 2px;
  font-weight: 600;
}

.picker__error-text {
  margin: 0;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

@media (max-width: 640px) {
  .picker {
    padding: 20px 12px 28px;
  }

  .picker__brand,
  .picker__body {
    padding-inline: 16px;
  }

  .picker__demo {
    flex-wrap: wrap;
  }
}
</style>
