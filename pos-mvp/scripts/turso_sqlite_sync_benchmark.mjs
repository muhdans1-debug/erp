// ====================================================================
// ASKAR POS - HIGH-CONCURRENCY TURSO CLOUD ↔ SQLITE SYNC BENCHMARK
// End-to-End Stress Test, WAL Performance & CRDT Deduplication Latency
// ====================================================================

import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import https from 'https';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const localDbPath = path.resolve(__dirname, '..', 'local.db');
const localDbWalPath = path.resolve(__dirname, '..', 'local.db-wal');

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
        'user-agent': '@libsql/client-benchmark',
        'connection': 'keep-alive'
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

// Clients
const localClient = createClient({
  url: 'file:' + localDbPath.replace(/\\/g, '/')
});

const cloudUrl = (process.env.TURSO_DATABASE_URL || '').replace(/^libsql:\/\//, 'https://');
const cloudAuthToken = process.env.TURSO_AUTH_TOKEN;

const cloudClient = createClient({
  url: cloudUrl,
  authToken: cloudAuthToken,
  fetch: resilientHttpsFetch
});

// Helpers
function calcStats(latencies) {
  if (latencies.length === 0) return { min: 0, max: 0, mean: 0, p50: 0, p95: 0, p99: 0 };
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p = (pct) => {
    const idx = Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length));
    return sorted[idx];
  };
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
    p50: p(50),
    p95: p(95),
    p99: p(99)
  };
}

function getFileSizeKb(fpath) {
  try {
    if (fs.existsSync(fpath)) {
      return (fs.statSync(fpath).size / 1024).toFixed(1);
    }
  } catch {}
  return '0.0';
}

const RUN_ID = `BENCH_${Date.now()}`;
console.log(`\n========================================================================`);
console.log(`🚀 ASKAR POS - END-TO-END TURSO CLOUD ↔ SQLITE SYNC BENCHMARK`);
console.log(`========================================================================`);
console.log(`Run Tag:        ${RUN_ID}`);
console.log(`Local DB:       ${localDbPath} (${getFileSizeKb(localDbPath)} KB)`);
console.log(`WAL File:       ${localDbWalPath} (${getFileSizeKb(localDbWalPath)} KB)`);
console.log(`Turso Region:   ${new URL(cloudUrl).hostname}`);
console.log(`Timestamp:      ${new Date().toISOString()}`);
console.log(`========================================================================\n`);

async function runBenchmark() {
  const benchmarkResults = {};

  // ────────────────────────────────────────────────────────────────────
  // STAGE 1: LOCAL SQLITE WAL WRITE THROUGHPUT & CONCURRENCY
  // ────────────────────────────────────────────────────────────────────
  console.log(`[STAGE 1/6] ⚡ Local SQLite WAL Write Throughput (200 Transactions)...`);
  const localLatencies = [];
  const walSizeBefore = getFileSizeKb(localDbWalPath);

  // A. Sequential Writes (100 tx)
  const tSeqStart = performance.now();
  for (let i = 0; i < 100; i++) {
    const txId = `${RUN_ID}_LOC_SEQ_${i}`;
    const amount = Number((Math.random() * 25 + 0.5).toFixed(3));
    const subtotal = Number((amount / 1.1).toFixed(3));
    const vat = Number((amount - subtotal).toFixed(3));
    const now = new Date().toISOString();

    const t0 = performance.now();
    await localClient.execute({
      sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
            VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, 'CASH', 'COMPLETED', 'PENDING', ?)`,
      args: [txId, `INV-${txId}`, subtotal, vat, vat, amount, amount, now]
    });
    const t1 = performance.now();
    localLatencies.push(t1 - t0);
  }
  const tSeqDuration = performance.now() - tSeqStart;

  // B. High-Concurrency Concurrent Writes (5 batches of 20 concurrent tx = 100 tx)
  const tConcStart = performance.now();
  for (let b = 0; b < 5; b++) {
    const promises = Array.from({ length: 20 }, (_, idx) => {
      const i = b * 20 + idx;
      const txId = `${RUN_ID}_LOC_CONC_${i}`;
      const amount = Number((Math.random() * 25 + 0.5).toFixed(3));
      const subtotal = Number((amount / 1.1).toFixed(3));
      const vat = Number((amount - subtotal).toFixed(3));
      const now = new Date().toISOString();

      const t0 = performance.now();
      return localClient.execute({
        sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
              VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, 'CASH', 'COMPLETED', 'PENDING', ?)`,
        args: [txId, `INV-${txId}`, subtotal, vat, vat, amount, amount, now]
      }).then(() => {
        localLatencies.push(performance.now() - t0);
      });
    });
    await Promise.all(promises);
  }
  const tConcDuration = performance.now() - tConcStart;
  const walSizeAfterWrites = getFileSizeKb(localDbWalPath);

  // C. Measure WAL Checkpoint Latency
  const tCheckpointStart = performance.now();
  const cpPassive = await localClient.execute(`PRAGMA wal_checkpoint(PASSIVE);`);
  const tCheckpointPassive = performance.now() - tCheckpointStart;

  const tTruncateStart = performance.now();
  const cpTruncate = await localClient.execute(`PRAGMA wal_checkpoint(TRUNCATE);`);
  const tCheckpointTruncate = performance.now() - tTruncateStart;
  const walSizeAfterTruncate = getFileSizeKb(localDbWalPath);

  const stage1Stats = calcStats(localLatencies);
  benchmarkResults.stage1 = {
    totalWrites: 200,
    seqDurationMs: tSeqDuration,
    concDurationMs: tConcDuration,
    overallThroughputTps: (200 / ((tSeqDuration + tConcDuration) / 1000)).toFixed(1),
    latencies: stage1Stats,
    wal: {
      sizeBeforeKb: walSizeBefore,
      sizeAfterWritesKb: walSizeAfterWrites,
      sizeAfterTruncateKb: walSizeAfterTruncate,
      passiveDurationMs: tCheckpointPassive.toFixed(2),
      truncateDurationMs: tCheckpointTruncate.toFixed(2)
    }
  };

  console.log(`  -> 200 Local writes completed in ${(tSeqDuration + tConcDuration).toFixed(1)}ms (${benchmarkResults.stage1.overallThroughputTps} ops/sec)`);
  console.log(`  -> Latency: P50=${stage1Stats.p50.toFixed(2)}ms | P95=${stage1Stats.p95.toFixed(2)}ms | P99=${stage1Stats.p99.toFixed(2)}ms | Min=${stage1Stats.min.toFixed(2)}ms | Max=${stage1Stats.max.toFixed(2)}ms`);
  console.log(`  -> WAL Checkpoint: Passive=${tCheckpointPassive.toFixed(2)}ms | Truncate=${tCheckpointTruncate.toFixed(2)}ms | WAL: ${walSizeBefore}KB -> ${walSizeAfterWrites}KB -> ${walSizeAfterTruncate}KB`);

  // ────────────────────────────────────────────────────────────────────
  // STAGE 2: OUTBOX BATCH PACKAGING & SERIALIZATION LATENCY
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n[STAGE 2/6] 📦 Outbox Event Packaging & Serialization Speed...`);
  const packagingLatencies = [];

  for (let batchSize of [25, 50, 100]) {
    const t0 = performance.now();
    const pending = await localClient.execute({
      sql: `SELECT id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, createdAt
            FROM Sale WHERE syncStatus = 'PENDING' AND id LIKE '${RUN_ID}%'
            LIMIT ?`,
      args: [batchSize]
    });
    const serialized = JSON.stringify(pending.rows);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    const t1 = performance.now();
    const duration = t1 - t0;
    packagingLatencies.push({ batchSize, duration, byteLength, rowsReturned: pending.rows.length });
    console.log(`  -> Batch ${batchSize} records: ${duration.toFixed(2)}ms (${(byteLength / 1024).toFixed(2)} KB JSON payload)`);
  }
  benchmarkResults.stage2 = packagingLatencies;

  // ────────────────────────────────────────────────────────────────────
  // STAGE 3: TURSO CLOUD INGESTION & WAN ROUND-TRIP LATENCY
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n[STAGE 3/6] ☁️ Turso Cloud WAN Ingestion & Batch Ingestion Speed...`);
  const cloudBatchLatencies = [];
  
  // Test different batch sizes into Turso Cloud
  const batchSizes = [10, 25, 50];
  for (const bsize of batchSizes) {
    const statements = [];
    for (let i = 0; i < bsize; i++) {
      const txId = `${RUN_ID}_CLOUD_B${bsize}_${i}`;
      const amount = Number((Math.random() * 30 + 1).toFixed(3));
      const subtotal = Number((amount / 1.1).toFixed(3));
      const vat = Number((amount - subtotal).toFixed(3));
      const now = new Date().toISOString();
      statements.push({
        sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
              VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, 'CASH', 'COMPLETED', 'SYNCED', ?)
              ON CONFLICT(id) DO UPDATE SET syncStatus = 'SYNCED', total = excluded.total`,
        args: [txId, `INV-${txId}`, subtotal, vat, vat, amount, amount, now]
      });
    }

    const t0 = performance.now();
    await cloudClient.batch(statements, 'write');
    const t1 = performance.now();
    const duration = t1 - t0;
    const perItemLatency = duration / bsize;
    cloudBatchLatencies.push({ batchSize: bsize, totalDurationMs: duration, perItemLatencyMs: perItemLatency });
    console.log(`  -> Batch size ${bsize}: ${duration.toFixed(2)}ms total (${perItemLatency.toFixed(2)}ms / tx, ${(bsize / (duration / 1000)).toFixed(1)} cloud tx/sec)`);
  }

  // Multi-Batch Concurrent Ingestion (3 parallel batches of 25 tx = 75 tx)
  console.log(`  ⚡ Multi-stream parallel cloud sync (3 concurrent batches of 25 transactions)...`);
  const tMultiStart = performance.now();
  const multiPromises = [0, 1, 2].map(streamIdx => {
    const stmts = [];
    for (let i = 0; i < 25; i++) {
      const txId = `${RUN_ID}_CLOUD_STREAM_${streamIdx}_${i}`;
      const amount = Number((Math.random() * 20 + 2).toFixed(3));
      const subtotal = Number((amount / 1.1).toFixed(3));
      const vat = Number((amount - subtotal).toFixed(3));
      const now = new Date().toISOString();
      stmts.push({
        sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
              VALUES (?, 'tenant_askar_01', ?, ?, ?, ?, ?, ?, 'CARD', 'COMPLETED', 'SYNCED', ?)
              ON CONFLICT(id) DO UPDATE SET syncStatus = 'SYNCED'`,
        args: [txId, `INV-${txId}`, subtotal, vat, vat, amount, amount, now]
      });
    }
    return cloudClient.batch(stmts, 'write');
  });

  await Promise.all(multiPromises);
  const tMultiDuration = performance.now() - tMultiStart;
  console.log(`  -> 75 Concurrent cloud writes finished in ${tMultiDuration.toFixed(2)}ms (${(75 / (tMultiDuration / 1000)).toFixed(1)} cloud tx/sec)`);

  benchmarkResults.stage3 = {
    batchSizes: cloudBatchLatencies,
    concurrentStream: {
      streams: 3,
      txPerStream: 25,
      totalTx: 75,
      durationMs: tMultiDuration,
      effectiveTps: (75 / (tMultiDuration / 1000)).toFixed(1)
    }
  };

  // ────────────────────────────────────────────────────────────────────
  // STAGE 4: CRDT IDEMPOTENCY & DEDUPLICATION LATENCY (RE-SYNC SIMULATION)
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n[STAGE 4/6] 🔄 CRDT Conflict Resolution & Duplicate Re-sync Test...`);
  // Re-sync identical 50 transactions to simulate network ACK packet loss & client retry
  const reSyncStatements = [];
  for (let i = 0; i < 50; i++) {
    const txId = `${RUN_ID}_CLOUD_B50_${i}`;
    reSyncStatements.push({
      sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
            VALUES (?, 'tenant_askar_01', ?, 90.909, 9.090, 9.090, 99.999, 99.999, 'CASH', 'COMPLETED', 'SYNCED', ?)
            ON CONFLICT(id) DO UPDATE SET syncStatus = 'SYNCED', total = excluded.total`,
      args: [txId, `INV-${txId}`, new Date().toISOString()]
    });
  }

  const tDedupStart = performance.now();
  await cloudClient.batch(reSyncStatements, 'write');
  const tDedupDuration = performance.now() - tDedupStart;

  // Verify row count did not double
  const countRes = await cloudClient.execute({
    sql: `SELECT count(*) as cnt FROM Sale WHERE id LIKE '${RUN_ID}_CLOUD_B50_%'`,
    args: []
  });
  const actualCount = countRes.rows[0].cnt;
  const isIdempotent = actualCount === 50;

  benchmarkResults.stage4 = {
    dedupDurationMs: tDedupDuration,
    perItemDedupMs: tDedupDuration / 50,
    expectedCount: 50,
    actualCount,
    isIdempotent
  };

  console.log(`  -> 50 Duplicated transactions upserted in ${tDedupDuration.toFixed(2)}ms (${(tDedupDuration / 50).toFixed(2)}ms / dedup)`);
  console.log(`  -> Row conservation check: ${actualCount === 50 ? '✅ PASSED (Exact 50 rows, zero duplicate inflation)' : '❌ FAILED'}`);

  // ────────────────────────────────────────────────────────────────────
  // STAGE 5: BIDIRECTIONAL DELTA SYNC (CLOUD -> LOCAL SQLITE)
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n[STAGE 5/6] 📥 Bidirectional Delta Pull (Cloud -> Local SQLite)...`);
  const tPullStart = performance.now();
  const cloudDelta = await cloudClient.execute({
    sql: `SELECT * FROM Sale WHERE id LIKE '${RUN_ID}_CLOUD_%' ORDER BY createdAt DESC`,
    args: []
  });
  const tPullDuration = performance.now() - tPullStart;

  const tLocalApplyStart = performance.now();
  const localUpsertStmts = (cloudDelta.rows || []).map(r => ({
    sql: `INSERT INTO Sale (id, tenantId, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, status, syncStatus, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?)
          ON CONFLICT(id) DO UPDATE SET syncStatus = 'SYNCED'`,
    args: [r.id, r.tenantId, r.invoiceNo, r.subtotal, r.vatTotal || 0, r.totalVat || 0, r.total, r.totalAmount || r.total, r.paymentType, r.status, r.createdAt]
  }));
  await localClient.batch(localUpsertStmts, 'write');
  const tLocalApplyDuration = performance.now() - tLocalApplyStart;

  benchmarkResults.stage5 = {
    pulledRows: cloudDelta.rows.length,
    pullWanLatencyMs: tPullDuration,
    localApplyLatencyMs: tLocalApplyDuration,
    totalDeltaCycleMs: tPullDuration + tLocalApplyDuration
  };

  console.log(`  -> Pulled ${cloudDelta.rows.length} delta rows from Cloud in ${tPullDuration.toFixed(2)}ms`);
  console.log(`  -> Applied & upserted into local SQLite in ${tLocalApplyDuration.toFixed(2)}ms`);
  console.log(`  -> Total cloud-to-local synchronization round-trip: ${(tPullDuration + tLocalApplyDuration).toFixed(2)}ms`);

  // ────────────────────────────────────────────────────────────────────
  // STAGE 6: STRICT FINANCIAL ZERO-DRIFT INVARIANT CHECK & TEARDOWN
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n[STAGE 6/6] ⚖️ Strict Financial Invariant & Zero-Drift Verification...`);
  const [localSumRes, cloudSumRes] = await Promise.all([
    localClient.execute(`SELECT count(*) as cnt, round(coalesce(sum(total), 0), 3) as totalSum FROM Sale WHERE id LIKE '${RUN_ID}_CLOUD_%'`),
    cloudClient.execute(`SELECT count(*) as cnt, round(coalesce(sum(total), 0), 3) as totalSum FROM Sale WHERE id LIKE '${RUN_ID}_CLOUD_%'`)
  ]);

  const localCnt = localSumRes.rows[0].cnt;
  const cloudCnt = cloudSumRes.rows[0].cnt;
  const localSum = Number(localSumRes.rows[0].totalSum);
  const cloudSum = Number(cloudSumRes.rows[0].totalSum);
  const drift = Math.abs(localSum - cloudSum);

  console.log(`  -> Local DB:  ${localCnt} records | Total = BD ${localSum.toFixed(3)}`);
  console.log(`  -> Cloud DB:  ${cloudCnt} records | Total = BD ${cloudSum.toFixed(3)}`);
  console.log(`  -> Discrepancy: BD ${drift.toFixed(3)} (${drift === 0 ? '✅ 0.000 FILS ZERO DRIFT' : '❌ DRIFT DETECTED'})`);

  benchmarkResults.stage6 = {
    localCount: localCnt,
    cloudCount: cloudCnt,
    localSum,
    cloudSum,
    drift,
    zeroDriftPassed: drift === 0 && localCnt === cloudCnt
  };

  // ────────────────────────────────────────────────────────────────────
  // TEARDOWN: CLEAN UP BENCHMARK ARTIFACTS
  // ────────────────────────────────────────────────────────────────────
  console.log(`\n🧹 Cleaning up benchmark temporary records (${RUN_ID})...`);
  const tCleanStart = performance.now();
  await Promise.all([
    localClient.execute(`DELETE FROM Sale WHERE id LIKE '${RUN_ID}%'`),
    cloudClient.execute(`DELETE FROM Sale WHERE id LIKE '${RUN_ID}%'`)
  ]);
  await localClient.execute(`PRAGMA wal_checkpoint(TRUNCATE);`);
  const tCleanDuration = performance.now() - tCleanStart;
  console.log(`  -> Teardown complete in ${tCleanDuration.toFixed(2)}ms. Database restored to pristine state.\n`);

  benchmarkResults.teardownDurationMs = tCleanDuration;
  return benchmarkResults;
}

runBenchmark().then(res => {
  console.log('✅ BENCHMARK COMPLETE. Summary JSON:');
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}).catch(err => {
  console.error('❌ Benchmark error:', err);
  process.exit(1);
});
