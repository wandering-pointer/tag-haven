<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { APP_NAME } from '@tag-haven/shared';

const health = ref<string>('正在检查后端服务…');
const error = ref<string>('');

onMounted(async () => {
  try {
    const res = await fetch('/api/health');
    const data = (await res.json()) as { status: string; app: string };
    health.value = `${data.app} 后端连接正常 (${data.status})`;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    health.value = '后端未连接';
  }
});
</script>

<template>
  <el-container class="page">
    <el-header>
      <h1>{{ APP_NAME }} - 空程序</h1>
    </el-header>
    <el-main>
      <el-card shadow="never">
        <template #header>初始化状态</template>
        <el-alert
          v-if="error"
          :title="health"
          type="warning"
          :description="`无法访问后端：${error}`"
          show-icon
        />
        <el-alert v-else :title="health" type="success" show-icon />
        <p>前端 Vue 3 + Element Plus 已就绪，后端 Fastify + Prisma 已就绪。</p>
      </el-card>
    </el-main>
  </el-container>
</template>

<style scoped>
.page {
  min-height: 100vh;
}
</style>
