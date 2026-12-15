<#
.SYNOPSIS
  Askar Enterprise Full-Workflow & All-Endpoint Master Verification Runner.
  Runs safely against an isolated disposable clone on port 3098 with DISABLE_EXTERNAL_SYNC=true.
  NEVER connects to real Store #1 (192.168.8.45:3000), real Turso Cloud, or Meta WhatsApp.
#>
param(
  [int]$SandboxPort = 3098,
  [switch]$SkipBuilds
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$PosRoot = Join-Path $RepoRoot "pos-mvp"
$SnapDb = Join-Path $RepoRoot "backups-from-lenovo\backup_2026-12-10_16-51-58.db"
if (-not (Test-Path $SnapDb)) {
  $SnapDb = Join-Path $PosRoot "local.db"
}

$TmpDir = Join-Path $env:TEMP ("askar-enterprise-suite-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
New-Item -ItemType Directory -Force $TmpDir | Out-Null

$SandboxProcess = $null
$Failures = @()

function Run-Stage($Label, [scriptblock]$Action) {
  Write-Host "`n================================================================" -ForegroundColor Cyan
  Write-Host "  STAGE: $Label" -ForegroundColor Cyan
  Write-Host "================================================================" -ForegroundColor Cyan
  try {
    & $Action
    if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne $null) {
      throw "Exit code $LASTEXITCODE"
    }
    Write-Host "  [PASS] $Label" -ForegroundColor Green
  } catch {
    Write-Host "  [FAIL] $Label : $_" -ForegroundColor Red
    $script:Failures += "$Label ($_)"
  }
}

try {
  Copy-Item $SnapDb (Join-Path $TmpDir "local.db") -Force

  @"
STORE_ACTIVATED=true
PORT=$SandboxPort
HOST=127.0.0.1
STORE_ID=store_sss
STORE_NAME=Askar Enterprise Verification Sandbox
PLAN_TIER=PLAN3_AUTOPILOT
DISABLE_EXTERNAL_SYNC=true
DISABLE_TURSO_CLOUD=true
ENABLE_TURSO_REPLICA=false
ENABLE_CLOUD_BRIDGE=false
DISABLE_MDNS=true
"@ | Set-Content (Join-Path $TmpDir "store.env") -Encoding UTF8

  # Deactivate historical test duty-manager row in disposable copy so 1234 stays cashier-only
  Push-Location $PosRoot
  $env:SANDBOX_DB_FILE = (Join-Path $TmpDir "local.db")
  node -e "const p=process.env.SANDBOX_DB_FILE; import('@libsql/client').then(async ({createClient}) => { const c = createClient({ url: 'file:' + p }); await c.execute('UPDATE Employee SET is_active = 0 WHERE id = ?', ['emp_manager_1234']); await c.execute('DELETE FROM OutboxEvent WHERE status = ?', ['PENDING']); process.exit(0); });"
  Pop-Location

  $env:ASKAR_DATA_PATH = $TmpDir
  $env:AUDIT_BASE_URL = "http://127.0.0.1:$SandboxPort"
  $env:POS_API_BASE = "http://127.0.0.1:$SandboxPort"
  $env:TEST_SOURCE_DB = $SnapDb
  $env:PORT = "$SandboxPort"
  $env:HOST = "127.0.0.1"
  $env:PLAN_TIER = "PLAN3_AUTOPILOT"
  $env:DISABLE_EXTERNAL_SYNC = "true"

  if (-not $SkipBuilds) {
    Run-Stage "Layer 1A: Monorepo Typecheck & Production Builds" {
      Push-Location $PosRoot; npm run build; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "pos-mvp build failed" }
      Push-Location (Join-Path $RepoRoot "askar-edge-api"); npx tsc --noEmit; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "askar-edge-api tsc failed" }
      Push-Location (Join-Path $RepoRoot "askar-control-api"); npm run typecheck; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "askar-control-api typecheck failed" }
      Push-Location (Join-Path $RepoRoot "askar-control-plane"); npm run typecheck; npm run build; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "askar-control-plane build failed" }
      Push-Location (Join-Path $RepoRoot "askar-khata-pwa"); npm run build; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "askar-khata-pwa build failed" }
      Push-Location (Join-Path $RepoRoot "askar-admin-dashboard"); npm run build; Pop-Location
      if ($LASTEXITCODE -ne 0) { throw "askar-admin-dashboard build failed" }
    }
  }

  Run-Stage "Layer 1B: Static Contracts, Unit Tests & Schema Gates" {
    Push-Location $PosRoot
    node --test tests/unit/*.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "pos-mvp unit tests failed" }
    node tests/contract/fresh_schema_smoke.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "fresh_schema_smoke failed" }
    node tests/contract/edge_local_parity.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "edge_local_parity failed" }
    node tests/posMath.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "posMath.test failed" }
    node tests/depositIsolation.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "depositIsolation.test failed" }
    node tests/test_deposit_entity_isolation.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "test_deposit_entity_isolation failed" }
    node tests/khata_allocation.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "khata_allocation failed" }
    node tests/fifo_debt_aging.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "fifo_debt_aging failed" }
    node tests/modular_regression.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "modular_regression failed" }
    Pop-Location

    Push-Location (Join-Path $RepoRoot "askar-khata-pwa")
    node tests/walletCardInvariant.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "walletCardInvariant failed" }
    Pop-Location

    Push-Location $RepoRoot
    node scripts/query_plan_audit.mjs --db (Join-Path $TmpDir "local.db")
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "query_plan_audit failed" }
    Pop-Location
  }

  # Boot isolated POS sandbox server on :3098
  $SandboxProcess = Start-Process -FilePath "node" `
    -ArgumentList "server.js" `
    -WorkingDirectory $PosRoot `
    -PassThru `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $TmpDir "server.out.log") `
    -RedirectStandardError (Join-Path $TmpDir "server.err.log")

  $Ready = $false
  for ($i = 0; $i -lt 45; $i++) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$SandboxPort/api/health" -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $Ready = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 400
  }
  if (-not $Ready) {
    throw "Failed to boot isolated sandbox server on 127.0.0.1:$SandboxPort"
  }

  Run-Stage "Layer 2 & 3: 75 Security, Ledger & Hardware Audits" {
    Push-Location $PosRoot
    node tests/audit/run_all_audits.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "run_all_audits failed" }
    node tests/auth_boundary.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "auth_boundary failed" }
    node tests/dual_card_deadlock_engine.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "dual_card_deadlock_engine failed" }
    node tests/solvency_and_freeze_invariants.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "solvency_and_freeze_invariants failed" }
    node tests/test_deferred_payday_deposit.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "test_deferred_payday_deposit failed" }
    node tests/engines_3_4_5_invariants.test.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "engines_3_4_5_invariants failed" }
    Pop-Location
  }

  Run-Stage "Layer 4: All-Endpoint Contract & Fuzz Sweeper (POS + Edge + Control)" {
    Push-Location $PosRoot
    node tests/contract/all_endpoints_sweep.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "all_endpoints_sweep failed" }
    Pop-Location
  }

  Run-Stage "Layer 5: 12 End-to-End Enterprise Business Workflows" {
    Push-Location $PosRoot
    node tests/e2e/full_workflows_e2e.mjs
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "full_workflows_e2e failed" }
    Pop-Location
  }
} finally {
  if ($SandboxProcess -and -not $SandboxProcess.HasExited) {
    Stop-Process -Id $SandboxProcess.Id -Force -ErrorAction SilentlyContinue
  }
  if ($Failures.Count -gt 0 -and (Test-Path (Join-Path $TmpDir "server.err.log"))) {
    Write-Host "`n--- SANDBOX SERVER STDERR TAIL ---" -ForegroundColor Yellow
    Get-Content (Join-Path $TmpDir "server.err.log") -Tail 40 | Write-Host
  }
  Start-Sleep -Milliseconds 300
  Remove-Item $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "`n================================================================" -ForegroundColor Cyan
if ($Failures.Count -eq 0) {
  Write-Host "  ENTERPRISE SUITE RESULT: ALL STAGES PASSED" -ForegroundColor Green
  exit 0
} else {
  Write-Host "  ENTERPRISE SUITE RESULT: $($Failures.Count) STAGE(S) FAILED" -ForegroundColor Red
  $Failures | ForEach-Object { Write-Host "   - $_" -ForegroundColor Red }
  exit 1
}
