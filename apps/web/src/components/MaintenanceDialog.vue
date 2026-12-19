<script setup lang="ts">
/**
 * 项目维护对话框：索引重建、重新扫描、未纳管原件纳管与缺失原件重新绑定。
 *
 * 所有会改动项目状态的操作都要用户明确点击才发生：新原件只列为候选，不自动纳管；
 * 缺失原件必须逐个选择新路径并二次确认，不移动也不删除任何原件。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';

/** 缺失文件的最小展示信息；界面只需要标识与旧路径。 */
interface MissingFileItem {
  /** 文件标识。 */
  fileId: string;
  /** 清单里记录的旧相对路径。 */
  relativePath: string;
}

const props = defineProps<{
  /** 原件缺失的文件列表。 */
  missingFiles: MissingFileItem[];
  /** 已扫描出的未纳管原件路径。 */
  candidates: string[];
  /** 是否已经扫描过未纳管原件。 */
  candidatesScanned: boolean;
  /** 是否正在执行操作。 */
  busy: boolean;
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 最近一次操作反馈。 */
  feedback: { ok: boolean; message: string } | null;
}>();

const emit = defineEmits<{
  /** 关闭对话框。 */
  close: [];
  /** 重新扫描原件并同步索引。 */
  refresh: [];
  /** 列出未纳管原件。 */
  loadCandidates: [];
  /** 确认纳入勾选的原件。 */
  adopt: [paths: string[]];
  /** 重建索引。 */
  rebuild: [];
  /** 提交缺失原件的重新绑定。 */
  rebind: [fileId: string, relativePath: string];
}>();

/** 不默认选中新扫描出的文件。 */
const checked = ref(new Set<string>());
function toggleAll(): void {
  checked.value = checked.value.size === props.candidates.length ? new Set() : new Set(props.candidates);
}

/** 每个缺失文件当前选中的新路径，按文件标识记录。 */
const rebindChoices = ref<Record<string, string>>({});

/** 等待二次确认的重新绑定：旧路径与新路径都确定后才出现确认区。 */
const pendingRebind = ref<{ fileId: string; relativePath: string } | null>(null);

// 缺失文件集合变化后（重新扫描、重绑定、换项目），作废已不在集合里的选择与待确认项。
watch(
  () => props.missingFiles,
  (files) => {
    const ids = new Set(files.map((file) => file.fileId));
    const next: Record<string, string> = {};
    for (const [fileId, path] of Object.entries(rebindChoices.value)) {
      if (ids.has(fileId)) {
        next[fileId] = path;
      }
    }
    rebindChoices.value = next;
    if (pendingRebind.value !== null && !ids.has(pendingRebind.value.fileId)) {
      pendingRebind.value = null;
    }
  },
);

// 候选变化后，作废不在候选里的选择与待确认项：不能用过期路径继续提交。
watch(
  () => props.candidates,
  (paths) => {
    const available = new Set(paths);
    checked.value = new Set([...checked.value].filter((path) => available.has(path)));
    const next: Record<string, string> = {};
    for (const [fileId, path] of Object.entries(rebindChoices.value)) {
      if (available.has(path)) {
        next[fileId] = path;
      }
    }
    rebindChoices.value = next;
    if (pendingRebind.value !== null && !available.has(pendingRebind.value.relativePath)) {
      pendingRebind.value = null;
    }
  },
);

/** 某个缺失文件选中的新路径。 */
function rebindChoiceOf(fileId: string): string {
  return rebindChoices.value[fileId] ?? '';
}

/** 记录某个缺失文件选中的新路径；换选择时撤掉待确认项，必须重新确认。 */
function setRebindChoice(fileId: string, event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) {
    return;
  }
  rebindChoices.value = { ...rebindChoices.value, [fileId]: target.value };
  if (pendingRebind.value?.fileId === fileId) {
    pendingRebind.value = null;
  }
}

/** 进入二次确认：先把旧路径与新路径都摆出来。 */
function askRebind(fileId: string, relativePath: string): void {
  pendingRebind.value = { fileId, relativePath };
}

/** 取消二次确认。 */
function cancelRebind(): void {
  pendingRebind.value = null;
}

/** 确认后提交重新绑定；成功后由候选/缺失集合变化自动收起确认区。 */
function confirmRebind(): void {
  const pending = pendingRebind.value;
  if (pending === null || props.busy) {
    return;
  }
  emit('rebind', pending.fileId, pending.relativePath);
}

/** 缺失文件旧路径的显示文案。 */
function missingPathText(relativePath: string): string {
  return relativePath === '' ? '（文件根）' : relativePath;
}

/** 按 Esc 关闭对话框。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !props.busy) {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div class="th-modal" role="presentation" @click.self="emit('close')">
      <section
        class="th-modal__panel maint-panel"
        role="dialog"
        aria-modal="true"
        aria-label="项目维护"
      >
        <header class="th-modal__head">
          <h2 class="th-modal__title">
            <AppIcon name="wrench" :size="16" />
            项目维护
          </h2>
          <button
            type="button"
            class="th-icon-btn"
            aria-label="关闭项目维护"
            title="关闭"
            @click="emit('close')"
          >
            <AppIcon name="x" :size="15" />
          </button>
        </header>

        <div class="th-modal__body">
          <div
            v-if="props.feedback"
            class="th-alert maint-feedback"
            :class="props.feedback.ok ? 'th-alert--success' : 'th-alert--error'"
            role="status"
          >
            <AppIcon :name="props.feedback.ok ? 'check' : 'alert'" :size="15" />
            <span>{{ props.feedback.message }}</span>
          </div>

          <section class="maint-block" aria-label="索引状态">
            <div class="maint-block__head">
              <h3>索引状态</h3>
              <span class="th-badge" :class="{ 'th-badge--warn': !props.indexReady }">
                {{ props.indexReady ? '可用' : '不可用' }}
              </span>
            </div>
            <p v-if="props.indexReady" class="maint-text">
              可以正常搜索和编辑文件信息。
            </p>
            <p v-else class="maint-warn" role="alert">
              文件信息有变化，请先重建索引再搜索或编辑。
            </p>
            <div class="maint-actions">
              <button
                type="button"
                class="th-btn th-btn--sm"
                :class="{ 'th-btn--primary': !props.indexReady }"
                :disabled="props.busy"
                @click="emit('rebuild')"
              >
                <AppIcon name="refresh" :size="13" />
                重建索引
              </button>
            </div>
          </section>

          <section class="maint-block" aria-label="扫描原件">
            <div class="maint-block__head">
              <h3>扫描与纳管</h3>
            </div>
            <p class="maint-text">
              扫描项目的 files 目录及其子目录。只会将你勾选的文件纳入管理，不会移动原件。
            </p>
            <div class="maint-actions">
              <button type="button" class="th-btn th-btn--sm" :disabled="props.busy" @click="emit('refresh')">
                <AppIcon name="refresh" :size="13" />
                重新扫描原件
              </button>
              <button
                type="button"
                class="th-btn th-btn--sm"
                :disabled="props.busy"
                @click="emit('loadCandidates')"
              >
                <AppIcon name="inbox" :size="13" />
                扫描未管理文件
              </button>
            </div>

            <div class="maint-sub">
              <h4 class="maint-sub__title">
                未管理文件
                <span v-if="props.candidates.length > 0" class="th-badge">{{ props.candidates.length }}</span>
              </h4>
              <p v-if="!props.candidatesScanned" class="maint-text">
                点击「扫描未管理文件」查看可添加的文件。
              </p>
              <p v-else-if="props.candidates.length === 0" class="maint-text">
                没有发现未纳管原件。
              </p>
              <template v-else>
                <div class="maint-block__head">
                  <label><input type="checkbox" :checked="checked.size === candidates.length"
                    :indeterminate.prop="checked.size > 0 && checked.size < candidates.length"
                    :disabled="busy" @change="toggleAll" /> 全选（已选 {{ checked.size }}）</label>
                  <button class="th-btn th-btn--primary th-btn--sm" :disabled="busy || !indexReady || !checked.size"
                    @click="emit('adopt', [...checked])">纳入管理
                  </button>
                </div>
                <ul class="maint-list" style="max-height: 32vh; overflow: auto">
                  <li v-for="path in candidates" :key="path">
                    <label class="maint-candidate" style="cursor: pointer; justify-content: flex-start">
                      <input v-model="checked" type="checkbox" :value="path" :disabled="busy" />
                      <span class="maint-candidate__path">{{ path }}</span>
                    </label>
                  </li>
                </ul>
              </template>
            </div>
          </section>

          <section class="maint-block" aria-label="缺失原件重新绑定">
            <div class="maint-block__head">
              <h3>缺失原件重新绑定</h3>
              <span v-if="props.missingFiles.length > 0" class="th-badge th-badge--warn">
                {{ props.missingFiles.length }}
              </span>
            </div>
            <p class="maint-text">
              这些文件的原件不在原位置，标签与采集来源仍然保留。重新绑定只改文件身份指向的位置，不移动也不删除任何原件；请先扫描未纳管原件，再为每个文件明确选择新路径并确认。
            </p>
            <p v-if="props.missingFiles.length === 0" class="maint-text">
              当前没有缺失原件的文件。
            </p>
            <template v-else>
              <p v-if="props.candidates.length === 0" class="maint-text">
                还没有可选的新路径：点上面的「查看未纳管原件」扫描后再选。
              </p>
              <ul class="maint-list">
                <li v-for="file in props.missingFiles" :key="file.fileId" class="maint-rebind">
                  <p class="maint-rebind__old">旧路径：{{ missingPathText(file.relativePath) }}</p>
                  <div class="maint-rebind__row">
                    <label class="maint-label" :for="`rebind-${file.fileId}`">新路径</label>
                    <select
                      :id="`rebind-${file.fileId}`"
                      class="maint-select"
                      :value="rebindChoiceOf(file.fileId)"
                      :disabled="props.busy || props.candidates.length === 0"
                      @change="setRebindChoice(file.fileId, $event)"
                    >
                      <option value="">选择未纳管原件</option>
                      <option v-for="path in props.candidates" :key="path" :value="path">
                        {{ path }}
                      </option>
                    </select>
                    <button
                      type="button"
                      class="th-btn th-btn--sm"
                      :disabled="props.busy || rebindChoiceOf(file.fileId) === ''"
                      @click="askRebind(file.fileId, rebindChoiceOf(file.fileId))"
                    >
                      重新绑定
                    </button>
                  </div>
                  <div
                    v-if="pendingRebind?.fileId === file.fileId"
                    class="maint-confirm"
                    role="group"
                    :aria-label="`确认重新绑定「${file.relativePath}」`"
                  >
                    <p class="maint-confirm__text">
                      确认把「{{ missingPathText(file.relativePath) }}」重新绑定到「{{
                        pendingRebind.relativePath
                      }}」？文件标识、标签与采集来源保持不变，原件不会被移动或删除。
                    </p>
                    <div class="maint-actions">
                      <button
                        type="button"
                        class="th-btn th-btn--primary th-btn--sm"
                        :disabled="props.busy"
                        @click="confirmRebind"
                      >
                        确认重新绑定
                      </button>
                      <button type="button" class="th-btn th-btn--sm" @click="cancelRebind">取消</button>
                    </div>
                  </div>
                </li>
              </ul>
            </template>
          </section>
        </div>

        <footer class="th-modal__foot">
          <button type="button" class="th-btn" @click="emit('close')">关闭</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.maint-panel {
  width: min(720px, 100%);
}

.maint-feedback {
  margin-bottom: 12px;
}

.maint-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0 14px;
  border-bottom: 1px solid var(--th-border);
}

.maint-block:first-of-type {
  padding-top: 2px;
}

.maint-block:last-child {
  padding-bottom: 2px;
  border-bottom: 0;
}

.maint-block__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.maint-block__head h3 {
  margin: 0;
  color: var(--th-text);
  font-size: 13px;
  font-weight: 600;
}

.maint-text {
  margin: 0;
  color: var(--th-text-muted);
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.maint-warn {
  margin: 0;
  padding: 7px 10px;
  border-radius: var(--th-radius-sm);
  background: var(--th-warning-soft);
  color: var(--th-warning);
  font-size: 12.5px;
  line-height: 1.6;
}

.maint-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.maint-sub {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding: 10px 12px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-md);
  background: var(--th-surface-muted);
}

.maint-sub__title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  font-weight: 600;
}

.maint-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.maint-candidate {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 8px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
}

.maint-candidate__path {
  overflow-wrap: anywhere;
  color: var(--th-text);
  font-size: 12.5px;
}

.maint-rebind {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border: 1px solid var(--th-border);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
}

.maint-rebind__old {
  margin: 0;
  color: var(--th-text);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.maint-rebind__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.maint-label {
  color: var(--th-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.maint-select {
  flex: 1 1 200px;
  min-width: 0;
  height: 29px;
  padding: 0 8px;
  border: 1px solid var(--th-border-strong);
  border-radius: var(--th-radius-sm);
  background: var(--th-surface);
  color: var(--th-text);
  font-size: 12.5px;
}

.maint-select:focus {
  border-color: var(--th-accent);
  outline: none;
  box-shadow: 0 0 0 3px var(--th-accent-ring);
}

.maint-confirm {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border: 1px solid #a9d6d4;
  border-radius: var(--th-radius-sm);
  background: var(--th-accent-soft);
}

.maint-confirm__text {
  margin: 0;
  color: #15524f;
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
</style>
