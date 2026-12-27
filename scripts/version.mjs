/** 从根清单读取或推进项目版本，并给成功构建的产物写入版本标记。 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORKSPACES = ['packages/shared', 'apps/server', 'apps/web', 'apps/desktop'];
// Windows PE 固定版本信息的每一段占 16 位。
const MAX_PART = 65535;

/** 只接受三个十进制整数，禁止前导零、前缀和后缀。 */
export function validateVersion(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)
    || version.split('.').some(part => Number(part) > MAX_PART)) {
    throw new Error(`版本号必须为 a.b.c，每段为 0 到 ${MAX_PART} 的整数且无多余前导零`);
  }
  return version;
}

/** 递增指定段，并把更低位归零。 */
export function nextVersion(version, level) {
  const index = ['major', 'minor', 'patch'].indexOf(level);
  if (index < 0) throw new Error('请选择 major、minor 或 patch');
  const parts = validateVersion(version).split('.').map(Number);
  parts[index]++;
  parts.fill(0, index + 1);
  return validateVersion(parts.join('.'));
}

/** 只检查提交快照，避免未提交的升版或提交标题影响打包标识。 */
export function buildVersion(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const [head, ...parents] = git('rev-list', '--parents', '-1', 'HEAD').split(' ');
  const hash = git('rev-parse', '--short', head);
  // 首次提交、浅克隆边界和合并提交都无法确认是单独升版。
  if (parents.length !== 1 ||
      git('diff-tree', '--no-commit-id', '--name-status', '-r', parents[0], head) !== 'M\tpackage.json') {
    return hash;
  }
  const manifest = ref => JSON.parse(git('show', ref + ':package.json'));
  const { version: before, ...previous } = manifest(parents[0]);
  const { version, ...current } = manifest(head);
  return typeof before === 'string' && before !== version && isDeepStrictEqual(previous, current)
    ? validateVersion(version) : hash;
}

/** 只有显式升版才写入根清单。 */
export function runVersion(root, command, level) {
  const file = path.join(root, 'package.json');
  const source = readFileSync(file, 'utf8');
  const version = validateVersion(JSON.parse(source).version);
  if (command === 'bump') {
    const next = nextVersion(version, level);
    const updated = source.replace(/("version"\s*:\s*")[^"]+"/, (_, prefix) => prefix + next + '"');
    if (JSON.parse(updated).version !== next) throw new Error('无法更新根清单版本');
    writeFileSync(file, updated);
    return `${version} → ${next}`;
  }
  if (command === 'check') return version;
  const label = buildVersion(root);
  if (command === 'stamp') {
    const dir = path.relative(root, process.cwd()).split(path.sep).join('/');
    if (!WORKSPACES.includes(dir)) throw new Error('请在工作区内写入构建版本');
    writeFileSync('dist/version.txt', label + '\n');
  } else if (command === 'portable') {
    for (const dir of WORKSPACES) {
      const stamp = path.join(root, dir, 'dist/version.txt');
      if (readFileSync(stamp, 'utf8').trim() !== label) {
        throw new Error(`${dir} 构建版本过期，请重新执行 pnpm build`);
      }
    }
  } else if (command !== 'label') {
    throw new Error('未知版本操作');
  }
  return label;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(runVersion(ROOT, process.argv[2], process.argv[3]));
}
