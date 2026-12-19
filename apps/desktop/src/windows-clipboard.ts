/**
 * Windows 文件剪贴板写入：调用系统自带的 Windows PowerShell，用
 * `System.Windows.Forms.Clipboard.SetFileDropList` 写入真正的文件对象（CF_HDROP），
 * 而不是把路径写成文本。PowerShell 脚本固定不变，待复制的绝对路径只经环境变量传入，
 * 不拼接进命令行；脚本在 STA 线程运行并在 15 秒后超时结束。
 */
import { execFile } from 'node:child_process';
import path from 'node:path';

/** 传递待复制绝对路径的环境变量名；脚本只读取该变量。 */
export const FILE_CLIPBOARD_ENV = 'TAGHAVEN_FILE_CLIPBOARD_PATH';

/** 固定 PowerShell 脚本：读取环境变量中的单个绝对路径并写入文件剪贴板。 */
export const WINDOWS_FILE_CLIPBOARD_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$target = [Environment]::GetEnvironmentVariable('${FILE_CLIPBOARD_ENV}')`,
  'if ([string]::IsNullOrEmpty($target)) { exit 2 }',
  'Add-Type -AssemblyName System.Windows.Forms',
  '$files = New-Object System.Collections.Specialized.StringCollection',
  '[void]$files.Add($target)',
  '[System.Windows.Forms.Clipboard]::SetFileDropList($files)',
].join('; ');

/** 固定传入 PowerShell 的参数：无配置、无交互、STA 线程执行固定脚本。 */
export const WINDOWS_POWERSHELL_ARGS: readonly string[] = [
  '-NoProfile',
  '-NonInteractive',
  '-STA',
  '-Command',
  WINDOWS_FILE_CLIPBOARD_SCRIPT,
];

/** 写入文件剪贴板的最长等待时间（毫秒），超时后结束子进程并按失败处理。 */
const CLIPBOARD_TIMEOUT_MS = 15_000;

/** 子进程输出缓冲上限（字节）；固定脚本不输出内容，只防异常刷屏。 */
const POWERSHELL_MAX_BUFFER = 64 * 1024;

/** 运行 PowerShell 固定脚本的执行器；测试可注入替身。 */
export type PowerShellRunner = (
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<void>;

/** 定位系统自带的 Windows PowerShell，避免使用 PATH 中被替换的同名程序。 */
export function resolveWindowsPowerShell(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 默认执行器：隐藏窗口运行固定脚本，非零退出或启动失败时 reject（错误不带路径细节）。 */
export const runWindowsPowerShell: PowerShellRunner = (executable, args, env) =>
  new Promise<void>((resolve, reject) => {
    execFile(
      executable,
      [...args],
      { env, windowsHide: true, timeout: CLIPBOARD_TIMEOUT_MS, maxBuffer: POWERSHELL_MAX_BUFFER },
      (error) => {
        if (error) {
          reject(new Error('写入系统文件剪贴板失败'));
          return;
        }
        resolve();
      },
    );
  });

/**
 * 把单个绝对路径写入 Windows 文件剪贴板（CF_HDROP 文件对象）。
 * 路径只经环境变量传给固定脚本，不进入命令行；非 Windows 或路径无效时抛出。
 */
export async function writeWindowsFileClipboard(
  absolutePath: string,
  runner: PowerShellRunner = runWindowsPowerShell,
): Promise<void> {
  if (process.platform !== 'win32') throw new Error('当前平台不支持 Windows 文件剪贴板');
  if (typeof absolutePath !== 'string' || absolutePath === '' || absolutePath.includes('\0')) {
    throw new Error('复制路径无效');
  }
  const env: NodeJS.ProcessEnv = { ...process.env, [FILE_CLIPBOARD_ENV]: absolutePath };
  await runner(resolveWindowsPowerShell(), WINDOWS_POWERSHELL_ARGS, env);
}
