# Askar ERP Pre-Production Release Verification Gate
param(
    [switch]$SkipE2E,
    [switch]$SkipWorkspaces
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"

function Invoke-Step {
    param([string]$Label, [scriptblock]$Action)
    Write-Host "`n[GATE] $Label..." -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[FAIL] $Label failed with exit code $LASTEXITCODE" -ForegroundColor Red
        exit $LASTEXITCODE
    }
    Write-Host "[PASS] $Label" -ForegroundColor Green
}

# Gate 1: Math Engine Invariants & SQLite Benchmark (zero mutation to live DB)
Invoke-Step "1. Backend Math Engine (posMath) Invariants" {
    node (Join-Path $posDir "tests\unit\posmath_invariants.mjs")
}

Invoke-Step "2. Retail Write SLA Benchmark (benchmark:pos)" {
    npm --prefix $posDir run benchmark:pos
}

# Gate 2: Typecheck, Lint & Production Builds across Monorepo Workspaces
Invoke-Step "3. Build pos-mvp (tsc && vite build)" {
    npm --prefix $posDir run build
}

if (-not $SkipWorkspaces) {
    Invoke-Step "4. Typecheck & Build askar-edge-api" {
        npm --prefix (Join-Path $repoRoot "askar-edge-api") run build
    }
    Invoke-Step "5. Lint & Build askar-admin-dashboard" {
        npm --prefix (Join-Path $repoRoot "askar-admin-dashboard") run lint
        if ($LASTEXITCODE -ne 0) { return }
        npm --prefix (Join-Path $repoRoot "askar-admin-dashboard") run build
    }
    Invoke-Step "6. Lint & Build askar-khata-pwa" {
        npm --prefix (Join-Path $repoRoot "askar-khata-pwa") run lint
        if ($LASTEXITCODE -ne 0) { return }
        npm --prefix (Join-Path $repoRoot "askar-khata-pwa") run build
    }
}

# Gate 3: SQLite Integrity Check on local.db (read-only pragma)
$localDb = Join-Path $posDir "local.db"
if (Test-Path $localDb) {
    Invoke-Step "7. SQLite PRAGMA integrity_check (local.db)" {
        Push-Location $posDir
        try {
            @'
import { createClient } from '@libsql/client';
const db = createClient({ url: 'file:local.db' });
const res = await db.execute('PRAGMA integrity_check');
const row = Object.values(res.rows[0] || {})[0];
console.log('SQLite integrity_check:', row);
if (row !== 'ok') process.exit(1);
await db.close();
'@ | node --input-type=module
        } finally {
            Pop-Location
        }
    }
}

# Gate 4: End-to-End Playwright Regression against built pos-mvp/dist + local :3000
if (-not $SkipE2E) {
    $masterUp = $false
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/health" -TimeoutSec 4
        if ($health.status -eq "ok") { $masterUp = $true }
    } catch {}

    if ($masterUp) {
        Invoke-Step "8. Playwright POS E2E Regression Suite" {
            Push-Location $posDir
            try {
                node tests/e2e/pos_regression.mjs
            } finally {
                Pop-Location
            }
        }
    } else {
        Write-Host "`n[WARN] Local POS Master (:3000) is not running; skipped live Playwright E2E gate." -ForegroundColor Yellow
        Write-Host "       Start local :3000 server or re-run with local :3000 online before production deploy." -ForegroundColor Yellow
        exit 2
    }
}

Write-Host "`n=====================================================" -ForegroundColor Green
Write-Host "  ALL PRE-PRODUCTION RELEASE GATES PASSED!           " -ForegroundColor Green
Write-Host "=====================================================" -ForegroundColor Green
exit 0
