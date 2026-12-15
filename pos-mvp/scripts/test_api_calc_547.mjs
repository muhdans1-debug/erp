import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const envPath = fs.existsSync('.env') ? '.env' : fs.existsSync('pos-mvp/.env') ? 'pos-mvp/.env' : path.resolve('../.env');
const envContent = fs.readFileSync(envPath, 'utf8');
let authToken = '';
let url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  if (line.startsWith('TURSO_DATABASE_URL=')) url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
}

const client = createClient({ url, authToken });

async function run() {
  const messId = 'mess_mwugsqlzkdm9';

  // Exactly replicate lines 1430-1475 in askar-edge-api/src/routes/khata.ts
  const memberRows = (await client.execute({
    sql: `SELECT c.id, c.name, c.phone, c.cpr, c.nfcCardId, c.balance 
          FROM MessMember mm 
          JOIN Customer c ON mm.customer_id = c.id 
          WHERE mm.mess_id = ? AND mm.is_active = 1`,
    args: [messId]
  })).rows;

  const totalRes = await client.execute({
    sql: `SELECT ROUND(COALESCE(SUM(amount), 0), 3) as total 
          FROM KhataLedger 
          WHERE mess_id = ?`,
    args: [messId]
  });
  const messTotalBalance = Number(totalRes.rows[0].total ?? 0);

  const memberMessBalances = new Map();
  const memberBalRes = await client.execute({
    sql: `SELECT customerId, ROUND(COALESCE(SUM(amount), 0), 3) as balance 
          FROM KhataLedger 
          WHERE mess_id = ? 
          GROUP BY customerId`,
    args: [messId]
  });
  for (const row of memberBalRes.rows) {
    memberMessBalances.set(row.customerId, Number(row.balance ?? 0));
  }

  const memberCount = Math.max(1, memberRows.length);
  const equalSplitShare = Number((messTotalBalance / memberCount).toFixed(3));

  console.log(`Mess Total Balance: BD ${messTotalBalance}`);
  console.log(`Active Member Count: ${memberCount}`);
  console.log(`Equal Split Share: BD ${equalSplitShare} (BD ${messTotalBalance} / ${memberCount} members)\n`);

  const members = memberRows.map((m) => {
    const messShare = memberMessBalances.get(m.id) ?? 0.0;
    const personalTotal = Number(m.balance ?? 0);
    return {
      id: m.id,
      name: m.name,
      equalSplitShare: equalSplitShare,
      messShare: Number(messShare.toFixed(3)),
      currentBalance: Number(messShare.toFixed(3)),
      personalTotalBalance: personalTotal,
      personalOnly: Number((personalTotal - messShare).toFixed(3))
    };
  });

  console.log('--- API CALCULATED MEMBERS FOR 547 MESS ---');
  console.table(members);

  // Now also check what happens when looking at UI:
  // In CustomerStatementPage.tsx:
  // memberEqShare = member.equalSplitShare (or messTotalBalance / memberCount)
  // cardBalance = member.currentBalance
  // diff = cardBalance - memberEqShare
  for (const m of members) {
    const memberEqShare = m.equalSplitShare;
    const cardBalance = m.currentBalance; // which is messShare
    const diff = Number((cardBalance - memberEqShare).toFixed(3));
    console.log(`\nUI Display for Member: ${m.name}`);
    console.log(`-> Equal Split Due: BD ${memberEqShare.toFixed(3)}`);
    console.log(`-> Card Spent:      BD ${cardBalance.toFixed(3)} (COMMUNAL SHARE)`);
    console.log(`-> Total on Card:   BD ${m.personalTotalBalance.toFixed(3)} (COMMUNAL + PERSONAL)`);
    console.log(`-> Difference:      BD ${diff.toFixed(3)}`);
  }
}

run().catch(console.error);
