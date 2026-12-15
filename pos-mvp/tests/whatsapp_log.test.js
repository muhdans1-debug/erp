import { describe, it } from 'node:test';
import assert from 'node:assert';
import { db, initDatabase } from '../db.js';
import {
  logWhatsAppMessage,
  updateWhatsAppMessageStatus,
  getWhatsAppAnalytics,
  batchOnboardExistingCustomers
} from '../services/whatsappService.js';

describe('WhatsApp Delivery Telemetry & Analytics Tests', () => {
  it('should initialize database and verify WhatsAppMessageLog table exists', async () => {
    await initDatabase();
    const tableCheck = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='WhatsAppMessageLog'");
    assert.strictEqual(tableCheck.rows.length, 1, 'WhatsAppMessageLog table should exist');
  });

  it('should insert and retrieve a message log entry', async () => {
    const testWamid = `wamid.test_${Date.now()}`;
    const testCustomerId = `cust_test_${Date.now()}`;

    const logId = await logWhatsAppMessage({
      id: testWamid,
      customerId: testCustomerId,
      customerName: 'Muhammad Ali',
      phone: '97333419252',
      messageType: 'ONBOARDING',
      status: 'SENT',
      pwaLink: `https://askar-khata-pwa.vercel.app/tab/${testCustomerId}`,
      balanceSnapshot: 15.250
    });

    assert.strictEqual(logId, testWamid);

    const row = await db.execute({
      sql: 'SELECT * FROM WhatsAppMessageLog WHERE id = ?',
      args: [testWamid]
    });

    assert.strictEqual(row.rows.length, 1);
    assert.strictEqual(row.rows[0].status, 'SENT');
    assert.strictEqual(row.rows[0].customerName, 'Muhammad Ali');
  });

  it('should transition message status from SENT to DELIVERED and READ', async () => {
    const testWamid = `wamid.lifecycle_${Date.now()}`;
    await logWhatsAppMessage({
      id: testWamid,
      customerId: 'cust_cycle_1',
      customerName: 'Rahul Kumar',
      phone: '97333999999',
      messageType: 'PRE_PAYDAY_STATEMENT',
      status: 'SENT',
      balanceSnapshot: 32.500
    });

    // Delivered
    const deliveredOk = await updateWhatsAppMessageStatus({
      wamid: testWamid,
      status: 'DELIVERED',
      timestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(deliveredOk, true);

    const deliveredRow = await db.execute({
      sql: 'SELECT status, deliveredAt FROM WhatsAppMessageLog WHERE id = ?',
      args: [testWamid]
    });
    assert.strictEqual(deliveredRow.rows[0].status, 'DELIVERED');
    assert.ok(deliveredRow.rows[0].deliveredAt);

    // Read (Blue Checkmark)
    const readOk = await updateWhatsAppMessageStatus({
      wamid: testWamid,
      status: 'READ',
      timestamp: Math.floor(Date.now() / 1000)
    });
    assert.strictEqual(readOk, true);

    const readRow = await db.execute({
      sql: 'SELECT status, readAt FROM WhatsAppMessageLog WHERE id = ?',
      args: [testWamid]
    });
    assert.strictEqual(readRow.rows[0].status, 'READ');
    assert.ok(readRow.rows[0].readAt);
  });

  it('should compute analytics KPIs accurately', async () => {
    const analytics = await getWhatsAppAnalytics();
    assert.strictEqual(analytics.success, true);
    assert.ok(typeof analytics.metrics.totalSent === 'number');
    assert.ok(typeof analytics.metrics.deliveryRatePct === 'number');
    assert.ok(typeof analytics.metrics.readRatePct === 'number');
    assert.ok(typeof analytics.metrics.phoneCoveragePct === 'number');
    assert.ok(Array.isArray(analytics.recentLogs));
  });

  it('should preview batch onboarding in dryRun mode without sending messages', async () => {
    const preview = await batchOnboardExistingCustomers({ dryRun: true });
    assert.strictEqual(preview.success, true);
    assert.strictEqual(preview.dryRun, true);
    assert.ok(typeof preview.eligibleToSend === 'number');
    assert.ok(typeof preview.missingPhoneCount === 'number');
    assert.ok(Array.isArray(preview.eligibleCustomers));
  });
});
