// ====================================================================
// ASKAR SUPERMARKET ERP - SINGLETON LIBSQL CLIENT & STORAGE ENGINE
// Replaces Prisma & Dev.db with a Single Unified Embedded Replica (local.db)
// ====================================================================

import { createClient } from '@libsql/client';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import https from 'https';
import { fileURLToPath } from 'url';

import { loadAskarEnv } from './utils/envLoader.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const dataDir = loadAskarEnv();

export const localDbPath = path.resolve(dataDir, 'local.db');

// Resolve cloud credentials
const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
const isValidTursoUrl = typeof url === 'string' && /^(libsql|https):\/\/.+/i.test(url.trim());

// Safe Initialization: Allow LibSQL and SQLite WAL engine to handle recovery natively without deleting local.db
// Compute file URL path cleanly (relative on same drive, absolute file:/// across drives)
let relPath = path.relative(process.cwd(), localDbPath).replace(/\\/g, '/');
if (!relPath) relPath = 'local.db';
if (!relPath.startsWith('.') && !relPath.startsWith('/') && !/^[A-Za-z]:\//.test(relPath)) {
  relPath = './' + relPath;
}
const localDbUrl = /^[A-Za-z]:\//.test(relPath) ? `file:///${relPath}` : `file:${relPath}`;

// 1. Initialize the Singleton LibSQL Client (Embedded Replica if valid credentials present & enabled, pure local SQLite by default)
let clientConfig = {
  url: localDbUrl,
  syncInterval: 0,
};

const isWellFormedJwt = typeof authToken === 'string' && authToken.split('.').length === 3;
if (isWellFormedJwt && isValidTursoUrl && process.env.ENABLE_TURSO_REPLICA === 'true' && process.env.DISABLE_EXTERNAL_SYNC !== 'true') {
  clientConfig.syncUrl = url.trim();
  clientConfig.authToken = authToken.trim();
  console.log("🔒 Database client initialized with Turso Cloud replica.");
} else {
  console.log("⚡ Database client running in high-performance standalone local SQLite mode (local.db).");
}

export const client = createClient(clientConfig);
const rawExecute = client.execute.bind(client);
const rawBatch = client.batch.bind(client);

function isTransientSqliteBusyError(err) {
  const msg = String(err?.message || '').toUpperCase();
  const code = String(err?.code || '').toUpperCase();
  const ext = String(err?.extendedCode || '').toUpperCase();
  return (
    code === 'SQLITE_BUSY' ||
    ext.startsWith('SQLITE_BUSY') ||
    msg.includes('SQLITE_BUSY') ||
    msg.includes('DATABASE IS LOCKED') ||
    msg.includes('CANNOT COMMIT TRANSACTION - SQL STATEMENTS IN PROGRESS')
  );
}

async function withBusyRetry(fn, maxAttempts = 12) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientSqliteBusyError(err) || attempt === maxAttempts - 1) {
        throw err;
      }
      const delayMs = Math.min(250, 15 * Math.pow(1.4, attempt)) + Math.floor(Math.random() * 15);
      await new Promise((res) => setTimeout(res, delayMs));
    }
  }
}

let txMutexChain = Promise.resolve();
const acquireTxLock = () => {
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const prev = txMutexChain;
  txMutexChain = prev.then(() => next, () => next);
  return prev.then(() => {
    let released = false;
    return () => {
      if (!released) {
        released = true;
        release();
      }
    };
  });
};

const activeDbOps = new Set();
let opSeq = 0;
function trackOp(label, fn) {
  const key = `${++opSeq}:${label}`;
  activeDbOps.add(key);
  return fn().finally(() => activeDbOps.delete(key));
}

client.execute = (stmtOrSql, args) => {
  const s = (typeof stmtOrSql === 'string' ? stmtOrSql : stmtOrSql?.sql || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return withBusyRetry(() => trackOp(`EXEC:${s}`, () => rawExecute(stmtOrSql, args)));
};
client.batch = async (stmts, mode) => {
  const release = await acquireTxLock();
  try {
    return await withBusyRetry(() => trackOp(`BATCH:${stmts?.length}`, () => rawBatch(stmts, mode)));
  } finally {
    release();
  }
};

// Apply SQLite turbo pragmas sequentially; keep busy_timeout short (25ms) so native libsql
// never freezes the single-threaded Node.js event loop while waiting on another connection.
(async () => {
  const pragmas = [
    'PRAGMA busy_timeout = 25;',
    'PRAGMA journal_mode = WAL;',
    'PRAGMA synchronous = NORMAL;',
    'PRAGMA mmap_size = 268435456;',
    'PRAGMA cache_size = -64000;',
    'PRAGMA temp_store = MEMORY;'
  ];
  for (const sql of pragmas) {
    await rawExecute(sql).catch(() => {});
  }
})();

/**
 * Shared single-source SQL expression for deposit-isolated Khata debt calculation.
 * Card security deposits and cash advances are strictly excluded.
 * Voided charges are offset by their matching VOID_REVERSAL (-amount) entry,
 * so excluding VOIDED/VOIDED-* while keeping VOID_REVERSAL would double-subtract.
 */
export function isolatedKhataSumExpr(alias = 'kl') {
  const p = alias ? `${alias}.` : '';
  return `ROUND(COALESCE(SUM(
    CASE
      WHEN ${p}type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND', 'CARD_DEPOSIT_VOID')
           AND COALESCE(${p}subledger_type, 'PERSONAL') NOT IN ('DEPOSIT', 'DEPOSIT_DEFERRED', 'CASH_ADVANCE')
      THEN ${p}amount
      ELSE 0
    END
  ), 0), 3)`;
}

const tursoHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 10,
  maxFreeSockets: 4
});

/**
 * Resilient HTTPS fetch adapter for LibSQL client on Windows.
 * Explicitly provides SNI (servername) and HTTP keep-alive pooling to prevent
 * AWS ALB/Turso TLS handshake resets and Windows ephemeral port exhaustion.
 */
export async function resilientHttpsFetch(input, init = {}) {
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
  if (init.headers) {
    headers = { ...headers, ...init.headers };
  }
  let body = init.body;
  if (body === undefined && input && typeof input.text === 'function') {
    body = await input.text();
  }

  let bodyBuffer = null;
  if (body !== undefined && body !== null) {
    bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    headers['content-length'] = Buffer.byteLength(bodyBuffer);
  }

  const maxRetries = 3;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const req = https.request({
          hostname: u.hostname,
          port: u.port || 443,
          path: u.pathname + u.search,
          method,
          agent: tursoHttpsAgent,
          servername: u.hostname,
          headers: {
            ...headers,
            'host': u.hostname,
            'user-agent': '@libsql/client-resilient'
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

        req.on('timeout', () => {
          req.destroy(new Error('HTTPS request timed out after 30s'));
        });
        req.on('error', reject);

        if (bodyBuffer) {
          req.write(bodyBuffer);
        }
        req.end();
      });

      return response;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 200 * attempt));
      }
    }
  }

  throw lastErr;
}

// 2. Direct Cloud Client for background non-blocking mirroring & cloud health
export let tursoCloudClient = null;
export function reinitializeTursoCloudClient() {
  if (
    process.env.DISABLE_TURSO_CLOUD === 'true' ||
    process.env.DISABLE_EXTERNAL_SYNC === 'true'
  ) {
    tursoCloudClient = null;
    return null;
  }
  const activeUrl = (process.env.TURSO_DATABASE_URL || '').trim();
  const activeToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
  const validUrl = activeUrl.startsWith('libsql://') || activeUrl.startsWith('https://');
  const validJwt = activeToken.split('.').length === 3;
  if (!validUrl || !validJwt) {
    tursoCloudClient = null;
    return null;
  }
  try {
    const cloudHttpsUrl = activeUrl.replace(/^libsql:\/\//i, 'https://');
    tursoCloudClient = createClient({
      url: cloudHttpsUrl,
      authToken: activeToken,
      fetch: resilientHttpsFetch
    });
    console.log("☁️ [Turso] Direct Cloud client initialized with resilient HTTPS SNI adapter.");
    return tursoCloudClient;
  } catch (cloudErr) {
    console.warn("⚠️ [Turso] Could not initialize direct cloud client:", cloudErr.message);
    return null;
  }
}
reinitializeTursoCloudClient();

const IDENTIFIER_REGEX = /^[a-zA-Z0-9_]+$/;
function validateIdentifier(ident) {
  if (typeof ident !== 'string' || !IDENTIFIER_REGEX.test(ident)) {
    throw new Error(`Invalid SQL identifier: ${ident}`);
  }
  return ident;
}

function formatArg(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'object') return JSON.stringify(val);
  return val;
}

function createChainablePromise(fn) {
  const p = fn();
  p.first = async () => {
    const rows = await p;
    return (rows && rows.length > 0) ? rows[0] : null;
  };
  return p;
}

/**
 * Strict Parameterized ORM Helper
 * Guarantees that ALL values are safely isolated in the LibSQL engine args array
 * and never concatenated into raw SQL strings.
 */
export const orm = {
  /**
   * SECURE SELECT
   * Generates: SELECT * FROM table WHERE col1 = ? AND col2 = ?
   */
  where: async (table, conditions = {}) => {
    validateIdentifier(table);
    const keys = Object.keys(conditions).filter(k => conditions[k] !== undefined);
    const args = [];

    const whereClauses = keys.map((key) => {
      validateIdentifier(key);
      args.push(formatArg(conditions[key])); // Push actual value into secure args array
      return `"${key}" = ?`;                 // Use strict placeholder
    });

    const sql = whereClauses.length > 0
      ? `SELECT * FROM "${table}" WHERE ${whereClauses.join(' AND ')}`
      : `SELECT * FROM "${table}"`;

    const result = await client.execute({ sql, args });
    return result.rows || [];
  },

  /**
   * SECURE INSERT
   * Generates: INSERT INTO table (col1, col2) VALUES (?, ?)
   */
  insert: async (table, data) => {
    validateIdentifier(table);
    const keys = Object.keys(data).filter(k => data[k] !== undefined);
    const args = [];
    const cols = keys.map(k => {
      validateIdentifier(k);
      args.push(formatArg(data[k]));
      return `"${k}"`;
    });
    const placeholders = keys.map(() => '?').join(', ');

    const sql = `INSERT INTO "${table}" (${cols.join(', ')}) VALUES (${placeholders})`;

    const result = await client.execute({ sql, args });
    return result;
  },

  /**
   * SECURE UPDATE
   * Generates: UPDATE table SET col1 = ?, col2 = ? WHERE id = ?
   */
  update: async (table, id, data) => {
    validateIdentifier(table);
    const keys = Object.keys(data).filter(k => data[k] !== undefined);
    const args = [];

    const setClauses = keys.map((key) => {
      validateIdentifier(key);
      args.push(formatArg(data[key]));
      return `"${key}" = ?`;
    });

    // Add the ID for the WHERE clause at the end of the args array
    args.push(formatArg(id));

    const sql = `UPDATE "${table}" SET ${setClauses.join(', ')} WHERE id = ?`;

    const result = await client.execute({ sql, args });
    return result;
  }
};

// Model query builder for seamless backward compatibility without Prisma
function createModelHelper(clientInstance, tableName) {
  validateIdentifier(tableName);
  return {
    all() {
      return createChainablePromise(async () => {
        const res = await clientInstance.execute(`SELECT * FROM "${tableName}"`);
        const rows = res.rows || [];
        rows.first = () => (rows.length > 0 ? rows[0] : null);
        return rows;
      });
    },
    async first() {
      const res = await clientInstance.execute(`SELECT * FROM "${tableName}" LIMIT 1`);
      return (res.rows && res.rows.length > 0) ? res.rows[0] : null;
    },
    where(conditions = {}) {
      return {
        all() {
          return createChainablePromise(async () => {
            const keys = Object.keys(conditions).filter(k => conditions[k] !== undefined);
            if (keys.length === 0) {
              const res = await clientInstance.execute(`SELECT * FROM "${tableName}"`);
              const rows = res.rows || [];
              rows.first = () => (rows.length > 0 ? rows[0] : null);
              return rows;
            }
            const args = [];
            const whereClause = keys.map(k => {
              validateIdentifier(k);
              args.push(formatArg(conditions[k]));
              return `"${k}" = ?`;
            }).join(' AND ');
            const res = await clientInstance.execute({
              sql: `SELECT * FROM "${tableName}" WHERE ${whereClause}`,
              args
            });
            const rows = res.rows || [];
            rows.first = () => (rows.length > 0 ? rows[0] : null);
            return rows;
          });
        },
        async first() {
          const keys = Object.keys(conditions).filter(k => conditions[k] !== undefined);
          if (keys.length === 0) {
            const res = await clientInstance.execute(`SELECT * FROM "${tableName}" LIMIT 1`);
            return (res.rows && res.rows.length > 0) ? res.rows[0] : null;
          }
          const args = [];
          const whereClause = keys.map(k => {
            validateIdentifier(k);
            args.push(formatArg(conditions[k]));
            return `"${k}" = ?`;
          }).join(' AND ');
          const res = await clientInstance.execute({
            sql: `SELECT * FROM "${tableName}" WHERE ${whereClause} LIMIT 1`,
            args
          });
          return (res.rows && res.rows.length > 0) ? res.rows[0] : null;
        },
        async update(data) {
          const setKeys = Object.keys(data).filter(k => data[k] !== undefined);
          if (setKeys.length === 0) return { rowsAffected: 0 };
          const args = [];
          const setClause = setKeys.map(k => {
            validateIdentifier(k);
            args.push(formatArg(data[k]));
            return `"${k}" = ?`;
          }).join(', ');
          const condKeys = Object.keys(conditions).filter(k => conditions[k] !== undefined);
          const whereClause = condKeys.length > 0
            ? condKeys.map(k => {
              validateIdentifier(k);
              args.push(formatArg(conditions[k]));
              return `"${k}" = ?`;
            }).join(' AND ')
            : '1=1';
          return await clientInstance.execute({
            sql: `UPDATE "${tableName}" SET ${setClause} WHERE ${whereClause}`,
            args
          });
        },
        async delete() {
          const condKeys = Object.keys(conditions).filter(k => conditions[k] !== undefined);
          const args = [];
          const whereClause = condKeys.length > 0
            ? condKeys.map(k => {
              validateIdentifier(k);
              args.push(formatArg(conditions[k]));
              return `"${k}" = ?`;
            }).join(' AND ')
            : '1=1';
          return await clientInstance.execute({
            sql: `DELETE FROM "${tableName}" WHERE ${whereClause}`,
            args
          });
        }
      };
    },
    async create(data) {
      const keys = Object.keys(data).filter(k => data[k] !== undefined);
      const args = [];
      const cols = keys.map(k => {
        validateIdentifier(k);
        args.push(formatArg(data[k]));
        return `"${k}"`;
      });
      const placeholders = keys.map(() => '?').join(', ');
      await clientInstance.execute({
        sql: `INSERT INTO "${tableName}" (${cols.join(', ')}) VALUES (${placeholders})`,
        args
      });
      return data;
    }
  };
}

export const ormHandler = (clientInstance) => new Proxy({}, {
  get(target, prop) {
    if (typeof prop === 'string') {
      return createModelHelper(clientInstance, prop);
    }
    return target[prop];
  }
});

// Unified db object
export const db = client;
db.orm = ormHandler(client);

// Atomic transaction support with .orm attached, in-process serialization & SQLite busy retry resilience
const nativeTransaction = client.transaction.bind(client);

const getTxWithRetry = async (mode) => {
  try {
    return await withBusyRetry(async () => {
      const tx = await nativeTransaction(mode);
      try {
        await tx.execute('PRAGMA busy_timeout = 25;');
      } catch (_) {}
      return tx;
    }, 18);
  } catch (err) {
    console.error(`[TX-BUSY-FAIL pid=${process.pid} t=${Date.now()}]`, err?.message, 'ACTIVE_OPS:', Array.from(activeDbOps));
    throw err;
  }
};

db.transaction = async (callbackOrMode = 'write') => {
  const release = await acquireTxLock();
  if (typeof callbackOrMode === 'function') {
    let tx;
    try {
      tx = await getTxWithRetry('write');
      tx.orm = ormHandler(tx);
      const result = await callbackOrMode(tx);
      await tx.commit();
      return result;
    } catch (err) {
      if (tx) {
        await tx.rollback().catch(() => { });
      }
      throw err;
    } finally {
      release();
    }
  } else {
    try {
      const tx = await getTxWithRetry(callbackOrMode);
      tx.orm = ormHandler(tx);
      const origCommit = tx.commit.bind(tx);
      const origRollback = tx.rollback.bind(tx);
      const origClose = tx.close ? tx.close.bind(tx) : null;
      tx.commit = async (...args) => {
        try {
          return await origCommit(...args);
        } finally {
          release();
        }
      };
      tx.rollback = async (...args) => {
        try {
          return await origRollback(...args);
        } finally {
          release();
        }
      };
      if (origClose) {
        tx.close = (...args) => {
          try {
            return origClose(...args);
          } finally {
            release();
          }
        };
      }
      return tx;
    } catch (err) {
      release();
      throw err;
    }
  }
};

// Auto-run schema initialization
export async function initDatabase() {
  // Pure standalone local SQLite mode / replica safety checks
  try {
    await client.execute('PRAGMA busy_timeout = 25;');
    await client.execute('PRAGMA foreign_keys = ON;');
    await client.execute('PRAGMA journal_mode = WAL;');
    await client.execute('PRAGMA synchronous = NORMAL;');
    await client.execute('PRAGMA mmap_size = 268435456;');
    await client.execute('PRAGMA cache_size = -64000;');
    await client.execute('PRAGMA temp_store = MEMORY;');
    console.log('🔒 [LibSQL] PRAGMA Turbo Engine activated (WAL, synchronous=NORMAL, mmap=256MB, cache=64MB, temp_store=MEMORY).');
  } catch (pragmaErr) {
    console.warn('⚠️ [LibSQL] PRAGMA setup notice:', pragmaErr.message);
  }

  const isReplica = Boolean(clientConfig.syncUrl);
  if (!isReplica) {
    const schemaPath = path.resolve(__dirname, 'schema.sql');
    if (fs.existsSync(schemaPath)) {
      try {
        const schemaSql = fs.readFileSync(schemaPath, 'utf8');
        await client.executeMultiple(schemaSql);
        console.log('✅ [LibSQL] Embedded database schema verified on local.db');
      } catch (err) {
        console.warn('⚠️ [LibSQL] Schema verification warning:', err.message);
      }
    }
  }

  // Schema migrations for Product table
  try {
    const info = await client.execute('PRAGMA table_info(Product)');
    const colNames = new Set((info.rows || []).map(r => r.name));
    if (!colNames.has('category')) {
      await client.execute("ALTER TABLE Product ADD COLUMN category TEXT DEFAULT 'GROCERY'");
      console.log('✅ [Migration] Added missing category column to Product');
    }
    if (!colNames.has('image_url')) {
      await client.execute("ALTER TABLE Product ADD COLUMN image_url TEXT");
      console.log('✅ [Migration] Added missing image_url column to Product');
    }
    if (!colNames.has('image_url_thumb')) {
      await client.execute("ALTER TABLE Product ADD COLUMN image_url_thumb TEXT");
      console.log('✅ [Migration] Added missing image_url_thumb column to Product');
    }
    if (!colNames.has('is_weighed_item')) {
      await client.execute("ALTER TABLE Product ADD COLUMN is_weighed_item INTEGER DEFAULT 0");
      console.log('✅ [Migration] Added missing is_weighed_item column to Product');
    }
    if (!colNames.has('plu_code')) {
      await client.execute("ALTER TABLE Product ADD COLUMN plu_code TEXT");
    }
    if (!colNames.has('name_ar')) {
      await client.execute("ALTER TABLE Product ADD COLUMN name_ar TEXT");
    }

    // Schema migrations for Shift, KhataLedger, and Sale tables (Starter / fresh schema parity)
    const shiftInfo = await client.execute('PRAGMA table_info(Shift)');
    const shiftCols = new Set((shiftInfo.rows || []).map(r => r.name));
    if (!shiftCols.has('employeeId')) {
      await client.execute("ALTER TABLE Shift ADD COLUMN employeeId TEXT");
      console.log('✅ [Migration] Added employeeId to Shift');
    }
    if (!shiftCols.has('storeId')) {
      await client.execute("ALTER TABLE Shift ADD COLUMN storeId TEXT");
    }
    if (!shiftCols.has('terminalId')) {
      await client.execute("ALTER TABLE Shift ADD COLUMN terminalId TEXT DEFAULT 'R01'");
    }

    const ledgerInfo = await client.execute('PRAGMA table_info(KhataLedger)');
    const ledgerCols = new Set((ledgerInfo.rows || []).map(r => r.name));
    if (!ledgerCols.has('subledger_type')) {
      await client.execute("ALTER TABLE KhataLedger ADD COLUMN subledger_type TEXT DEFAULT 'PERSONAL'");
      console.log('✅ [Migration] Added subledger_type to KhataLedger');
    }
    if (!ledgerCols.has('storeId')) {
      await client.execute("ALTER TABLE KhataLedger ADD COLUMN storeId TEXT");
    }
    if (!ledgerCols.has('notes')) {
      await client.execute("ALTER TABLE KhataLedger ADD COLUMN notes TEXT");
    }

    const saleInfo = await client.execute('PRAGMA table_info(Sale)');
    const saleCols = new Set((saleInfo.rows || []).map(r => r.name));
    if (!saleCols.has('storeId')) {
      await client.execute("ALTER TABLE Sale ADD COLUMN storeId TEXT");
    }
    if (!saleCols.has('terminalId')) {
      await client.execute("ALTER TABLE Sale ADD COLUMN terminalId TEXT DEFAULT 'R01'");
    }

    await client.execute(`CREATE TABLE IF NOT EXISTS QuickProduct (
      id TEXT PRIMARY KEY,
      productId TEXT NOT NULL UNIQUE,
      category TEXT DEFAULT 'ESSENTIALS',
      sortOrder INTEGER DEFAULT 0,
      quickColor TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS KhataSettlementClaim (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      customerName TEXT,
      amount REAL NOT NULL,
      reference TEXT NOT NULL,
      channel TEXT DEFAULT 'FAWRI_PLUS',
      status TEXT DEFAULT 'PENDING',
      notes TEXT,
      tenantId TEXT DEFAULT 'tenant_1',
      createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      reviewedAt TEXT,
      reviewedBy TEXT
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS StoreSetting (
      key TEXT PRIMARY KEY,
      value TEXT,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS StoreInventory (
      id TEXT PRIMARY KEY,
      tenantId TEXT NOT NULL,
      storeId TEXT NOT NULL,
      productId TEXT NOT NULL,
      stockQuantity REAL DEFAULT 0,
      sellingPrice REAL,
      unitCost REAL,
      minThreshold REAL DEFAULT 5,
      maxThreshold REAL DEFAULT 50,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(storeId, productId)
    )`);
    const empCountRes = await client.execute('SELECT COUNT(*) AS cnt FROM Employee');
    if (Number(empCountRes.rows?.[0]?.cnt || 0) === 0) {
      const defTenant = (process.env.TENANT_ID || 'tenant_1').trim();
      const defStore = (process.env.STORE_ID || 'store_1').trim();
      await client.execute({
        sql: `INSERT OR IGNORE INTO Employee (id, tenantId, name, pin_code, role, is_active)
              VALUES (?, ?, 'Store Owner', '0000', 'ADMIN', 1)`,
        args: [`emp_admin_${defStore}`, defTenant]
      });
    }
    // High-speed search performance indexes
    await client.execute("CREATE INDEX IF NOT EXISTS idx_product_barcode ON Product(barcode);");
    await client.execute("CREATE INDEX IF NOT EXISTS idx_product_name ON Product(name);");
    await client.execute("CREATE INDEX IF NOT EXISTS idx_product_distributorId ON Product(distributorId);");
    console.log('✅ [Indexes] Product search indexes verified (barcode, name, distributorId).');

    // Schema migrations for Customer table (Card Deposit & Payday Cash Advance)
    const custInfo = await client.execute('PRAGMA table_info(Customer)');
    const custCols = new Set((custInfo.rows || []).map(r => r.name));
    if (!custCols.has('card_deposit_amount')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN card_deposit_amount REAL DEFAULT 0.000");
      console.log('✅ [Migration] Added card_deposit_amount to Customer');
    }
    if (!custCols.has('card_deposit_status')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN card_deposit_status TEXT DEFAULT 'NONE'");
      console.log('✅ [Migration] Added card_deposit_status to Customer');
    }
    if (!custCols.has('card_deposit_receipt_no')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN card_deposit_receipt_no TEXT");
      console.log('✅ [Migration] Added card_deposit_receipt_no to Customer');
    }
    if (!custCols.has('card_deposit_date')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN card_deposit_date TEXT");
      console.log('✅ [Migration] Added card_deposit_date to Customer');
    }
    if (!custCols.has('card_type')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN card_type TEXT DEFAULT 'PHYSICAL_NFC'");
      console.log('✅ [Migration] Added card_type to Customer');
    }
    if (!custCols.has('payday_day_of_month')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN payday_day_of_month INTEGER DEFAULT 28");
      console.log('✅ [Migration] Added payday_day_of_month to Customer');
    }
    if (!custCols.has('cash_advance_balance')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN cash_advance_balance REAL DEFAULT 0.000");
      console.log('✅ [Migration] Added cash_advance_balance to Customer');
    }
    if (!custCols.has('is_frozen')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN is_frozen INTEGER NOT NULL DEFAULT 0");
      console.log('✅ [Migration] Added is_frozen to Customer');
    }
    if (!custCols.has('freeze_reason')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN freeze_reason TEXT");
    }
    if (!custCols.has('frozen_at')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN frozen_at TEXT");
    }
    if (!custCols.has('freeze_updated_ms')) {
      await client.execute("ALTER TABLE Customer ADD COLUMN freeze_updated_ms INTEGER NOT NULL DEFAULT 0");
    }

    await client.execute(`CREATE TABLE IF NOT EXISTS CounterBeaconQueue (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'tenant_askar_01',
      store_id TEXT NOT NULL DEFAULT 'store_askar_01',
      customer_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'T1',
      customer_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      acked_by TEXT,
      acked_at_ms INTEGER NOT NULL DEFAULT 0
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_status_exp ON CounterBeaconQueue(status, expires_at_ms DESC, created_at_ms DESC)`);
    await client.execute(`CREATE TABLE IF NOT EXISTS CustomerSecurityAuditLog (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      channel TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    )`);

    // Ensure DeletedProduct tombstone table exists
    await client.execute(`CREATE TABLE IF NOT EXISTS DeletedProduct (
      id TEXT PRIMARY KEY,
      barcode TEXT,
      tenantId TEXT,
      name TEXT,
      deletedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Retail & Operational Analytics Tables
    await client.execute(`CREATE TABLE IF NOT EXISTS CheckoutVelocityLog (
      id TEXT PRIMARY KEY,
      shiftId TEXT,
      cashierId TEXT,
      cashierName TEXT,
      terminalId TEXT,
      invoiceNo TEXT,
      itemCount INTEGER,
      totalAmount REAL,
      scanDurationSec INTEGER,
      tenderDurationSec INTEGER,
      tenderType TEXT,
      itemsPerMinute REAL,
      hadVoidItems INTEGER DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    await client.execute(`CREATE TABLE IF NOT EXISTS DrawerActuationLog (
      id TEXT PRIMARY KEY,
      shiftId TEXT,
      cashierId TEXT,
      cashierName TEXT,
      terminalId TEXT,
      reason TEXT,
      authorizedBy TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    await client.execute(`CREATE TABLE IF NOT EXISTS PostTenderVoidAlert (
      id TEXT PRIMARY KEY,
      saleId TEXT,
      invoiceNo TEXT,
      totalAmount REAL,
      paymentType TEXT,
      cashierId TEXT,
      cashierName TEXT,
      saleCreatedAt DATETIME,
      voidedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      timeDeltaSeconds INTEGER,
      reason TEXT,
      status TEXT DEFAULT 'FLAGGED'
    )`);

    // Time-Travel Mutation CDC & Surgical Rollback Table
    await client.execute(`CREATE TABLE IF NOT EXISTS SystemMutationSnapshot (
      snapshotId TEXT PRIMARY KEY,
      entityType TEXT NOT NULL,
      entityId TEXT NOT NULL,
      mutationType TEXT NOT NULL,
      beforeState TEXT NOT NULL,
      afterState TEXT NOT NULL,
      authorPin TEXT NOT NULL,
      notes TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      isReverted INTEGER DEFAULT 0,
      revertedAt DATETIME
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_snapshot_entity ON SystemMutationSnapshot(entityType, entityId);`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_snapshot_created ON SystemMutationSnapshot(createdAt);`);

    // System Health & Downtime Analytics Tables
    await client.execute(`CREATE TABLE IF NOT EXISTS SystemHourlyHealth (
      id TEXT PRIMARY KEY,
      hourTimestamp DATETIME NOT NULL,
      hourLabel TEXT NOT NULL,
      totalTransactions INTEGER DEFAULT 0,
      totalScans INTEGER DEFAULT 0,
      totalItemsRung INTEGER DEFAULT 0,
      totalSalesBhd REAL DEFAULT 0.0,
      p50LatencyMs REAL DEFAULT 0.0,
      p95LatencyMs REAL DEFAULT 0.0,
      p99LatencyMs REAL DEFAULT 0.0,
      avgSqliteLockMs REAL DEFAULT 0.0,
      maxSqliteLockMs REAL DEFAULT 0.0,
      walSizeKb REAL DEFAULT 0.0,
      cloudSyncLatencyMs REAL DEFAULT 0.0,
      errorCount INTEGER DEFAULT 0,
      downtimeSeconds INTEGER DEFAULT 0,
      uptimePercentage REAL DEFAULT 100.0,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_hourly_health_ts ON SystemHourlyHealth(hourTimestamp);`);

    await client.execute(`CREATE TABLE IF NOT EXISTS SystemDowntimeIncident (
      id TEXT PRIMARY KEY,
      startTime DATETIME NOT NULL,
      endTime DATETIME,
      durationSeconds INTEGER,
      component TEXT NOT NULL,
      severity TEXT NOT NULL,
      triggerSource TEXT NOT NULL,
      rootCauseReason TEXT NOT NULL,
      technicalDetails TEXT,
      autoHealed INTEGER DEFAULT 1,
      recoveryAction TEXT,
      salesImpactSummary TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_incident_start ON SystemDowntimeIncident(startTime);`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_incident_comp ON SystemDowntimeIncident(component);`);

    // WhatsApp Notification & Delivery Analytics Telemetry Table
    await client.execute(`CREATE TABLE IF NOT EXISTS WhatsAppMessageLog (
      id TEXT PRIMARY KEY,
      tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
      customerId TEXT NOT NULL,
      customerName TEXT NOT NULL,
      phone TEXT NOT NULL,
      messageType TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SENT',
      sentAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      deliveredAt DATETIME,
      readAt DATETIME,
      failedAt DATETIME,
      errorMessage TEXT,
      pwaLink TEXT,
      balanceSnapshot REAL DEFAULT 0.0,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_wa_log_customer ON WhatsAppMessageLog(customerId);`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_wa_log_status ON WhatsAppMessageLog(status);`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_wa_log_created ON WhatsAppMessageLog(createdAt DESC);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS DisbandedMessGroup (
      id TEXT PRIMARY KEY,
      group_name TEXT,
      tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
      disbandedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS OutboxEvent (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      entityId TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      attempts INTEGER DEFAULT 0,
      lastError TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      processedAt DATETIME
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS StockMovement (
      id TEXT NOT NULL PRIMARY KEY,
      tenantId TEXT NOT NULL DEFAULT 'tenant_1',
      storeId TEXT,
      productId TEXT NOT NULL,
      deltaQty REAL NOT NULL,
      balanceBefore REAL NOT NULL DEFAULT 0.0,
      balanceAfter REAL NOT NULL DEFAULT 0.0,
      reasonCode TEXT NOT NULL CHECK (reasonCode IN ('SALE', 'REFUND', 'RECEIVE', 'WASTAGE', 'ADJUSTMENT', 'RTV_CREDIT', 'TRANSFER_IN', 'TRANSFER_OUT')),
      refType TEXT,
      refId TEXT,
      actorId TEXT,
      terminalId TEXT DEFAULT 'R01',
      createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_stock_movement_product ON StockMovement(productId, createdAt DESC)`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_stock_movement_ref ON StockMovement(refType, refId)`);
    await client.execute(`CREATE TABLE IF NOT EXISTS ImportJob (
      id TEXT NOT NULL PRIMARY KEY,
      tenantId TEXT NOT NULL DEFAULT 'tenant_1',
      storeId TEXT,
      filename TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      totalRows INTEGER NOT NULL DEFAULT 0,
      insertedRows INTEGER NOT NULL DEFAULT 0,
      updatedRows INTEGER NOT NULL DEFAULT 0,
      errorRows INTEGER NOT NULL DEFAULT 0,
      errorCsv TEXT,
      errorsJson TEXT,
      createdBy TEXT,
      createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      completedAt TEXT
    )`);
    await client.execute(`CREATE INDEX IF NOT EXISTS idx_import_job_store_time ON ImportJob(storeId, createdAt DESC)`);

    // Phase 4 idempotent column migrations for Expense & PurchaseOrder (van bill photo + blind receiving)
    try {
      const expCols = new Set(((await client.execute('PRAGMA table_info(Expense)')).rows || []).map(r => r.name));
      if (!expCols.has('vatPaid')) await client.execute('ALTER TABLE Expense ADD COLUMN vatPaid REAL NOT NULL DEFAULT 0.0');
      if (!expCols.has('receiptPhotoUrl')) await client.execute('ALTER TABLE Expense ADD COLUMN receiptPhotoUrl TEXT');
      if (!expCols.has('billImageRef')) await client.execute('ALTER TABLE Expense ADD COLUMN billImageRef TEXT');
      if (!expCols.has('supplierName')) await client.execute('ALTER TABLE Expense ADD COLUMN supplierName TEXT');
      if (!expCols.has('poId')) await client.execute('ALTER TABLE Expense ADD COLUMN poId TEXT');
      if (!expCols.has('shiftId')) await client.execute('ALTER TABLE Expense ADD COLUMN shiftId TEXT');
      if (!expCols.has('approvedBy')) await client.execute('ALTER TABLE Expense ADD COLUMN approvedBy TEXT');
      if (!expCols.has('approvedAt')) await client.execute('ALTER TABLE Expense ADD COLUMN approvedAt TEXT');

      const poCols = new Set(((await client.execute('PRAGMA table_info(PurchaseOrder)')).rows || []).map(r => r.name));
      if (!poCols.has('vatPaid')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN vatPaid REAL NOT NULL DEFAULT 0.0');
      if (!poCols.has('receivedAt')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN receivedAt TEXT');
      if (!poCols.has('blindReceiving')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN blindReceiving INTEGER NOT NULL DEFAULT 0');
      if (!poCols.has('varianceJson')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN varianceJson TEXT');
      if (!poCols.has('hasShortDelivery')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN hasShortDelivery INTEGER NOT NULL DEFAULT 0');
      if (!poCols.has('receiptPhotoUrl')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN receiptPhotoUrl TEXT');
      if (!poCols.has('billImageRef')) await client.execute('ALTER TABLE PurchaseOrder ADD COLUMN billImageRef TEXT');
    } catch (p4MigErr) {
      console.warn('⚠️ [Migration] Phase 4 Expense/PurchaseOrder column check notice:', p4MigErr.message);
    }

    try {
      const smCols = new Set(((await client.execute('PRAGMA table_info(StockMovement)')).rows || []).map(r => r.name));
      if (!smCols.has('storeId')) await client.execute('ALTER TABLE StockMovement ADD COLUMN storeId TEXT');
      if (!smCols.has('deltaQty')) await client.execute('ALTER TABLE StockMovement ADD COLUMN deltaQty REAL NOT NULL DEFAULT 0');
      if (!smCols.has('balanceBefore')) await client.execute('ALTER TABLE StockMovement ADD COLUMN balanceBefore REAL NOT NULL DEFAULT 0.0');
      if (!smCols.has('balanceAfter')) await client.execute('ALTER TABLE StockMovement ADD COLUMN balanceAfter REAL NOT NULL DEFAULT 0.0');
      if (!smCols.has('reasonCode')) await client.execute("ALTER TABLE StockMovement ADD COLUMN reasonCode TEXT NOT NULL DEFAULT 'ADJUSTMENT'");
      if (!smCols.has('refType')) await client.execute('ALTER TABLE StockMovement ADD COLUMN refType TEXT');
      if (!smCols.has('refId')) await client.execute('ALTER TABLE StockMovement ADD COLUMN refId TEXT');
      if (!smCols.has('actorId')) await client.execute('ALTER TABLE StockMovement ADD COLUMN actorId TEXT');
      if (!smCols.has('terminalId')) await client.execute("ALTER TABLE StockMovement ADD COLUMN terminalId TEXT DEFAULT 'R01'");
    } catch (smMigErr) {
      console.warn('⚠️ [Migration] StockMovement column check notice:', smMigErr.message);
    }

    try {
      const mgCols = new Set(((await client.execute('PRAGMA table_info(MessGroup)')).rows || []).map(r => r.name));
      if (!mgCols.has('roster_updated_ms')) {
        await client.execute('ALTER TABLE MessGroup ADD COLUMN roster_updated_ms INTEGER DEFAULT 0');
      }
      const mmCols = new Set(((await client.execute('PRAGMA table_info(MessMember)')).rows || []).map(r => r.name));
      if (!mmCols.has('updated_at_ms')) {
        await client.execute('ALTER TABLE MessMember ADD COLUMN updated_at_ms INTEGER DEFAULT 0');
      }
    } catch (messMigErr) {
      console.warn('⚠️ [Migration] Mess LWW column check notice:', messMigErr.message);
    }
    console.log('✅ [LibSQL] WhatsAppMessageLog table and indexes verified.');
  } catch (migErr) {
    console.warn('⚠️ [Migration] Column check notice:', migErr.message);
  }
}

const VALID_STOCK_REASONS = new Set([
  'SALE',
  'REFUND',
  'RECEIVE',
  'WASTAGE',
  'ADJUSTMENT',
  'RTV_CREDIT',
  'TRANSFER_IN',
  'TRANSFER_OUT'
]);

/**
 * Records an immutable StockMovement row inside the active DB/transaction.
 * Ensures balanceBefore + deltaQty === balanceAfter invariant and never crashes
 * legacy test DBs missing the StockMovement table.
 */
export async function recordStockMovement(executor, {
  id = null,
  tenantId = null,
  storeId = null,
  productId,
  deltaQty,
  balanceBefore,
  balanceAfter,
  reasonCode = 'ADJUSTMENT',
  refType = null,
  refId = null,
  actorId = 'system',
  terminalId = null,
  createdAt = null
}) {
  if (!executor || !productId) return null;

  const normalizedReason = VALID_STOCK_REASONS.has(String(reasonCode || '').toUpperCase())
    ? String(reasonCode).toUpperCase()
    : 'ADJUSTMENT';
  const before = Number(balanceBefore ?? 0);
  const hasAfter = balanceAfter !== undefined && balanceAfter !== null && !Number.isNaN(Number(balanceAfter));
  const rawDelta = Number(deltaQty ?? (hasAfter ? Number(balanceAfter) - before : 0));
  const after = hasAfter ? Number(balanceAfter) : Number((before + rawDelta).toFixed(3));
  const delta = Number((after - before).toFixed(3));

  const resolvedTenant = tenantId || (process.env.TENANT_ID || 'tenant_askar_01').trim();
  const resolvedStore = storeId || (process.env.STORE_ID || 'store_askar_01').trim();
  const resolvedTerminal = terminalId || (process.env.TERMINAL_ID || 'R01').trim();
  const rowId = id || `sm_${crypto.randomUUID()}`;
  const ts = createdAt || new Date().toISOString();

  const insertSql = `INSERT INTO StockMovement (
    id, tenantId, storeId, productId, deltaQty, balanceBefore, balanceAfter,
    reasonCode, refType, refId, actorId, terminalId, createdAt
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const args = [
    rowId,
    resolvedTenant,
    resolvedStore,
    String(productId),
    delta,
    Number(before.toFixed(3)),
    Number(after.toFixed(3)),
    normalizedReason,
    refType ? String(refType) : null,
    refId ? String(refId) : null,
    actorId ? String(actorId) : null,
    resolvedTerminal,
    ts
  ];

  try {
    await executor.execute({ sql: insertSql, args });
    return { id: rowId, productId: String(productId), deltaQty: delta, balanceBefore: before, balanceAfter: after, reasonCode: normalizedReason };
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ''))) {
      try {
        await executor.execute(`CREATE TABLE IF NOT EXISTS StockMovement (
          id TEXT NOT NULL PRIMARY KEY,
          tenantId TEXT NOT NULL DEFAULT 'tenant_1',
          storeId TEXT,
          productId TEXT NOT NULL,
          deltaQty REAL NOT NULL,
          balanceBefore REAL NOT NULL DEFAULT 0.0,
          balanceAfter REAL NOT NULL DEFAULT 0.0,
          reasonCode TEXT NOT NULL CHECK (reasonCode IN ('SALE', 'REFUND', 'RECEIVE', 'WASTAGE', 'ADJUSTMENT', 'RTV_CREDIT', 'TRANSFER_IN', 'TRANSFER_OUT')),
          refType TEXT,
          refId TEXT,
          actorId TEXT,
          terminalId TEXT DEFAULT 'R01',
          createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        )`);
        await executor.execute({ sql: insertSql, args });
        return { id: rowId, productId: String(productId), deltaQty: delta, balanceBefore: before, balanceAfter: after, reasonCode: normalizedReason };
      } catch {
        return null;
      }
    }
    throw err;
  }
}

export default db;
