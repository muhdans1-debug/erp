# Atomic Local Pre-Backed-Up POS Release Script
param(
    [switch]$SkipGate
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$distDir = Join-Path $posDir "dist"
$releasesDir = Join-Path $posDir "releases"
$prevDir = Join-Path $releasesDir "previous"
$backupsRoot = Join-Path $posDir "backups"

New-Item -ItemType Directory -Force -Path $releasesDir | Out-Null
New-Item -ItemType Directory -Force -Path $backupsRoot | Out-Null

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR ERP - ATOMIC RELEASE & DB SNAPSHOT DEPLOYER  " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

# 1. Snapshot SQLite local DBs before any code/asset changes
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$dbBackupDir = Join-Path $backupsRoot "pre-release-$stamp"
New-Item -ItemType Directory -Force -Path $dbBackupDir | Out-Null

foreach ($dbFile in @("local.db", "local.db-wal", "local.db-shm", "pos.db", "pos_offline.db")) {
    $srcDb = Join-Path $posDir $dbFile
    if (Test-Path $srcDb) {
        Copy-Item -Force $srcDb (Join-Path $dbBackupDir $dbFile)
        Write-Host "[+] DB Snapshot saved: $dbFile -> $dbBackupDir" -ForegroundColor Green
    }
}

# Prune older pre-release backups, keeping newest 14 snapshots
Get-ChildItem -Path $backupsRoot -Directory -Filter "pre-release-*" |
    Sort-Object Name -Descending |
    Select-Object -Skip 14 |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName }

# 2. Preserve N-1 build artifacts for <5s rollback
if (Test-Path $distDir) {
    if (Test-Path $prevDir) { Remove-Item -Recurse -Force $prevDir }
    New-Item -ItemType Directory -Force -Path $prevDir | Out-Null
    Copy-Item -Recurse -Force $distDir (Join-Path $prevDir "dist")
    $versionFile = Join-Path $posDir "version.json"
    if (Test-Path $versionFile) {
        Copy-Item -Force $versionFile (Join-Path $prevDir "version.json")
    }
    Write-Host "[+] Preserved N-1 artifact at $prevDir" -ForegroundColor Green
}

# 3. Run pre-production verification gate unless explicitly skipped
if (-not $SkipGate) {
    $gateScript = Join-Path $PSScriptRoot "preprod_gate.ps1"
    if (Test-Path $gateScript) {
        Write-Host "[*] Running preprod_gate.ps1..." -ForegroundColor Yellow
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $gateScript -SkipE2E:$false
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[!] Pre-prod gate failed! Restoring N-1 dist..." -ForegroundColor Red
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "rollback.ps1")
            exit 1
        }
    }
}

# 4. Build immutable production bundle
Push-Location $posDir
try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        throw "pos-mvp build exited with code $LASTEXITCODE"
    }
} catch {
    Pop-Location
    Write-Host "[!] Build failed: $_. Restoring N-1..." -ForegroundColor Red
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "rollback.ps1")
    exit 1
}
Pop-Location

# 5. Record release manifest with Git SHA & bundle file count
$gitSha = "unknown"
try { $gitSha = (git -C $repoRoot rev-parse --short HEAD).Trim() } catch {}
$distCount = (Get-ChildItem -Path $distDir -Recurse -File).Count
$manifest = @{
    releasedAt = (Get-Date).ToUniversalTime().ToString("o")
    gitSha = $gitSha
    distFileCount = $distCount
    dbSnapshotDir = $dbBackupDir
} | ConvertTo-Json -Depth 3
Set-Content -Path (Join-Path $releasesDir "current-manifest.json") -Value $manifest -Encoding UTF8

Write-Host "[SUCCESS] Atomic release complete (SHA: $gitSha, Assets: $distCount)." -ForegroundColor Green
exit 0
