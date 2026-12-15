# Askar ERP Pre-Production Release Verification Gate
param(
    [switch]$SkipE2E,
    [switch]$SkipWorkspaces,
    [switch]$StrictDashboard,
    [switch]$StrictFinancial
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$posDir = Join-Path $repoRoot "pos-mvp"
$adminDir = Join-Path $repoRoot "askar-admin-dashboard"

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

# Gate 1: Math Engine Invariants, Edge/Local Contract Parity & SQLite Benchmark (zero mutation to live DB)
Invoke-Step "1. Backend Math Engine (posMath) Invariants" {
    node (Join-Path $posDir "tests\unit\posmath_invariants.mjs")
}

Invoke-Step "1b. Edge & Local Khata Deposit/Rollback Contract Parity" {
    Push-Location $posDir
    try {
        node tests\contract\edge_local_parity.mjs
    } finally {
        Pop-Location
    }
}

Invoke-Step "1c. Fresh-Schema Provisioning & Starter Smoke Gate" {
    Push-Location $posDir
    try {
        node tests\contract\fresh_schema_smoke.mjs
    } finally {
        Pop-Location
    }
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
        npm --prefix $adminDir run lint
        if ($LASTEXITCODE -ne 0) { return }
        npm --prefix $adminDir run build
    }
    Write-Host "`n[GATE] 5b. TypeScript & Host-Drift Audit (askar-admin-dashboard)..." -ForegroundColor Cyan
    $tscOut = & npm --prefix $adminDir run typecheck 2>&1
    $tscExit = $LASTEXITCODE
    $staleMatches = @(Get-ChildItem -Path (Join-Path $adminDir "src") -Recurse -File -Include *.ts, *.tsx, *.js, *.jsx | Select-String -Pattern "192\.168\.8\.7" -ErrorAction SilentlyContinue)
    if ($tscExit -ne 0 -or $staleMatches.Count -gt 0) {
        $errLines = ($tscOut | Where-Object { $_ -match "error TS" }).Count
        Write-Host "[WARN] Dashboard audit: $errLines TS error(s), $($staleMatches.Count) stale 192.168.8.7 reference(s)." -ForegroundColor Yellow
        if ($StrictDashboard) {
            Write-Host ($tscOut -join "`n") -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host "[PASS] 5b. Dashboard TypeScript & Host-Drift Audit clean" -ForegroundColor Green
    }

    Invoke-Step "6. Lint & Build askar-khata-pwa" {
        npm --prefix (Join-Path $repoRoot "askar-khata-pwa") run lint
        if ($LASTEXITCODE -ne 0) { return }
        npm --prefix (Join-Path $repoRoot "askar-khata-pwa") run build
    }
    Invoke-Step "6b. PWA Wallet Total-First & Edge Parity Invariants" {
        node --test (Join-Path $repoRoot "askar-khata-pwa\tests\walletCardInvariant.test.mjs")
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

# Gate 4: Bank-Grade Financial Invariants & Migration Restore Drill
$finGateScript = Join-Path $PSScriptRoot "financial_integrity_gate.mjs"
if ((Test-Path $localDb) -and (Test-Path $finGateScript)) {
    Invoke-Step "7c. Bank-Grade Financial Invariant & Migration Drill" {
        Push-Location $repoRoot
        try {
            $finArgs = @($finGateScript, "--db", $localDb, "--drill-migrations")
            if ($StrictFinancial) { $finArgs += "--strict-khata" }
            node @finArgs
        } finally {
            Pop-Location
        }
    }
}

# Gate 4b: Unit Tests (Queue Outbox + Owner WhatsApp Reports + Khata Due Engine + Multi-Device Security)
$unitTests = @(
    (Join-Path $posDir "tests\unit\outboxWorker.test.mjs"),
    (Join-Path $posDir "tests\unit\ownerReportService.test.mjs"),
    (Join-Path $posDir "tests\unit\khataDueEngine.test.mjs"),
    (Join-Path $posDir "tests\unit\deviceSecurity.test.mjs"),
    (Join-Path $posDir "tests\unit\counterBridgeFreeze.test.mjs"),
    (Join-Path $posDir "tests\unit\rushVoiceEngine.test.mjs")
) | Where-Object { Test-Path $_ }
if ($unitTests.Count -gt 0) {
    Invoke-Step "7d. Financial & Queue Unit Tests" {
        Push-Location $posDir
        try {
            node --test @unitTests
        } finally {
            Pop-Location
        }
    }
}

# Gate 4c: SQLite Query Plan (No Full-Table Scans) & 50k Scale Read SLA
$qplanScript = Join-Path $PSScriptRoot "query_plan_audit.mjs"
if ((Test-Path $localDb) -and (Test-Path $qplanScript)) {
    Invoke-Step "7e. SQLite EXPLAIN QUERY PLAN & 50k Read SLA Audit" {
        Push-Location $repoRoot
        try {
            node $qplanScript --db $localDb
        } finally {
            Pop-Location
        }
    }
}

# Gate 5: Lightweight Server Packager Dry-Run Sanity
$packagerScript = Join-Path $PSScriptRoot "package-lightweight-server.ps1"
if (-not $SkipWorkspaces -and (Test-Path $packagerScript)) {
    Invoke-Step "7b. Lightweight Server Packager Dry-Run" {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $packagerScript -SkipBuild -DryRun
    }
}

# Gate 5: End-to-End Playwright Regression against built pos-mvp/dist + local :3000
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
