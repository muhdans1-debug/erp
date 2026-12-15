# Askar One - All-in-One Enterprise Desktop (.exe) Builder
# Packages POS + Edge Server + Owner Dashboard (/admin/) + Bundled Node Runtime into a single NSIS Installer.

param(
    [switch]$SkipBuild,
    [switch]$DirOnly,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$adminDir = Join-Path $repoRoot "askar-admin-dashboard"
$desktopDir = Join-Path $repoRoot "askar-desktop"
$stagedRoot = Join-Path $desktopDir "staged-runtime"
$stagedPos = Join-Path $stagedRoot "pos-mvp"
$stagedAdmin = Join-Path $stagedRoot "askar-admin-dashboard"

Write-Host "===========================================================" -ForegroundColor Cyan
Write-Host "  ASKAR ONE - ENTERPRISE ALL-IN-ONE DESKTOP PACKAGER       " -ForegroundColor Cyan
Write-Host "===========================================================" -ForegroundColor Cyan

if (-not $SkipBuild -and -not $DryRun) {
    Write-Host "[*] Building askar-admin-dashboard..." -ForegroundColor Yellow
    & npm --prefix $adminDir run build
    if ($LASTEXITCODE -ne 0) { throw "askar-admin-dashboard build failed ($LASTEXITCODE)" }

    Write-Host "[*] Building pos-mvp..." -ForegroundColor Yellow
    & npm --prefix $posDir run build
    if ($LASTEXITCODE -ne 0) { throw "pos-mvp build failed ($LASTEXITCODE)" }
}

if ($DryRun) {
    Write-Host "[DRY-RUN] Would stage pos-mvp + askar-admin-dashboard into $stagedRoot and build Askar POS NSIS installer." -ForegroundColor Cyan
    exit 0
}

if (-not (Test-Path (Join-Path $posDir "dist"))) { throw "Missing pos-mvp\dist. Run without -SkipBuild." }
if (-not (Test-Path (Join-Path $adminDir "dist"))) { throw "Missing askar-admin-dashboard\dist. Run without -SkipBuild." }

if (Test-Path $stagedRoot) { Remove-Item -Recurse -Force $stagedRoot }
New-Item -ItemType Directory -Force -Path $stagedPos, $stagedAdmin | Out-Null

# 1. Stage compiled Admin Dashboard (unlocked for Plan 2+ inside Askar One)
Copy-Item -Recurse -Force (Join-Path $adminDir "dist") (Join-Path $stagedAdmin "dist")

# 2. Stage secret-free POS frontend & backend runtime (excluding .env, local.db, backups, logs, uploads)
Copy-Item -Recurse -Force (Join-Path $posDir "dist") (Join-Path $stagedPos "dist")

$posDirs = @("middleware", "migrations", "modules", "repositories", "routes", "services", "shared", "utils")
foreach ($d in $posDirs) {
    $src = Join-Path $posDir $d
    if (Test-Path $src) {
        Copy-Item -Recurse -Force $src (Join-Path $stagedPos $d)
    }
}

$posAutoDir = Join-Path $posDir "src\automation"
if (Test-Path $posAutoDir) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stagedPos "src") | Out-Null
    Copy-Item -Recurse -Force $posAutoDir (Join-Path $stagedPos "src\automation")
}

$posFiles = @("db.js", "package.json", "package-lock.json", "schema.sql", "server.js", "syncEngine.js", "updater.js", "version.json")
foreach ($f in $posFiles) {
    $src = Join-Path $posDir $f
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $stagedPos $f)
    }
}

# 3. Install clean production-only node_modules inside staged pos-mvp (no devDependencies or secrets)
Write-Host "[*] Installing clean production node_modules into staged runtime..." -ForegroundColor Yellow
Push-Location $stagedPos
try {
    & npm ci --omit=dev --ignore-scripts
    if ($LASTEXITCODE -ne 0) {
        & npm install --omit=dev --ignore-scripts
        if ($LASTEXITCODE -ne 0) { throw "Staged pos-mvp npm install failed" }
    }
} finally {
    Pop-Location
}

# 4. Ensure Electron dependencies are installed in askar-desktop
if (-not (Test-Path (Join-Path $desktopDir "node_modules"))) {
    Write-Host "[*] Installing Electron builder dependencies..." -ForegroundColor Yellow
    Push-Location $desktopDir
    try {
        & npm install
        if ($LASTEXITCODE -ne 0) { throw "askar-desktop npm install failed" }
    } finally {
        Pop-Location
    }
}

# 5. Build Windows package via electron-builder
Push-Location $desktopDir
try {
    if ($DirOnly) {
        Write-Host "[*] Building unpackaged Electron win-unpacked directory..." -ForegroundColor Yellow
        & npm run pack:dir
    } else {
        Write-Host "[*] Building signed-ready NSIS Windows Installer (.exe)..." -ForegroundColor Yellow
        & npm run dist:win
    }
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
    if (Test-Path $stagedRoot) { Remove-Item -Recurse -Force $stagedRoot }
}

$outDir = Join-Path $repoRoot "releases\desktop-dist"
Write-Host "[OK] Desktop build finished. Output directory: $outDir" -ForegroundColor Green
if (Test-Path $outDir) {
    Get-ChildItem $outDir -File | ForEach-Object {
        $sizeMb = [Math]::Round($_.Length / 1MB, 2)
        Write-Host ("     - {0} ({1} MB)" -f $_.Name, $sizeMb) -ForegroundColor White
    }
}
