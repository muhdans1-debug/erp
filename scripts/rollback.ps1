# Instant N-1 Rollback Script (Assets + Optional DB Snapshot Restore)
param(
    [switch]$RestoreDb
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$distDir = Join-Path $posDir "dist"
$prevDir = Join-Path $posDir "releases\previous"
$prevDist = Join-Path $prevDir "dist"
$prevVersion = Join-Path $prevDir "version.json"

Write-Host "=====================================================" -ForegroundColor Yellow
Write-Host "  ASKAR ERP - N-1 INSTANT ROLLBACK                   " -ForegroundColor Yellow
Write-Host "=====================================================" -ForegroundColor Yellow

if (-not (Test-Path $prevDist)) {
    Write-Host "[!] No N-1 dist snapshot found at $prevDist. Nothing to rollback." -ForegroundColor Red
    exit 1
}

if (Test-Path $distDir) {
    Remove-Item -Recurse -Force $distDir
}
Copy-Item -Recurse -Force $prevDist $distDir
Write-Host "[+] Restored N-1 dist -> $distDir" -ForegroundColor Green

if (Test-Path $prevVersion) {
    Copy-Item -Force $prevVersion (Join-Path $posDir "version.json")
    Write-Host "[+] Restored N-1 version.json" -ForegroundColor Green
}

if ($RestoreDb) {
    $backupsRoot = Join-Path $posDir "backups"
    $latestBackup = Get-ChildItem -Path $backupsRoot -Directory -Filter "pre-release-*" |
        Sort-Object Name -Descending |
        Select-Object -First 1
    if ($latestBackup) {
        Get-ChildItem -Path $latestBackup.FullName -File | ForEach-Object {
            Copy-Item -Force $_.FullName (Join-Path $posDir $_.Name)
        }
        Write-Host "[+] Restored SQLite snapshot from $($latestBackup.Name)" -ForegroundColor Green
    } else {
        Write-Host "[!] -RestoreDb requested, but no pre-release DB backup found." -ForegroundColor Yellow
    }
}

Write-Host "[SUCCESS] Rollback finished cleanly." -ForegroundColor Green
exit 0
