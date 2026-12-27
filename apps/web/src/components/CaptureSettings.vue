<script setup lang="ts">
/** 全局开关与项目常驻授权分别保存，目录勾选互相独立。 */
import { computed, onMounted, ref } from 'vue';
import { requestApi, withProjectClient } from '../api/client';
import { t } from '../i18n';
import SpaceTree from '../workspace/components/SpaceTree.vue';
import { buildSpaceTree } from '../workspace/model';

defineProps<{ page: 'extension' | 'project' }>();
defineEmits<{ navigate: [page: 'extension' | 'project'] }>();

/** 当前会话的可选目录和本机常驻项目。 */
interface Settings {
  enabled: boolean;
  resident: boolean;
  others: { id: string; name: string }[];
  token: string;
  name?: string;
  directories: string[];
  paths: string[];
  port: number;
}

/** 只接受开关、选中路径与待撤销的常驻标识。 */
type Change = Partial<Pick<Settings, 'enabled' | 'resident' | 'paths'>> & { revokeId?: string };

const settings = ref<Settings>();
const busy = ref(false);
const failed = ref(false);
const checked = computed(() => new Set(settings.value?.paths));
const tree = computed(() => buildSpaceTree(settings.value?.directories ?? [], new Map(), t('space.root')));

/** 写入携带当前版本，项目切换或配置冲突时不覆盖其他会话。 */
async function sync(change?: Change) {
  if (busy.value) return;
  const state = settings.value;
  busy.value = true;
  try {
    const data = change && state ? {
      token: state.token, enabled: state.enabled, paths: state.paths, ...change,
    } : undefined;
    settings.value = (await requestApi<Settings>(withProjectClient({
      method: data ? 'PUT' : 'GET', url: '/capture/settings', data,
    }))).data;
  } catch {
    failed.value = true;
  } finally {
    busy.value = false;
  }
}

/** 目录开关不影响父级、下级或常驻状态。 */
function toggle(path: string) {
  const paths = new Set(checked.value);
  if (paths.has(path)) paths.delete(path);
  else paths.add(path);
  void sync({ paths: [...paths] });
}

onMounted(() => sync());
</script>

<template>
  <section class="capture">
    <h3>{{ t('capture.title') }}<template v-if="page === 'project'"> · {{ t('settings.locations') }}</template></h3>
    <p v-if="failed" role="alert">{{ t('capture.error') }}</p>
    <template v-else-if="settings">
      <template v-if="page === 'extension'">
        <label class="master">
          {{ t('capture.enable') }}
          <input class="switch" role="switch" type="checkbox" :checked="settings.enabled"
            :disabled="busy" @change="sync({ enabled: !settings.enabled })" />
        </label>
        <p>{{ t('settings.scope') }}</p>
        <p>{{ t('capture.hint', { port: settings.port }) }}</p>
        <div class="resident">
          <span>{{ settings.name || t('capture.empty') }}</span>
          <button v-if="settings.name" class="th-btn th-btn--sm" @click="$emit('navigate', 'project')">
            {{ t('settings.locations') }}
          </button>
        </div>
        <template v-if="settings.others.length">
          <p>{{ t('capture.others') }}</p>
          <div v-for="item in settings.others" :key="item.id" class="resident">
            <span>{{ item.name }}</span>
            <button class="th-btn th-btn--sm" :disabled="busy" @click="sync({ revokeId: item.id })">
              {{ t('capture.revoke') }}
            </button>
          </div>
        </template>
      </template>
      <template v-else>
        <div v-if="!settings.enabled" class="resident">
          <p>{{ t('settings.captureOff') }}</p>
          <button class="th-btn th-btn--sm" @click="$emit('navigate', 'extension')">
            {{ t('settings.extension') }}
          </button>
        </div>
        <p v-if="!settings.name">{{ t('capture.empty') }}</p>
        <template v-else>
          <label>
            <input type="checkbox" :checked="settings.resident" :disabled="busy"
              @change="sync({ resident: !settings.resident })" />
            {{ t('capture.resident') }}
          </label>
          <p>{{ t('capture.residentHint') }}</p>
          <p>{{ t('capture.folders', { name: settings.name }) }}</p>
          <div class="folders">
            <SpaceTree :node="tree" :checked-paths="checked" :busy="busy" :allow-transfer="false"
              @check="toggle" />
          </div>
        </template>
      </template>
    </template>
  </section>
</template>

<style scoped>
.capture { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; font-size: 13px; overflow-wrap: anywhere; }
h3, p { margin: 0; font-size: inherit; }
p { color: var(--th-text-muted); font-size: 12px; line-height: 1.5; }
.resident { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 20px; }
.master, .resident {
  justify-content: space-between;
  padding: 12px;
  background: var(--th-surface-muted);
  border-radius: var(--th-radius-sm);
}
.switch { flex: none; }
label { display: flex; align-items: center; gap: 7px; padding: 4px 0; cursor: pointer; }
input { margin: 0; accent-color: var(--th-accent); cursor: pointer; }
.switch {
  appearance: none;
  width: 34px;
  height: 20px;
  padding: 3px;
  border-radius: 10px;
  background: var(--th-text-faint);
}
.switch:checked { background: var(--th-accent); }
.switch::before {
  content: '';
  display: block;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--th-on-accent);
  box-shadow: var(--th-shadow-sm);
}
.switch:checked::before { transform: translateX(14px); }
@media (prefers-reduced-motion: no-preference) {
  .switch::before { transition: transform 0.15s ease; }
}
.folders {
  max-height: 290px;
  overflow: auto;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  padding: 5px;
}
</style>
