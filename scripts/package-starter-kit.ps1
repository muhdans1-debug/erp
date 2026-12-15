# Askar ERP - Plan 1 Starter POS Kit Packager (Windows POS / Laptop + Serverless Setup)
# Packages a completely secret-free, customer-ready Starter POS distribution bundle at:
#   releases/askar-starter-pos-kit.zip

param(
    [switch]$SkipBuild,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$releasesRoot = Join-Path $repoRoot "releases"
$stagingDir = Join-Path $releasesRoot "staging-starter-kit"

New-Item -ItemType Directory -Force -Path $releasesRoot | Out-Null

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  ASKAR STARTER PLAN (BD 15/mo) - TERMINAL-ONLY KIT       " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

if (-not $SkipBuild) {
    Write-Host "[*] Building pos-mvp (dist)..." -ForegroundColor Yellow
    if (-not $DryRun) {
        & npm --prefix $posDir run build
        if ($LASTEXITCODE -ne 0) { throw "pos-mvp build failed ($LASTEXITCODE)" }
    }
}

$posDist = Join-Path $posDir "dist"
if (-not (Test-Path $posDist)) { throw "Missing pos-mvp\dist. Run without -SkipBuild first." }

$kitZipPath = Join-Path $releasesRoot "askar-starter-pos-kit.zip"
$kitShaPath = "$kitZipPath.sha256"

if ($DryRun) {
    Write-Host "[DRY-RUN] Would stage Starter POS Terminal kit in $stagingDir -> $kitZipPath" -ForegroundColor Cyan
    exit 0
}

if (Test-Path $stagingDir) { Remove-Item -Recurse -Force $stagingDir }
New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

$stagePos = Join-Path $stagingDir "pos-mvp"
New-Item -ItemType Directory -Force -Path $stagePos | Out-Null

# 1. Copy freshly compiled standalone POS runtime ONLY (zero separate admin dashboard bundle; strictly excluding Store #1 .env, local.db, backups)
Copy-Item -Recurse -Force $posDist (Join-Path $stagePos "dist")

$posDirs = @("middleware", "migrations", "modules", "repositories", "routes", "services", "shared", "utils")
foreach ($d in $posDirs) {
    $src = Join-Path $posDir $d
    if (Test-Path $src) {
        Copy-Item -Recurse -Force $src (Join-Path $stagePos $d)
    }
}

New-Item -ItemType Directory -Force -Path (Join-Path $stagePos "src") | Out-Null
$posAutoDir = Join-Path $posDir "src\automation"
if (Test-Path $posAutoDir) {
    Copy-Item -Recurse -Force $posAutoDir (Join-Path $stagePos "src\automation")
}
New-Item -ItemType Directory -Force -Path (Join-Path $stagePos "scripts") | Out-Null
$hydrateScript = Join-Path $posDir "scripts\hydrate-edge-from-cloud.js"
if (Test-Path $hydrateScript) {
    Copy-Item -Force $hydrateScript (Join-Path $stagePos "scripts\hydrate-edge-from-cloud.js")
}

$posFiles = @("db.js", "package.json", "package-lock.json", "schema.sql", "server.js", "syncEngine.js", "updater.js", "version.json")
foreach ($f in $posFiles) {
    $src = Join-Path $posDir $f
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $stagePos $f)
    }
}

# 2. Write Interactive Windows Setup Wizard (Install-Starter-POS.ps1)
$installPs1 = @'
$ErrorActionPreference = "Stop"
$kitRoot = $PSScriptRoot
$posRoot = Join-Path $kitRoot "pos-mvp"
$envPath = Join-Path $posRoot ".env"

Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "  ASKAR POS - STARTER PLAN WINDOWS SETUP WIZARD     " -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] Node.js 20+ is required. Install from https://nodejs.org and re-run." -ForegroundColor Red
    Read-Host "Press Enter to exit"
    exit 1
}

function Parse-EnvMap([string[]]$rawLines) {
    $map = [ordered]@{}
    foreach ($raw in $rawLines) {
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }
        $t = $raw.Trim()
        if ($t.StartsWith("#")) { continue }
        $eq = $t.IndexOf("=")
        if ($eq -gt 0) {
            $k = $t.Substring(0, $eq).Trim()
            $v = $t.Substring($eq + 1).Trim().Trim('"').Trim("'")
            if ($k -match '^[A-Z0-9_]+$') {
                $map[$k] = $v
            }
        }
    }
    return $map
}

function Is-EnvValid($map) {
    if (-not $map) { return $false }
    $sid = $map["STORE_ID"]
    $tid = $map["TENANT_ID"]
    if ([string]::IsNullOrWhiteSpace($sid) -or [string]::IsNullOrWhiteSpace($tid)) { return $false }
    if ($sid.Contains("=") -or $tid.Contains("=")) { return $false }
    return $true
}

$needsConfig = $true
if (Test-Path $envPath) {
    $existingMap = Parse-EnvMap (Get-Content -Path $envPath)
    if (Is-EnvValid $existingMap) {
        $needsConfig = $false
        Write-Host "[OK] Valid store config found for $($existingMap['STORE_ID'])." -ForegroundColor Green
    } else {
        Write-Host "[WARN] Existing .env has malformed values. Backing up to .env.bak and reconfiguring..." -ForegroundColor Yellow
        Copy-Item -Path $envPath -Destination "$envPath.bak" -Force
    }
}

if ($needsConfig) {
    Write-Host ""
    Write-Host "Paste the bootstrap .env block from Askar Control Plane." -ForegroundColor Yellow
    Write-Host "(Press ENTER twice on an empty line when finished):" -ForegroundColor Gray
    $lines = @()
    $started = $false
    while ($true) {
        $line = Read-Host
        if ([string]::IsNullOrWhiteSpace($line)) {
            if ($started) { break }
            $choice = Read-Host "Press Enter again to use guided prompts, or paste .env lines now"
            if ([string]::IsNullOrWhiteSpace($choice)) { break }
            $started = $true
            $lines += $choice.Trim()
            continue
        }
        $started = $true
        $lines += $line.Trim()
    }

    $kv = Parse-EnvMap $lines
    if (-not (Is-EnvValid $kv)) {
        Write-Host "[INFO] Completing missing fields via guided prompts (paste either value or KEY=value)..." -ForegroundColor Yellow
        $prompts = @(
            @{ Key = "STORE_ID"; Label = "Enter STORE_ID (e.g. store_alnoor_riffa)" },
            @{ Key = "TENANT_ID"; Label = "Enter TENANT_ID (e.g. tenant_alnoor_riffa)" },
            @{ Key = "TURSO_DATABASE_URL"; Label = "Enter TURSO_DATABASE_URL (libsql://...)" },
            @{ Key = "TURSO_AUTH_TOKEN"; Label = "Enter TURSO_AUTH_TOKEN" },
            @{ Key = "CONTROL_INGEST_KEY"; Label = "Enter CONTROL_INGEST_KEY" }
        )
        foreach ($p in $prompts) {
            $k = $p.Key
            if (-not [string]::IsNullOrWhiteSpace($kv[$k]) -and -not $kv[$k].Contains("=")) { continue }
            $ans = (Read-Host $p.Label).Trim()
            if ($ans -match '^([A-Z0-9_]+)=(.*)$') {
                $parsedKey = $matches[1].Trim()
                $parsedVal = $matches[2].Trim().Trim('"').Trim("'")
                $kv[$parsedKey] = $parsedVal
                if ([string]::IsNullOrWhiteSpace($kv[$k])) {
                    # Also drain any queued lines if user pasted a multi-line block into Read-Host
                    Write-Host "[INFO] Detected KEY=VALUE format for $parsedKey." -ForegroundColor Cyan
                }
            } elseif (-not [string]::IsNullOrWhiteSpace($ans)) {
                $kv[$k] = $ans.Trim('"').Trim("'")
            }
        }
    }

    if (-not $kv.Contains("PLAN_TIER")) { $kv["PLAN_TIER"] = "PLAN1_STARTER" }
    if (-not $kv.Contains("DEPLOYMENT_MODE")) { $kv["DEPLOYMENT_MODE"] = "SERVERLESS" }
    if (-not $kv.Contains("CONTROL_PLANE_URL")) { $kv["CONTROL_PLANE_URL"] = "https://askar-control-api.layali-askar-pos.workers.dev" }

    if ($kv["TURSO_DATABASE_URL"] -and ($kv["TURSO_DATABASE_URL"] -notmatch '^(libsql|https)://')) {
        Write-Host "[WARN] TURSO_DATABASE_URL does not start with libsql:// or https:// ($($kv['TURSO_DATABASE_URL'])). Clearing invalid value so local SQLite boots cleanly." -ForegroundColor Yellow
        $kv.Remove("TURSO_DATABASE_URL")
    }

    $outLines = @()
    foreach ($entry in $kv.GetEnumerator()) {
        $outLines += "$($entry.Key)=$($entry.Value)"
    }
    [System.IO.File]::WriteAllText($envPath, ($outLines -join "`r`n") + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "[OK] Saved clean store configuration to $envPath" -ForegroundColor Green
}

if (-not (Test-Path (Join-Path $posRoot "node_modules"))) {
    Write-Host "[*] Installing Starter POS runtime packages..." -ForegroundColor Yellow
    Push-Location $posRoot
    try {
        & npm install --omit=dev
        if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
    } finally {
        Pop-Location
    }
}

# Create Desktop Shortcut for quick launch
try {
    $desktop = [Environment]::GetFolderPath("Desktop")
    $shortcutPath = Join-Path $desktop "Askar Starter POS.lnk"
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($shortcutPath)
    $sc.TargetPath = Join-Path $kitRoot "Start-Starter-POS.bat"
    $sc.WorkingDirectory = $kitRoot
    $sc.Description = "Launch Askar Starter POS Counter & Back-Office"
    $sc.Save()
    Write-Host "[OK] Desktop shortcut created: $shortcutPath" -ForegroundColor Green
} catch {}

Write-Host "[OK] Starter setup complete! Launching Askar POS..." -ForegroundColor Green
& (Join-Path $kitRoot "Start-Starter-POS.bat")
'@
Set-Content -Path (Join-Path $stagingDir "Install-Starter-POS.ps1") -Value $installPs1 -Encoding UTF8

# 3. Write 1-Click Launchers (Install + Start Batches)
$installBat = @'
@echo off
title Askar Starter POS - Setup Wizard
powershell -ExecutionPolicy Bypass -File "%~dp0Install-Starter-POS.ps1"
pause
'@
Set-Content -Path (Join-Path $stagingDir "Install-And-Start-Starter-POS.bat") -Value $installBat -Encoding ASCII

$startBat = @'
@echo off
title Askar Starter POS Server
cd /d "%~dp0pos-mvp"
if not exist ".env" (
  echo [INFO] Store not configured yet. Running Setup Wizard...
  powershell -ExecutionPolicy Bypass -File "%~dp0Install-Starter-POS.ps1"
  exit /b
)
set STORE_ID_VAL=store_1
for /f "tokens=1,* delims==" %%a in (.env) do (
  if "%%a"=="STORE_ID" set STORE_ID_VAL=%%b
)
echo [*] Starting Askar Starter POS for %STORE_ID_VAL% on port 3000...
start "AskarPOSBackend" /MIN cmd /c "node server.js"
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 15;$i++){ try{ $null=Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:3000/api/shifts/current; $ok=$true; break } catch { Start-Sleep -Seconds 1 } }"
start "" "http://localhost:3000/?store=%STORE_ID_VAL%"
echo [OK] Askar Starter POS Terminal opened: http://localhost:3000/?store=%STORE_ID_VAL%
echo      (Reports, Catalog, Stock, Produce, Barcodes, Scale ^& Khata are inside the POS Menu)
echo (Keep the minimized AskarPOSBackend window open while billing.)
'@
Set-Content -Path (Join-Path $stagingDir "Start-Starter-POS.bat") -Value $startBat -Encoding ASCII

# 4. Write Starter Customer Setup Instructions
$readmeTxt = @'
ASKAR RETAIL POS — PLAN 1 STARTER SETUP GUIDE
====================================================================

A. WINDOWS POS MACHINE OR LAPTOP
--------------------------------------------------------------------
1. Ensure Node.js 20+ is installed (https://nodejs.org).
2. Extract this folder anywhere (e.g. C:\Askar-Starter-POS).
3. Double-click: Install-And-Start-Starter-POS.bat
4. Paste the Store Bootstrap .env block from Askar Control Plane.
5. Default Owner / Manager PIN on first login & tools unlock: 0000
6. Terminal URL: http://localhost:3000/?store=<YOUR_STORE_ID>
7. Open the in-app Hamburger Menu (☰) inside the POS to access all Starter tools:
   (Reports & Dated Tx, Product Catalog, Stock & Qty, 60-Sec Price Change,
    Daily Produce, Barcode Labels, Scale Labels, Khata Ledgers, and BenefitPay.)

B. ANDROID POS (SUNMI / TABLET APK)
--------------------------------------------------------------------
1. Install the Askar POS APK on the Sunmi terminal or Android tablet.
2. On the Login screen, tap "Starter Store Onboarding / Setup".
3. Select "Android / Serverless", enter the Store ID/Slug (e.g. alnoor-riffa).
4. Tap "Connect & Onboard Store", then log in with PIN 0000.

C. UPGRADING FROM STARTER (PLAN 1) TO LIVE EYE (PLAN 2+)
--------------------------------------------------------------------
1. Switch the store tier in Askar Control Plane -> Lifecycle.
2. Run: node pos-mvp/scripts/hydrate-edge-from-cloud.js
   This syncs Cloud records into local.db with 0-drift parity verification.
'@
Set-Content -Path (Join-Path $stagingDir "README-STARTER-SETUP.txt") -Value $readmeTxt -Encoding UTF8

# 5. Zip clean kit + SHA256
if (Test-Path $kitZipPath) { Remove-Item -Force $kitZipPath }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stagingDir, $kitZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$zipHash = (Get-FileHash -Path $kitZipPath -Algorithm SHA256).Hash.ToLower()
Set-Content -Path $kitShaPath -Value "$zipHash  askar-starter-pos-kit.zip" -Encoding ASCII
Remove-Item -Recurse -Force $stagingDir

$sizeMb = [Math]::Round((Get-Item $kitZipPath).Length / 1MB, 2)
Write-Host "[OK] Starter POS Windows Kit packaged: $kitZipPath ($sizeMb MB)" -ForegroundColor Green
Write-Host "     SHA-256: $zipHash" -ForegroundColor Gray
