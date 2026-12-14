/**
 * Store-Level LibSQL / Turso Schema Bootstrapper.
 * Mirrors pos-mvp/schema.sql, pos-mvp/db.js runtime migrations, and askar-edge-api
 * tables so every newly provisioned store DB boots production-ready in seconds.
 */
import { createClient } from '@libsql/client/web';
import type { PlanTierId, StoreBrandProfile } from './tiers';

export const STORE_BOOTSTRAP_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "Distributor" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "name" TEXT NOT NULL UNIQUE,
    "whatsappNumber" TEXT NOT NULL DEFAULT '97339000000',
    "contactEmail" TEXT DEFAULT 'orders@supplier.bh',
    "minimumOrderValue" REAL NOT NULL DEFAULT 0.0,
    "deliveryDays" TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "Product" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "name" TEXT NOT NULL,
    "purchasePrice" REAL NOT NULL DEFAULT 0.0,
    "unitCost" REAL NOT NULL DEFAULT 0.0,
    "sellingPrice" REAL NOT NULL DEFAULT 0.0,
    "stockQuantity" INTEGER NOT NULL DEFAULT 0,
    "minThreshold" INTEGER NOT NULL DEFAULT 20,
    "maxThreshold" INTEGER NOT NULL DEFAULT 100,
    "supplierName" TEXT DEFAULT 'Local Distributor',
    "supplierEmail" TEXT DEFAULT 'supplier@store.bh',
    "distributorId" TEXT,
    "taxRate" REAL NOT NULL DEFAULT 0.10,
    "vatRate" REAL NOT NULL DEFAULT 10.0,
    "barcode" TEXT,
    "category" TEXT DEFAULT 'GROCERY',
    "is_weighed_item" INTEGER DEFAULT 0,
    "image_url" TEXT,
    "image_url_thumb" TEXT,
    "plu_code" TEXT,
    "name_ar" TEXT,
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_product_barcode" ON "Product" ("barcode")`,
  `CREATE INDEX IF NOT EXISTS "idx_product_name" ON "Product" ("name")`,
  `CREATE INDEX IF NOT EXISTS "idx_product_distributor" ON "Product" ("distributorId")`,
  `CREATE TABLE IF NOT EXISTS "DeletedProduct" (
    "id" TEXT PRIMARY KEY,
    "barcode" TEXT,
    "tenantId" TEXT,
    "name" TEXT,
    "deletedAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "MessGroup" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "group_name" TEXT NOT NULL,
    "roster_updated_ms" INTEGER DEFAULT 0,
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "Customer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "cpr" TEXT,
    "batchNo" TEXT,
    "description" TEXT,
    "nfcCardId" TEXT UNIQUE,
    "cardUid" TEXT UNIQUE,
    "nfc_card_id" TEXT,
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "is_active" INTEGER NOT NULL DEFAULT 1,
    "isActive" INTEGER NOT NULL DEFAULT 1,
    "mess_id" TEXT,
    "balance" REAL DEFAULT 0.0,
    "khataPin" TEXT DEFAULT '0000',
    "khata_pin" TEXT DEFAULT '0000',
    "pin" TEXT DEFAULT '1234',
    "access_token" TEXT UNIQUE,
    "credit_limit" REAL DEFAULT 30.0,
    "card_deposit_amount" REAL DEFAULT 0.000,
    "card_deposit_status" TEXT DEFAULT 'NONE',
    "card_deposit_receipt_no" TEXT,
    "card_deposit_date" TEXT,
    "card_type" TEXT DEFAULT 'PHYSICAL_NFC',
    "payday_day_of_month" INTEGER DEFAULT 28,
    "cash_advance_balance" REAL DEFAULT 0.000,
    "is_frozen" INTEGER NOT NULL DEFAULT 0,
    "freeze_reason" TEXT,
    "frozen_at" TEXT,
    "freeze_updated_ms" INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_customer_phone" ON "Customer" ("phone")`,
  `CREATE INDEX IF NOT EXISTS "idx_customer_cpr" ON "Customer" ("cpr")`,
  `CREATE INDEX IF NOT EXISTS "idx_customer_card" ON "Customer" ("cardUid")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "idx_customer_nfccardid" ON "Customer" ("nfcCardId")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "idx_customer_access_token" ON "Customer" ("access_token")`,
  `CREATE VIEW IF NOT EXISTS "KhataCustomer" AS
   SELECT id, access_token, name, balance, phone,
          COALESCE(khataPin, khata_pin, pin, '1234') AS pin,
          mess_id, COALESCE(updatedAt, createdAt) AS updatedAt
   FROM Customer`,
  `CREATE TABLE IF NOT EXISTS "KhataLedger" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "customerId" TEXT NOT NULL,
    "amount" REAL NOT NULL,
    "type" TEXT NOT NULL,
    "running_balance" REAL DEFAULT 0.0,
    "reference" TEXT,
    "syncStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "timestamp" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "created_at" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "mess_id" TEXT,
    "sale_id" TEXT,
    "group_total" REAL,
    "member_count" INTEGER,
    "storeId" TEXT,
    "subledger_type" TEXT DEFAULT 'PERSONAL',
    "notes" TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_ledger_customer" ON "KhataLedger" ("customerId")`,
  `CREATE INDEX IF NOT EXISTS "idx_khataledger_mess" ON "KhataLedger" ("mess_id")`,
  `CREATE TABLE IF NOT EXISTS "MessMember" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "mess_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "is_active" INTEGER NOT NULL DEFAULT 1,
    "joined_at" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updated_at_ms" INTEGER DEFAULT 0,
    UNIQUE("mess_id", "customer_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_messmember_cust" ON "MessMember" ("customer_id")`,
  `CREATE INDEX IF NOT EXISTS "idx_messmember_mess" ON "MessMember" ("mess_id")`,
  `CREATE TABLE IF NOT EXISTS "DisbandedMessGroup" (
    "id" TEXT PRIMARY KEY,
    "group_name" TEXT,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "disbandedAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "NfcCard" (
    "tag_id" TEXT PRIMARY KEY,
    "card_type" TEXT NOT NULL DEFAULT 'PERSONAL',
    "customer_id" TEXT,
    "mess_id" TEXT,
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "Employee" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT DEFAULT 'tenant_1',
    "name" TEXT NOT NULL,
    "pin_code" TEXT UNIQUE NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'CASHIER',
    "is_active" INTEGER DEFAULT 1,
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "ShiftSession" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT DEFAULT 'tenant_1',
    "employee_id" TEXT NOT NULL,
    "opened_at" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "closed_at" TEXT,
    "starting_cash" REAL NOT NULL DEFAULT 0.0,
    "expected_cash" REAL,
    "actual_cash" REAL,
    "variance" REAL,
    "denominations" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN'
  )`,
  `CREATE TABLE IF NOT EXISTS "Shift" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "storeId" TEXT,
    "terminalId" TEXT DEFAULT 'R01',
    "cashierName" TEXT NOT NULL,
    "employeeId" TEXT,
    "openingCash" REAL NOT NULL DEFAULT 50.0,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "openedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "closedAt" TEXT,
    "closingCash" REAL,
    "notes" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "InvoiceSequence" (
    "name" TEXT NOT NULL PRIMARY KEY,
    "current_seq" INTEGER NOT NULL DEFAULT 1000
  )`,
  `CREATE TABLE IF NOT EXISTS "Sale" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "invoiceNo" TEXT NOT NULL UNIQUE,
    "invoiceSeq" INTEGER DEFAULT 0,
    "customerId" TEXT,
    "employeeId" TEXT,
    "shiftId" TEXT,
    "subtotal" REAL NOT NULL,
    "vatTotal" REAL NOT NULL DEFAULT 0.0,
    "totalVat" REAL NOT NULL DEFAULT 0.0,
    "total" REAL NOT NULL,
    "totalAmount" REAL NOT NULL DEFAULT 0.0,
    "paymentType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "syncStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "storeId" TEXT,
    "terminalId" TEXT DEFAULT 'R01',
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_sale_invoice" ON "Sale" ("invoiceNo")`,
  `CREATE INDEX IF NOT EXISTS "idx_sale_created" ON "Sale" ("createdAt")`,
  `CREATE INDEX IF NOT EXISTS "idx_sale_shift" ON "Sale" ("shiftId")`,
  `CREATE TABLE IF NOT EXISTS "SaleItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "saleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "priceAtSale" REAL NOT NULL,
    "costAtSale" REAL NOT NULL DEFAULT 0.0,
    "vatRateAtSale" REAL NOT NULL DEFAULT 10.0,
    "vatAmount" REAL NOT NULL DEFAULT 0.0,
    "total_price" REAL
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_sale_item_sale" ON "SaleItem" ("saleId")`,
  `CREATE INDEX IF NOT EXISTS "idx_sale_item_product" ON "SaleItem" ("productId")`,
  `CREATE VIEW IF NOT EXISTS "Sales" AS
   SELECT id, invoiceNo AS invoice_number, total, paymentType AS payment_type,
          status, employeeId AS employee_id, shiftId AS shift_id,
          customerId AS khata_id, createdAt AS created_at
   FROM Sale`,
  `CREATE TABLE IF NOT EXISTS "Refund" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "saleId" TEXT NOT NULL,
    "invoiceNo" TEXT NOT NULL,
    "refundedAmount" REAL NOT NULL,
    "reason" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "itemsJson" TEXT,
    "processedBy" TEXT NOT NULL DEFAULT 'Cashier',
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "RefundItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "refundId" TEXT NOT NULL,
    "saleItemId" TEXT,
    "productId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" REAL NOT NULL,
    "totalAmount" REAL NOT NULL,
    "isDamaged" INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS "PurchaseOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "distributorId" TEXT,
    "supplierName" TEXT NOT NULL,
    "whatsappNumber" TEXT DEFAULT '97339000000',
    "supplierEmail" TEXT DEFAULT 'supplier@store.bh',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "estimatedCost" REAL NOT NULL,
    "vatPaid" REAL NOT NULL DEFAULT 0.0,
    "itemsJson" TEXT NOT NULL,
    "receivedAt" TEXT,
    "blindReceiving" INTEGER NOT NULL DEFAULT 0,
    "varianceJson" TEXT,
    "hasShortDelivery" INTEGER NOT NULL DEFAULT 0,
    "receiptPhotoUrl" TEXT,
    "billImageRef" TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "Expense" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "type" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "amount" REAL NOT NULL,
    "vatPaid" REAL NOT NULL DEFAULT 0.0,
    "description" TEXT,
    "recordedBy" TEXT NOT NULL DEFAULT 'Admin',
    "receiptPhotoUrl" TEXT,
    "billImageRef" TEXT,
    "supplierName" TEXT,
    "poId" TEXT,
    "shiftId" TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "WastageLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "productId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitCost" REAL NOT NULL,
    "totalLoss" REAL NOT NULL,
    "reason" TEXT NOT NULL,
    "loggedBy" TEXT NOT NULL DEFAULT 'Admin',
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "ProductPriceHistory" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT DEFAULT 'tenant_1',
    "productId" TEXT NOT NULL,
    "productName" TEXT,
    "oldPrice" REAL NOT NULL,
    "newPrice" REAL NOT NULL,
    "oldCost" REAL,
    "newCost" REAL,
    "changeReason" TEXT,
    "changedBy" TEXT DEFAULT 'Manager',
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "WhatsAppMessageLog" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "messageType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "sentAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" DATETIME,
    "readAt" DATETIME,
    "failedAt" DATETIME,
    "errorMessage" TEXT,
    "pwaLink" TEXT,
    "balanceSnapshot" REAL DEFAULT 0.0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_wa_log_customer" ON "WhatsAppMessageLog"("customerId")`,
  `CREATE INDEX IF NOT EXISTS "idx_wa_log_status" ON "WhatsAppMessageLog"("status")`,
  `CREATE INDEX IF NOT EXISTS "idx_wa_log_created" ON "WhatsAppMessageLog"("createdAt" DESC)`,
  `CREATE TABLE IF NOT EXISTS "CounterBeaconQueue" (
    "id" TEXT PRIMARY KEY,
    "tenant_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "terminal_id" TEXT NOT NULL DEFAULT 'T1',
    "customer_json" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "created_at_ms" INTEGER NOT NULL,
    "expires_at_ms" INTEGER NOT NULL,
    "acked_by" TEXT,
    "acked_at_ms" INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_counter_beacon_queue_status_exp" ON "CounterBeaconQueue"("status", "expires_at_ms" DESC, "created_at_ms" DESC)`,
  `CREATE TABLE IF NOT EXISTS "CustomerSecurityAuditLog" (
    "id" TEXT PRIMARY KEY,
    "customer_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "reason" TEXT,
    "metadata_json" TEXT,
    "created_at" TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "CheckoutVelocityLog" (
    "id" TEXT PRIMARY KEY,
    "shiftId" TEXT,
    "cashierId" TEXT,
    "cashierName" TEXT,
    "terminalId" TEXT,
    "invoiceNo" TEXT,
    "itemCount" INTEGER,
    "totalAmount" REAL,
    "scanDurationSec" INTEGER,
    "tenderDurationSec" INTEGER,
    "tenderType" TEXT,
    "itemsPerMinute" REAL,
    "hadVoidItems" INTEGER DEFAULT 0,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "DrawerActuationLog" (
    "id" TEXT PRIMARY KEY,
    "shiftId" TEXT,
    "cashierId" TEXT,
    "cashierName" TEXT,
    "terminalId" TEXT,
    "reason" TEXT,
    "authorizedBy" TEXT,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "PostTenderVoidAlert" (
    "id" TEXT PRIMARY KEY,
    "saleId" TEXT,
    "invoiceNo" TEXT,
    "totalAmount" REAL,
    "paymentType" TEXT,
    "cashierId" TEXT,
    "cashierName" TEXT,
    "saleCreatedAt" DATETIME,
    "voidedAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
    "timeDeltaSeconds" INTEGER,
    "reason" TEXT,
    "status" TEXT DEFAULT 'FLAGGED'
  )`,
  `CREATE TABLE IF NOT EXISTS "SystemMutationSnapshot" (
    "snapshotId" TEXT PRIMARY KEY,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "mutationType" TEXT NOT NULL,
    "beforeState" TEXT NOT NULL,
    "afterState" TEXT NOT NULL,
    "authorPin" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
    "isReverted" INTEGER DEFAULT 0,
    "revertedAt" DATETIME
  )`,
  `CREATE TABLE IF NOT EXISTS "SystemHourlyHealth" (
    "id" TEXT PRIMARY KEY,
    "hourTimestamp" DATETIME NOT NULL,
    "hourLabel" TEXT NOT NULL,
    "totalTransactions" INTEGER DEFAULT 0,
    "totalScans" INTEGER DEFAULT 0,
    "totalItemsRung" INTEGER DEFAULT 0,
    "totalSalesBhd" REAL DEFAULT 0.0,
    "p50LatencyMs" REAL DEFAULT 0.0,
    "p95LatencyMs" REAL DEFAULT 0.0,
    "p99LatencyMs" REAL DEFAULT 0.0,
    "avgSqliteLockMs" REAL DEFAULT 0.0,
    "maxSqliteLockMs" REAL DEFAULT 0.0,
    "walSizeKb" REAL DEFAULT 0.0,
    "cloudSyncLatencyMs" REAL DEFAULT 0.0,
    "errorCount" INTEGER DEFAULT 0,
    "downtimeSeconds" INTEGER DEFAULT 0,
    "uptimePercentage" REAL DEFAULT 100.0,
    "updatedAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "SystemDowntimeIncident" (
    "id" TEXT PRIMARY KEY,
    "startTime" DATETIME NOT NULL,
    "endTime" DATETIME,
    "durationSeconds" INTEGER,
    "component" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "triggerSource" TEXT NOT NULL,
    "rootCauseReason" TEXT NOT NULL,
    "technicalDetails" TEXT,
    "autoHealed" INTEGER DEFAULT 1,
    "recoveryAction" TEXT,
    "salesImpactSummary" TEXT,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "OutboxEvent" (
    "id" TEXT PRIMARY KEY,
    "topic" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER DEFAULT 0,
    "lastError" TEXT,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
    "processedAt" DATETIME
  )`,
  `CREATE TABLE IF NOT EXISTS "NfcScanRelay" (
    "id" TEXT PRIMARY KEY,
    "tag_id" TEXT,
    "terminal_id" TEXT,
    "customer_json" TEXT,
    "timestamp" INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS "StoreSetting" (
    "key" TEXT PRIMARY KEY,
    "value" TEXT,
    "updatedAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "QuickProduct" (
    "id" TEXT PRIMARY KEY,
    "productId" TEXT NOT NULL UNIQUE,
    "category" TEXT DEFAULT 'ESSENTIALS',
    "sortOrder" INTEGER DEFAULT 0,
    "quickColor" TEXT,
    "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "KhataSettlementClaim" (
    "id" TEXT PRIMARY KEY,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT,
    "amount" REAL NOT NULL,
    "reference" TEXT NOT NULL,
    "channel" TEXT DEFAULT 'FAWRI_PLUS',
    "status" TEXT DEFAULT 'PENDING',
    "notes" TEXT,
    "tenantId" TEXT DEFAULT 'tenant_1',
    "createdAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "reviewedAt" TEXT,
    "reviewedBy" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "DevicePushToken" (
    "id" TEXT PRIMARY KEY,
    "customerId" TEXT NOT NULL,
    "tokenType" TEXT NOT NULL DEFAULT 'FCM_ANDROID',
    "deviceToken" TEXT NOT NULL,
    "p256dh" TEXT,
    "auth" TEXT,
    "deviceInstallId" TEXT,
    "platform" TEXT NOT NULL DEFAULT 'android_apk',
    "appVersion" TEXT,
    "lang" TEXT NOT NULL DEFAULT 'en',
    "notificationsEnabled" INTEGER NOT NULL DEFAULT 1,
    "isActive" INTEGER NOT NULL DEFAULT 1,
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastSeenAt" TEXT NOT NULL DEFAULT (datetime('now')),
    "updatedAt" TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "CustomerNotification" (
    "id" TEXT PRIMARY KEY,
    "eventId" TEXT NOT NULL UNIQUE,
    "customerId" TEXT NOT NULL,
    "txType" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'transactions_high',
    "amount" REAL NOT NULL DEFAULT 0,
    "newBalance" REAL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "titleAr" TEXT,
    "bodyAr" TEXT,
    "deepLink" TEXT,
    "metadataJson" TEXT,
    "deliveryStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "isRead" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TEXT NOT NULL DEFAULT (datetime('now')),
    "sentAt" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "StoreInventory" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "stockQuantity" REAL DEFAULT 0,
    "sellingPrice" REAL,
    "unitCost" REAL,
    "minThreshold" REAL DEFAULT 5,
    "maxThreshold" REAL DEFAULT 50,
    "updated_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE("storeId", "productId")
  )`,
  `CREATE TABLE IF NOT EXISTS "Tenant" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "cr_number" TEXT,
    "vat_number" TEXT,
    "plan_tier" TEXT DEFAULT 'PLAN1_STARTER',
    "status" TEXT DEFAULT 'ACTIVE',
    "benefit_iban" TEXT,
    "created_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS "Store" (
    "id" TEXT PRIMARY KEY,
    "tenantId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "phone" TEXT,
    "is_active" INTEGER DEFAULT 1,
    "created_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE("tenantId", "code")
  )`,
  `CREATE TABLE IF NOT EXISTS "StockMovement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "storeId" TEXT,
    "productId" TEXT NOT NULL,
    "deltaQty" REAL NOT NULL,
    "balanceBefore" REAL NOT NULL DEFAULT 0.0,
    "balanceAfter" REAL NOT NULL DEFAULT 0.0,
    "reasonCode" TEXT NOT NULL CHECK ("reasonCode" IN ('SALE', 'REFUND', 'RECEIVE', 'WASTAGE', 'ADJUSTMENT', 'RTV_CREDIT', 'TRANSFER_IN', 'TRANSFER_OUT')),
    "refType" TEXT,
    "refId" TEXT,
    "actorId" TEXT,
    "terminalId" TEXT DEFAULT 'R01',
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_stock_movement_product" ON "StockMovement" ("productId", "createdAt" DESC)`,
  `CREATE INDEX IF NOT EXISTS "idx_stock_movement_ref" ON "StockMovement" ("refType", "refId")`,
  `CREATE TABLE IF NOT EXISTS "ImportJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT 'tenant_1',
    "storeId" TEXT,
    "filename" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "insertedRows" INTEGER NOT NULL DEFAULT 0,
    "updatedRows" INTEGER NOT NULL DEFAULT 0,
    "errorRows" INTEGER NOT NULL DEFAULT 0,
    "errorCsv" TEXT,
    "errorsJson" TEXT,
    "createdBy" TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "completedAt" TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS "idx_import_job_store_time" ON "ImportJob" ("storeId", "createdAt" DESC)`
];

export interface StoreBootstrapResult {
  bootstrapped: boolean;
  statementsExecuted: number;
  error?: string;
}

/**
 * Connects directly to a newly created Store Turso database and executes the full
 * POS/Khata/Edge schema DDL, invoice sequence seed, and white-label StoreSetting rows.
 */
export async function bootstrapStoreDatabase(
  tursoDbUrl: string,
  storeTursoToken: string,
  opts: {
    tenantId: string;
    storeId: string;
    planTier: PlanTierId;
    brandProfile: StoreBrandProfile;
    ownerPin?: string;
  }
): Promise<StoreBootstrapResult> {
  try {
    const httpUrl = tursoDbUrl.replace(/^libsql:\/\//i, 'https://');
    const storeDb = createClient({ url: httpUrl, authToken: storeTursoToken });
    const sanitizedOwnerPin = /^\d{4,6}$/.test(String(opts.ownerPin || '').trim())
      ? String(opts.ownerPin).trim()
      : '0000';

    await storeDb.batch(
      STORE_BOOTSTRAP_STATEMENTS.map((sql) => ({ sql, args: [] })),
      'write'
    );

    await storeDb.batch(
      [
        {
          sql: `INSERT OR IGNORE INTO Tenant (id, name, plan_tier, status) VALUES (?, ?, ?, 'ACTIVE')`,
          args: [opts.tenantId, opts.brandProfile.displayName || opts.tenantId, opts.planTier]
        },
        {
          sql: `INSERT OR IGNORE INTO Store (id, tenantId, code, name, is_active) VALUES (?, ?, ?, ?, 1)`,
          args: [opts.storeId, opts.tenantId, opts.storeId, opts.brandProfile.displayName || opts.storeId]
        },
        {
          sql: `INSERT OR IGNORE INTO InvoiceSequence (name, current_seq) VALUES ('default', 1000)`,
          args: []
        },
        {
          sql: `INSERT OR IGNORE INTO Employee (id, tenantId, name, pin_code, role, is_active)
                VALUES (?, ?, 'Store Owner', ?, 'ADMIN', 1)`,
          args: [`emp_admin_${opts.storeId}`, opts.tenantId, sanitizedOwnerPin]
        },
        {
          sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('brand_profile', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
          args: [JSON.stringify(opts.brandProfile)]
        },
        {
          sql: `INSERT INTO StoreSetting (key, value, updatedAt) VALUES ('plan_tier', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
          args: [opts.planTier]
        }
      ],
      'write'
    );

    return {
      bootstrapped: true,
      statementsExecuted: STORE_BOOTSTRAP_STATEMENTS.length + 4
    };
  } catch (err: any) {
    return {
      bootstrapped: false,
      statementsExecuted: 0,
      error: err?.message || 'Store schema bootstrap failed'
    };
  }
}
