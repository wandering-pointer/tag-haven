/** 版本格式、进位和打包一致性测试，不改写工作区。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { nextVersion, validateVersion } from './version.mjs';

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
