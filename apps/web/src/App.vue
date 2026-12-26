<script setup lang="ts">
/**
 * 应用根组件：浏览器显示品牌顶栏，桌面应用复用系统标题栏而隐藏应用内顶栏；
 * 主体是工作台页面，设置面板挂在根部供各页面打开。
 *
 * 服务状态只在不可用时提示，正常时不显示任何状态标签：
 * - 普通浏览器：没有桌面桥接，走相对 `/api`，失败显示暂时无法连接。
 * - Electron 开发态：每次检查都重新向预加载桥接取本机后端端口；端口为空、非十进制或调用失败
 *   都视为暂时不可用，并提供重试，绝不回退到相对 `/api`。
 *
 * 健康检查不受项目访问密钥影响，这里不附带任何凭据。
 */
import { computed, onMounted, ref } from 'vue';
import { APP_NAME, type HealthInfo } from '@tag-haven/shared';
import { ApiNotReadyError, probeDesktopBridge, requestApi } from './api/client';
import AppIcon from './components/AppIcon.vue';
import SettingsView from './components/SettingsView.vue';
import WorkspaceView from './components/WorkspaceView.vue';
import { APP_VERSION } from './version';
import { t } from './i18n';
import { initAppearance } from './styles/appearance';
import './styles/theme.css';

/** 在挂载前应用已保存的亮暗主题，避免首屏闪烁。 */
initAppearance();

/** 连接状态。 */
type ConnectionState = 'checking' | 'connected' | 'offline' | 'not-ready';

/** 当前连接状态。 */
const state = ref<ConnectionState>('checking');

/** 桌面应用由系统标题栏提供窗口标题，不再重复显示应用内品牌顶栏。 */
const isDesktopApp = probeDesktopBridge().kind !== 'absent';

/** 不可用时的提示文案；连通与检查中为空。 */
const noticeText = computed(() => {
  if (state.value === 'not-ready') {
    return t('app.notice.notReady');
  }
  if (state.value === 'offline') {
    return t('app.notice.offline');
  }
  return '';
});

/** 是否显示不可用提示与重试按钮：只在确认连不上时出现。 */
const showNotice = computed(() => state.value === 'offline' || state.value === 'not-ready');

/** 重新探测桥接并检查服务；每次调用都会重新取端口，服务恢复后可自动连通。 */
async function checkHealth(): Promise<void> {
  state.value = 'checking';
  try {
    await requestApi<HealthInfo>({ method: 'GET', url: '/health' });
    state.value = 'connected';
  } catch (err) {
    if (err instanceof ApiNotReadyError) {
      // 桥接在但端口不可用：桌面端服务没起来或已退出，不回退相对基址。
      state.value = 'not-ready';
      return;
    }
    state.value = 'offline';
  }
}

onMounted(() => {
  void checkHealth();
});
</script>

<template>
  <div class="app">
    <header v-if="!isDesktopApp" class="app__header">
      <div class="app__brand">
        <img class="app__mark" src="/app-icon.svg" alt="" draggable="false" />
        <h1 class="app__title">{{ APP_NAME }} <small>{{ APP_VERSION }}</small></h1>
        <span class="app__subtitle">{{ t('app.subtitle') }}</span>
      </div>
    </header>
    <p v-if="showNotice" class="app__notice" role="alert">
      <AppIcon name="alert" :size="14" />
      <span class="app__notice-text">{{ noticeText }}</span>
      <button type="button" class="th-btn th-btn--sm app__retry" @click="checkHealth">
        <AppIcon name="refresh" :size="13" />
        {{ t('app.retry') }}
      </button>
    </p>
    <WorkspaceView />
    <SettingsView />
  </div>
</template>

<!-- 页面骨架样式：只在挂载点生效，组件外观由各组件的局部样式负责。 -->
<style>
html,
body,
#app {
  height: 100%;
}

body {
  margin: 0;
  overflow: hidden;
  background: var(--th-bg);
  color: var(--th-text);
  font-family:
    'Microsoft YaHei UI',
    'PingFang SC',
    'Segoe UI',
    system-ui,
    sans-serif;
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
}
</style>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.app__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  height: var(--th-topbar-height);
  padding: 0 12px 0 10px;
  border-bottom: 1px solid var(--th-border);
  background: var(--th-surface);
}

.app__brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.app__mark {
  flex: none;
  width: 32px;
  height: 32px;
}

.app__title {
  margin: 0;
  color: var(--th-text);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.app__title small {
  color: var(--th-text-muted);
  font-size: 12px;
  font-weight: 400;
}

.app__subtitle {
  padding-inline-start: 9px;
  border-inline-start: 1px solid var(--th-border);
  color: var(--th-text-muted);
  font-size: 12px;
  white-space: nowrap;
}

.app__notice {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  margin: 0;
  padding: 6px 14px;
  border-bottom: 1px solid var(--th-danger-border);
  background: var(--th-danger-soft);
  color: var(--th-danger);
  font-size: 12px;
  line-height: 1.5;
}

.app__notice > .app-icon {
  flex: none;
}

.app__notice-text {
  flex: 1;
  min-width: 0;
}

.app__retry {
  flex: none;
}
</style>
