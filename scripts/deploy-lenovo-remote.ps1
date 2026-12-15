# Askar Supermarket ERP - Atomic Remote Deployment to Lenovo IdeaPad 3 Master Server
# Deploys over Tailscale (100.105.187.46) or Shop LAN (192.168.8.45) via OpenSSH (ssh/scp).
# Enforces: Off-device SQLite backup -> Remote N-1 code snapshot -> SHA-256 verified transfer ->
#           Watchdog stop -> Secret/DB-safe extract -> Conditional npm ci -> Watchdog restart ->
#           Health & Admin Smoke Gate -> Automatic Remote N-1 Rollback on failure.

param(
    [string[]]$HostCandidates = @("100.105.187.46", "192.168.8.45"),
    [string]$SshUser = $(if ($env:ASKAR_LENOVO_SSH_USER) { $env:ASKAR_LENOVO_SSH_USER } else { "Lenovo" }),
    [string]$RemoteRepoDir = "",
    [string]$BundlePath = "",
    [string]$ManagerPin = $(if ($env:ASKAR_MANAGER_PIN) { $env:ASKAR_MANAGER_PIN } else { "1234" }),
    [switch]$SkipBackupPull,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $BundlePath) {
    $BundlePath = Join-Path $repoRoot "releases\askar-server-update-latest.zip"
}

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR ERP - LENOVO MASTER SERVER REMOTE DEPLOY     " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

if (-not (Test-Path $BundlePath)) {
    throw "Update bundle not found at $BundlePath. Run scripts\package-lightweight-server.ps1 first."
}

$localSha = (Get-FileHash -Path $BundlePath -Algorithm SHA256).Hash.ToLower()
$bundleSizeMb = [Math]::Round((Get-Item $BundlePath).Length / 1MB, 2)
Write-Host "[*] Bundle : $BundlePath ($bundleSizeMb MB)" -ForegroundColor Gray
Write-Host "[*] SHA256 : $localSha" -ForegroundColor Gray

# 1. Discover active Lenovo endpoint (Tailscale first, LAN fallback)
$activeHost = $null
$sshOk = $false
$httpOk = $false

$expandedHosts = @($HostCandidates | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($cleanHost in $expandedHosts) {
    Write-Host "[*] Probing Lenovo host $cleanHost (SSH:22 & POS:3000)..." -ForegroundColor Yellow

    $tcpSsh = $false
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect($cleanHost, 22, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(2000, $false) -and $client.Connected) {
            $tcpSsh = $true
        }
        $client.Close()
    } catch {}

    $apiUp = $false
    try {
        $health = Invoke-RestMethod -Uri "http://${cleanHost}:3000/api/health" -TimeoutSec 2
        if ($health.status -eq "ok") { $apiUp = $true }
    } catch {}

    if ($tcpSsh -or $apiUp) {
        $activeHost = $cleanHost
        $sshOk = $tcpSsh
        $httpOk = $apiUp
        break
    }
}

if (-not $activeHost) {
    $msg = "Lenovo IdeaPad 3 unreachable on $($HostCandidates -join ', ') (SSH:22 and POS:3000 offline)."
    if ($DryRun) {
        Write-Host "[DRY-RUN WARN] $msg" -ForegroundColor Yellow
        Write-Host "[DRY-RUN] Planned pipeline if Lenovo were online:" -ForegroundColor Cyan
        Write-Host "  1. Pull verified SQLite backup via pull-lenovo-backup.ps1" -ForegroundColor DarkGray
        Write-Host "  2. SCP bundle ($bundleSizeMb MB) -> ${SshUser}@<host>:C:\erp\.staging-update\update.zip & verify SHA-256" -ForegroundColor DarkGray
        Write-Host "  3. Snapshot remote N-1 code -> C:\erp\pos-mvp\releases\server-n-1-latest" -ForegroundColor DarkGray
        Write-Host "  4. Stop AskarPOS_Watchdog, extract update (preserving .env, local.db*, logs/, backups/, uploads/), conditional npm ci" -ForegroundColor DarkGray
        Write-Host "  5. Start AskarPOS_Watchdog, run /api/health + /admin/ + live_smoke_probe.mjs, auto-rollback on failure" -ForegroundColor DarkGray
        exit 0
    }
    throw "$msg Ensure Tailscale is connected and ENABLE_REMOTE_ADMIN.bat has been run on Lenovo."
}

Write-Host "[OK] Active Lenovo target: $activeHost (SSH: $sshOk | POS :3000: $httpOk)" -ForegroundColor Green

if ($DryRun) {
    Write-Host "[DRY-RUN] Verified Lenovo reachability at $activeHost. Skipping remote mutation." -ForegroundColor Cyan
    exit 0
}

if (-not $sshOk) {
    throw "Port 3000 is up on $activeHost, but SSH (port 22) is closed. Run ENABLE_REMOTE_ADMIN.bat on Lenovo IdeaPad 3."
}

$sshTarget = "${SshUser}@${activeHost}"
$sshCommonArgs = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new")

# Verify non-interactive SSH authentication first
$pingOut = & ssh @sshCommonArgs $sshTarget "echo ASKAR_SSH_OK" 2>&1
if ($LASTEXITCODE -ne 0 -or ($pingOut -join "`n") -notmatch "ASKAR_SSH_OK") {
    throw "SSH key authentication failed for $sshTarget. Install your public key via enable-remote-admin-ideapad3.ps1."
}
Write-Host "[OK] Passwordless SSH verified for $sshTarget" -ForegroundColor Green

# 2. Pre-deploy off-device SQLite backup from Lenovo (before touching anything)
if (-not $SkipBackupPull -and $httpOk) {
    $pullScript = Join-Path $PSScriptRoot "pull-lenovo-backup.ps1"
    if (Test-Path $pullScript) {
        Write-Host "[*] Stage B: Pulling pre-update SQLite snapshot from Lenovo..." -ForegroundColor Yellow
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $pullScript -ManagerPin $ManagerPin
        if ($LASTEXITCODE -ne 0) {
            throw "Pre-update off-device SQLite backup failed! Aborting Lenovo deploy."
        }
    }

    # 2a-bis. Bank-Grade Restore Drill on Pulled Production Snapshot (before touching Lenovo!)
    $finGate = Join-Path $PSScriptRoot "financial_integrity_gate.mjs"
    $pulledDir = Join-Path $repoRoot "backups-from-lenovo"
    if ((Test-Path $finGate) -and (Test-Path $pulledDir)) {
        $latestPulled = Get-ChildItem -Path $pulledDir -File -Filter "backup_*.db" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($latestPulled) {
            Write-Host "[*] Stage B2: Running financial integrity & migration drill on Lenovo snapshot ($($latestPulled.Name))..." -ForegroundColor Yellow
            & node $finGate --db $latestPulled.FullName --drill-migrations
            if ($LASTEXITCODE -ne 0) {
                throw "Financial integrity/migration drill FAILED against Lenovo's real production snapshot! Aborting before any mutation."
            }
        }
    }
}

# 2b. Auto-detect active remote repo directory if not explicitly provided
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
    $detectedDir = (& ssh @sshCommonArgs $sshTarget "powershell -NoProfile -EncodedCommand $encodedDetect" 2>$null | Out-String).Trim()
    $RemoteRepoDir = if ($detectedDir) { $detectedDir } else { "C:\erp" }
}
Write-Host "[OK] Target remote directory: $RemoteRepoDir" -ForegroundColor Green

# 3. Upload update zip and verify SHA-256 on Lenovo
Write-Host "[*] Stage C: Uploading update bundle to $sshTarget..." -ForegroundColor Yellow
$remoteStaging = "$RemoteRepoDir\.staging-update"
$remoteZip = "$remoteStaging\askar-server-update.zip"

$prepScript = "New-Item -ItemType Directory -Force -Path '$remoteStaging' | Out-Null"
$encodedPrep = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($prepScript))
& ssh @sshCommonArgs $sshTarget "powershell -NoProfile -EncodedCommand $encodedPrep"
if ($LASTEXITCODE -ne 0) { throw "Failed to create remote staging directory on $sshTarget" }

& scp @sshCommonArgs $BundlePath "${sshTarget}:${remoteZip}"
if ($LASTEXITCODE -ne 0) { throw "SCP upload failed to $sshTarget" }

$hashScript = "(Get-FileHash -Path '$remoteZip' -Algorithm SHA256).Hash.ToLower()"
$encodedHash = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($hashScript))
$remoteSha = (& ssh @sshCommonArgs $sshTarget "powershell -NoProfile -EncodedCommand $encodedHash" | Out-String).Trim()
if ($remoteSha -ne $localSha) {
    throw "Remote SHA-256 mismatch! Local=$localSha Remote=$remoteSha"
}
Write-Host "[OK] Remote bundle SHA-256 verified: $remoteSha" -ForegroundColor Green

# 4. Atomic remote N-1 snapshot + stop + extract + conditional npm ci + restart
Write-Host "[*] Stage D: Applying atomic update on Lenovo (preserving .env & local.db)..." -ForegroundColor Yellow

$remoteSwapScript = @'
$ErrorActionPreference = "Stop"
$repo = "__REPO__"
$zipPath = "__ZIP__"
$posDir = Join-Path $repo "pos-mvp"
$adminDist = Join-Path $repo "askar-admin-dashboard\dist"
$scriptsDir = Join-Path $repo "scripts"
$n1Root = Join-Path $posDir "releases\server-n-1-latest"
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$n1Archive = Join-Path $posDir "releases\server-n-1-$stamp"

# 4a. Capture N-1 code/dist snapshot (never touching node_modules, local.db*, .env*, backups, logs)
New-Item -ItemType Directory -Force -Path $n1Archive | Out-Null
$n1Pos = Join-Path $n1Archive "pos-mvp"
New-Item -ItemType Directory -Force -Path $n1Pos | Out-Null

foreach ($d in @("dist", "middleware", "modules", "repositories", "routes", "services", "shared", "utils")) {
    $src = Join-Path $posDir $d
    if (Test-Path $src) { Copy-Item -Recurse -Force $src (Join-Path $n1Pos $d) }
}
foreach ($f in @("db.js", "package.json", "package-lock.json", "schema.sql", "server.js", "syncEngine.js", "updater.js", "version.json")) {
    $src = Join-Path $posDir $f
    if (Test-Path $src) { Copy-Item -Force $src (Join-Path $n1Pos $f) }
}
if (Test-Path $adminDist) {
    New-Item -ItemType Directory -Force -Path (Join-Path $n1Archive "askar-admin-dashboard") | Out-Null
    Copy-Item -Recurse -Force $adminDist (Join-Path $n1Archive "askar-admin-dashboard\dist")
}
if (Test-Path $scriptsDir) {
    Copy-Item -Recurse -Force $scriptsDir (Join-Path $n1Archive "scripts")
}

if (Test-Path $n1Root) { Remove-Item -Recurse -Force $n1Root }
Copy-Item -Recurse -Force $n1Archive $n1Root

# Prune old N-1 snapshots (keep 5)
Get-ChildItem -Path (Join-Path $posDir "releases") -Directory -Filter "server-n-1-*" |
    Where-Object { $_.Name -ne "server-n-1-latest" } |
    Sort-Object Name -Descending |
    Select-Object -Skip 5 |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName }

$prevLockHash = ""
$lockPath = Join-Path $posDir "package-lock.json"
if (Test-Path $lockPath) { $prevLockHash = (Get-FileHash -Path $lockPath -Algorithm SHA256).Hash }

# 4b. Stop Watchdog & POS server processes cleanly
$posProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "watchdogDaemon\.js|pos-mvp\\server\.js|pos-mvp/server\.js" }
foreach ($p in $posProcs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 2

# 4c. Extract update bundle over C:\erp using PS 5.1-safe overwrite extraction (bundle strictly excludes .env, local.db*, logs/, backups/, uploads/, configs)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$arch = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
    foreach ($entry in $arch.Entries) {
        $destPath = Join-Path $repo $entry.FullName
        if ([string]::IsNullOrEmpty($entry.Name)) {
            New-Item -ItemType Directory -Force -Path $destPath | Out-Null
        } else {
            $parentDir = Split-Path -Parent $destPath
            if (-not (Test-Path $parentDir)) { New-Item -ItemType Directory -Force -Path $parentDir | Out-Null }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
        }
    }
} finally {
    $arch.Dispose()
}

# 4d. Install prod deps only if package-lock.json changed or node_modules missing
$newLockHash = ""
if (Test-Path $lockPath) { $newLockHash = (Get-FileHash -Path $lockPath -Algorithm SHA256).Hash }
if (($prevLockHash -ne $newLockHash) -or (-not (Test-Path (Join-Path $posDir "node_modules")))) {
    Push-Location $posDir
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & npm ci --omit=dev --no-audit --no-fund --loglevel=error
    if ($LASTEXITCODE -ne 0) {
        & npm install --omit=dev --no-audit --no-fund --loglevel=error
    }
    $npmExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($npmExit -ne 0) {
        Pop-Location
        throw "Remote npm install failed with exit code $npmExit!"
    }
    Pop-Location
}

# 4d-bis. Apply idempotent banking schema migrations & Khata due-cycle backfill inside exclusive stopped-server window
$migScript = Join-Path $repo "scripts\run_financial_migrations.mjs"
$migDir = Join-Path $posDir "migrations\banking"
$localDbPath = Join-Path $posDir "local.db"
if ((Test-Path $migScript) -and (Test-Path $migDir) -and (Test-Path $localDbPath)) {
    Push-Location $repo
    & node $migScript --apply --db-path $localDbPath --migrations-dir $migDir
    if ($LASTEXITCODE -ne 0) {
        Pop-Location
        throw "Remote banking SQL migration failed!"
    }
    $backfillScript = Join-Path $repo "scripts\backfill_khata_due_cycles.mjs"
    if (Test-Path $backfillScript) {
        & node $backfillScript --apply --db-path $localDbPath --mode SHADOW
        if ($LASTEXITCODE -ne 0) {
            Pop-Location
            throw "Remote Khata due-cycle shadow backfill failed!"
        }
    }
    $finGate = Join-Path $repo "scripts\financial_integrity_gate.mjs"
    if (Test-Path $finGate) {
        & node $finGate --db $localDbPath
        if ($LASTEXITCODE -ne 0) {
            Pop-Location
            throw "Remote post-migration financial integrity gate failed!"
        }
    }
    Pop-Location
}

# 4e. Restart Watchdog strictly from $repo via Task Scheduler (escapes OpenSSH Job Object on disconnect)
$vbsPath = Join-Path $repo "scripts\launch_watchdog_hidden.vbs"
$watchdogPath = Join-Path $repo "pos-mvp\services\watchdogDaemon.js"
$vbsContent = "Set WshShell = CreateObject(`"WScript.Shell`")`r`nWshShell.CurrentDirectory = `"$repo`"`r`nWshShell.Run `"node `"`"$watchdogPath`"`"`", 0, False`r`n"
$vbsDir = Split-Path -Parent $vbsPath
if (-not (Test-Path $vbsDir)) { New-Item -ItemType Directory -Force -Path $vbsDir | Out-Null }
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII

$prevEapTask = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& schtasks /change /tn "AskarPOS_Watchdog" /tr "wscript.exe //B //Nologo `"$vbsPath`"" 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    & schtasks /create /tn "AskarPOS_Watchdog" /tr "wscript.exe //B //Nologo `"$vbsPath`"" /sc onlogon /f 2>&1 | Out-Null
}
& schtasks /run /tn "AskarPOS_Watchdog" 2>&1 | Out-Null
$taskExit = $LASTEXITCODE
$ErrorActionPreference = $prevEapTask
if ($taskExit -ne 0) {
    Start-Process -FilePath "wscript.exe" -ArgumentList "//B //Nologo `"$vbsPath`""
}

# Cleanup staging zip
Remove-Item -Recurse -Force (Split-Path -Parent $zipPath) -ErrorAction SilentlyContinue
Write-Host "REMOTE_SWAP_OK"
'@

$remoteSwapScript = $remoteSwapScript.Replace("__REPO__", $RemoteRepoDir).Replace("__ZIP__", $remoteZip)
$localSwapPs1 = Join-Path ([System.IO.Path]::GetTempPath()) "askar-apply-swap-$PID.ps1"
$remoteSwapPs1 = "$remoteStaging\apply-swap.ps1"
[System.IO.File]::WriteAllText($localSwapPs1, $remoteSwapScript, [System.Text.Encoding]::ASCII)
try {
    & scp @sshCommonArgs $localSwapPs1 "${sshTarget}:${remoteSwapPs1}"
    if ($LASTEXITCODE -ne 0) { throw "Failed to upload swap script to $sshTarget" }
    $prevLocalEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $swapOut = & ssh @sshCommonArgs $sshTarget "powershell -NoProfile -ExecutionPolicy Bypass -File `"$remoteSwapPs1`"" 2>&1
    $swapExit = $LASTEXITCODE
    $ErrorActionPreference = $prevLocalEap
    Write-Host ($swapOut -join "`n")
} finally {
    Remove-Item -Force $localSwapPs1 -ErrorAction SilentlyContinue
}

if ($swapExit -ne 0 -or ($swapOut -join "`n") -notmatch "REMOTE_SWAP_OK") {
    throw "Remote swap failed on $sshTarget!"
}

# 5. Post-deploy health & Admin/POS smoke verification (with automatic N-1 rollback on failure)
Write-Host "[*] Stage E: Verifying Lenovo health, /admin/, and live smoke invariants..." -ForegroundColor Yellow
$healthy = $false
for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Seconds 1
    try {
        $h = Invoke-RestMethod -Uri "http://${activeHost}:3000/api/health" -TimeoutSec 2
        if ($h.status -eq "ok") {
            $healthy = $true
            break
        }
    } catch {}
}

$smokePassed = $false
if ($healthy) {
    try {
        $deep = Invoke-RestMethod -Uri "http://${activeHost}:3000/api/health/deep" -TimeoutSec 4
        if ($deep.components.localSqlite.status -ne "ok") {
            throw "Remote SQLite status is $($deep.components.localSqlite.status)"
        }
        $adminResp = Invoke-WebRequest -UseBasicParsing -Uri "http://${activeHost}:3000/admin/" -TimeoutSec 4
        if ($adminResp.StatusCode -ne 200 -or $adminResp.Content -notmatch "root") {
            throw "/admin/ failed HTML check (HTTP $($adminResp.StatusCode))"
        }
        $env:LOCAL_POS_URL = "http://${activeHost}:3000"
        & node (Join-Path $PSScriptRoot "live_smoke_probe.mjs") --require-local --check-admin
        if ($LASTEXITCODE -eq 0) {
            $smokePassed = $true
        }
    } catch {
        Write-Host "[!] Post-deploy verification failed: $_" -ForegroundColor Red
    } finally {
        Remove-Item Env:LOCAL_POS_URL -ErrorAction SilentlyContinue
    }
}

if (-not $smokePassed) {
    Write-Host "[!] Stage F: Triggering AUTOMATIC REMOTE N-1 ROLLBACK on Lenovo ($sshTarget)..." -ForegroundColor Red
    $remoteRbScript = @'
$ErrorActionPreference = "Continue"
$repo = "__REPO__"
$n1 = Join-Path $repo "pos-mvp\releases\server-n-1-latest"
$posProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "watchdogDaemon\.js|pos-mvp\\server\.js|pos-mvp/server\.js" }
foreach ($p in $posProcs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
if (Test-Path $n1) {
    Get-ChildItem -Path $n1 -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($n1.Length).TrimStart('\', '/')
        $dest = Join-Path $repo $rel
        $parent = Split-Path -Parent $dest
        if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        Copy-Item -Force $_.FullName $dest
    }
}
$vbsPath = Join-Path $repo "scripts\launch_watchdog_hidden.vbs"
& schtasks /change /tn "AskarPOS_Watchdog" /tr "wscript.exe //B //Nologo `"$vbsPath`"" 2>&1 | Out-Null
& schtasks /run /tn "AskarPOS_Watchdog" 2>&1 | Out-Null
Write-Host "REMOTE_ROLLBACK_APPLIED"
'@
    $remoteRbScript = $remoteRbScript.Replace("__REPO__", $RemoteRepoDir)
    $localRbPs1 = Join-Path ([System.IO.Path]::GetTempPath()) "askar-remote-rb-$PID.ps1"
    [System.IO.File]::WriteAllText($localRbPs1, $remoteRbScript, [System.Text.Encoding]::ASCII)
    try {
        & scp @sshCommonArgs $localRbPs1 "${sshTarget}:$RemoteRepoDir\rollback-n1.ps1"
        & ssh @sshCommonArgs $sshTarget "powershell -NoProfile -ExecutionPolicy Bypass -File `"$RemoteRepoDir\rollback-n1.ps1`""
    } finally {
        Remove-Item -Force $localRbPs1 -ErrorAction SilentlyContinue
    }
    throw "Lenovo remote deployment failed verification and was automatically rolled back to N-1."
}

Write-Host "[SUCCESS] Lenovo Master Server updated & verified at http://${activeHost}:3000 (POS + /admin/)." -ForegroundColor Green
exit 0
