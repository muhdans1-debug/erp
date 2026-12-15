import bcrypt from 'bcrypt';
import { db } from '../db.js';

async function migrateEmployeePins() {
  console.log('--- Migrating Employee PINs to Secure Bcrypt Hashes ---');
  try {
    const res = await db.execute('SELECT id, name, role, is_active, pin_code FROM Employee');
    const employees = res.rows || [];

    for (const emp of employees) {
      const currentPin = String(emp.pin_code || '').trim();
      if (!currentPin) {
        console.warn(`[WARN] Employee ${emp.name} (${emp.id}) has no PIN set.`);
        continue;
      }

      // Check if already hashed with bcrypt ($2a$ or $2b$)
      if (currentPin.startsWith('$2a$') || currentPin.startsWith('$2b$')) {
        console.log(`[OK] Employee ${emp.name} (${emp.id}) is already securely hashed.`);
        continue;
      }

      // Plaintext PIN detected -> Hash it
      const saltRounds = 10;
      const hashedPin = await bcrypt.hash(currentPin, saltRounds);

      await db.execute({
        sql: 'UPDATE Employee SET pin_code = ? WHERE id = ?',
        args: [hashedPin, emp.id]
      });

      console.log(`[MIGRATED] Employee ${emp.name} (${emp.id}, role: ${emp.role}) PIN has been hashed with bcrypt.`);
    }

    console.log('--- Migration Completed Successfully ---');
  } catch (err) {
    console.error('[ERROR] Failed to migrate employee PINs:', err.message);
  }
}

migrateEmployeePins().then(() => process.exit(0));
