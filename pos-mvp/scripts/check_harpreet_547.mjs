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

async function check() {
  const messId = 'mess_mwugsqlzkdm9';
  const harpreetId = 'deea3c6f-ffa9-4e68-b843-c52a36e7c145';

  const mm = await client.execute({
    sql: 'SELECT * FROM MessMember WHERE mess_id = ? AND customer_id = ?',
    args: [messId, harpreetId]
  });
  console.log('Harpreet in MessMember for 547 MESS:', mm.rows);

  const allHarpreetMm = await client.execute({
    sql: 'SELECT * FROM MessMember WHERE customer_id = ?',
    args: [harpreetId]
  });
  console.log('Harpreet in ANY MessMember:', allHarpreetMm.rows);

  const harpreetCust = await client.execute({
    sql: 'SELECT id, name, balance, mess_id FROM Customer WHERE id = ?',
    args: [harpreetId]
  });
  console.log('Harpreet Customer row:', harpreetCust.rows[0]);

  const harpreetLedger547 = await client.execute({
    sql: 'SELECT * FROM KhataLedger WHERE customerId = ? AND mess_id = ?',
    args: [harpreetId, messId]
  });
  console.log('Harpreet Ledgers for 547 MESS:', harpreetLedger547.rows);
}

check().catch(console.error);
