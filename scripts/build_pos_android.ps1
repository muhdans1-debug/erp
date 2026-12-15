# Askar POS - Android POS APK Builder (Sunmi / Android Tablet / Serverless Starter Build)
param(
    [ValidateSet("debug", "release")]
    [string]$BuildType = "debug",
    [switch]$SkipWebBuild
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$androidDir = Join-Path $posDir "android"
$releasesRoot = Join-Path $repoRoot "releases"

New-Item -ItemType Directory -Force -Path $releasesRoot | Out-Null

Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR POS - ANDROID APK BUILDER ($BuildType)      " -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan

if (-not $SkipWebBuild) {
    Write-Host "[*] Building pos-mvp web assets (dist)..." -ForegroundColor Yellow
    Push-Location $posDir
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "pos-mvp web build failed" }
    } finally {
        Pop-Location
    }
}

Write-Host "[*] Syncing Capacitor Android project..." -ForegroundColor Yellow
Push-Location $posDir
try {
    & npx cap sync android
    if ($LASTEXITCODE -ne 0) { throw "Capacitor sync failed" }
} finally {
    Pop-Location
}

Write-Host "[*] Building Android APK via Gradle ($BuildType)..." -ForegroundColor Yellow
Push-Location $androidDir
try {
    $gradleTask = if ($BuildType -eq "release") { "assembleRelease" } else { "assembleDebug" }
    & .\gradlew.bat $gradleTask
    if ($LASTEXITCODE -ne 0) { throw "Gradle $gradleTask failed" }
} finally {
    Pop-Location
}

$apkCandidate = if ($BuildType -eq "release") {
    Join-Path $androidDir "app\build\outputs\apk\release\app-release-unsigned.apk"
} else {
    Join-Path $androidDir "app\build\outputs\apk\debug\app-debug.apk"
}
if (-not (Test-Path $apkCandidate)) {
    $signedRelease = Join-Path $androidDir "app\build\outputs\apk\release\app-release.apk"
    if (Test-Path $signedRelease) { $apkCandidate = $signedRelease }
}
if (-not (Test-Path $apkCandidate)) {
    throw "APK output not found at $apkCandidate"
}

$destApk = Join-Path $releasesRoot "askar-pos-starter-$BuildType.apk"
Copy-Item -Force $apkCandidate $destApk
$sizeMb = [Math]::Round((Get-Item $destApk).Length / 1MB, 2)
Write-Host "[OK] Android POS APK ready: $destApk ($sizeMb MB)" -ForegroundColor Green
