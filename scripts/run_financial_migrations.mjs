import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnvFile(path.join(process.cwd(), '.env'));
loadEnvFile(path.join(scriptDir, '..', 'pos-mvp', '.env'));

async function loadLibsqlClient() {
  try {
    return await import('@libsql/client');
  } catch {
    const candidates = [
      path.join(process.cwd(), 'pos-mvp', 'package.json'),
      path.join(scriptDir, '..', 'pos-mvp', 'package.json'),
    ];
    for (const pkgPath of candidates) {
      if (fs.existsSync(pkgPath)) {
        const req = createRequire(pkgPath);
        const resolved = req.resolve('@libsql/client');
        return await import(pathToFileURL(resolved).href);
      }
    }
    throw new Error('Could not resolve @libsql/client from root or pos-mvp/node_modules');
  }
}

const { createClient } = await loadLibsqlClient();

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArg = (f, fallback = null) => {
  const i = args.indexOf(f);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : fallback;
};

const applyMode = hasFlag('--apply');
const target = getArg('--target', 'local'); // 'local' | 'turso' | 'custom'
const repoRoot = process.cwd();
const dbPath = getArg('--db-path', path.join(repoRoot, 'pos-mvp', 'local.db'));
const migrationsDir = getArg('--migrations-dir', path.join(repoRoot, 'pos-mvp', 'migrations', 'banking'));

function getClient() {
  if (target === 'turso') {
    const url = process.env.TURSO_DATABASE_URL;
    const authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url) throw new Error('TURSO_DATABASE_URL not configured.');
    return createClient({ url, authToken });
  }
  const abs = path.resolve(dbPath);
  if (!fs.existsSync(abs)) throw new Error(`SQLite DB not found: ${abs}`);
  return createClient({ url: `file:${abs.replace(/\\/g, '/')}` });
}

async function run() {
  const client = getClient();
  try {
    await client.execute(`
      CREATE TABLE IF NOT EXISTS _BankingSchemaMigration (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'APPLIED',
        appliedAt TEXT NOT NULL
      )
    `);

    const appliedRes = await client.execute(`SELECT filename, sha256 FROM _BankingSchemaMigration WHERE status = 'APPLIED'`);
    const appliedMap = new Map((appliedRes.rows || []).map((r) => [String(r.filename), String(r.sha256)]));

    const files = fs.existsSync(migrationsDir)
      ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
      : [];

    const pending = [];
    for (const file of files) {
      const sqlRaw = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const sha = crypto.createHash('sha256').update(sqlRaw).digest('hex');

      if (appliedMap.has(file)) {
        if (appliedMap.get(file) !== sha) {
          throw new Error(`Checksum mismatch on immutable banking migration: ${file}`);
        }
        continue;
      }
      pending.push({ file, sqlRaw, sha });
    }

    if (!applyMode) {
      console.log(JSON.stringify({
        mode: 'DRY_RUN',
        target,
        alreadyApplied: appliedMap.size,
        pendingCount: pending.length,
        pendingFiles: pending.map((p) => ({ filename: p.file, sha256: p.sha }))
      }, null, 2));
      return;
    }

    const appliedNow = [];
    for (const mig of pending) {
      const cleanSql = mig.sqlRaw
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');
      const statements = [];
      let buf = '';
      let beginDepth = 0;
      for (const rawLine of cleanSql.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        buf += (buf ? '\n' : '') + rawLine;
        const upper = line.toUpperCase();
        if (/\bBEGIN\b/.test(upper)) beginDepth++;
        if (/\bEND\s*;/.test(upper) && beginDepth > 0) beginDepth--;
        if (beginDepth === 0 && line.endsWith(';')) {
          statements.push(buf.trim().replace(/;+$/, ''));
          buf = '';
        }
      }
      if (buf.trim()) statements.push(buf.trim().replace(/;+$/, ''));

      const tx = await client.transaction('write');
      try {
        for (const stmt of statements) {
          try {
            await tx.execute(stmt);
          } catch (stmtErr) {
            const msg = String(stmtErr?.message || '');
            if (/^\s*ALTER\s+TABLE\b/i.test(stmt) && /duplicate column name|already exists/i.test(msg)) {
              continue;
            }
            throw stmtErr;
          }
        }
        await tx.execute({
          sql: `INSERT INTO _BankingSchemaMigration (id, filename, sha256, status, appliedAt) VALUES (?, ?, ?, 'APPLIED', ?)`,
          args: [crypto.randomUUID(), mig.file, mig.sha, new Date().toISOString()]
        });
        await tx.commit();
      } catch (migErr) {
        try { await tx.rollback(); } catch {}
        throw migErr;
      }
      appliedNow.push({ filename: mig.file, sha256: mig.sha });
    }

    console.log(JSON.stringify({
      mode: 'APPLIED',
      target,
      appliedCount: appliedNow.length,
      appliedFiles: appliedNow
    }, null, 2));
  } finally {
    try { await Promise.resolve(client.close?.()); } catch {}
  }
}

run().catch((err) => {
  console.error('[FAIL] Banking migration runner:', err?.message || err);
  process.exit(1);
});
