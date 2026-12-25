# Askar Cold Store - Sync Local Product Photos -> Cloudflare R2 (askar-catalog-media)
# Pulls all real product photos from Lenovo Master and uploads them to R2 with barcode-keyed manifest.
param(
    [string]$LenovoHost = "100.105.187.46",
    [string]$SshUser = "Lenovo",
    [string]$RemoteDir = "C:/erp/askar-server-lightweight/pos-mvp/public/uploads/products",
    [string]$R2Bucket = "askar-catalog-media",
    [string]$PublicBaseUrl = "https://pub-13092c21ac6a4a0989f4765562d1d019.r2.dev"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$stageDir = Join-Path $repoRoot "releases\catalog-media-sync"
$manifestPath = Join-Path $repoRoot "releases\catalog-media-manifest.json"
$controlApiDir = Join-Path $repoRoot "askar-control-api"

if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "  ASKAR CATALOG MEDIA -> CLOUDFLARE R2 SYNC              " -ForegroundColor Cyan
Write-Host "  Bucket : $R2Bucket" -ForegroundColor Cyan
Write-Host "  CDN    : $PublicBaseUrl" -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Cyan

Write-Host "[1/3] Pulling product photos from ${SshUser}@${LenovoHost}..." -ForegroundColor Yellow
& scp -r -o BatchMode=yes "${SshUser}@${LenovoHost}:${RemoteDir}/*" "$stageDir"
if ($LASTEXITCODE -ne 0) { throw "SCP pull failed ($LASTEXITCODE)" }

$files = Get-ChildItem -Path $stageDir -File | Where-Object { $_.Extension -match '\.(jpg|jpeg|png|webp)$' }
Write-Host "[OK] Pulled $($files.Count) image file(s)." -ForegroundColor Green

Write-Host "[2/3] Uploading to Cloudflare R2 ($R2Bucket/catalog/...)..." -ForegroundColor Yellow
$manifest = [ordered]@{}
$uploaded = 0
$failed = 0

Push-Location $controlApiDir
try {
    foreach ($f in $files) {
        $ext = $f.Extension.ToLower()
        $mime = switch ($ext) {
            ".webp" { "image/webp" }
            ".png"  { "image/png" }
            default { "image/jpeg" }
        }
        $objKey = "catalog/$($f.Name)"
        & npx wrangler r2 object put "$R2Bucket/$objKey" --file "$($f.FullName)" --content-type "$mime" --cache-control "public, max-age=31536000, immutable" --remote | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $uploaded++
            $manifest[$f.Name] = "$($PublicBaseUrl.TrimEnd('/'))/$objKey"
        } else {
            $failed++
            Write-Host "[WARN] Failed upload: $($f.Name)" -ForegroundColor Yellow
        }
    }
} finally {
    Pop-Location
}

$out = [ordered]@{
    syncedAt      = (Get-Date).ToUniversalTime().ToString("o")
    bucket        = $R2Bucket
    publicBaseUrl = $PublicBaseUrl
    totalFiles    = $files.Count
    uploaded      = $uploaded
    failed        = $failed
    assets        = $manifest
}
$out | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8

Write-Host "[3/3] Verifying sample CDN URL..." -ForegroundColor Yellow
$sampleUrl = ($manifest.Values | Select-Object -First 1)
if ($sampleUrl) {
    $hdr = (& curl.exe -sI "$sampleUrl") -join "`n"
    if ($hdr -match "200 OK") {
        Write-Host "[OK] Verified live: $sampleUrl" -ForegroundColor Green
    } else {
        Write-Host "[WARN] Sample check did not return 200 OK: $sampleUrl" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "[DONE] Uploaded $uploaded / $($files.Count) files (failed: $failed)" -ForegroundColor Green
Write-Host "       Manifest: $manifestPath" -ForegroundColor Cyan
