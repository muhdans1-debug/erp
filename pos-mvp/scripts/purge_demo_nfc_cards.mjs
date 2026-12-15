// ====================================================================
// ASKAR POS - PURGE DEMO NFC CARDS & PRODUCTION VERIFICATION LOCK
// Cleanly removes simulated demo cards and verifies 0.000 fils zero-drift
// ====================================================================

import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import https from 'https';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const localDbPath = path.resolve(__dirname, '..', 'local.db');
const localClient = createClient({
  url: 'file:' + localDbPath.replace(/\\/g, '/')
});

const cloudUrl = (process.env.TURSO_DATABASE_URL || '').replace(/^libsql:\/\//, 'https://');
const cloudAuthToken = process.env.TURSO_AUTH_TOKEN;

// Resilient HTTPS adapter for Turso Cloud
async function resilientHttpsFetch(input, init = {}) {
  let urlStr = typeof input === 'string' ? input : (input?.url || '');
  let method = init.method || input?.method || 'GET';
  let headers = {};
  if (input?.headers) {
    if (typeof input.headers.forEach === 'function') {
      input.headers.forEach((v, k) => { headers[k] = v; });
    } else {
      headers = { ...input.headers };
    }
  }
  if (init.headers) headers = { ...headers, ...init.headers };
  let body = init.body;
  if (body === undefined && input && typeof input.text === 'function') {
    body = await input.text();
  }
  let bodyBuffer = null;
  if (body !== undefined && body !== null) {
    bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    headers['content-length'] = Buffer.byteLength(bodyBuffer);
  }

  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      servername: u.hostname,
      headers: {
        ...headers,
        'host': u.hostname,
        'user-agent': '@libsql/client-purge',
        'connection': 'close'
      },
      timeout: 30000
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString();
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: new Headers(res.headers),
          text: async () => bodyText,
          json: async () => JSON.parse(bodyText)
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTPS request timed out after 30s')));
    req.on('error', reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

const cloudClient = createClient({
  url: cloudUrl,
  authToken: cloudAuthToken,
  fetch: resilientHttpsFetch
});

const DEMO_CUSTOMER_IDS = [
  'demo-cust-current-01',
  'demo-cust-warning-01',
  'demo-cust-delinquent-01'
];

const DEMO_CARD_UIDS = [
  'CARD-CURRENT-01',
  'CARD-WARNING-01',
  'CARD-DELINQUENT-01'
];

async function purgeAndLock() {
  console.log(`\n========================================================================`);
  console.log(`🧹 ASKAR POS - PRODUCTION CLEAN-UP & VERIFICATION LOCK`);
  console.log(`========================================================================`);
  console.log(`Purging demo customers: ${DEMO_CUSTOMER_IDS.join(', ')}`);
  console.log(`Purging demo cards:     ${DEMO_CARD_UIDS.join(', ')}`);
  console.log(`========================================================================\n`);

  // 1. Purge from local SQLite
  console.log(`[1/4] 🗑️ Purging from Local SQLite (local.db)...`);
  const localLedgerDel = await localClient.execute({
    sql: `DELETE FROM KhataLedger WHERE customerId IN (?, ?, ?)`,
    args: DEMO_CUSTOMER_IDS
  });
  const localCustDel = await localClient.execute({
    sql: `DELETE FROM Customer WHERE id IN (?, ?, ?) OR cardUid IN (?, ?, ?)`,
    args: [...DEMO_CUSTOMER_IDS, ...DEMO_CARD_UIDS]
  });
  console.log(`  -> Deleted ${localLedgerDel.rowsAffected} KhataLedger rows and ${localCustDel.rowsAffected} Customer rows from local.db.`);

  // 2. Purge from Turso Cloud
  console.log(`\n[2/4] ☁️ Purging from Turso Cloud Mirror...`);
  const cloudLedgerDel = await cloudClient.execute({
    sql: `DELETE FROM KhataLedger WHERE customerId IN (?, ?, ?)`,
    args: DEMO_CUSTOMER_IDS
  });
  const cloudCustDel = await cloudClient.execute({
    sql: `DELETE FROM Customer WHERE id IN (?, ?, ?) OR cardUid IN (?, ?, ?)`,
    args: [...DEMO_CUSTOMER_IDS, ...DEMO_CARD_UIDS]
  });
  console.log(`  -> Deleted ${cloudLedgerDel.rowsAffected} KhataLedger rows and ${cloudCustDel.rowsAffected} Customer rows from Turso Cloud.`);

  // 3. Truncate WAL to ensure clean on-disk state
  console.log(`\n[3/4] 🗄️ Executing SQLite WAL Checkpoint (TRUNCATE)...`);
  await localClient.execute(`PRAGMA wal_checkpoint(TRUNCATE);`);
  console.log(`  -> WAL checkpointed and truncated.`);

  // 4. Verify post-purge zero linging records
  console.log(`\n[4/4] 🔍 Verifying Zero Lingering Demo Artifacts...`);
  const [localCheckCust, localCheckLedger, cloudCheckCust, cloudCheckLedger] = await Promise.all([
    localClient.execute({ sql: `SELECT count(*) as cnt FROM Customer WHERE id IN (?, ?, ?) OR cardUid IN (?, ?, ?)`, args: [...DEMO_CUSTOMER_IDS, ...DEMO_CARD_UIDS] }),
    localClient.execute({ sql: `SELECT count(*) as cnt FROM KhataLedger WHERE customerId IN (?, ?, ?)`, args: DEMO_CUSTOMER_IDS }),
    cloudClient.execute({ sql: `SELECT count(*) as cnt FROM Customer WHERE id IN (?, ?, ?) OR cardUid IN (?, ?, ?)`, args: [...DEMO_CUSTOMER_IDS, ...DEMO_CARD_UIDS] }),
    cloudClient.execute({ sql: `SELECT count(*) as cnt FROM KhataLedger WHERE customerId IN (?, ?, ?)`, args: DEMO_CUSTOMER_IDS })
  ]);

  const localRemaining = localCheckCust.rows[0].cnt + localCheckLedger.rows[0].cnt;
  const cloudRemaining = cloudCheckCust.rows[0].cnt + cloudCheckLedger.rows[0].cnt;

  console.log(`  -> Local Remaining: ${localRemaining} records`);
  console.log(`  -> Cloud Remaining: ${cloudRemaining} records`);

  if (localRemaining !== 0 || cloudRemaining !== 0) {
    throw new Error(`Purge verification failed! Local remaining: ${localRemaining}, Cloud remaining: ${cloudRemaining}`);
  }
  console.log(`  ✅ Clean-up verified: 0 lingering demo records in both databases.`);

  // 5. Recompute Whole-Store Debt Aging Radar
  const { FifoEngine } = await import('../services/fifoEngine.js');
  const radar = await FifoEngine.computeStoreDebtAgingReport();

  console.log(`\n========================================================================`);
  console.log(`📊 POST-PURGE WHOLE-STORE DEBT AGING RADAR`);
  console.log(`========================================================================`);
  console.log(`Total Outstanding Receivables: BD ${radar.totalReceivables.toFixed(3)}`);
  console.log(`🟢 Current Bucket (0–30d):      BD ${radar.bucketCurrent.toFixed(3)} (${radar.healthyCount} accounts)`);
  console.log(`🟡 Warning Bucket (31–60d):     BD ${radar.bucketWarning.toFixed(3)} (${radar.warningCount} accounts)`);
  console.log(`🔴 Delinquent Bucket (61d+):    BD ${radar.bucketDelinquent.toFixed(3)} (${radar.delinquentCount} accounts)`);
  console.log(`Total Active Customers:        ${radar.customersCount} accounts`);

  const sumBuckets = Number((radar.bucketCurrent + radar.bucketWarning + radar.bucketDelinquent).toFixed(3));
  const total = Number(radar.totalReceivables.toFixed(3));
  const drift = Math.abs(total - sumBuckets);

  console.log(`\nInvariant Check: ${radar.bucketCurrent.toFixed(3)} + ${radar.bucketWarning.toFixed(3)} + ${radar.bucketDelinquent.toFixed(3)} = ${sumBuckets.toFixed(3)} BHD`);
  console.log(`Zero-Drift:      ${drift === 0 ? '✅ 0.000 FILS ZERO DRIFT VERIFIED' : '❌ DRIFT DETECTED: ' + drift}`);
  console.log(`========================================================================\n`);

  return {
    purgedCustomerIds: DEMO_CUSTOMER_IDS,
    purgedCardUids: DEMO_CARD_UIDS,
    localRemaining,
    cloudRemaining,
    radar: {
      totalReceivables: radar.totalReceivables,
      bucketCurrent: radar.bucketCurrent,
      bucketWarning: radar.bucketWarning,
      bucketDelinquent: radar.bucketDelinquent,
      customersCount: radar.customersCount,
      healthyCount: radar.healthyCount,
      warningCount: radar.warningCount,
      delinquentCount: radar.delinquentCount,
      clearedCount: radar.clearedCount,
      zeroDrift: drift === 0
    }
  };
}

purgeAndLock().then(res => {
  console.log('✅ PRODUCTION CLEAN-UP & LOCK COMPLETE.');
  process.exit(0);
}).catch(err => {
  console.error('❌ Clean-up error:', err);
  process.exit(1);
});
