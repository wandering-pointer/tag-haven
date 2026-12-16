/**
 * 工作台模式选择。
 *
 * - 真实项目模式：用户输入项目访问密钥后连接本机后端；密钥只存在这次会话的内存里。
 * - 内存示例模式：用户显式开启，用写死的演示数据浏览交互，不发任何请求。
 *
 * 两种模式互不混用数据。真实模式失败（未配置、密钥错误、后端未就绪）时如实显示原因，
 * 不自动回退到示例模式。
 */

import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { useWorkspaceDemo } from './useWorkspaceDemo';
import { useWorkspaceReal, type RealPhase, type RealWorkspace } from './useWorkspaceReal';
import type { WorkspaceController } from './model';
import type { CandidatesResponse } from '../api/project';

/** 页面顶部的模式文案。 */
export type WorkspaceMode = 'real' | 'demo';

/** 模式选择对外暴露的状态。 */
export interface WorkspaceSwitch {
  /** 当前模式。 */
  mode: Ref<WorkspaceMode>;
  /** 密钥输入框内容；只保存在内存里，不写存储。 */
  tokenDraft: Ref<string>;
  /** 密钥是否已提交并被接受。 */
  hasToken: ComputedRef<boolean>;
  /** 当前模式的工作台控制器。 */
  workspace: ComputedRef<WorkspaceController>;
  /** 真实模式的控制器；示例模式下为 null。 */
  real: ComputedRef<RealWorkspace | null>;
  /** 真实模式的连接阶段。 */
  phase: ComputedRef<RealPhase>;
  /** 真实模式的失败原因。 */
  failure: ComputedRef<string>;
  /** 项目尚未初始化时的项目名输入。 */
  initName: Ref<string>;
  /** 索引是否可用。 */
  indexReady: ComputedRef<boolean>;
  /** 未纳管原件与缺失文件。 */
  candidates: ComputedRef<CandidatesResponse | null>;
  /** 提交密钥并连接真实项目。 */
  connectReal: () => Promise<void>;
  /** 显式切换到内存示例模式。 */
  enterDemo: () => void;
  /** 回到真实项目模式；没有密钥时停在密钥输入。 */
  enterReal: () => void;
  /** 退出并清空密钥。 */
  forgetToken: () => void;
}

/** 创建模式选择状态。 */
export function useWorkspace(): WorkspaceSwitch {
  const demo = useWorkspaceDemo();
  const real = useWorkspaceReal();

  const mode = ref<WorkspaceMode>('real');
  const tokenDraft = ref('');
  /** 已提交并通过校验的密钥；只有它会被用于请求。 */
  const acceptedToken = ref('');

  const hasToken = computed(() => acceptedToken.value !== '');

  const workspace = computed<WorkspaceController>(() => (mode.value === 'real' ? real : demo));

  /** 提交密钥并连接真实项目。 */
  async function connectReal(): Promise<void> {
    const token = tokenDraft.value.trim();
    if (token === '') {
      real.failure.value = '请填写项目访问密钥。';
      return;
    }
    mode.value = 'real';
    acceptedToken.value = token;
    await real.connect(token);
    if (real.phase.value !== 'ready' && real.phase.value !== 'uninitialized') {
      // 连接失败：保留输入方便改后重试；已提交的密钥与任何已载入数据都不保留。
      acceptedToken.value = '';
    }
  }

  return {
    mode,
    tokenDraft,
    hasToken,
    workspace,
    real: computed(() => (mode.value === 'real' ? real : null)),
    phase: computed(() => real.phase.value),
    failure: computed(() => real.failure.value),
    initName: real.initName,
    indexReady: computed(() => real.indexReady.value),
    candidates: computed(() => real.candidates.value),
    connectReal,
    enterDemo() {
      // 切到示例：作废真实模式所有在途响应，示例数据不会与真实项目混用。
      if (mode.value === 'real') {
        real.invalidateSession();
      }
      mode.value = 'demo';
    },
    enterReal() {
      mode.value = 'real';
    },
    forgetToken() {
      // 退出：清空密钥与已载入的数据，作废所有在途响应。
      real.resetSession();
      acceptedToken.value = '';
      tokenDraft.value = '';
      real.phase.value = 'idle';
      real.failure.value = '';
    },
  };
}
