/** 版本格式、进位和打包一致性测试，不改写工作区。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildVersion, nextVersion, validateVersion } from './version.mjs';

test('只有单独修改根版本的提交使用数字版本，其他提交使用 Git 短哈希', () => {
  mkdirSync('.temp', { recursive: true });
  const root = mkdtempSync(path.resolve('.temp/version-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const manifest = (version, name = 'demo') =>
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version }));
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--no-gpg-sign', '-qm', '版本变更');
    return git('rev-parse', '--short', 'HEAD');
  };
  git('init', '-q');
  manifest('1.0.0');
  const initial = commit();
  assert.equal(buildVersion(root), initial);
  manifest('1.0.1');
  commit();
  assert.equal(buildVersion(root), '1.0.1');
  manifest('1.0.2', 'changed');
  assert.equal(buildVersion(root), '1.0.1');
  const mixed = commit();
  assert.equal(buildVersion(root), mixed);
  manifest('1.0.3', 'changed');
  writeFileSync(path.join(root, 'note.txt'), 'a');
  const multiple = commit();
  assert.equal(buildVersion(root), multiple);
  writeFileSync(path.join(root, 'note.txt'), 'b');
  const ordinary = commit();
  assert.equal(buildVersion(root), ordinary);
});

test('版本号只允许三个规范的十进制字段', () => {
  for (const value of ['0.0.0', '10.23.65535']) assert.equal(validateVersion(value), value);
  for (const value of [null, 1, '01.2.3', '1.02.3', '1.2.03', 'v1.2.3', '1.2', '1.2.3.4',
    '1.2.3-alpha', '1.2.3+ci', '1.2.3 ', '1.2.65536']) {
    assert.throws(() => validateVersion(value), /版本号/);
  }
});

test('按指定级别推进一次并清零低位，拒绝溢出和未知级别', () => {
  assert.equal(nextVersion('1.2.9', 'patch'), '1.2.10');
  assert.equal(nextVersion('1.2.9', 'minor'), '1.3.0');
  assert.equal(nextVersion('1.2.9', 'major'), '2.0.0');
  assert.throws(() => nextVersion('1.2.65535', 'patch'), /版本号/);
  assert.throws(() => nextVersion('1.2.3', 'beta'), /请选择/);
});
