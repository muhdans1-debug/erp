import db, { tursoCloudClient } from '../db.js';

console.log('🔄 Starting KhataLedger Subledger Type Normalization...');

// 1. Update local SQLite database
const res1 = await db.execute(`
  UPDATE KhataLedger 
  SET subledger_type = 'MESS_SHARE' 
  WHERE mess_id IS NOT NULL 
    AND mess_id != '' 
    AND (subledger_type IS NULL OR subledger_type != 'MESS_SHARE')
`);
console.log('✅ Local DB Mess Shares Normalized:', res1.rowsAffected ?? 0);

const res2 = await db.execute(`
  UPDATE KhataLedger 
  SET subledger_type = 'PERSONAL' 
  WHERE (mess_id IS NULL OR mess_id = '') 
    AND (subledger_type IS NULL OR subledger_type = 'MESS_SHARE')
    AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
    AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'CASH_ADVANCE')
`);
console.log('✅ Local DB Personal Entries Normalized:', res2.rowsAffected ?? 0);

// 2. Update Turso Cloud Database
if (tursoCloudClient) {
  try {
    const tRes1 = await tursoCloudClient.execute(`
      UPDATE KhataLedger 
      SET subledger_type = 'MESS_SHARE' 
      WHERE mess_id IS NOT NULL 
        AND mess_id != '' 
        AND (subledger_type IS NULL OR subledger_type != 'MESS_SHARE')
    `);
    console.log('☁️ Turso Cloud Mess Shares Normalized:', tRes1.rowsAffected ?? 0);

    const tRes2 = await tursoCloudClient.execute(`
      UPDATE KhataLedger 
      SET subledger_type = 'PERSONAL' 
      WHERE (mess_id IS NULL OR mess_id = '') 
        AND (subledger_type IS NULL OR subledger_type = 'MESS_SHARE')
        AND type NOT IN ('CARD_DEPOSIT', 'CARD_REFUND', 'CARD_DEPOSIT_REFUND')
        AND COALESCE(subledger_type, '') NOT IN ('DEPOSIT', 'CASH_ADVANCE')
    `);
    console.log('☁️ Turso Cloud Personal Entries Normalized:', tRes2.rowsAffected ?? 0);
  } catch (tErr) {
    console.warn('⚠️ Turso cloud normalization warning:', tErr.message);
  }
}

// 3. Verify counts
const verifyLocal = await db.execute(`
  SELECT 
    COUNT(CASE WHEN mess_id IS NOT NULL AND mess_id != '' AND subledger_type = 'MESS_SHARE' THEN 1 END) as valid_mess_shares,
    COUNT(CASE WHEN mess_id IS NOT NULL AND mess_id != '' AND subledger_type != 'MESS_SHARE' THEN 1 END) as invalid_mess_shares,
    COUNT(CASE WHEN (mess_id IS NULL OR mess_id = '') AND subledger_type = 'PERSONAL' THEN 1 END) as valid_personal,
    COUNT(CASE WHEN subledger_type = 'CASH_ADVANCE' THEN 1 END) as valid_cash_advances,
    COUNT(CASE WHEN subledger_type = 'DEPOSIT' THEN 1 END) as valid_deposits
  FROM KhataLedger
`);
console.log('📊 Verification Summary:');
console.table(verifyLocal.rows);

process.exit(0);
