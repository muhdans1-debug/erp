# Atomic Full-Stack Pre-Backed-Up Release & Infrastructure Updation Pipeline
param(
    [ValidateSet("All", "Local", "Edge", "Admin", "POS", "PWA", "Lenovo", "Sunmi")]
    [string]$Target = "Local",
    [switch]$SkipGate,
    [switch]$StrictDashboard,
    [switch]$DeployCloud,
    [switch]$DeployLenovo,
    [switch]$PushSunmi,
    [switch]$DryRun,
    [switch]$ApplyBankingMigrations,
    [switch]$BackfillKhataCycles,
    [string]$ApplyMigration = "",
    [ValidateSet("malik", "all")]
    [string]$MigrationScope = "malik",
    [string[]]$LenovoHosts = @("100.105.187.46", "192.168.8.45"),
    [string]$LenovoSshUser = $(if ($env:ASKAR_LENOVO_SSH_USER) { $env:ASKAR_LENOVO_SSH_USER } else { "Lenovo" })
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$edgeDir = Join-Path $repoRoot "askar-edge-api"
$pwaDir = Join-Path $repoRoot "askar-khata-pwa"
$adminDir = Join-Path $repoRoot "askar-admin-dashboard"
$distDir = Join-Path $posDir "dist"
$adminDistDir = Join-Path $adminDir "dist"
$releasesDir = Join-Path $posDir "releases"
$prevDir = Join-Path $releasesDir "previous"
$backupsRoot = Join-Path $posDir "backups"

New-Item -ItemType Directory -Force -Path $releasesDir | Out-Null
New-Item -ItemType Directory -Force -Path $backupsRoot | Out-Null

$willDeployLenovo = $DeployLenovo -or ($Target -eq "Lenovo")

Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "  ASKAR ERP - INFRASTRUCTURE-LEVEL UPDATION PIPELINE     " -ForegroundColor Cyan
Write-Host "  Target: $Target | Cloud: $DeployCloud | Lenovo: $willDeployLenovo | Sunmi: $PushSunmi | DryRun: $DryRun" -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Cyan

# Stage 0: Run Pre-Production Verification Gate (Math + Parity + Builds + Integrity)
if (-not $SkipGate) {
    $gateScript = Join-Path $PSScriptRoot "preprod_gate.ps1"
    if (Test-Path $gateScript) {
        Write-Host "[*] Running Stage 0: preprod_gate.ps1..." -ForegroundColor Yellow
        $gateArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $gateScript, "-SkipE2E")
        if ($StrictDashboard) { $gateArgs += "-StrictDashboard" }
        & powershell.exe @gateArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[!] Pre-prod gate failed! Aborting pipeline before any deployment." -ForegroundColor Red
            exit 1
        }
    }
}

# Stage 1: Snapshot Local SQLite DBs & N-1 artifacts before any mutation
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$dbBackupDir = Join-Path $backupsRoot "pre-release-$stamp"
if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $dbBackupDir | Out-Null
    foreach ($dbFile in @("local.db", "local.db-wal", "local.db-shm", "pos.db", "pos_offline.db")) {
        $srcDb = Join-Path $posDir $dbFile
        if (Test-Path $srcDb) {
            Copy-Item -Force $srcDb (Join-Path $dbBackupDir $dbFile)
            Write-Host "[+] DB Snapshot saved: $dbFile -> $dbBackupDir" -ForegroundColor Green
        }
    }

    Get-ChildItem -Path $backupsRoot -Directory -Filter "pre-release-*" |
        Sort-Object Name -Descending |
        Select-Object -Skip 14 |
        ForEach-Object { Remove-Item -Recurse -Force $_.FullName }

    if ((Test-Path $distDir) -or (Test-Path $adminDistDir)) {
        if (Test-Path $prevDir) { Remove-Item -Recurse -Force $prevDir }
        New-Item -ItemType Directory -Force -Path $prevDir | Out-Null
        if (Test-Path $distDir) {
            Copy-Item -Recurse -Force $distDir (Join-Path $prevDir "dist")
        }
        if (Test-Path $adminDistDir) {
            Copy-Item -Recurse -Force $adminDistDir (Join-Path $prevDir "admin-dist")
        }
        $versionFile = Join-Path $posDir "version.json"
        if (Test-Path $versionFile) {
            Copy-Item -Force $versionFile (Join-Path $prevDir "version.json")
        }
        Write-Host "[+] Preserved N-1 POS & Admin artifacts at $prevDir" -ForegroundColor Green
    }
} else {
    Write-Host "[DRY-RUN] Stage 1: Would snapshot local DBs and preserve N-1 POS/Admin dists." -ForegroundColor DarkGray
}

# Stage 2: Optional Idempotent Ledger Migration (always runs dry-run first across Turso + Local DB)
$appliedMigId = $null
if ($ApplyMigration -ne "") {
    Write-Host "[*] Stage 2a: Dry-run migration '$ApplyMigration' (scope: $MigrationScope, target: turso & local)..." -ForegroundColor Yellow
    Push-Location $repoRoot
    try {
        & node (Join-Path $PSScriptRoot "migrate_ledger.mjs") --migration $ApplyMigration --scope $MigrationScope --target turso --dry-run
        if ($LASTEXITCODE -ne 0) { throw "Turso dry-run failed" }

        & node (Join-Path $PSScriptRoot "migrate_ledger.mjs") --migration $ApplyMigration --scope $MigrationScope --target local --dry-run
        if ($LASTEXITCODE -ne 0) { throw "Local dry-run failed" }

        if (-not $DryRun) {
            Write-Host "[*] Stage 2b: Applying migration '$ApplyMigration' on Turso..." -ForegroundColor Yellow
            $applyOut = & node (Join-Path $PSScriptRoot "migrate_ledger.mjs") --migration $ApplyMigration --scope $MigrationScope --target turso --apply
            if ($LASTEXITCODE -ne 0) { throw "Turso migration apply failed" }
            Write-Host $applyOut
            try {
                $parsed = $applyOut | ConvertFrom-Json
                $appliedMigId = $parsed.appliedLogId
            } catch {}

            Write-Host "[*] Stage 2c: Applying matching migration '$ApplyMigration' on Local SQLite..." -ForegroundColor Yellow
            $applyLocalOut = & node (Join-Path $PSScriptRoot "migrate_ledger.mjs") --migration $ApplyMigration --scope $MigrationScope --target local --apply
            if ($LASTEXITCODE -ne 0) { throw "Local migration apply failed" }
            Write-Host $applyLocalOut
        } else {
            Write-Host "[DRY-RUN] Stage 2b/2c: Skipped applying migration '$ApplyMigration'." -ForegroundColor DarkGray
        }
    } finally {
        Pop-Location
    }
}

# Stage 2d: Banking Schema & Khata Due-Date Cycle Pipeline (Always dry-runs local; applies when switches set)
$bankMigScript = Join-Path $PSScriptRoot "run_financial_migrations.mjs"
$backfillDueScript = Join-Path $PSScriptRoot "backfill_khata_due_cycles.mjs"
$localDbFile = Join-Path $posDir "local.db"
if ((Test-Path $bankMigScript) -and (Test-Path $localDbFile)) {
    Push-Location $repoRoot
    try {
        $migArgs = @($bankMigScript, "--target", "local", "--db-path", $localDbFile)
        if ($ApplyBankingMigrations -and (-not $DryRun)) {
            $migArgs += "--apply"
            Write-Host "[*] Stage 2d-1: Applying banking SQL migrations on local.db..." -ForegroundColor Yellow
        } else {
            Write-Host "[*] Stage 2d-1: Checking pending banking SQL migrations (dry-run)..." -ForegroundColor DarkGray
        }
        & node @migArgs
        if ($LASTEXITCODE -ne 0) { throw "Local banking SQL migration step failed" }

        if ($BackfillKhataCycles -and (Test-Path $backfillDueScript)) {
            $bfArgs = @($backfillDueScript, "--target", "local", "--db-path", $localDbFile, "--mode", "SHADOW")
            if (-not $DryRun) {
                $bfArgs += "--apply"
                Write-Host "[*] Stage 2d-2: Applying Khata due-date cycle shadow backfill on local.db..." -ForegroundColor Yellow
            } else {
                Write-Host "[*] Stage 2d-2: Dry-run Khata due-date cycle backfill on local.db..." -ForegroundColor DarkGray
            }
            & node @bfArgs
            if ($LASTEXITCODE -ne 0) { throw "Khata due-date backfill step failed" }
        }
    } finally {
        Pop-Location
    }
}

# Stage 3: Deploy Backends First (Edge API Worker before Client UIs)
$shouldEdge = $DeployCloud -and ($Target -in @("All", "Edge"))
$edgeStatus = "SKIPPED"
if ($shouldEdge) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Stage 3: Would deploy askar-edge-api via npx wrangler deploy." -ForegroundColor DarkGray
        $edgeStatus = "DRY_RUN"
    } else {
        Write-Host "[*] Stage 3: Deploying askar-edge-api to Cloudflare Workers..." -ForegroundColor Yellow
        Push-Location $edgeDir
        try {
            & npx wrangler deploy
            if ($LASTEXITCODE -ne 0) { throw "Edge API deploy failed" }
            $edgeStatus = "DEPLOYED"
            Write-Host "[+] Edge API deployed." -ForegroundColor Green
        } catch {
            Pop-Location
            Write-Host "[!] Stage 3 failed: $_" -ForegroundColor Red
            if ($appliedMigId) {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "rollback.ps1") -RollbackMigration $appliedMigId
            }
            exit 1
        }
        Pop-Location
    }
}

# Stage 4: Live Smoke Health & Ledger Invariant Probe
Write-Host "[*] Stage 4: Running Live Smoke Probe..." -ForegroundColor Yellow
Push-Location $repoRoot
try {
    & node (Join-Path $PSScriptRoot "live_smoke_probe.mjs") --check-admin
    if ($LASTEXITCODE -ne 0) {
        throw "Live smoke probe failed"
    }
} catch {
    Pop-Location
    Write-Host "[!] Stage 4 Smoke Probe failed: $_" -ForegroundColor Red
    if ($shouldEdge -and (-not $DryRun)) {
        $rbArgs = @{ RollbackEdge = $true }
        if ($appliedMigId) { $rbArgs.RollbackMigration = $appliedMigId }
        & (Join-Path $PSScriptRoot "rollback.ps1") @rbArgs
    }
    exit 1
}
Pop-Location

# Stage 5a: Build & Deploy Admin Dashboard (Cloudflare Assets / Vercel + Local /admin/)
$adminStatus = "SKIPPED"
if ($Target -in @("All", "Local", "Admin", "Lenovo")) {
    Write-Host "[*] Stage 5a: Building askar-admin-dashboard..." -ForegroundColor Yellow
    Push-Location $adminDir
    try {
        if (-not $DryRun) {
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "Admin dashboard build failed" }
            $adminStatus = "BUILT"
        } else {
            Write-Host "[DRY-RUN] Would run npm run build in askar-admin-dashboard." -ForegroundColor DarkGray
            $adminStatus = "DRY_RUN"
        }

        if ($DeployCloud -and ($Target -in @("All", "Admin"))) {
            if ($DryRun) {
                Write-Host "[DRY-RUN] Would deploy askar-admin-dashboard (Cloudflare Wrangler / Vercel)." -ForegroundColor DarkGray
            } else {
                $deployedCloudAdmin = $false
                if (Test-Path (Join-Path $adminDir "wrangler.jsonc")) {
                    & npx wrangler deploy
                    if ($LASTEXITCODE -eq 0) {
                        $adminStatus = "DEPLOYED_CLOUDFLARE"
                        $deployedCloudAdmin = $true
                    }
                }
                $vercelCmd = Get-Command vercel -ErrorAction SilentlyContinue
                if ($vercelCmd -and (Test-Path (Join-Path $adminDir ".vercel\project.json"))) {
                    & vercel --prod --yes
                    if ($LASTEXITCODE -eq 0) {
                        $adminStatus = if ($deployedCloudAdmin) { "DEPLOYED_CF_AND_VERCEL" } else { "DEPLOYED_VERCEL" }
                    }
                }
            }
        }
    } finally {
        Pop-Location
    }
}

# Stage 5b: Build & Deploy Khata PWA (Vercel)
$pwaStatus = "SKIPPED"
if ($DeployCloud -and ($Target -in @("All", "PWA"))) {
    Write-Host "[*] Stage 5b: Building askar-khata-pwa..." -ForegroundColor Yellow
    Push-Location $pwaDir
    try {
        if ($DryRun) {
            Write-Host "[DRY-RUN] Would build & deploy askar-khata-pwa." -ForegroundColor DarkGray
            $pwaStatus = "DRY_RUN"
        } else {
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "PWA build failed" }
            $vercelCmd = Get-Command vercel -ErrorAction SilentlyContinue
            if ($vercelCmd) {
                & vercel --prod --yes
                $pwaStatus = if ($LASTEXITCODE -eq 0) { "DEPLOYED" } else { "BUILD_ONLY" }
            } elseif (Test-Path (Join-Path $pwaDir ".vercel\project.json")) {
                & npx --yes vercel --prod --yes
                $pwaStatus = if ($LASTEXITCODE -eq 0) { "DEPLOYED" } else { "BUILD_ONLY" }
            } else {
                Write-Host "[INFO] Vercel project not linked locally; askar-khata-pwa deploys via Git push (origin master)." -ForegroundColor Cyan
                $pwaStatus = "BUILT_PENDING_GIT_PUSH"
            }
        }
    } finally {
        Pop-Location
    }
}

# Stage 5c: Build & Optional Cloud Deploy for POS Frontend
$posWebStatus = "SKIPPED"
if ($Target -in @("All", "Local", "POS", "Lenovo", "Sunmi")) {
    Write-Host "[*] Stage 5c: Building pos-mvp..." -ForegroundColor Yellow
    Push-Location $posDir
    try {
        if ($DryRun) {
            Write-Host "[DRY-RUN] Would build pos-mvp." -ForegroundColor DarkGray
            $posWebStatus = "DRY_RUN"
        } else {
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "pos-mvp build exited with code $LASTEXITCODE" }
            $posWebStatus = "BUILT"
            if ($DeployCloud -and ($Target -in @("All", "POS"))) {
                & npx --prefix $edgeDir wrangler pages deploy dist --project-name askar-pos --commit-dirty=true
                if ($LASTEXITCODE -eq 0) { $posWebStatus = "DEPLOYED" } else { $posWebStatus = "BUILD_ONLY" }
            }
        }
    } catch {
        Pop-Location
        Write-Host "[!] POS build/deploy failed: $_. Restoring N-1..." -ForegroundColor Red
        if (-not $DryRun) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "rollback.ps1")
        }
        exit 1
    }
    Pop-Location
}

# Stage 5d: Package Lightweight Server Update Bundle & Atomic Lenovo Master Server Deploy
$bundleStatus = "SKIPPED"
$bundleSha = ""
$lenovoStatus = "SKIPPED"

if ($Target -in @("All", "Local", "Admin", "POS", "Lenovo")) {
    Write-Host "[*] Stage 5d: Packaging atomic server update bundle..." -ForegroundColor Yellow
    $pkgScript = Join-Path $PSScriptRoot "package-lightweight-server.ps1"
    $pkgArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $pkgScript, "-SkipBuild")
    if ($DryRun) { $pkgArgs += "-DryRun" }
    & powershell.exe @pkgArgs
    if ($LASTEXITCODE -ne 0) { throw "Server bundle packaging failed" }
    $bundleStatus = if ($DryRun) { "DRY_RUN" } else { "PACKAGED" }

    $latestBundle = Join-Path $repoRoot "releases\askar-server-update-latest.zip"
    if ((-not $DryRun) -and (Test-Path $latestBundle)) {
        $bundleSha = (Get-FileHash -Path $latestBundle -Algorithm SHA256).Hash.ToLower()
    }

    if ($willDeployLenovo) {
        Write-Host "[*] Stage 5e: Deploying update bundle to Lenovo IdeaPad 3 Master Server..." -ForegroundColor Yellow
        $lenovoScript = Join-Path $PSScriptRoot "deploy-lenovo-remote.ps1"
        $lenovoArgs = @(
            "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $lenovoScript,
            "-SshUser", $LenovoSshUser,
            "-HostCandidates", ($LenovoHosts -join ",")
        )
        if ($DryRun) { $lenovoArgs += "-DryRun" }
        & powershell.exe @lenovoArgs
        if ($LASTEXITCODE -ne 0) { throw "Lenovo Master Server remote deploy failed" }
        $lenovoStatus = if ($DryRun) { "DRY_RUN" } else { "DEPLOYED" }
    }
}

# Stage 5f: Optional Sunmi APK Packaging & ADB Push
$sunmiStatus = "SKIPPED"
if ($PushSunmi -or ($Target -in @("All", "Sunmi"))) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Stage 5f: Would package signed Sunmi APK and push if ADB device attached." -ForegroundColor DarkGray
        $sunmiStatus = "DRY_RUN"
    } else {
        Write-Host "[*] Stage 5f: Packaging Signed Release APK..." -ForegroundColor Yellow
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $posDir "build_and_package_apk.ps1")
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[!] Sunmi APK packaging failed." -ForegroundColor Red
            exit 1
        }

        $adbExe = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
        $hasDevice = $false
        if (Test-Path $adbExe) {
            $devLines = cmd /c "`"$adbExe`" devices 2>nul"
            if (($devLines -join "`n") -match "\sdevice(\s|$)") { $hasDevice = $true }
        }
        if ($hasDevice) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $posDir "push_sunmi_adb.ps1")
            $sunmiStatus = if ($LASTEXITCODE -eq 0) { "INSTALLED" } else { "INSTALL_FAILED" }
        } else {
            Write-Host "[WARN] Sunmi USB/ADB not connected; APK packaged cleanly. Status: PENDING_USB" -ForegroundColor Yellow
            $sunmiStatus = "PENDING_USB"
        }
    }
}

# Stage 6: Record enriched release manifest
$gitSha = "unknown"
try { $gitSha = (git -C $repoRoot rev-parse --short HEAD).Trim() } catch {}
$distCount = if (Test-Path $distDir) { (Get-ChildItem -Path $distDir -Recurse -File).Count } else { 0 }
$adminDistCount = if (Test-Path $adminDistDir) { (Get-ChildItem -Path $adminDistDir -Recurse -File).Count } else { 0 }

if (-not $DryRun) {
    $manifest = @{
        releasedAt         = (Get-Date).ToUniversalTime().ToString("o")
        gitSha             = $gitSha
        target             = $Target
        distFileCount      = $distCount
        adminDistFileCount = $adminDistCount
        dbSnapshotDir      = $dbBackupDir
        migrationApplied   = $appliedMigId
        edgeStatus         = $edgeStatus
        adminStatus        = $adminStatus
        pwaStatus          = $pwaStatus
        posWebStatus       = $posWebStatus
        bundleStatus       = $bundleStatus
        updateBundleSha256 = $bundleSha
        lenovoStatus       = $lenovoStatus
        sunmiStatus        = $sunmiStatus
    } | ConvertTo-Json -Depth 4
    Set-Content -Path (Join-Path $releasesDir "current-manifest.json") -Value $manifest -Encoding UTF8
}

Write-Host "[SUCCESS] Pipeline complete (SHA: $gitSha | Edge: $edgeStatus | Admin: $adminStatus | PWA: $pwaStatus | POS: $posWebStatus | Bundle: $bundleStatus | Lenovo: $lenovoStatus | Sunmi: $sunmiStatus)." -ForegroundColor Green
exit 0
