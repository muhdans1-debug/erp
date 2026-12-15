-- Composite & Covering Performance Indexes for Zero Full-Table Scans
-- Verified against real production SQLite snapshots via financial_integrity_gate.mjs

CREATE INDEX IF NOT EXISTS idx_sale_status_created ON Sale(status, createdAt);
CREATE INDEX IF NOT EXISTS idx_sale_created_dt ON Sale(datetime(createdAt));
CREATE INDEX IF NOT EXISTS idx_sale_shift_status ON Sale(shiftId, status);
CREATE INDEX IF NOT EXISTS idx_sale_sync_status ON Sale(syncStatus);
CREATE INDEX IF NOT EXISTS idx_sale_invoice_nocase ON Sale(invoiceNo COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_khataledger_cust_ts ON KhataLedger(customerId, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_khataledger_ts ON KhataLedger(timestamp);
CREATE INDEX IF NOT EXISTS idx_khataledger_ts_dt ON KhataLedger(datetime(timestamp));
CREATE INDEX IF NOT EXISTS idx_khataledger_sale ON KhataLedger(sale_id);
CREATE INDEX IF NOT EXISTS idx_khataledger_sync ON KhataLedger(syncStatus);

CREATE INDEX IF NOT EXISTS idx_customer_balance ON Customer(balance);
CREATE INDEX IF NOT EXISTS idx_customer_mess ON Customer(mess_id);
CREATE INDEX IF NOT EXISTS idx_messmember_active ON MessMember(mess_id, is_active, customer_id);

CREATE INDEX IF NOT EXISTS idx_expense_type_created ON Expense(type, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_expense_created ON Expense(createdAt DESC);

CREATE INDEX IF NOT EXISTS idx_po_status_created ON PurchaseOrder(status, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_product_stock_thresh ON Product(stockQuantity, minThreshold);
CREATE INDEX IF NOT EXISTS idx_product_updated ON Product(updatedAt DESC);

CREATE INDEX IF NOT EXISTS idx_refund_created ON Refund(createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_shift_opened ON Shift(openedAt DESC);
CREATE INDEX IF NOT EXISTS idx_shift_status ON Shift(status, openedAt DESC);
CREATE INDEX IF NOT EXISTS idx_shiftsession_status_closed ON ShiftSession(status, closed_at DESC);

ANALYZE;
