// ====================================================================
// ASKAR SUPERMARKET ERP - NFC HARDWARE & CARD RESOLUTION SERVICE
// Normalizes and validates NFC UIDs, physical cards, and digital passes
// ====================================================================

import { db } from '../../db.js';

export const NfcService = {
  /**
   * Normalize an NFC tag UID string into standard uppercase without colons or spaces
   */
  normalizeTagUid: (rawUid) => {
    if (!rawUid || typeof rawUid !== 'string') return '';
    let clean = rawUid.trim();

    // Strip URL or QR prefix
    if (clean.includes('/tab/')) {
      clean = clean.split('/tab/')[1].split('?')[0].split('/')[0];
    } else if (clean.toUpperCase().startsWith('KHATA:')) {
      clean = clean.slice(6).trim();
    }
    clean = clean.replace(/^#+|#+$/g, '');
    return clean.toUpperCase();
  },

  /**
   * Strip colons and separators for flexible matching
   */
  stripSeparators: (normalizedUid) => {
    return (normalizedUid || '').replace(/[:\-\s]/g, '');
  },

  /**
   * Resolve an NFC UID to a Customer or Mess record in LibSQL
   */
  resolveCardOwner: async (rawUid, executor = db) => {
    const cleanUid = NfcService.normalizeTagUid(rawUid);
    const cleanNoColon = NfcService.stripSeparators(cleanUid);

    if (cleanNoColon.length < 4) return null;

    // 1. Direct Customer lookup
    const custRes = await executor.execute({
      sql: `SELECT id, name, phone, balance, cardUid, mess_id, is_active
            FROM Customer
            WHERE UPPER(cardUid) = ? 
               OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
               OR id = ? OR phone = ?
            LIMIT 1`,
      args: [cleanUid, cleanNoColon, cleanUid, cleanUid]
    });

    if (custRes.rows && custRes.rows.length > 0) {
      return { type: 'CUSTOMER', entity: custRes.rows[0] };
    }

    // 2. NFC Card Registry lookup
    try {
      const cardRes = await executor.execute({
        sql: `SELECT tag_id, card_type, customer_id, mess_id 
              FROM NfcCard 
              WHERE UPPER(tag_id) = ? 
                 OR REPLACE(UPPER(tag_id), ':', '') = ?
              LIMIT 1`,
        args: [cleanUid, cleanNoColon]
      });

      if (cardRes.rows && cardRes.rows.length > 0) {
        const card = cardRes.rows[0];
        if (card.customer_id) {
          const c = await executor.execute({
            sql: `SELECT id, name, phone, balance, cardUid, mess_id, is_active FROM Customer WHERE id = ? LIMIT 1`,
            args: [card.customer_id]
          });
          if (c.rows?.[0]) return { type: 'CUSTOMER', entity: c.rows[0], card };
        }
        if (card.mess_id) {
          const m = await executor.execute({
            sql: `SELECT id, group_name FROM MessGroup WHERE id = ? LIMIT 1`,
            args: [card.mess_id]
          });
          if (m.rows?.[0]) return { type: 'MESS', entity: m.rows[0], card };
        }
      }
    } catch (_) {}

    return null;
  }
};
