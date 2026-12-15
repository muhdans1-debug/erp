-- Persisted Cryptographic Hash Chain on KhataLedger (100% Additive & Zero-Downtime Safe)
ALTER TABLE KhataLedger ADD COLUMN chainSeq INTEGER;
ALTER TABLE KhataLedger ADD COLUMN prevHash TEXT;
ALTER TABLE KhataLedger ADD COLUMN rowHash TEXT;

CREATE INDEX IF NOT EXISTS idx_khata_ledger_chain_seq ON KhataLedger(chainSeq);
