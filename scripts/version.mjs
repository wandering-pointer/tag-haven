/** 从根清单读取或推进项目版本，并给成功构建的产物写入版本标记。 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  if (command === 'stamp') {
    const dir = path.relative(root, process.cwd()).split(path.sep).join('/');
    if (!WORKSPACES.includes(dir)) throw new Error('请在工作区内写入构建版本');
    writeFileSync('dist/version.txt', version + '\n');
  } else if (command === 'portable') {
    for (const dir of WORKSPACES) {
      const stamp = path.join(root, dir, 'dist/version.txt');
      if (readFileSync(stamp, 'utf8').trim() !== version) {
        throw new Error(`${dir} 构建版本过期，请重新执行 pnpm build`);
      }
    }
  } else if (command !== 'check') {
    throw new Error('未知版本操作');
  }
  return version;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(runVersion(ROOT, process.argv[2], process.argv[3]));
}
