import db from '../db.js';

async function checkOfflineQueue() {
  try {
    const res = await db.execute("SELECT * FROM offline_khata_settlements");
    console.log("offline_khata_settlements rows in db:", res.rows);
  } catch (e) {
    console.log("No offline_khata_settlements in local.db (it is in Capacitor SQLite on device or localStorage):", e.message);
  }
}
checkOfflineQueue();
