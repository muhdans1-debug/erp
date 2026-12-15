export type ExplicitScanKind = 'CUSTOMER_BADGE' | 'RECEIPT_INVOICE' | 'UNCLASSIFIED';

export interface ExplicitScanClassification {
  kind: ExplicitScanKind;
  rawCode: string;
  normalizedToken: string;
  reason?: string;
  isLegacyEan29?: boolean;
  isScaleCandidate?: boolean;
}

export function extractTabUrlToken(rawCode: string): string | null;
export function classifyExplicitScanToken(rawCode: string): ExplicitScanClassification;
export function extractCustomerLookupToken(rawCode?: string | null): string;
export function isForbiddenProductBarcode(rawCode?: string | null): boolean;
export function buildCustomerBadgeTokens(
  customerId: string,
  opts?: { baseUrl?: string; storeId?: string }
): { code128: string; qrUrl: string };
