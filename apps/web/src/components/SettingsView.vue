<script setup lang="ts">
/**
 * 设置面板：集中放置外观、界面语言与项目仓库入口等应用级信息。
 *
 * 面板以全局浮层渲染到 body，任何页面都可通过 `openSettings()` 打开；
 * 打开时把焦点移到关闭按钮，关闭后还给触发它的元素，Esc 与点击遮罩均可关闭。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { APP_VERSION } from '../version';
import CaptureSettings from './CaptureSettings.vue';
import AppIcon from './AppIcon.vue';
import {
  languagePacks,
  localeState,
  setLocalePreference,
  t,
  type LocalePreference,
} from '../i18n';
import {
  appearance,
  closeSettings,
  setThemePreference,
  type ThemePreference,
} from '../styles/appearance';

/** 主题选项：按展示顺序列出取值、名称与说明，随界面语言变化。 */
const themeOptions = computed<readonly {
  value: ThemePreference;
  label: string;
  description: string;
}[]>(() => [
  { value: 'light', label: t('settings.theme.light'), description: t('settings.theme.lightDesc') },
  { value: 'dark', label: t('settings.theme.dark'), description: t('settings.theme.darkDesc') },
  {
    value: 'system',
    label: t('settings.theme.system'),
    description: t('settings.theme.systemDesc'),
  },
]);

/** 当前生效主题的名称，用于说明文字。 */
const resolvedLabels = computed<Readonly<Record<'light' | 'dark', string>>>(() => ({
  light: t('settings.theme.light'),
  dark: t('settings.theme.dark'),
}));

/** 每张语言卡片用自身语言，只有跟随系统选项使用当前界面语言。 */
const languageOptions = computed<readonly {
  value: LocalePreference;
  label: string;
  description: string;
}[]>(() => [
  {
    value: 'system',
    label: t('settings.language.system'),
    description: t('settings.language.systemDesc'),
  },
  ...Array.from(languagePacks, ([value, pack]) => ({
    value, label: pack.name, description: pack.description,
  })),
]);

/** 当前生效语言的名称，用于说明文字。 */
const currentLanguageLabel = computed(() =>
  languagePacks.get(localeState.locale)?.name ?? localeState.locale,
);

/** 关闭按钮，打开面板后聚焦到它。 */
const closeButton = ref<HTMLButtonElement | null>(null);

/** 打开面板前拥有焦点的元素，关闭后恢复焦点。 */
let previousFocus: HTMLElement | null = null;

/** Esc 关闭设置面板，并阻止事件继续冒泡到下层页面。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') {
    return;
  }
  event.stopPropagation();
  closeSettings();
}

// 面板打开期间监听 Esc；打开时记录来源焦点并把焦点移到关闭按钮。
watch(
  () => appearance.settingsOpen,
  (open) => {
    if (typeof document === 'undefined') {
      return;
    }
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      document.addEventListener('keydown', onKeydown);
      void nextTick(() => closeButton.value?.focus());
      return;
    }
    document.removeEventListener('keydown', onKeydown);
    previousFocus?.focus();
    previousFocus = null;
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', onKeydown);
  }
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="appearance.settingsOpen"
      class="th-modal settings"
      role="presentation"
      @click.self="closeSettings"
    >
      <section
        class="th-modal__panel settings__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <header class="th-modal__head">
          <h2 id="settings-title" class="th-modal__title">
            <AppIcon name="settings" :size="16" />
            {{ t('settings.title') }}
          </h2>
          <button
            ref="closeButton"
            type="button"
            class="th-icon-btn"
            :title="t('settings.close')"
            :aria-label="t('settings.closeAria')"
            @click="closeSettings"
          >
            <AppIcon name="x" :size="15" />
          </button>
        </header>

        <div class="th-modal__body settings__body">
          <section class="settings__section" aria-labelledby="settings-appearance-title">
            <div class="settings__section-head">
              <h3 id="settings-appearance-title" class="settings__section-title">{{ t('settings.appearance.title') }}</h3>
              <p class="settings__section-desc">
                {{ t('settings.appearance.desc', { theme: resolvedLabels[appearance.resolvedTheme] }) }}
              </p>
            </div>

            <div class="settings__themes" role="radiogroup" :aria-label="t('settings.appearance.themeGroup')">
              <button
                v-for="option in themeOptions"
                :key="option.value"
                type="button"
                role="radio"
                class="settings-theme"
                :class="[`settings-theme--${option.value}`, { 'is-active': appearance.preference === option.value }]"
                :aria-checked="appearance.preference === option.value"
                @click="setThemePreference(option.value)"
              >
                <span class="settings-theme__preview" aria-hidden="true">
                  <span class="settings-theme__window">
                    <span class="settings-theme__bar"></span>
                    <span class="settings-theme__body">
                      <span class="settings-theme__side"></span>
                      <span class="settings-theme__main">
                        <span class="settings-theme__line"></span>
                        <span class="settings-theme__line settings-theme__line--short"></span>
                        <span class="settings-theme__line"></span>
                      </span>
                    </span>
                  </span>
                </span>
                <span class="settings-theme__name">{{ option.label }}</span>
                <span class="settings-theme__desc">{{ option.description }}</span>
                <span class="settings-theme__mark" aria-hidden="true">
                  <AppIcon
                    v-if="appearance.preference === option.value"
                    name="check"
                    :size="12"
                    :stroke-width="2.2"
                  />
                </span>
              </button>
            </div>
            <p class="settings__hint">{{ t('settings.appearance.hint') }}</p>
          </section>

          <section class="settings__section" aria-labelledby="settings-language-title">
            <div class="settings__section-head">
              <h3 id="settings-language-title" class="settings__section-title">{{ t('settings.language.title') }}</h3>
              <p class="settings__section-desc">{{ t('settings.language.desc') }}</p>
            </div>

            <div class="settings__languages" role="radiogroup" :aria-label="t('settings.language.groupAria')">
              <button
                v-for="option in languageOptions"
                :key="option.value"
                type="button"
                role="radio"
                class="settings-language"
                :lang="option.value === 'system' ? localeState.locale : option.value"
                :class="{ 'is-active': localeState.preference === option.value }"
                :aria-checked="localeState.preference === option.value"
                @click="setLocalePreference(option.value)"
              >
                <span class="settings-language__name">{{ option.label }}</span>
                <span class="settings-language__desc">{{ option.description }}</span>
                <span class="settings-language__mark" aria-hidden="true">
                  <AppIcon
                    v-if="localeState.preference === option.value"
                    name="check"
                    :size="12"
                    :stroke-width="2.2"
                  />
                </span>
              </button>
            </div>
            <p class="settings__language-current">
              {{ t('settings.language.current', { language: currentLanguageLabel }) }}
            </p>
            <p class="settings__hint">{{ t('settings.language.hint') }}</p>
          </section>

          <CaptureSettings />

          <footer class="settings__footer">
            <span>{{ t('settings.version', { version: APP_VERSION }) }}</span>
            <a
              class="settings__project-link"
              href="https://github.com/wandering-pointer/tag-haven"
              target="_blank"
              rel="noopener noreferrer"
            >
              {{ t('settings.projectLink') }}
            </a>
          </footer>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.settings__panel {
  width: min(600px, 100%);
}

.settings__body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.settings__section {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.settings__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--th-text-muted);
  font-size: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--th-border);
}

.settings__project-link {
  color: var(--th-text-muted);
  font-size: 12px;
  text-decoration: none;
}

.settings__project-link:hover {
  color: var(--th-accent);
  text-decoration: underline;
}

.settings__section-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.settings__section-title {
  margin: 0;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
}

.settings__section-desc {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.settings__themes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.settings__languages {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.settings-language {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-surface);
  color: var(--th-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease,
    box-shadow 0.12s ease;
}

.settings-language:hover {
  border-color: var(--th-border-strong);
  background: var(--th-surface-muted);
}

.settings-language.is-active {
  border-color: var(--th-accent);
  background: var(--th-accent-softer);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.settings-language__name {
  overflow-wrap: anywhere;
  padding-right: 22px;
  font-size: 13px;
  font-weight: 600;
}

.settings-language__desc {
  overflow-wrap: anywhere;
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.settings-language__mark {
  position: absolute;
  top: 10px;
  right: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: 1px solid var(--th-border-strong);
  border-radius: 50%;
  background: var(--th-surface);
  color: transparent;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease,
    color 0.12s ease;
}

.settings-language.is-active .settings-language__mark {
  border-color: var(--th-accent);
  background: var(--th-accent);
  color: #ffffff;
}

.settings__language-current {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12px;
}

.settings-theme {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 9px;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-surface);
  color: var(--th-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease,
    box-shadow 0.12s ease;
}

.settings-theme:hover {
  border-color: var(--th-border-strong);
  background: var(--th-surface-muted);
}

.settings-theme.is-active {
  border-color: var(--th-accent);
  background: var(--th-accent-softer);
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.settings-theme__preview {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 78px;
  margin-bottom: 7px;
  border: 1px solid var(--th-border);
  border-radius: 9px;
  overflow: hidden;
}

.settings-theme__window {
  display: flex;
  flex-direction: column;
  width: 78%;
  height: 58%;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 6px;
  overflow: hidden;
  box-shadow: 0 2px 5px rgba(18, 38, 50, 0.14);
}

.settings-theme__bar {
  flex: none;
  height: 9px;
}

.settings-theme__body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.settings-theme__side {
  flex: none;
  width: 26%;
}

.settings-theme__main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  padding: 6px 7px;
}

.settings-theme__line {
  display: block;
  width: 82%;
  height: 3px;
  border-radius: 2px;
  background: rgba(128, 148, 160, 0.55);
}

.settings-theme__line--short {
  width: 52%;
}

/* 三种预览各自给出页背景与窗口底色；窗口内部用半透明灰适配亮暗两套底色。 */
.settings-theme--light .settings-theme__preview {
  background: #eef1f4;
}

.settings-theme--light .settings-theme__window {
  background: #ffffff;
}

.settings-theme--light .settings-theme__bar {
  background: #e1e7ec;
}

.settings-theme--light .settings-theme__side {
  background: #f1f4f6;
}

.settings-theme--dark .settings-theme__preview {
  background: #15191d;
}

.settings-theme--dark .settings-theme__window {
  border-color: #2f383f;
  background: #1e2429;
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.4);
}

.settings-theme--dark .settings-theme__bar {
  background: #2f383f;
}

.settings-theme--dark .settings-theme__side {
  background: #1a2025;
}

.settings-theme--system .settings-theme__preview {
  background: linear-gradient(90deg, #eef1f4 0 50%, #15191d 50% 100%);
}

.settings-theme--system .settings-theme__window {
  border-color: transparent;
  background: linear-gradient(90deg, #ffffff 0 50%, #1e2429 50% 100%);
}

.settings-theme--system .settings-theme__bar {
  background: linear-gradient(90deg, #e1e7ec 0 50%, #2f383f 50% 100%);
}

.settings-theme--system .settings-theme__side {
  background: linear-gradient(90deg, #f1f4f6 0 50%, #1a2025 50% 100%);
}

.settings-theme--system .settings-theme__main {
  background: transparent;
}

.settings-theme__name {
  font-size: 13px;
  font-weight: 600;
}

.settings-theme__desc {
  color: var(--th-text-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.settings-theme__mark {
  position: absolute;
  top: 15px;
  right: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: 1px solid var(--th-border-strong);
  border-radius: 50%;
  background: var(--th-surface);
  color: transparent;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease,
    color 0.12s ease;
}

.settings-theme.is-active .settings-theme__mark {
  border-color: var(--th-accent);
  background: var(--th-accent);
  color: #ffffff;
}

.settings__hint {
  margin: 0;
  padding-top: 12px;
  border-top: 1px solid var(--th-border);
  color: var(--th-text-faint);
  font-size: 11.5px;
  line-height: 1.6;
}

@media (max-width: 520px) {
  .settings__themes {
    grid-template-columns: 1fr;
  }

  .settings__languages {
    grid-template-columns: 1fr;
  }

  .settings-theme__preview {
    height: 64px;
  }
}
</style>
