/**
 * 桌面窗口可信页面判断与目录选择结果校验测试。
 * 不启动 Electron：只验证纯函数，IPC 注册与真实选择框仍由窗口手工验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pickSelectedDirectory, isTrustedPageUrl } from '../src/window-security';

test('开发态只信任与 devPageUrl 同源的页面', () => {
  const options = { packaged: false, devPageUrl: 'http://127.0.0.1:5173', packagedPagePath: '' };
  assert.equal(isTrustedPageUrl('http://127.0.0.1:5173/', options), true);
  assert.equal(isTrustedPageUrl('http://localhost:5173/', options), false);
  assert.equal(isTrustedPageUrl('http://127.0.0.1:5174/', options), false);
  assert.equal(isTrustedPageUrl('http://127.0.0.1:9999/', options), false);
  assert.equal(isTrustedPageUrl('https://evil.example/', options), false);
  assert.equal(isTrustedPageUrl('about:blank', options), false);
});

test('打包态只信任加载的本地页面文件', () => {
  const pagePath = path.resolve('/opt/tag-haven/web/dist/index.html');
  const options = { packaged: true, devPageUrl: 'http://127.0.0.1:5173', packagedPagePath: pagePath };
  assert.equal(isTrustedPageUrl(pathToFileURL(pagePath).href, options), true);
  assert.equal(isTrustedPageUrl(`${pathToFileURL(pagePath).href}#/workspace`, options), true);
  assert.equal(isTrustedPageUrl(pathToFileURL(path.resolve('/opt/tag-haven/web/dist/other.html')).href, options), false);
  assert.equal(isTrustedPageUrl('http://127.0.0.1:5173/', options), false);
  assert.equal(isTrustedPageUrl('about:blank', options), false);
});

test('目录选择结果只接受取消标记之外的绝对路径', () => {
  const absolutePath = process.platform === 'win32' ? 'C:\\Projects\\tag-haven' : '/home/me/project';
  assert.equal(pickSelectedDirectory(false, [absolutePath]), absolutePath);
  assert.equal(pickSelectedDirectory(true, [absolutePath]), null);
  assert.equal(pickSelectedDirectory(false, []), null);
  assert.equal(pickSelectedDirectory(false, undefined), null);
  assert.equal(pickSelectedDirectory(false, ['relative/path']), null);
  assert.equal(pickSelectedDirectory(false, ['  ']), null);
});
