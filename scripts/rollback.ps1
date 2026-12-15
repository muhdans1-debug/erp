# Instant N-1 Rollback Script (POS + Admin Assets + Optional DB Snapshot + Edge Worker + Lenovo Server + Ledger Migration)
param(
    [switch]$RestoreDb,
    [switch]$RollbackEdge,
    [switch]$RollbackAdmin,
    [switch]$RollbackLenovo,
    [string[]]$LenovoHosts = @("100.105.187.46", "192.168.8.45"),
    [string]$LenovoSshUser = $(if ($env:ASKAR_LENOVO_SSH_USER) { $env:ASKAR_LENOVO_SSH_USER } else { "Lenovo" }),
    [string]$RemoteRepoDir = "",
    [string]$RollbackMigration = ""
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$edgeDir = Join-Path $repoRoot "askar-edge-api"
$adminDir = Join-Path $repoRoot "askar-admin-dashboard"
$distDir = Join-Path $posDir "dist"
$adminDistDir = Join-Path $adminDir "dist"
$prevDir = Join-Path $posDir "releases\previous"
$prevDist = Join-Path $prevDir "dist"
$prevAdminDist = Join-Path $prevDir "admin-dist"
$prevVersion = Join-Path $prevDir "version.json"

Write-Host "=====================================================" -ForegroundColor Yellow
Write-Host "  ASKAR ERP - UNIFIED N-1 ROLLBACK                   " -ForegroundColor Yellow
Write-Host "=====================================================" -ForegroundColor Yellow

# 1. Optional Compensating Ledger Migration Rollback
if ($RollbackMigration -ne "") {
    Write-Host "[*] Rolling back ledger migration '$RollbackMigration' on Turso..." -ForegroundColor Yellow
    Push-Location $repoRoot
    try {
        & node (Join-Path $PSScriptRoot "migrate_ledger.mjs") --rollback $RollbackMigration --target turso
        if ($LASTEXITCODE -ne 0) { throw "Migration rollback failed with exit code $LASTEXITCODE" }
        Write-Host "[+] Compensating ledger rollback complete." -ForegroundColor Green
    } finally {
        Pop-Location
    }
}

# 2. Optional Cloudflare Workers Edge Rollback
if ($RollbackEdge) {
    Write-Host "[*] Rolling back askar-edge-api on Cloudflare Workers..." -ForegroundColor Yellow
    Push-Location $edgeDir
    try {
        & npx wrangler rollback --yes
        if ($LASTEXITCODE -ne 0) { throw "Wrangler rollback failed" }
        Write-Host "[+] Edge Worker rolled back." -ForegroundColor Green
    } finally {
        Pop-Location
    }
}

# 3. Restore N-1 POS & Admin Dist Assets
if (Test-Path $prevDist) {
    if (Test-Path $distDir) {
        Remove-Item -Recurse -Force $distDir
    }
    Copy-Item -Recurse -Force $prevDist $distDir
    Write-Host "[+] Restored N-1 POS dist -> $distDir" -ForegroundColor Green

    if (Test-Path $prevVersion) {
        Copy-Item -Force $prevVersion (Join-Path $posDir "version.json")
        Write-Host "[+] Restored N-1 version.json" -ForegroundColor Green
    }
} else {
    Write-Host "[!] No N-1 POS dist snapshot found at $prevDist." -ForegroundColor Yellow
}

if (Test-Path $prevAdminDist) {
    if (Test-Path $adminDistDir) {
        Remove-Item -Recurse -Force $adminDistDir
    }
    Copy-Item -Recurse -Force $prevAdminDist $adminDistDir
    Write-Host "[+] Restored N-1 Admin dist -> $adminDistDir" -ForegroundColor Green
}

# 3b. Optional Cloud Admin Dashboard Rollback (re-deploys N-1 admin-dist via Wrangler)
if ($RollbackAdmin -and (Test-Path $adminDistDir)) {
    Write-Host "[*] Re-deploying N-1 askar-admin-dashboard to Cloudflare..." -ForegroundColor Yellow
    Push-Location $adminDir
    try {
        & npx wrangler deploy
        if ($LASTEXITCODE -ne 0) { throw "Admin Cloudflare rollback deploy failed" }
        Write-Host "[+] Cloud Admin Dashboard rolled back to N-1 dist." -ForegroundColor Green
    } finally {
        Pop-Location
    }
}

# 4. Optional Lenovo Master Server Remote N-1 Rollback via Tailscale/LAN SSH
if ($RollbackLenovo) {
    Write-Host "[*] Triggering N-1 rollback on Lenovo Master Server..." -ForegroundColor Yellow
    $activeHost = $null
    $expandedHosts = @($LenovoHosts | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    foreach ($cleanHost in $expandedHosts) {
        try {
            $client = New-Object System.Net.Sockets.TcpClient
            $iar = $client.BeginConnect($cleanHost, 22, $null, $null)
            if ($iar.AsyncWaitHandle.WaitOne(2000, $false) -and $client.Connected) {
                $activeHost = $cleanHost
                $client.Close()
                break
            }
            $client.Close()
        } catch {}
    }

    if (-not $activeHost) {
        throw "Lenovo Master Server SSH (port 22) unreachable on $($LenovoHosts -join ', ')."
    }

    $sshTarget = "${LenovoSshUser}@${activeHost}"
    if (-not $RemoteRepoDir) {
        $detectScript = @'
$proc = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "watchdogDaemon\.js|pos-mvp\\server\.js|pos-mvp/server\.js" } |
    Select-Object -First 1
if ($proc -and $proc.CommandLine -match '([A-Za-z]:\\[^"\s]+?)\\pos-mvp\\') {
    Write-Output $Matches[1]
} elseif (Test-Path "C:\erp\askar-server-lightweight\pos-mvp\local.db") {
    Write-Output "C:\erp\askar-server-lightweight"
} else {
    Write-Output "C:\erp"
}
'@
        $encodedDetect = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($detectScript))
        $detectedDir = (& ssh -o BatchMode=yes -o ConnectTimeout=8 $sshTarget "powershell -NoProfile -EncodedCommand $encodedDetect" 2>$null | Out-String).Trim()
        $RemoteRepoDir = if ($detectedDir) { $detectedDir } else { "C:\erp" }
    }

    $remoteRbScript = @'
$ErrorActionPreference = "Continue"
$repo = "__REPO__"
$n1 = Join-Path $repo "pos-mvp\releases\server-n-1-latest"
if (-not (Test-Path $n1)) { throw "No remote N-1 snapshot found at $n1" }
$posProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "watchdogDaemon\.js|pos-mvp\\server\.js|pos-mvp/server\.js" }
foreach ($p in $posProcs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Get-ChildItem -Path $n1 -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($n1.Length).TrimStart('\', '/')
    $dest = Join-Path $repo $rel
    $parent = Split-Path -Parent $dest
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item -Force $_.FullName $dest
}
$vbsPath = Join-Path $repo "scripts\launch_watchdog_hidden.vbs"
& schtasks /change /tn "AskarPOS_Watchdog" /tr "wscript.exe //B //Nologo `"$vbsPath`"" 2>&1 | Out-Null
& schtasks /run /tn "AskarPOS_Watchdog" 2>&1 | Out-Null
Write-Host "LENOVO_ROLLBACK_OK"
'@
    $remoteRbScript = $remoteRbScript.Replace("__REPO__", $RemoteRepoDir)
    $localRbPs1 = Join-Path ([System.IO.Path]::GetTempPath()) "askar-manual-rb-$PID.ps1"
    [System.IO.File]::WriteAllText($localRbPs1, $remoteRbScript, [System.Text.Encoding]::ASCII)
    try {
        & scp -o BatchMode=yes -o ConnectTimeout=8 $localRbPs1 "${sshTarget}:$RemoteRepoDir\rollback-manual.ps1"
        & ssh -o BatchMode=yes -o ConnectTimeout=8 $sshTarget "powershell -NoProfile -ExecutionPolicy Bypass -File `"$RemoteRepoDir\rollback-manual.ps1`""
        if ($LASTEXITCODE -ne 0) { throw "Remote Lenovo rollback failed" }
    } finally {
        Remove-Item -Force $localRbPs1 -ErrorAction SilentlyContinue
    }
    Write-Host "[+] Lenovo Master Server rolled back to N-1 ($activeHost -> $RemoteRepoDir)." -ForegroundColor Green
}

# 5. Optional Local SQLite Snapshot Restore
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

Write-Host "[SUCCESS] Unified rollback finished cleanly." -ForegroundColor Green
exit 0
