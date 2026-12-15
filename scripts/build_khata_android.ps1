# Builds unified Universal Signed APK (Android 7..15, v1+v2+v3) & Play Store AAB for Layali Khata
param(
    [switch]$SkipBuild,
    [string]$KeystorePath = "",
    [string]$KeyAlias = "layali-playstore",
    [string]$KeystorePass = ""
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$pwaDir = Join-Path $repoRoot "askar-khata-pwa"
$androidDir = Join-Path $pwaDir "android"
$releasesDir = Join-Path $repoRoot "releases"
New-Item -ItemType Directory -Force -Path $releasesDir | Out-Null

# Locate Android SDK
if (-not $env:ANDROID_HOME) {
    $defaultSdk = Join-Path $env:LOCALAPPDATA "Android\Sdk"
    if (Test-Path $defaultSdk) {
        $env:ANDROID_HOME = $defaultSdk
        $env:ANDROID_SDK_ROOT = $defaultSdk
    }
}
if (-not $env:ANDROID_HOME -or (-not (Test-Path $env:ANDROID_HOME))) {
    throw "ANDROID_HOME not found. Install Android SDK first."
}

# Resolve signing keystore & credentials (never hardcoded in gradle scripts)
$resolvedKs = if ($KeystorePath) { $KeystorePath } else { Join-Path $repoRoot "keys\layali-release-key.jks" }
if (-not (Test-Path $resolvedKs)) {
    throw "Signing keystore not found: $resolvedKs"
}

$resolvedPass = $KeystorePass
if (-not $resolvedPass -and $env:LAYALI_KEYSTORE_PASS) {
    $resolvedPass = $env:LAYALI_KEYSTORE_PASS
}
if (-not $resolvedPass) {
    $guidePath = Join-Path $repoRoot "playstore-release\HOW_TO_GENERATE_AAB.md"
    if (Test-Path $guidePath) {
        $match = Select-String -Path $guidePath -Pattern '\*\*Store Password:\*\*\s*`([^`]+)`' | Select-Object -First 1
        if ($match) { $resolvedPass = $match.Matches[0].Groups[1].Value.Trim() }
    }
}
if (-not $resolvedPass) {
    throw "Pass -KeystorePass or set LAYALI_KEYSTORE_PASS env variable."
}

$env:LAYALI_KEYSTORE_PATH = $resolvedKs
$env:LAYALI_KEY_ALIAS = $KeyAlias
$env:LAYALI_KEYSTORE_PASS = $resolvedPass
$env:LAYALI_KEY_PASS = $resolvedPass

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  LAYALI KHATA - UNIVERSAL ANDROID APK & AAB BUILDER      " -ForegroundColor Cyan
Write-Host "  minSdk 24 (Android 7.0) -> targetSdk 36 | v1+v2+v3 Sign " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

if (-not $SkipBuild) {
    Write-Host "[*] 1/5 Building askar-khata-pwa web bundle (modern + legacy)..." -ForegroundColor Yellow
    & npm --prefix $pwaDir run build
    if ($LASTEXITCODE -ne 0) { throw "PWA web build failed with exit code $LASTEXITCODE" }
}

Write-Host "[*] 2/5 Syncing web dist to Capacitor Android project..." -ForegroundColor Yellow
Push-Location $pwaDir
try {
    & npx cap copy android
    if ($LASTEXITCODE -ne 0) { throw "cap copy android failed" }
} finally {
    Pop-Location
}

# Ensure no self-nested .apk binary sits inside assets/public
$nestedApk = Join-Path $androidDir "app\src\main\assets\public\layali-khata.apk"
if (Test-Path $nestedApk) {
    Remove-Item -Force $nestedApk
    Write-Host "[+] Excluded nested APK binary from app assets/public." -ForegroundColor Green
}

Write-Host "[*] 3/5 Running Gradle assembleRelease & bundleRelease..." -ForegroundColor Yellow
$gradlew = Join-Path $androidDir "gradlew.bat"
Push-Location $androidDir
try {
    & $gradlew assembleRelease bundleRelease --no-daemon
    if ($LASTEXITCODE -ne 0) { throw "Gradle release build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$builtApk = Join-Path $androidDir "app\build\outputs\apk\release\app-release.apk"
$builtAab = Join-Path $androidDir "app\build\outputs\bundle\release\app-release.aab"
if (-not (Test-Path $builtApk)) { throw "Expected release APK missing: $builtApk" }
if (-not (Test-Path $builtAab)) { throw "Expected release AAB missing: $builtAab" }

$verJsonPath = Join-Path $pwaDir "public\app-version.json"
$verName = "1.4.4"
if (Test-Path $verJsonPath) {
    $verObjTmp = (Get-Content $verJsonPath -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($verObjTmp.latestVersionName) { $verName = [string]$verObjTmp.latestVersionName }
}
$outApk = Join-Path $releasesDir "Layali-Khata-v$verName-universal.apk"
$outAab = Join-Path $releasesDir "Layali-Khata-v$verName-playstore.aab"
Copy-Item -Force $builtApk $outApk
Copy-Item -Force $builtAab $outAab

# Verify v1 + v2 + v3 signature explicitly with Android SDK apksigner
$apksigner = Get-ChildItem (Join-Path $env:ANDROID_HOME "build-tools") -Directory | Sort-Object Name -Descending | ForEach-Object {
    Join-Path $_.FullName "apksigner.bat"
} | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($apksigner) {
    Write-Host "[*] 4/5 Applying & verifying triple v1+v2+v3 signature..." -ForegroundColor Yellow
    & $apksigner sign --ks $resolvedKs --ks-key-alias $KeyAlias --ks-pass "pass:$resolvedPass" --key-pass "pass:$resolvedPass" --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false $outApk
    if ($LASTEXITCODE -ne 0) { throw "apksigner triple-signing failed!" }
    & $apksigner verify -v --print-certs $outApk
    if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed!" }
}

$apkHash = (Get-FileHash -Path $outApk -Algorithm SHA256).Hash.ToLower()
$apkSizeMb = [Math]::Round((Get-Item $outApk).Length / 1MB, 2)
$aabSizeMb = [Math]::Round((Get-Item $outAab).Length / 1MB, 2)

# Update public/app-version.json metadata cleanly in UTF-8 (PS 5.1 safe)
$verJsonPath = Join-Path $pwaDir "public\app-version.json"
if (Test-Path $verJsonPath) {
    $verObj = (Get-Content $verJsonPath -Raw -Encoding UTF8) | ConvertFrom-Json
    $verObj | Add-Member -NotePropertyName "apkSha256" -NotePropertyValue $apkHash -Force
    $verObj | Add-Member -NotePropertyName "apkSizeMb" -NotePropertyValue $apkSizeMb -Force
    $verObj | Add-Member -NotePropertyName "updatedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($verJsonPath, ($verObj | ConvertTo-Json -Depth 4), $utf8NoBom)
}

Write-Host "[*] 5/5 Copying lightweight universal APK cleanly to public/layali-khata.apk..." -ForegroundColor Yellow
Copy-Item -Force $outApk (Join-Path $pwaDir "public\layali-khata.apk")

Write-Host "`n[SUCCESS] Unified Layali Khata Android Artifacts Ready!" -ForegroundColor Green
Write-Host "  Universal Website APK : $outApk ($apkSizeMb MB | SHA256: $apkHash)" -ForegroundColor Cyan
Write-Host "  Play Store Bundle AAB : $outAab ($aabSizeMb MB)" -ForegroundColor Cyan
