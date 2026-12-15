import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const envPath = fs.existsSync('.env') ? '.env' : fs.existsSync('pos-mvp/.env') ? 'pos-mvp/.env' : path.resolve('../.env');
const envContent = fs.readFileSync(envPath, 'utf8');
let authToken = '';
let url = 'libsql://askar-pos-primary-muhdans1.aws-ap-south-1.turso.io';
for (const line of envContent.split('\n')) {
  if (line.startsWith('TURSO_AUTH_TOKEN=')) {
    authToken = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  }
  if (line.startsWith('TURSO_DATABASE_URL=')) {
    url = line.split('=')[1].trim().replace(/^['"]|['"]$/g, '');
  }
}

const client = createClient({ url, authToken });

async function run() {
  const tables = await client.execute("SELECT name FROM sqlite_master WHERE type='table'");
  console.log('Tables in Turso:', tables.rows.map(r => r.name));

  for (const t of tables.rows) {
    const name = t.name;
    const cols = await client.execute(`PRAGMA table_info(${name})`);
    console.log(`\nTable ${name} columns:`, cols.rows.map(c => c.name));
  }
}

run().catch(console.error);
