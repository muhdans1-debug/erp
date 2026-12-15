# Askar Supermarket ERP - Off-Device Pull Backup from Lenovo Master Server
# Pulls a fresh WAL-clean SQLite snapshot over Tailscale (100.105.187.46) or Shop LAN (192.168.8.45).

param(
    [string]$ManagerPin = $(if ($env:ASKAR_MANAGER_PIN) { $env:ASKAR_MANAGER_PIN } else { "1234" }),
    [string]$OutputDir = "",
    [int]$KeepCount = 14,
    [switch]$RegisterDailyTask
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) {
    $OutputDir = Join-Path $repoRoot "backups-from-lenovo"
}

if ($RegisterDailyTask) {
    $batPath = Join-Path $repoRoot "PULL_LENOVO_BACKUP.bat"
    $taskCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    & schtasks /create /tn "AskarPOS_OffDevicePull" /tr $taskCmd /sc daily /st 23:30 /f | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[OK] Registered daily 11:30 PM scheduled task 'AskarPOS_OffDevicePull' on this PC." -ForegroundColor Green
    } else {
        Write-Host "[WARN] Could not register scheduled task 'AskarPOS_OffDevicePull'." -ForegroundColor Yellow
    }
}

$candidates = @(
    "http://100.105.187.46:3000",
    "http://192.168.8.45:3000"
)

$activeBase = $null
foreach ($base in $candidates) {
    try {
        $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 3
        if ($health.status -eq "ok") {
            $activeBase = $base
            break
        }
    } catch {
        # try next endpoint
    }
}

if (-not $activeBase) {
    Write-Host "[ERROR] Could not reach Lenovo Master Server over Tailscale (100.105.187.46:3000) or LAN (192.168.8.45:3000)." -ForegroundColor Red
    exit 1
}

Write-Host "[*] Connected to Lenovo Master Server at $activeBase" -ForegroundColor Cyan
$headers = @{ "x-manager-pin" = $ManagerPin }

# 1. Trigger fresh WAL-safe VACUUM INTO backup on Lenovo (also mirrors to Lenovo OneDrive)
Write-Host "[*] Triggering verified SQLite snapshot on Lenovo..." -ForegroundColor Yellow
$createRes = Invoke-RestMethod -Method Post -Uri "$activeBase/api/system/backup" -Headers $headers -ContentType "application/json" -Body "{}" -TimeoutSec 30
if (-not $createRes.success -or -not $createRes.backup.filename) {
    Write-Host "[ERROR] Remote backup creation failed." -ForegroundColor Red
    exit 1
}

$filename = $createRes.backup.filename
$stamp = (Get-Date).ToString("HHmmss")
$localFilename = if ($filename -match "_\d{2}-\d{2}-\d{2}\.db$") {
    $filename
} else {
    $filename -replace "\.db$", "_$stamp.db"
}

if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}

$destPath = Join-Path $OutputDir $localFilename
$tmpPath = Join-Path $OutputDir ".$localFilename.$PID.tmp"

# 2. Stream snapshot to temporary file and verify SQLite header + SHA-256
Write-Host "[*] Downloading $filename -> $destPath" -ForegroundColor Yellow
Invoke-WebRequest -UseBasicParsing -Uri "$activeBase/api/system/download-backup?filename=$filename" -Headers $headers -OutFile $tmpPath -TimeoutSec 60

$bytes = [System.IO.File]::ReadAllBytes($tmpPath)
if ($bytes.Length -lt 1024) {
    Remove-Item $tmpPath -Force -ErrorAction SilentlyContinue
    throw "Downloaded snapshot too small ($($bytes.Length) bytes)."
}
$headerStr = [System.Text.Encoding]::ASCII.GetString($bytes, 0, 15)
if ($headerStr -ne "SQLite format 3") {
    Remove-Item $tmpPath -Force -ErrorAction SilentlyContinue
    throw "Downloaded file does not have a valid SQLite header."
}

$sha = (Get-FileHash -Path $tmpPath -Algorithm SHA256).Hash.ToLower()
if (Test-Path $destPath) { Remove-Item $destPath -Force }
Move-Item -Path $tmpPath -Destination $destPath -Force

$manifest = @{
    filename   = $localFilename
    remoteFile = $filename
    sourceUrl  = $activeBase
    sizeBytes  = $bytes.Length
    sha256     = $sha
    pulledAt   = (Get-Date).ToString("o")
} | ConvertTo-Json -Depth 3
Set-Content -Path "$destPath.sha256.json" -Value $manifest -Encoding UTF8

# 3. Rolling retention on this laptop
$existing = Get-ChildItem -Path $OutputDir -Filter "*.db" | Sort-Object LastWriteTime -Descending
if ($existing.Count -gt $KeepCount) {
    foreach ($old in ($existing | Select-Object -Skip $KeepCount)) {
        Remove-Item $old.FullName -Force -ErrorAction SilentlyContinue
        Remove-Item "$($old.FullName).sha256.json" -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "[OK] Off-device backup saved & verified!" -ForegroundColor Green
Write-Host "     File   : $destPath ($([math]::Round($bytes.Length / 1MB, 2)) MB)" -ForegroundColor White
Write-Host "     SHA256 : $sha" -ForegroundColor White
if ($createRes.backup.offDeviceMirror) {
    Write-Host "     Lenovo OneDrive Mirror : $($createRes.backup.offDeviceMirror.mirrored) ($($createRes.backup.offDeviceMirror.targetDir))" -ForegroundColor White
}
