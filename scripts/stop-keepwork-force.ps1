# keepWork Windows 强制停止脚本（本地开发 / 排障用）
#
# 用途：结束当前安装目录下的 keepWork 全部进程，让下一次启动 keepWork.exe
# 能拉起新的 daemon / watchdog / 托盘，立即加载最新代码：
#   - keepWork.exe（托盘 --tray、前台启动器、遗留的 launcher 进程）
#   - win-launcher.js / watchdog.js / daemon.js（仅精确匹配本目录 scripts\ 下的入口路径）
#
# 安全边界：
#   - 绝不按镜像名批量结束 node.exe；
#   - 绝不结束 WorkBuddy 宿主，也不碰其他目录 / 其他用户的 keepWork；
#   - 每个进程终止前重新校验可执行路径、入口脚本绝对路径、所属用户与命令行，
#     并复用 windows-process-boundary.ps1 的 Stop-VerifiedProcess（只对已验证 PID 调用 taskkill /F /PID）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop-keepwork-force.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop-keepwork-force.ps1 -AppDir "D:\keepWork" -Profile workbuddy-cn
# 也可直接双击同目录的 Stop-keepWork-Force.cmd。

param(
  [string]$AppDir = '',
  [string]$Profile = '',
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
  if (-not $Quiet) { Write-Host $Message }
}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $env:WBSWITCH_PRIVILEGE_MODE = if ($isElevated) { 'elevated' } else { 'standard' }
} catch {
  [Console]::Error.WriteLine('无法确认当前 PowerShell 的 Windows 权限模式，强制停止已中止。')
  exit 5
}

try { . (Join-Path $PSScriptRoot 'windows-process-boundary.ps1') } catch {
  [Console]::Error.WriteLine('无法加载 windows-process-boundary.ps1，强制停止已中止。')
  exit 5
}

if ([string]::IsNullOrWhiteSpace($AppDir)) {
  $AppDir = Split-Path -Parent $PSScriptRoot
} elseif (-not [IO.Path]::IsPathRooted($AppDir)) {
  $AppDir = Join-Path (Get-Location).Path $AppDir
}
try { $AppDir = [IO.Path]::GetFullPath($AppDir).TrimEnd('\', '/') } catch { throw "无效的安装目录: $AppDir" }

$scriptsDir = Join-Path $AppDir 'scripts'
$watchdogScript = Join-Path $scriptsDir 'watchdog.js'
$daemonScript = Join-Path $scriptsDir 'daemon.js'
$winLauncherScript = Join-Path $scriptsDir 'win-launcher.js'
foreach ($required in @($watchdogScript, $daemonScript, $winLauncherScript)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "未找到 $required。请在 keepWork 安装目录下运行本脚本（scripts\ 的上一级）。"
  }
}

# profile 决定数据目录（用于清理已失效的残留 PID/锁文件）；缺省读 scripts\profile-id.txt
$validProfiles = @('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl')
if ([string]::IsNullOrWhiteSpace($Profile)) {
  $profileFile = Join-Path $scriptsDir 'profile-id.txt'
  if (Test-Path -LiteralPath $profileFile -PathType Leaf) {
    $Profile = (Get-Content -LiteralPath $profileFile -Raw).Trim()
  }
  if ([string]::IsNullOrWhiteSpace($Profile)) { $Profile = 'workbuddy-cn' }
}
if ($Profile -notin $validProfiles) { throw "未知 profile: $Profile" }
$dataRoot = Join-Path $env:APPDATA 'keepWork'
$dataDir = if ($Profile -eq 'workbuddy-cn') { $dataRoot } else { Join-Path $dataRoot ('profiles\' + $Profile) }

$currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$currentSessionId = [int](Get-Process -Id $PID).SessionId

function Test-SameCurrentOwner($Process) {
  return [StringComparer]::OrdinalIgnoreCase.Equals([string]$Process.Owner, $currentOwner)
}

function Get-KeepWorkExeProcesses {
  $exePath = Join-Path $AppDir 'keepWork.exe'
  if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { return @() }
  $expectedExe = Resolve-StrictWindowsPath -Path $exePath
  $rows = @(Get-CimInstance Win32_Process -Filter ("Name = 'keepWork.exe' AND SessionId = {0}" -f $currentSessionId) -ErrorAction Stop)
  $found = @()
  foreach ($row in $rows) {
    $record = ConvertTo-keepWorkProcessRecordIfPresent -Process $row
    if ($null -eq $record) { continue }
    if ([string]$record.Name -ine 'keepWork.exe') { continue }
    try { $actualExe = Resolve-StrictWindowsPath -Path ([string]$record.ExecutablePath) } catch { continue }
    if (-not [StringComparer]::OrdinalIgnoreCase.Equals($actualExe, $expectedExe)) { continue }
    if (-not (Test-SameCurrentOwner $record)) {
      throw "PID $($record.ProcessId) 属于其他用户（$($record.Owner)），拒绝结束；请以同一用户身份重试"
    }
    $found += ,$record
  }
  return $found
}

function Get-KeepWorkNodeProcessesForScripts {
  param([Parameter(Mandatory = $true)][string[]]$Scripts)
  $found = @()
  foreach ($script in $Scripts) {
    $scriptName = [IO.Path]::GetFileName($script)
    $filter = "Name = 'node.exe' AND SessionId = $currentSessionId AND CommandLine LIKE '%$scriptName%'"
    $rows = @(Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop)
    foreach ($row in $rows) {
      $rawCommandLine = [string]$row.CommandLine
      if ([string]::IsNullOrWhiteSpace($rawCommandLine)) { continue }
      try {
        $tokens = @(ConvertTo-WindowsCommandLineArgs -CommandLine $rawCommandLine)
      } catch {
        throw "无法解析 PID $($row.ProcessId) 的 Node 命令行，已中止（避免误杀）: $($_.Exception.Message)"
      }
      if ($tokens.Count -lt 2) { continue }
      $entryIndex = 1
      if ($tokens[$entryIndex] -ceq '--experimental-sqlite') { $entryIndex++ }
      if ($entryIndex -ge $tokens.Count) { continue }
      # 入口参数必须精确等于本安装目录下该脚本的绝对路径；之后允许附加参数（如 --standalone/--browser）。
      if (-not (Test-StrictCommandTokenPath -Token $tokens[$entryIndex] -ExpectedPath $script)) { continue }

      $pidValue = 0
      if (-not [int]::TryParse([string]$row.ProcessId, [ref]$pidValue) -or $pidValue -le 0) {
        throw "PID 无效: $($row.ProcessId)"
      }
      $record = Get-StrictProcessRecord -ProcessId $pidValue
      if ($null -eq $record) { continue }
      if ([string]$record.Name -ine 'node.exe') { throw "PID $pidValue 在重新校验时不再是 node.exe" }
      if (-not (Test-SameCurrentOwner $record)) {
        throw "PID $pidValue 属于其他用户（$($record.Owner)），拒绝结束；请以同一用户身份重试"
      }
      # 终止前再解析一次最新命令行，防止枚举与终止之间 PID 被复用。
      $freshTokens = @(ConvertTo-WindowsCommandLineArgs -CommandLine ([string]$record.CommandLine))
      $freshIndex = 1
      if ($freshIndex -lt $freshTokens.Count -and $freshTokens[$freshIndex] -ceq '--experimental-sqlite') { $freshIndex++ }
      if ($freshIndex -ge $freshTokens.Count -or
          -not (Test-StrictCommandTokenPath -Token $freshTokens[$freshIndex] -ExpectedPath $script)) {
        continue
      }
      $found += ,$record
    }
  }
  return $found
}

$stopped = 0
$failures = New-Object System.Collections.Generic.List[string]

$targets = @(
  @{ Label = 'keepWork.exe'; Kind = 'exe'; Script = '' },
  @{ Label = 'win-launcher.js'; Kind = 'node'; Script = $winLauncherScript },
  @{ Label = 'watchdog.js'; Kind = 'node'; Script = $watchdogScript },
  @{ Label = 'daemon.js'; Kind = 'node'; Script = $daemonScript }
)

Write-Step ("keepWork 强制停止：安装目录 " + $AppDir)
foreach ($target in $targets) {
  if ($target.Kind -eq 'exe') {
    $records = @(Get-KeepWorkExeProcesses)
  } else {
    $records = @(Get-KeepWorkNodeProcessesForScripts -Scripts @($target.Script))
  }
  if ($records.Count -eq 0) {
    Write-Step ("  " + $target.Label + "：无运行中进程")
    continue
  }
  foreach ($record in $records) {
    Write-Step ("  结束 " + $target.Label + " (PID " + $record.ProcessId + ") ...")
    try {
      Stop-VerifiedProcess -Process $record
      $stopped += 1
      Write-Step ("    PID " + $record.ProcessId + " 已退出")
    } catch {
      $failures.Add(("结束 " + $target.Label + " (PID " + $record.ProcessId + ") 失败: " + $_.Exception.Message))
    }
  }
}

# 复查是否还有目标进程残留；仍有残留则保留 PID 文件交给启动器自愈处理。
$remaining = @()
foreach ($target in $targets) {
  if ($target.Kind -eq 'exe') {
    $remaining += @(Get-KeepWorkExeProcesses)
  } else {
    $remaining += @(Get-KeepWorkNodeProcessesForScripts -Scripts @($target.Script))
  }
}

if ($remaining.Count -gt 0) {
  foreach ($record in $remaining) {
    $failures.Add(("进程仍存活: PID " + $record.ProcessId + " (" + $record.Name + ")"))
  }
}

if ($failures.Count -eq 0) {
  # 只清理已确认指向不存在进程的残留 PID/锁文件；不碰仍被其他实例引用的文件。
  $pidFiles = @(
    (Join-Path $dataDir 'watchdog.pid'),
    (Join-Path $dataDir 'tray.pid'),
    (Join-Path $dataDir '.daemon.lock')
  )
  foreach ($file in $pidFiles) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { continue }
    try {
      $raw = (Get-Content -LiteralPath $file -Raw -ErrorAction Stop).Trim()
      $ownerPid = 0
      if ($raw.StartsWith('{')) {
        $parsed = $raw | ConvertFrom-Json
        if ($null -ne $parsed.pid) { [void][int]::TryParse([string]$parsed.pid, [ref]$ownerPid) }
      } else {
        [void][int]::TryParse($raw, [ref]$ownerPid)
      }
      if ($ownerPid -gt 0 -and $null -ne (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) { continue }
      Remove-Item -LiteralPath $file -Force -ErrorAction Stop
      Write-Step ("  清理残留文件 " + (Split-Path -Leaf $file))
    } catch {
      # 清理失败不影响停止结果；启动器/守护进程会自行处理陈旧 PID。
    }
  }
}

if ($failures.Count -gt 0) {
  [Console]::Error.WriteLine('')
  [Console]::Error.WriteLine('keepWork 未能完全停止：')
  foreach ($item in $failures) { [Console]::Error.WriteLine('  - ' + $item) }
  [Console]::Error.WriteLine('如进程以管理员权限运行，请以管理员身份重开 PowerShell 后再执行本脚本。')
  exit 4
}

if ($stopped -eq 0) {
  Write-Step '没有发现运行中的 keepWork 进程（无需停止）。'
} else {
  Write-Step ("已结束 " + $stopped + " 个 keepWork 进程。重新双击 keepWork.exe 即可加载新代码。")
}
exit 0
