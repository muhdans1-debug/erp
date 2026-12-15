import assert from 'assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { pathToFileURL, fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POS_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(POS_ROOT, '..');

const BASE_URL = (process.env.AUDIT_BASE_URL || 'http://127.0.0.1:3098').replace(/\/$/, '');
const DEV_SECRET = process.env.DEV_SECRET || '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06';

if (BASE_URL.includes('192.168.8.45')) {
  throw new Error('SAFETY ABORT: all_endpoints_sweep.mjs must never target real Store #1 (192.168.8.45)!');
}

function extractPosRoutes() {
  const files = [
    path.join(POS_ROOT, 'server.js'),
    ...fs.readdirSync(path.join(POS_ROOT, 'routes'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(POS_ROOT, 'routes', f))
  ];
  const discovered = [];
  const seen = new Set();

  const methodRegex = /(?:fastify|app)\.(get|post|put|delete|patch|all)\(\s*(['"`])([^'"`]+)\2/g;
  const routeObjRegex = /(?:fastify|app)\.route\(\s*\{[\s\S]*?method\s*:\s*(['"`])([A-Za-z]+)\1[\s\S]*?url\s*:\s*(['"`])([^'"`]+)\3/g;

  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = methodRegex.exec(src)) !== null) {
      const method = m[1].toUpperCase() === 'ALL' ? 'GET' : m[1].toUpperCase();
      const routePath = m[3];
      const key = `${method} ${routePath}`;
      if (!seen.has(key)) {
        seen.add(key);
        discovered.push({ method, path: routePath, source: rel });
      }
    }
    while ((m = routeObjRegex.exec(src)) !== null) {
      const method = m[2].toUpperCase();
      const routePath = m[4];
      const key = `${method} ${routePath}`;
      if (!seen.has(key)) {
        seen.add(key);
        discovered.push({ method, path: routePath, source: rel });
      }
    }
  }
  return discovered;
}

function extractHonoRoutesFromFile(filePath, prefixes = ['']) {
  const src = fs.readFileSync(filePath, 'utf8');
  const discovered = [];
  const regex = /\b(?:app|\w+Router)\.(get|post|put|delete|patch|all)\(\s*(['"`])([^'"`]+)\2/g;
  let m;
  while ((m = regex.exec(src)) !== null) {
    const method = m[1].toUpperCase() === 'ALL' ? 'GET' : m[1].toUpperCase();
    const rawPath = m[3];
    for (const prefix of prefixes) {
      const joined = (prefix + rawPath).replace(/\/{2,}/g, '/') || '/';
      discovered.push({ method, path: joined, source: path.basename(filePath) });
    }
  }
  return discovered;
}

function extractEdgeRoutes() {
  const edgeIndex = path.join(REPO_ROOT, 'askar-edge-api', 'src', 'index.ts');
  const indexSrc = fs.readFileSync(edgeIndex, 'utf8');
  const mountMap = new Map();
  const mountRegex = /app\.route\(\s*(['"`])([^'"`]+)\1\s*,\s*(\w+)\s*\)/g;
  let m;
  while ((m = mountRegex.exec(indexSrc)) !== null) {
    const prefix = m[2] === '/' ? '' : m[2];
    const routerVar = m[3];
    if (!mountMap.has(routerVar)) mountMap.set(routerVar, []);
    mountMap.get(routerVar).push(prefix);
  }

  const varToFile = {
    salesRouter: 'sales.ts',
    productsRouter: 'products.ts',
    khataRouter: 'khata.ts',
    shiftsRouter: 'shifts.ts',
    reportsRouter: 'reports.ts',
    storesRouter: 'stores.ts',
    procurementRouter: 'procurement.ts',
    hardwareRouter: 'hardware.ts',
    resilienceRouter: 'resilience.ts',
    imagesRouter: 'images.ts',
    whatsappRouter: 'whatsapp.ts'
  };

  const routes = [];
  const seen = new Set();
  for (const r of extractHonoRoutesFromFile(edgeIndex, [''])) {
    const k = `${r.method} ${r.path}`;
    if (!seen.has(k)) {
      seen.add(k);
      routes.push(r);
    }
  }
  for (const [routerVar, file] of Object.entries(varToFile)) {
    const prefixes = mountMap.get(routerVar) || ['/api'];
    const full = path.join(REPO_ROOT, 'askar-edge-api', 'src', 'routes', file);
    if (!fs.existsSync(full)) continue;
    for (const r of extractHonoRoutesFromFile(full, prefixes)) {
      // Only take primary /api mount + index direct mounts to avoid over-counting aliases while still sweeping them
      const k = `${r.method} ${r.path}`;
      if (!seen.has(k)) {
        seen.add(k);
        routes.push(r);
      }
    }
  }
  return routes;
}

function extractControlRoutes() {
  const ctrlIndex = path.join(REPO_ROOT, 'askar-control-api', 'src', 'index.ts');
  const seen = new Set();
  const list = [];
  for (const r of extractHonoRoutesFromFile(ctrlIndex, [''])) {
    const k = `${r.method} ${r.path}`;
    if (!seen.has(k)) {
      seen.add(k);
      list.push(r);
    }
  }
  return list;
}

function substituteParams(routePath, ctx, isMutation = false) {
  if (routePath === '*') return '/api/nonexistent_wildcard_probe';
  let resolved = routePath.replace(/\*/g, 'probe.png');
  resolved = resolved.replace(/:([A-Za-z0-9_]+)/g, (_, param) => {
    const p = param.toLowerCase();
    if (isMutation) {
      // Safe non-destructive nonexistent IDs so DELETE/PUT/POST validation tests don't wipe sandbox rows
      if (p.includes('uid') || p.includes('tag')) return 'NONEXISTENT_TAG_999';
      if (p.includes('store')) return 'store_nonexistent_audit';
      return 'nonexistent_audit_id';
    }
    if (p.includes('customer') || p === 'custid') return ctx.customerId || 'nonexistent_cust';
    if (p.includes('mess') || p.includes('group')) return ctx.messId || 'nonexistent_mess';
    if (p.includes('uid') || p.includes('tag')) return ctx.cardUid || 'DEADBEAF0001';
    if (p.includes('barcode')) return ctx.barcode || '6084012463873';
    if (p.includes('invoice')) return ctx.invoiceNo || 'INV-NONEXISTENT-1';
    if (p.includes('product')) return ctx.productId || 'nonexistent_prod';
    if (p.includes('shift')) return ctx.shiftId || 'nonexistent_shift';
    if (p.includes('store')) return 'store_sss';
    if (p.includes('filename') || p.includes('file') || p.includes('key')) return 'nonexistent_probe.txt';
    if (p.includes('provider')) return 'whatsapp';
    if (p === 'id') {
      if (routePath.includes('/customer') || routePath.includes('/khata') || routePath.includes('/tab/')) {
        return ctx.customerId || 'nonexistent_cust';
      }
      if (routePath.includes('/mess')) return ctx.messId || 'nonexistent_mess';
      if (routePath.includes('/product')) return ctx.productId || 'nonexistent_prod';
      if (routePath.includes('/sale')) return ctx.saleId || 'nonexistent_sale';
      if (routePath.includes('/shift')) return ctx.shiftId || 'nonexistent_shift';
      return 'nonexistent_id';
    }
    return 'audit_probe';
  });
  return resolved;
}

const UNSAFE_SIDE_EFFECT_PATTERNS = [
  /kill-switch/i,
  /restore/i,
  /restart/i,
  /wipe/i,
  /purge/i,
  /shutdown/i,
  /factory-reset/i,
  /panic-revoke/i,
  /emergency/i,
  /whatsapp.*send/i,
  /whatsapp\/batch/i,
  /owner-report.*send/i,
  /payday-batch/i,
  /sync\/trigger/i,
  /sync\/push/i,
  /sync\/pull/i,
  /cloud-sync/i,
  /quarantine/i,
  /provision/i,
  /seed-catalog/i,
  /ingest-key\/rotate/i,
  /webhook\/tap/i,
  /webhook\/benefit/i,
  /chaos/i,
  /update\/apply/i,
  /upgrade/i,
  /deploy/i
];

function isSideEffectGuardOnly(routePath) {
  return UNSAFE_SIDE_EFFECT_PATTERNS.some((rx) => rx.test(routePath));
}

async function sweepPosMvp() {
  const routes = extractPosRoutes();
  assert.ok(routes.length >= 300, `Expected >= 300 pos-mvp routes, found ${routes.length}`);

  // Fetch sample IDs from live sandbox for realistic GET probes
  const ctx = {};
  try {
    const [custs, prods] = await Promise.all([
      fetch(`${BASE_URL}/api/customers`).then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetch(`${BASE_URL}/api/products`).then((r) => (r.ok ? r.json() : [])).catch(() => [])
    ]);
    const custList = Array.isArray(custs) ? custs : (custs.customers || []);
    const prodList = Array.isArray(prods) ? prods : (prods.products || []);
    if (custList[0]) ctx.customerId = custList[0].id;
    const cardHolder = custList.find((c) => c.cardUid || c.nfcCardId);
    if (cardHolder) ctx.cardUid = String(cardHolder.cardUid || cardHolder.nfcCardId).replace(/[:\-]/g, '');
    if (prodList[0]) {
      ctx.productId = prodList[0].id;
      ctx.barcode = prodList[0].barcode || '6084012463873';
    }
  } catch {}

  const failures = [];
  let tested = 0;

  for (const r of routes) {
    tested++;
    const isMutation = r.method !== 'GET';
    const urlPath = substituteParams(r.path, ctx, isMutation);
    const guardOnly = isSideEffectGuardOnly(r.path);

    // For SSE streams, use a quick AbortController so GET stream doesn't hang forever
    const isStream = /\/stream\b|\/events\b|\/ws\b/i.test(r.path);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), isStream ? 400 : 4000);

    try {
      const headers = {};
      if (!guardOnly) {
        headers['x-manager-token'] = DEV_SECRET;
      }
      if (isMutation) {
        headers['Content-Type'] = 'application/json';
      }

      const res = await fetch(`${BASE_URL}${urlPath}`, {
        method: r.method,
        headers,
        body: isMutation ? JSON.stringify({}) : undefined,
        signal: controller.signal
      });
      // Drain small bodies or cancel stream immediately
      if (isStream) {
        res.body?.cancel?.().catch(() => {});
      } else {
        await res.arrayBuffer().catch(() => {});
      }

      if (res.status >= 500) {
        failures.push({
          surface: 'pos-mvp',
          method: r.method,
          route: r.path,
          probedUrl: urlPath,
          status: res.status,
          source: r.source
        });
      }
    } catch (err) {
      if (isStream && err.name === 'AbortError') {
        // Streaming endpoint kept connection open cleanly (< 500)
      } else {
        failures.push({
          surface: 'pos-mvp',
          method: r.method,
          route: r.path,
          probedUrl: urlPath,
          status: 'ERR',
          error: err.message,
          source: r.source
        });
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  return { surface: 'pos-mvp', discovered: routes.length, tested, failures };
}

async function bundleHonoWorkerWithLocalSqlite(entryTsPath, outMjsPath) {
  const esbuildPath = path.join(REPO_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js');
  const esbuild = await import(pathToFileURL(esbuildPath).href);
  const libsqlNodePkg = path.join(REPO_ROOT, 'pos-mvp', 'node_modules', '@libsql', 'client', 'lib-esm', 'sqlite3.js');
  const libsqlMod = await import(pathToFileURL(libsqlNodePkg).href);
  globalThis.__ASKAR_CREATE_CLIENT__ = libsqlMod.createClient;

  await esbuild.build({
    entryPoints: [entryTsPath],
    outfile: outMjsPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
    external: ['node:*'],
    plugins: [
      {
        name: 'alias-libsql-web-and-cf-workers',
        setup(build) {
          build.onResolve({ filter: /^@libsql\/client(?:\/web)?$/ }, () => ({
            path: 'libsql-sqlite3-shim',
            namespace: 'libsql-shim'
          }));
          build.onLoad({ filter: /.*/, namespace: 'libsql-shim' }, () => ({
            contents: 'export const createClient = globalThis.__ASKAR_CREATE_CLIENT__; export default { createClient: globalThis.__ASKAR_CREATE_CLIENT__ };',
            loader: 'js'
          }));
          build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: 'cloudflare-workers-shim',
            namespace: 'cf-shim'
          }));
          build.onLoad({ filter: /.*/, namespace: 'cf-shim' }, () => ({
            contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
            loader: 'js'
          }));
        }
      }
    ]
  });
}

async function sweepEdgeApi(tmpDir) {
  const routes = extractEdgeRoutes();
  assert.ok(routes.length >= 180, `Expected >= 180 askar-edge-api routes, found ${routes.length}`);

  const bundlePath = path.join(tmpDir, 'edge-bundle.mjs');
  const dbPath = path.join(tmpDir, 'edge-local.db');
  fs.copyFileSync(
    path.join(REPO_ROOT, 'backups-from-lenovo', 'backup_2026-12-10_16-51-58.db'),
    dbPath
  );

  await bundleHonoWorkerWithLocalSqlite(
    path.join(REPO_ROOT, 'askar-edge-api', 'src', 'index.ts'),
    bundlePath
  );

  const edgeMod = await import(pathToFileURL(bundlePath).href);
  const edgeApp = edgeMod.default;
  assert.ok(edgeApp && typeof edgeApp.request === 'function', 'Edge Hono app must expose .request()');

  const env = {
    TURSO_URL: `file:${dbPath}`,
    TURSO_AUTH_TOKEN: 'sandbox_dummy_token',
    DEFAULT_STORE_ID: 'store_askar_01',
    DEFAULT_TENANT_ID: 'tenant_askar_01',
    DEV_SECRET,
    MANAGER_SECRET: DEV_SECRET,
    POS_AUTH_SECRET: DEV_SECRET,
    DR_SYNC_SECRET: DEV_SECRET,
    BENEFIT_WEBHOOK_SECRET: 'sandbox_benefit_secret',
    PRODUCE_BUCKET: {
      get: async () => null,
      put: async () => ({}),
      head: async () => null
    },
    ENVIRONMENT: 'test'
  };

  const ctx = {
    customerId: 'nonexistent_cust',
    cardUid: 'DEADBEAF0001',
    barcode: '6084012463873'
  };

  const execCtx = { waitUntil: (p) => Promise.resolve(p).catch(() => {}), passThroughOnException: () => {} };

  const failures = [];
  let tested = 0;

  for (const r of routes) {
    tested++;
    const isMutation = r.method !== 'GET';
    const urlPath = substituteParams(r.path, ctx, isMutation);
    const guardOnly = isSideEffectGuardOnly(r.path);
    const isStream = /\/stream\b|\/events\b/i.test(r.path);
    if (isStream) continue;

    try {
      const headers = new Headers();
      if (!guardOnly) {
        headers.set('x-manager-token', DEV_SECRET);
      }
      if (isMutation) {
        headers.set('Content-Type', 'application/json');
      }

      const req = new Request(`https://edge.local${urlPath}`, {
        method: r.method,
        headers,
        body: isMutation ? JSON.stringify({}) : undefined
      });
      const res = await edgeApp.fetch(req, env, execCtx);
      await res.arrayBuffer().catch(() => {});

      if (res.status >= 500) {
        failures.push({
          surface: 'askar-edge-api',
          method: r.method,
          route: r.path,
          probedUrl: urlPath,
          status: res.status,
          source: r.source
        });
      }
    } catch (err) {
      failures.push({
        surface: 'askar-edge-api',
        method: r.method,
        route: r.path,
        probedUrl: urlPath,
        status: 'ERR',
        error: err.message,
        source: r.source
      });
    }
  }

  return { surface: 'askar-edge-api', discovered: routes.length, tested, failures };
}

async function sweepControlApi(tmpDir) {
  const routes = extractControlRoutes();
  assert.ok(routes.length >= 65, `Expected >= 65 askar-control-api routes, found ${routes.length}`);

  const bundlePath = path.join(tmpDir, 'control-bundle.mjs');
  const schemaOutPath = path.join(tmpDir, 'control-schema.mjs');
  const cryptoOutPath = path.join(tmpDir, 'control-crypto.mjs');
  const ctrlDbPath = path.join(tmpDir, 'control.db');

  await bundleHonoWorkerWithLocalSqlite(
    path.join(REPO_ROOT, 'askar-control-api', 'src', 'index.ts'),
    bundlePath
  );
  await bundleHonoWorkerWithLocalSqlite(
    path.join(REPO_ROOT, 'askar-control-api', 'src', 'schema.js'),
    schemaOutPath
  );
  await bundleHonoWorkerWithLocalSqlite(
    path.join(REPO_ROOT, 'askar-control-api', 'src', 'crypto.ts'),
    cryptoOutPath
  );

  const { CONTROL_SCHEMA_STATEMENTS } = await import(pathToFileURL(schemaOutPath).href);
  const { signFounderJwt } = await import(pathToFileURL(cryptoOutPath).href);
  const { createClient } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'pos-mvp', 'node_modules', '@libsql', 'client', 'lib-esm', 'sqlite3.js')).href
  );

  const ctrlDb = createClient({ url: `file:${ctrlDbPath}` });
  for (const sql of CONTROL_SCHEMA_STATEMENTS) {
    await ctrlDb.execute(sql);
  }
  await ctrlDb.execute("INSERT OR IGNORE INTO ControlStateConfig (key, value) VALUES ('founder_session_epoch', '1')");
  await ctrlDb.execute("INSERT OR IGNORE INTO ControlTenant (id, name, planTier, status) VALUES ('tenant_askar_01', 'Askar Retail', 'FOUNDER_FLAGSHIP', 'ACTIVE')");
  await ctrlDb.execute("INSERT OR IGNORE INTO ControlStore (id, tenantId, storeName, region, rolloutRing, licensed, healthStatus) VALUES ('store_askar_01', 'tenant_askar_01', 'Store #1', 'Bahrain', 'RING_3_PINNED_FLAGSHIP', 1, 'HEALTHY')");
  const ingestHash = crypto.createHash('sha256').update('sandbox_ingest_key_123').digest('hex');
  await ctrlDb.execute({
    sql: "INSERT OR IGNORE INTO ControlIngestKey (id, storeId, keyPrefix, keyHash, scopes, isActive) VALUES ('key_1', 'store_askar_01', 'sandbox_', ?, 'telemetry:write', 1)",
    args: [ingestHash]
  });

  const ctrlMod = await import(pathToFileURL(bundlePath).href);
  const ctrlApp = ctrlMod.default;
  assert.ok(ctrlApp && typeof ctrlApp.fetch === 'function', 'Control Worker must expose .fetch()');

  const jwtSecret = 'sandbox_control_jwt_secret_for_testing_2026';
  const founderToken = await signFounderJwt(
    { sub: 'founder@askar.test', role: 'FOUNDER', sessionEpoch: 1, mfaVerified: true },
    jwtSecret
  );

  const env = {
    CONTROL_TURSO_URL: `file:${ctrlDbPath}`,
    CONTROL_TURSO_AUTH_TOKEN: 'sandbox_dummy_token',
    CONTROL_JWT_SECRET: jwtSecret,
    CONTROL_FOUNDER_EMAIL: 'founder@askar.test',
    CONTROL_FOUNDER_PASS_HASH: 'unused',
    ENVIRONMENT: 'test'
  };

  const execCtx = { waitUntil: (p) => Promise.resolve(p).catch(() => {}), passThroughOnException: () => {} };
  const failures = [];
  const authBoundaryChecked = [];
  let tested = 0;

  for (const r of routes) {
    if (r.path === '/stream' || r.path === '/ingest/stream') continue;
    tested++;
    const isMutation = r.method !== 'GET';
    const urlPath = substituteParams(r.path, { storeId: 'store_askar_01' }, isMutation);
    const guardOnly = isSideEffectGuardOnly(r.path);

    try {
      // 1. Verify /control/* rejects unauthenticated callers with 401
      if (r.path.startsWith('/control/')) {
        const unauthRes = await ctrlApp.fetch(
          new Request(`https://control.local${urlPath}`, {
            method: r.method,
            headers: isMutation ? { 'Content-Type': 'application/json' } : {},
            body: isMutation ? JSON.stringify({}) : undefined
          }),
          env,
          execCtx
        );
        await unauthRes.arrayBuffer().catch(() => {});
        authBoundaryChecked.push({ route: r.path, status: unauthRes.status });
        if (unauthRes.status !== 401 && unauthRes.status !== 403) {
          failures.push({
            surface: 'askar-control-api-auth',
            method: r.method,
            route: r.path,
            probedUrl: urlPath,
            status: unauthRes.status,
            error: `Expected 401/403 without Founder JWT, got ${unauthRes.status}`
          });
        }
      }

      if (guardOnly) continue;

      const headers = new Headers();
      if (r.path.startsWith('/control/') || r.path.startsWith('/auth/')) {
        headers.set('Authorization', `Bearer ${founderToken}`);
      } else if (r.path.startsWith('/ingest/')) {
        headers.set('x-ingest-key', 'sandbox_ingest_key_123');
      }
      if (isMutation) {
        headers.set('Content-Type', 'application/json');
      }

      const res = await ctrlApp.fetch(
        new Request(`https://control.local${urlPath}`, {
          method: r.method,
          headers,
          body: isMutation ? JSON.stringify({}) : undefined
        }),
        env,
        execCtx
      );
      await res.arrayBuffer().catch(() => {});

      if (res.status >= 500) {
        failures.push({
          surface: 'askar-control-api',
          method: r.method,
          route: r.path,
          probedUrl: urlPath,
          status: res.status,
          source: r.source
        });
      }
    } catch (err) {
      failures.push({
        surface: 'askar-control-api',
        method: r.method,
        route: r.path,
        probedUrl: urlPath,
        status: 'ERR',
        error: err.message,
        source: r.source
      });
    }
  }

  return {
    surface: 'askar-control-api',
    discovered: routes.length,
    tested,
    authBoundaryCount: authBoundaryChecked.length,
    failures
  };
}

export async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-endpoint-sweep-'));
  try {
    console.log('\n================================================================');
    console.log('🌐 LAYER 4: ALL-ENDPOINT FULL CONTRACT & FUZZ SWEEPER');
    console.log('   POS Target:', BASE_URL);
    console.log('================================================================');

    const posRes = await sweepPosMvp();
    console.log(`  pos-mvp:           discovered=${posRes.discovered}, tested=${posRes.tested}, 5xx/err=${posRes.failures.length}`);
    for (const f of posRes.failures) {
      console.log(`    ❌ [pos-mvp] ${f.method} ${f.route} (${f.probedUrl}) -> ${f.status} ${f.error || ''} (${f.source || ''})`);
    }

    const edgeRes = await sweepEdgeApi(tmpDir);
    console.log(`  askar-edge-api:    discovered=${edgeRes.discovered}, tested=${edgeRes.tested}, 5xx/err=${edgeRes.failures.length}`);
    for (const f of edgeRes.failures) {
      console.log(`    ❌ [edge] ${f.method} ${f.route} (${f.probedUrl}) -> ${f.status} ${f.error || ''} (${f.source || ''})`);
    }

    const ctrlRes = await sweepControlApi(tmpDir);
    console.log(`  askar-control-api: discovered=${ctrlRes.discovered}, tested=${ctrlRes.tested}, authChecked=${ctrlRes.authBoundaryCount}, 5xx/err=${ctrlRes.failures.length}`);
    for (const f of ctrlRes.failures) {
      console.log(`    ❌ [control] ${f.method} ${f.route} (${f.probedUrl}) -> ${f.status} ${f.error || ''} (${f.source || ''})`);
    }

    const allFailures = [...posRes.failures, ...edgeRes.failures, ...ctrlRes.failures];
    if (allFailures.length > 0) {
      console.error('\n❌ ENDPOINT SWEEP FAILURES DETECTED:');
      for (const f of allFailures) {
        console.error(`  - [${f.surface}] ${f.method} ${f.route} (${f.probedUrl}) -> ${f.status} ${f.error || ''} (${f.source || ''})`);
      }
      assert.strictEqual(allFailures.length, 0, `${allFailures.length} endpoints failed with 5xx/error or auth leak`);
    }

    const totalRoutes = posRes.discovered + edgeRes.discovered + ctrlRes.discovered;
    const totalTested = posRes.tested + edgeRes.tested + ctrlRes.tested;
    console.log(`\n✅ ALL-ENDPOINT SWEEP PASSED: ${totalTested}/${totalRoutes} endpoints verified with 0 unhandled 5xx errors.\n`);
    return { posRes, edgeRes, ctrlRes };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  run()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Fatal endpoint sweep failure:', err);
      process.exit(1);
    });
}
