const fs = require('fs');
const path = require('path');

// Check old_khata_preview.json
const jsonPath = 'pos-mvp/scripts/old_khata_preview.json';
if (fs.existsSync(jsonPath)) {
  const content = fs.readFileSync(jsonPath, 'utf8');
  if (content.toLowerCase().includes('esa')) {
    console.log('Found esa in old_khata_preview.json!');
  }
}

// Search all sqlite files
let Database;
try {
  Database = require('better-sqlite3');
} catch (e) {
  console.log('No better-sqlite3 at root');
}

if (Database) {
  const dbs = [
    'local.db',
    'pos-mvp/local.db',
    'pos-mvp/f100_clean.db',
    'sunmi_check.db',
    'test_clean.db',
    'test_replica.db',
    'sunmi_grabbed_db/askar_internal_device_primary.db',
    'sunmi_grabbed_db/askar_offline_raw.db',
    'sunmi_grabbed_db/sunmi_check.db',
    'sunmi_grabbed_db/sunmi_offline.db'
  ];

  for (const dbFile of dbs) {
    if (!fs.existsSync(dbFile)) continue;
    try {
      const db = new Database(dbFile, { readonly: true });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      for (const t of tables) {
        try {
          const rows = db.prepare("SELECT * FROM " + t.name).all();
          for (const r of rows) {
            const str = JSON.stringify(r).toLowerCase();
            if (str.includes('esa') || str.includes('essa') || str.includes('eisa') || str.includes('issa') || str.includes('isa')) {
              console.log('MATCH in', dbFile, 'table', t.name, ':', r);
            }
          }
        } catch (err) {}
      }
      db.close();
    } catch (e) {
      // ignore
    }
  }
}
