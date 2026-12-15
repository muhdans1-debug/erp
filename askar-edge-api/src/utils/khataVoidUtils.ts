/**
 * Shared void classification helpers for KhataLedger statements, mess ledgers, and journals.
 */

export function extractInvoiceFromReference(reference?: string | null): string | null {
  if (!reference || typeof reference !== 'string') return null;
  const m = reference.match(/(INV-[A-Za-z0-9_-]+)/i);
  return m && m[1] ? m[1].trim().toUpperCase() : null;
}

export function isExplicitVoidEntry(entry: any): boolean {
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

export async function buildVoidedEntryMatcher(db: any, entries: any[] = []): Promise<(entry: any) => boolean> {
  const saleIdSet = new Set<string>();
  const invSet = new Set<string>();

  for (const e of entries || []) {
    if (!e) continue;
    if (isExplicitVoidEntry(e)) {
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

  return function isEntryVoided(entry: any): boolean {
    if (!entry) return false;
    if (isExplicitVoidEntry(entry)) return true;
    if (entry.sale_id && saleIdSet.has(String(entry.sale_id))) return true;
    const inv = extractInvoiceFromReference(entry.reference);
    if (inv && invSet.has(inv)) return true;
    return false;
  };
}
