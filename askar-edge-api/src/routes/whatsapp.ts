import { Hono } from 'hono';
import {
  getRequestDb,
  getStoreBrand,
  DEFAULT_FLAGSHIP_BRAND,
  type Env,
  type DbClient,
  type StoreBrandProfile
} from '../db.ts';
import { tenantMiddleware, type TenantContext } from '../middleware/tenant.ts';
import { requireManagerAuth, requirePosOrManagerAuth, generateKhataDeviceTokenEdge, generateKhataPairTokenEdge } from '../middleware/auth.ts';
import { EdgeFifoEngine } from '../services/fifoEngine.ts';
import { ensurePairingTablesEdge, registerCustomerDeviceEdge, revokeCustomerSessionsEdge } from '../services/devicePairing.ts';
import { setCustomerFreezeStateEdge } from '../services/counterAndFreeze.ts';

export const whatsappRouter = new Hono<{ Bindings: Env; Variables: TenantContext }>();

whatsappRouter.use('*', tenantMiddleware);

const GRAPH_API_VERSION = 'v21.0';
const DEFAULT_PWA_URL = 'https://askar-khata-pwa.vercel.app';
const DEFAULT_WEBHOOK_VERIFY_TOKEN = 'askar_layali_webhook_secret_2026';

/**
 * Normalizes phone numbers to standard Bahrain / International format
 * Example inputs: '33419252', '+973 3341 9252', '00973-3341-9252' -> '97333419252'
 */
export function normalizeBahrainPhone(rawPhone: string): string {
  if (!rawPhone) return '';
  const cleaned = String(rawPhone).replace(/\D/g, '');
  if (!cleaned) return '';

  if (cleaned.startsWith('973') && cleaned.length === 11) {
    return cleaned;
  }
  if (cleaned.length === 8) {
    return `973${cleaned}`;
  }
  if (cleaned.length === 9 && cleaned.startsWith('0')) {
    return `973${cleaned.slice(1)}`;
  }
  if (cleaned.startsWith('00')) {
    return cleaned.slice(2);
  }
  return cleaned;
}

/**
 * Gets active WhatsApp configuration from Cloudflare Worker environment bindings
 */
export function getWhatsAppConfig(env: Env) {
  const token = (env.WHATSAPP_TOKEN || '').trim();
  const phoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const wabaId = (env.WHATSAPP_WABA_ID || '').trim();
  const senderDigits = normalizeBahrainPhone((env as any).WHATSAPP_SENDER_PHONE || '+97333419252') || '97333419252';
  const senderPhone = `+${senderDigits}`;
  const whatsappUrl = `https://wa.me/${senderDigits}`;
  const pwaBaseUrl = (env.WHATSAPP_PWA_BASE_URL || DEFAULT_PWA_URL).trim().replace(/\/+$/, '');
  const verifyToken = (env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || DEFAULT_WEBHOOK_VERIFY_TOKEN).trim();

  const isConfigured = Boolean(token && phoneNumberId);
  return {
    token,
    phoneNumberId,
    wabaId,
    senderPhone,
    senderDigits,
    whatsappUrl,
    pwaBaseUrl,
    verifyToken,
    isConfigured
  };
}

/**
 * Shared Meta Graph API v21.0 message dispatcher
 */
async function dispatchMetaPayload(env: Env, toPhone: string, payloadBuilder: (normalizedTo: string) => Record<string, any>) {
  const config = getWhatsAppConfig(env);
  const normalizedTo = normalizeBahrainPhone(toPhone);

  if (!normalizedTo) {
    return { success: false, error: 'Invalid or missing recipient phone number', to: '' };
  }

  const payload = payloadBuilder(normalizedTo);

  if (!config.isConfigured) {
    console.log(`📱 [WhatsApp SIMULATOR] To: +${normalizedTo} (${payload.type})`);
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      to: normalizedTo
    };
  }

  const endpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.phoneNumberId}/messages`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const metaError = data?.error || null;
      const errorMsg = metaError?.message || `HTTP ${res.status} ${res.statusText}`;
      console.warn(`⚠️ [WhatsApp API Warning] Could not dispatch (${payload.type}) to +${normalizedTo}: ${errorMsg}`, metaError || '');
      return {
        success: false,
        simulated: false,
        error: errorMsg,
        metaError,
        to: normalizedTo
      };
    }

    const msgId = data?.messages?.[0]?.id || `wamid.${Date.now()}`;
    console.log(`✅ [WhatsApp LIVE SENT] (${payload.type}) dispatched to +${normalizedTo} (ID: ${msgId})`);
    return {
      success: true,
      simulated: false,
      messageId: msgId,
      to: normalizedTo
    };
  } catch (err: any) {
    return {
      success: false,
      simulated: false,
      error: err?.message || 'Network error',
      to: normalizedTo
    };
  }
}

/**
 * Sends a raw text message via Meta WhatsApp Cloud API
 */
export async function sendWhatsAppMessage(env: Env, toPhone: string, messageBody: string) {
  return dispatchMetaPayload(env, toPhone, (normalizedTo) => ({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'text',
    text: {
      preview_url: true,
      body: messageBody
    }
  }));
}

/**
 * Sends an interactive 1-tap button prompt via Meta WhatsApp Cloud API (inside 24h window)
 */
export async function sendWhatsAppInteractiveButtons(
  env: Env,
  toPhone: string,
  bodyText: string,
  buttons: Array<{ id: string; title: string }>
) {
  return dispatchMetaPayload(env, toPhone, (normalizedTo) => ({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({
          type: 'reply',
          reply: {
            id: b.id,
            title: String(b.title).slice(0, 20)
          }
        }))
      }
    }
  }));
}

/**
 * Sends an approved template message via Meta WhatsApp Cloud API (Bypasses 24h window)
 */
export async function sendWhatsAppTemplateMessage(
  env: Env,
  toPhone: string,
  templateName: string,
  parameters: string[],
  languageCode = 'en'
) {
  return dispatchMetaPayload(env, toPhone, (normalizedTo) => ({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
      components: [
        {
          type: 'body',
          parameters: parameters.map(p => ({
            type: 'text',
            text: String(p || '')
          }))
        }
      ]
    }
  }));
}

/**
 * Logs every WhatsApp dispatch into WhatsAppMessageLog database table
 */
export async function logWhatsAppMessage(db: DbClient, {
  id,
  tenantId = 'tenant_askar_01',
  customerId,
  customerName,
  phone,
  messageType,
  status = 'SENT',
  errorMessage = null,
  pwaLink = null,
  balanceSnapshot = 0.0,
  body = null,
  direction = 'OUTBOUND'
}: {
  id?: string;
  tenantId?: string;
  customerId: string;
  customerName: string;
  phone: string;
  messageType: string;
  status?: string;
  errorMessage?: string | null;
  pwaLink?: string | null;
  balanceSnapshot?: number;
  body?: string | null;
  direction?: string;
}) {
  try {
    const logId = id || `wa_log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await db.execute({
      sql: `INSERT OR REPLACE INTO WhatsAppMessageLog (
        id, tenantId, customerId, customerName, phone, messageType, status,
        sentAt, errorMessage, pwaLink, balanceSnapshot, body, direction, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      args: [
        logId,
        tenantId,
        customerId || 'unknown',
        customerName || '',
        phone || '',
        messageType || 'CUSTOM',
        status,
        errorMessage,
        pwaLink,
        balanceSnapshot,
        body,
        direction || 'OUTBOUND'
      ]
    });
    return logId;
  } catch (err: any) {
    console.warn('⚠️ [WhatsApp Log Error]:', err?.message);
    return null;
  }
}

/**
 * Updates WhatsApp message delivery status from Meta Webhook
 * Lifecycle transitions: SENT -> DELIVERED -> READ (or FAILED)
 */
export async function updateWhatsAppMessageStatus(db: DbClient, {
  wamid,
  status,
  timestamp,
  errorMessage = null
}: {
  wamid: string;
  status: string;
  timestamp?: string | number;
  errorMessage?: string | null;
}) {
  if (!wamid) return false;
  try {
    const normalizedStatus = String(status || '').toUpperCase();
    const tsIso = timestamp
      ? (!isNaN(Number(timestamp)) ? new Date(Number(timestamp) * 1000).toISOString() : new Date(timestamp).toISOString())
      : new Date().toISOString();

    let statusSql = '';
    const args: any[] = [normalizedStatus];

    if (normalizedStatus === 'DELIVERED') {
      statusSql = `, deliveredAt = ?`;
      args.push(tsIso);
    } else if (normalizedStatus === 'READ') {
      statusSql = `, readAt = ?`;
      args.push(tsIso);
    } else if (normalizedStatus === 'FAILED') {
      statusSql = `, failedAt = ?, errorMessage = ?`;
      args.push(tsIso, errorMessage || 'Delivery failed');
    }

    args.push(tsIso, wamid); // for updatedAt and WHERE id = ?

    const res = await db.execute({
      sql: `UPDATE WhatsAppMessageLog SET status = ?${statusSql}, updatedAt = ? WHERE id = ?`,
      args
    });

    return (res.rowsAffected || 0) > 0;
  } catch (err: any) {
    console.warn('⚠️ [WhatsApp Status Update Error]:', err?.message);
    return false;
  }
}

function resolveEdgeStoreBranding(
  options: { storeId?: string; tenantId?: string; brand?: StoreBrandProfile } = {}
) {
  const storeId = String(options.storeId || 'store_askar_01').trim() || 'store_askar_01';
  const tenantId = String(options.tenantId || (storeId === 'store_askar_01' ? 'tenant_askar_01' : `tenant_${storeId.replace(/^store_/, '')}`)).trim();
  const brand = options.brand || DEFAULT_FLAGSHIP_BRAND;
  const isFlagship = storeId === 'store_askar_01';
  const displayName = isFlagship ? 'Layali Askar Supermarket' : (brand.displayName || storeId);
  const storeTitleHeader = isFlagship ? 'Layali Askar Supermarket | أسواق ليالي عسكر' : displayName;
  const storeColdstoreHeader = isFlagship ? 'Layali Askar Coldstore' : displayName;
  const storeFooterEn = isFlagship ? 'Layali Askar Supermarket, Bahrain' : `${displayName}, Bahrain`;
  const storeColdstoreFooter = isFlagship ? 'Layali Askar Coldstore, Bahrain' : `${displayName}, Bahrain`;
  const appendStoreQuery = (rawUrl: string) => {
    if (!rawUrl || isFlagship) return rawUrl;
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}store=${encodeURIComponent(storeId)}`;
  };
  return {
    storeId,
    tenantId,
    brand,
    isFlagship,
    displayName,
    storeTitleHeader,
    storeColdstoreHeader,
    storeFooterEn,
    storeColdstoreFooter,
    appendStoreQuery
  };
}

function getEdgeStoreOptions(c: any) {
  return {
    storeId: (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01',
    tenantId: (c.get('tenantId') as string) || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01',
    brand: getStoreBrand(c)
  };
}

/**
 * 1. ONBOARDING MESSAGE (Message 1)
 */
export async function sendOnboardingMessage(
  env: Env,
  db: DbClient,
  customer: any,
  options: { force?: boolean; tenantId?: string; storeId?: string; brand?: StoreBrandProfile } = {}
) {
  if (!customer) return { success: false, error: 'No customer provided' };

  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id || customer.access_token;
  const config = getWhatsAppConfig(env);
  const storeCtx = resolveEdgeStoreBranding(options);
  const pairToken = await generateKhataPairTokenEdge(customerId, env.DEVICE_TOKEN_SECRET, 7 * 24 * 60 * 60 * 1000);
  const pwaTabLink = storeCtx.appendStoreQuery(`${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(pairToken)}`);
  const apkDownloadLink = `${config.pwaBaseUrl}/layali-khata.apk`;
  const balance = Number(customer.balance || 0);
  const force = Boolean(options?.force);

  // Idempotency: Skip if onboarding message was already successfully sent (unless force=true)
  if (!force) {
    try {
      const existingLog = await db.execute({
        sql: `SELECT id FROM WhatsAppMessageLog 
              WHERE customerId = ? 
                AND messageType = 'ONBOARDING' 
                AND status IN ('SENT', 'DELIVERED', 'READ') 
                AND body LIKE 'Template %'
              LIMIT 1`,
        args: [customerId]
      });
      if (existingLog.rows && existingLog.rows.length > 0) {
        console.log(`ℹ️ [WhatsApp Onboarding] Customer "${custName}" already received onboarding message. Skipping duplicate.`);
        return { success: true, skipped: true, logId: (existingLog.rows[0] as any).id };
      }
    } catch {}
  }

  if (!phone || String(phone).trim().length < 7) {
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage(db, {
      id: failId,
      tenantId: storeCtx.tenantId,
      customerId,
      customerName: custName,
      phone: '',
      messageType: 'ONBOARDING',
      status: 'FAILED',
      errorMessage: 'Customer has no valid phone number registered',
      pwaLink: pwaTabLink,
      balanceSnapshot: balance
    });
    return { success: false, error: 'Customer has no valid phone number registered', logId: failId };
  }

  // Format parameter 2 to include Tab URL, Balance snapshot, and Android App link
  const formattedBal = balance > 0 ? ` (Balance: BD ${balance.toFixed(3)})` : '';
  const tabWithAppLink = `${pwaTabLink}${formattedBal} | App: ${apkDownloadLink}`;

  const messageText =
    `🛒 *${storeCtx.storeTitleHeader}*\n\n` +
    `Hello *${custName}*,\n` +
    `Your Khata grocery ledger is ready!\n\n` +
    (balance > 0 ? `💰 *Current Balance:* *BD ${balance.toFixed(3)}*\n\n` : '') +
    `📱 *Open Digital Khata Tab:*\n${pwaTabLink}\n\n` +
    `📲 *Download ${storeCtx.isFlagship ? 'Layali' : storeCtx.displayName} Android App (Never logs out):*\n${apkDownloadLink}\n\n` +
    `✨ *No passwords or PINs required — 1 tap access.*\n\n` +
    `Thank you for shopping with us!\n` +
    `*${storeCtx.storeFooterEn}*`;

  // 1. Send official Meta-approved Utility template "layali_onboarding" (guaranteed delivery outside 24h window)
  let sendRes = await sendWhatsAppTemplateMessage(env, phone, 'layali_onboarding', [custName, tabWithAppLink], 'en');
  let finalBody = `Template layali_onboarding [${custName}, ${tabWithAppLink}]`;

  // 2. Fallback to free-form text if template fails
  if (!sendRes.success) {
    console.log(`ℹ️ [WhatsApp Fallback] Template not ready, attempting plain text dispatch to +${phone}...`);
    sendRes = await sendWhatsAppMessage(env, phone, messageText);
    finalBody = messageText;
  } else {
    // Template succeeded — also try to send rich card if 24h window is open
    try { await sendWhatsAppMessage(env, phone, messageText); } catch {}
  }

  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage(db, {
    id: logId,
    tenantId: storeCtx.tenantId,
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: 'ONBOARDING',
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: pwaTabLink,
    balanceSnapshot: balance,
    body: finalBody,
    direction: 'OUTBOUND'
  });

  return {
    ...sendRes,
    logId
  };
}

/**
 * 2. PRE-PAYROLL / PRE-PAYDAY STATEMENT MESSAGE (Message 2)
 */
export async function sendPrePaydayStatementMessage(
  env: Env,
  db: DbClient,
  customer: any,
  balanceAmount?: number,
  options: { tenantId?: string; storeId?: string; brand?: StoreBrandProfile } = {}
) {
  if (!customer) return { success: false, error: 'No customer provided' };

  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id || customer.access_token;
  const config = getWhatsAppConfig(env);
  const storeCtx = resolveEdgeStoreBranding(options);
  const pairToken = await generateKhataPairTokenEdge(customerId, env.DEVICE_TOKEN_SECRET, 7 * 24 * 60 * 60 * 1000);
  const pwaTabLink = storeCtx.appendStoreQuery(`${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(pairToken)}`);
  const pwaStatementLink = storeCtx.appendStoreQuery(`${config.pwaBaseUrl}/statement/${encodeURIComponent(customerId)}`);
  const balNum = Number(balanceAmount !== undefined ? balanceAmount : (customer.balance || 0));
  const formattedBal = balNum.toFixed(3);

  if (!phone || String(phone).trim().length < 7) {
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage(db, {
      id: failId,
      tenantId: storeCtx.tenantId,
      customerId,
      customerName: custName,
      phone: '',
      messageType: 'PRE_PAYDAY_STATEMENT',
      status: 'FAILED',
      errorMessage: 'Customer has no valid phone number registered',
      pwaLink: pwaStatementLink,
      balanceSnapshot: balNum
    });
    return { success: false, error: 'Customer has no valid phone number registered', logId: failId };
  }

  const messageText =
    `📋 *${storeCtx.storeColdstoreHeader}*

Hello *${custName}*,
Reminder: Tomorrow is salary / payday.

💰 *Total Bill Due:* *BD ${formattedBal}*

📄 *View Bill & Download PDF:*
${pwaStatementLink}

📱 *Open Digital Card:*
${pwaTabLink}

📲 *Download ${storeCtx.isFlagship ? 'Layali' : storeCtx.displayName} Android App:*
${config.pwaBaseUrl}/layali-khata.apk

You can pay at the counter or via BenefitPay.
Thank you!
*${storeCtx.storeColdstoreFooter}*`;

  let sendRes = await sendWhatsAppTemplateMessage(
    env,
    phone,
    'layali_pre_payday_statement',
    [custName, `BD ${formattedBal}`, pwaStatementLink],
    'en'
  );
  let finalBody = `Template layali_pre_payday_statement [${custName}, BD ${formattedBal}, ${pwaStatementLink}]`;

  if (!sendRes.success) {
    sendRes = await sendWhatsAppMessage(env, phone, messageText);
    finalBody = messageText;
  } else {
    try { await sendWhatsAppMessage(env, phone, messageText); } catch {}
  }

  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage(db, {
    id: logId,
    tenantId: storeCtx.tenantId,
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: 'PRE_PAYDAY_STATEMENT',
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: pwaStatementLink,
    balanceSnapshot: balNum,
    body: finalBody,
    direction: 'OUTBOUND'
  });

  return {
    ...sendRes,
    logId
  };
}

/**
 * Pre-Payday Batch Runner
 */
export async function runPrePaydayBatch(
  env: Env,
  db: DbClient,
  options: { storeId?: string; tenantId?: string; brand?: StoreBrandProfile } = {}
) {
  const now = new Date();
  const bahrainOffsetMs = 3 * 60 * 60 * 1000;
  const bahrainNow = new Date(now.getTime() + bahrainOffsetMs);
  const tomorrow = new Date(bahrainNow.getTime() + 24 * 60 * 60 * 1000);

  const tomorrowDayOfMonth = tomorrow.getUTCDate();
  const todayDateStr = bahrainNow.toISOString().slice(0, 10);

  try {
    const res = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(balance, 0.0) AS balance, 
                   COALESCE(payday_day_of_month, 28) AS payday_day_of_month,
                   last_pre_payday_whatsapp_date
            FROM Customer
            WHERE COALESCE(payday_day_of_month, 28) = ?
              AND phone IS NOT NULL 
              AND TRIM(phone) != ''
              AND COALESCE(balance, 0.0) > 0
              AND (last_pre_payday_whatsapp_date IS NULL OR last_pre_payday_whatsapp_date != ?)`,
      args: [tomorrowDayOfMonth, todayDateStr]
    });

    const candidates = res.rows || [];
    const results: any[] = [];
    for (const customer of candidates) {
      const sendRes = await sendPrePaydayStatementMessage(env, db, customer, Number(customer.balance || 0), options);
      if (sendRes.success) {
        await db.execute({
          sql: `UPDATE Customer SET last_pre_payday_whatsapp_date = ? WHERE id = ?`,
          args: [todayDateStr, customer.id]
        }).catch(() => { });
      }
      results.push({
        customerId: customer.id,
        name: customer.name,
        phone: customer.phone,
        balance: customer.balance,
        status: sendRes.success ? 'SENT' : 'FAILED',
        error: sendRes.error || null,
        messageId: (sendRes as any).messageId || null
      });
    }

    return {
      success: true,
      todayDate: todayDateStr,
      targetPayday: tomorrowDayOfMonth,
      totalChecked: candidates.length,
      dispatched: results.filter(r => r.status === 'SENT').length,
      details: results
    };
  } catch (err: any) {
    console.error('❌ [WhatsApp Pre-Payday Error]:', err);
    return { success: false, error: err?.message };
  }
}

/**
 * Batch Onboards Existing Customers
 */
export async function batchOnboardExistingCustomers(env: Env, db: DbClient, {
  dryRun = false,
  limit = 200,
  offset = 0,
  delayMs = 200,
  force = false,
  storeId,
  tenantId,
  brand
}: {
  dryRun?: boolean;
  limit?: number;
  offset?: number;
  delayMs?: number;
  force?: boolean;
  storeId?: string;
  tenantId?: string;
  brand?: StoreBrandProfile;
} = {}) {
  try {
    const query = `
      SELECT c.id, c.name, c.phone, COALESCE(c.balance, 0.0) AS balance,
             (SELECT COUNT(*) FROM WhatsAppMessageLog l 
              WHERE l.customerId = c.id 
                AND l.messageType = 'ONBOARDING' 
                AND l.status IN ('SENT', 'DELIVERED', 'READ')
                AND l.body LIKE 'Template %') AS onboardedCount
      FROM Customer c
      WHERE (c.is_active = 1 OR c.is_active IS NULL)
        AND LOWER(COALESCE(c.name, '')) NOT LIKE '%verification%'
      ORDER BY c.name ASC
    `;
    const res = await db.execute(query);
    const allCustomers = res.rows || [];

    const needingOnboard = force
      ? allCustomers
      : allCustomers.filter(c => Number(c.onboardedCount || 0) === 0);
    const withPhone = needingOnboard.filter(c => c.phone && String(c.phone).trim().length >= 7);
    const missingPhone = needingOnboard.filter(c => !c.phone || String(c.phone).trim().length < 7);

    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        totalCustomers: allCustomers.length,
        alreadyOnboardedCount: allCustomers.length - needingOnboard.length,
        eligibleToSend: withPhone.length,
        missingPhoneCount: missingPhone.length,
        eligibleCustomers: withPhone.map(c => ({
          id: c.id,
          name: c.name,
          phone: c.phone,
          balance: c.balance
        })),
        missingPhoneCustomers: missingPhone.slice(0, 50).map(c => ({
          id: c.id,
          name: c.name,
          balance: c.balance
        }))
      };
    }

    const targetBatch = withPhone.slice(offset, offset + limit);
    const results: any[] = [];
    let sentCount = 0;
    let failCount = 0;

    for (const customer of targetBatch) {
      const sendRes = await sendOnboardingMessage(env, db, customer, { storeId, tenantId, brand });
      if (sendRes.success) {
        sentCount++;
      } else {
        failCount++;
      }
      results.push({
        customerId: customer.id,
        name: customer.name,
        phone: customer.phone,
        success: sendRes.success,
        messageId: (sendRes as any).messageId || null,
        error: sendRes.error || null
      });

      if (delayMs > 0 && targetBatch.length > 1) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }

    return {
      success: true,
      dryRun: false,
      totalCustomers: allCustomers.length,
      alreadyOnboardedCount: allCustomers.length - needingOnboard.length,
      attemptedCount: targetBatch.length,
      sentCount,
      failCount,
      missingPhoneCount: missingPhone.length,
      offset,
      remainingCount: Math.max(0, withPhone.length - (offset + targetBatch.length)),
      hasMore: (offset + targetBatch.length) < withPhone.length,
      results
    };
  } catch (err: any) {
    console.error('❌ [WhatsApp Batch Onboarding Error]:', err);
    return { success: false, error: err?.message };
  }
}

/**
 * WhatsApp Delivery Analytics & Telemetry Engine
 */
export async function getWhatsAppAnalytics(db: DbClient) {
  try {
    const statsRes = await db.execute(`
      SELECT 
        COUNT(*) AS totalLogged,
        SUM(CASE WHEN status IN ('SENT', 'DELIVERED', 'READ') THEN 1 ELSE 0 END) AS totalSent,
        SUM(CASE WHEN status IN ('DELIVERED', 'READ') THEN 1 ELSE 0 END) AS totalDelivered,
        SUM(CASE WHEN status = 'READ' THEN 1 ELSE 0 END) AS totalRead,
        SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS totalFailed
      FROM WhatsAppMessageLog
    `);
    const stats = statsRes.rows?.[0] || {};
    const totalSent = Number(stats.totalSent || 0);
    const totalDelivered = Number(stats.totalDelivered || 0);
    const totalRead = Number(stats.totalRead || 0);
    const totalFailed = Number(stats.totalFailed || 0);
    const totalLogged = Number(stats.totalLogged || 0);

    const custRes = await db.execute(`
      SELECT 
        COUNT(*) AS totalCustomers,
        SUM(CASE WHEN phone IS NOT NULL AND TRIM(phone) != '' THEN 1 ELSE 0 END) AS customersWithPhone
      FROM Customer
    `);
    const custStats = custRes.rows?.[0] || {};
    const totalCustomers = Number(custStats.totalCustomers || 0);
    const customersWithPhone = Number(custStats.customersWithPhone || 0);
    const customersWithoutPhone = Math.max(0, totalCustomers - customersWithPhone);

    const onboardedRes = await db.execute(`
      SELECT COUNT(DISTINCT customerId) AS onboardedCustomers
      FROM WhatsAppMessageLog
      WHERE messageType = 'ONBOARDING' AND status IN ('SENT', 'DELIVERED', 'READ')
    `);
    const onboardedCustomers = Number(onboardedRes.rows?.[0]?.onboardedCustomers || 0);

    const deliveryRatePct = totalSent > 0 ? ((totalDelivered / totalSent) * 100).toFixed(1) : '100.0';
    const readRatePct = totalDelivered > 0 ? ((totalRead / totalDelivered) * 100).toFixed(1) : '0.0';
    const phoneCoveragePct = totalCustomers > 0 ? ((customersWithPhone / totalCustomers) * 100).toFixed(1) : '0.0';

    const typeRes = await db.execute(`
      SELECT messageType, COUNT(*) as count 
      FROM WhatsAppMessageLog 
      GROUP BY messageType
    `);
    const breakdownByType: Record<string, number> = {};
    (typeRes.rows || []).forEach(r => {
      breakdownByType[String(r.messageType)] = Number(r.count);
    });

    const logsRes = await db.execute(`
      SELECT id, tenantId, customerId, customerName, phone, messageType, status,
             sentAt, deliveredAt, readAt, failedAt, errorMessage, pwaLink, balanceSnapshot, createdAt
      FROM WhatsAppMessageLog
      ORDER BY createdAt DESC
      LIMIT 100
    `);

    return {
      success: true,
      metrics: {
        totalSent,
        totalDelivered,
        totalRead,
        totalFailed,
        totalLogged,
        deliveryRatePct: Number(deliveryRatePct),
        readRatePct: Number(readRatePct),
        totalCustomers,
        customersWithPhone,
        customersWithoutPhone,
        phoneCoveragePct: Number(phoneCoveragePct),
        onboardedCustomers
      },
      breakdownByType,
      recentLogs: logsRes.rows || []
    };
  } catch (err: any) {
    console.error('❌ [WhatsApp Analytics Error]:', err);
    return { success: false, error: err?.message };
  }
}

/**
 * Retries a previously failed message
 */
export async function retryFailedMessage(
  env: Env,
  db: DbClient,
  logId: string,
  options: { storeId?: string; tenantId?: string; brand?: StoreBrandProfile } = {}
) {
  try {
    const res = await db.execute({
      sql: `SELECT * FROM WhatsAppMessageLog WHERE id = ? LIMIT 1`,
      args: [logId]
    });
    const logEntry: any = res.rows?.[0];
    if (!logEntry) {
      return { success: false, error: 'Message log not found' };
    }

    const custRes = await db.execute({
      sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`,
      args: [logEntry.customerId]
    });
    const customer: any = custRes.rows?.[0];
    if (!customer) {
      return { success: false, error: 'Associated customer not found in database' };
    }

    let retryRes: any;
    if (logEntry.messageType === 'ONBOARDING') {
      retryRes = await sendOnboardingMessage(env, db, customer, options);
    } else {
      retryRes = await sendPrePaydayStatementMessage(env, db, customer, logEntry.balanceSnapshot || customer.balance, options);
    }

    return {
      success: retryRes.success,
      originalLogId: logId,
      newResult: retryRes
    };
  } catch (err: any) {
    return { success: false, error: err?.message };
  }
}

/* ========================================================================= */
/*                          HONO ROUTE DEFINITIONS                           */
/* ========================================================================= */

// 1. WhatsApp Configuration & Service Status
whatsappRouter.get('/status', async (c) => {
  const config = getWhatsAppConfig(c.env);
  return c.json({
    success: true,
    service: 'Meta WhatsApp Cloud API (v21.0)',
    isConfigured: config.isConfigured,
    phoneNumberId: config.phoneNumberId ? `...${config.phoneNumberId.slice(-4)}` : null,
    wabaId: config.wabaId ? `...${config.wabaId.slice(-4)}` : null,
    senderPhone: config.senderPhone,
    senderDigits: config.senderDigits,
    whatsappUrl: config.whatsappUrl,
    pwaBaseUrl: config.pwaBaseUrl,
    mode: config.isConfigured ? 'LIVE_META' : 'SIMULATION'
  });
});

// 2. Meta Webhook Verification Endpoint (GET)
whatsappRouter.get('/webhook', async (c) => {
  const config = getWhatsAppConfig(c.env);
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (mode === 'subscribe' && token === config.verifyToken) {
    console.log('✅ [WhatsApp Webhook] Meta challenge successfully verified on Edge Worker.');
    return c.text(challenge || '', 200);
  } else {
    console.warn('⚠️ [WhatsApp Webhook] Verification token mismatch:', { mode, tokenReceived: token });
    return c.text('Forbidden: Token mismatch', 403);
  }
});

// 3. Meta Webhook Event Notification Endpoint (POST)
whatsappRouter.post('/webhook', async (c) => {
  try {
    const db = getRequestDb(c);
    const body: any = await c.req.json().catch(() => ({}));
    const entries = body.entry || [];
    let processedCount = 0;

    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const val = change.value || {};

        if (val.statuses && Array.isArray(val.statuses)) {
          for (const st of val.statuses) {
            const wamid = st.id;
            const rawStatus = (st.status || '').toUpperCase();
            const timestamp = st.timestamp;
            const errorMessage = st.errors ? JSON.stringify(st.errors) : null;

            if (wamid && rawStatus) {
              await updateWhatsAppMessageStatus(db, {
                wamid,
                status: rawStatus,
                timestamp,
                errorMessage
              });
              processedCount++;
            }
          }
        }

        if (val.messages && Array.isArray(val.messages)) {
          for (const msg of val.messages) {
            const fromPhone = normalizeBahrainPhone(msg.from);
            const buttonReplyId = msg.interactive?.button_reply?.id || '';
            const buttonReplyTitle = msg.interactive?.button_reply?.title || '';
            const msgText = buttonReplyTitle || msg.text?.body || (msg.type ? `[${msg.type.toUpperCase()}]` : 'Message');
            const msgId = msg.id || `inbound_${Date.now()}`;
            console.log(`💬 [WhatsApp Inbound from +${fromPhone}]:`, msgText, buttonReplyId || '');

            try {
              const nationalDigits = fromPhone.replace(/^973/, '');
              const custRes = await db.execute({
                sql: `SELECT id, name, COALESCE(balance, 0) as balance, COALESCE(khataPin, khata_pin, pin) as pinCode FROM Customer 
                      WHERE REPLACE(REPLACE(REPLACE(REPLACE(phone, '+', ''), ' ', ''), '-', ''), '(', '') LIKE ?
                         OR REPLACE(REPLACE(REPLACE(REPLACE(phone, '+', ''), ' ', ''), '-', ''), '(', '') LIKE ?
                      ORDER BY
                        CASE WHEN LOWER(COALESCE(name, '')) LIKE '%verification%' THEN 1 ELSE 0 END ASC,
                        ABS(COALESCE(balance, 0)) DESC,
                        updatedAt DESC
                      LIMIT 1`,
                args: [`%${fromPhone}%`, `%${nationalDigits}%`]
              });
              const cust: any = custRes.rows?.[0];
              const customerId = cust?.id || `anon_${fromPhone}`;
              const customerName = cust?.name || `Customer (+${fromPhone})`;
              const balance = Number(cust?.balance || 0);

              await db.execute({
                sql: `INSERT OR REPLACE INTO WhatsAppMessageLog (
                  id, tenantId, customerId, customerName, phone, messageType, status,
                  sentAt, deliveredAt, readAt, body, direction, balanceSnapshot, createdAt, updatedAt
                ) VALUES (?, 'tenant_askar_01', ?, ?, ?, 'INBOUND_CHAT', 'READ', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, 'INBOUND', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                args: [msgId, customerId, customerName, fromPhone, msgText, balance]
              });
              processedCount++;

              // Handle 1-Tap Bind Confirmation (Interactive Button OR "APPROVE <CODE>" text)
              const approveTextMatch = String(msg.text?.body || '').trim().match(/^APPROVE\s+([A-Z0-9]{4,8})$/i);
              const denyTextMatch = String(msg.text?.body || '').trim().match(/^DENY\s+([A-Z0-9]{4,8})$/i);
              const isButtonApprove = buttonReplyId.startsWith('BIND_APPROVE:');
              const isButtonDeny = buttonReplyId.startsWith('BIND_DENY:');

              if (isButtonApprove || isButtonDeny || approveTextMatch || denyTextMatch) {
                try {
                  const reqId = isButtonApprove
                    ? buttonReplyId.slice('BIND_APPROVE:'.length)
                    : isButtonDeny
                      ? buttonReplyId.slice('BIND_DENY:'.length)
                      : null;
                  const shortCode = approveTextMatch?.[1]?.toUpperCase() || denyTextMatch?.[1]?.toUpperCase() || null;
                  const isApprove = isButtonApprove || Boolean(approveTextMatch);

                  await ensurePairingTablesEdge(db);
                  const pendingRes = reqId
                    ? await db.execute({
                        sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? AND status = 'PENDING' LIMIT 1`,
                        args: [reqId]
                      })
                    : await db.execute({
                        sql: `SELECT * FROM KhataDeviceBindRequest WHERE shortCode = ? AND status = 'PENDING' ORDER BY createdAt DESC LIMIT 1`,
                        args: [shortCode]
                      });

                  const bindReq: any = pendingRes.rows?.[0];
                  if (bindReq) {
                    const reqDigits = normalizeBahrainPhone(bindReq.phone || '');
                    const phoneMatches = !reqDigits || reqDigits === fromPhone || reqDigits.endsWith(nationalDigits);
                    if (phoneMatches) {
                      const reqCustId = String(bindReq.customerId);
                      if (isApprove) {
                        const approvedVia = isButtonApprove ? 'WA_BUTTON' : 'WA_TEXT';
                        await registerCustomerDeviceEdge(db, {
                          customerId: reqCustId,
                          deviceId: bindReq.deviceId || undefined,
                          deviceLabel: bindReq.deviceLabel || 'Layali Khata Phone',
                          boundVia: approvedVia
                        });
                        const pinCode = String(cust?.pinCode || '1234').trim();
                        const deviceToken = await generateKhataDeviceTokenEdge(reqCustId, pinCode, c.env.DEVICE_TOKEN_SECRET);
                        await db.execute({
                          sql: `UPDATE KhataDeviceBindRequest SET status = 'APPROVED', approvedBy = ?, deviceToken = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
                          args: [approvedVia, deviceToken, bindReq.id]
                        });
                        const config = getWhatsAppConfig(c.env);
                        const pairTok = await generateKhataPairTokenEdge(reqCustId, c.env.DEVICE_TOKEN_SECRET, 24 * 60 * 60 * 1000);
                        const pairUrl = `${config.pwaBaseUrl}/tab/${encodeURIComponent(reqCustId)}?pair=${encodeURIComponent(pairTok)}`;
                        await sendWhatsAppMessage(
                          c.env,
                          fromPhone,
                          `✅ *Verified! / تم التحقق بنجاح*\n\nHello *${bindReq.customerName || customerName}*,\nYour Layali Khata app is now connected to *${bindReq.deviceLabel || 'this phone'}*.\n\nReturn to the **Layali** app, or tap below to open your card:\n${pairUrl}\n\n_Not you? Reply FREEZE anytime to sign out all phones._`
                        );
                      } else {
                        await db.execute({
                          sql: `UPDATE KhataDeviceBindRequest SET status = 'DENIED', approvedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
                          args: [isButtonDeny ? 'WA_BUTTON' : 'WA_TEXT', bindReq.id]
                        });
                        await sendWhatsAppMessage(
                          c.env,
                          fromPhone,
                          `🛡️ *Blocked for Your Safety*\nThe login request for *${bindReq.customerName || customerName}* was denied. Your Khata account remains protected.`
                        );
                      }
                      continue;
                    }
                  }
                } catch (bindErr: any) {
                  console.warn('⚠️ [WhatsApp Bind Webhook Error]:', bindErr?.message);
                }
              }

              // Self-Service Panic Kill ("FREEZE" / "LOCK" / "LOGOUT ALL"): revokes phone sessions AND locks physical NFC card
              const freezeMatch = String(msg.text?.body || '').trim().match(/^(FREEZE|LOCK|LOGOUT ALL)$/i);
              if (freezeMatch && cust?.id) {
                try {
                  await revokeCustomerSessionsEdge(db, { customerId: String(cust.id) });
                  await setCustomerFreezeStateEdge(db, {
                    customerId: String(cust.id),
                    freeze: true,
                    reason: 'WHATSAPP_PANIC',
                    actor: fromPhone,
                    channel: 'WHATSAPP'
                  });
                  await sendWhatsAppMessage(
                    c.env,
                    fromPhone,
                    `🛡️ *Full Panic Lock Activated*\n\nHello *${customerName}*,\n1. All signed-in phones & browsers have been signed out.\n2. Your Khata & NFC card are now *FROZEN* against in-store purchases.\n\nVisit the cashier or open your verified Khata app with your PIN whenever you want to unlock.`
                  );
                  continue;
                } catch {}
              }

              // Self-Serve Merchant Onboarding 1-Tap Verification ("ONBOARD <CODE>")
              const onboardMatch = String(msg.text?.body || '').trim().match(/^ONBOARD[\s:-]+([A-Z0-9]{6,10})$/i);
              if (onboardMatch && c.env.CONTROL_API) {
                try {
                  const challengeCode = onboardMatch[1].toUpperCase();
                  const ctrlRes = await c.env.CONTROL_API.fetch('https://control-internal/internal/onboarding/wa-verified', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code: challengeCode, fromPhone })
                  });
                  const ctrlData = (await ctrlRes.json().catch(() => ({}))) as any;
                  if (ctrlRes.ok && ctrlData?.ok) {
                    await sendWhatsAppMessage(
                      c.env,
                      fromPhone,
                      `✅ *Store Owner Verified!*\n\nYour store *${ctrlData.storeName || 'Askar Store'}* is authorized.\nReturn to *Askar POS* to select your plan and launch your 14-day trial immediately.`
                    );
                  } else if (ctrlData?.reason === 'PHONE_MISMATCH') {
                    await sendWhatsAppMessage(
                      c.env,
                      fromPhone,
                      `⚠️ *WhatsApp Number Mismatch*\nPlease send this verification from your registered owner phone ending in *${ctrlData.expectedSuffix || '****'}*.`
                    );
                  } else {
                    await sendWhatsAppMessage(
                      c.env,
                      fromPhone,
                      `⚠️ Verification code *${challengeCode}* expired or was not found. Request a fresh verification link on the Askar POS setup screen.`
                    );
                  }
                  continue;
                } catch (onboardErr: any) {
                  console.warn('⚠️ [WhatsApp Onboard Webhook Error]:', onboardErr?.message);
                }
              }

              // Auto-reply with permanent Meta-approved template layali_onboarding + signed 1-tap pairing link
              try {
                const config = getWhatsAppConfig(c.env);
                const pairToken = cust?.id
                  ? await generateKhataPairTokenEdge(customerId, c.env.DEVICE_TOKEN_SECRET, 7 * 24 * 60 * 60 * 1000)
                  : '';
                const tabUrl = pairToken
                  ? `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(pairToken)}`
                  : `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}`;
                const statementUrl = `${config.pwaBaseUrl}/statement/${encodeURIComponent(customerId)}`;
                const apkUrl = `${config.pwaBaseUrl}/layali-khata.apk`;
                const formattedBal = balance.toFixed(3);

                // 1. Send permanent Meta-approved template (Guaranteed 100% delivery anytime)
                const tmplRes = await sendWhatsAppTemplateMessage(c.env, fromPhone, 'layali_onboarding', [customerName, tabUrl], 'en');
                if (tmplRes?.messageId) {
                  await db.execute({
                    sql: `INSERT OR REPLACE INTO WhatsAppMessageLog (
                      id, tenantId, customerId, customerName, phone, messageType, status,
                      sentAt, body, direction, balanceSnapshot, pwaLink, createdAt, updatedAt
                    ) VALUES (?, 'tenant_askar_01', ?, ?, ?, 'ONBOARDING', 'SENT', CURRENT_TIMESTAMP, ?, 'OUTBOUND', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                    args: [tmplRes.messageId, customerId, customerName, fromPhone, `Template layali_onboarding [${customerName}, ${tabUrl}]`, balance, tabUrl]
                  }).catch(() => {});
                }

                // 2. Also send rich interactive message with Balance, PDF Statement & APK download
                const replyText =
                  `🛒 *Layali Askar Supermarket | أسواق ليالي عسكر*\n\n` +
                  `Hello *${customerName}*,\n` +
                  `Here is your private verified Khata access link:\n\n` +
                  `💰 *Current Balance:* *BD ${formattedBal}*\n\n` +
                  `📱 *Tap to Open & Connect Your Card (1 Tap):*\n${tabUrl}\n\n` +
                  `📄 *View Itemized Bill & Download PDF:*\n${statementUrl}\n\n` +
                  `📲 *Download Layali Android App (Never logs out):*\n${apkUrl}\n\n` +
                  `✨ *No passwords or PINs required.*\n\n` +
                  `Thank you for shopping with us!\n` +
                  `*Layali Askar Coldstore, Bahrain*`;

                const sendResult = await sendWhatsAppMessage(c.env, fromPhone, replyText);
                if (sendResult?.messageId) {
                  await db.execute({
                    sql: `INSERT OR REPLACE INTO WhatsAppMessageLog (
                      id, tenantId, customerId, customerName, phone, messageType, status,
                      sentAt, body, direction, balanceSnapshot, pwaLink, createdAt, updatedAt
                    ) VALUES (?, 'tenant_askar_01', ?, ?, ?, 'AUTO_REPLY', 'SENT', CURRENT_TIMESTAMP, ?, 'OUTBOUND', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                    args: [sendResult.messageId, customerId, customerName, fromPhone, replyText, balance, tabUrl]
                  }).catch((e: any) => console.warn('Failed to log outbound auto-reply:', e.message));
                }
              } catch (replyErr: any) {
                console.warn('⚠️ [WhatsApp Auto-Reply Error]:', replyErr?.message);
              }
            } catch (inboundErr: any) {
              console.warn('⚠️ [WhatsApp Inbound Save Error]:', inboundErr?.message);
            }
          }
        }
      }
    }

    return c.json({ success: true, processed: processedCount }, 200);
  } catch (err: any) {
    console.error('❌ [WhatsApp Webhook Error]:', err);
    return c.json({ success: false, error: err?.message }, 200);
  }
});

// 4. WhatsApp Delivery Analytics & KPI Telemetry
whatsappRouter.get('/analytics', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const analytics = await getWhatsAppAnalytics(db);
  return c.json(analytics);
});

// 5. Batch Onboarding for Existing Customers (Preview & Run)
whatsappRouter.post('/batch-onboard-existing', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const body: any = await c.req.json().catch(() => ({}));
  const { dryRun = false, limit = 200, offset = 0, delayMs = 200, force = false } = body;

  const result = await batchOnboardExistingCustomers(c.env, db, {
    dryRun: Boolean(dryRun),
    limit: Number(limit) || 200,
    offset: Number(offset) || 0,
    delayMs: Number(delayMs) || 200,
    force: Boolean(force),
    ...getEdgeStoreOptions(c)
  });

  return c.json(result);
});

// 6. Retry / Resend a Message
whatsappRouter.post('/retry/:logId', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const logId = c.req.param('logId') || '';
  const result = await retryFailedMessage(c.env, db, logId, getEdgeStoreOptions(c));
  return c.json(result);
});

// 7. Manual Trigger: Send Onboarding Message (Message 1)
whatsappRouter.post('/send-onboarding/:customerId', requirePosOrManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('customerId') || '';
  const body: any = await c.req.json().catch(() => ({}));
  const force = body?.force !== false;

  const custRes = await db.execute({
    sql: `SELECT id, name, phone, COALESCE(balance, 0.0) AS balance FROM Customer WHERE id = ? LIMIT 1`,
    args: [customerId]
  });
  const customer: any = custRes.rows?.[0];
  if (!customer) {
    return c.json({ success: false, error: 'Customer not found' }, 404);
  }

  const res = await sendOnboardingMessage(c.env, db, customer, { force, ...getEdgeStoreOptions(c) });
  return c.json(res);
});

// 8. Manual Trigger: Send Pre-Payday Statement Message (Message 2)
whatsappRouter.post('/send-pre-payday/:customerId', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('customerId') || '';

  const custRes = await db.execute({
    sql: `SELECT id, name, phone, COALESCE(balance, 0.0) AS balance FROM Customer WHERE id = ? LIMIT 1`,
    args: [customerId]
  });
  const customer: any = custRes.rows?.[0];
  if (!customer) {
    return c.json({ success: false, error: 'Customer not found' }, 404);
  }

  const res = await sendPrePaydayStatementMessage(c.env, db, customer, Number(customer.balance || 0), getEdgeStoreOptions(c));
  return c.json(res);
});

// 9. Batch Trigger: Run Pre-Payday Check
whatsappRouter.post('/send-pre-payday-reminders', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const result = await runPrePaydayBatch(c.env, db, getEdgeStoreOptions(c));
  return c.json(result);
});

let whatsappSchemaEnsured = false;
async function ensureWhatsAppChatColumns(db: DbClient) {
  if (whatsappSchemaEnsured) return;
  await db.execute({
    sql: `CREATE TABLE IF NOT EXISTS WhatsAppMessageLog (
      id TEXT PRIMARY KEY,
      tenantId TEXT,
      customerId TEXT,
      customerName TEXT,
      phone TEXT,
      messageType TEXT,
      status TEXT,
      sentAt DATETIME,
      deliveredAt DATETIME,
      readAt DATETIME,
      failedAt DATETIME,
      errorMessage TEXT,
      pwaLink TEXT,
      balanceSnapshot REAL,
      body TEXT,
      direction TEXT DEFAULT 'OUTBOUND',
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    args: []
  }).catch(() => {});
  await db.execute({ sql: `ALTER TABLE WhatsAppMessageLog ADD COLUMN body TEXT`, args: [] }).catch(() => {});
  await db.execute({ sql: `ALTER TABLE WhatsAppMessageLog ADD COLUMN direction TEXT DEFAULT 'OUTBOUND'`, args: [] }).catch(() => {});
  whatsappSchemaEnsured = true;
}

// 10. WhatsApp Web Messenger API: Get All Customer Chat Threads
whatsappRouter.get('/chats', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  try {
    await ensureWhatsAppChatColumns(db);
    const res = await db.execute(`
      SELECT 
        COALESCE(c.id, l.customerId) as customerId,
        COALESCE(c.name, l.customerName) as customerName,
        COALESCE(c.phone, l.phone) as phone,
        COALESCE(c.balance, l.balanceSnapshot, 0.0) as balance,
        MAX(l.sentAt) as lastMessageAt,
        COUNT(l.id) as messageCount,
        SUM(CASE WHEN l.direction = 'INBOUND' AND l.status != 'READ' THEN 1 ELSE 0 END) as unreadCount,
        (SELECT l2.body FROM WhatsAppMessageLog l2 WHERE (l2.customerId = COALESCE(c.id, l.customerId) OR l2.phone = COALESCE(c.phone, l.phone)) AND l2.body IS NOT NULL ORDER BY l2.createdAt DESC LIMIT 1) as lastMessageBody,
        (SELECT l2.messageType FROM WhatsAppMessageLog l2 WHERE l2.customerId = COALESCE(c.id, l.customerId) OR l2.phone = COALESCE(c.phone, l.phone) ORDER BY l2.createdAt DESC LIMIT 1) as lastMessageType,
        (SELECT l2.status FROM WhatsAppMessageLog l2 WHERE l2.customerId = COALESCE(c.id, l.customerId) OR l2.phone = COALESCE(c.phone, l.phone) ORDER BY l2.createdAt DESC LIMIT 1) as lastMessageStatus,
        (SELECT l2.direction FROM WhatsAppMessageLog l2 WHERE l2.customerId = COALESCE(c.id, l.customerId) OR l2.phone = COALESCE(c.phone, l.phone) ORDER BY l2.createdAt DESC LIMIT 1) as lastMessageDirection
      FROM WhatsAppMessageLog l
      LEFT JOIN Customer c ON (l.customerId = c.id OR (c.phone IS NOT NULL AND c.phone != '' AND l.phone LIKE '%' || c.phone || '%'))
      GROUP BY COALESCE(c.id, l.customerId)
      ORDER BY lastMessageAt DESC
    `);
    return c.json({ success: true, chats: res.rows || [] });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message, chats: [] }, 500);
  }
});

// 11. WhatsApp Web Messenger API: Get Full Message Thread for Customer
whatsappRouter.get('/chat/:customerId', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('customerId') || '';
  try {
    await ensureWhatsAppChatColumns(db);
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(balance, 0.0) as balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const customer: any = custRes.rows?.[0] || null;
    const phoneFilter = customer?.phone ? customer.phone.replace(/\D/g, '') : '';

    const res = await db.execute({
      sql: `SELECT 
        id, tenantId, customerId, customerName, phone, messageType, status,
        sentAt, deliveredAt, readAt, failedAt, errorMessage, pwaLink,
        balanceSnapshot, body, COALESCE(direction, 'OUTBOUND') as direction, createdAt
      FROM WhatsAppMessageLog
      WHERE customerId = ? ${phoneFilter ? 'OR phone LIKE ?' : ''}
      ORDER BY createdAt ASC`,
      args: phoneFilter ? [customerId, `%${phoneFilter}%`] : [customerId]
    });

    const config = getWhatsAppConfig(c.env);
    const storeId = (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01';
    const brand = getStoreBrand(c);
    const storeDisplay = storeId === 'store_askar_01' ? 'Layali Askar Coldstore' : brand.displayName;
    const storeParam = storeId && storeId !== 'store_askar_01' ? `?store=${encodeURIComponent(storeId)}` : '';
    // Format fallback body for older records where body was null
    const messages = (res.rows || []).map((m: any) => {
      let bodyText = m.body;
      if (!bodyText) {
        const pwaTabLink = m.pwaLink || `${config.pwaBaseUrl}/tab/${encodeURIComponent(m.customerId)}${storeParam}`;
        if (m.messageType === 'ONBOARDING') {
          bodyText = `🛒 *${storeDisplay}*\n\nHello *${m.customerName}*,\nYour Khata grocery account is now ready!\n\n📱 *Open your digital card here:*\n${pwaTabLink}\n\n• Check your daily purchases\n• Check your balance anytime\n• Pay easily with BenefitPay\n\nThank you!\n*${storeDisplay}, Bahrain*`;
        } else if (m.messageType === 'PRE_PAYDAY_STATEMENT') {
          bodyText = `📋 *${storeDisplay}*\n\nHello *${m.customerName}*,\nReminder: Tomorrow is salary / payday.\n\n💰 *Total Bill Due:* *BD ${Number(m.balanceSnapshot || 0).toFixed(3)}*\n\n📱 *Open Digital Card:*\n${pwaTabLink}\n\nYou can pay at the counter or via BenefitPay.\nThank you!\n*${storeDisplay}, Bahrain*`;
        } else {
          bodyText = `${storeDisplay} notification sent to ${m.customerName}.`;
        }
      }
      return {
        ...m,
        body: bodyText
      };
    });

    return c.json({
      success: true,
      customer,
      messages
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message, messages: [] }, 500);
  }
});

// 12. WhatsApp Web Messenger API: Send Custom Chat Message
whatsappRouter.post('/send-chat', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const body: any = await c.req.json().catch(() => ({}));
  const { customerId, phone, message } = body;

  if (!phone || !message) {
    return c.json({ success: false, error: 'Phone number and message body are required' }, 400);
  }

  let custName = 'Customer';
  let balance = 0.0;
  if (customerId) {
    const custRes = await db.execute({
      sql: `SELECT name, balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    if (custRes.rows?.[0]) {
      custName = (custRes.rows[0].name as string) || custName;
      balance = Number(custRes.rows[0].balance || 0);
    }
  }

  const sendRes = await sendWhatsAppMessage(c.env, phone, message);
  const logId = sendRes.messageId || `wa_chat_${Date.now()}`;

  await logWhatsAppMessage(db, {
    id: logId,
    tenantId: (c.get('tenantId') as string) || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01',
    customerId: customerId || 'custom',
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: 'CUSTOM_CHAT',
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    balanceSnapshot: balance,
    body: message,
    direction: 'OUTBOUND'
  });

  return c.json({
    success: sendRes.success,
    messageId: sendRes.messageId,
    logId,
    error: sendRes.error || null
  });
});

/* ========================================================================= */
/*              FIFO AGING TIER REMINDERS & BENEFITPAY SETTLEMENTS           */
/* ========================================================================= */

export const BENEFIT_PAY_INFO = {
  mobile: '+973 33843855',
  accountName: 'layali sbi',
  iban: 'BH77SBIN02740045310001'
};

export function buildTieredAgingReminderMessage(
  customer: any,
  fifoAging: any,
  options: { pwaBaseUrl?: string; brand?: StoreBrandProfile; storeId?: string } = {}
) {
  const pwaBaseUrl = (options.pwaBaseUrl || DEFAULT_PWA_URL).replace(/\/+$/, '');
  const storeId = options.storeId || 'store_askar_01';
  const brand = options.brand || DEFAULT_FLAGSHIP_BRAND;
  const isFlagship = storeId === 'store_askar_01';
  const storeTitleHeader = isFlagship
    ? 'Layali Askar Supermarket | أسواق ليالي عسكر'
    : brand.displayName;
  const storeFooterEn = isFlagship ? 'Layali Askar Supermarket, Bahrain' : `${brand.displayName}, Bahrain`;
  const storeAccountsDept = isFlagship ? 'Layali Askar Supermarket - Accounts Dept' : `${brand.displayName} - Accounts`;
  const storeShortEn = isFlagship ? 'Layali Askar' : brand.displayName;
  const bpMobile = isFlagship ? BENEFIT_PAY_INFO.mobile : (brand.benefitPayMobile || brand.phone || 'Counter');
  const bpAccount = isFlagship ? BENEFIT_PAY_INFO.accountName : (brand.benefitPayAccountName || brand.displayName);
  const bpIban = isFlagship ? BENEFIT_PAY_INFO.iban : (brand.benefitPayIban || 'Ask cashier');
  const storeQuery = isFlagship ? '' : `?store=${encodeURIComponent(storeId)}`;

  const customerId = customer.id || '';
  const custName = (customer.name || 'Valued Customer').trim();
  const balance = Number(customer.balance ?? customer.currentBalance ?? 0);
  const formattedBal = balance.toFixed(3);
  const maxDebtAgeDays = fifoAging?.maxDebtAgeDays || 0;
  const oldestDate = fifoAging?.oldestUnpaidDate || fifoAging?.oldestUnpaidInvoiceDate || 'Recent';
  const agingRisk = fifoAging?.agingRisk || 'HEALTHY';

  const statementUrl = `${pwaBaseUrl}/statement/${encodeURIComponent(customerId)}${storeQuery}`;
  const pwaTabLink = `${pwaBaseUrl}/tab/${encodeURIComponent(customerId)}${storeQuery}`;
  const customerRef = String(customerId).toUpperCase().slice(0, 8);

  const isDelinquent = agingRisk === 'DELINQUENT' || agingRisk === 'CRITICAL' || maxDebtAgeDays > 60;
  const isWarning = !isDelinquent && (agingRisk === 'WARNING' || maxDebtAgeDays > 30);

  if (isDelinquent) {
    const message =
      `🚨 *${storeTitleHeader}*
*إشعار رسمي: مستحقات متأخرة السداد | URGENT PAYMENT NOTICE*

عناية السيد/السيدة: *${custName}*،
نفيدكم بأن حسابكم الآجل يحتوي على مشتريات متأخرة السداد منذ *${maxDebtAgeDays} يوماً*:

🔴 *المبلغ المطلوب سداده فوراً:* *BD ${formattedBal}*
🔴 *حالة الحساب:* متعثر (أكثر من 60 يوماً)
⏳ *تاريخ أقدم فاتورة غير مسددة:* ${oldestDate}
⚠️ *الإجراء الاحترازي:* بطاقة NFC والآجل معلقة مؤقتاً حتى تمام السداد.

يرجى سداد المبلغ بالكامل فوراً عبر تطبيق بنفت بي (BenefitPay Fawri+):
📱 *رقم بنفت بي:* ${bpMobile}
🏢 *اسم المستفيد:* ${bpAccount}
🏦 *الآيبان الدولي:* ${bpIban}
📋 *المرجع:* PAY-${customerRef}

🔗 *كشف الحساب وتفاصيل الفواتير:*
${statementUrl}

في حال تم التحويل، يرجى الرد بصورة الإشعار لإلغاء التعليق فوراً 🙏
-----------------------------------------
URGENT NOTICE:
Dear *${custName}*,
Your grocery credit balance of *BD ${formattedBal}* is overdue by *${maxDebtAgeDays} days* (since ${oldestDate}).

🔴 *Amount Overdue:* *BD ${formattedBal}*
🔴 *Account Status:* Delinquent (61+ Days)
⚠️ *Action Taken:* Credit line & NFC card temporarily frozen pending full settlement.

Please settle immediately via BenefitPay Fawri+:
📱 *BenefitPay Mobile:* ${bpMobile}
🏢 *Account Name:* ${bpAccount}
🏦 *IBAN:* ${bpIban}
📋 *Reference:* PAY-${customerRef}

🔗 *Live Account & Statement Link:*
${statementUrl}

If already paid, please reply with the transfer screenshot to unfreeze your account.
*${storeAccountsDept}*`;

    return { tier: 'DELINQUENT' as const, message, statementUrl, maxDebtAgeDays, agingRisk };
  }

  if (isWarning) {
    const message =
      `⚠️ *${storeTitleHeader}*
*تذكير بالسداد قبل دورة الرواتب | Due Date Notice*

مرحباً *${custName}*،
نود تذكيركم بلطف بأن لديكم فواتير بقالة مستحقة منذ *${maxDebtAgeDays} يوماً*:

💰 *إجمالي الرصيد المستحق:* *BD ${formattedBal}*
🟡 *تصنيف الحساب:* تنبيه استحقاق (31–60 يوماً)
⏳ *تاريخ أقدم فاتورة:* ${oldestDate}

يرجى التكرم بسداد المبلغ خلال دورة الرواتب الحالية لتجنب أي تعليق لتسهيلات الشراء بالآجل أو بطاقة NFC.

📱 *الدفع السريع عبر بنفت بي (BenefitPay Fawri+):*
• رقم الهاتف: ${bpMobile}
• اسم المستفيد: ${bpAccount}
• الآيبان (IBAN): ${bpIban}
• المرجع: PAY-${customerRef}

📄 *كشف الحساب وتفاصيل المشتريات:*
${statementUrl}

شاكرين لكم حسن تعاونكم الدائم 🙏
-----------------------------------------
Dear *${custName}*,
Friendly reminder from ${isFlagship ? 'Layali Askar Supermarket' : brand.displayName}:
Your grocery account has purchases pending for *${maxDebtAgeDays} days* (oldest: ${oldestDate}).

💰 *Total Amount Due:* *BD ${formattedBal}*
🟡 *Account Status:* Due Date Warning (31–60 Days)

Please arrange settlement during this salary cycle to ensure continuous credit and active card access.

📱 *Direct Settlement via BenefitPay Fawri+:*
• Mobile: ${bpMobile} (${bpAccount})
• IBAN: ${bpIban}
• Reference: PAY-${customerRef}

📄 *Live Statement & Invoice PDF:*
${statementUrl}

Thank you for your cooperation!
*${storeFooterEn}*`;

    return { tier: 'WARNING' as const, message, statementUrl, maxDebtAgeDays, agingRisk };
  }

  // 🟢 TIER 1: CURRENT DEBT (0–30 DAYS) - HEALTHY MONTHLY ACCOUNT SUMMARY
  const message =
    `🛒 *${storeTitleHeader}*
*كشف حساب البقالة الدوري | Monthly Khata Statement*

مرحباً *${custName}*،
تحية طيبة! نود إعلامكم بملخص حسابكم الجاري لدى المتجر:

💰 *الرصيد الحالي:* *BD ${formattedBal}*
🟢 *حالة الحساب:* ممتاز (مشتريات الشهر الجاري)

📄 *عرض كشف الحساب وتفاصيل المشتريات:*
${statementUrl}

📱 *بطاقتكم الرقمية:*
${pwaTabLink}

💳 *طرق الدفع المتاحة:*
• نقداً أو بطاقة في المتجر
• عبر بنفت بي (BenefitPay Fawri+): ${bpMobile} (${bpAccount})
• الآيبان: ${bpIban}

شاكرين لكم تسوقكم معنا دائماً 🙏
-----------------------------------------
Hello *${custName}*,
Here is your current grocery account statement from ${storeShortEn}:

💰 *Current Balance:* *BD ${formattedBal}*
🟢 *Account Status:* Healthy (Current 0–30 Days)

📄 *View Statement & Invoices:*
${statementUrl}

📱 *Your Digital Khata Pass:*
${pwaTabLink}

💳 *Payment Methods:*
• Cash or Card at cashier counter
• BenefitPay Fawri+: ${bpMobile} (${bpAccount})
• IBAN: ${bpIban}

Thank you for being a valued customer!
*${storeFooterEn}*`;

  return { tier: 'CURRENT' as const, message, statementUrl, maxDebtAgeDays, agingRisk };
}

export async function sendAgingReminderMessage(
  env: Env,
  db: DbClient,
  customer: any,
  options: { fifoAging?: any; pwaBaseUrl?: string; brand?: StoreBrandProfile; storeId?: string; tenantId?: string } = {}
) {
  if (!customer) return { success: false, error: 'No customer provided' };

  let fifoAging = options.fifoAging;
  if (!fifoAging) {
    try {
      fifoAging = await EdgeFifoEngine.computeCustomerFifo(db, customer.id, { onlyOpen: true });
    } catch { }
  }

  const { tier, message, statementUrl, maxDebtAgeDays } = buildTieredAgingReminderMessage(customer, fifoAging, options);
  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id;
  const balance = Number(customer.balance ?? customer.currentBalance ?? 0);

  if (!phone || String(phone).trim().length < 7) {
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage(db, {
      id: failId,
      tenantId: options.tenantId || 'tenant_askar_01',
      customerId,
      customerName: custName,
      phone: '',
      messageType: `AGING_REMINDER_${tier}`,
      status: 'FAILED',
      errorMessage: 'Customer has no valid phone number registered',
      pwaLink: statementUrl,
      balanceSnapshot: balance,
      body: message,
      direction: 'OUTBOUND'
    });
    return { success: false, error: 'Customer has no valid phone number registered', tier, logId: failId };
  }

  const sendRes = await sendWhatsAppMessage(env, phone, message);
  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage(db, {
    id: logId,
    tenantId: options.tenantId || 'tenant_askar_01',
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: `AGING_REMINDER_${tier}`,
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: statementUrl,
    balanceSnapshot: balance,
    body: message,
    direction: 'OUTBOUND'
  });

  return {
    ...sendRes,
    tier,
    maxDebtAgeDays,
    messageText: message,
    logId
  };
}

export async function batchSendAgingReminders(
  env: Env,
  db: DbClient,
  {
    targetTier = 'ALL',
    dryRun = false,
    limit = 50,
    delayMs = 200
  }: {
    targetTier?: string;
    dryRun?: boolean;
    limit?: number;
    delayMs?: number;
  } = {}
) {
  try {
    const storeReport = await EdgeFifoEngine.computeStoreDebtAgingReport(db);
    const customersAging: any[] = storeReport.customersAging || [];

    let candidates = customersAging.filter(c => Number(c.balance || 0) > 0);
    if (targetTier === 'DELINQUENT') {
      candidates = candidates.filter(c => c.agingRisk === 'DELINQUENT' || c.agingRisk === 'CRITICAL' || c.maxDebtAgeDays > 60);
    } else if (targetTier === 'WARNING') {
      candidates = candidates.filter(c => (c.agingRisk === 'WARNING' || c.maxDebtAgeDays > 30) && !(c.agingRisk === 'DELINQUENT' || c.agingRisk === 'CRITICAL' || c.maxDebtAgeDays > 60));
    } else if (targetTier === 'CURRENT') {
      candidates = candidates.filter(c => c.maxDebtAgeDays <= 30);
    }

    const withPhone = candidates.filter(c => c.phone && String(c.phone).trim().length >= 7);
    const missingPhone = candidates.filter(c => !c.phone || String(c.phone).trim().length < 7);

    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        targetTier,
        totalCandidates: candidates.length,
        eligibleToSend: withPhone.length,
        missingPhoneCount: missingPhone.length,
        preview: withPhone.slice(0, 10).map(c => {
          const { tier, message, maxDebtAgeDays } = buildTieredAgingReminderMessage(c, c);
          return {
            id: c.id,
            name: c.name,
            phone: c.phone,
            balance: c.balance,
            tier,
            maxDebtAgeDays,
            messagePreview: message.slice(0, 150) + '...'
          };
        })
      };
    }

    const targetBatch = withPhone.slice(0, limit);
    const results: any[] = [];
    let sentCount = 0;
    let failCount = 0;

    for (const cust of targetBatch) {
      const sendRes = await sendAgingReminderMessage(env, db, cust, { fifoAging: cust });
      if (sendRes.success) sentCount++;
      else failCount++;
      results.push({
        customerId: cust.id,
        name: cust.name,
        phone: cust.phone,
        tier: sendRes.tier,
        success: sendRes.success,
        messageId: (sendRes as any).messageId || null,
        error: (sendRes as any).error || null
      });

      if (delayMs > 0 && targetBatch.length > 1) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }

    return {
      success: true,
      dryRun: false,
      targetTier,
      attemptedCount: targetBatch.length,
      sentCount,
      failCount,
      missingPhoneCount: missingPhone.length,
      results
    };
  } catch (err: any) {
    console.error('❌ [WhatsApp Batch Aging Reminders Error]:', err);
    return { success: false, error: err?.message };
  }
}

// 13. Preview FIFO Aging Reminder Message (Inspect bilingual text & BenefitPay details)
whatsappRouter.get('/preview-aging-reminder/:customerId', async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('customerId') || '';

  try {
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(balance, 0.0) AS balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const customer: any = custRes.rows?.[0];
    if (!customer) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }

    let fifoAging: any = null;
    try {
      fifoAging = await EdgeFifoEngine.computeCustomerFifo(db, customerId, { onlyOpen: true });
    } catch (err: any) {
      console.warn('⚠️ [Preview Aging Reminder Edge] Fifo error:', err?.message);
    }

    const config = getWhatsAppConfig(c.env);
    const preview = buildTieredAgingReminderMessage(customer, fifoAging, {
      pwaBaseUrl: config.pwaBaseUrl,
      brand: getStoreBrand(c),
      storeId: (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01'
    });

    return c.json({
      success: true,
      customerId: customer.id,
      customerName: customer.name,
      phone: customer.phone,
      balance: customer.balance,
      tier: preview.tier,
      maxDebtAgeDays: preview.maxDebtAgeDays,
      statementUrl: preview.statementUrl,
      message: preview.message
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
});

// 14. Manual Trigger: Send FIFO Tiered Aging Reminder to Single Customer
whatsappRouter.post('/send-aging-reminder/:customerId', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const customerId = c.req.param('customerId') || '';

  try {
    const custRes = await db.execute({
      sql: `SELECT id, name, phone, COALESCE(balance, 0.0) AS balance FROM Customer WHERE id = ? LIMIT 1`,
      args: [customerId]
    });
    const customer: any = custRes.rows?.[0];
    if (!customer) {
      return c.json({ success: false, error: 'Customer not found' }, 404);
    }

    const config = getWhatsAppConfig(c.env);
    const result = await sendAgingReminderMessage(c.env, db, customer, {
      pwaBaseUrl: config.pwaBaseUrl,
      brand: getStoreBrand(c),
      storeId: (c.get('storeId') as string) || c.env.DEFAULT_STORE_ID || 'store_askar_01',
      tenantId: (c.get('tenantId') as string) || c.env.DEFAULT_TENANT_ID || 'tenant_askar_01'
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
});

// 15. Batch Trigger: Send FIFO Tiered Aging Reminders by Risk Tier
whatsappRouter.post('/batch-aging-reminders', requireManagerAuth, async (c) => {
  const db = getRequestDb(c);
  const body: any = await c.req.json().catch(() => ({}));
  const {
    targetTier = 'ALL',
    dryRun = false,
    limit = 50,
    delayMs = 200
  } = body;

  try {
    const result = await batchSendAgingReminders(c.env, db, {
      targetTier,
      dryRun: Boolean(dryRun),
      limit: Number(limit) || 50,
      delayMs: Number(delayMs) || 200
    });
    return c.json(result);
  } catch (err: any) {
    return c.json({ success: false, error: err?.message }, 500);
  }
});
