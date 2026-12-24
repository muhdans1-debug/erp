# Askar POS - 1-Command Capgo OTA (& Optional APK) Publisher
# Builds POS web, packages POSIX-safe Capgo ZIP, computes SHA-256,
# uploads to Cloudflare R2 (primary, global TLS + zero-downtime) & verifies HTTP 200 + size,
# and writes releases/latest-ota-manifest.json.
param(
    [string]$Version = "",
    [switch]$SkipWebBuild,
    [switch]$IncludeApk,
    [switch]$SkipUpload,
    [string]$R2Bucket = "askar-ota-releases",
    [string]$PublicBaseUrl = "https://pub-24c53ea7dd5a4b51a335b03593aed2a9.r2.dev"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$androidDir = Join-Path $posDir "android"
$releasesDir = Join-Path $repoRoot "releases"
$zipPath = Join-Path $releasesDir "askar-capgo-web-latest.zip"
$apkPath = Join-Path $androidDir "app\build\outputs\apk\live\release\app-live-release.apk"
$remoteDir = "C:/erp/askar-server-lightweight/pos-mvp/dist/downloads"
$manifestPath = Join-Path $releasesDir "latest-ota-manifest.json"

if (-not $Version) {
    $Version = (Get-Date).ToString("yyyy.MM.dd-HHmm")
}

Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "  ASKAR POS - 1-COMMAND OTA PUBLISHER                    " -ForegroundColor Cyan
Write-Host "  Version : $Version" -ForegroundColor Cyan
Write-Host "  WebBuild: $(-not $SkipWebBuild) | APK: $IncludeApk | Upload: $(-not $SkipUpload)" -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Cyan

# 1. Build POS web bundle
if (-not $SkipWebBuild) {
    Write-Host "[1/4] Building pos-mvp web bundle..." -ForegroundColor Yellow
    Push-Location $posDir
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "pos-mvp build failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
} else {
    Write-Host "[1/4] Skipping web build (-SkipWebBuild)." -ForegroundColor DarkGray
}

# 2. Package POSIX-safe Capgo OTA ZIP
Write-Host "[2/4] Packaging POSIX-safe Capgo OTA ZIP..." -ForegroundColor Yellow
$pkgScript = Join-Path $PSScriptRoot "package-capgo-ota.ps1"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $pkgScript -SkipWebBuild
if ($LASTEXITCODE -ne 0) { throw "package-capgo-ota.ps1 failed ($LASTEXITCODE)" }

if (-not (Test-Path $zipPath)) { throw "Expected ZIP missing at $zipPath" }
$zipBytes = (Get-Item $zipPath).Length
$zipSha = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
$zipUrl = "$($PublicBaseUrl.TrimEnd('/'))/askar-capgo-web-latest.zip"

# 3. Optional Android release APK
$apkBytes = $null
$apkSha = $null
$apkUrl = $null
if ($IncludeApk) {
    Write-Host "[3/4] Copying web assets & building release-signed APK..." -ForegroundColor Yellow
    Push-Location $posDir
    try {
        & npx cap copy android
        if ($LASTEXITCODE -ne 0) { throw "cap copy android failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
    Push-Location $androidDir
    try {
        & .\gradlew.bat assembleLiveRelease --no-daemon
        if ($LASTEXITCODE -ne 0) { throw "Gradle assembleLiveRelease failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
    if (-not (Test-Path $apkPath)) { throw "Expected APK missing at $apkPath" }
    $apkBytes = (Get-Item $apkPath).Length
    $apkSha = (Get-FileHash $apkPath -Algorithm SHA256).Hash.ToLower()
    $apkUrl = "$($PublicBaseUrl.TrimEnd('/'))/askar-pos-latest.apk"
} else {
    Write-Host "[3/4] Skipping APK build (pass -IncludeApk when native Java/plugins change)." -ForegroundColor DarkGray
}

# 4. Upload to Cloudflare R2 & verify live HTTPS headers
$uploadVerified = $false
if (-not $SkipUpload) {
    Write-Host "[4/4] Uploading to Cloudflare R2 bucket '$R2Bucket'..." -ForegroundColor Yellow
    Push-Location (Join-Path $repoRoot "askar-control-api")
    try {
        & npx wrangler r2 object put "$R2Bucket/askar-capgo-web-latest.zip" --file "$zipPath" --content-type "application/zip" --remote
        if ($LASTEXITCODE -ne 0) { throw "R2 upload of Capgo ZIP failed ($LASTEXITCODE)" }

        if ($IncludeApk -and $apkPath) {
            & npx wrangler r2 object put "$R2Bucket/askar-pos-latest.apk" --file "$apkPath" --content-type "application/vnd.android.package-archive" --remote
            if ($LASTEXITCODE -ne 0) { throw "R2 upload of APK failed ($LASTEXITCODE)" }
        }
    } finally {
        Pop-Location
    }

    Write-Host "[*] Verifying live HTTPS Content-Length..." -ForegroundColor Yellow
    $zipHeaders = (& curl.exe -sI "$zipUrl") -join "`n"
    if ($zipHeaders -notmatch "200 OK" -or $zipHeaders -notmatch "Content-Length:\s*$zipBytes") {
        throw "Live ZIP verification failed at $zipUrl (expected $zipBytes bytes).`n$zipHeaders"
    }
    if ($IncludeApk) {
        $apkHeaders = (& curl.exe -sI "$apkUrl") -join "`n"
        if ($apkHeaders -notmatch "200 OK" -or $apkHeaders -notmatch "Content-Length:\s*$apkBytes") {
            throw "Live APK verification failed at $apkUrl (expected $apkBytes bytes).`n$apkHeaders"
        }
    }
    $uploadVerified = $true
    Write-Host "[OK] Live R2 CDN verified (HTTP 200 + exact Content-Length)." -ForegroundColor Green
} else {
    Write-Host "[4/4] Skipping upload (-SkipUpload)." -ForegroundColor DarkGray
}

# Write manifest
$manifest = [ordered]@{
    version        = $Version
    publishedAt    = (Get-Date).ToUniversalTime().ToString("o")
    uploadVerified = $uploadVerified
    capgoZip       = [ordered]@{
        url       = $zipUrl
        sha256    = $zipSha
        sizeBytes = $zipBytes
        path      = $zipPath
    }
}
if ($IncludeApk) {
    $manifest.apk = [ordered]@{
        url       = $apkUrl
        sha256    = $apkSha
        sizeBytes = $apkBytes
        path      = $apkPath
    }
}
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Path $manifestPath -Encoding UTF8

Write-Host ""
Write-Host "================ COPY INTO CONTROL PLANE ================" -ForegroundColor Cyan
Write-Host "  Mode    : TRIGGER_CAPGO_OTA"
Write-Host "  Version : $Version"
Write-Host "  URL     : $zipUrl"
Write-Host "  SHA-256 : $zipSha"
Write-Host "  Size    : $([Math]::Round($zipBytes / 1MB, 2)) MB ($zipBytes B)"
if ($IncludeApk) {
    Write-Host "---------------------------------------------------------"
    Write-Host "  Mode    : INSTALL_NATIVE_APK"
    Write-Host "  Version : $Version"
    Write-Host "  URL     : $apkUrl"
    Write-Host "  SHA-256 : $apkSha"
    Write-Host "  Size    : $([Math]::Round($apkBytes / 1MB, 2)) MB ($apkBytes B)"
}
Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "[OK] Manifest saved: $manifestPath" -ForegroundColor Green
