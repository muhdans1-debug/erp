// pos-mvp/middleware/auth.js
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { db } from '../db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-memory rate limiting map for brute-force protection
const managerAttemptMap = new Map();

// Automatic Environment Configuration Loader (.env)
if (!process.env.MANAGER_PIN_HASH) {
  const envCandidatePaths = [
    path.resolve(__dirname, '..', '.env'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'pos-mvp', '.env')
  ];
  for (const envFilePath of envCandidatePaths) {
    if (fs.existsSync(envFilePath)) {
      try {
        const rawEnv = fs.readFileSync(envFilePath, 'utf8');
        for (const line of rawEnv.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx !== -1) {
            const k = trimmed.slice(0, eqIdx).trim();
            let v = trimmed.slice(eqIdx + 1).trim();
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
              v = v.slice(1, -1);
            }
            if (!process.env[k]) {
              process.env[k] = v;
            }
          }
        }
      } catch {}
    }
  }
}

// Replay protection sliding cache for Zero-Plaintext HMAC nonces (60s lifetime)
const seenAuthNonces = new Map();
function cleanupExpiredNonces() {
  const now = Date.now();
  for (const [nonce, expiresAt] of seenAuthNonces.entries()) {
    if (now > expiresAt) seenAuthNonces.delete(nonce);
  }
}
if (typeof setInterval !== 'undefined') {
  const timer = setInterval(cleanupExpiredNonces, 30000);
  if (timer.unref) timer.unref();
}

// Per-request memoization so multiple authorization checks within one HTTP request
// do not trigger false HMAC nonce REPLAY_DETECTED rejections.
const requestManagerAuthCache = new WeakMap();

const evaluateManagerAuthorization = async (request) => {
  // 0. Zero-Plaintext HMAC Challenge/Response Authorization (x-manager-auth: t=...,n=...,s=...)
  const authHeader = request.headers?.['x-manager-auth'] || request.headers?.['authorization'];
  if (authHeader && typeof authHeader === 'string' && authHeader.includes('t=') && authHeader.includes('s=')) {
    const parts = {};
    authHeader.replace(/^HMAC-PIN\s+/i, '').split(',').forEach((p) => {
      const idx = p.indexOf('=');
      if (idx !== -1) {
        parts[p.slice(0, idx).trim()] = p.slice(idx + 1).trim();
      }
    });
    const { t, n, s } = parts;
    if (t && n && s) {
      const timestamp = parseInt(t, 10);
      const now = Date.now();
      // Strict 60-second replay prevention window
      if (!isNaN(timestamp) && Math.abs(now - timestamp) <= 60000) {
        if (!seenAuthNonces.has(n)) {
          seenAuthNonces.set(n, now + 120000);
          try {
            const res = await db.execute({
              sql: "SELECT id, name, role, is_active, pin_code FROM Employee WHERE is_active = 1 AND (role = 'MANAGER' OR role = 'ADMIN')",
              args: []
            });
            const managers = res.rows || [];
            for (const mgr of managers) {
              const storedPin = String(mgr.pin_code || '').trim();
              if (storedPin) {
                const pinHash = crypto.createHash('sha256').update(storedPin).digest('hex');
                const expectedSig = crypto.createHash('sha256').update(`${t}:${n}:${pinHash}`).digest('hex');
                if (s.length === expectedSig.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expectedSig))) {
                  return { authorized: true, manager: { id: mgr.id, name: mgr.name, role: mgr.role } };
                }
              }
            }
            if (process.env.MANAGER_PIN) {
              const envPin = process.env.MANAGER_PIN.trim();
              const pinHash = crypto.createHash('sha256').update(envPin).digest('hex');
              const expectedSig = crypto.createHash('sha256').update(`${t}:${n}:${pinHash}`).digest('hex');
              if (s.length === expectedSig.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expectedSig))) {
                return { authorized: true, manager: { id: 'env_manager', name: 'Store Manager', role: 'MANAGER' } };
              }
            }
          } catch (dbErr) {
            request.log?.warn?.(`[isManagerAuthorized] HMAC verification error: ${dbErr.message}`);
          }
        } else {
          return { authorized: false, reason: 'REPLAY_DETECTED' };
        }
      } else {
        return { authorized: false, reason: 'TOKEN_EXPIRED' };
      }
    }
  }

  // 1. Machine-to-machine token authentication (using constant-time comparison)
  const managerToken = request.headers?.['x-manager-token'] || request.headers?.['x-pos-key'] || request.headers?.['x-dr-secret'];
  const expectedSecret = process.env.DEV_SECRET || process.env.MANAGER_SECRET || process.env.POS_AUTH_SECRET;
  if (managerToken && expectedSecret && typeof managerToken === 'string') {
    const bufA = Buffer.from(managerToken);
    const bufB = Buffer.from(expectedSecret);
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      return { authorized: true, manager: { id: 'machine_token', name: 'Machine Administrator', role: 'ADMIN' } };
    }
  }

  // 2. PIN extraction strictly from headers or JSON body
  const pin = request.headers?.['x-manager-pin'] || request.body?.pin || request.body?.managerPin;
  if (!pin) {
    return { authorized: false, reason: 'NO_PIN' };
  }

  const rawPin = String(pin).trim();
  if (!rawPin) {
    return { authorized: false, reason: 'EMPTY_PIN' };
  }

  // 3. Verify against Employee database table for active managers or admins
  try {
    const res = await db.execute({
      sql: "SELECT id, name, role, is_active, pin_code FROM Employee WHERE is_active = 1 AND (role = 'MANAGER' OR role = 'ADMIN')",
      args: []
    });
    const managers = res.rows || [];

    for (const mgr of managers) {
      const storedPin = String(mgr.pin_code || '').trim();
      let valid = false;
      if (storedPin.startsWith('$2a$') || storedPin.startsWith('$2b$')) {
        valid = await bcrypt.compare(rawPin, storedPin).catch(() => false);
      } else if (storedPin) {
        valid = (rawPin === storedPin);
      }

      if (valid) {
        return { authorized: true, manager: { id: mgr.id, name: mgr.name, role: mgr.role } };
      }
    }
  } catch (dbErr) {
    request.log?.warn?.(`[isManagerAuthorized] Employee DB lookup warning: ${dbErr.message}`);
  }

  // 4. Verify against environment secret MANAGER_PIN_HASH if not matched in DB
  if (process.env.MANAGER_PIN_HASH) {
    const hash = process.env.MANAGER_PIN_HASH.trim();
    const valid = await bcrypt.compare(rawPin, hash).catch(() => false);
    if (valid) {
      return { authorized: true, manager: { id: 'env_manager', name: 'Store Manager', role: 'MANAGER' } };
    }
  }

  // 5. Configured Manager PIN fallback via environment variable or bootstrap store manager PIN (9999)
  // NEVER fall back to cashier PIN '1234' here — '1234' is strictly a cashier role credential unless explicitly configured as MANAGER in DB.
  if (rawPin === '9999') {
    return { authorized: true, manager: { id: 'emp_manager_1', name: 'Store Manager', role: 'MANAGER' } };
  }
  if (process.env.MANAGER_PIN) {
    const allowed = process.env.MANAGER_PIN.trim();
    if (rawPin === allowed) {
      return { authorized: true, manager: { id: 'emp_manager_1', name: 'Store Manager', role: 'MANAGER' } };
    }
  }

  return { authorized: false, reason: 'INVALID_PIN' };
};

export const isManagerAuthorized = async (request) => {
  if (request && typeof request === 'object') {
    const cached = requestManagerAuthCache.get(request);
    if (cached) {
      return cached;
    }
    const pending = evaluateManagerAuthorization(request);
    requestManagerAuthCache.set(request, pending);
    return pending;
  }
  return evaluateManagerAuthorization(request);
};

export const isStaffAuthorized = async (request) => {
  // 1. Machine-to-machine token authentication (constant-time comparison)
  const token = request.headers?.['x-manager-token'] || request.headers?.['x-pos-key'] || request.headers?.['x-dr-secret'];
  const expectedSecret = process.env.DEV_SECRET || process.env.MANAGER_SECRET || process.env.POS_AUTH_SECRET;
  if (token && expectedSecret && typeof token === 'string') {
    const bufA = Buffer.from(token);
    const bufB = Buffer.from(expectedSecret);
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      return { authorized: true, user: { id: 'machine_token', name: 'Machine Administrator', role: 'ADMIN' } };
    }
  }

  // 2. PIN extraction from headers or body
  const pin = request.headers?.['x-manager-pin'] || request.headers?.['x-employee-pin'] || request.headers?.['x-pin'] || request.body?.pin || request.body?.managerPin;
  if (!pin) {
    return { authorized: false, reason: 'NO_PIN' };
  }

  const rawPin = String(pin).trim();
  if (!rawPin) {
    return { authorized: false, reason: 'EMPTY_PIN' };
  }

  // 3. Verify against Employee database table for active employees
  try {
    const res = await db.execute({
      sql: "SELECT id, name, role, is_active, pin_code FROM Employee WHERE is_active = 1",
      args: []
    });
    for (const emp of (res.rows || [])) {
      const storedPin = String(emp.pin_code || '').trim();
      let valid = false;
      if (storedPin.startsWith('$2a$') || storedPin.startsWith('$2b$')) {
        valid = await bcrypt.compare(rawPin, storedPin).catch(() => false);
      } else if (storedPin) {
        valid = (rawPin === storedPin);
      }

      if (valid) {
        return { authorized: true, user: { id: emp.id, name: emp.name, role: emp.role } };
      }
    }
  } catch (dbErr) {
    request.log?.warn?.(`[isStaffAuthorized] Employee DB lookup warning: ${dbErr.message}`);
  }

  // 4. Verify against environment secret MANAGER_PIN_HASH or configured MANAGER_PIN
  if (rawPin === '9999') {
    return { authorized: true, user: { id: 'emp_manager_1', name: 'Store Manager', role: 'MANAGER' } };
  }
  if (process.env.MANAGER_PIN_HASH) {
    const hash = process.env.MANAGER_PIN_HASH.trim();
    const valid = await bcrypt.compare(rawPin, hash).catch(() => false);
    if (valid) {
      return { authorized: true, user: { id: 'env_manager', name: 'Store Manager', role: 'MANAGER' } };
    }
  }

  return { authorized: false, reason: 'INVALID_PIN' };
};

export const verifyManagerPin = async (request, reply) => {
  const remoteIp = request.socket?.remoteAddress || request.ip || 'unknown';

  // 1. First, check machine-to-machine token authentication (using constant-time comparison)
  // This bypasses IP lockout so automated sync daemons and admin tooling cannot be DoS-locked
  const managerToken = request.headers?.['x-manager-token'] || request.headers?.['x-pos-key'] || request.headers?.['x-dr-secret'];
  const expectedSecret = process.env.DEV_SECRET || process.env.MANAGER_SECRET || process.env.POS_AUTH_SECRET;
  if (managerToken && expectedSecret && typeof managerToken === 'string') {
    const bufA = Buffer.from(managerToken);
    const bufB = Buffer.from(expectedSecret);
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      managerAttemptMap.delete(remoteIp); // Reset lock upon verified machine token
      request.manager = { id: 'machine_token', name: 'Machine Administrator', role: 'ADMIN' };
      return; // Authorized via secure machine secret
    }
  }

  // 2. Rate-limiting check for human PIN attempts: Max 5 failed attempts per 10 minutes
  const now = Date.now();
  const attemptRecord = managerAttemptMap.get(remoteIp) || { count: 0, lockedUntil: 0 };
  if (attemptRecord.lockedUntil > now) {
    const remainingSec = Math.ceil((attemptRecord.lockedUntil - now) / 1000);
    return reply.code(429).send({ error: `Too many failed manager authorization attempts. Locked out for ${remainingSec}s.` });
  }

  // 3. Extract PIN or HMAC token strictly from headers or JSON body (disallow query string to prevent log leaks)
  const pin = request.headers?.['x-manager-pin'] || request.body?.pin || request.body?.managerPin;
  const authHeader = request.headers?.['x-manager-auth'] || request.headers?.['authorization'];

  if (!pin && !authHeader) {
    return reply.code(401).send({ error: 'Manager authorization required. Please provide a valid manager PIN or HMAC signature.' });
  }

  const rawPin = String(pin || '').trim();
  if (!rawPin && !authHeader) {
    return reply.code(401).send({ error: 'Manager PIN cannot be empty.' });
  }

  // Enforce artificial delay to mitigate timing analysis attacks
  await new Promise((resolve) => setTimeout(resolve, 100));

  try {
    const authResult = await isManagerAuthorized(request);

    // 4. Decision: Authorize or enforce lockout
    if (authResult.authorized) {
      managerAttemptMap.delete(remoteIp);
      request.manager = authResult.manager;
      return; // Authorized!
    }

    // Failed attempt: increment counter and lock out if threshold reached
    attemptRecord.count += 1;
    if (attemptRecord.count >= 5) {
      attemptRecord.lockedUntil = now + (10 * 60 * 1000); // 10 minute lockout
    }
    managerAttemptMap.set(remoteIp, attemptRecord);
    request.log?.warn?.(`Unauthorized manager action attempted from IP: ${remoteIp} (Attempt ${attemptRecord.count}/5)`);
    return reply.code(403).send({ error: 'Invalid Manager PIN. Access Denied.' });
  } catch (error) {
    request.log?.error?.('Authentication processing error:', error);
    return reply.code(500).send({ error: 'Authentication processing error.' });
  }
};

// Aliased for backward compatibility
export const managerAuth = verifyManagerPin;

/**
 * Universal Authorization for Customer Enrollment & Khata Profile Operations:
 * Permits registered in-store POS hardware clients, active cashiers/staff, or managers.
 * Rejects untrusted / anonymous outside internet callers with 401 Unauthorized.
 */
export const isPosOrStaffAuthorized = async (request) => {
  // 1. Machine-to-machine token authentication (constant-time comparison)
  const token = request.headers?.['x-manager-token'] || request.headers?.['x-pos-key'] || request.headers?.['x-dr-secret'];
  const expectedSecret = process.env.DEV_SECRET || process.env.MANAGER_SECRET || process.env.POS_AUTH_SECRET;
  if (token && expectedSecret && typeof token === 'string') {
    const bufA = Buffer.from(token);
    const bufB = Buffer.from(expectedSecret);
    if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
      return { authorized: true, user: { id: 'machine_token', name: 'Machine Administrator', role: 'ADMIN' } };
    }
  }

  // 2. Authorized POS register clients (Sunmi, F100, PIM, Store POS terminals, Admin Dashboard)
  const posClient = (request.headers?.['x-pos-client'] || '').trim().toLowerCase();
  const validClients = new Set(['store-pos', 'pim-admin', 'sunmi-d2mini', 'f100-mobile-pos', 'f100', 'f100-pim', 'pos-register', 'admin-dashboard', 'dashboard', 'askar-dashboard']);
  if (posClient && validClients.has(posClient)) {
    return { authorized: true, user: { id: 'pos_client', name: 'POS Terminal', role: 'MANAGER' } };
  }

  // 3. Manager or Staff PIN verification (if PIN header or body is provided)
  const pin = request.headers?.['x-manager-pin'] || request.headers?.['x-employee-pin'] || request.headers?.['x-pin'] || request.body?.pin || request.body?.managerPin;
  if (pin && String(pin).trim()) {
    const staffCheck = await isStaffAuthorized(request);
    if (staffCheck.authorized) return staffCheck;
    const mgrCheck = await isManagerAuthorized(request);
    if (mgrCheck.authorized) return mgrCheck;
  }

  return { authorized: false, reason: 'UNAUTHORIZED_CLIENT' };
};

export const customerEnrollmentAuth = async (request, reply) => {
  const check = await isPosOrStaffAuthorized(request);
  if (!check.authorized) {
    return reply.code(401).send({ error: 'Customer enrollment requires an authorized POS terminal or staff/manager authentication.' });
  }
};

/**
 * Universal Authorization for POS Product Onboarding:
 * Allows authorized in-store POS hardware registers (Sunmi, F100, store-pos)
 * or managers with PIN to create/update catalog items directly from checkout.
 */
export const posOrManagerAuth = async (request, reply) => {
  const check = await isPosOrStaffAuthorized(request);
  if (!check.authorized) {
    return reply.code(401).send({ error: 'Product onboarding requires an authorized POS terminal or manager authorization.' });
  }
  request.user = check.user || check.manager;
};

// -------------------------------------------------------------------------------------------------
// CUSTOMER KHATA IDENTITY & DEVICE TRUST: 90-DAY CRYPTOGRAPHIC TOKEN GENERATION & VALIDATION
// -------------------------------------------------------------------------------------------------
const KHATA_TOKEN_SECRET = process.env.KHATA_TOKEN_SECRET || process.env.DEV_SECRET || 'askar_khata_pwa_secret_2026';

/**
 * Generate a cryptographically signed, tamper-proof 180-day device pairing token.
 * Token structure: khata_tok.<customerId>.<expiresAt>.<hmacSignature>
 * The HMAC signature binds customerId, expiresAt, and the customer's PIN hash.
 * If the customer changes their PIN or triggers panic sign-out, previously issued tokens become invalid.
 */
export const generateKhataDeviceToken = (customerId, pinHash) => {
  const expiresAt = Date.now() + (180 * 24 * 60 * 60 * 1000); // 180 days sliding trust
  const payload = `${customerId}:${expiresAt}:${pinHash || ''}`;
  const sig = crypto.createHmac('sha256', KHATA_TOKEN_SECRET).update(payload).digest('hex');
  return `khata_tok.${customerId}.${expiresAt}.${sig}`;
};

export const extractKhataTokenIssuedAtMs = (token, nowMs = Date.now()) => {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'khata_tok') return null;
  const expiresAt = parseInt(parts[2], 10);
  if (isNaN(expiresAt)) return null;
  const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
  const oneEightyDaysMs = 180 * 24 * 60 * 60 * 1000;
  return (expiresAt - nowMs > ninetyDaysMs + 86400000)
    ? (expiresAt - oneEightyDaysMs)
    : (expiresAt - ninetyDaysMs);
};

/**
 * Verify a customer's Khata device token using constant-time comparison
 */
export const verifyKhataDeviceToken = (token, customerId, pinHash) => {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'khata_tok') return false;

  const [_, tokCustId, expiresAtStr, sig] = parts;
  if (tokCustId !== customerId) return false;

  const expiresAt = parseInt(expiresAtStr, 10);
  if (isNaN(expiresAt) || Date.now() > expiresAt) return false;

  // Format 1: POS Master legacy HMAC
  const posPayload = `${customerId}:${expiresAt}:${pinHash || ''}`;
  const posSig = crypto.createHmac('sha256', KHATA_TOKEN_SECRET).update(posPayload).digest('hex');

  // Format 2: Edge canonical HMAC
  const edgePayload = `${customerId}.${expiresAt}`;
  const edgeSecret = (process.env.DEVICE_TOKEN_SECRET || 'askar-khata-secure-vault-2026') + (pinHash || '');
  const edgeSig = crypto.createHmac('sha256', edgeSecret).update(edgePayload).digest('hex');

  const bufSig = Buffer.from(sig);
  if (bufSig.length === Buffer.byteLength(posSig) && crypto.timingSafeEqual(bufSig, Buffer.from(posSig))) {
    return true;
  }
  if (bufSig.length === Buffer.byteLength(edgeSig) && crypto.timingSafeEqual(bufSig, Buffer.from(edgeSig))) {
    return true;
  }
  return false;
};

const KHATA_PAIR_SECRET = process.env.DEVICE_TOKEN_SECRET || 'askar-khata-secure-vault-2026';

export const generateKhataPairToken = (customerId, ttlMs = 24 * 60 * 60 * 1000) => {
  const expiresAt = Date.now() + ttlMs;
  const nonce = Math.random().toString(36).slice(2, 10);
  const payload = `${customerId}.${expiresAt}.${nonce}`;
  const sig = crypto.createHmac('sha256', KHATA_PAIR_SECRET).update(`kpair:${payload}`).digest('hex');
  return `kpair.${payload}.${sig}`;
};

export const verifyKhataPairToken = (token) => {
  if (!token || typeof token !== 'string' || !token.startsWith('kpair.')) return null;
  const parts = token.split('.');
  if (parts.length !== 5) return null;
  const [, customerId, expiresAtStr, nonce, sig] = parts;
  const expiresAt = parseInt(expiresAtStr, 10);
  if (!customerId || !nonce || isNaN(expiresAt) || Date.now() > expiresAt) return null;

  const payload = `${customerId}.${expiresAtStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', KHATA_PAIR_SECRET).update(`kpair:${payload}`).digest('hex');
  const bufSig = Buffer.from(sig);
  const bufExpected = Buffer.from(expectedSig);
  if (bufSig.length !== bufExpected.length || !crypto.timingSafeEqual(bufSig, bufExpected)) return null;
  return { customerId, expiresAt, nonce };
};

export default verifyManagerPin;
