/**
 * Shared void classification helpers for KhataLedger statements, mess ledgers, and journals.
 * Recognizes both modern VOIDED-/VOID_REVERSAL pairs and legacy `PAYMENT_IN` "VOID Reversal:" pairs
 * without requiring destructive live database rewrites.
 */

export function extractInvoiceFromReference(reference) {
  if (!reference || typeof reference !== 'string') return null;
  const m = reference.match(/(INV-[A-Za-z0-9_-]+)/i);
  return m && m[1] ? m[1].trim().toUpperCase() : null;
}

export function isExplicitVoidEntry(entry) {
  if (!entry) return false;
  const type = String(entry.type || '').trim().toUpperCase();
  const refUpper = String(entry.reference || '').trim().toUpperCase();
  return (
    type === 'VOIDED' ||
    type === 'VOID_REVERSAL' ||
    type === 'VOID' ||
    refUpper.startsWith('VOIDED-') ||
    refUpper.startsWith('VOID-') ||
    refUpper.startsWith('VOID REVERSAL')
  );
}

/**
 * Build a fast predicate `isEntryVoided(entry)` over a list of KhataLedger rows.
 * Checks explicit void markers AND cross-references linked Sale rows with status = 'VOIDED'
 * as well as legacy `VOID Reversal` / `VOID-` invoice references in the same entry set.
 */
export async function buildVoidedEntryMatcher(db, entries = []) {
  const saleIdSet = new Set();
  const invSet = new Set();

  for (const e of entries || []) {
    if (!e) continue;
    const refUpper = String(e.reference || '').trim().toUpperCase();
    const typeUpper = String(e.type || '').trim().toUpperCase();
    if (
      typeUpper === 'VOIDED' ||
      typeUpper === 'VOID_REVERSAL' ||
      typeUpper === 'VOID' ||
      refUpper.startsWith('VOIDED-') ||
      refUpper.startsWith('VOID-') ||
      refUpper.startsWith('VOID REVERSAL')
    ) {
      if (e.sale_id) saleIdSet.add(String(e.sale_id));
      const inv = extractInvoiceFromReference(e.reference);
      if (inv) invSet.add(inv);
    }
  }

  const candidateSaleIds = [
    ...new Set((entries || []).map((e) => (e?.sale_id ? String(e.sale_id) : '')).filter(Boolean))
  ];
  if (db && candidateSaleIds.length > 0) {
    try {
      const chunkSize = 200;
      for (let i = 0; i < candidateSaleIds.length; i += chunkSize) {
        const chunk = candidateSaleIds.slice(i, i + chunkSize);
        const ph = chunk.map(() => '?').join(',');
        const res = await db.execute({
          sql: `SELECT id, invoiceNo FROM Sale WHERE id IN (${ph}) AND UPPER(COALESCE(status, '')) = 'VOIDED'`,
          args: chunk
        });
        for (const r of res.rows || []) {
          if (r.id) saleIdSet.add(String(r.id));
          if (r.invoiceNo) invSet.add(String(r.invoiceNo).trim().toUpperCase());
        }
      }
    } catch { }
  }

  return function isEntryVoided(entry) {
    if (!entry) return false;
    if (isExplicitVoidEntry(entry)) return true;
    if (entry.sale_id && saleIdSet.has(String(entry.sale_id))) return true;
    const inv = extractInvoiceFromReference(entry.reference);
    if (inv && invSet.has(inv)) return true;
    return false;
  };
}
