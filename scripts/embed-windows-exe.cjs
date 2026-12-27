/**
 * 为 Windows 桌面程序的 PE 资源写入品牌图标和版本信息。
 *
 * 使用 electron-builder 依赖树里的 resedit 修改可执行文件，不新增依赖；
 * 仅由便携版组装脚本调用。重写资源后的可执行文件不保留 Electron 原始签名。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

/** 写入 Windows 程序图标的命令行入口；参数依次为目标 EXE 和 ICO。 */
function main() {
  const [exeArg, iconArg, label] = process.argv.slice(2);
  if (!exeArg || !iconArg) {
    throw new Error('用法：node scripts/embed-windows-exe.cjs <exe> <ico>');
  }
  const root = path.resolve(__dirname, '..');
  const desktopPackagePath = path.join(root, 'apps/desktop/package.json');
  const desktopRequire = createRequire(desktopPackagePath);
  const builderPackagePath = desktopRequire.resolve('electron-builder/package.json');
  const ResEdit = createRequire(builderPackagePath)('resedit');
  const version = require('../package.json').version;
  const exePath = path.resolve(exeArg);
  const iconPath = path.resolve(iconArg);

  const executable = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const resource = ResEdit.NtExecutableResource.from(executable);
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(resource.entries);
  if (iconGroups.length === 0) {
    throw new Error('目标 EXE 中没有可替换的程序图标资源');
  }
  const iconItems = iconFile.icons.map((icon) => icon.data);
  for (const group of iconGroups) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resource.entries, group.id, group.lang, iconItems);
  }

  const versionInfos = ResEdit.Resource.VersionInfo.fromEntries(resource.entries);
  for (const versionInfo of versionInfos) {
    for (const language of versionInfo.getAllLanguagesForStringValues()) {
      // PE 数值字段固定四段，显示文本可以是短哈希。
      versionInfo.setFileVersion(version, language.lang);
      versionInfo.setProductVersion(version, language.lang);
      versionInfo.setStringValues(language, {
        FileVersion: label ?? version,
        ProductVersion: label ?? version,
        FileDescription: 'TagHaven 文件标签工作台',
        ProductName: 'TagHaven',
        CompanyName: 'TagHaven',
        InternalName: 'TagHaven',
        OriginalFilename: 'TagHaven.exe',
        LegalCopyright: 'Copyright (c) 2026 WanderingPointer',
      });
    }
    versionInfo.outputToResourceEntries(resource.entries);
  }

  resource.outputResource(executable);
  fs.writeFileSync(exePath, Buffer.from(executable.generate()));
  console.log(`已嵌入 Windows 程序图标与版本信息：${path.basename(exePath)}`);
}

try {
  main();
} catch (error) {
  console.error(`写入 Windows 程序资源失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
