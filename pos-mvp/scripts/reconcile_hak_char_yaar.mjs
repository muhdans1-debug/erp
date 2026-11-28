import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
const authToken = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTM5MDgyNDAsImlkIjoiMDFhMTg0YjgtMjIwMS03YzJhLThlY2EtZDVkNDcyZjkxZGRlIiwia2lkIjoiQ0cxaFB3c3d5VWgwUlE5dzNZRDZRRmxuYk9rWUNCYklfVWJkSEhXS1hNNCIsInJpZCI6Ijk3MzEwYzA5LTMxYjUtNDNkNi1hY2ViLWNmYWY1MTIzZDRkNSJ9.U5P8GYK31KnUbgtrdvNKwau-ARB17g-Zk3PFBkz_Olu3DV5QQaFFTwbylLPV_LZMDwzwwJr-2lOelcD3IWyjAg';

const client = createClient({ url, authToken });

async function reconcileHakCharYaar() {
  console.log("================================================================================");
  console.log("🛠️ RECONCILING HAK CHAR YAAR (mess_mwzdsdtee54s) IN TURSO");
  console.log("================================================================================\n");

  const messId = 'mess_mwzdsdtee54s';
  const kaleemId = '567b3a2f-5beb-4766-bf61-7d237efa830d';
  const salamanId = 'f8dd6c6f-fa2c-4734-b3d0-d2618639b92c';

  // Step 1: Backup current rows
  const preCheck = await client.execute({
    sql: `SELECT * FROM KhataLedger 
          WHERE mess_id = ? OR customerId IN (?, ?) OR LOWER(reference) LIKE '%hak%'
          ORDER BY created_at ASC`,
    args: [messId, kaleemId, salamanId]
  });
  console.log(`Pre-reconciliation rows found: ${preCheck.rows.length}`);
  fs.writeFileSync('./pos-mvp/scripts/hak_char_yaar_pre_backup.json', JSON.stringify(preCheck.rows, null, 2));

  // Target row IDs
  const legitimateKaleem = 'OB-MESS-mwzdvz95-yxy8s-0';
  const legitimateSalaman = 'OB-MESS-mwzdvz9g-q444v-1';
  const duplicateKaleem = 'OB-MESS-mwzdwv0e-miikk-0';
  const duplicateSalaman = 'OB-MESS-mwzdwv0l-ls5u4-1';
  const voidReversals = [
    'tx_void_1795863856737_3ew62',
    'tx_void_1795863890910_moymt',
    'tx_void_1795866823755_pv340'
  ];

  console.log("\n--- Executing Atomic Reconciliation Batch in Turso ---");

  const batch = [
    // 1. Restore the legitimate 1st opening balance for Muhammed Kaleem
    {
      sql: `UPDATE KhataLedger 
            SET type = 'OPENING_BALANCE',
                reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
                subledger_type = 'MESS_SHARE',
                mess_id = ?,
                running_balance = 48.773,
                syncStatus = 'SYNCED'
            WHERE id = ?`,
      args: [messId, legitimateKaleem]
    },
    // 2. Ensure the legitimate 1st opening balance for Malik Salaman
    {
      sql: `UPDATE KhataLedger 
            SET type = 'OPENING_BALANCE',
                reference = 'Mess Previous Balance: HAK CHAR YAAR (2 members) - Physical Book Migration',
                subledger_type = 'MESS_SHARE',
                mess_id = ?,
                running_balance = 48.222,
                syncStatus = 'SYNCED'
            WHERE id = ?`,
      args: [messId, legitimateSalaman]
    },
    // 3. Remove the duplicate 2nd migration rows
    {
      sql: `DELETE FROM KhataLedger WHERE id IN (?, ?)`,
      args: [duplicateKaleem, duplicateSalaman]
    },
    // 4. Remove the orphan void reversal rows
    {
      sql: `DELETE FROM KhataLedger WHERE id IN (?, ?, ?)`,
      args: voidReversals
    },
    // 5. Recalculate total balance for Muhammed Kaleem
    {
      sql: `UPDATE Customer 
            SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [kaleemId, kaleemId]
    },
    // 6. Recalculate total balance for Malik Salaman
    {
      sql: `UPDATE Customer 
            SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                updatedAt = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [salamanId, salamanId]
    }
  ];

  await client.batch(batch, 'write');
  console.log("✅ Batch committed successfully!");

  // Step 2: Verify post-reconciliation state in Turso
  console.log("\n--- Verification: Checking Ledgers & Balances in Turso ---");
  const postLedger = await client.execute({
    sql: `SELECT id, customerId, amount, type, reference, subledger_type, mess_id, created_at 
          FROM KhataLedger 
          WHERE customerId IN (?, ?)
          ORDER BY created_at ASC`,
    args: [kaleemId, salamanId]
  });
  console.log("\nFinal KhataLedger for members:");
  console.table(postLedger.rows);

  const postCusts = await client.execute({
    sql: `SELECT id, name, balance,
                 (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = c.id AND subledger_type = 'MESS_SHARE') as messShare,
                 (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = c.id AND (subledger_type != 'MESS_SHARE' OR subledger_type IS NULL)) as personalBalance
          FROM Customer c 
          WHERE id IN (?, ?)`,
    args: [kaleemId, salamanId]
  });
  console.log("\nFinal Customer Breakdown:");
  console.table(postCusts.rows);

  // Step 3: Verify Edge API view
  console.log("\n--- Verification: Edge API /api/nfc/mess-groups View ---");
  const edgeRes = await fetch("https://askar-edge-api.layali-askar-pos.workers.dev/api/nfc/mess-groups", {
    headers: { "x-pos-client": "store-pos" }
  });
  const edgeJson = await edgeRes.json();
  const hak = (edgeJson.messGroups || []).find(g => g.id === messId);
  console.log("Live Edge API Mess Group:", JSON.stringify({
    id: hak?.id,
    name: hak?.name || hak?.group_name,
    totalBalance: hak?.totalBalance,
    equalSplitShare: hak?.equalSplitShare,
    members: hak?.members
  }, null, 2));

  console.log("\n================================================================================");
  console.log("🏁 RECONCILIATION COMPLETED SUCCESSFULLY!");
  console.log("================================================================================\n");
}

reconcileHakCharYaar().catch(console.error);
