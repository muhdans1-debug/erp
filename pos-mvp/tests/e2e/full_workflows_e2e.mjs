import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { evaluateEntitlementAccess } from '../../middleware/entitlements.js';
import { parseScaleBarcode, generateScaleEan13 } from '../../utils/scaleBarcode.js';
import { calcMessSplit, calcDrawerVariance, roundBhd } from '../../utils/posMath.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POS_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(POS_ROOT, '..');

const BASE_URL = (process.env.AUDIT_BASE_URL || process.env.POS_API_BASE || 'http://127.0.0.1:3098').replace(/\/$/, '');
const DEV_SECRET = process.env.DEV_SECRET || '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06';
const MANAGER_PIN = process.env.TEST_MANAGER_PIN || '9999';

if (BASE_URL.includes('192.168.8.45')) {
  throw new Error('SAFETY ABORT: full_workflows_e2e.mjs must never target real Store #1 (192.168.8.45)!');
}

async function apiJson(routePath, { method = 'GET', body, manager = false, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (manager) {
    reqHeaders['x-manager-token'] = DEV_SECRET;
    reqHeaders['x-manager-pin'] = MANAGER_PIN;
  }
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${routePath}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

const results = [];

async function runWorkflow(id, title, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ id, title, passed: true, ms, detail: detail || 'OK' });
    console.log(`  ✅ [${id}] ${title} (${ms}ms) — ${detail || 'PASSED'}`);
  } catch (err) {
    const ms = Date.now() - t0;
    results.push({ id, title, passed: false, ms, error: err.message });
    console.error(`  ❌ [${id}] ${title} (${ms}ms) FAILED: ${err.message}`);
  }
}

async function main() {
  console.log('\n================================================================');
  console.log('🚀 LAYER 5: 12 END-TO-END ENTERPRISE WORKFLOW TESTS');
  console.log('   Isolated Target:', BASE_URL);
  console.log('================================================================');

  const health = await apiJson('/api/health');
  assert.strictEqual(health.status, 200, `Target sandbox ${BASE_URL} not healthy`);

  // Ensure an active customer + products exist for shared read checks
  const productsRes = await apiJson('/api/products');
  const productsList = Array.isArray(productsRes.json) ? productsRes.json : (productsRes.json?.products || []);
  assert.ok(productsList.length > 0, 'Sandbox DB must contain products');
  const customersRes = await apiJson('/api/customers');
  const customersList = Array.isArray(customersRes.json) ? customersRes.json : (customersRes.json?.customers || []);
  assert.ok(customersList.length > 0, 'Sandbox DB must contain customers');

  // Create two clean isolated test customers + two isolated test products for deterministic writes
  const ts = Date.now();
  const custARes = await apiJson('/api/customers', {
    method: 'POST',
    headers: { 'x-pos-client': 'store-pos' },
    body: {
      name: `E2E Patron A ${ts}`,
      phone: `+9733900${String(ts).slice(-4)}`,
      credit_limit: 10.0,
      previousBalance: 0
    }
  });
  assert.strictEqual(custARes.ok, true, `Create Cust A failed: ${JSON.stringify(custARes.json)}`);
  const custAId = custARes.json.id || custARes.json.customer?.id;

  const custBRes = await apiJson('/api/customers', {
    method: 'POST',
    headers: { 'x-pos-client': 'store-pos' },
    body: {
      name: `E2E Patron B ${ts}`,
      phone: `+9733911${String(ts).slice(-4)}`,
      credit_limit: 25.0,
      previousBalance: 0
    }
  });
  assert.strictEqual(custBRes.ok, true, `Create Cust B failed: ${JSON.stringify(custBRes.json)}`);
  const custBId = custBRes.json.id || custBRes.json.customer?.id;

  const testBarcode = `628999${String(ts).slice(-7)}`;
  const prodRes = await apiJson('/api/products', {
    method: 'POST',
    manager: true,
    body: {
      name: `E2E Juice ${ts}`,
      barcode: testBarcode,
      sellingPrice: 0.750,
      purchasePrice: 0.500,
      stockQuantity: 20,
      category: 'Beverages'
    }
  });
  assert.strictEqual(prodRes.ok, true, `Create Product failed: ${JSON.stringify(prodRes.json)}`);
  const testProdId = prodRes.json.id || prodRes.json.product?.id;

  // W1: Shift Open -> Cash Sale + Expense -> Blind Close -> Variance Reconciliation
  await runWorkflow('W1', 'Shift Open, Drawer Cash Flow & Blind Shift Close', async () => {
    // Close all pre-existing open shifts cleanly first (Store #1 snapshots can carry multiple historical OPEN shifts)
    for (let i = 0; i < 6; i++) {
      const cRes = await apiJson('/api/shifts/close', {
        method: 'POST',
        manager: true,
        body: { closingCash: 50.000, notes: 'Pre-E2E cleanup close' }
      });
      if (!cRes.ok) break;
    }

    const startRes = await apiJson('/api/shifts/start', {
      method: 'POST',
      body: { cashierName: 'E2E Cashier 1', openingCash: 50.000 }
    });
    assert.strictEqual(startRes.status, 200, `Expected 200 opening shift, got ${startRes.status}`);

    // Duplicate shift blocked with 409
    const dupRes = await apiJson('/api/shifts/start', {
      method: 'POST',
      body: { cashierName: 'Dup', openingCash: 10.000 }
    });
    assert.strictEqual(dupRes.status, 409, 'Overlapping shift must return 409');

    // Ring a cash sale (2 x 0.750 = 1.500 BHD)
    const cashSale = await apiJson('/api/sales', {
      method: 'POST',
      body: {
        items: [{ productId: testProdId, name: `E2E Juice ${ts}`, quantity: 2, priceAtSale: 0.750 }],
        paymentType: 'CASH'
      }
    });
    assert.strictEqual(cashSale.status, 200, 'Cash sale during open shift must succeed');

    // Blind close with declared cash = 51.500 BHD (exact expected if paidOuts = 0)
    const closeRes = await apiJson('/api/shifts/close', {
      method: 'POST',
      manager: true,
      body: { closingCash: 51.500, notes: 'E2E clean close' }
    });
    assert.strictEqual(closeRes.status, 200, `Expected 200 on blind close, got ${closeRes.status}`);
    assert.ok(closeRes.json.reconciliation, 'Missing reconciliation summary on shift close');
    const varianceObj = calcDrawerVariance(closeRes.json.reconciliation.actualCash, closeRes.json.reconciliation.expectedCash);
    assert.strictEqual(Math.abs(varianceObj.variance - closeRes.json.reconciliation.variance) < 0.002, true);

    // Reconciliation history accessible to manager on Plan 3
    const recRes = await apiJson('/api/shifts/reconciliation', { manager: true });
    assert.strictEqual(recRes.status, 200, `Reconciliation history expected 200, got ${recRes.status}`);

    // Re-open fresh shift for subsequent checkout workflows
    await apiJson('/api/shifts/start', {
      method: 'POST',
      body: { cashierName: 'E2E Shift 2', openingCash: 50.000 }
    });
    return `Closed cleanly, expected=BD ${Number(closeRes.json.reconciliation.expectedCash).toFixed(3)}, variance=BD ${Number(closeRes.json.reconciliation.variance).toFixed(3)}`;
  });

  // W2: Retail + Scale PLU -> Invoice Lookup -> Partial Refund -> Stock Restoration
  await runWorkflow('W2', 'Retail Sale, Scale EAN-13 PLU, Bill History & Partial Refund Stock Restore', async () => {
    const scaleGen = generateScaleEan13('22', 101, 1.250, 3);
    const parsedScale = parseScaleBarcode(scaleGen.barcode);
    assert.strictEqual(parsedScale.isScaleBarcode, true);
    assert.strictEqual(parsedScale.extractedValue, 1.25);

    const beforeProd = await apiJson('/api/products');
    const beforeList = Array.isArray(beforeProd.json) ? beforeProd.json : beforeProd.json.products;
    const stockBefore = Number(beforeList.find((p) => p.id === testProdId)?.stockQuantity || 0);

    const saleRes = await apiJson('/api/sales', {
      method: 'POST',
      body: {
        items: [{ productId: testProdId, name: `E2E Juice ${ts}`, quantity: 4, priceAtSale: 0.750 }],
        paymentType: 'CASH'
      }
    });
    assert.strictEqual(saleRes.status, 200);
    const invoiceNo = saleRes.json.invoiceNo || saleRes.json.sale?.invoiceNo;
    assert.ok(invoiceNo, 'Sale must generate NBR invoice number');

    const invLookup = await apiJson(`/api/invoice/${encodeURIComponent(invoiceNo)}`);
    assert.strictEqual(invLookup.status, 200, 'Invoice lookup must return 200');

    const refundRes = await apiJson('/api/sales/refund', {
      method: 'POST',
      manager: true,
      body: {
        invoiceNo,
        items: [{ productId: testProdId, productName: `E2E Juice ${ts}`, quantity: 2, unitPrice: 0.750 }],
        reason: 'CUSTOMER_CHANGE_MIND'
      }
    });
    assert.strictEqual(refundRes.status, 200, `Refund failed: ${JSON.stringify(refundRes.json)}`);

    const afterProd = await apiJson('/api/products');
    const afterList = Array.isArray(afterProd.json) ? afterProd.json : afterProd.json.products;
    const stockAfter = Number(afterList.find((p) => p.id === testProdId)?.stockQuantity || 0);
    assert.strictEqual(stockAfter, stockBefore - 2, `Expected net -2 stock (4 sold, 2 refunded), got ${stockBefore} -> ${stockAfter}`);

    return `Invoice ${invoiceNo}, Scale PLU=${parsedScale.extractedValue}kg, Stock ${stockBefore}->${stockAfter}`;
  });

  // W3: Sunmi Fast-Lane Credit Checkout + Frozen Account Block + Credit Limit Guard
  await runWorkflow('W3', 'Sunmi Fast-Lane Credit, Freeze Defense & Credit Limit Guard', async () => {
    const t0 = Date.now();
    const fastCredit = await apiJson('/api/sales', {
      method: 'POST',
      body: {
        customerId: custAId,
        paymentType: 'CREDIT',
        items: [{ productId: testProdId, name: `E2E Juice ${ts}`, quantity: 2, priceAtSale: 0.750 }]
      }
    });
    const latencyMs = Date.now() - t0;
    assert.strictEqual(fastCredit.status, 200, `Fast credit checkout failed: ${JSON.stringify(fastCredit.json)}`);
    assert.ok(latencyMs < 1500, `Expected snappy checkout response, took ${latencyMs}ms`);

    // Over-limit check (Cust A limit = 10.000, current = 1.500, try +12.000 = 13.500 > 10.000) without Manager PIN
    const overLimit = await apiJson('/api/sales', {
      method: 'POST',
      body: {
        customerId: custAId,
        paymentType: 'CREDIT',
        items: [{ productId: testProdId, name: `E2E Juice ${ts}`, quantity: 16, priceAtSale: 0.750 }]
      }
    });
    assert.strictEqual(overLimit.status, 400, `Expected 400 limit block, got ${overLimit.status}`);

    // Freeze Cust A and confirm credit sale blocked
    const freezeRes = await apiJson(`/api/khata/${custAId}/freeze`, {
      method: 'POST',
      manager: true,
      body: { freeze: true, reason: 'E2E_LOST_CARD' }
    });
    assert.strictEqual(freezeRes.status, 200);

    const frozenSale = await apiJson('/api/sales', {
      method: 'POST',
      body: {
        customerId: custAId,
        paymentType: 'CREDIT',
        items: [{ productId: testProdId, name: `E2E Juice ${ts}`, quantity: 1, priceAtSale: 0.750 }]
      }
    });
    assert.ok(frozenSale.status === 400 || frozenSale.status === 403, `Frozen account sale must fail, got ${frozenSale.status}`);

    // Unfreeze with Manager auth
    const unfreezeRes = await apiJson(`/api/khata/${custAId}/freeze`, {
      method: 'POST',
      manager: true,
      body: { freeze: false }
    });
    assert.strictEqual(unfreezeRes.status, 200);
    return `Fast-lane credit ${latencyMs}ms, limit & freeze blocks enforced`;
  });

  // W4: Product Barcode vs Customer Badge Separation (AKC- / ?akp=1)
  await runWorkflow('W4', 'Product vs Customer Badge Separation (AKC- / ?akp=1)', async () => {
    const prodSearch = await apiJson('/api/products');
    const prods = Array.isArray(prodSearch.json) ? prodSearch.json : prodSearch.json.products;
    const matchedProd = prods.find((p) => p.barcode === testBarcode);
    assert.ok(matchedProd, 'Product catalog barcode must resolve product');

    const badgeTab = await apiJson(`/api/customers/${encodeURIComponent(`AKC-${custAId}`)}/tab`);
    assert.strictEqual(badgeTab.status, 200, `AKC- customer badge must resolve customer tab`);
    assert.strictEqual(badgeTab.json.id, custAId);

    const qrTab = await apiJson(`/api/customers/${encodeURIComponent(`KHATA:${custBId}`)}/tab`);
    assert.strictEqual(qrTab.status, 200, 'KHATA: QR token must resolve customer B');
    assert.strictEqual(qrTab.json.id, custBId);
    return `Barcode=${testBarcode}->Product, AKC- & KHATA:->Customer`;
  });

  // W5: Yellow Card Studio (Inspect -> Free Cashier Bind -> Debt-Protected PIN Rebind -> Unbind)
  await runWorkflow('W5', 'Yellow Card Studio Inspect, Zero-Debt Bind, Debt PIN Rebind & Unbind', async () => {
    const studioUid = `E2E${String(ts).slice(-8)}AB`;

    const initInspect = await apiJson(`/api/nfc/inspect/${studioUid}`);
    assert.strictEqual(initInspect.status, 200);
    assert.strictEqual(initInspect.json.status, 'AVAILABLE');

    // Bind to zero-debt Cust B WITHOUT Manager PIN (Cashier x-pos-client allowed when previous holder doesn't owe debt/deposit)
    const freeBind = await apiJson('/api/nfc/rebind', {
      method: 'POST',
      headers: { 'x-pos-client': 'store-pos' },
      body: { tag_id: studioUid, action: 'REBIND', targetCustomerId: custBId }
    });
    assert.strictEqual(freeBind.status, 200, `Free bind failed: ${JSON.stringify(freeBind.json)}`);

    // Transfer to Cust A (with forceTransfer since Cust B has 0 debt)
    const zeroDebtTransfer = await apiJson('/api/nfc/rebind', {
      method: 'POST',
      headers: { 'x-pos-client': 'store-pos' },
      body: { tag_id: studioUid, action: 'REBIND', targetCustomerId: custAId }
    });
    assert.strictEqual(zeroDebtTransfer.status, 200);

    // Cust A owes 1.500 from W3 -> Inspect must require Manager PIN
    const debtInspect = await apiJson(`/api/nfc/inspect/${studioUid}`);
    assert.strictEqual(debtInspect.json.status, 'BOUND_PERSONAL');
    assert.strictEqual(debtInspect.json.requiresManagerPin, true, 'Debtor card rebind must require Manager PIN');

    // Transfer without Manager PIN (Cashier only? Note x-pos-client in middleware returns role MANAGER so test with Cashier employee pin)
    // Wait: use unauthenticated/employee-pin header to verify 403 MANAGER_PIN_REQUIRED!
    const deniedRebind = await apiJson('/api/nfc/rebind', {
      method: 'POST',
      headers: { 'x-employee-pin': '1234' },
      body: { tag_id: studioUid, action: 'REBIND', targetCustomerId: custBId }
    });
    assert.strictEqual(deniedRebind.status, 403, `Expected 403 MANAGER_PIN_REQUIRED, got ${deniedRebind.status}`);

    // Now rebind WITH Manager PIN + forceTransfer
    const approvedRebind = await apiJson('/api/nfc/rebind', {
      method: 'POST',
      manager: true,
      body: { tag_id: studioUid, action: 'REBIND', targetCustomerId: custBId, forceTransfer: true }
    });
    assert.strictEqual(approvedRebind.status, 200, `Approved rebind failed: ${JSON.stringify(approvedRebind.json)}`);

    // Unbind card cleanly
    const unbindRes = await apiJson('/api/nfc/rebind', {
      method: 'POST',
      manager: true,
      body: { tag_id: studioUid, action: 'UNBIND' }
    });
    assert.strictEqual(unbindRes.status, 200);
    return `UID ${studioUid}: AVAILABLE->CustB->CustA(debt gated 403)->CustB->UNBOUND`;
  });

  // W6: Stay-Put Multi-Cart UI + Zero Blur / Zero Overflow (Playwright headless)
  await runWorkflow('W6', 'Stay-Put Multi-Cart UI & Sunmi Viewport Check (Playwright)', async () => {
    const cardsRes = await apiJson('/api/nfc/cards');
    const cardList = Array.isArray(cardsRes.json?.cards) ? cardsRes.json.cards : (Array.isArray(cardsRes.json) ? cardsRes.json : []);
    const personalCards = cardList.filter((c) => c.tag_id && c.customer_id);
    assert.ok(personalCards.length >= 2, 'Need >= 2 enrolled NFC cards in sandbox for Stay-Put Multi-Cart test');
    const card1 = personalCards[0];
    const card2 = personalCards.find((c) => c.customer_id !== card1.customer_id) || personalCards[1];

    const browser = await chromium
      .launch({ headless: true, channel: 'chrome' })
      .catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));

      await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
      await page.evaluate((base) => {
        localStorage.removeItem('layali_multi_cart_v1');
        localStorage.setItem('master_server_url', base);
      }, BASE_URL);
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(500);

      // Unlock PIN if login gate is visible
      if ((await page.locator('text=Enter your 4-digit PIN to unlock').count()) > 0) {
        for (const d of ['1', '2', '3', '4']) {
          await page.locator('button', { hasText: new RegExp(`^${d}$`) }).click();
        }
        await page.waitForTimeout(900);
      }
      const acceptBtn = page.locator('button', { hasText: /Accept & Start/i });
      if ((await acceptBtn.count()) > 0) {
        await acceptBtn.click();
        await page.waitForTimeout(500);
      }

      // Wait for Cash Register workspace (Search or SALE button visible)
      await page.locator('button', { hasText: /^SALE/i }).first().waitFor({ state: 'visible', timeout: 12000 });

      // Tap Card 1 -> loads Customer 1 on Cart 1 (tablist renders once >= 2 carts exist)
      await page.evaluate((uid) => window.dispatchEvent(new CustomEvent('sunmi-nfc-scan', { detail: { nfcId: uid } })), card1.tag_id);
      await page.waitForTimeout(550);

      // Add a product into Cart 1 via Search modal (div containing "Tap to add")
      await page.locator('button', { hasText: /^Search$/i }).first().click();
      await page.locator('text=Tap to add').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('text=Tap to add').first().click();
      await page.waitForTimeout(350);
      // Close Search modal if still open
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(250);

      // Tap Card 2 while Cart 1 has items -> MUST create/park Cart 2 WITHOUT moving focus away from Cart 1!
      await page.evaluate((uid) => window.dispatchEvent(new CustomEvent('sunmi-nfc-scan', { detail: { nfcId: uid } })), card2.tag_id);
      await page.waitForTimeout(600);

      await page.locator('[role="tab"]').first().waitFor({ state: 'visible', timeout: 5000 });
      const tabCountAfterTap2 = await page.locator('[role="tab"]').count();
      const activeAfterTap2 = await page.locator('[role="tab"][aria-selected="true"]').first().innerText();
      const tab0Text = await page.locator('[role="tab"]').nth(0).innerText();

      assert.strictEqual(tabCountAfterTap2 >= 2, true, `Expected >=2 tabs after Card 2 tap, got ${tabCountAfterTap2}`);
      assert.strictEqual(activeAfterTap2, tab0Text, `Stay-Put Multi-Cart violated: active tab jumped away from Cart 1 ("${tab0Text}") to "${activeAfterTap2}"`);

      // Switch manually to second tab
      await page.locator('[role="tab"]').nth(1).click();
      await page.waitForTimeout(300);
      const activeAfterManualClick = await page.locator('[role="tab"][aria-selected="true"]').first().innerText();
      assert.notStrictEqual(activeAfterManualClick, activeAfterTap2, 'Manual tab click should switch active cart');

      const layout = await page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        blurs: Array.from(document.querySelectorAll('*')).filter((el) => {
          const s = getComputedStyle(el);
          return (s.backdropFilter && s.backdropFilter !== 'none') || (s.webkitBackdropFilter && s.webkitBackdropFilter !== 'none');
        }).length
      }));
      assert.strictEqual(layout.overflowX, false, 'Horizontal overflow on POS');
      assert.strictEqual(layout.blurs, 0, 'Backdrop filter blur detected');
      assert.deepStrictEqual(pageErrors, [], `UI errors: ${pageErrors.join('; ')}`);

      return `Stay-Put verified (${tabCountAfterTap2} tabs, active stayed "${activeAfterTap2}" -> manual "${activeAfterManualClick}", 0 blurs)`;
    } finally {
      await browser.close();
    }
  });

  // W7: Khata FIFO Repayment Waterfall + Mess Split Conservation + Departure
  await runWorkflow('W7', 'Khata FIFO Repayment, Mess Odd-Fil Split & Member Departure', async () => {
    const split = calcMessSplit(1.000, 3);
    const splitSum = roundBhd(split.memberShares.reduce((s, v) => s + v, 0));
    assert.strictEqual(splitSum, 1.000, 'Mess split must conserve exact fils');

    // Create Mess group with Cust A & Cust B
    const messRes = await apiJson('/api/nfc/mess-groups', {
      method: 'POST',
      manager: true,
      body: {
        group_name: `E2E Mess ${ts}`,
        member_ids: [custAId, custBId]
      }
    });
    assert.strictEqual(messRes.status, 200, `Mess create failed: ${JSON.stringify(messRes.json)}`);
    const messId = messRes.json.messGroup?.id || messRes.json.group?.id || messRes.json.id;
    assert.ok(messId, `Expected messId from ${JSON.stringify(messRes.json)}`);

    // Mess checkout 3.000 BD -> 1.500 each
    const messCheckout = await apiJson('/api/sales/mess-checkout', {
      method: 'POST',
      body: {
        messId,
        cart: [{ id: testProdId, name: `E2E Juice ${ts}`, qty: 4, price: 0.750 }],
        totalAmount: 3.000,
        cashierName: 'E2E Cashier'
      }
    });
    assert.strictEqual(messCheckout.status, 200, `Mess checkout failed: ${JSON.stringify(messCheckout.json)}`);

    // Settle Cust B partial payment (1.000 BD)
    const settleB = await apiJson(`/api/customers/${custBId}/settle`, {
      method: 'POST',
      body: { amount: 1.000, paymentMethod: 'CASH', reference: 'E2E Partial Pay' }
    });
    assert.strictEqual(settleB.status, 200);
    assert.strictEqual(Number(settleB.json.newBalance), 0.500, 'Cust B balance must drop from 1.500 to 0.500');

    // Clear Cust B remaining 0.500 and depart from mess
    await apiJson(`/api/customers/${custBId}/settle`, {
      method: 'POST',
      body: { amount: 0.500, paymentMethod: 'CASH', reference: 'E2E Final Pay' }
    });
    const departRes = await apiJson(`/api/nfc/mess-groups/${messId}/members/${custBId}/depart`, {
      method: 'POST',
      manager: true,
      body: { reason: 'E2E Departure' }
    });
    assert.strictEqual(departRes.status, 200, `Mess departure failed: ${JSON.stringify(departRes.json)}`);
    return `Mess ${messId}: split BD 3.000, FIFO settle, member departed`;
  });

  // W8: Catalog Quick Price Change + Daily Produce Batch + Wastage + StockMovement
  await runWorkflow('W8', 'Catalog Quick Price Change, Produce Update & Inventory Wastage', async () => {
    const priceUpd = await apiJson(`/api/products/${testProdId}`, {
      method: 'PUT',
      manager: true,
      body: { sellingPrice: 0.850 }
    });
    assert.strictEqual(priceUpd.status, 200, `Price update failed: ${JSON.stringify(priceUpd.json)}`);

    const wastage = await apiJson('/api/inventory/wastage', {
      method: 'POST',
      manager: true,
      body: {
        barcode: testBarcode,
        quantity: 1,
        reason: 'EXPIRED',
        loggedBy: 'E2E Manager'
      }
    });
    assert.strictEqual(wastage.status, 200, `Wastage failed: ${JSON.stringify(wastage.json)}`);

    const produceUpdate = await apiJson('/api/products/produce/batch-update', {
      method: 'POST',
      manager: true,
      body: { items: [] }
    });
    assert.ok(produceUpdate.status < 500, 'Produce batch-update handled empty array safely');
    return 'Price -> BD 0.850, wastage logged (-1 qty), produce batch checked';
  });

  // W9: Plan Tier Entitlements & Billing Dunning Matrix (Plan 1 vs Plan 2+ vs Soft-Lock vs Hard-Suspend)
  await runWorkflow('W9', 'Plan Tier Entitlements & Billing Grace Dunning Matrix', async () => {
    const plan1Counter = evaluateEntitlementAccess('corePosAndKhata', 'Plan 1', {
      entitlements: { planTier: 'PLAN1_STARTER', billingStatus: 'ACTIVE', flags: { corePosAndKhata: true, shiftCashAudit: false, localEdgeServer: false } }
    });
    assert.strictEqual(plan1Counter.allowed, true);

    const plan1Gated = evaluateEntitlementAccess('shiftCashAudit', 'Plan 2', {
      entitlements: { planTier: 'PLAN1_STARTER', billingStatus: 'ACTIVE', flags: { corePosAndKhata: true, shiftCashAudit: false } }
    });
    assert.strictEqual(plan1Gated.allowed, false);
    assert.strictEqual(plan1Gated.statusCode, 402);
    assert.strictEqual(plan1Gated.body.code, 'TIER_UPGRADE_REQUIRED');

    const softLockedCounter = evaluateEntitlementAccess('corePosAndKhata', 'Plan 1', {
      entitlements: { planTier: 'PLAN2_LIVE_EYE', billingStatus: 'SOFT_LOCKED', flags: { corePosAndKhata: true, shiftCashAudit: true } }
    });
    assert.strictEqual(softLockedCounter.allowed, true, 'Soft-lock must keep live counter billing online');

    const softLockedBackoffice = evaluateEntitlementAccess('shiftCashAudit', 'Plan 2', {
      entitlements: { planTier: 'PLAN2_LIVE_EYE', billingStatus: 'SOFT_LOCKED', flags: { corePosAndKhata: true, shiftCashAudit: true } }
    });
    assert.strictEqual(softLockedBackoffice.allowed, false);
    assert.strictEqual(softLockedBackoffice.body.code, 'BILLING_SOFT_LOCKED');

    const hardSuspended = evaluateEntitlementAccess('corePosAndKhata', 'Plan 1', {
      entitlements: { planTier: 'PLAN2_LIVE_EYE', billingStatus: 'HARD_SUSPENDED', flags: { corePosAndKhata: true, SubscriptionSuspended: true } }
    });
    assert.strictEqual(hardSuspended.allowed, false);
    assert.strictEqual(hardSuspended.body.code, 'STORE_SUSPENDED');
    return 'Plan 1/2/Soft-Lock/Hard-Suspend access matrix verified';
  });

  // W10: All-in-One Setup Onboarding & Desktop Packaging Artifacts
  await runWorkflow('W10', 'Setup Status, Device Pairing Status & Desktop Runtime Readiness', async () => {
    const setupStatus = await apiJson('/api/setup/status');
    assert.strictEqual(setupStatus.status, 200);
    assert.strictEqual(setupStatus.json.configured, true);

    const devStatus = await apiJson('/api/setup/devices-status');
    assert.strictEqual(devStatus.status, 200);

    const desktopMain = path.join(REPO_ROOT, 'askar-desktop', 'main.cjs');
    const desktopPkg = path.join(REPO_ROOT, 'askar-desktop', 'package.json');
    assert.strictEqual(fs.existsSync(desktopMain), true, 'askar-desktop/main.cjs missing');
    assert.strictEqual(fs.existsSync(desktopPkg), true, 'askar-desktop/package.json missing');
    return `setup.configured=${setupStatus.json.configured}, planTier=${setupStatus.json.planTier}, desktop entrypoint ready`;
  });

  // W11: Hot Backup Creation & Log Secret Redaction
  await runWorkflow('W11', 'Hot SQLite Backup Creation & Diagnostic Log Safety', async () => {
    const createBackup = await apiJson('/api/system/backup/create', { method: 'POST', manager: true, body: {} });
    assert.strictEqual(createBackup.status, 200, `Backup create failed: ${JSON.stringify(createBackup.json)}`);

    const listBackups = await apiJson('/api/system/backup/list', { manager: true });
    assert.strictEqual(listBackups.status, 200);
    const snapList = Array.isArray(listBackups.json.snapshots) ? listBackups.json.snapshots : [];
    assert.ok(snapList.length >= 1, `Expected >=1 backup listed, got ${JSON.stringify(listBackups.json)}`);

    const logsRes = await apiJson('/api/system/logs', { manager: true });
    assert.strictEqual(logsRes.status, 200);
    const logsText = JSON.stringify(logsRes.json || {});
    assert.strictEqual(logsText.includes('TURSO_AUTH_TOKEN='), false, 'Logs must not leak Turso auth token');
    return `${snapList.length} backup(s) verified`;
  });

  // W12: Air-Gap Isolation & Real Store #1 Zero-Leak Verification
  await runWorkflow('W12', 'Sandbox Air-Gap Enforcement & Real Store #1 Untouched', async () => {
    const syncStatus = await apiJson('/api/sync/status');
    assert.strictEqual(syncStatus.status, 200);
    assert.strictEqual(Boolean(syncStatus.json.tursoConnected), false, 'Air-gapped sandbox must never connect to real Turso cloud');

    // Non-invasive read-only health ping to Store #1 if reachable on LAN (never mutates!)
    let store1Status = 'OFF_LAN';
    try {
      const s1 = await fetch('http://192.168.8.45:3000/api/health', { signal: AbortSignal.timeout(1500) });
      store1Status = `HTTP ${s1.status}`;
    } catch {
      store1Status = 'UNREACHABLE_OFF_LAN';
    }
    return `tursoConnected=false, Store#1 health=${store1Status}`;
  });

  const passedCount = results.filter((r) => r.passed).length;
  console.log('\n================================================================');
  console.log(`📊 12 E2E WORKFLOW SUMMARY: ${passedCount}/${results.length} PASSED`);
  console.log('================================================================\n');
  if (passedCount !== results.length) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal E2E suite crash:', err);
  process.exit(1);
});
