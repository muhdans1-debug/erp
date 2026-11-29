import { db } from '../db.js';
import { managerAuth } from '../middleware/auth.js';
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
  buildTieredAgingReminderMessage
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

          // Optional: Log inbound messages if customer replies
          if (val.messages && Array.isArray(val.messages)) {
            for (const msg of val.messages) {
              console.log(`💬 [WhatsApp Inbound from +${msg.from}]:`, msg.text?.body || msg.type);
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

  // 5. Batch Onboarding for Existing Customers (Preview & Run)
  fastify.post('/api/whatsapp/batch-onboard-existing', { preHandler: managerAuth }, async (request, reply) => {
    const { dryRun = false, limit = 200, offset = 0, delayMs = 200, force = false } = request.body || {};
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
    const res = await sendOnboardingMessage(customer);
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
        delayMs = 200
      } = request.body || {};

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
