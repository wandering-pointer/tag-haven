/**
 * 系统默认程序打开工具的回归：按平台选择打开命令、只接受绝对路径、
 * 外部程序启动成功与失败的事件处理，以及解除父进程引用。
 *
 * 边界：用替身进程验证启动契约，不真的调起系统外部程序；真实窗口/桌面环境下的
 * 文件关联行为仍需在目标系统手工确认。
 *
 * 运行方式：在仓库根目录执行 `tsx --test apps/server/test/system-open.test.ts`。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  openWithSystemDefault,
  systemOpenCommandFor,
  type SystemOpenChild,
} from '../src/lib/system-open.js';

/** 测试用绝对路径。 */
const ABSOLUTE_PATH =
  process.platform === 'win32' ? 'C:\\项目\\files\\报告.txt' : '/项目/files/报告.txt';

/** 可手动触发事件的替身子进程。 */
interface FakeChild {
  /** 传给启动函数的子进程对象。 */
  child: SystemOpenChild;
  /** 触发指定事件。 */
  emit(event: string, ...args: unknown[]): void;
  /** 是否已解除父进程引用。 */
  unreffed(): boolean;
}

/** 创建一个替身子进程。 */
function createFakeChild(): FakeChild {
  const listeners = new Map<string, (...args: any[]) => void>();
  let unreffed = false;
  const child: SystemOpenChild = {
    once(event, listener) {
      listeners.set(event, listener);
      return child;
    },
    unref() {
      unreffed = true;
    },
  };
  return {
    child,
    emit(event, ...args) {
      listeners.get(event)?.(...args);
    },
    unreffed: () => unreffed,
  };
}

describe('系统打开：按平台选择命令', () => {
  it('Windows 用 explorer.exe，macOS 用 open，其余平台用 xdg-open', () => {
    const absolute = path.resolve(ABSOLUTE_PATH);
    assert.deepEqual(systemOpenCommandFor(absolute, 'win32'), {
      command: 'explorer.exe',
      args: [absolute],
    });
    assert.deepEqual(systemOpenCommandFor(absolute, 'darwin'), {
      command: 'open',
      args: [absolute],
    });
    assert.deepEqual(systemOpenCommandFor(absolute, 'linux'), {
      command: 'xdg-open',
      args: [absolute],
    });
  });

  it('只接受绝对路径，相对路径或空白参数被拒绝', () => {
    assert.throws(() => systemOpenCommandFor('relative/file.txt', 'linux'));
    assert.throws(() => systemOpenCommandFor('', 'linux'));
    assert.throws(() => systemOpenCommandFor('   ', 'win32'));
  });
});

describe('系统打开：启动外部程序', () => {
  it('以参数数组启动打开程序并解除引用，成功后才 resolve', async () => {
    const fake = createFakeChild();
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    let resolved = false;
    const pending = openWithSystemDefault(path.resolve(ABSOLUTE_PATH), {
      platform: 'linux',
      spawnProcess: (command, args) => {
        calls.push({ command, args });
        return fake.child;
      },
    }).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    assert.equal(resolved, false, '外部程序尚未报告启动成功');
    assert.deepEqual(calls, [
      { command: 'xdg-open', args: [path.resolve(ABSOLUTE_PATH)] },
    ]);
    assert.equal(fake.unreffed(), false);

    fake.emit('spawn');
    await pending;
    assert.equal(resolved, true);
    assert.equal(fake.unreffed(), true, '启动成功应解除引用，避免拖住服务退出');
  });

  it('启动失败时 reject，且不解除引用', async () => {
    const fake = createFakeChild();
    const pending = openWithSystemDefault(path.resolve(ABSOLUTE_PATH), {
      platform: 'win32',
      spawnProcess: () => fake.child,
    });
    fake.emit('error', new Error('找不到打开程序'));
    await assert.rejects(pending, /找不到打开程序/);
    assert.equal(fake.unreffed(), false);
  });

  it('同步抛出时 reject；启动成功后再来的错误被忽略', async () => {
    await assert.rejects(
      openWithSystemDefault(path.resolve(ABSOLUTE_PATH), {
        platform: 'linux',
        spawnProcess: () => {
          throw new Error('无法启动');
        },
      }),
      /无法启动/,
    );

    const fake = createFakeChild();
    const pending = openWithSystemDefault(path.resolve(ABSOLUTE_PATH), {
      platform: 'linux',
      spawnProcess: () => fake.child,
    });
    fake.emit('spawn');
    await pending;
    fake.emit('error', new Error('迟到错误'));
  });

  it('非绝对路径不启动外部程序', async () => {
    let called = false;
    await assert.rejects(
      openWithSystemDefault('relative/file.txt', {
        platform: 'linux',
        spawnProcess: () => {
          called = true;
          return createFakeChild().child;
        },
      }),
    );
    assert.equal(called, false);
  });
});
