<script setup lang="ts">
/**
 * 应用根组件：顶栏显示应用名与后端连接状态，主体是工作台页面。
 *
 * 连接状态分三种：
 * - 普通浏览器：没有桌面桥接，走相对 `/api`，失败显示「后端未连接」。
 * - Electron 开发态：每次检查都重新向预加载桥接取本机后端端口；端口为空、非十进制或调用失败
 *   都显示「本机后端未就绪或已退出」，并提供重试，绝不回退到相对 `/api`。
 * - 已连通：显示后端返回的应用名与状态。
 *
 * 健康检查不受项目访问密钥影响，这里不附带任何凭据。
 */
import { computed, onMounted, ref } from 'vue';
import { APP_NAME, type HealthInfo } from '@tag-haven/shared';
import { ApiNotReadyError, probeDesktopBridge, requestApi } from './api/client';
import WorkspaceView from './components/WorkspaceView.vue';

/** 连接状态。 */
type ConnectionState = 'checking' | 'connected' | 'offline' | 'not-ready';

/** 当前连接状态。 */
const state = ref<ConnectionState>('checking');

/** 已连通时的文案。 */
const connectedText = ref('');

/** 失败时的原因。 */
const failureText = ref('');

/** 是否处在 Electron 桌面环境（存在桌面桥接）。 */
const isDesktop = ref(false);

/** 顶栏状态文案。 */
const statusText = computed(() => {
  if (state.value === 'checking') {
    return '正在检查后端服务…';
  }
  if (state.value === 'connected') {
    return connectedText.value;
  }
  if (state.value === 'not-ready') {
    return '本机后端未就绪或已退出';
  }
  return '后端未连接';
});

/** 是否显示重试按钮：失败状态下都允许重新取端口并重试。 */
const canRetry = computed(() => state.value === 'offline' || state.value === 'not-ready');

/** 重新探测桥接并检查后端；每次调用都会重新取端口，后端恢复后可自动连通。 */
async function checkHealth(): Promise<void> {
  state.value = 'checking';
  failureText.value = '';
  isDesktop.value = probeDesktopBridge().kind !== 'absent';

  try {
    const { data } = await requestApi<HealthInfo>({ method: 'GET', url: '/health' });
    connectedText.value = `${data.app} 后端连接正常（${data.status}）`;
    state.value = 'connected';
  } catch (err) {
    if (err instanceof ApiNotReadyError) {
      // 桥接在但端口不可用：Electron 下后端没起来或已退出，不回退相对基址。
      state.value = 'not-ready';
      failureText.value = err.message;
      return;
    }
    failureText.value = err instanceof Error ? err.message : String(err);
    state.value = 'offline';
  }
}

onMounted(() => {
  void checkHealth();
});
</script>

<template>
  <div class="app">
    <header class="app__header">
      <h1 class="app__title">{{ APP_NAME }} 文件标签工作台</h1>
      <div class="app__status">
        <p
          class="app__health"
          :class="{ 'is-error': state === 'offline' || state === 'not-ready' }"
          role="status"
        >
          {{ statusText }}
        </p>
        <button v-if="canRetry" type="button" class="app__retry" @click="checkHealth">重试</button>
      </div>
    </header>
    <p v-if="failureText" class="app__detail" role="alert">
      {{ failureText }}<template v-if="state === 'not-ready'">；请重启桌面应用后再试。</template>
    </p>
    <WorkspaceView />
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
  background: #f5f6f8;
  color: #1f2329;
  font-family:
    'Microsoft YaHei UI',
    'PingFang SC',
    'Segoe UI',
    system-ui,
    sans-serif;
  -webkit-font-smoothing: antialiased;
}
</style>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}

.app__header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 16px;
  padding: 12px 16px;
  border-bottom: 1px solid #dcdfe6;
  background: #ffffff;
}

.app__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.app__status {
  display: flex;
  align-items: center;
  gap: 12px;
}

.app__health {
  margin: 0;
  color: #646a73;
  font-size: 13px;
}

.app__health.is-error {
  color: #c45656;
}

.app__retry {
  padding: 2px 10px;
  border: 1px solid #dcdfe6;
  border-radius: 4px;
  background: #ffffff;
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.app__retry:hover {
  border-color: #2f6fde;
  color: #2f6fde;
}

.app__detail {
  margin: 0;
  padding: 8px 16px;
  border-bottom: 1px solid #dcdfe6;
  background: #fdecec;
  color: #c45656;
  font-size: 13px;
}
</style>
