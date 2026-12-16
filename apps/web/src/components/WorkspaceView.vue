<script setup lang="ts">
/**
 * 工作台页面：左侧空间树，中间查询编辑器与文件列表，右侧标签面板与详情预览。
 *
 * 两种模式互不混用数据：
 * - 真实项目：先在页面输入项目访问密钥连接本机后端；未配置、密钥错误、后端未就绪都如实显示，
 *   不自动回到示例数据。
 * - 内存示例：由用户显式开启，用写死的演示数据浏览交互，不发任何请求。
 */
import { computed, ref, watch } from 'vue';
import QueryEditor from './QueryEditor.vue';
import TagManager from './TagManager.vue';
import { DEMO_NOTICE_SUFFIX, DEMO_NOTICE_TEXT } from '../workspace/constants';
import { takeDragPayload } from '../workspace/dragState';
import { useWorkspace } from '../workspace/useWorkspace';
import FileDetail from '../workspace/components/FileDetail.vue';
import FileList from '../workspace/components/FileList.vue';
import SpaceTree from '../workspace/components/SpaceTree.vue';
import TagPanel from '../workspace/components/TagPanel.vue';

const switcher = useWorkspace();
/** 当前模式的工作台控制器；真实模式与示例模式都实现同一个接口。 */
const active = switcher.workspace;

/** 真实模式是否已经连上项目。 */
const isRealReady = computed(
  () => switcher.mode.value === 'real' && switcher.phase.value === 'ready',
);

/** 真实模式的标签与快捷组管理；示例模式没有这一块，保持独立。 */
const lexicon = computed(() => switcher.real.value?.lexicon ?? null);

/** 真实模式里原件缺失的文件；示例模式没有这一块。 */
const missingFiles = computed(() => switcher.real.value?.missingFiles.value ?? []);

/** 已扫描出的未纳管原件路径；没有扫描过时为空数组。 */
const rebindCandidates = computed(() => switcher.real.value?.rebindCandidates.value ?? []);

/** 每个缺失文件当前选中的新路径，按文件标识记录。 */
const rebindChoices = ref<Record<string, string>>({});

/** 等待二次确认的重新绑定：旧路径与新路径都确定后才出现确认区。 */
const pendingRebind = ref<{ fileId: string; relativePath: string } | null>(null);

// 缺失文件集合变化后（重新扫描、重绑定、换项目），作废已不在集合里的选择与待确认项。
watch(missingFiles, (files) => {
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
});

// 候选变化后，作废不在候选里的选择与待确认项：不能用过期路径继续提交。
watch(rebindCandidates, (paths) => {
  const available = new Set(paths);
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
});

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

/** 确认后提交重新绑定；成功后清掉该文件的选择与待确认项。 */
async function confirmRebind(): Promise<void> {
  const pending = pendingRebind.value;
  const real = switcher.real.value;
  if (pending === null || real === null) {
    return;
  }
  const ok = await real.rebind(pending.fileId, pending.relativePath);
  if (ok) {
    pendingRebind.value = null;
    const next = { ...rebindChoices.value };
    delete next[pending.fileId];
    rebindChoices.value = next;
  }
}

/** 缺失文件旧路径的显示文案。 */
function missingPathText(relativePath: string): string {
  return relativePath === '' ? '（文件根）' : relativePath;
}

/** 是否要显示工作区。 */
const showWorkspace = computed(() => isRealReady.value || switcher.mode.value === 'demo');

/** 操作反馈文案；示例模式带上「仅内存示例」说明。 */
const feedbackText = computed(() => {
  const current = active.value.feedback.value;
  if (!current) {
    return '';
  }
  return switcher.mode.value === 'demo'
    ? `${current.message}${DEMO_NOTICE_SUFFIX}`
    : current.message;
});

/** 结果统计文案。 */
const resultText = computed(() => {
  const loaded = active.value.visibleCount.value;
  const total = active.value.totalCount.value;
  return loaded === total ? `共 ${total} 个文件` : `已载入 ${loaded} 个，共 ${total} 个`;
});

/** 拖拽赋标：只作用在松手的那一行。 */
function onDropPayload(fileId: string, payload: ReturnType<typeof takeDragPayload>): void {
  if (payload !== null) {
    active.value.dropOnFile(fileId, payload);
  }
}

/** 提交密钥连接真实项目。 */
function onConnect(): void {
  void switcher.connectReal();
}
</script>

<template>
  <div class="workspace">
    <section class="workspace__mode" aria-label="数据来源">
      <div class="workspace__mode-bar">
        <span class="workspace__mode-current">
          当前模式：<strong>{{ switcher.mode.value === 'real' ? '真实项目' : '内存示例' }}</strong>
        </span>
        <button
          v-if="switcher.mode.value === 'demo'"
          type="button"
          class="workspace__button"
          @click="switcher.enterReal"
        >
          回到真实项目
        </button>
        <button
          v-if="switcher.mode.value === 'real' && !switcher.hasToken.value"
          type="button"
          class="workspace__button"
          @click="switcher.enterDemo"
        >
          改用内存示例
        </button>
        <button
          v-if="switcher.mode.value === 'real' && switcher.hasToken.value"
          type="button"
          class="workspace__button"
          @click="switcher.forgetToken"
        >
          退出并清除密钥
        </button>
      </div>

      <p v-if="switcher.mode.value === 'demo'" class="workspace__notice" role="status">
        <strong>内存示例</strong>{{ DEMO_NOTICE_TEXT }}
      </p>

      <form
        v-if="switcher.mode.value === 'real' && !switcher.hasToken.value"
        class="workspace__token"
        @submit.prevent="onConnect"
      >
        <label class="workspace__label" for="workspace-token">项目访问密钥</label>
        <input
          id="workspace-token"
          v-model="switcher.tokenDraft.value"
          class="workspace__input"
          type="password"
          autocomplete="off"
          placeholder="后端配置的访问密钥，只保存在这次会话的内存里"
        />
        <button type="submit" class="workspace__button workspace__button--primary">连接项目</button>
        <p class="workspace__hint">
          密钥只随项目请求发送，不写存储、不进日志。连接失败时不会自动改用示例数据。
        </p>
        <p v-if="switcher.failure.value" class="workspace__error" role="alert">
          {{ switcher.failure.value }}
        </p>
      </form>
    </section>

    <div v-if="switcher.mode.value === 'real' && switcher.phase.value === 'loading'" class="workspace__state">
      正在连接本机后端…
    </div>

    <div
      v-else-if="switcher.mode.value === 'real' && switcher.phase.value === 'not-ready'"
      class="workspace__state workspace__state--error"
      role="alert"
    >
      本机后端未就绪或已退出。请确认桌面应用仍在运行后重试。
      <button type="button" class="workspace__button" @click="switcher.enterReal">重新输入密钥</button>
    </div>

    <div
      v-else-if="switcher.mode.value === 'real' && switcher.phase.value === 'uninitialized'"
      class="workspace__state"
    >
      <p>这个项目根目录还没有初始化。初始化会创建配置、文件与数据目录和初始清单。</p>
      <form class="workspace__token" @submit.prevent="switcher.real.value?.initialize()">
        <label class="workspace__label" for="workspace-init-name">项目显示名</label>
        <input
          id="workspace-init-name"
          v-model="switcher.initName.value"
          class="workspace__input"
          type="text"
          autocomplete="off"
          placeholder="例如：我的资料库"
        />
        <button type="submit" class="workspace__button workspace__button--primary">初始化项目</button>
      </form>
    </div>

    <div
      v-else-if="switcher.mode.value === 'real' && switcher.phase.value === 'unconfigured'"
      class="workspace__state workspace__state--error"
      role="alert"
    >
      <p>后端没有配置项目根目录与访问密钥，项目接口未就绪。</p>
      <p class="workspace__hint">
        请在启动后端时设置项目根目录与访问密钥后重试；这段时间可以改用内存示例浏览交互。
      </p>
      <div class="workspace__actions">
        <button type="button" class="workspace__button" @click="switcher.enterReal">重新输入密钥</button>
        <button type="button" class="workspace__button" @click="switcher.enterDemo">改用内存示例</button>
      </div>
    </div>

    <div
      v-else-if="switcher.mode.value === 'real' && switcher.phase.value === 'auth-failed'"
      class="workspace__state workspace__state--error"
      role="alert"
    >
      <p>{{ switcher.failure.value || '访问密钥无效。' }}</p>
      <button type="button" class="workspace__button" @click="switcher.enterReal">重新输入密钥</button>
    </div>

    <div
      v-else-if="switcher.mode.value === 'real' && switcher.phase.value === 'failed'"
      class="workspace__state workspace__state--error"
      role="alert"
    >
      {{ switcher.failure.value || '连接项目失败。' }}
      <button type="button" class="workspace__button" @click="switcher.enterReal">重新输入密钥</button>
    </div>

    <div v-else-if="showWorkspace" class="workspace__body">
      <aside class="workspace__side workspace__side--spaces">
        <SpaceTree
          :node="active.spaceTree.value"
          :selected-space="active.selectedSpace.value"
          @select="(path) => (active.selectedSpace.value = path)"
        />
      </aside>

      <main class="workspace__main">
        <section class="workspace__query" aria-label="检索">
          <h2 class="workspace__heading">检索</h2>
          <QueryEditor
            v-model="active.queryText.value"
            :tags="active.tagOptions.value"
            :spaces="active.spaceOptions.value"
          />
          <p class="workspace__result">{{ resultText }}</p>
          <p v-if="active.queryError.value" class="workspace__error" role="alert">
            {{ active.queryError.value }}；查询未发送，列表保留上一次的结果。请修正查询，或清空查询浏览全部。
          </p>
        </section>

        <div v-if="switcher.mode.value === 'real'" class="workspace__actions">
          <button type="button" class="workspace__button" :disabled="active.busy.value" @click="switcher.real.value?.refresh()">
            重新扫描
          </button>
          <button type="button" class="workspace__button" :disabled="active.busy.value" @click="switcher.real.value?.loadCandidates()">
            查看未纳管原件
          </button>
          <button
            v-if="!switcher.indexReady.value"
            type="button"
            class="workspace__button workspace__button--primary"
            :disabled="active.busy.value"
            @click="switcher.real.value?.rebuild()"
          >
            重建索引
          </button>
        </div>

        <p v-if="switcher.mode.value === 'real' && !switcher.indexReady.value" class="workspace__error" role="alert">
          索引与当前 JSON 事实不同代，检索与写入都不可用。请先重建索引。
        </p>

        <ul
          v-if="switcher.mode.value === 'real' && switcher.candidates.value?.newPaths.length"
          class="workspace__candidates"
        >
          <li v-for="path in switcher.candidates.value.newPaths" :key="path" class="workspace__candidate">
            <span class="workspace__candidate-path">{{ path }}</span>
            <button
              type="button"
              class="workspace__button"
              :disabled="active.busy.value"
              @click="switcher.real.value?.adopt(path)"
            >
              确认纳管
            </button>
          </li>
        </ul>

        <section
          v-if="switcher.mode.value === 'real' && missingFiles.length > 0"
          class="workspace__rebinds"
          aria-label="缺失原件重新绑定"
        >
          <h2 class="workspace__heading">缺失原件重新绑定</h2>
          <p class="workspace__hint">
            这些文件的原件不在原位置，标签与采集来源仍然保留。重新绑定只改文件身份指向的位置，
            不移动也不删除任何原件；请先扫描未纳管原件，再为每个文件明确选择新路径并确认。
          </p>
          <p v-if="rebindCandidates.length === 0" class="workspace__hint">
            还没有可选的新路径：点上面的「查看未纳管原件」扫描后再选。
          </p>
          <ul class="workspace__rebind-list">
            <li v-for="file in missingFiles" :key="file.fileId" class="workspace__rebind">
              <p class="workspace__rebind-old">旧路径：{{ missingPathText(file.relativePath) }}</p>
              <div class="workspace__rebind-row">
                <label class="workspace__label" :for="`rebind-${file.fileId}`">新路径</label>
                <select
                  :id="`rebind-${file.fileId}`"
                  class="workspace__select"
                  :value="rebindChoiceOf(file.fileId)"
                  :disabled="active.busy.value || rebindCandidates.length === 0"
                  @change="setRebindChoice(file.fileId, $event)"
                >
                  <option value="">选择未纳管原件</option>
                  <option v-for="path in rebindCandidates" :key="path" :value="path">
                    {{ path }}
                  </option>
                </select>
                <button
                  type="button"
                  class="workspace__button"
                  :disabled="active.busy.value || rebindChoiceOf(file.fileId) === ''"
                  @click="askRebind(file.fileId, rebindChoiceOf(file.fileId))"
                >
                  重新绑定
                </button>
              </div>
              <div
                v-if="pendingRebind?.fileId === file.fileId"
                class="workspace__rebind-confirm"
                role="group"
                :aria-label="`确认重新绑定「${file.relativePath}」`"
              >
                <p class="workspace__rebind-confirm-text">
                  确认把「{{ missingPathText(file.relativePath) }}」重新绑定到「{{
                    pendingRebind.relativePath
                  }}」？文件标识、标签与采集来源保持不变，原件不会被移动或删除。
                </p>
                <div class="workspace__actions">
                  <button
                    type="button"
                    class="workspace__button workspace__button--primary"
                    :disabled="active.busy.value"
                    @click="confirmRebind"
                  >
                    确认重新绑定
                  </button>
                  <button type="button" class="workspace__button" @click="cancelRebind">
                    取消
                  </button>
                </div>
              </div>
            </li>
          </ul>
        </section>

        <FileList
          :rows="active.rows.value"
          :selected-ids="active.selectedIds.value"
          :active-file-id="active.activeFileId.value"
          :all-selected="active.allVisibleSelected.value"
          :loaded-count="active.visibleCount.value"
          :total-count="active.totalCount.value"
          :has-more="active.hasMore.value"
          :busy="active.busy.value"
          @toggle="active.toggleSelect"
          @toggle-all="active.toggleSelectAllVisible"
          @activate="active.setActiveFile"
          @drop-payload="onDropPayload"
          @load-more="active.loadMore"
        />

        <p
          v-if="active.feedback.value"
          class="workspace__feedback"
          :class="{ 'is-error': !active.feedback.value.ok }"
          role="status"
        >
          {{ feedbackText }}
        </p>
      </main>

      <aside class="workspace__side workspace__side--tags">
        <TagPanel
          :tags="active.tagsInUse.value"
          :groups="active.groupsWithTags.value"
          :draft="active.tagDraft.value"
          :selected-count="active.selectedCount.value"
          @assign-tag="active.assignTagToSelection"
          @assign-group="active.assignGroupToSelection"
          @submit-draft="active.submitDraft"
          @update-draft="(value) => (active.tagDraft.value = value)"
        />
        <template v-if="lexicon">
          <hr class="workspace__divider" />
          <details class="workspace__manager">
            <summary class="workspace__manager-summary">标签与快捷组管理</summary>
            <TagManager
              :tags="lexicon.tags.value"
              :groups="lexicon.groups.value"
              :tag-file-counts="lexicon.tagFileCounts.value"
              :busy="active.busy.value"
              :index-ready="switcher.indexReady.value"
              :lexicon="lexicon"
            />
          </details>
        </template>
        <hr class="workspace__divider" />
        <FileDetail
          :file="active.activeFile.value"
          :tags="active.activeFileTags.value"
          :preview="active.preview.value"
          @remove-tag="active.removeActiveTag"
        />
      </aside>
    </div>
  </div>
</template>

<style scoped>
/* 主题变量：局部定义，只作用于工作台子树。 */
.workspace {
  --ws-color-bg: #f5f6f8;
  --ws-color-surface: #ffffff;
  --ws-color-surface-muted: #f0f2f5;
  --ws-color-border: #dcdfe6;
  --ws-color-text: #1f2329;
  --ws-color-muted: #646a73;
  --ws-color-accent: #2f6fde;
  --ws-color-accent-soft: #e8f0fe;
  --ws-color-on-accent: #ffffff;
  --ws-color-danger: #c45656;
  --ws-color-danger-soft: #fdecec;
  --ws-radius-sm: 4px;
  --ws-radius-md: 8px;
  --ws-gap: 16px;
  --ws-font-mono: 'Cascadia Mono', 'Consolas', 'Courier New', monospace;

  display: flex;
  flex-direction: column;
  gap: var(--ws-gap);
  min-height: 100%;
  padding: var(--ws-gap);
  background: var(--ws-color-bg);
  color: var(--ws-color-text);
  font-size: 14px;
  line-height: 1.5;
}

.workspace__mode {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.workspace__mode-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

.workspace__mode-current {
  color: var(--ws-color-muted);
  font-size: 13px;
}

.workspace__button {
  padding: 4px 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.workspace__button--primary {
  border-color: var(--ws-color-accent);
  background: var(--ws-color-accent);
  color: var(--ws-color-on-accent);
}

.workspace__button:disabled {
  cursor: default;
  opacity: 0.6;
}

.workspace__notice {
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--ws-color-border);
  border-inline-start: 3px solid var(--ws-color-accent);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-accent-soft);
  font-size: 13px;
}

.workspace__notice strong {
  margin-inline-end: 6px;
}

.workspace__token {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.workspace__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.workspace__input {
  flex: 1;
  min-width: 12rem;
  padding: 6px 8px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
}

.workspace__hint {
  flex-basis: 100%;
  margin: 0;
  color: var(--ws-color-muted);
  font-size: 12px;
}

.workspace__state {
  display: flex;
  flex-direction: column;
  gap: 12px;
  align-items: flex-start;
  padding: 16px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.workspace__state--error {
  border-color: var(--ws-color-danger);
  background: var(--ws-color-danger-soft);
  color: var(--ws-color-danger);
}

.workspace__state p {
  margin: 0;
}

.workspace__body {
  display: grid;
  grid-template-columns: 15rem minmax(0, 1fr) 21rem;
  gap: var(--ws-gap);
  align-items: start;
}

.workspace__side,
.workspace__main {
  display: flex;
  flex-direction: column;
  gap: var(--ws-gap);
  min-width: 0;
}

.workspace__side > :is(section),
.workspace__query {
  padding: 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.workspace__heading {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.workspace__result {
  margin: 8px 0 0;
  color: var(--ws-color-muted);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.workspace__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.workspace__candidates {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
  list-style: none;
}

.workspace__candidate {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.workspace__candidate-path {
  overflow-wrap: anywhere;
  font-size: 13px;
}

.workspace__rebinds {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.workspace__rebind-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.workspace__rebind {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface-muted);
}

.workspace__rebind-old {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: 13px;
}

.workspace__rebind-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.workspace__select {
  flex: 1 1 12rem;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  color: inherit;
  font: inherit;
}

.workspace__rebind-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--ws-color-accent);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-accent-soft);
}

.workspace__rebind-confirm-text {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: 13px;
}

.workspace__error {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-danger-soft);
  color: var(--ws-color-danger);
  font-size: 13px;
}

.workspace__feedback {
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-color-surface);
  font-size: 13px;
}

.workspace__feedback.is-error {
  border-color: var(--ws-color-danger);
  background: var(--ws-color-danger-soft);
  color: var(--ws-color-danger);
}

.workspace__divider {
  width: 100%;
  margin: 0;
  border: 0;
  border-top: 1px solid var(--ws-color-border);
}

.workspace__manager {
  padding: 12px;
  border: 1px solid var(--ws-color-border);
  border-radius: var(--ws-radius-md);
  background: var(--ws-color-surface);
}

.workspace__manager-summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: var(--ws-color-muted);
}

.workspace__manager[open] .workspace__manager-summary {
  margin-bottom: 8px;
}

/* 中等宽度：标签与详情并排到主栏下方，空间树保持侧栏。 */
@media (max-width: 1180px) {
  .workspace__body {
    grid-template-columns: 15rem minmax(0, 1fr);
  }

  .workspace__side--tags {
    grid-column: 2;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
    align-items: start;
  }

  .workspace__divider {
    display: none;
  }
}

/* 窄屏：单列，空间树折叠成可滚动的短面板。 */
@media (max-width: 760px) {
  .workspace {
    padding: 12px;
  }

  .workspace__body {
    grid-template-columns: minmax(0, 1fr);
  }

  .workspace__side--tags {
    grid-column: 1;
  }

  .workspace__side--spaces {
    max-height: 12rem;
    overflow: auto;
  }
}
</style>
