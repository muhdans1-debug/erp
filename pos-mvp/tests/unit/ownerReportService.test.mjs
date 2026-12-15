import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveReportPeriods,
  formatOwnerWhatsAppMessage,
  buildOwnerSummaryTemplateParams,
  buildOwnerSummaryV2TemplateParams,
  buildWaMeLinks,
  formatBhd
} from '../../services/ownerReportService.js';

test('resolveReportPeriods computes Asia/Bahrain daily, monthly, and yearly boundaries cleanly', () => {
  const daily = resolveReportPeriods('daily', { date: '2026-12-05' });
  assert.equal(daily.reportType, 'DAILY');
  assert.equal(daily.periodKey, '2026-12-05');
  assert.equal(daily.current.startIso, '2026-12-05T00:00:00.000+03:00');
  assert.equal(daily.current.endIso, '2026-12-05T23:59:59.999+03:00');

  const febLeap = resolveReportPeriods('monthly', { month: '2024-02' });
  assert.equal(febLeap.reportType, 'MONTHLY');
  assert.equal(febLeap.current.endDateStr, '2024-02-29');

  const yearly = resolveReportPeriods('yearly', { year: '2026' });
  assert.equal(yearly.reportType, 'YEARLY');
  assert.equal(yearly.current.startDateStr, '2026-01-01');
  assert.equal(yearly.current.endDateStr, '2026-12-31');
});

test('formatOwnerWhatsAppMessage generates elder-friendly plain-language output with zero technical jargon', () => {
  const sampleDaily = {
    reportType: 'DAILY',
    periodKey: '2026-12-05',
    periodLabel: 'Saturday, 05 Dec 2026',
    previousPeriodLabel: 'Yesterday',
    storeName: 'Askar Supermarket',
    stats: {
      billCount: 214,
      totalSales: 1420.35,
      netRevenue: 1379.15,
      avgBillValue: 6.637,
      totalVat: 41.2,
      cashSales: 612.5,
      cardSales: 200,
      benefitSales: 495.2,
      bankSales: 695.2,
      creditSales: 112.65,
      creditGiven: 112.65,
      creditCollected: 185,
      creditCollectedCash: 120,
      creditCollectedBank: 65,
      businessExpenses: 20,
      personalWithdrawals: 0,
      goodsProfit: 342.1,
      grossMarginPct: '24.8%',
      netProfit: 322.1,
      netMarginPct: '23.4%',
      cancelledBillsCount: 1,
      cancelledBillsTotal: 3.4,
      topExpenses: [{ name: 'Ice', total: 20 }],
      topCategories: [{ name: 'Grocery', total: 820.1 }, { name: 'Dairy', total: 310.25 }]
    },
    comparison: {
      previousTotalSales: 1300,
      salesDelta: 120.35,
      salesDeltaPct: 9.3
    },
    khataOverall: {
      totalPendingMarketCredit: 4890.2,
      pendingDebtorsCount: 42,
      overdueCustomersCount: 6,
      overdueTotal: 410
    },
    cashBox: {
      hasClosedShift: true,
      expectedDrawerCash: 712.5,
      countedDrawerCash: 710.0,
      cashDifference: -2.5
    },
    lowStock: { count: 2, outOfStockCount: 1, lowOnlyCount: 1, items: [{ name: 'Fresh Milk', stockQuantity: 0 }, { name: 'Basmati Rice', stockQuantity: 2 }] },
    safety: { cancelledBillsCount: 1, postTenderAlertsCount: 0, hasWarning: true }
  };

  const enMsg = formatOwnerWhatsAppMessage(sampleDaily, 'en');
  assert.match(enMsg, /TOTAL SALES TODAY:\* BD 1,420\.350/);
  assert.match(enMsg, /Average Bill:\* BD 6\.637/);
  assert.match(enMsg, /Compared to Yesterday:\* UP \+BD 120\.350/);
  assert.doesNotMatch(enMsg, /Compared to undefined/);
  assert.match(enMsg, /Cash Sales: BD 612\.500/);
  assert.match(enMsg, /Khata Credit Sales: BD 112\.650/);
  assert.match(enMsg, /Khata Payments Collected: BD 185\.000/);
  assert.match(enMsg, /Expected Cash in Drawer:\* BD 712\.500/);
  assert.match(enMsg, /Cashier Counted:\* BD 710\.000/);
  assert.match(enMsg, /24\.8% margin on goods/);
  assert.match(enMsg, /Net Profit Today:\* BD 322\.100 \(23\.4% net profit margin\)/);
  assert.match(enMsg, /Out of Stock: 1 item\(s\) \| Low Stock: 1 item\(s\)/);
  assert.doesNotMatch(enMsg, /COGS|Telemetry|Post-Tender|Gross Margin/i);

  const biMsg = formatOwnerWhatsAppMessage(sampleDaily, 'bilingual');
  assert.match(biMsg, /إجمالي المبيعات/);

  const tmplParams = buildOwnerSummaryTemplateParams(sampleDaily);
  assert.equal(tmplParams.length, 9);
  assert.deepEqual(tmplParams, [
    'Daily Summary',
    'Saturday, 05 Dec 2026',
    '1,420.350',
    '214 bills',
    '712.500',
    '695.200',
    '322.100',
    '4,890.200',
    'Cash diff BD -2.500; 2 low-stock item(s)'
  ]);
  for (const p of tmplParams) {
    assert.equal(/[\r\n\t]/.test(p), false, 'Meta template parameter must not contain newlines/tabs');
  }

  const v2Params = buildOwnerSummaryV2TemplateParams(sampleDaily);
  assert.equal(v2Params.length, 16);
  assert.deepEqual(v2Params, [
    'Daily Summary',
    'Saturday, 05 Dec 2026',
    '1,420.350',
    '214 bills',
    '6.637',
    'UP +BD 120.350 (+9.3%) vs Yesterday',
    'Grocery (BD 820.100), Dairy (BD 310.250)',
    '612.500',
    '695.200',
    '112.650',
    '185.000 (Cash: BD 120.000, Bank: BD 65.000)',
    '712.500',
    '4,890.200 (42 customers)',
    'Goods BD 342.100 (24.8% gross) | Net BD 322.100 (23.4% net) | Exp BD 20.000',
    '1 out of stock, 1 low (Fresh Milk (0), Basmati Rice (2))',
    'Cash diff BD -2.500; 1 cancelled bills'
  ]);
  for (const p of v2Params) {
    assert.equal(/[\r\n\t]/.test(p), false, 'Meta v2 template parameter must not contain newlines/tabs');
  }
});

test('buildWaMeLinks normalizes Bahrain numbers cleanly and formatBhd enforces 3 decimals', () => {
  assert.equal(formatBhd(12.5), '12.500');
  const links = buildWaMeLinks(['33419252', '+973 3900-1122'], 'Hello Store');
  assert.equal(links.length, 2);
  assert.equal(links[0].normalizedPhone, '97333419252');
  assert.match(links[0].url, /^https:\/\/wa\.me\/97333419252\?text=/);
  assert.equal(links[1].normalizedPhone, '97339001122');
});
