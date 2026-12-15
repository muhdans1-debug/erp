import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

async function loadOwnerSuiteModules() {
  const tmpFile = path.join(os.tmpdir(), `askar_owner_suite_test_${Date.now()}.mjs`);
  await build({
    stdin: {
      contents: `
        export { computeMasterCashReconciliation } from './src/owner/ownerMath';
        export { classifyApiSource, buildOwnerApiCandidates, formatBhd, calcMarginPct } from './src/owner/ownerApiClient';
        export { formatMasterCashSummary } from './src/utils/printer';
      `,
      resolveDir: rootDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: tmpFile,
  });
  const mod = await import(pathToFileURL(tmpFile).href);
  fs.rmSync(tmpFile, { force: true });
  return mod;
}

test('computeMasterCashReconciliation separates physical drawer cash, digital tenders, and Salfah outflows accurately', async () => {
  const { computeMasterCashReconciliation } = await loadOwnerSuiteModules();

  const result = computeMasterCashReconciliation(
    {
      sales: 1014.5,
      cashSales: 612.4,
      bankSales: 402.1,
      creditSales: 234.0,
      expenses: 109.5,
      khataCollected: 145.0,
      wastageLoss: 14.25,
      netCash: 647.9,
    },
    [
      { type: 'SALE', paymentType: 'BENEFIT_PAY', amount: 284.1 },
      { type: 'SALE', paymentType: 'CARD', amount: 118.0 },
      { type: 'EXPENSE', desc: 'SALFAH Cash Advance - Malik', amount: 15.0 },
      { type: 'REFUND', desc: 'Cash Refund - Invoice #4068', amount: 10.0 },
      { type: 'EXPENSE', desc: 'SUPPLIER - Almarai', amount: 84.5 },
    ]
  );

  assert.equal(result.cashSales, 612.4);
  assert.equal(result.khataCashCollected, 145.0);
  assert.equal(result.salfahAndRefunds, 25.0);
  assert.equal(result.cashExpenses, 84.5);
  assert.equal(result.expectedDrawerCash, 647.9);
  assert.equal(result.benefitPayTotal, 284.1);
  assert.equal(result.cardTotal, 118.0);
  assert.equal(result.khataCreditGiven, 234.0);
  assert.equal(result.wastageLoss, 14.25);
});

test('formatMasterCashSummary outputs clean 32-col thermal slip with bilingual title and BD precision', async () => {
  const { formatMasterCashSummary } = await loadOwnerSuiteModules();

  const slip = formatMasterCashSummary({
    storeName: 'Layali Supermarket',
    rangeLabel: 'TODAY',
    cashSales: 612.4,
    khataCashCollected: 145.0,
    cashExpenses: 84.5,
    salfahAndRefunds: 25.0,
    expectedDrawerCash: 647.9,
    benefitPayTotal: 284.1,
    cardTotal: 118.0,
    khataCreditGiven: 234.0,
    wastageLoss: 14.25,
    totalSales: 1248.5,
    sourceLabel: 'LAN Master',
  });

  assert.ok(slip.includes('*** MASTER CASH AUDIT ***'));
  assert.ok(slip.includes('تقرير مطابقة الصندوق الرئيسي'));
  assert.ok(slip.includes('BD 647.900'));
  assert.ok(slip.includes('BD 284.100'));
  assert.ok(slip.includes('BD 118.000'));
  assert.ok(slip.includes('BD 234.000'));
  assert.ok(slip.includes('LAN Master'));
  for (const line of slip.split('\n')) {
    assert.ok(line.length <= 32, `Line exceeds 32 chars (${line.length}): ${line}`);
  }
});

test('Owner Hub Master Cash has zero fake dummy data fallback and all 5 custom routes are wired in CheckoutScreen', () => {
  const masterSrc = fs.readFileSync(path.join(rootDir, 'src/owner/OwnerMasterCashPage.tsx'), 'utf8');
  assert.equal(masterSrc.includes('dummyUnifiedData'), false);
  assert.ok(masterSrc.includes('no demo figures shown'));

  const checkoutSrc = fs.readFileSync(path.join(rootDir, 'src/pages/CheckoutScreen.tsx'), 'utf8');
  for (const sym of [
    'OwnerPnlAndBillsPage',
    'OwnerMasterCashPage',
    'OwnerReportsAndKhataPage',
    'ProducePriceCommander',
    'OwnerProductCatalogPage',
  ]) {
    assert.ok(checkoutSrc.includes(sym), `Missing wired route component ${sym} in CheckoutScreen.tsx`);
  }
  assert.ok(
    checkoutSrc.includes('const isOwnerAuthorized = plan1AdminUnlocked || emergencyUnlocked || Boolean(getManagerPin());'),
    'CheckoutScreen must authorize Owner Hub Launchpad views using isOwnerAuthorized instead of trapping on !emergencyUnlocked'
  );

  const apiClientSrc = fs.readFileSync(path.join(rootDir, 'src/owner/ownerApiClient.ts'), 'utf8');
  assert.ok(apiClientSrc.includes('controller.abort(timeoutErr)'), 'ownerApiClient must pass explicit Error reason to abort()');
  assert.ok(apiClientSrc.includes('aborted without reason'), 'ownerApiClient must sanitize bare AbortError messages');
});
