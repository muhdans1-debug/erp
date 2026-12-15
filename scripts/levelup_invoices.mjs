import 'dotenv/config';
import { createClient } from '@libsql/client';

/**
 * Extracts integer sequence from terminal-prefixed invoice numbers (e.g. INV-T1-007548 -> 7548).
 */
export function extractInvoiceSeqFromNo(invoiceNo, currentSeq = 0) {
  if (Number(currentSeq) > 0) return Math.floor(Number(currentSeq));
  const match = String(invoiceNo || '').trim().match(/^INV-[A-Z0-9]{1,4}-(\d{1,7})$/i);
  return match ? parseInt(match[1], 10) : 0;
}

/**
 * Levels up tenantId, totalAmount, VAT columns, invoiceSeq, InvoiceSequence counters,
 * and missing SaleItem rows (reconstructed from StockMovement) on a target LibSQL database.
 */
export async function levelUpTarget(client, label, stockMovClient = client, { backfillFromDate = '2026-12-13' } = {}) {
  const tRes = await client.execute(
    "UPDATE Sale SET tenantId = 'tenant_askar_01' WHERE tenantId = 'tenant_1' AND (storeId = 'store_askar_01' OR storeId IS NULL)"
  );

  const amtRes = await client.execute(
    'UPDATE Sale SET totalAmount = total WHERE (totalAmount = 0 OR totalAmount IS NULL) AND total > 0'
  );

  const vatRes = await client.execute(
    "UPDATE Sale SET totalVat = ROUND(total - subtotal, 3), vatTotal = ROUND(total - subtotal, 3) WHERE (totalVat = 0 OR vatTotal = 0) AND total > subtotal AND subtotal > 0 AND invoiceNo NOT LIKE 'INV-ADJ-%'"
  );

  const zeroSeqRows = await client.execute(
    "SELECT id, invoiceNo, invoiceSeq FROM Sale WHERE (invoiceSeq = 0 OR invoiceSeq IS NULL) AND invoiceNo LIKE 'INV-%-%'"
  );
  let seqUpdated = 0;
  for (const r of zeroSeqRows.rows || []) {
    const seq = extractInvoiceSeqFromNo(r.invoiceNo, r.invoiceSeq);
    if (seq > 0) {
      await client.execute({ sql: 'UPDATE Sale SET invoiceSeq = ? WHERE id = ?', args: [seq, r.id] });
      seqUpdated++;
    }
  }

  const prefixes = [
    { prefix: 'INV-T1-%', name: 'Sale_T1' },
    { prefix: 'INV-T2-%', name: 'Sale_T2' },
    { prefix: 'INV-STOR-%', name: 'Sale_STOR' },
    { prefix: 'INV-T3-%', name: 'Sale_T3' }
  ];
  const syncedCounters = {};
  for (const p of prefixes) {
    const mRes = await client.execute({
      sql: 'SELECT MAX(invoiceSeq) as maxSeq FROM Sale WHERE invoiceNo LIKE ?',
      args: [p.prefix]
    });
    const maxS = Number(mRes.rows?.[0]?.maxSeq || 0);
    if (maxS > 0) {
      await client.execute({
        sql: 'INSERT INTO InvoiceSequence (name, current_seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET current_seq = MAX(current_seq, excluded.current_seq)',
        args: [p.name, maxS]
      });
      syncedCounters[p.name] = maxS;
    }
  }

  const emptyRecent = await client.execute({
    sql: 'SELECT s.id, s.invoiceNo, s.total FROM Sale s WHERE s.createdAt >= ? AND (SELECT COUNT(*) FROM SaleItem si WHERE si.saleId = s.id) = 0 ORDER BY s.createdAt ASC',
    args: [backfillFromDate]
  });

  let itemsCreated = 0;
  const repairedBills = [];
  for (const s of emptyRecent.rows || []) {
    const moves = await stockMovClient.execute({
      sql: `SELECT sm.productId, sm.deltaQty, p.sellingPrice, p.unitCost, p.purchasePrice, p.vatRate, p.name
            FROM StockMovement sm
            LEFT JOIN Product p ON p.id = sm.productId
            WHERE sm.refType = 'SALE' AND sm.refId = ?
            ORDER BY sm.rowid ASC`,
      args: [s.id]
    });
    if (!moves.rows || moves.rows.length === 0) continue;

    let idx = 0;
    let lineSum = 0;
    for (const m of moves.rows) {
      const qty = Math.abs(Number(m.deltaQty || 1)) || 1;
      const price = Number(m.sellingPrice || 0);
      const totalPrice = Number((qty * price).toFixed(3));
      const vatRate = m.vatRate !== null && m.vatRate !== undefined ? Number(m.vatRate) : 10;
      const vatAmt = vatRate === 10 ? Number((totalPrice - totalPrice / 1.1).toFixed(3)) : 0;
      const costPrice = Number(m.unitCost || m.purchasePrice || 0);
      const itemId = `si_${s.id}_${idx}`;

      await client.execute({
        sql: `INSERT INTO SaleItem (id, saleId, productId, quantity, priceAtSale, costAtSale, vatRateAtSale, vatAmount, total_price, tenantId)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tenant_askar_01')
              ON CONFLICT(id) DO NOTHING`,
        args: [itemId, s.id, m.productId, qty, price, costPrice, vatRate, vatAmt, totalPrice]
      });
      lineSum = Number((lineSum + totalPrice).toFixed(3));
      itemsCreated++;
      idx++;
    }
    repairedBills.push({ invoiceNo: s.invoiceNo, saleTotal: s.total, restoredItems: idx, restoredSum: lineSum });
  }

  return {
    label,
    tenantUpdated: tRes.rowsAffected,
    totalAmountUpdated: amtRes.rowsAffected,
    vatUpdated: vatRes.rowsAffected,
    seqUpdated,
    syncedCounters,
    itemsCreated,
    repairedBills
  };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const localPath = process.env.LOCAL_DB_PATH || 'file:C:/erp/askar-server-lightweight/pos-mvp/local.db';
  const local = createClient({ url: localPath });
  const results = [];
  results.push(await levelUpTarget(local, 'LOCAL_DB', local));
  if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
    const turso = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
    results.push(await levelUpTarget(turso, 'TURSO_CLOUD', local));
  }
  console.log(JSON.stringify(results, null, 2));
}
