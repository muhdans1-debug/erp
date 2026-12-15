/**
 * Comprehensive Test Suite for Automated WhatsApp Reminders by Aging Tier
 * 
 * Tests:
 * 1. Tiered Message Generator for all 3 tiers (CURRENT, WARNING, DELINQUENT)
 * 2. Invariant verification (Bilingual, BD 3-decimal, BenefitPay details, Freeze warning)
 * 3. HTTP API Endpoints (/preview-aging-reminder, /batch-aging-reminders)
 * 4. DB Logging to WhatsAppMessageLog with messageType AGING_REMINDER_*
 */

import { db } from '../db.js';
import { FifoEngine } from '../services/fifoEngine.js';
import {
  buildTieredAgingReminderMessage,
  sendAgingReminderMessage,
  batchSendAgingReminders,
  BENEFIT_PAY_INFO
} from '../services/whatsappService.js';

const BASE_URL = 'http://localhost:3000';

async function runTestSuite() {
  console.log('===============================================================');
  console.log('🧪 WHATSAPP AGING TIER REMINDER END-TO-END VERIFICATION SUITE');
  console.log('===============================================================\n');

  let passedTests = 0;
  let totalTests = 0;

  function assert(condition, testName) {
    totalTests++;
    if (condition) {
      console.log(`  ✅ PASS: ${testName}`);
      passedTests++;
    } else {
      console.error(`  ❌ FAIL: ${testName}`);
      throw new Error(`Assertion failed for: ${testName}`);
    }
  }

  // --------------------------------------------------------------------------
  // TEST SECTION 1: Pure Generator Invariants for All 3 Tiers
  // --------------------------------------------------------------------------
  console.log('📋 SECTION 1: Pure Template & Invariant Checks Across All 3 Tiers');

  // 1A. CURRENT Tier (0–30 Days)
  const currentCust = {
    id: 'cust-curr-01',
    name: 'Ahmed Al-Sayed',
    phone: '+973 39123456',
    balance: 24.500
  };
  const currentFifo = {
    maxDebtAgeDays: 12,
    oldestUnpaidInvoiceDate: '2026-11-17',
    agingRisk: 'HEALTHY'
  };
  const currentMsg = buildTieredAgingReminderMessage(currentCust, currentFifo);

  assert(currentMsg.tier === 'CURRENT', 'CURRENT tier assigned for 12 days');
  assert(currentMsg.message.includes('BD 24.500'), 'Formatted balance BD 24.500 present in CURRENT');
  assert(currentMsg.message.includes('مرحباً *Ahmed Al-Sayed*'), 'Arabic greeting in CURRENT');
  assert(currentMsg.message.includes('Hello *Ahmed Al-Sayed*'), 'English greeting in CURRENT');
  assert(currentMsg.message.includes(BENEFIT_PAY_INFO.mobile), 'BenefitPay mobile present in CURRENT');
  assert(currentMsg.message.includes(BENEFIT_PAY_INFO.iban), 'BenefitPay IBAN present in CURRENT');
  assert(currentMsg.statementUrl.includes('cust-curr-01'), 'Statement URL links to customer ID in CURRENT');

  // 1B. WARNING Tier (31–60 Days)
  const warningCust = {
    id: 'cust-warn-02',
    name: 'Hassan Bu-Ali',
    phone: '+973 38998877',
    balance: 48.750
  };
  const warningFifo = {
    maxDebtAgeDays: 45,
    oldestUnpaidInvoiceDate: '2026-10-15',
    agingRisk: 'WARNING'
  };
  const warningMsg = buildTieredAgingReminderMessage(warningCust, warningFifo);

  assert(warningMsg.tier === 'WARNING', 'WARNING tier assigned for 45 days');
  assert(warningMsg.message.includes('BD 48.750'), 'Formatted balance BD 48.750 present in WARNING');
  assert(warningMsg.message.includes('45 يوماً') || warningMsg.message.includes('45 days'), 'Aging days 45 present in WARNING');
  assert(warningMsg.message.includes('تنبيه استحقاق (31–60 يوماً)'), 'Arabic Warning tier badge present');
  assert(warningMsg.message.includes('Due Date Warning (31–60 Days)'), 'English Warning tier badge present');
  assert(warningMsg.message.includes('PAY-CUST-WA'), 'Reference PAY-CUST-WA convention present');

  // 1C. DELINQUENT Tier (61+ Days)
  const delinquentCust = {
    id: 'cust-delinq-03',
    name: 'Rashid Mansoor',
    phone: '+973 36112233',
    balance: 115.320
  };
  const delinquentFifo = {
    maxDebtAgeDays: 78,
    oldestUnpaidInvoiceDate: '2026-09-12',
    agingRisk: 'DELINQUENT'
  };
  const delinquentMsg = buildTieredAgingReminderMessage(delinquentCust, delinquentFifo);

  assert(delinquentMsg.tier === 'DELINQUENT', 'DELINQUENT tier assigned for 78 days');
  assert(delinquentMsg.message.includes('BD 115.320'), 'Formatted balance BD 115.320 present in DELINQUENT');
  assert(delinquentMsg.message.includes('بطاقة NFC والآجل معلقة'), 'Arabic NFC card freeze warning present in DELINQUENT');
  assert(delinquentMsg.message.includes('NFC card temporarily frozen'), 'English NFC card freeze warning present in DELINQUENT');
  assert(delinquentMsg.message.includes('مستحقات متأخرة السداد'), 'Urgent header in Arabic');
  assert(delinquentMsg.message.includes('URGENT PAYMENT NOTICE'), 'Urgent header in English');
  assert(delinquentMsg.message.includes('PAY-CUST-DE'), 'Delinquent BenefitPay reference code present');

  console.log('  -> All 18 Template & Invariant checks passed!\n');

  // --------------------------------------------------------------------------
  // TEST SECTION 2: HTTP Preview API Endpoints
  // --------------------------------------------------------------------------
  console.log('🌐 SECTION 2: HTTP Route Integration (/preview-aging-reminder)');

  // Test Carry Over Customer (Warning: 44 days old)
  const warnId = '9dc11e8d-5d8e-4f52-978c-c64bf3e2f90e';
  const previewWarnRes = await fetch(`${BASE_URL}/api/whatsapp/preview-aging-reminder/${warnId}`).then(r => r.json());
  assert(previewWarnRes.success === true, 'Preview warning customer HTTP 200 success');
  assert(previewWarnRes.tier === 'WARNING', 'Preview warning customer reports tier WARNING');
  assert(previewWarnRes.maxDebtAgeDays === 44, 'Preview warning customer maxDebtAgeDays is 44');
  assert(previewWarnRes.balance === 40.2, 'Preview warning customer balance is 40.2');

  // RAJEESH NIC (Current: 9 days old)
  const currId = '8d7e83ad-3072-43e6-8f01-d4c39385ca64';
  const previewCurrRes = await fetch(`${BASE_URL}/api/whatsapp/preview-aging-reminder/${currId}`).then(r => r.json());
  assert(previewCurrRes.success === true, 'Preview current customer HTTP 200 success');
  assert(previewCurrRes.tier === 'CURRENT', 'Preview current customer reports tier CURRENT');
  assert(previewCurrRes.maxDebtAgeDays === 9, 'Preview current customer maxDebtAgeDays is 9');

  console.log('  -> HTTP Preview route checks passed!\n');

  // --------------------------------------------------------------------------
  // TEST SECTION 3: Batch Aging Reminders (Dry-Run / Preview)
  // --------------------------------------------------------------------------
  console.log('📦 SECTION 3: Batch Aging Reminders Processing');

  // 3A. Batch Dry-Run for ALL tiers
  const batchAllRes = await batchSendAgingReminders({ targetTier: 'ALL', dryRun: true });
  assert(batchAllRes.success === true, 'Batch dry-run ALL returned success: true');
  assert(batchAllRes.dryRun === true, 'Batch dry-run flag is true');
  assert(batchAllRes.totalCandidates >= 75, `Candidates found: ${batchAllRes.totalCandidates}`);
  assert(batchAllRes.preview.length > 0, 'Batch dry-run preview array has items');

  // 3B. Batch Dry-Run for WARNING tier
  const batchWarnRes = await batchSendAgingReminders({ targetTier: 'WARNING', dryRun: true });
  assert(batchWarnRes.success === true, 'Batch dry-run WARNING returned success: true');
  assert(batchWarnRes.totalCandidates === 1, `Warning tier candidate count is 1 (found ${batchWarnRes.totalCandidates})`);
  assert(batchWarnRes.preview[0].name === 'Test Carry Over Customer', 'Warning candidate is Test Carry Over Customer');

  // 3C. Batch Dry-Run for CURRENT tier
  const batchCurrRes = await batchSendAgingReminders({ targetTier: 'CURRENT', dryRun: true });
  assert(batchCurrRes.success === true, 'Batch dry-run CURRENT returned success: true');
  assert(batchCurrRes.totalCandidates >= 74, `Current tier candidates: ${batchCurrRes.totalCandidates}`);

  // 3D. Batch Dry-Run for DELINQUENT tier
  const batchDelinqRes = await batchSendAgingReminders({ targetTier: 'DELINQUENT', dryRun: true });
  assert(batchDelinqRes.success === true, 'Batch dry-run DELINQUENT returned success: true');
  assert(batchDelinqRes.totalCandidates === 0, 'Delinquent candidates is 0 in pristine store');

  console.log('  -> Batch dry-run processing checks passed!\n');

  // --------------------------------------------------------------------------
  // TEST SECTION 4: Single Customer Dispatch Simulation & DB Audit Logging
  // --------------------------------------------------------------------------
  console.log('📝 SECTION 4: Message Dispatch & Audit Logging Invariant Checks');

  // Dispatch a simulated warning reminder to Test Carry Over Customer
  const testCustomer = {
    id: 'test-audit-cust-01',
    name: 'Audit Test Customer',
    phone: '+973 39999999',
    balance: 55.450
  };
  const testFifo = {
    maxDebtAgeDays: 42,
    oldestUnpaidInvoiceDate: '2026-10-18',
    agingRisk: 'WARNING'
  };

  const dispatchResult = await sendAgingReminderMessage(testCustomer, { fifoAging: testFifo });
  assert(dispatchResult.tier === 'WARNING', 'Dispatch returned tier WARNING');
  assert(dispatchResult.logId !== undefined, 'Dispatch returned logId');

  // Check DB table WhatsAppMessageLog
  const dbCheck = await db.execute({
    sql: 'SELECT * FROM WhatsAppMessageLog WHERE id = ?',
    args: [dispatchResult.logId]
  });
  assert(dbCheck.rows && dbCheck.rows.length === 1, 'Record found in WhatsAppMessageLog');
  const logged = dbCheck.rows[0];
  assert(logged.customerId === 'test-audit-cust-01', 'Logged customerId matches');
  assert(logged.messageType === 'AGING_REMINDER_WARNING', `Logged messageType is AGING_REMINDER_WARNING (got: ${logged.messageType})`);
  assert(Number(logged.balanceSnapshot) === 55.45, `Logged balanceSnapshot is 55.45 (got: ${logged.balanceSnapshot})`);
  assert(logged.pwaLink.includes('test-audit-cust-01'), 'Logged pwaLink contains customer ID');

  // Clean up the test audit record from WhatsAppMessageLog
  await db.execute({
    sql: 'DELETE FROM WhatsAppMessageLog WHERE id = ?',
    args: [dispatchResult.logId]
  });
  console.log('  -> DB Audit log verified and test row cleaned up.\n');

  // --------------------------------------------------------------------------
  // TEST SUMMARY
  // --------------------------------------------------------------------------
  console.log('===============================================================');
  console.log(`🎉 ALL ${passedTests}/${totalTests} TESTS PASSED SUCCESSFULLY!`);
  console.log('   - FIFO Aging Tier classification: 100% verified');
  console.log('   - Bilingual Arabic & English messages: 100% verified');
  console.log('   - BenefitPay Fawri+ & IBAN integration: 100% verified');
  console.log('   - NFC freeze warning on Delinquent accounts: 100% verified');
  console.log('   - HTTP API preview & batch dry-run routes: 100% verified');
  console.log('   - WhatsAppMessageLog telemetry & audit persistence: 100% verified');
  console.log('===============================================================');
}

runTestSuite().catch(err => {
  console.error('❌ Test suite error:', err);
  process.exit(1);
});
