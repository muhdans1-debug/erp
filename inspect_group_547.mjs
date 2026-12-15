import Database from 'better-sqlite3';
import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

// Check local pos.db
console.log('--- LOCAL SQLITE CHECK ---');
try {
  const db = new Database('./pos-mvp/pos.db');
  const localGroups = db.prepare(`SELECT * FROM MessGroups WHERE id LIKE '%547%' OR name LIKE '%547%'`).all();
  console.log('Local MessGroups matching 547:', localGroups);

  const allGroups = db.prepare(`SELECT * FROM MessGroups`).all();
  console.log('All local MessGroups:', allGroups);

  const localCustomers = db.prepare(`SELECT id, name, phone, balance, mess_id FROM Customers WHERE id LIKE '%547%' OR name LIKE '%547%' OR phone LIKE '%547%' OR mess_id LIKE '%547%'`).all();
  console.log('Local Customers matching 547:', localCustomers);
} catch (e) {
  console.log('Local SQLite error:', e.message);
}

// Check Turso
console.log('\n--- TURSO CHECK ---');
const envContent = fs.readFileSync('pos-mvp/.env', 'utf8');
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

async function runTurso() {
  const tables = await client.execute("SELECT name FROM sqlite_master WHERE type='table'");
  console.log('Turso tables:', tables.rows.map(r => r.name));

  try {
    const tursoGroups = await client.execute("SELECT * FROM MessGroups WHERE id LIKE '%547%' OR name LIKE '%547%'");
    console.log('Turso MessGroups matching 547:', tursoGroups.rows);
  } catch (e) {
    console.log('Turso MessGroups query err:', e.message);
  }

  try {
    const allTGroups = await client.execute("SELECT * FROM MessGroups");
    console.log('All Turso MessGroups:', allTGroups.rows);
  } catch (e) {
    console.log('All Turso MessGroups err:', e.message);
  }

  try {
    const tursoCust = await client.execute("SELECT id, name, phone, balance, mess_id FROM Customers WHERE id LIKE '%547%' OR name LIKE '%547%' OR phone LIKE '%547%' OR mess_id LIKE '%547%'");
    console.log('Turso Customers matching 547:', tursoCust.rows);
  } catch (e) {
    // try Customer singular
    try {
      const tursoCust2 = await client.execute("SELECT id, name, phone, balance, mess_id FROM Customer WHERE id LIKE '%547%' OR name LIKE '%547%' OR phone LIKE '%547%' OR mess_id LIKE '%547%'");
      console.log('Turso Customer (singular) matching 547:', tursoCust2.rows);
    } catch (e2) {
      console.log('Turso Customer query err:', e2.message);
    }
  }
}

runTurso().catch(console.error);
