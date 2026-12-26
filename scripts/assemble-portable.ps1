# 在仓库根目录构建完成后运行。输入为已物化的生产依赖和迁移后的空白库，拒绝覆盖成品。
param(
  [Parameter(Mandatory)][string]$ServerBase,
  [string]$Destination
)
$ErrorActionPreference = 'Stop'
$version = node scripts/version.mjs portable
if ($LASTEXITCODE -ne 0 -or !$version) { throw '请检查项目版本并重新执行 pnpm build' }
if (!$Destination) { $Destination = "apps/desktop/release/TagHaven-$version-win-x64" }
$base = (Resolve-Path -LiteralPath $ServerBase).Path
$runtime = (Resolve-Path -LiteralPath 'apps/desktop/node_modules/electron/dist').Path
foreach ($item in 'node_modules/.prisma/client/query_engine-windows.dll.node','node_modules/@tag-haven/shared/package.json') {
  if (!(Test-Path -LiteralPath (Join-Path $base $item) -PathType Leaf)) { throw "缺少后端资源：$item" }
}
if (Test-Path -LiteralPath $Destination) { throw '目标已存在，请选择一个新目录' }
# 不复制工作区链接、用户配置、开发库或项目锁。
$modules = Join-Path $base 'node_modules'
foreach ($entry in Get-ChildItem -LiteralPath $modules -Force -Recurse) {
  if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Name -match '^\.env($|\.)|^dev\.db|^project\.lock$|^\.npmrc$') {
    throw '生产依赖中含有目录链接或本地配置，请重新准备发布依赖'
  }
}
$dest = (New-Item -ItemType Directory -Path $Destination -Force).FullName
$app = New-Item -ItemType Directory -Path (Join-Path $dest 'resources/app') -Force
$server = New-Item -ItemType Directory -Path (Join-Path $dest 'resources/server') -Force
Get-ChildItem -LiteralPath $runtime -Force | Where-Object Name -notin 'electron.exe','resources' | Copy-Item -Destination $dest -Recurse -Force
Copy-Item -LiteralPath (Join-Path $runtime 'electron.exe') -Destination (Join-Path $dest 'TagHaven.exe')
$iconDir = New-Item -ItemType Directory -Path (Join-Path $app.FullName 'build') -Force
Copy-Item -LiteralPath 'apps/desktop/build/icon.ico','apps/desktop/build/icon.svg','apps/desktop/build/icon.png' -Destination $iconDir.FullName -Force
& node scripts/embed-windows-exe.cjs (Join-Path $dest 'TagHaven.exe') (Join-Path $iconDir.FullName 'icon.ico')
if ($LASTEXITCODE -ne 0) { throw '写入 Windows 程序图标失败' }
Copy-Item LICENSE (Join-Path $dest 'LICENSE-TagHaven.txt')
Copy-Item scripts/portable-main.cjs $app.FullName
# 程序只使用可执行文件旁的语言包目录。
Copy-Item apps/desktop/dist/languages (Join-Path $dest 'languages') -Recurse
foreach ($file in 'main.js','preload.js','server-host.js','window-security.js','desktop-files.js','desktop-file-bridge.js','windows-clipboard.js','locale-config.js') {
  Copy-Item (Join-Path 'apps/desktop/dist' $file) $app.FullName
}
$web = New-Item -ItemType Directory -Path (Join-Path $app.FullName 'web')
Get-ChildItem apps/web/dist -Exclude languages,language-files.json | Copy-Item -Destination $web.FullName -Recurse
@{name='TagHaven'; version=$version; main='portable-main.cjs'} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $app.FullName 'package.json') -Encoding utf8NoBOM
Copy-Item -LiteralPath $modules,'apps/server/dist','apps/server/package.json' -Destination $server.FullName -Recurse
Copy-Item packages/shared/package.json (Join-Path $server.FullName 'node_modules/@tag-haven/shared/package.json') -Force
Copy-Item packages/shared/dist/* (Join-Path $server.FullName 'node_modules/@tag-haven/shared/dist') -Recurse -Force
$prisma = New-Item -ItemType Directory -Path (Join-Path $server.FullName 'prisma')
Copy-Item apps/server/prisma/schema.prisma,apps/server/prisma/migrations $prisma.FullName -Recurse
Write-Output "已组装 TagHaven ${version}：$dest"
