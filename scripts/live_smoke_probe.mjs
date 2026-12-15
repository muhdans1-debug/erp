import assert from 'node:assert/strict';

const edgeBase = process.env.EDGE_API_URL || 'https://askar-edge-api.layali-askar-pos.workers.dev';
const localBase = process.env.LOCAL_POS_URL || 'http://127.0.0.1:3000';
const adminCloudUrl = process.env.ADMIN_CLOUD_URL || '';
const checkLocal = process.argv.includes('--require-local');
const checkAdmin = process.argv.includes('--check-admin');
const checkFinancial = process.argv.includes('--check-financial') || checkLocal;
const managerPin = process.env.ASKAR_MANAGER_PIN || '1234';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000), ...opts });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000), ...opts });
  const text = await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, text };
}

async function run() {
  // 1. Edge Health Check
  const edgeHealth = await fetchJson(`${edgeBase}/api/health`);
  assert.equal(edgeHealth.ok, true, `Edge health failed: ${edgeHealth.status}`);
  console.log('[PASS] Edge /api/health:', edgeHealth.status);

  // 2. Live Wallet Sum Invariants on Edge API (Malik Salman + Thanveer & Thoyyib)
  const checks = [
    { id: 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c', label: 'Malik salaman' },
    { id: 'b68bc07b-cbe7-40cc-a38f-8d91af57b750', label: 'THANWEER NASS' },
    { id: '931914b9-562d-4f31-9122-a561fca614f4', label: 'THOYYIB ANGEEL NASS' }
  ];
  for (const ch of checks) {
    const tabRes = await fetchJson(`${edgeBase}/api/khata/tab/${ch.id}`);
    assert.equal(tabRes.ok, true, `Edge tab fetch failed for ${ch.label}: ${tabRes.status}`);
    const c = tabRes.data?.customer || {};
    const bal = Number(c.balance || 0);
    const pBal = Number(c.personalBalance || 0);
    const messShare = Number((tabRes.data?.wallets?.messes || []).reduce((s, m) => s + Number(m.memberShare ?? m.myShare ?? 0), 0));
    const dep = Number(c.depositInCredit || 0);
    const sum = Number((pBal + messShare + dep).toFixed(3));
    assert.equal(sum, Number(bal.toFixed(3)), `Wallet mismatch on Edge (${ch.label}): ${pBal} + ${messShare} + ${dep} = ${sum} !== ${bal}`);
    console.log(`[PASS] Edge Wallet Sum Invariant (${ch.label}): ${pBal} + ${messShare} + ${dep} = ${sum}`);
  }

  // 3. Optional Cloud Admin Dashboard Check
  if (adminCloudUrl) {
    const adminCloud = await fetchText(adminCloudUrl);
    assert.equal(adminCloud.ok, true, `Admin Cloud check failed: ${adminCloud.status}`);
    assert.equal(adminCloud.text.includes('id="root"') || adminCloud.text.includes("id='root'"), true, 'Admin Cloud HTML missing #root');
    console.log('[PASS] Admin Cloud UI:', adminCloudUrl);
  }

  // 4. Local / Lenovo Master (:3000) Health, Deep SQLite & /admin/ Static Check
  try {
    const localHealth = await fetchJson(`${localBase}/api/health`);
    if (localHealth.ok) {
      console.log(`[PASS] Local/Master (${localBase}) /api/health:`, localHealth.status);
      const deep = await fetchJson(`${localBase}/api/health/deep`);
      if (deep.ok && deep.data?.components?.localSqlite) {
        assert.equal(deep.data.components.localSqlite.status, 'ok', `Master SQLite status=${deep.data.components.localSqlite.status}`);
        console.log(`[PASS] Master /api/health/deep SQLite: ok (${deep.data.components.localSqlite.readLatencyMs}ms)`);
      }
      if (checkAdmin) {
        const adminRes = await fetchText(`${localBase}/admin/`);
        assert.equal(adminRes.ok, true, `Master /admin/ returned HTTP ${adminRes.status}`);
        assert.equal(adminRes.text.includes('id="root"') || adminRes.text.includes("id='root'"), true, 'Master /admin/ HTML missing #root');
        console.log(`[PASS] Master /admin/ UI served (${adminRes.text.length} bytes)`);
      }
      if (checkFinancial) {
        const recRes = await fetchJson(`${localBase}/api/system/reconcile-status`, {
          headers: { 'x-manager-pin': managerPin }
        });
        assert.equal(recRes.ok, true, `Master /api/system/reconcile-status failed: HTTP ${recRes.status}`);
        const maxDrift = Number(recRes.data?.maxDriftDetectedBhd ?? 0);
        console.log(`[PASS] Master Financial Reconciler status: ${recRes.data?.status || 'ok'} (maxDrift=BD ${maxDrift.toFixed(3)})`);

        const ownerRes = await fetchJson(`${localBase}/api/reports/owner-whatsapp/config`, {
          headers: { 'x-manager-pin': managerPin }
        });
        assert.equal(ownerRes.ok, true, `Master /api/reports/owner-whatsapp/config failed: HTTP ${ownerRes.status}`);
        console.log(`[PASS] Owner WhatsApp Report route online (recipients=${(ownerRes.data?.config?.ownerPhones || []).length})`);

        const paydayRes = await fetchJson(`${localBase}/api/khata/payday-batch?minBalance=0.001`, {
          headers: { 'x-manager-pin': managerPin }
        });
        assert.equal(paydayRes.ok, true, `Master /api/khata/payday-batch failed: HTTP ${paydayRes.status}`);
        console.log(`[PASS] Master Khata Payday Batch online (debtors=${paydayRes.data?.totalDebtors ?? 0}, total=BD ${Number(paydayRes.data?.totalOutstandingBhd ?? 0).toFixed(3)})`);
      }
    } else if (checkLocal) {
      throw new Error(`Master ${localBase} returned ${localHealth.status}`);
    }
  } catch (err) {
    if (checkLocal) throw err;
    console.log(`[SKIP] Local/Master (${localBase}) offline; skipped local probe.`);
  }
}

run().catch((err) => {
  console.error('[FAIL] Smoke Probe:', err.message);
  process.exit(1);
});
