import { db, tursoCloudClient } from '../db.js';
import { managerAuth, generateKhataDeviceToken, generateKhataPairToken } from '../middleware/auth.js';
import { getCustomerWithBalanceById } from './khata.js';
import {
  sendOnboardingMessage,
  sendPrePaydayStatementMessage,
  runPrePaydayBatch,
  batchOnboardExistingCustomers,
  getWhatsAppAnalytics,
  updateWhatsAppMessageStatus,
  retryFailedMessage,
  getWhatsAppConfig,
  sendAgingReminderMessage,
  batchSendAgingReminders,
  buildTieredAgingReminderMessage,
  sendWhatsAppTemplateMessage,
  sendWhatsAppMessage,
  normalizeBahrainPhone
} from '../services/whatsappService.js';
import { FifoEngine } from '../services/fifoEngine.js';

export default async function whatsappRoutes(fastify, options) {
  const WEBHOOK_VERIFY_TOKEN = (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || 'askar_layali_webhook_secret_2026').trim();

  // 1. WhatsApp Configuration & Service Status
  fastify.get('/api/whatsapp/status', async (request, reply) => {
    const config = getWhatsAppConfig();
    return {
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
    };
  });

  // 2. Meta Webhook Verification Endpoint (GET)
  // Meta pings this with hub.mode, hub.verify_token, hub.challenge to verify ownership
  fastify.get('/api/whatsapp/webhook', async (request, reply) => {
    const mode = request.query['hub.mode'];
    const token = request.query['hub.verify_token'];
    const challenge = request.query['hub.challenge'];

    if (mode === 'subscribe' && token === WEBHOOK_VERIFY_TOKEN) {
      console.log('✅ [WhatsApp Webhook] Meta challenge successfully verified.');
      return reply
        .code(200)
        .header('Content-Type', 'text/plain')
        .send(challenge);
    } else {
      console.warn('⚠️ [WhatsApp Webhook] Verification token mismatch:', { mode, tokenReceived: token });
      return reply.code(403).send('Forbidden: Token mismatch');
    }
  });

  // 3. Meta Webhook Event Notification Endpoint (POST)
  // Receives real-time delivery lifecycle updates: SENT -> DELIVERED -> READ -> FAILED
  fastify.post('/api/whatsapp/webhook', async (request, reply) => {
    try {
      const body = request.body || {};
      const entries = body.entry || [];
      let processedCount = 0;

      for (const entry of entries) {
        const changes = entry.changes || [];
        for (const change of changes) {
          const val = change.value || {};

          // Process status updates (delivered, read, failed)
          if (val.statuses && Array.isArray(val.statuses)) {
            for (const st of val.statuses) {
              const wamid = st.id;
              const rawStatus = (st.status || '').toUpperCase();
              const timestamp = st.timestamp;
              const errorMessage = st.errors ? JSON.stringify(st.errors) : null;

              if (wamid && rawStatus) {
                await updateWhatsAppMessageStatus({
                  wamid,
                  status: rawStatus,
                  timestamp,
                  errorMessage
                });
                processedCount++;
              }
            }
          }

          // Process inbound messages: bind confirmations OR auto-reply with signed 1-tap pairing link
          if (val.messages && Array.isArray(val.messages)) {
            for (const msg of val.messages) {
              const fromPhone = normalizeBahrainPhone(msg.from);
              const buttonReplyId = msg.interactive?.button_reply?.id || '';
              const buttonReplyTitle = msg.interactive?.button_reply?.title || '';
              const msgText = buttonReplyTitle || msg.text?.body || (msg.type ? `[${msg.type.toUpperCase()}]` : 'Message');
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
                const cust = custRes.rows?.[0];
                const customerId = cust?.id || `anon_${fromPhone}`;
                const customerName = cust?.name || `Customer (+${fromPhone})`;
                const balance = Number(cust?.balance || 0);

                // Handle interactive or APPROVE <CODE> bind confirmation
                const approveMatch = String(msg.text?.body || '').trim().match(/^APPROVE\s+([A-Z0-9]{4,8})$/i);
                const denyMatch = String(msg.text?.body || '').trim().match(/^DENY\s+([A-Z0-9]{4,8})$/i);
                const isBtnApprove = buttonReplyId.startsWith('BIND_APPROVE:');
                const isBtnDeny = buttonReplyId.startsWith('BIND_DENY:');

                if (isBtnApprove || isBtnDeny || approveMatch || denyMatch) {
                  const targetDb = tursoCloudClient || db;
                  const reqId = isBtnApprove
                    ? buttonReplyId.slice('BIND_APPROVE:'.length)
                    : isBtnDeny
                      ? buttonReplyId.slice('BIND_DENY:'.length)
                      : null;
                  const shortCode = approveMatch?.[1]?.toUpperCase() || denyMatch?.[1]?.toUpperCase() || null;
                  const isApprove = isBtnApprove || Boolean(approveMatch);

                  const pRes = reqId
                    ? await targetDb.execute({ sql: `SELECT * FROM KhataDeviceBindRequest WHERE id = ? AND status = 'PENDING' LIMIT 1`, args: [reqId] })
                    : await targetDb.execute({ sql: `SELECT * FROM KhataDeviceBindRequest WHERE shortCode = ? AND status = 'PENDING' ORDER BY createdAt DESC LIMIT 1`, args: [shortCode] });

                  const bindReq = pRes.rows?.[0];
                  if (bindReq) {
                    const reqDigits = normalizeBahrainPhone(bindReq.phone || '');
                    const phoneMatches = !reqDigits || reqDigits === fromPhone || reqDigits.endsWith(nationalDigits);
                    if (phoneMatches) {
                      const reqCustId = String(bindReq.customerId);
                      if (isApprove) {
                        const pinCode = String(cust?.pinCode || '1234').trim();
                        const deviceToken = generateKhataDeviceToken(reqCustId, pinCode);
                        await targetDb.execute({
                          sql: `UPDATE KhataDeviceBindRequest SET status = 'APPROVED', approvedBy = ?, deviceToken = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
                          args: [isBtnApprove ? 'WA_BUTTON' : 'WA_TEXT', deviceToken, bindReq.id]
                        });
                        const config = getWhatsAppConfig();
                        const pairTok = generateKhataPairToken(reqCustId, 24 * 60 * 60 * 1000);
                        const pairUrl = `${config.pwaBaseUrl}/tab/${encodeURIComponent(reqCustId)}?pair=${encodeURIComponent(pairTok)}`;
                        await sendWhatsAppMessage(fromPhone, `✅ *Verified!*\n\nHello *${bindReq.customerName || customerName}*,\nYour Layali Khata app is now connected to *${bindReq.deviceLabel || 'this phone'}*.\n\nReturn to the Layali app, or tap below:\n${pairUrl}\n\n_Not you? Reply FREEZE anytime to sign out all devices._`);
                      } else {
                        await targetDb.execute({
                          sql: `UPDATE KhataDeviceBindRequest SET status = 'DENIED', approvedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
                          args: [isBtnDeny ? 'WA_BUTTON' : 'WA_TEXT', bindReq.id]
                        });
                        await sendWhatsAppMessage(fromPhone, `🛡️ *Blocked for Your Safety*\nLogin request denied. Your Khata account remains protected.`);
                      }
                      continue;
                    }
                  }
                }

                // Self-Service Panic Kill ("FREEZE" / "LOCK" / "LOGOUT ALL"): revokes sessions AND locks NFC card
                const freezeCmd = String(msg.text?.body || '').trim().match(/^(FREEZE|LOCK|LOGOUT ALL)$/i);
                if (freezeCmd && cust?.id) {
                  const targetDb = tursoCloudClient || db;
                  const nowMs = Date.now();
                  const nowIso = new Date(nowMs).toISOString();
                  await targetDb.execute({
                    sql: `CREATE TABLE IF NOT EXISTS CustomerSecurityState (customerId TEXT PRIMARY KEY, revokedBeforeMs INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL)`
                  }).catch(() => {});
                  await targetDb.execute({
                    sql: `UPDATE CustomerDevice SET isRevoked = 1 WHERE customerId = ?`,
                    args: [String(cust.id)]
                  }).catch(() => {});
                  await targetDb.execute({
                    sql: `INSERT INTO CustomerSecurityState (customerId, revokedBeforeMs, updatedAt) VALUES (?, ?, ?) ON CONFLICT(customerId) DO UPDATE SET revokedBeforeMs = excluded.revokedBeforeMs, updatedAt = excluded.updatedAt`,
                    args: [String(cust.id), nowMs, nowIso]
                  }).catch(() => {});
                  for (const dbConn of [db, ...(tursoCloudClient ? [tursoCloudClient] : [])]) {
                    await dbConn.execute({
                      sql: `UPDATE Customer SET is_frozen = 1, is_active = 0, isActive = 0, freeze_reason = 'WHATSAPP_PANIC', frozen_at = ?, freeze_updated_ms = ?, updatedAt = datetime('now') WHERE id = ?`,
                      args: [nowIso, nowMs, String(cust.id)]
                    }).catch(() => {});
                  }
                  await sendWhatsAppMessage(fromPhone, `🛡️ *Full Panic Lock Activated*\n\nHello *${customerName}*,\n1. All signed-in phones & browsers have been signed out.\n2. Your Khata & NFC card are now *FROZEN* against in-store purchases.`);
                  continue;
                }

                const config = getWhatsAppConfig();
                const pairTok = cust?.id ? generateKhataPairToken(customerId, 7 * 24 * 60 * 60 * 1000) : '';
                const tabUrl = pairTok
                  ? `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}?pair=${encodeURIComponent(pairTok)}`
                  : `${config.pwaBaseUrl}/tab/${encodeURIComponent(customerId)}`;
                const statementUrl = `${config.pwaBaseUrl}/statement/${encodeURIComponent(customerId)}`;
                const apkUrl = `${config.pwaBaseUrl}/layali-khata.apk`;
                const formattedBal = balance.toFixed(3);

                // 1. Send permanent Meta-approved template (Guaranteed 100% delivery anytime)
                await sendWhatsAppTemplateMessage(fromPhone, 'layali_onboarding', [customerName, tabUrl], 'en');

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

                await sendWhatsAppMessage(fromPhone, replyText);
              } catch (e) {
                console.warn('⚠️ [WhatsApp Inbound Auto-Reply Error]:', e.message);
              }
            }
          }
        }
      }

      // Meta requires immediate 200 OK acknowledgment
      return reply.code(200).send({ success: true, processed: processedCount });
    } catch (err) {
      console.error('❌ [WhatsApp Webhook Error]:', err);
      // Still return 200 so Meta does not retry incessantly
      return reply.code(200).send({ success: false, error: err.message });
    }
  });

  // 4. WhatsApp Delivery Analytics & KPI Telemetry
  fastify.get('/api/whatsapp/analytics', { preHandler: managerAuth }, async (request, reply) => {
    const analytics = await getWhatsAppAnalytics();
    return analytics;
  });

  const isSandboxLiveWhatsApp = process.env.DISABLE_EXTERNAL_SYNC === 'true' && process.env.ALLOW_LIVE_WHATSAPP === 'true';

  // 5. Batch Onboarding for Existing Customers (Preview & Run)
  fastify.post('/api/whatsapp/batch-onboard-existing', { preHandler: managerAuth }, async (request, reply) => {
    const { dryRun = false, limit = 200, offset = 0, delayMs = 200, force = false, confirmSandboxBatch = false } = request.body || {};
    if (isSandboxLiveWhatsApp && !Boolean(dryRun) && !Boolean(confirmSandboxBatch)) {
      return reply.code(403).send({
        success: false,
        error: 'Sandbox Guard: Bulk batch WhatsApp sends are blocked on isolated sandbox stores to protect copied Store #1 customers. Use single-customer WhatsApp buttons instead.'
      });
    }
    const result = await batchOnboardExistingCustomers({
      dryRun: Boolean(dryRun),
      limit: Number(limit) || 200,
      offset: Number(offset) || 0,
      delayMs: Number(delayMs) || 200,
      force: Boolean(force)
    });
    return result;
  });

  // 6. Retry / Resend a Message
  fastify.post('/api/whatsapp/retry/:logId', { preHandler: managerAuth }, async (request, reply) => {
    const { logId } = request.params;
    const result = await retryFailedMessage(logId);
    return result;
  });

  // 7. Manual Trigger: Send Onboarding Message (Message 1 of 2)
  fastify.post('/api/whatsapp/send-onboarding/:customerId', { preHandler: managerAuth }, async (request, reply) => {
    const { customerId } = request.params;
    const customer = await getCustomerWithBalanceById(customerId);
    if (!customer) {
      return reply.code(404).send({ success: false, error: 'Customer not found' });
    }
    const force = Boolean(request.body?.force || request.query?.force);
    const res = await sendOnboardingMessage(customer, { force });
    return res;
  });

  // 8. Manual Trigger: Send Pre-Payday Statement Message (Message 2 of 2)
  fastify.post('/api/whatsapp/send-pre-payday/:customerId', { preHandler: managerAuth }, async (request, reply) => {
    const { customerId } = request.params;
    const customer = await getCustomerWithBalanceById(customerId);
    if (!customer) {
      return reply.code(404).send({ success: false, error: 'Customer not found' });
    }
    const res = await sendPrePaydayStatementMessage(customer, customer.balance);
    return res;
  });

  // 9. Batch Trigger: Run Pre-Payday Check for all customers whose payday is tomorrow
  fastify.post('/api/whatsapp/send-pre-payday-reminders', { preHandler: managerAuth }, async (request, reply) => {
    if (isSandboxLiveWhatsApp && !Boolean(request.body?.confirmSandboxBatch)) {
      return reply.code(403).send({
        success: false,
        error: 'Sandbox Guard: Bulk pre-payday WhatsApp batch sends are blocked on isolated sandbox stores to protect copied Store #1 customers.'
      });
    }
    const result = await runPrePaydayBatch(db);
    return result;
  });

  // 10. Preview Aging Reminder Message (Inspect bilingual text & BenefitPay details)
  fastify.get('/api/whatsapp/preview-aging-reminder/:customerId', async (request, reply) => {
    try {
      const { customerId } = request.params;
      const customer = await getCustomerWithBalanceById(customerId);
      if (!customer) {
        return reply.code(404).send({ success: false, error: 'Customer not found' });
      }

      let fifoAging = null;
      try {
        fifoAging = await FifoEngine.computeCustomerFifo(customerId, { onlyOpen: true });
      } catch (err) {
        console.warn('⚠️ [Preview Aging Reminder] Fifo compute error:', err.message);
      }

      const preview = buildTieredAgingReminderMessage(customer, fifoAging);
      return {
        success: true,
        customerId: customer.id,
        customerName: customer.name,
        phone: customer.phone,
        balance: customer.balance,
        tier: preview.tier,
        maxDebtAgeDays: preview.maxDebtAgeDays,
        statementUrl: preview.statementUrl,
        message: preview.message
      };
    } catch (err) {
      console.error('❌ [Preview Aging Reminder Error]:', err);
      return reply.code(500).send({ success: false, error: err.message });
    }
  });

  // 11. Manual Trigger: Send FIFO Tiered Aging Reminder to Single Customer
  fastify.post('/api/whatsapp/send-aging-reminder/:customerId', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const { customerId } = request.params;
      const customer = await getCustomerWithBalanceById(customerId);
      if (!customer) {
        return reply.code(404).send({ success: false, error: 'Customer not found' });
      }

      const result = await sendAgingReminderMessage(customer);
      return result;
    } catch (err) {
      console.error('❌ [Send Aging Reminder Error]:', err);
      return reply.code(500).send({ success: false, error: err.message });
    }
  });

  // 12. Batch Trigger: Send FIFO Tiered Aging Reminders by Risk Tier
  fastify.post('/api/whatsapp/batch-aging-reminders', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const {
        targetTier = 'ALL',
        dryRun = false,
        limit = 50,
        delayMs = 200,
        confirmSandboxBatch = false
      } = request.body || {};

      if (isSandboxLiveWhatsApp && !Boolean(dryRun) && !Boolean(confirmSandboxBatch)) {
        return reply.code(403).send({
          success: false,
          error: 'Sandbox Guard: Bulk aging reminder batch sends are blocked on isolated sandbox stores to protect copied Store #1 customers.'
        });
      }

      const result = await batchSendAgingReminders({
        targetTier,
        dryRun: Boolean(dryRun),
        limit: Number(limit) || 50,
        delayMs: Number(delayMs) || 200
      });

      return result;
    } catch (err) {
      console.error('❌ [Batch Aging Reminders Error]:', err);
      return reply.code(500).send({ success: false, error: err.message });
    }
  });
}
