# Askar Supermarket ERP - Lightweight Master Server Update & Bootstrap Packager
# Builds an atomic, secret-free update bundle (POS + Admin Dashboard + Backend + Scripts)
# suitable for zero-downtime deployment to the Lenovo IdeaPad 3 Master Server.

param(
    [switch]$SkipBuild,
    [switch]$IncludeBootstrap,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$adminDir = Join-Path $repoRoot "askar-admin-dashboard"
$releasesRoot = Join-Path $repoRoot "releases"
$stagingDir = Join-Path $releasesRoot "staging-update"

New-Item -ItemType Directory -Force -Path $releasesRoot | Out-Null

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR ERP - LIGHTWEIGHT SERVER BUNDLE PACKAGER     " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

# 1. Ensure fresh production builds for POS and Admin Dashboard
if (-not $SkipBuild) {
    Write-Host "[*] Building askar-admin-dashboard (dist)..." -ForegroundColor Yellow
    if (-not $DryRun) {
        & npm --prefix $adminDir run build
        if ($LASTEXITCODE -ne 0) { throw "askar-admin-dashboard build failed with exit code $LASTEXITCODE" }
    } else {
        Write-Host "    [DRY-RUN] Would run: npm --prefix askar-admin-dashboard run build" -ForegroundColor DarkGray
    }

    Write-Host "[*] Building pos-mvp (dist)..." -ForegroundColor Yellow
    if (-not $DryRun) {
        & npm --prefix $posDir run build
        if ($LASTEXITCODE -ne 0) { throw "pos-mvp build failed with exit code $LASTEXITCODE" }
    } else {
        Write-Host "    [DRY-RUN] Would run: npm --prefix pos-mvp run build" -ForegroundColor DarkGray
    }
}

$posDist = Join-Path $posDir "dist"
$adminDist = Join-Path $adminDir "dist"
if (-not (Test-Path $posDist)) { throw "Missing pos-mvp\dist. Run without -SkipBuild first." }
if (-not (Test-Path $adminDist)) { throw "Missing askar-admin-dashboard\dist. Run without -SkipBuild first." }

$gitSha = "unknown"
try { $gitSha = (git -C $repoRoot rev-parse --short HEAD).Trim() } catch {}
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"

$updateZipName = "askar-server-update-${gitSha}-${stamp}.zip"
$updateZipPath = Join-Path $releasesRoot $updateZipName
$latestZipPath = Join-Path $releasesRoot "askar-server-update-latest.zip"
$latestShaPath = "$latestZipPath.sha256"

if ($DryRun) {
    Write-Host "[DRY-RUN] Would stage update bundle at: $stagingDir" -ForegroundColor Cyan
    Write-Host "[DRY-RUN] Protected (excluded) paths: .env*, local.db*, pos*.db*, backups/, logs/, public/uploads/, node_modules/, *_config.json" -ForegroundColor DarkGray
    Write-Host "[DRY-RUN] Would package: $updateZipPath -> $latestZipPath" -ForegroundColor Cyan
    exit 0
}

# 2. Clean and populate staging directory (STRICTLY excluding live DB, .env, logs, backups, uploads, node_modules)
if (Test-Path $stagingDir) { Remove-Item -Recurse -Force $stagingDir }
New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

$stagePos = Join-Path $stagingDir "pos-mvp"
$stageAdmin = Join-Path $stagingDir "askar-admin-dashboard"
$stageScripts = Join-Path $stagingDir "scripts"
New-Item -ItemType Directory -Force -Path $stagePos, $stageAdmin, $stageScripts | Out-Null

# 2a. Copy Admin Dashboard built static assets
Copy-Item -Recurse -Force $adminDist (Join-Path $stageAdmin "dist")

# 2b. Copy POS dist + backend runtime directories
Copy-Item -Recurse -Force $posDist (Join-Path $stagePos "dist")

$posDirs = @("middleware", "migrations", "modules", "repositories", "routes", "services", "shared", "utils")
foreach ($d in $posDirs) {
    $src = Join-Path $posDir $d
    if (Test-Path $src) {
        Copy-Item -Recurse -Force $src (Join-Path $stagePos $d)
    }
}

$posAutoDir = Join-Path $posDir "src\automation"
if (Test-Path $posAutoDir) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stagePos "src") | Out-Null
    Copy-Item -Recurse -Force $posAutoDir (Join-Path $stagePos "src\automation")
}

$posFiles = @("db.js", "package.json", "package-lock.json", "schema.sql", "server.js", "syncEngine.js", "updater.js", "version.json")
foreach ($f in $posFiles) {
    $src = Join-Path $posDir $f
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $stagePos $f)
    }
}

# 2c. Copy operational scripts and root .bat launchers
$scriptFiles = @(
    "authorized_keys.pub",
    "backfill_khata_due_cycles.mjs",
    "enable-remote-admin-ideapad3.ps1",
    "financial_integrity_gate.mjs",
    "open-hdmi-display.ps1",
    "pull-lenovo-backup.ps1",
    "query_plan_audit.mjs",
    "register-windows-watchdog.bat",
    "run_financial_migrations.mjs",
    "setup-ideapad3-server.ps1",
    "view-server-logs.ps1",
    "live_smoke_probe.mjs",
    "migrate_ledger.mjs",
    "rollback.ps1"
)
foreach ($sf in $scriptFiles) {
    $src = Join-Path $repoRoot "scripts\$sf"
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $stageScripts $sf)
    }
}

$rootBats = @(
    "ENABLE_REMOTE_ADMIN.bat",
    "LAUNCH_LOCAL_DASHBOARD.bat",
    "LAUNCH_LOCAL_POS.bat",
    "OPEN_HDMI_DISPLAY.bat",
    "PULL_LENOVO_BACKUP.bat",
    "SETUP_IDEAPAD3_SERVER.bat",
    "START_STORE_SYSTEM.bat",
    "VIEW_SERVER_LOGS.bat"
)
foreach ($bf in $rootBats) {
    $src = Join-Path $repoRoot $bf
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $stagingDir $bf)
    }
}

# 2d. Write embedded release manifest inside the bundle
$pkgLockHash = ""
$pkgLockPath = Join-Path $posDir "package-lock.json"
if (Test-Path $pkgLockPath) {
    $pkgLockHash = (Get-FileHash -Path $pkgLockPath -Algorithm SHA256).Hash.ToLower()
}
$posDistCount = (Get-ChildItem -Path (Join-Path $stagePos "dist") -Recurse -File).Count
$adminDistCount = (Get-ChildItem -Path (Join-Path $stageAdmin "dist") -Recurse -File).Count

$bundleManifest = @{
    bundleType        = "UPDATE_ONLY"
    gitSha            = $gitSha
    builtAt           = (Get-Date).ToUniversalTime().ToString("o")
    posDistFiles      = $posDistCount
    adminDistFiles    = $adminDistCount
    packageLockSha256 = $pkgLockHash
    protectedExcluded = @(
        "pos-mvp/.env",
        "pos-mvp/.env.local",
        "pos-mvp/local.db*",
        "pos-mvp/pos*.db*",
        "pos-mvp/backups/**",
        "pos-mvp/logs/**",
        "pos-mvp/public/uploads/**",
        "pos-mvp/node_modules/**",
        "pos-mvp/*_config.json"
    )
} | ConvertTo-Json -Depth 4
Set-Content -Path (Join-Path $stagingDir "release-manifest.json") -Value $bundleManifest -Encoding UTF8

# 3. Compress update zip and generate SHA-256
if (Test-Path $updateZipPath) { Remove-Item -Force $updateZipPath }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stagingDir, $updateZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

Copy-Item -Force $updateZipPath $latestZipPath
$zipHash = (Get-FileHash -Path $latestZipPath -Algorithm SHA256).Hash.ToLower()
Set-Content -Path $latestShaPath -Value "$zipHash  askar-server-update-latest.zip" -Encoding ASCII

# Keep staging clean and retain last 5 timestamped update bundles
Remove-Item -Recurse -Force $stagingDir
Get-ChildItem -Path $releasesRoot -File -Filter "askar-server-update-*.zip" |
    Where-Object { $_.Name -ne "askar-server-update-latest.zip" } |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip 5 |
    ForEach-Object { Remove-Item -Force $_.FullName }

$sizeMb = [Math]::Round((Get-Item $latestZipPath).Length / 1MB, 2)
Write-Host "[OK] Update bundle built: $latestZipPath ($sizeMb MB)" -ForegroundColor Green
Write-Host "     Timestamped copy : $updateZipPath" -ForegroundColor Gray
Write-Host "     SHA-256          : $zipHash" -ForegroundColor Gray
Write-Host "     POS dist files   : $posDistCount | Admin dist files: $adminDistCount" -ForegroundColor Gray

# 4. Optional: Refresh askar-server-lightweight bootstrap folder/zip (code + assets only; preserves existing .env/db if present)
if ($IncludeBootstrap) {
    $bootstrapDir = Join-Path $releasesRoot "askar-server-lightweight"
    $bootstrapZip = Join-Path $releasesRoot "askar-server-lightweight.zip"
    if (Test-Path $bootstrapDir) {
        Write-Host "[*] Refreshing bootstrap code/assets in $bootstrapDir (preserving existing .env/local.db)..." -ForegroundColor Yellow
        $arch = [System.IO.Compression.ZipFile]::OpenRead($latestZipPath)
        try {
            foreach ($entry in $arch.Entries) {
                $destPath = Join-Path $bootstrapDir $entry.FullName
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
        if (Test-Path $bootstrapZip) { Remove-Item -Force $bootstrapZip }
        [System.IO.Compression.ZipFile]::CreateFromDirectory($bootstrapDir, $bootstrapZip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
        Write-Host "[OK] Refreshed bootstrap bundle: $bootstrapZip" -ForegroundColor Green
    } else {
        Write-Host "[WARN] Bootstrap directory $bootstrapDir not found; skipping -IncludeBootstrap." -ForegroundColor Yellow
    }
}

exit 0
