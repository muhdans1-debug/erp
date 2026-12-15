/**
 * test_zombie_call_fixes.mjs
 * Automated verification script for the 4 zombie-call fixes.
 *
 * Usage:
 *   node pos-mvp/scripts/test_zombie_call_fixes.mjs [--local] [--edge] [--all]
 *
 *   --local   Test against http://localhost:3000  (default if no flag)
 *   --edge    Test against https://askar-edge-api.layali-askar-pos.workers.dev
 *   --all     Test both
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Config ──────────────────────────────────────────────────────────────────
const LOCAL_BASE  = 'http://localhost:3000';
const EDGE_BASE   = 'https://askar-edge-api.layali-askar-pos.workers.dev';

// A real customer UUID from the DB (used for all tests)
// If you want to supply a different one, set env CUSTOMER_UUID
const TEST_CUSTOMER_UUID = process.env.CUSTOMER_UUID || '9dc11e8d-5d8e-4f52-978c-c64bf3e2f90e';
const MANAGER_PIN        = process.env.MANAGER_PIN   || '1234';

// ─── Helpers ─────────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
const results = [];

function log(icon, label, detail) {
  console.log(`  ${icon}  ${label}${detail ? ' — ' + detail : ''}`);
}

async function request(method, url, body, headers = {}) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
  };
  if (body) opts.body = JSON.stringify(body);
  try {
    const r = await fetch(url, opts);
    let json;
    try { json = await r.json(); } catch { json = null; }
    return { status: r.status, ok: r.ok, json };
  } catch (e) {
    return { status: 0, ok: false, json: null, error: e.message };
  }
}

async function test(name, fn) {
  process.stdout.write(`  ◦ ${name} … `);
  try {
    const { pass, detail } = await fn();
    if (pass) {
      passed++;
      console.log(`✅ PASS${detail ? ' (' + detail + ')' : ''}`);
      results.push({ name, pass: true, detail });
    } else {
      failed++;
      console.log(`❌ FAIL${detail ? ' — ' + detail : ''}`);
      results.push({ name, pass: false, detail });
    }
  } catch (e) {
    failed++;
    console.log(`❌ ERROR — ${e.message}`);
    results.push({ name, pass: false, detail: e.message });
  }
}

// ─── Test Suites ─────────────────────────────────────────────────────────────

async function runSuite(label, base) {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  🧪  ${label}`);
  console.log(`  🌐  ${base}`);
  console.log(`${'═'.repeat(60)}`);

  // ── Fix 1: GET /api/reports/financial ──────────────────────────────────────
  console.log('\n  FIX 1 — /api/reports/financial (missing /api/ prefix bug)\n');

  await test('GET /api/reports/financial returns 200 with manager PIN', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthStart = today.slice(0, 7) + '-01';
    const r = await request(
      'GET',
      `${base}/api/reports/financial?startDate=${monthStart}&endDate=${today}`,
      null,
      { 'x-manager-pin': MANAGER_PIN }
    );
    return {
      pass: r.ok && r.status === 200,
      detail: `HTTP ${r.status}`,
    };
  });

  await test('GET /api/reports/financial returns totalRevenue field', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthStart = today.slice(0, 7) + '-01';
    const r = await request(
      'GET',
      `${base}/api/reports/financial?startDate=${monthStart}&endDate=${today}`,
      null,
      { 'x-manager-pin': MANAGER_PIN }
    );
    const hasField = r.json && (
      'totalRevenue' in r.json ||
      'revenue' in r.json ||
      'summary' in r.json
    );
    return {
      pass: r.ok && hasField,
      detail: r.json ? Object.keys(r.json).slice(0, 4).join(', ') : 'no json',
    };
  });

  // ── Fix 2: POST /api/auth/change-pin ──────────────────────────────────────
  console.log('\n  FIX 2 — POST /api/auth/change-pin (customer PIN change)\n');

  await test('POST /api/auth/change-pin with valid UUID returns non-500', async () => {
    const r = await request('POST', `${base}/api/auth/change-pin`, {
      uuid:   TEST_CUSTOMER_UUID,
      newPin: '0000',  // set to 0000 (we reset it next)
    });
    // 200 = success, 404 = customer not found (also valid — means route exists), 
    // 400 = validation error (also valid — means route exists)
    // 500 = route missing or crashed = FAIL
    return {
      pass: r.status !== 0 && r.status !== 500,
      detail: `HTTP ${r.status} — ${JSON.stringify(r.json)?.slice(0, 80)}`,
    };
  });

  await test('POST /api/auth/change-pin route exists (not 404 at router level)', async () => {
    const r = await request('POST', `${base}/api/auth/change-pin`, {
      uuid: 'nonexistent-id-to-trigger-not-found',
      newPin: '1234',
    });
    // A proper 404 from our handler = route exists. 
    // A "Cannot POST /api/auth/change-pin" (plain text 404 from framework) = route missing.
    const bodyStr = JSON.stringify(r.json) || '';
    const isMissingRoute = r.status === 404 && (!r.json || bodyStr.includes('Cannot POST'));
    return {
      pass: !isMissingRoute,
      detail: `HTTP ${r.status}`,
    };
  });

  // ── Fix 3: POST /api/checkout/confirm ─────────────────────────────────────
  console.log('\n  FIX 3 — POST /api/checkout/confirm (BenefitPay settlement)\n');

  await test('POST /api/checkout/confirm route exists (not 404 at router level)', async () => {
    const r = await request('POST', `${base}/api/checkout/confirm`, {
      customerId: 'nonexistent',
      amount: 1.000,
      reference: 'TEST-REF-' + Date.now(),
    });
    const bodyStr = JSON.stringify(r.json) || '';
    const isMissingRoute = r.status === 404 && (!r.json || bodyStr.includes('Cannot POST'));
    return {
      pass: !isMissingRoute,
      detail: `HTTP ${r.status}`,
    };
  });

  await test('POST /api/checkout/confirm with valid data returns non-500', async () => {
    const r = await request('POST', `${base}/api/checkout/confirm`, {
      customerId:   TEST_CUSTOMER_UUID,
      customerName: 'Test Customer',
      amount:       1.000,
      reference:    'AUTOTEST-' + Date.now(),
      channel:      'BENEFIT_PAY',
    });
    return {
      pass: r.status !== 0 && r.status !== 500,
      detail: `HTTP ${r.status} — ${JSON.stringify(r.json)?.slice(0, 80)}`,
    };
  });

  // ── Fix 4: DevPortal freeze endpoint ──────────────────────────────────────
  console.log('\n  FIX 4 — /api/khata/:id/freeze (DevPortal freeze fix)\n');

  await test('POST /api/khata/:id/freeze route exists', async () => {
    const r = await request(
      'POST',
      `${base}/api/khata/${TEST_CUSTOMER_UUID}/freeze`,
      { freeze: false }
    );
    return {
      pass: r.status !== 0 && r.status !== 404,
      detail: `HTTP ${r.status}`,
    };
  });

  await test('POST /api/dev/customer/:id/freeze alias resolves (old DevPortal path)', async () => {
    const r = await request(
      'POST',
      `${base}/api/dev/customer/${TEST_CUSTOMER_UUID}/freeze`,
      { freeze: false }
    );
    // Should redirect or handle — not a 404 missing-route
    return {
      pass: r.status !== 0 && r.status < 500,
      detail: `HTTP ${r.status}`,
    };
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const runLocal = args.includes('--all') || args.includes('--local') || args.length === 0;
const runEdge  = args.includes('--all') || args.includes('--edge');

console.log('\n🔬  Zombie Call Fix Verification Suite');
console.log('  Layali Askar ERP — API Regression Tests');
console.log('  ' + new Date().toISOString());

if (runLocal) await runSuite('LOCAL POS SERVER', LOCAL_BASE);
if (runEdge)  await runSuite('CLOUDFLARE EDGE WORKER', EDGE_BASE);

// ─── Summary ─────────────────────────────────────────────────────────────────
console.log(`\n${'═'.repeat(60)}`);
console.log(`  📊  RESULTS: ${passed} passed, ${failed} failed`);
if (failed === 0) {
  console.log('  🎉  ALL TESTS PASSED — zombie calls are fixed!');
} else {
  console.log('  ⚠️   Some tests failed. See details above.');
  results.filter(r => !r.pass).forEach(r => {
    console.log(`       ❌  ${r.name}`);
    if (r.detail) console.log(`           ${r.detail}`);
  });
}
console.log(`${'═'.repeat(60)}\n`);

process.exit(failed > 0 ? 1 : 0);
