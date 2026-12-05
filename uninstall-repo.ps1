# keepWork uninstaller for a relocated install that shares its root with the
# maintenance repo (README.md, docs, patches, tools, .git).
#
# It never deletes the install root itself, because the root is a git working
# tree. Only keepWork-owned paths are removed.
#
# Usage:  uninstall-keepwork.cmd            (keep %APPDATA%\keepWork data)
#         uninstall-keepwork.cmd -RemoveData (delete data too)

param(
  [switch]$RemoveData
)

$ErrorActionPreference = 'Continue'

$root    = $PSScriptRoot
$scripts = Join-Path $root 'scripts'

Write-Host '=============================================================='
Write-Host (' keepWork uninstall: ' + $root)
Write-Host '=============================================================='

# 1) Official lifecycle stop + autostart cleanup + desktop shortcut removal.
#    -SkipAppRemoval is mandatory: without it the official script would delete
#    the whole install root, which here is also the git working tree.
$official = Join-Path $scripts 'uninstall-win.ps1'
if (Test-Path -LiteralPath $official) {
  try {
    & $official -AppDir $root -SkipAppRemoval
  } catch {
    Write-Host ('  lifecycle cleanup failed: ' + $_.Exception.Message)
    Write-Host '  aborting so nothing is half-removed.'
    exit 1
  }
} else {
  Write-Host '  scripts\uninstall-win.ps1 not found; skipping lifecycle cleanup.'
}

# 2) Start Menu folder (launch + uninstall shortcuts).
$startDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\keepWork'
if (Test-Path -LiteralPath $startDir) {
  Get-ChildItem -LiteralPath $startDir -Filter '*.lnk' -File -Force -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
  try {
    Remove-Item -LiteralPath $startDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host ('  removed Start Menu folder: ' + $startDir)
  } catch {}
}

# 3) Programs-and-Features entry.
$uninstallKey = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{4B857D52-8C5A-4A9A-A17D-0EE8A34A12C7}_is1'
if (Test-Path $uninstallKey) {
  try {
    Remove-Item -LiteralPath $uninstallKey -Recurse -Force -ErrorAction Stop
    Write-Host '  removed uninstall registry entry'
  } catch {
    Write-Host ('  uninstall registry entry removal failed: ' + $_.Exception.Message)
  }
}

# 4) keepWork-owned program files at the root (never repo files).
foreach ($pattern in @('*.exe', '*.dat', '*.ico')) {
  Get-ChildItem -LiteralPath $root -Filter $pattern -File -Force -ErrorAction SilentlyContinue |
    ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path -LiteralPath $_.FullName)) { Write-Host ('  removed ' + $_.Name) }
    }
}

# 5) scripts\ (program code, runtime, node_modules, assets).
if (Test-Path -LiteralPath $scripts) {
  Remove-Item -LiteralPath $scripts -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $scripts) {
    Write-Host '  WARNING: scripts\ still present; close any running process and delete it manually.'
  } else {
    Write-Host '  removed scripts\'
  }
}

# 6) Data directory (opt-in).
$dataDir = Join-Path $env:APPDATA 'keepWork'
if ($RemoveData) {
  if (Test-Path -LiteralPath $dataDir) {
    Remove-Item -LiteralPath $dataDir -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $dataDir) {
      Write-Host ('  WARNING: data dir still present: ' + $dataDir)
    } else {
      Write-Host ('  removed data dir: ' + $dataDir)
    }
  }
} else {
  Write-Host ('  kept data dir (accounts/sessions/credits): ' + $dataDir)
  Write-Host '  re-run with -RemoveData to delete it as well.'
}

Write-Host 'Uninstall finished. Repo files were left intact.'
Write-Host 'You may now delete this uninstaller and uninstall-repo.ps1 manually.'
