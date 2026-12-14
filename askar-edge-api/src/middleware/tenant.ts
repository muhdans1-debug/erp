import type { Context, Next } from 'hono';
import {
  DEFAULT_FLAGSHIP_BRAND,
  getDb,
  resolveStoreRuntime,
  type DbClient,
  type Env,
  type StoreBrandProfile,
  type StoreRuntimeConfig
} from '../db.ts';

export interface TenantContext {
  tenantId: string;
  storeId: string;
  terminalId: string;
  storeDb: DbClient;
  storeBrand: StoreBrandProfile;
  storeRuntime?: StoreRuntimeConfig;
}

const SLUG_REGEX = /^[a-zA-Z0-9_-]{1,48}$/;

export function getSaleTenantSql(tenantId: string, alias = ''): string {
  const col = alias ? `${alias}.tenantId` : 'tenantId';
  if (tenantId === 'tenant_askar_01') {
    return `(${col} = ? OR ${col} = 'tenant_1' OR ${col} IS NULL)`;
  }
  return `(${col} = ? OR ${col} IS NULL)`;
}

export async function tenantMiddleware(c: Context<{ Bindings: Env; Variables: TenantContext }>, next: Next) {
  if (c.get('storeDb')) {
    return next();
  }

  const env = c.env;
  const defaultTenant = env.DEFAULT_TENANT_ID || 'tenant_askar_01';
  const defaultStore = env.DEFAULT_STORE_ID || 'store_askar_01';

  // 1. Resolve and sanitize Tenant ID (Header -> Query -> Default)
  const rawTenant = c.req.header('x-tenant-id')?.trim() || c.req.query('tenantId')?.trim();
  let tenantId = defaultTenant;
  if (rawTenant) {
    if (!SLUG_REGEX.test(rawTenant)) {
      return c.json({ error: 'Invalid x-tenant-id format. Must be 1-48 alphanumeric characters, dashes, or underscores.' }, 400);
    }
    tenantId = rawTenant;
  }

  // 2. Resolve and sanitize Store / Branch ID or Slug
  const rawStore =
    c.req.header('x-store-id')?.trim() ||
    c.req.query('storeId')?.trim() ||
    c.req.query('store')?.trim();
  let storeId = defaultStore;
  if (rawStore) {
    if (!SLUG_REGEX.test(rawStore)) {
      return c.json({ error: 'Invalid x-store-id format. Must be 1-48 alphanumeric characters, dashes, or underscores.' }, 400);
    }
    storeId = rawStore;
  }

  // 3. Resolve and sanitize Terminal / Register ID
  const rawTerminal =
    c.req.header('x-terminal-id')?.trim() ||
    c.req.header('x-register-id')?.trim() ||
    c.req.query('terminalId')?.trim();
  let terminalId = 'R01';
  if (rawTerminal) {
    if (!SLUG_REGEX.test(rawTerminal)) {
      return c.json({ error: 'Invalid x-terminal-id format. Must be 1-48 alphanumeric characters, dashes, or underscores.' }, 400);
    }
    terminalId = rawTerminal;
  }

  // 4. Fast-path for live Flagship Store #1: zero external hop, untouched env.TURSO_URL
  if (storeId === defaultStore || storeId === 'layali' || storeId === 'layali-askar') {
    c.set('tenantId', tenantId);
    c.set('storeId', defaultStore);
    c.set('terminalId', terminalId);
    if (!c.get('storeDb')) {
      c.set('storeDb', getDb(env));
    }
    c.set('storeBrand', DEFAULT_FLAGSHIP_BRAND);
    return next();
  }

  // 5. Dynamic Multi-Tenant Routing for Store #2+
  const lookup = await resolveStoreRuntime(c, storeId);
  if (lookup.status === 'not_found') {
    return c.json({ error: lookup.error, storeId }, 404);
  }
  if (lookup.status === 'suspended') {
    return c.json({ error: lookup.error, code: 'STORE_SUSPENDED', storeId }, 402);
  }
  if (lookup.status !== 'ok') {
    return c.json({ error: lookup.error, storeId }, 503);
  }

  const runtime = lookup.runtime;
  c.set('tenantId', rawTenant ? tenantId : runtime.tenantId);
  c.set('storeId', runtime.storeId);
  c.set('terminalId', terminalId);
  c.set('storeDb', runtime.db);
  c.set('storeBrand', runtime.brandProfile);
  c.set('storeRuntime', runtime);

  await next();
}

export function requirePlanFeature(flagKey: string, upgradeTier = 'PLAN2_LIVE_EYE') {
  return async (c: Context<{ Bindings: Env; Variables: TenantContext }>, next: Next) => {
    const runtime = c.get('storeRuntime');
    if (!runtime || runtime.isDefaultFlagship) {
      return next();
    }
    if (!runtime.licensed || runtime.billingStatus === 'HARD_SUSPENDED') {
      return c.json(
        {
          success: false,
          code: 'STORE_SUSPENDED',
          error: 'Store subscription suspended. Renew in Control Plane or Billing.',
          storeId: runtime.storeId
        },
        402
      );
    }
    if (runtime.billingStatus === 'SOFT_LOCKED' || runtime.featureFlags?.SubscriptionSuspended) {
      return c.json(
        {
          success: false,
          code: 'SUBSCRIPTION_SOFT_LOCKED',
          error: '14-day trial expired or subscription is soft-locked. Renew plan to continue.',
          storeId: runtime.storeId,
          planTier: runtime.planTier
        },
        402
      );
    }
    if (flagKey && runtime.featureFlags?.[flagKey] !== true) {
      return c.json(
        {
          success: false,
          code: 'PLAN_FEATURE_LOCKED',
          error: `Feature "${flagKey}" requires a higher plan tier (${upgradeTier}).`,
          featureFlag: flagKey,
          planTier: runtime.planTier,
          upgradeTier
        },
        403
      );
    }
    return next();
  };
}
