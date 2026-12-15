import { db, tursoCloudClient } from '../pos-mvp/db.js';

async function main() {
  const localRes = await db.execute("PRAGMA table_info(KhataSettlementClaim)");
  console.log('Local SQLite KhataSettlementClaim columns:', localRes.rows.map(r => r.name));

  if (tursoCloudClient) {
    try {
      const cloudRes = await tursoCloudClient.execute("PRAGMA table_info(KhataSettlementClaim)");
      console.log('Turso Cloud KhataSettlementClaim columns:', cloudRes.rows.map(r => r.name));
    } catch (e) {
      console.log('Turso Cloud error:', e.message);
    }
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
