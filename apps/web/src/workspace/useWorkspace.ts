/**
 * 工作台模式选择与项目切换。
 *
 * - 真实项目模式：免密连接本机后端；可选绝对路径项目根（桌面端由原生目录选择器给出），
 *   省略时使用后端配置的默认项目根。不保存任何访问密钥。
 * - 内存示例模式：用户显式开启，用写死的演示数据浏览交互，不发任何请求。
 *
 * 两种模式互不混用数据。真实模式失败（未配置默认根、目录不可用、后端未就绪）时如实显示原因，
 * 不自动回退到示例模式。切换项目会作废旧会话的在途响应。
 */

import { computed, effectScope, getCurrentScope, onScopeDispose, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue';
import { selectProjectDirectory } from '../api/client';
import { t } from '../i18n';
import { useTutorial } from './useTutorial';
import { useWorkspaceDemo, type DemoWorkspace } from './useWorkspaceDemo';
import { useWorkspaceReal, type RealPhase, type RealWorkspace } from './useWorkspaceReal';
import type { WorkspaceController } from './model';
import type { CandidatesResponse } from '../api/project';

/** 页面顶部的模式文案。 */
export type WorkspaceMode = 'real' | 'demo';

/** 模式选择对外暴露的状态。 */
export interface WorkspaceSwitch {
  /** 当前模式。 */
  mode: Ref<WorkspaceMode>;
  /** 当前模式的工作台控制器。 */
  workspace: ComputedRef<WorkspaceController>;
  /** 示例业务与引导共用一个会话作用域。 */
  demo: ComputedRef<DemoWorkspace | undefined>;
  tutorial: ComputedRef<ReturnType<typeof useTutorial> | undefined>;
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
  /** 项目根的绝对路径输入；留空表示使用默认项目根。 */
  locationDraft: Ref<string>;
  /** 当前项目显示名；示例模式为「内存示例」。 */
  projectName: ComputedRef<string>;
  /** 当前选中的项目绝对路径；默认根、未连接或示例模式时为空串。 */
  projectPath: ComputedRef<string>;
  /** 打开项目：路径留空表示默认根；省略参数时读取 locationDraft。 */
  openProject: (path?: string) => Promise<void>;
  /** 打开后端配置的默认项目根。 */
  openDefaultProject: () => Promise<void>;
  /** 断开当前项目并回到未连接状态。 */
  closeProject: () => void;
  /** 调起桌面端原生目录选择；返回绝对路径，取消或浏览器环境返回 null。 */
  pickProjectDirectory: () => Promise<string | null>;
  /** 按当前选中的项目根重试连接。 */
  retry: () => Promise<void>;
  /** 显式切换到内存示例模式。 */
  enterDemo: () => void;
  /** 回到真实项目模式；保留已连接的项目，未连接时停在项目选择页。 */
  enterReal: () => void;
}

/** 创建模式选择状态。 */
export function useWorkspace(): WorkspaceSwitch {
  /** 退出或重开时释放本次体验的全部侦听器。 */
  const demo = shallowRef<DemoWorkspace>();
  const tutorial = shallowRef<ReturnType<typeof useTutorial>>();
  let session: ReturnType<typeof effectScope> | undefined;
  function disposeDemo(): void {
    session?.stop();
    session = undefined;
    demo.value = undefined;
    tutorial.value = undefined;
  }
  if (getCurrentScope()) onScopeDispose(disposeDemo);
  const real = useWorkspaceReal();

  const mode = ref<WorkspaceMode>('real');
  /** 项目根输入框内容；只保存在内存里，不写存储。 */
  const locationDraft = ref('');

  watch(mode, (next) => {
    if (next === 'real') disposeDemo();
  }, { flush: 'sync' });
  const workspace = computed<WorkspaceController>(() => demo.value ?? real);

  const projectName = computed(() =>
    mode.value === 'demo' ? t('workspace.demoBannerTitle') : real.projectName.value,
  );

  const projectPath = computed(() =>
    mode.value === 'demo' ? '' : real.projectPath.value,
  );

  /** 打开项目：路径留空表示默认根；省略参数时读取输入框内容。 */
  async function openProject(path?: string): Promise<void> {
    const raw = path === undefined ? locationDraft.value : path;
    const trimmed = raw.trim();
    locationDraft.value = trimmed;
    mode.value = 'real';
    await real.connect(trimmed === '' ? null : trimmed);
  }

  /** 打开后端配置的默认项目根。 */
  async function openDefaultProject(): Promise<void> {
    locationDraft.value = '';
    mode.value = 'real';
    await real.connect(null);
  }

  /** 断开当前项目并回到未连接状态。 */
  function closeProject(): void {
    real.close();
    locationDraft.value = '';
  }

  /**
   * 调起桌面端原生目录选择；返回绝对路径，取消或浏览器环境返回 null。
   * 选到的路径只写入输入框，不自动打开，由用户确认后再调用 openProject。
   */
  async function pickProjectDirectory(): Promise<string | null> {
    const picked = await selectProjectDirectory();
    if (picked !== null) {
      locationDraft.value = picked;
    }
    return picked;
  }

  /** 按当前选中的项目根重试连接。 */
  async function retry(): Promise<void> {
    mode.value = 'real';
    await real.connect(real.projectRoot.value);
  }

  return {
    mode,
    workspace,
    demo: computed(() => demo.value),
    tutorial: computed(() => tutorial.value),
    real: computed(() => (mode.value === 'real' ? real : null)),
    phase: computed(() => real.phase.value),
    failure: computed(() => real.failure.value),
    initName: real.initName,
    indexReady: computed(() => real.indexReady.value),
    candidates: computed(() => real.candidates.value),
    locationDraft,
    projectName,
    projectPath,
    openProject,
    openDefaultProject,
    closeProject,
    pickProjectDirectory,
    retry,
    enterDemo() {
      // 切到示例：作废真实模式所有在途响应，示例数据不会与真实项目混用。
      if (mode.value === 'real') {
        real.invalidateSession();
      }
      disposeDemo();
      session = effectScope(true);
      session.run(() => {
        demo.value = useWorkspaceDemo();
        tutorial.value = useTutorial(demo.value);
      });
      // 全部教学目标放在同一页，避免虚拟列表卸载目标行。
      demo.value?.browse({ mode: 'pages' });
      mode.value = 'demo';
    },
    enterReal() {
      mode.value = 'real';
    },
  };
}
