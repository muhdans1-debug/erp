// ====================================================================
// ASKAR SUPERMARKET ERP - STRICT MODULAR MONOLITH TYPESCRIPT CONTRACTS
// Single Source of Truth for Domain Entities, Service Inputs, and Results
// ====================================================================

// --------------------------------------------------------------------
// 1. KHATA & LEDGER DOMAIN CONTRACTS
// --------------------------------------------------------------------

export type SubledgerType = 'PERSONAL' | 'MESS_SHARE' | 'DEPOSIT' | 'DEPOSIT_DEFERRED' | 'CASH_ADVANCE';

export type LedgerEntryType =
  | 'CHARGE'
  | 'PAYMENT'
  | 'PAYMENT_IN'
  | 'VOID_REVERSAL'
  | 'CARD_DEPOSIT'
  | 'CARD_REFUND'
  | 'CARD_DEPOSIT_REFUND'
  | 'OPENING_BALANCE';

export interface CustomerRecord {
  id: string;
  name: string;
  phone?: string | null;
  balance: number;
  credit_limit: number;
  creditLimit?: number;
  is_active: number;
  cardUid?: string | null;
  mess_id?: string | null;
  batchNo?: string | null;
  description?: string | null;
  tenantId: string;
  createdAt: string;
  updatedAt?: string | null;
  card_deposit_amount?: number;
  card_deposit_status?: 'NONE' | 'ACTIVE' | 'DEFERRED' | 'REFUNDED';
  card_deposit_receipt_no?: string | null;
  card_deposit_date?: string | null;
  card_type?: 'PHYSICAL_NFC' | 'DIGITAL_QR';
  payday_day_of_month?: number;
  cash_advance_balance?: number;
}

export interface KhataLedgerEntry {
  id: string;
  customerId: string;
  amount: number;
  type: LedgerEntryType;
  reference: string;
  running_balance: number | null;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
  tenantId: string;
  storeId?: string | null;
  sale_id?: string | null;
  subledger_type?: SubledgerType;
  mess_id?: string | null;
  group_total?: number | null;
  member_count?: number | null;
  timestamp: string;
  created_at: string;
}

export interface ChargeCustomerInput {
  customerId: string;
  amount: number;
  invoiceNo?: string;
  saleId?: string | null;
  subledgerType?: SubledgerType;
  messId?: string | null;
  tenantId?: string;
  storeId?: string;
  notes?: string | null;
  timestamp?: string;
  tx?: any;
}

export interface ChargeCustomerResult {
  success: boolean;
  ledgerId: string;
  customerId: string;
  amount: number;
  newBalance: number;
  reference: string;
}

export interface RecordPaymentInput {
  customerId: string;
  amount: number;
  paymentMethod?: 'CASH' | 'BENEFIT_PAY' | 'CARD' | 'BANK_TRANSFER';
  reference?: string | null;
  subledgerType?: SubledgerType;
  messId?: string | null;
  tenantId?: string;
  storeId?: string;
  notes?: string | null;
  timestamp?: string;
  tx?: any;
}

export interface RecordPaymentResult {
  success: boolean;
  ledgerId: string;
  customerId: string;
  amountPaid: number;
  newBalance: number;
  reference: string;
}

export interface VoidEntryInput {
  saleId?: string | null;
  invoiceNo?: string | null;
  reference?: string | null;
  ledgerId?: string | null;
  reason?: string;
  tenantId?: string;
  tx?: any;
}

export interface VoidEntryResult {
  success: boolean;
  message?: string;
  reversedCount: number;
  affectedCustomerIds?: string[];
  reversals?: KhataLedgerEntry[];
}

export interface MessSplitInput {
  messId: string;
  totalAmount: number;
  invoiceNo: string;
  saleId?: string | null;
  tenantId?: string;
  tx?: any;
}

export interface MessSplitResult {
  success: boolean;
  messId: string;
  totalAmount: number;
  memberCount: number;
  splits: ChargeCustomerResult[];
}

// --------------------------------------------------------------------
// 2. SALES & CHECKOUT DOMAIN CONTRACTS
// --------------------------------------------------------------------

export type SalePaymentType = 'CASH' | 'CREDIT' | 'NFC_CREDIT' | 'MESS_KHATA' | 'BENEFIT_PAY' | 'CARD' | 'SPLIT';
export type SaleStatus = 'COMPLETED' | 'VOIDED' | 'CANCELLED' | 'PENDING';

export interface SaleRecord {
  id: string;
  invoiceNo: string;
  invoiceSeq?: number | null;
  customerId?: string | null;
  shiftId?: string | null;
  employeeId?: string | null;
  subtotal: number;
  vatTotal: number;
  totalVat: number;
  total: number;
  totalAmount: number;
  paymentType: SalePaymentType;
  status: SaleStatus;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
  createdAt: string;
  terminalId: string;
  storeId: string;
  tenantId: string;
}

export interface SaleItemRecord {
  id: string;
  saleId: string;
  productId: string;
  productName?: string;
  barcode?: string;
  quantity: number;
  priceAtSale: number;
  costAtSale?: number;
  vatRateAtSale?: number;
  vatAmount?: number;
  total_price: number;
  tenantId: string;
}

export interface CreateSaleInput {
  saleData: {
    id?: string;
    invoiceNo?: string;
    invoiceSeq?: number;
    customerId?: string | null;
    shiftId?: string | null;
    employeeId?: string | null;
    subtotal?: number;
    vatTotal?: number;
    totalVat?: number;
    total?: number;
    totalAmount?: number;
    paymentType?: SalePaymentType;
    status?: SaleStatus;
    syncStatus?: 'PENDING' | 'SYNCED';
    createdAt?: string;
    terminalId?: string;
    storeId?: string;
    tenantId?: string;
    subledgerType?: SubledgerType;
    messId?: string | null;
  };
  items: Array<{
    id?: string;
    productId: string;
    quantity: number;
    priceAtSale?: number;
    sellingPrice?: number;
    price?: number;
    costAtSale?: number;
    purchasePrice?: number;
    costPrice?: number;
    total_price?: number;
    totalAmount?: number;
    vatRateAtSale?: number;
    vatAmount?: number;
  }>;
  tx?: any;
}

export interface CreateSaleResult {
  success: boolean;
  id: string;
  saleId: string;
  invoiceNo: string;
  invoiceSeq: number;
  subtotal: number;
  total: number;
  vatTotal: number;
  paymentType: SalePaymentType;
  status: SaleStatus;
  items: SaleItemRecord[];
  khata?: ChargeCustomerResult | null;
}

export interface VoidSaleInput {
  saleId?: string | null;
  invoiceNo?: string | null;
  reason?: string;
  employeeId?: string | null;
  tx?: any;
}

export interface VoidSaleResult {
  success: boolean;
  message?: string;
  saleId?: string | null;
  invoiceNo?: string | null;
  restockedItemsCount: number;
  reversedKhata: boolean;
  reversedKhataCount: number;
  alreadyVoided?: boolean;
  note?: string;
}

// --------------------------------------------------------------------
// 3. INVENTORY DOMAIN CONTRACTS
// --------------------------------------------------------------------

export interface ProductRecord {
  id: string;
  barcode: string;
  name: string;
  sellingPrice: number;
  purchasePrice: number;
  stockQuantity: number;
  category?: string | null;
  unit?: string;
  isWeighted?: number;
  distributorId?: string | null;
  tenantId: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface StockItemDelta {
  productId: string;
  quantity: number;
}

// --------------------------------------------------------------------
// 4. HARDWARE DOMAIN CONTRACTS
// --------------------------------------------------------------------

export interface WeightFrameResult {
  valid: boolean;
  weight: number;
  stable: boolean;
  unit: 'kg' | 'g';
}

export interface NfcResolveResult {
  type: 'CUSTOMER' | 'MESS';
  entity: any;
  card?: any;
}
