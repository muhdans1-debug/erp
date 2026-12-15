// pos-mvp/src/starter/StarterTheme.ts
// Shared design tokens, tab registry, pure formatters, CSV export, and @media print CSS
// for Plan 1 (BD 19/mo) Self-Contained Starter POS Tools.

export type StarterTabId =
  | 'master'
  | 'catalog'
  | 'stock'
  | 'price_change'
  | 'produce'
  | 'barcodes'
  | 'scale_labels'
  | 'khata';

export const STARTER_COLORS = {
  canvas: '#0b090a',
  chrome: '#161416',
  card: '#221f21',
  cardHover: '#2b272a',
  border: '#383336',
  textPrimary: '#f8f9fa',
  textSecondary: '#adb5bd',
  textMuted: '#6c757d',
  emerald: '#10b981',
  indigo: '#4f46e5',
  amber: '#f59e0b',
  rose: '#f43f5e',
} as const;

export interface StarterTabMeta {
  id: StarterTabId;
  label: string;
  shortDesc: string;
}

export const STARTER_TABS: StarterTabMeta[] = [
  { id: 'master', label: 'Reports', shortDesc: 'Today & dated sales' },
  { id: 'catalog', label: 'Product Catalog', shortDesc: 'SKUs, prices & CSV' },
  { id: 'stock', label: 'Stock & Qty', shortDesc: 'Alerts, adjust & ledger' },
  { id: 'price_change', label: '60s Prices', shortDesc: 'Fast shelf pricing' },
  { id: 'produce', label: 'Daily Produce', shortDesc: 'Weighed fruit & veg' },
  { id: 'barcodes', label: 'Barcode Labels', shortDesc: 'A4 & thermal stickers' },
  { id: 'scale_labels', label: 'Scale Labels', shortDesc: 'EAN-13 weight tags' },
  { id: 'khata', label: 'Khata Ledgers', shortDesc: 'Balances & statements' },
];

export const formatBhd = (value: any): string => {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0.000';
  return num.toFixed(3);
};

export const calcMarginPct = (sellPrice: number, costPrice: number): number => {
  if (!Number.isFinite(sellPrice) || sellPrice <= 0) return 0;
  const cost = Number.isFinite(costPrice) ? costPrice : 0;
  return Number((((sellPrice - cost) / sellPrice) * 100).toFixed(1));
};

export const downloadCsvFile = (
  filename: string,
  headers: string[],
  rows: Array<Array<string | number | boolean | null | undefined>>
): void => {
  const escapeCell = (cell: any): string => {
    const raw = cell === null || cell === undefined ? '' : String(cell);
    return `"${raw.replace(/"/g, '""')}"`;
  };
  const csvLines = [
    headers.map(escapeCell).join(','),
    ...rows.map((r) => r.map(escapeCell).join(',')),
  ];
  // Include UTF-8 BOM so Excel opens Arabic & special characters cleanly on Windows
  const blob = new Blob(['\uFEFF' + csvLines.join('\r\n')], {
    type: 'text/csv;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

/**
 * Generates an industry-standard EAN-13 scale barcode (Prefix 20/21/22 + 5-digit PLU + 5-digit value/weight + checksum)
 */
export const computeEan13ScaleBarcode = (
  prefix: '20' | '21' | '22',
  plu: string | number,
  val: number,
  decimals = 3
): { barcode: string; formattedVal: string; numericPlu: string } => {
  const cleanPrefix = (prefix || '20').padStart(2, '0').slice(0, 2);
  const numericPlu = String(plu || '0').replace(/\D/g, '').padStart(5, '0').slice(-5);
  const mult = Math.pow(10, decimals);
  const intVal = Math.max(0, Math.min(99999, Math.round((Number(val) || 0) * mult)));
  const strVal = String(intVal).padStart(5, '0').slice(-5);

  const raw12 = `${cleanPrefix}${numericPlu}${strVal}`;
  let oddSum = 0;
  let evenSum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = parseInt(raw12[i], 10) || 0;
    if (i % 2 === 0) oddSum += digit;
    else evenSum += digit;
  }
  const total = oddSum + evenSum * 3;
  const checkDigit = (10 - (total % 10)) % 10;

  return {
    barcode: `${raw12}${checkDigit}`,
    formattedVal: (intVal / mult).toFixed(decimals),
    numericPlu,
  };
};

export const STARTER_PRINT_STYLES = `
@media print {
  html, body, #root {
    background: #ffffff !important;
    color: #000000 !important;
    height: auto !important;
    overflow: visible !important;
  }
  .starter-no-print {
    display: none !important;
  }
  .starter-print-area {
    display: block !important;
    position: static !important;
    width: 100% !important;
    height: auto !important;
    overflow: visible !important;
    background: #ffffff !important;
    color: #000000 !important;
    padding: 0 !important;
    margin: 0 !important;
  }
  .starter-print-card {
    background: #ffffff !important;
    color: #000000 !important;
    border-color: #cbd5e1 !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }
}
`;
