/**
 * WhatsApp Cloud API Service (Meta Graph API v21.0)
 * Specialized for Layali Askar Coldstore ERP:
 * 1. Onboarding Message (Vercel PWA App Link upon customer enrollment)
 * 2. Pre-Payroll Statement Message (Full PDF & App Link sent 1 day before payday)
 */

import fs from 'fs';
import path from 'path';
import { db } from '../db.js';
import { FifoEngine } from './fifoEngine.js';

const GRAPH_API_VERSION = 'v21.0';
const DEFAULT_PWA_URL = 'https://askar-khata-pwa.vercel.app';

// Automatically load pos-mvp/.env or root .env if not loaded into process.env
function loadEnvFallback() {
  if (process.env.WHATSAPP_TOKEN) return;
  const candidates = [
    path.resolve(process.cwd(), 'pos-mvp/.env'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../pos-mvp/.env')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        const content = fs.readFileSync(candidate, 'utf-8');
        content.split('\n').forEach(line => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) return;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        });
        if (process.env.WHATSAPP_TOKEN) break;
      } catch { }
    }
  }
}
loadEnvFallback();

/**
 * Normalizes phone numbers to standard Bahrain / International format
 * Example inputs: '33419252', '+973 3341 9252', '00973-3341-9252' -> '97333419252'
 */
export function normalizeBahrainPhone(rawPhone) {
  if (!rawPhone) return '';
  const cleaned = String(rawPhone).replace(/\D/g, '');
  if (!cleaned) return '';

  // Already prefixed with 973 (e.g. 97333419252)
  if (cleaned.startsWith('973') && cleaned.length === 11) {
    return cleaned;
  }
  // Local Bahrain 8-digit numbers (starts with 3, 6, 1, etc.)
  if (cleaned.length === 8) {
    return `973${cleaned}`;
  }
  // 9-digit with leading 0 (e.g. 033419252)
  if (cleaned.length === 9 && cleaned.startsWith('0')) {
    return `973${cleaned.slice(1)}`;
  }
  // International format with leading 00
  if (cleaned.startsWith('00')) {
    return cleaned.slice(2);
  }
  return cleaned;
}

/**
 * Gets active WhatsApp configuration from process environment
 */
export function getWhatsAppConfig() {
  loadEnvFallback();
  const token = (process.env.WHATSAPP_TOKEN || '').trim();
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const wabaId = (process.env.WHATSAPP_WABA_ID || '').trim();
  const pwaBaseUrl = (process.env.WHATSAPP_PWA_BASE_URL || DEFAULT_PWA_URL).trim().replace(/\/+$/, '');

  const isConfigured = Boolean(token && phoneNumberId);
  return {
    token,
    phoneNumberId,
    wabaId,
    pwaBaseUrl,
    isConfigured
  };
}

/**
 * Sends a raw text message via Meta WhatsApp Cloud API
 */
export async function sendWhatsAppMessage(toPhone, messageBody) {
  const config = getWhatsAppConfig();
  const normalizedTo = normalizeBahrainPhone(toPhone);

  if (!normalizedTo) {
    return { success: false, error: 'Invalid or missing recipient phone number' };
  }

  // Fallback to Simulation Mode if credentials are not configured
  if (!config.isConfigured) {
    console.log(`📱 [WhatsApp SIMULATOR] To: +${normalizedTo}\n${messageBody}\n-----------------------------------`);
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      to: normalizedTo
    };
  }

  const endpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.phoneNumberId}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'text',
    text: {
      preview_url: true,
      body: messageBody
    }
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      const metaError = data?.error || null;
      const errorMsg = metaError?.message || `HTTP ${res.status} ${res.statusText}`;
      console.warn(`⚠️ [WhatsApp API Warning] Could not dispatch to +${normalizedTo}: ${errorMsg}`, metaError || '');
      return {
        success: false,
        simulated: false,
        error: errorMsg,
        metaError,
        to: normalizedTo
      };
    }

    const msgId = data?.messages?.[0]?.id || `wamid.${Date.now()}`;
    console.log(`✅ [WhatsApp LIVE SENT] Message dispatched to +${normalizedTo} (ID: ${msgId})`);
    return {
      success: true,
      simulated: false,
      messageId: msgId,
      to: normalizedTo
    };
  } catch (err) {
    const errorMsg = err.message || 'Network error';
    console.warn(`⚠️ [WhatsApp Network Warning] Failed to reach Meta Graph API: ${errorMsg}`);

    // Return structured failure response so caller never crashes
    return {
      success: false,
      simulated: false,
      error: errorMsg,
      to: normalizedTo
    };
  }
}

/**
 * Sends an approved template message via Meta WhatsApp Cloud API (Bypasses 24h window)
 */
export async function sendWhatsAppTemplateMessage(
  toPhone,
  templateName,
  parameters = [],
  languageCode = 'en'
) {
  const config = getWhatsAppConfig();
  const normalizedTo = normalizeBahrainPhone(toPhone);

  if (!normalizedTo) {
    return { success: false, error: 'Invalid or missing recipient phone number', to: '' };
  }

  if (!config.isConfigured) {
    console.log(`📱 [WhatsApp SIMULATOR TEMPLATE] To: +${normalizedTo} | Template: ${templateName}`);
    return {
      success: true,
      simulated: true,
      messageId: `wamid.sim_tmpl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      to: normalizedTo
    };
  }

  const endpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.phoneNumberId}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'template',
    template: {
      name: templateName,
      language: {
        code: languageCode
      },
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
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      const metaError = data?.error || null;
      const errorMsg = metaError?.message || `HTTP ${res.status} ${res.statusText}`;
      console.warn(`⚠️ [WhatsApp Template Error] Could not dispatch template "${templateName}" to +${normalizedTo}: ${errorMsg}`, metaError || '');
      return {
        success: false,
        simulated: false,
        error: errorMsg,
        metaError,
        to: normalizedTo
      };
    }

    const msgId = data?.messages?.[0]?.id || `wamid.${Date.now()}`;
    console.log(`✅ [WhatsApp LIVE TEMPLATE SENT] "${templateName}" dispatched to +${normalizedTo} (ID: ${msgId})`);
    return {
      success: true,
      simulated: false,
      messageId: msgId,
      to: normalizedTo
    };
  } catch (err) {
    const errorMsg = err.message || 'Network error';
    return {
      success: false,
      simulated: false,
      error: errorMsg,
      to: normalizedTo
    };
  }
}

/**
 * Logs every WhatsApp dispatch into WhatsAppMessageLog database table
 */
export async function logWhatsAppMessage({
  id,
  tenantId = 'tenant_askar_01',
  customerId,
  customerName,
  phone,
  messageType,
  status = 'SENT',
  errorMessage = null,
  pwaLink = null,
  balanceSnapshot = 0.0
}) {
  try {
    const logId = id || `wa_log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await db.execute({
      sql: `INSERT OR REPLACE INTO WhatsAppMessageLog (
        id, tenantId, customerId, customerName, phone, messageType, status,
        sentAt, errorMessage, pwaLink, balanceSnapshot, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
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
        balanceSnapshot
      ]
    });
    return logId;
  } catch (err) {
    console.warn('⚠️ [WhatsApp Log Error]:', err.message);
    return null;
  }
}

/**
 * Updates WhatsApp message delivery status from Meta Webhook
 * Lifecycle transitions: SENT -> DELIVERED -> READ (or FAILED)
 */
export async function updateWhatsAppMessageStatus({
  wamid,
  status, // 'SENT', 'DELIVERED', 'READ', 'FAILED'
  timestamp, // epoch seconds or ISO string
  errorMessage = null
}) {
  if (!wamid) return false;
  try {
    const normalizedStatus = String(status || '').toUpperCase();
    const tsIso = timestamp
      ? (!isNaN(Number(timestamp)) ? new Date(Number(timestamp) * 1000).toISOString() : new Date(timestamp).toISOString())
      : new Date().toISOString();

    let statusSql = '';
    const args = [normalizedStatus];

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

    console.log(`📡 [WhatsApp Status Updated] wamid: ${wamid} -> ${normalizedStatus} (Rows: ${res.rowsAffected})`);
    return res.rowsAffected > 0;
  } catch (err) {
    console.warn('⚠️ [WhatsApp Status Update Error]:', err.message);
    return false;
  }
}

/**
 * 1. ONBOARDING MESSAGE
 * Sent once when a customer is enrolled / added to Khata.
 * Delivers customer welcome & personalized Vercel PWA App link.
 */
export async function sendOnboardingMessage(customer, options = {}) {
  if (!customer) return { success: false, error: 'No customer provided' };

  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id || customer.access_token;
  const config = getWhatsAppConfig();
  const pwaTabLink = `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}`;
  const apkDownloadLink = `${config.pwaBaseUrl}/layali-khata.apk`;
  const balance = Number(customer.balance || 0);
  const force = Boolean(options.force);

  // Idempotency: Skip if onboarding message was already successfully sent (unless force is true)
  if (!force) {
    try {
      const existingLog = await db.execute({
        sql: `SELECT id FROM WhatsAppMessageLog 
              WHERE customerId = ? 
                AND messageType = 'ONBOARDING' 
                AND status IN ('SENT', 'DELIVERED', 'READ') 
              LIMIT 1`,
        args: [customerId]
      });
      if (existingLog.rows && existingLog.rows.length > 0) {
        console.log(`ℹ️ [WhatsApp Onboarding] Customer "${custName}" already received onboarding message (Log: ${existingLog.rows[0].id}). Skipping duplicate dispatch.`);
        return { success: true, skipped: true, logId: existingLog.rows[0].id };
      }
    } catch (logCheckErr) {
      console.warn('Notice checking existing onboarding log:', logCheckErr.message);
    }
  }

  if (!phone || String(phone).trim().length < 7) {
    console.log(`ℹ️ [WhatsApp Onboarding] Customer "${custName}" (ID: ${customerId}) has no valid phone number. Logged as FAILED.`);
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage({
      id: failId,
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
    `🛒 *Layali Askar Supermarket | أسواق ليالي عسكر*\n\n` +
    `Hello *${custName}*,\n` +
    `Your Khata grocery ledger is ready!\n\n` +
    (balance > 0 ? `💰 *Current Balance:* *BD ${balance.toFixed(3)}*\n\n` : '') +
    `📱 *Open Digital Khata Tab:*\n${pwaTabLink}\n\n` +
    `📲 *Download Layali Android App (Never logs out):*\n${apkDownloadLink}\n\n` +
    `✨ *No passwords or PINs required — 1 tap access.*\n\n` +
    `Thank you for shopping with us!\n` +
    `*Layali Askar Supermarket, Bahrain*`;

  // 1. Attempt sending approved official Utility template "layali_onboarding" (reaches users outside 24h window)
  let sendRes = await sendWhatsAppTemplateMessage(phone, 'layali_onboarding', [custName, tabWithAppLink], 'en');

  // 2. Also send rich message if 24h window is open or as fallback if template fails
  if (!sendRes.success) {
    console.log(`ℹ️ [WhatsApp Fallback] Template not sent (${sendRes.error}), attempting plain text dispatch to +${phone}...`);
    sendRes = await sendWhatsAppMessage(phone, messageText);
  } else {
    // Customer received the template. If they have an active 24h conversation window, also deliver the rich card!
    try {
      await sendWhatsAppMessage(phone, messageText);
    } catch {}
  }

  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage({
    id: logId,
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: 'ONBOARDING',
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: pwaTabLink,
    balanceSnapshot: balance
  });

  return {
    ...sendRes,
    logId
  };
}

/**
 * 2. PRE-PAYROLL / PRE-PAYDAY STATEMENT MESSAGE
 * Sent once per month on the day before the customer's payday.
 * Delivers current balance due, printable/PDF statement link, and PWA app link.
 */
export async function sendPrePaydayStatementMessage(customer, balanceAmount) {
  if (!customer) return { success: false, error: 'No customer provided' };

  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id || customer.access_token;
  const config = getWhatsAppConfig();
  const pwaTabLink = `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}`;
  const pwaStatementLink = `${config.pwaBaseUrl}/statement/${encodeURIComponent(customerId)}`;
  const balNum = Number(balanceAmount !== undefined ? balanceAmount : (customer.balance || 0));
  const formattedBal = balNum.toFixed(3);

  if (!phone || String(phone).trim().length < 7) {
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage({
      id: failId,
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
    `📋 *Layali Askar Coldstore*

Hello *${custName}*,
Reminder: Tomorrow is salary / payday.

💰 *Total Bill Due:* *BD ${formattedBal}*

📄 *View Bill & Download PDF:*
${pwaStatementLink}

📱 *Open Digital Card:*
${pwaTabLink}

📲 *Download Layali Android App:*
${config.pwaBaseUrl}/layali-khata.apk

You can pay at the counter or via BenefitPay.
Thank you!
*Layali Askar Coldstore, Bahrain*`;

  const sendRes = await sendWhatsAppMessage(phone, messageText);
  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage({
    id: logId,
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: 'PRE_PAYDAY_STATEMENT',
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: pwaStatementLink,
    balanceSnapshot: balNum
  });

  return {
    ...sendRes,
    logId
  };
}

/**
 * Pre-Payday Batch Runner
 * Scans all customers due for payday tomorrow and sends Message 2.
 * Enforces strict idempotent lockout: sends at most ONCE per month.
 */
export async function runPrePaydayBatch(dbClient) {
  const activeDb = dbClient || db;
  if (!activeDb) return { success: false, error: 'Database connection required' };

  // Determine current Bahrain date and tomorrow's day of month
  const now = new Date();
  const bahrainOffsetMs = 3 * 60 * 60 * 1000;
  const bahrainNow = new Date(now.getTime() + bahrainOffsetMs);
  const tomorrow = new Date(bahrainNow.getTime() + 24 * 60 * 60 * 1000);

  const tomorrowDayOfMonth = tomorrow.getUTCDate();
  const todayDateStr = bahrainNow.toISOString().slice(0, 10); // YYYY-MM-DD

  console.log(`🔍 [WhatsApp Pre-Payday Check] Date: ${todayDateStr} | Checking customers whose payday is tomorrow (${tomorrowDayOfMonth}th)...`);

  try {
    try {
      await activeDb.execute({
        sql: `ALTER TABLE Customer ADD COLUMN last_pre_payday_whatsapp_date TEXT`,
        args: []
      });
    } catch {
      // Column already exists
    }

    const res = await activeDb.execute({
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
    console.log(`📋 [WhatsApp Pre-Payday Check] Found ${candidates.length} customer(s) eligible for pre-payday notice.`);

    const results = [];
    for (const customer of candidates) {
      const sendRes = await sendPrePaydayStatementMessage(customer, customer.balance);
      if (sendRes.success) {
        await activeDb.execute({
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
        messageId: sendRes.messageId || null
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
  } catch (err) {
    console.error('❌ [WhatsApp Pre-Payday Error]:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Batch Onboards Existing Customers
 * Dispatches Message 1 (Onboarding + PWA Pass) to all existing accounts who haven't received it yet.
 * Safe pacing (200ms delay) to prevent Meta API rate limiting.
 */
export async function batchOnboardExistingCustomers({
  dryRun = false,
  limit = 200,
  offset = 0,
  delayMs = 200,
  force = false
} = {}) {
  try {
    const query = `
      SELECT c.id, c.name, c.phone, COALESCE(c.balance, 0.0) AS balance,
             (SELECT COUNT(*) FROM WhatsAppMessageLog l 
              WHERE l.customerId = c.id 
                AND l.messageType = 'ONBOARDING' 
                AND l.status IN ('SENT', 'DELIVERED', 'READ')) AS onboardedCount
      FROM Customer c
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
    const results = [];
    let sentCount = 0;
    let failCount = 0;

    for (const customer of targetBatch) {
      const sendRes = await sendOnboardingMessage(customer, { force });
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
        messageId: sendRes.messageId || null,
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
  } catch (err) {
    console.error('❌ [WhatsApp Batch Onboarding Error]:', err);
    return { success: false, error: err.message };
  }
}

/**
 * WhatsApp Delivery Analytics & Telemetry Engine
 * Returns high-level KPIs, open/read rates, and recent communication logs.
 */
export async function getWhatsAppAnalytics() {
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
    const breakdownByType = {};
    (typeRes.rows || []).forEach(r => {
      breakdownByType[r.messageType] = Number(r.count);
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
  } catch (err) {
    console.error('❌ [WhatsApp Analytics Error]:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Retries a previously failed message
 */
export async function retryFailedMessage(logId) {
  try {
    const res = await db.execute({
      sql: `SELECT * FROM WhatsAppMessageLog WHERE id = ? LIMIT 1`,
      args: [logId]
    });
    const logEntry = res.rows?.[0];
    if (!logEntry) {
      return { success: false, error: 'Message log not found' };
    }

    const custRes = await db.execute({
      sql: `SELECT * FROM Customer WHERE id = ? LIMIT 1`,
      args: [logEntry.customerId]
    });
    const customer = custRes.rows?.[0];
    if (!customer) {
      return { success: false, error: 'Associated customer not found in database' };
    }

    let retryRes;
    if (logEntry.messageType === 'ONBOARDING') {
      retryRes = await sendOnboardingMessage(customer);
    } else {
      retryRes = await sendPrePaydayStatementMessage(customer, logEntry.balanceSnapshot || customer.balance);
    }

    return {
      success: retryRes.success,
      originalLogId: logId,
      newResult: retryRes
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * BenefitPay Fawri+ Merchant Payment Configuration
 */
export const BENEFIT_PAY_INFO = {
  mobile: '+973 33843855',
  accountName: 'layali sbi',
  iban: 'BH77SBIN02740045310001',
  storeNameAr: 'أسواق ليالي عسكر',
  storeNameEn: 'Layali Askar Supermarket'
};

/**
 * 3. TIERED AGING REMINDER MESSAGE BUILDER
 * Constructs tailored bilingual reminders based on the customer's FIFO debt age:
 * - 🟢 CURRENT (0–30d): Courteous monthly summary + digital card link
 * - 🟡 WARNING (31–60d): Polite notice of approaching due date + BenefitPay Fawri+ details
 * - 🔴 DELINQUENT (61d+): Urgent settlement notice with card freeze alert + direct payment reference
 */
export function buildTieredAgingReminderMessage(customer, fifoAging, options = {}) {
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id;
  const config = getWhatsAppConfig();
  const pwaBaseUrl = options.pwaBaseUrl || config.pwaBaseUrl || DEFAULT_PWA_URL;
  const statementUrl = `${pwaBaseUrl}/statement/${encodeURIComponent(customerId)}`;
  const pwaTabLink = `${pwaBaseUrl}/tab/${encodeURIComponent(customerId)}`;

  const balNum = Number(customer.balance ?? customer.currentBalance ?? 0);
  const formattedBal = balNum.toFixed(3);

  const agingRisk = fifoAging?.agingRisk || (balNum <= 0 ? 'CLEARED' : 'HEALTHY');
  const maxDebtAgeDays = fifoAging?.maxDebtAgeDays || 0;
  const oldestDate = fifoAging?.oldestUnpaidDate
    ? new Date(fifoAging.oldestUnpaidDate).toLocaleDateString('en-GB')
    : 'N/A';
  const customerRef = (customer.id || '').replace(/^demo-cust-|^cust_/i, '').slice(0, 8).toUpperCase() || 'KHATA';

  const isDelinquent = agingRisk === 'DELINQUENT' || agingRisk === 'CRITICAL' || maxDebtAgeDays > 60;
  const isWarning = !isDelinquent && (agingRisk === 'WARNING' || maxDebtAgeDays > 30);

  if (isDelinquent) {
    // 🔴 TIER 3: DELINQUENT DEBT (61+ DAYS) - URGENT NOTICE & FREEZE WARNING
    const message =
      `🚨 *Layali Askar Supermarket | أسواق ليالي عسكر*
*إشعار رسمي: مستحقات متأخرة السداد | URGENT PAYMENT NOTICE*

عناية السيد/السيدة: *${custName}*،
نفيدكم بأن حسابكم الآجل يحتوي على مشتريات متأخرة السداد منذ *${maxDebtAgeDays} يوماً*:

🔴 *المبلغ المطلوب سداده فوراً:* *BD ${formattedBal}*
🔴 *حالة الحساب:* متعثر (أكثر من 60 يوماً)
⏳ *تاريخ أقدم فاتورة غير مسددة:* ${oldestDate}
⚠️ *الإجراء الاحترازي:* بطاقة NFC والآجل معلقة مؤقتاً حتى تمام السداد.

يرجى سداد المبلغ بالكامل فوراً عبر تطبيق بنفت بي (BenefitPay Fawri+):
📱 *رقم بنفت بي:* ${BENEFIT_PAY_INFO.mobile}
🏢 *اسم المستفيد:* ${BENEFIT_PAY_INFO.accountName}
🏦 *الآيبان الدولي:* ${BENEFIT_PAY_INFO.iban}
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
📱 *BenefitPay Mobile:* ${BENEFIT_PAY_INFO.mobile}
🏢 *Account Name:* ${BENEFIT_PAY_INFO.accountName}
🏦 *IBAN:* ${BENEFIT_PAY_INFO.iban}
📋 *Reference:* PAY-${customerRef}

🔗 *Live Account & Statement Link:*
${statementUrl}

If already paid, please reply with the transfer screenshot to unfreeze your account.
*Layali Askar Supermarket - Accounts Dept*`;

    return { tier: 'DELINQUENT', message, statementUrl, maxDebtAgeDays, agingRisk };
  }

  if (isWarning) {
    // 🟡 TIER 2: WARNING DEBT (31–60 DAYS) - APPROACHING DUE DATE NOTICE
    const message =
      `⚠️ *Layali Askar Supermarket | أسواق ليالي عسكر*
*تذكير بالسداد قبل دورة الرواتب | Due Date Notice*

مرحباً *${custName}*،
نود تذكيركم بلطف بأن لديكم فواتير بقالة مستحقة منذ *${maxDebtAgeDays} يوماً*:

💰 *إجمالي الرصيد المستحق:* *BD ${formattedBal}*
🟡 *تصنيف الحساب:* تنبيه استحقاق (31–60 يوماً)
⏳ *تاريخ أقدم فاتورة:* ${oldestDate}

يرجى التكرم بسداد المبلغ خلال دورة الرواتب الحالية لتجنب أي تعليق لتسهيلات الشراء بالآجل أو بطاقة NFC.

📱 *الدفع السريع عبر بنفت بي (BenefitPay Fawri+):*
• رقم الهاتف: ${BENEFIT_PAY_INFO.mobile}
• اسم المستفيد: ${BENEFIT_PAY_INFO.accountName}
• الآيبان (IBAN): ${BENEFIT_PAY_INFO.iban}
• المرجع: PAY-${customerRef}

📄 *كشف الحساب وتفاصيل المشتريات:*
${statementUrl}

شاكرين لكم حسن تعاونكم الدائم 🙏
-----------------------------------------
Dear *${custName}*,
Friendly reminder from Layali Askar Supermarket:
Your grocery account has purchases pending for *${maxDebtAgeDays} days* (oldest: ${oldestDate}).

💰 *Total Amount Due:* *BD ${formattedBal}*
🟡 *Account Status:* Due Date Warning (31–60 Days)

Please arrange settlement during this salary cycle to ensure continuous credit and active card access.

📱 *Direct Settlement via BenefitPay Fawri+:*
• Mobile: ${BENEFIT_PAY_INFO.mobile} (${BENEFIT_PAY_INFO.accountName})
• IBAN: ${BENEFIT_PAY_INFO.iban}
• Reference: PAY-${customerRef}

📄 *Live Statement & Invoice PDF:*
${statementUrl}

Thank you for your cooperation!
*Layali Askar Supermarket, Bahrain*`;

    return { tier: 'WARNING', message, statementUrl, maxDebtAgeDays, agingRisk };
  }

  // 🟢 TIER 1: CURRENT DEBT (0–30 DAYS) - HEALTHY MONTHLY ACCOUNT SUMMARY
  const message =
    `🛒 *Layali Askar Supermarket | أسواق ليالي عسكر*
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
• عبر بنفت بي (BenefitPay Fawri+): ${BENEFIT_PAY_INFO.mobile} (${BENEFIT_PAY_INFO.accountName})
• الآيبان: ${BENEFIT_PAY_INFO.iban}

شاكرين لكم تسوقكم معنا دائماً 🙏
-----------------------------------------
Hello *${custName}*,
Here is your current grocery account statement from Layali Askar:

💰 *Current Balance:* *BD ${formattedBal}*
🟢 *Account Status:* Healthy (Current 0–30 Days)

📄 *View Statement & Invoices:*
${statementUrl}

📱 *Your Digital Khata Pass:*
${pwaTabLink}

💳 *Payment Methods:*
• Cash or Card at cashier counter
• BenefitPay Fawri+: ${BENEFIT_PAY_INFO.mobile} (${BENEFIT_PAY_INFO.accountName})
• IBAN: ${BENEFIT_PAY_INFO.iban}

Thank you for being a valued customer!
*Layali Askar Supermarket, Bahrain*`;

  return { tier: 'CURRENT', message, statementUrl, maxDebtAgeDays, agingRisk };
}

/**
 * Dispatches an aging-tier tailored WhatsApp reminder to a single customer
 */
export async function sendAgingReminderMessage(customer, options = {}) {
  if (!customer) return { success: false, error: 'No customer provided' };

  let fifoAging = options.fifoAging;
  if (!fifoAging) {
    try {
      fifoAging = await FifoEngine.computeCustomerFifo(customer.id, { onlyOpen: true });
    } catch { }
  }

  const { tier, message, statementUrl, maxDebtAgeDays } = buildTieredAgingReminderMessage(customer, fifoAging, options);
  const phone = customer.phone || customer.mobile;
  const custName = (customer.name || 'Valued Customer').trim();
  const customerId = customer.id;
  const balance = Number(customer.balance ?? customer.currentBalance ?? 0);

  if (!phone || String(phone).trim().length < 7) {
    const failId = `wa_nophone_${customerId}_${Date.now()}`;
    await logWhatsAppMessage({
      id: failId,
      customerId,
      customerName: custName,
      phone: '',
      messageType: `AGING_REMINDER_${tier}`,
      status: 'FAILED',
      errorMessage: 'Customer has no valid phone number registered',
      pwaLink: statementUrl,
      balanceSnapshot: balance
    });
    return { success: false, error: 'Customer has no valid phone number registered', tier, logId: failId };
  }

  const sendRes = await sendWhatsAppMessage(phone, message);
  const logId = sendRes.messageId || `wa_err_${customerId}_${Date.now()}`;

  await logWhatsAppMessage({
    id: logId,
    customerId,
    customerName: custName,
    phone: sendRes.to || normalizeBahrainPhone(phone),
    messageType: `AGING_REMINDER_${tier}`,
    status: sendRes.success ? 'SENT' : 'FAILED',
    errorMessage: sendRes.error || null,
    pwaLink: statementUrl,
    balanceSnapshot: balance
  });

  return {
    ...sendRes,
    tier,
    maxDebtAgeDays,
    messageText: message,
    logId
  };
}

/**
 * Batch Dispatches Aging Reminders by Debt Tier
 */
export async function batchSendAgingReminders({
  targetTier = 'ALL',
  dryRun = false,
  limit = 50,
  delayMs = 200
} = {}) {
  try {
    const storeReport = await FifoEngine.computeStoreDebtAgingReport();
    const customersAging = storeReport.customersAging || [];

    // Filter by targetTier: 'DELINQUENT', 'WARNING', 'CURRENT', or 'ALL'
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
    const results = [];
    let sentCount = 0;
    let failCount = 0;

    for (const cust of targetBatch) {
      const sendRes = await sendAgingReminderMessage(cust, { fifoAging: cust });
      if (sendRes.success) sentCount++;
      else failCount++;
      results.push({
        customerId: cust.id,
        name: cust.name,
        phone: cust.phone,
        tier: sendRes.tier,
        success: sendRes.success,
        messageId: sendRes.messageId || null,
        error: sendRes.error || null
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
  } catch (err) {
    console.error('❌ [WhatsApp Batch Aging Reminders Error]:', err);
    return { success: false, error: err.message };
  }
}


