// pos-mvp/services/pushNotificationService.js
/**
 * Askar / Layali ERP — Unified Customer Push Notification Engine
 * Supports:
 * - Android Native Notification Bar (FCM HTTP v1 via @capacitor/push-notifications)
 * - In-App Real-Time Android Status Bar & Sound/Toast (WebSocket + @capacitor/local-notifications)
 * - Web PWA Background Push (VAPID via sw.js)
 * - Persistent Per-Customer Notification Inbox + Outbox Retry Durability
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { db, tursoCloudClient } from '../db.js';
import { sendFcmV1Message, getFcmStatus } from './fcmHttpV1.js';
import { emitPosRealtimeBalanceUpdate } from './realtimeStream.js';

const require = createRequire(import.meta.url);
const webpush = require('web-push');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SUBS_FILE = path.join(__dirname, '..', 'push_subscriptions.json');

export const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BI8Eq38iCOIJsM7DUXQBzugeTNmPX3AXJ0zLZiMeuwgXHhNsAo3Vry76qm5pA7y6O5nRQxo_-Cd2cPQeRGnd9OI';
export const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '0IKrFhGoR9n5UK9gcJl1pdYWYOt6nzLwgsvyukORF1c';
const PORTAL_DISPATCH_URL = process.env.PORTAL_PUSH_DISPATCH_URL || 'https://askar-khata-pwa.vercel.app/api/notifications/dispatch';

try {
  webpush.setVapidDetails(
    'mailto:support@askar-supermarket.com',
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
} catch (err) {
  console.warn('VAPID initialization notice:', err.message);
}

let fastifyInstance = null;
const pushSubscriptions = new Map(); // legacy Web Push endpoint -> record
let localSchemaReady = false;
let cloudSchemaReady = false;

function loadSubscriptions() {
  try {
    if (fs.existsSync(SUBS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'));
      if (Array.isArray(data)) {
        data.forEach((sub) => {
          if (sub && sub.endpoint) pushSubscriptions.set(sub.endpoint, sub);
        });
        console.log(`📡 [Push Service] Loaded ${pushSubscriptions.size} saved Web Push subscriptions.`);
      }
    }
  } catch (err) {
    console.warn('⚠️ [Push Service] Failed to load saved subscriptions:', err.message);
  }
}

function saveSubscriptions() {
  try {
    const list = Array.from(pushSubscriptions.values());
    fs.writeFileSync(SUBS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.warn('⚠️ [Push Service] Failed to save subscriptions:', err.message);
  }
}

loadSubscriptions();

export async function ensurePushTables(executor = db) {
  if (!executor) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS DevicePushToken (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      tokenType TEXT NOT NULL DEFAULT 'FCM_ANDROID',
      deviceToken TEXT NOT NULL,
      p256dh TEXT,
      auth TEXT,
      deviceInstallId TEXT,
      platform TEXT NOT NULL DEFAULT 'android_apk',
      appVersion TEXT,
      lang TEXT NOT NULL DEFAULT 'en',
      notificationsEnabled INTEGER NOT NULL DEFAULT 1,
      isActive INTEGER NOT NULL DEFAULT 1,
      failureCount INTEGER NOT NULL DEFAULT 0,
      lastError TEXT,
      lastSeenAt TEXT NOT NULL DEFAULT (datetime('now')),
      updatedAt TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_device_push_unique_token ON DevicePushToken(tokenType, deviceToken)`,
    `CREATE INDEX IF NOT EXISTS idx_device_push_cust_active ON DevicePushToken(customerId, isActive, notificationsEnabled)`,
    `CREATE TABLE IF NOT EXISTS CustomerNotification (
      id TEXT PRIMARY KEY,
      eventId TEXT NOT NULL UNIQUE,
      customerId TEXT NOT NULL,
      txType TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'transactions_high',
      amount REAL NOT NULL DEFAULT 0,
      newBalance REAL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      titleAr TEXT,
      bodyAr TEXT,
      deepLink TEXT,
      metadataJson TEXT,
      deliveryStatus TEXT NOT NULL DEFAULT 'PENDING',
      sentCount INTEGER NOT NULL DEFAULT 0,
      isRead INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      sentAt TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_cust_notif_history ON CustomerNotification(customerId, createdAt DESC)`
  ];
  for (const sql of statements) {
    await executor.execute(sql).catch(() => {});
  }
}

async function ensureLocalPushSchema() {
  if (localSchemaReady) return;
  await ensurePushTables(db);
  localSchemaReady = true;
}

async function ensureCloudPushSchema() {
  if (cloudSchemaReady || !tursoCloudClient) return;
  await ensurePushTables(tursoCloudClient);
  cloudSchemaReady = true;
}

function fmtBhd(val) {
  return Math.abs(Number(val || 0)).toFixed(3);
}

const TX_TEMPLATE_BUILDERS = {
  SALE_KHATA: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Khata Purchase • BD ${ctx.amt}`,
    titleAr: `مشتريات آجل • ${ctx.amt} د.ب`,
    bodyEn: `${ctx.itemsText}at Askar Supermarket${ctx.invSuffix}.${ctx.balSuffixEn}`,
    bodyAr: `${ctx.itemsTextAr}في أسواق عسكر${ctx.invSuffix}.${ctx.balSuffixAr}`
  }),
  SALE_CASH: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Purchase Receipt • BD ${ctx.amt} (Cash)`,
    titleAr: `إيصال شراء • ${ctx.amt} د.ب (نقداً)`,
    bodyEn: `${ctx.itemsText}paid by Cash${ctx.invSuffix}.`,
    bodyAr: `${ctx.itemsTextAr}تم الدفع نقداً${ctx.invSuffix}.`
  }),
  SALE_BANK: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Purchase Receipt • BD ${ctx.amt} (${ctx.methodLabel})`,
    titleAr: `إيصال شراء • ${ctx.amt} د.ب (${ctx.methodLabel})`,
    bodyEn: `${ctx.itemsText}paid via ${ctx.methodLabel}${ctx.invSuffix}.`,
    bodyAr: `${ctx.itemsTextAr}تم الدفع عبر ${ctx.methodLabel}${ctx.invSuffix}.`
  }),
  SALE_MESS_SPLIT: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Mess Bill Split • Your Share BD ${ctx.amt}`,
    titleAr: `فاتورة ميس مشتركة • حصتك ${ctx.amt} د.ب`,
    bodyEn: `${ctx.groupName ? `${ctx.groupName}: ` : ''}Total BD ${ctx.groupTotal || ctx.amt} (${ctx.memberCount || 2} members)${ctx.invSuffix}.${ctx.balSuffixEn}`,
    bodyAr: `${ctx.groupName ? `${ctx.groupName}: ` : ''}الإجمالي ${ctx.groupTotal || ctx.amt} د.ب (${ctx.memberCount || 2} أعضاء)${ctx.invSuffix}.${ctx.balSuffixAr}`
  }),
  KHATA_CHARGE: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Khata Charge • BD ${ctx.amt}`,
    titleAr: `قيد على الدفتر • ${ctx.amt} د.ب`,
    bodyEn: `${ctx.refText ? `${ctx.refText}. ` : 'Added to your Khata account.'}${ctx.balSuffixEn.trim()}`,
    bodyAr: `${ctx.refText ? `${ctx.refText}. ` : 'تمت إضافة المبلغ لحسابك.'}${ctx.balSuffixAr.trim()}`
  }),
  KHATA_PAYMENT: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Payment Received • BD ${ctx.amt}`,
    titleAr: `تم استلام الدفع • ${ctx.amt} د.ب`,
    bodyEn: `Paid via ${ctx.methodLabel}${ctx.refSuffix}.${ctx.balSuffixEn}`,
    bodyAr: `تم الدفع عبر ${ctx.methodLabel}${ctx.refSuffix}.${ctx.balSuffixAr}`
  }),
  BENEFIT_CLAIM_SUBMITTED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Payment Submitted • BD ${ctx.amt}`,
    titleAr: `تم إرسال طلب الدفع • ${ctx.amt} د.ب`,
    bodyEn: `BenefitPay ref #${ctx.ref || '-'} is pending cashier verification.`,
    bodyAr: `مرجع بنفت باي #${ctx.ref || '-'} قيد المراجعة من الكاشير.`
  }),
  BENEFIT_CLAIM_APPROVED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Payment Verified • BD ${ctx.amt}`,
    titleAr: `تم اعتماد الدفع • ${ctx.amt} د.ب`,
    bodyEn: `BenefitPay transfer verified${ctx.refSuffix}.${ctx.balSuffixEn}`,
    bodyAr: `تم اعتماد تحويل بنفت باي${ctx.refSuffix}.${ctx.balSuffixAr}`
  }),
  BENEFIT_CLAIM_REJECTED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Payment Claim Needs Check • BD ${ctx.amt}`,
    titleAr: `مراجعة طلب الدفع • ${ctx.amt} د.ب`,
    bodyEn: `BenefitPay ref #${ctx.ref || '-'} was not approved (${ctx.reason || 'Please check with counter'}).`,
    bodyAr: `لم يتم اعتماد مرجع بنفت باي #${ctx.ref || '-'} (${ctx.reason || 'يرجى مراجعة المحل'}).`
  }),
  SPONSOR_SETTLE_ALL: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Sponsor Settlement • BD ${ctx.amt}`,
    titleAr: `تسوية الكفيل • ${ctx.amt} د.ب`,
    bodyEn: `Your account balance was settled by sponsor.${ctx.balSuffixEn}`,
    bodyAr: `تمت تسوية حسابك من قبل الكفيل.${ctx.balSuffixAr}`
  }),
  ADVANCE_CREDIT_APPLIED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Advance Credit Applied • BD ${ctx.amt}`,
    titleAr: `استخدام الرصيد المقدم • ${ctx.amt} د.ب`,
    bodyEn: `BD ${ctx.amt} advance credit applied to your mess share.${ctx.balSuffixEn}`,
    bodyAr: `تم تحويل ${ctx.amt} د.ب من رصيدك المقدم لسداد حصة الميس.${ctx.balSuffixAr}`
  }),
  REFUND_ISSUED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Refund Credited • BD ${ctx.amt}`,
    titleAr: `تم استرجاع مبلغ • ${ctx.amt} د.ب`,
    bodyEn: `Refund issued via ${ctx.methodLabel}${ctx.invSuffix}${ctx.ref ? ` (Note ${ctx.ref})` : ''}.${ctx.balSuffixEn}`,
    bodyAr: `تم الاسترجاع عبر ${ctx.methodLabel}${ctx.invSuffix}${ctx.ref ? ` (إشعار ${ctx.ref})` : ''}.${ctx.balSuffixAr}`
  }),
  VOID_REVERSAL: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Transaction Cancelled • BD ${ctx.amt}`,
    titleAr: `إلغاء معاملة • ${ctx.amt} د.ب`,
    bodyEn: `${ctx.refText || `Entry #${ctx.ref || ctx.invoiceNo || '-'} reversed`}.${ctx.balSuffixEn}`,
    bodyAr: `${ctx.refText || `تم عكس القيد #${ctx.ref || ctx.invoiceNo || '-'}`}.${ctx.balSuffixAr}`
  }),
  BALANCE_ADJUSTMENT: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Balance Adjusted • ${ctx.signedAmt} BD`,
    titleAr: `تعديل الرصيد • ${ctx.signedAmt} د.ب`,
    bodyEn: `${ctx.refText || 'Manager balance update'}.${ctx.balSuffixEn}`,
    bodyAr: `${ctx.refText || 'تحديث الرصيد من الإدارة'}.${ctx.balSuffixAr}`
  }),
  BOOK_BALANCE_ADDED: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Opening Book Balance • BD ${ctx.amt}`,
    titleAr: `إضافة رصيد الدفتر السابق • ${ctx.amt} د.ب`,
    bodyEn: `Previous book balance of BD ${ctx.amt} added.${ctx.balSuffixEn}`,
    bodyAr: `تمت إضافة رصيد الدفتر السابق ${ctx.amt} د.ب.${ctx.balSuffixAr}`
  }),
  WRITE_OFF: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Balance Cleared • BD ${ctx.amt}`,
    titleAr: `إعفاء / تسوية رصيد • ${ctx.amt} د.ب`,
    bodyEn: `Account balance of BD ${ctx.amt} was cleared.${ctx.balSuffixEn}`,
    bodyAr: `تمت تسوية الرصيد بمبلغ ${ctx.amt} د.ب.${ctx.balSuffixAr}`
  }),
  DEPOSIT_COLLECTED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `NFC Card Deposit Held • BD ${ctx.amt}`,
    titleAr: `تم استلام تأمين البطاقة • ${ctx.amt} د.ب`,
    bodyEn: `Security deposit held in trust${ctx.refSuffix}.`,
    bodyAr: `تم حفظ مبلغ التأمين كأمانة${ctx.refSuffix}.`
  }),
  DEPOSIT_REFUNDED: (ctx) => ({
    channel: 'payments_high',
    titleEn: `Card Deposit Refunded • BD ${ctx.amt}`,
    titleAr: `تم استرجاع تأمين البطاقة • ${ctx.amt} د.ب`,
    bodyEn: `Card security deposit of BD ${ctx.amt} refunded${ctx.refSuffix}.`,
    bodyAr: `تم إرجاع تأمين البطاقة بمبلغ ${ctx.amt} د.ب${ctx.refSuffix}.`
  }),
  CASH_ADVANCE: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Cash Advance (Salfah) • BD ${ctx.amt}`,
    titleAr: `سلفة نقدية • ${ctx.amt} د.ب`,
    bodyEn: `Cash advance of BD ${ctx.amt} recorded${ctx.refSuffix}.`,
    bodyAr: `تم تسجيل سلفة نقدية بمبلغ ${ctx.amt} د.ب${ctx.refSuffix}.`
  }),
  MESS_MEMBERSHIP_CHANGE: (ctx) => ({
    channel: 'transactions_high',
    titleEn: `Mess Account Update`,
    titleAr: `تحديث حساب الميس`,
    bodyEn: `${ctx.customMessage || `Updated mess ledger${ctx.groupName ? ` (${ctx.groupName})` : ''}`}.${ctx.balSuffixEn}`,
    bodyAr: `${ctx.customMessage || `تم تحديث حساب الميس${ctx.groupName ? ` (${ctx.groupName})` : ''}`}.${ctx.balSuffixAr}`
  }),
  ACCOUNT_FREEZE_TOGGLE: (ctx) => ({
    channel: 'security_alerts',
    titleEn: ctx.isFrozen ? 'Khata Account Paused' : 'Khata Account Activated',
    titleAr: ctx.isFrozen ? 'تم إيقاف حساب الدفتر مؤقتاً' : 'تم تفعيل حساب الدفتر',
    bodyEn: ctx.isFrozen
      ? `Store credit purchases paused${ctx.reason ? ` (${ctx.reason})` : ''}. Contact counter if unexpected.`
      : 'Your Khata store credit account is now active again.',
    bodyAr: ctx.isFrozen
      ? `تم إيقاف المشتريات بالآجل مؤقتاً${ctx.reason ? ` (${ctx.reason})` : ''}.`
      : 'حساب الآجل الخاص بك مفعل الآن للشراء.'
  }),
  OVERDUE_DUE_REMINDER: (ctx) => ({
    channel: 'reminders_default',
    titleEn: `Payment Reminder • BD ${ctx.amt} Due`,
    titleAr: `تذكير بالدفع • الرصيد ${ctx.amt} د.ب`,
    bodyEn: `Your Khata balance of BD ${ctx.amt} is due. You can pay easily via BenefitPay inside the app.`,
    bodyAr: `رصيدك المستحق ${ctx.amt} د.ب. يمكنك الدفع بسهولة عبر بنفت باي من التطبيق.`
  }),
  DEVICE_SECURITY_ALERT: (ctx) => ({
    channel: 'security_alerts',
    titleEn: ctx.customTitle || 'Security Notice • Layali Account',
    titleAr: ctx.customTitleAr || 'تنبيه أمان الحساب',
    bodyEn: ctx.customMessage || 'Your linked device or card status was updated.',
    bodyAr: ctx.customMessageAr || 'تم تحديث حالة الجهاز أو البطاقة المرتبطة بحسابك.'
  })
};

/**
 * Normalizes any POS/Edge/Cloud transaction payload into a canonical bilingual notification event.
 */
export function buildCustomerTxNotification(tx = {}) {
  const rawType = String(tx.txType || 'SALE').toUpperCase();
  const methodUpper = String(tx.paymentMethod || tx.paymentType || '').toUpperCase();

  let canonicalType = rawType;
  if (rawType === 'SALE') {
    if (methodUpper === 'MESS_KHATA' || tx.metadata?.messId) canonicalType = 'SALE_MESS_SPLIT';
    else if (methodUpper === 'CREDIT' || methodUpper === 'KHATA' || methodUpper === 'KHATA_CREDIT') canonicalType = 'SALE_KHATA';
    else if (methodUpper === 'CASH') canonicalType = 'SALE_CASH';
    else canonicalType = 'SALE_BANK';
  } else if (rawType === 'REFUND') {
    canonicalType = 'REFUND_ISSUED';
  } else if (rawType === 'ADJUSTMENT') {
    canonicalType = 'BALANCE_ADJUSTMENT';
  }

  const rawAmt = Number(tx.amount ?? 0);
  const amt = fmtBhd(rawAmt);
  const signedAmt = `${rawAmt >= 0 ? '+' : '-'}${amt}`;
  const customerId = tx.customerId || tx.metadata?.customerId || null;
  const itemCount = Number(tx.itemCount || tx.metadata?.itemCount || 0);
  const itemsText = itemCount > 0 ? `${itemCount} item${itemCount === 1 ? '' : 's'} ` : '';
  const itemsTextAr = itemCount > 0 ? `${itemCount} أصناف ` : '';
  const invoiceNo = String(tx.invoiceNo || tx.metadata?.invoiceNo || '').trim();
  const ref = String(tx.reference || invoiceNo || '').trim();
  const invSuffix = invoiceNo ? ` (Inv #${invoiceNo})` : '';
  const refSuffix = ref ? ` (Ref #${ref})` : '';

  const hasNewBal = tx.newBalance !== undefined && tx.newBalance !== null && !Number.isNaN(Number(tx.newBalance));
  const balFormatted = hasNewBal ? Number(tx.newBalance).toFixed(3) : null;
  const balSuffixEn = balFormatted !== null ? ` Balance: BD ${balFormatted}.` : '';
  const balSuffixAr = balFormatted !== null ? ` الرصيد: ${balFormatted} د.ب.` : '';

  let methodLabel = 'Cash';
  if (methodUpper.includes('BENEFIT')) methodLabel = 'BenefitPay';
  else if (methodUpper.includes('CARD')) methodLabel = 'Card';
  else if (methodUpper.includes('KHATA') || methodUpper.includes('CREDIT')) methodLabel = 'Khata';
  else if (methodUpper.includes('BANK') || methodUpper.includes('TAP')) methodLabel = 'Bank';

  const ctx = {
    amt,
    signedAmt,
    rawAmt,
    itemsText,
    itemsTextAr,
    invoiceNo,
    invSuffix,
    ref,
    refSuffix,
    refText: tx.reference || '',
    methodLabel,
    balSuffixEn,
    balSuffixAr,
    groupName: tx.groupName || tx.metadata?.groupName || '',
    groupTotal: tx.groupTotal !== undefined ? fmtBhd(tx.groupTotal) : (tx.metadata?.groupTotal !== undefined ? fmtBhd(tx.metadata.groupTotal) : ''),
    memberCount: tx.memberCount || tx.metadata?.memberCount || '',
    isFrozen: Boolean(tx.isFrozen ?? tx.metadata?.isFrozen),
    reason: tx.reason || tx.metadata?.reason || '',
    customTitle: tx.title || '',
    customMessage: tx.message || '',
    customTitleAr: tx.titleAr || '',
    customMessageAr: tx.messageAr || ''
  };

  const builder = TX_TEMPLATE_BUILDERS[canonicalType] || TX_TEMPLATE_BUILDERS.SALE_KHATA;
  const built = builder(ctx);

  const detBase = tx.eventId || tx.id || (
    invoiceNo
      ? `${canonicalType}_${invoiceNo}_${customerId || 'all'}`
      : (ref ? `${canonicalType}_${ref}_${customerId || 'all'}` : `${canonicalType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`)
  );
  const eventId = String(detBase).replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 120);

  return {
    id: eventId,
    eventId,
    txType: canonicalType,
    channel: built.channel,
    title: tx.useLegacyTitle && tx.title ? tx.title : built.titleEn,
    message: tx.useLegacyMessage && tx.message ? tx.message : built.bodyEn,
    titleEn: built.titleEn,
    bodyEn: built.bodyEn,
    titleAr: built.titleAr,
    bodyAr: built.bodyAr,
    amount: Number((rawAmt || 0).toFixed(3)),
    formattedAmount: `${Number(Math.abs(rawAmt || 0)).toFixed(3)} BHD`,
    newBalance: balFormatted !== null ? Number(balFormatted) : null,
    reference: ref,
    invoiceNo,
    paymentMethod: tx.paymentMethod || tx.paymentType || 'CASH',
    customerId,
    customerName: tx.customerName || null,
    deepLink: customerId ? `/customer/${customerId}?tx=${encodeURIComponent(eventId)}` : '/',
    timestamp: tx.timestamp || new Date().toISOString(),
    metadata: tx.metadata || {}
  };
}

export function initPushNotificationService(app) {
  fastifyInstance = app;
  ensureLocalPushSchema().catch(() => {});
}

export function getVapidPublicKey() {
  return VAPID_PUBLIC_KEY;
}

export function registerPushSubscription(sub) {
  if (!sub || !sub.endpoint) return false;
  pushSubscriptions.set(sub.endpoint, {
    ...sub,
    customerId: sub.customerId || null,
    customerName: sub.customerName || null,
    updatedAt: new Date().toISOString()
  });
  saveSubscriptions();

  if (sub.customerId && sub.keys?.p256dh && sub.keys?.auth) {
    registerDevicePushToken({
      customerId: sub.customerId,
      tokenType: 'WEB_PUSH',
      deviceToken: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      platform: 'web_pwa'
    }).catch(() => {});
  }
  return true;
}

export function unregisterPushSubscription(endpoint) {
  if (!endpoint) return false;
  const removed = pushSubscriptions.delete(endpoint);
  if (removed) saveSubscriptions();
  unregisterDevicePushToken({ tokenType: 'WEB_PUSH', deviceToken: endpoint }).catch(() => {});
  return removed;
}

export function getActiveSubscriptionsCount() {
  return pushSubscriptions.size;
}

export async function registerDevicePushToken(payload = {}) {
  const {
    customerId,
    tokenType = 'FCM_ANDROID',
    deviceToken,
    p256dh = null,
    auth = null,
    deviceInstallId = null,
    platform = tokenType === 'WEB_PUSH' ? 'web_pwa' : 'android_apk',
    appVersion = null,
    lang = 'en',
    notificationsEnabled = true
  } = payload;

  const cleanCustId = String(customerId || '').trim();
  const cleanToken = String(deviceToken || '').trim();
  if (!cleanCustId || !cleanToken) {
    return { success: false, error: 'customerId and deviceToken are required' };
  }

  const normalizedType = tokenType === 'WEB_PUSH' ? 'WEB_PUSH' : 'FCM_ANDROID';
  const rowId = `dpt_${crypto.randomBytes(8).toString('hex')}`;
  const args = [
    rowId,
    cleanCustId,
    normalizedType,
    cleanToken,
    p256dh,
    auth,
    deviceInstallId ? String(deviceInstallId).trim() : null,
    String(platform || 'android_apk'),
    appVersion ? String(appVersion) : null,
    ['en', 'ar', 'bilingual'].includes(lang) ? lang : 'en',
    notificationsEnabled ? 1 : 0
  ];

  const sql = `INSERT INTO DevicePushToken (
      id, customerId, tokenType, deviceToken, p256dh, auth, deviceInstallId,
      platform, appVersion, lang, notificationsEnabled, isActive, failureCount, lastError, lastSeenAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, datetime('now'), datetime('now'))
    ON CONFLICT(tokenType, deviceToken) DO UPDATE SET
      customerId = excluded.customerId,
      p256dh = COALESCE(excluded.p256dh, DevicePushToken.p256dh),
      auth = COALESCE(excluded.auth, DevicePushToken.auth),
      deviceInstallId = COALESCE(excluded.deviceInstallId, DevicePushToken.deviceInstallId),
      platform = excluded.platform,
      appVersion = COALESCE(excluded.appVersion, DevicePushToken.appVersion),
      lang = excluded.lang,
      notificationsEnabled = excluded.notificationsEnabled,
      isActive = 1,
      failureCount = 0,
      lastError = NULL,
      lastSeenAt = datetime('now'),
      updatedAt = datetime('now')`;

  await ensureLocalPushSchema();
  await db.execute({ sql, args });

  // Prevent stale cross-account leaks if the same phone install switched customer login
  if (deviceInstallId) {
    await db.execute({
      sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now')
            WHERE deviceInstallId = ? AND customerId != ?`,
      args: [String(deviceInstallId).trim(), cleanCustId]
    }).catch(() => {});
  }

  if (tursoCloudClient) {
    await ensureCloudPushSchema().catch(() => {});
    await tursoCloudClient.execute({ sql, args }).catch(() => {});
    if (deviceInstallId) {
      await tursoCloudClient.execute({
        sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now')
              WHERE deviceInstallId = ? AND customerId != ?`,
        args: [String(deviceInstallId).trim(), cleanCustId]
      }).catch(() => {});
    }
  }

  return { success: true, customerId: cleanCustId, tokenType: normalizedType };
}

export async function unregisterDevicePushToken({ tokenType, deviceToken, customerId, deviceInstallId } = {}) {
  const executors = [db, tursoCloudClient].filter(Boolean);
  for (const exec of executors) {
    try {
      await ensurePushTables(exec);
      if (deviceToken) {
        await exec.execute({
          sql: tokenType
            ? `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE tokenType = ? AND deviceToken = ?`
            : `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE deviceToken = ?`,
          args: tokenType ? [tokenType, deviceToken] : [deviceToken]
        });
      } else if (customerId && deviceInstallId) {
        await exec.execute({
          sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE customerId = ? AND deviceInstallId = ?`,
          args: [customerId, deviceInstallId]
        });
      } else if (customerId) {
        await exec.execute({
          sql: `UPDATE DevicePushToken SET isActive = 0, updatedAt = datetime('now') WHERE customerId = ?`,
          args: [customerId]
        });
      }
    } catch {
      // ignore offline cloud errors
    }
  }
  return { success: true };
}

export async function getCustomerNotificationsHistory(customerId, limit = 30) {
  const cleanId = String(customerId || '').trim();
  if (!cleanId) return { notifications: [], unreadCount: 0 };

  const safeLimit = Math.min(100, Math.max(1, Number(limit || 30)));
  const exec = tursoCloudClient || db;
  try {
    await ensurePushTables(exec);
    const [rowsRes, unreadRes] = await Promise.all([
      exec.execute({
        sql: `SELECT id, eventId, customerId, txType, channel, amount, newBalance, title, body, titleAr, bodyAr,
                     deepLink, deliveryStatus, sentCount, isRead, createdAt, sentAt
              FROM CustomerNotification
              WHERE customerId = ?
              ORDER BY createdAt DESC
              LIMIT ?`,
        args: [cleanId, safeLimit]
      }),
      exec.execute({
        sql: `SELECT COUNT(*) AS cnt FROM CustomerNotification WHERE customerId = ? AND isRead = 0`,
        args: [cleanId]
      })
    ]);
    return {
      notifications: rowsRes.rows || [],
      unreadCount: Number(unreadRes.rows?.[0]?.cnt || 0)
    };
  } catch {
    return { notifications: [], unreadCount: 0 };
  }
}

export async function markCustomerNotificationsRead(customerId) {
  const cleanId = String(customerId || '').trim();
  if (!cleanId) return { success: false };
  for (const exec of [db, tursoCloudClient].filter(Boolean)) {
    try {
      await ensurePushTables(exec);
      await exec.execute({
        sql: `UPDATE CustomerNotification SET isRead = 1 WHERE customerId = ? AND isRead = 0`,
        args: [cleanId]
      });
    } catch {
      // ignore offline error
    }
  }
  return { success: true };
}

export async function getPushSystemDiagnostics() {
  const fcm = getFcmStatus();
  let fcmTokensCount = 0;
  let webTokensCount = 0;
  try {
    await ensureLocalPushSchema();
    const res = await db.execute(
      `SELECT tokenType, COUNT(*) AS cnt FROM DevicePushToken WHERE isActive = 1 AND notificationsEnabled = 1 GROUP BY tokenType`
    );
    for (const r of (res.rows || [])) {
      if (r.tokenType === 'FCM_ANDROID') fcmTokensCount = Number(r.cnt || 0);
      if (r.tokenType === 'WEB_PUSH') webTokensCount = Number(r.cnt || 0);
    }
  } catch {}
  return {
    fcmConfigured: fcm.configured,
    fcmProjectId: fcm.projectId,
    activeFcmAndroidTokens: fcmTokensCount,
    activeWebPushTokens: webTokensCount,
    legacySubscriptions: pushSubscriptions.size,
    wsClients: fastifyInstance?.websocketServer?.clients?.size || 0
  };
}

function resolveLocalizedTitleAndBody(payload, langPref = 'en') {
  if (langPref === 'ar') {
    return {
      title: payload.titleAr || payload.titleEn || payload.title,
      body: payload.bodyAr || payload.bodyEn || payload.message
    };
  }
  if (langPref === 'bilingual') {
    const enTitle = payload.titleEn || payload.title;
    const enBody = payload.bodyEn || payload.message;
    const arBody = payload.bodyAr || '';
    return {
      title: enTitle,
      body: arBody ? `${enBody} | ${arBody}` : enBody
    };
  }
  return {
    title: payload.titleEn || payload.title,
    body: payload.bodyEn || payload.message
  };
}

async function persistNotificationLog(exec, payload, status = 'PENDING', sentCount = 0) {
  if (!exec || !payload.customerId) return;
  if (exec === db) {
    await ensureLocalPushSchema();
  } else {
    await ensurePushTables(exec);
  }
  await exec.execute({
    sql: `INSERT INTO CustomerNotification (
            id, eventId, customerId, txType, channel, amount, newBalance, title, body, titleAr, bodyAr,
            deepLink, metadataJson, deliveryStatus, sentCount, isRead, createdAt, sentAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'), CASE WHEN ? = 'SENT' THEN datetime('now') ELSE NULL END)
          ON CONFLICT(eventId) DO UPDATE SET
            deliveryStatus = CASE WHEN excluded.sentCount > CustomerNotification.sentCount OR CustomerNotification.deliveryStatus = 'PENDING' THEN excluded.deliveryStatus ELSE CustomerNotification.deliveryStatus END,
            sentCount = MAX(CustomerNotification.sentCount, excluded.sentCount),
            sentAt = COALESCE(CustomerNotification.sentAt, excluded.sentAt)`,
    args: [
      `notif_${crypto.randomBytes(6).toString('hex')}`,
      payload.eventId,
      String(payload.customerId),
      payload.txType,
      payload.channel || 'transactions_high',
      Number(payload.amount || 0),
      payload.newBalance ?? null,
      payload.titleEn || payload.title,
      payload.bodyEn || payload.message,
      payload.titleAr || null,
      payload.bodyAr || null,
      payload.deepLink || '/',
      JSON.stringify(payload.metadata || {}),
      status,
      sentCount,
      status
    ]
  }).catch(() => {});
}

async function dispatchDirectlyToDeviceTokens(payload) {
  const customerId = payload.customerId ? String(payload.customerId).trim() : null;
  if (!customerId) return { fcmSent: 0, webPushSent: 0, tokensChecked: 0, errors: [] };

  const tokenMap = new Map(); // `${tokenType}:${deviceToken}` -> row
  for (const exec of [db, tursoCloudClient].filter(Boolean)) {
    try {
      await ensurePushTables(exec);
      const tRes = await exec.execute({
        sql: `SELECT id, tokenType, deviceToken, p256dh, auth, lang
              FROM DevicePushToken
              WHERE (customerId = ? OR customerId = 'ALL') AND isActive = 1 AND notificationsEnabled = 1`,
        args: [customerId]
      });
      for (const r of (tRes.rows || [])) {
        tokenMap.set(`${r.tokenType}:${r.deviceToken}`, r);
      }
    } catch {}
  }

  // Fallback compatibility with legacy PushSubscription table in Turso
  if (tursoCloudClient) {
    try {
      const legacyRes = await tursoCloudClient.execute({
        sql: `SELECT endpoint, p256dh, auth FROM PushSubscription WHERE customerId = ? OR customerId = 'ALL'`,
        args: [customerId]
      });
      for (const r of (legacyRes.rows || [])) {
        if (r.endpoint && r.p256dh && r.auth && !tokenMap.has(`WEB_PUSH:${r.endpoint}`)) {
          tokenMap.set(`WEB_PUSH:${r.endpoint}`, {
            tokenType: 'WEB_PUSH',
            deviceToken: r.endpoint,
            p256dh: r.p256dh,
            auth: r.auth,
            lang: 'en',
            legacy: true
          });
        }
      }
    } catch {}
  }

  let fcmSent = 0;
  let webPushSent = 0;
  const errors = [];
  const staleTokens = [];

  for (const row of tokenMap.values()) {
    const localized = resolveLocalizedTitleAndBody(payload, row.lang || 'en');
    if (row.tokenType === 'FCM_ANDROID') {
      try {
        const res = await sendFcmV1Message({
          token: row.deviceToken,
          title: localized.title,
          body: localized.body,
          channelId: payload.channel || 'transactions_high',
          tag: payload.eventId,
          data: {
            eventId: payload.eventId,
            customerId,
            txType: payload.txType,
            amount: payload.amount,
            formattedAmount: payload.formattedAmount,
            newBalance: payload.newBalance,
            versionMs: payload.versionMs || Date.now(),
            reference: payload.reference,
            invoiceNo: payload.invoiceNo,
            deepLink: payload.deepLink,
            titleEn: payload.titleEn,
            bodyEn: payload.bodyEn,
            titleAr: payload.titleAr,
            bodyAr: payload.bodyAr
          }
        });
        if (res.success) {
          fcmSent++;
        } else {
          if (res.unregistered) staleTokens.push({ tokenType: 'FCM_ANDROID', deviceToken: row.deviceToken });
          if (res.configured) errors.push(res.error);
        }
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    } else if (row.tokenType === 'WEB_PUSH' && row.p256dh && row.auth) {
      try {
        const webPayload = JSON.stringify({
          id: payload.eventId,
          eventId: payload.eventId,
          title: localized.title,
          message: localized.body,
          amount: payload.amount,
          formattedAmount: payload.formattedAmount,
          newBalance: payload.newBalance,
          versionMs: payload.versionMs || Date.now(),
          invoiceNo: payload.invoiceNo,
          reference: payload.reference,
          customerId,
          customerName: payload.customerName,
          txType: payload.txType,
          deepLink: payload.deepLink,
          timestamp: payload.timestamp
        });
        await webpush.sendNotification(
          { endpoint: row.deviceToken, keys: { p256dh: row.p256dh, auth: row.auth } },
          webPayload
        );
        webPushSent++;
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          staleTokens.push({ tokenType: 'WEB_PUSH', deviceToken: row.deviceToken, legacy: row.legacy });
        } else {
          errors.push(err?.message || String(err));
        }
      }
    }
  }

  for (const stale of staleTokens) {
    await unregisterDevicePushToken({ tokenType: stale.tokenType, deviceToken: stale.deviceToken }).catch(() => {});
    if (stale.legacy && tursoCloudClient) {
      tursoCloudClient.execute({ sql: `DELETE FROM PushSubscription WHERE endpoint = ?`, args: [stale.deviceToken] }).catch(() => {});
    }
  }

  return { fcmSent, webPushSent, tokensChecked: tokenMap.size, errors };
}

async function enqueueRetryPushJob(payload) {
  try {
    const jobId = `push_${crypto.randomBytes(6).toString('hex')}`;
    await db.execute({
      sql: `INSERT INTO AsyncJobQueue (id, topic, entityId, payload, status, attempts, nextRunAt, createdAt)
            VALUES (?, 'CUSTOMER_PUSH_EVENT', ?, ?, 'PENDING', 0, datetime('now', '+5 seconds'), datetime('now'))`,
      args: [jobId, payload.eventId, JSON.stringify(payload)]
    });
  } catch {
    // AsyncJobQueue may not yet be created on early boot; ignore gracefully
  }
}

export async function deliverPushEventFromOutbox(payload) {
  if (!payload || !payload.customerId) return { success: true, skipped: true };
  const directRes = await dispatchDirectlyToDeviceTokens(payload);
  let portalSent = 0;
  let portalError = null;

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.PUSH_DISPATCH_SECRET) {
      headers['x-push-dispatch-secret'] = process.env.PUSH_DISPATCH_SECRET;
    }
    const resp = await fetch(PORTAL_DISPATCH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (resp.ok) {
      const data = await resp.json().catch(() => ({}));
      portalSent = Number(data?.dispatched || 0);
    } else {
      portalError = `HTTP ${resp.status}`;
    }
  } catch (err) {
    portalError = err?.message || 'Portal unreachable';
  }

  const totalSent = directRes.fcmSent + directRes.webPushSent + portalSent;
  const finalStatus = totalSent > 0 ? 'SENT' : (portalError ? 'FAILED' : 'NO_TOKEN');
  await persistNotificationLog(db, payload, finalStatus, totalSent);
  if (tursoCloudClient) {
    await persistNotificationLog(tursoCloudClient, payload, finalStatus, totalSent);
  }

  if (portalError && totalSent === 0) {
    throw new Error(portalError);
  }

  return { success: true, totalSent, directRes, portalSent };
}

/**
 * Universal non-blocking customer + POS transaction notification broadcaster.
 * Covers WebSockets + Native Android Bar (FCM) + Web Push + CustomerNotification history + Retry Outbox.
 */
export function broadcastTransactionEvent(tx) {
  if (!tx || !tx.txType) return;

  const payload = buildCustomerTxNotification(tx);

  // Guard against zero-amount phantom SALE noise while keeping non-amount notices (freeze, claim rejected, etc.)
  const allowsZeroAmount = ['ACCOUNT_FREEZE_TOGGLE', 'DEVICE_SECURITY_ALERT', 'MESS_MEMBERSHIP_CHANGE', 'BENEFIT_CLAIM_REJECTED', 'VOID_REVERSAL'].includes(payload.txType);
  if (payload.amount === 0 && !allowsZeroAmount) {
    return { success: true, ignored: true, message: 'Zero-amount transaction omitted from customer notifications' };
  }

  const wsMessage = JSON.stringify({
    type: 'TRANSACTION_NOTIFICATION',
    payload,
    timestamp: payload.timestamp
  });

  // 1. Broadcast to all active Fastify WebSocket clients (Customer tab, Cashier POS, F100)
  let broadcastCount = 0;
  if (fastifyInstance?.websocketServer?.clients) {
    fastifyInstance.websocketServer.clients.forEach((client) => {
      if (client.readyState === 1) {
        try {
          client.send(wsMessage);
          broadcastCount++;
        } catch {}
      }
    });
  }

  // 2. Legacy in-memory Web Push subscribers
  let webPushCount = 0;
  const pushPayload = JSON.stringify({
    id: payload.eventId,
    eventId: payload.eventId,
    title: payload.title,
    message: payload.message,
    amount: payload.amount,
    formattedAmount: payload.formattedAmount,
    newBalance: payload.newBalance,
    invoiceNo: payload.invoiceNo,
    customerId: payload.customerId,
    customerName: payload.customerName,
    txType: payload.txType,
    deepLink: payload.deepLink,
    timestamp: payload.timestamp
  });

  for (const [endpoint, sub] of pushSubscriptions.entries()) {
    const matchesCustomer = Boolean(
      (payload.customerId && sub.customerId === payload.customerId) ||
      sub.customerId === 'ALL'
    );
    if (matchesCustomer) {
      webpush.sendNotification(sub, pushPayload).then(() => {
        webPushCount++;
      }).catch((err) => {
        if (err.statusCode === 404 || err.statusCode === 410) {
          pushSubscriptions.delete(endpoint);
          saveSubscriptions();
        }
      });
    }
  }

  // 3. Deliver Real-Time Edge Stream Update + Customer Android APK (FCM) + Cloud Web Push + History with Outbox retry fallback
  if (payload.customerId) {
    const streamVersionMs = Number(payload.versionMs || Date.now());
    emitPosRealtimeBalanceUpdate({
      type: payload.txType === 'ACCOUNT_FREEZE_TOGGLE' ? 'FREEZE_UPDATED' : 'BALANCE_UPDATED',
      eventId: payload.eventId,
      customerId: payload.customerId,
      versionMs: streamVersionMs,
      newBalance: payload.newBalance ?? null,
      amount: Number(payload.amount || 0),
      txType: payload.txType,
      invoiceNo: payload.invoiceNo || null,
      reference: payload.reference || null,
      isFrozen: payload.metadata?.isFrozen ?? null
    }).catch(() => {});

    Promise.resolve().then(async () => {
      await persistNotificationLog(db, payload, 'PENDING', 0);
      try {
        await deliverPushEventFromOutbox({ ...payload, versionMs: streamVersionMs });
      } catch {
        await enqueueRetryPushJob({ ...payload, versionMs: streamVersionMs });
      }
    }).catch(() => {});
  }

  return { success: true, broadcastCount, webPushSubscribers: pushSubscriptions.size, payload };
}

/**
 * Fans out one individual notification per Mess Group member with their own exact split share.
 */
export function broadcastMessSplitNotification({
  saleId = null,
  invoiceNo = '',
  messId = '',
  messName = '',
  totalAmount = 0,
  memberRows = [],
  txType = 'SALE_MESS_SPLIT',
  paymentMethod = 'MESS_KHATA',
  itemCount = 0
} = {}) {
  if (!Array.isArray(memberRows) || memberRows.length === 0) return [];
  const results = [];
  for (const member of memberRows) {
    const custId = member.customerId || member.id;
    const shareAmt = Number(member.shareAmount ?? member.splitAmount ?? member.amount ?? 0);
    if (!custId || Math.abs(shareAmt) <= 0.0001) continue;
    results.push(broadcastTransactionEvent({
      eventId: `${txType}_${invoiceNo || saleId || Date.now()}_${custId}`,
      txType,
      amount: Math.abs(shareAmt),
      invoiceNo,
      reference: invoiceNo || saleId,
      paymentMethod,
      customerId: custId,
      customerName: member.name || member.customerName || null,
      newBalance: member.newBalance !== undefined ? Number(member.newBalance) : null,
      itemCount,
      groupName: messName,
      groupTotal: Number(totalAmount || 0),
      memberCount: memberRows.length,
      metadata: {
        saleId,
        messId,
        groupName: messName,
        groupTotal: Number(totalAmount || 0),
        memberCount: memberRows.length,
        shareAmount: Math.abs(shareAmt)
      }
    }));
  }
  return results;
}
