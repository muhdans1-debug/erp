import { createClient } from '@libsql/client';
import fs from 'fs';
import path from 'path';

const dbs = [
  'local.db',
  '../local.db',
  '../sunmi_check.db',
  '../test_clean.db',
  '../test_replica.db',
  '../sunmi_grabbed_db/askar_internal_device_primary.db',
  '../sunmi_grabbed_db/sunmi_offline.db'
];

async function main() {
  for (const f of dbs) {
    if (!fs.existsSync(f)) continue;
    try {
      const fullPath = path.resolve(f);
      const c = createClient({ url: `file:${fullPath.replace(/\\/g, '/')}` });
      const tables = await c.execute("SELECT name FROM sqlite_master WHERE type='table'");
      for (const t of tables.rows) {
        try {
          const rows = await c.execute(`SELECT * FROM "${t.name}"`);
          for (const r of rows.rows) {
            const str = JSON.stringify(r).toLowerCase();
            if (str.includes('esa') || str.includes('essa') || str.includes('issa') || str.includes('eisa')) {
              console.log(`FOUND in ${f} -> Table [${t.name}]:`, r);
            }
          }
        } catch (e) {
          // table query error
        }
      }
    } catch (e) {
      console.log(`Error on ${f}:`, e.message);
    }
  }
}

main();
