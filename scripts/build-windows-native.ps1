[CmdletBinding()]
param(
  [string]$OutputPath = '',
  [string]$GoPath = '',
  [string]$WinresPath = '',
  # 构建到仓库内时，顺手把产物同步到仓库根目录（启动器必须与 scripts\ 同级才能运行）
  [bool]$DeployToRoot = $true
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$scriptsRoot = $PSScriptRoot
$sourceDir = Join-Path $scriptsRoot 'windows-native'
$winresJson = Join-Path $sourceDir 'winres\winres.json'
if (-not $OutputPath) { $OutputPath = Join-Path $scriptsRoot 'keepWork.exe' }
$OutputPath = [IO.Path]::GetFullPath($OutputPath)

# ---- Go 工具链 ----
if (-not $GoPath) {
  $command = Get-Command go.exe -ErrorAction SilentlyContinue
  if ($command) { $GoPath = $command.Source }
}
if (-not $GoPath) {
  # 本机工具链目录可能装着多个 Go 版本，取版本号最大的那个。
  # 别写死 go1.27.5 这类具体版本：升级 Go 之后路径会静默失效。
  $toolchains = Join-Path $env:USERPROFILE '.keepwork-toolchains'
  if (Test-Path -LiteralPath $toolchains -PathType Container) {
    $bestVersion = $null
    foreach ($dir in Get-ChildItem -LiteralPath $toolchains -Directory -ErrorAction SilentlyContinue) {
      if ($dir.Name -notmatch '^go(?<ver>\d+\.\d+(\.\d+)?)$') { continue }
      $candidate = Join-Path $dir.FullName 'bin\go.exe'
      if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
      $parsed = $null
      if (-not [version]::TryParse($matches.ver, [ref]$parsed)) { continue }
      if ($null -eq $bestVersion -or $parsed -gt $bestVersion) {
        $bestVersion = $parsed
        $GoPath = $candidate
      }
    }
  }
}
if (-not $GoPath -or -not (Test-Path -LiteralPath $GoPath -PathType Leaf)) {
  throw 'Go 1.24+ was not found. Install Go or pass -GoPath.'
}

$versionOutput = & $GoPath version
if ($LASTEXITCODE -ne 0 -or $versionOutput -notmatch 'go version go(?<major>\d+)\.(?<minor>\d+)') {
  throw 'Unable to read the Go version.'
}
if ([int]$matches.major -lt 1 -or ([int]$matches.major -eq 1 -and [int]$matches.minor -lt 24)) {
  throw "Go version is too old: $versionOutput"
}

# ---- 资源：图标 + 版本信息 ----
# 先由 go-winres 生成 rsrc_windows_amd64.syso，再由 go build 链接进 exe。
# 缺 go-winres 时仍能出包，只是没有图标与版本信息。
if (-not $WinresPath) {
  $winresCommand = Get-Command go-winres.exe -ErrorAction SilentlyContinue
  if ($winresCommand) { $WinresPath = $winresCommand.Source }
}
if (-not $WinresPath) {
  $userWinres = Join-Path $env:USERPROFILE 'go\bin\go-winres.exe'
  if (Test-Path -LiteralPath $userWinres -PathType Leaf) { $WinresPath = $userWinres }
}
if ($WinresPath -and (Test-Path -LiteralPath $WinresPath -PathType Leaf)) {
  # 版本号从 DAEMON_VERSION 取，避免 exe 属性与关于页对不上
  $version = ''
  $daemonFile = Join-Path $scriptsRoot 'daemon.js'
  if (Test-Path -LiteralPath $daemonFile -PathType Leaf) {
    $match = Select-String -Path $daemonFile -Pattern "const DAEMON_VERSION = '([^']+)'" | Select-Object -First 1
    if ($match) { $version = $match.Matches[0].Groups[1].Value }
  }
  $winresArgs = @('make', '--in', $winresJson, '--out', (Join-Path $sourceDir 'rsrc'), '--arch', 'amd64')
  if ($version) { $winresArgs += @('--product-version', $version, '--file-version', $version) }
  & $WinresPath @winresArgs
  if ($LASTEXITCODE -ne 0) { throw "go-winres failed with exit code $LASTEXITCODE." }
} else {
  Write-Warning 'go-winres 未安装，本次构建不含图标与版本信息（go install github.com/tc-hib/go-winres@latest）'
}

# ---- 构建 ----
$outputDir = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$env:CGO_ENABLED = '0'
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'

# 用包模式（go build .）而不是文件模式（go build main.go）：
# 文件模式不会链接同目录的 .syso，图标与版本信息会丢。
& $GoPath -C $sourceDir build -trimpath -ldflags '-s -w -H=windowsgui' -o $OutputPath .
if ($LASTEXITCODE -ne 0) { throw "Native launcher build failed with exit code $LASTEXITCODE." }
if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf) -or (Get-Item -LiteralPath $OutputPath).Length -le 0) {
  throw "Native launcher output is missing: $OutputPath"
}
Write-Host "Created $OutputPath"

# 产物落在仓库内（通常是 output\）时，同步一份到根目录：
# 启动器按自身所在目录推导安装目录，放在子目录里跑不起来。
if ($DeployToRoot) {
  $repoRoot = Split-Path -Parent $scriptsRoot
  $deployPath = Join-Path $repoRoot 'keepWork.exe'
  if ($OutputPath -ne $deployPath -and $OutputPath.StartsWith($repoRoot, [StringComparison]::OrdinalIgnoreCase)) {
    Copy-Item -LiteralPath $OutputPath -Destination $deployPath -Force
    Write-Host "Deployed to $deployPath"
  }
}
