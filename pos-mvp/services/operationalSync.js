// pos-mvp/services/operationalSync.js
/**
 * Bidirectional Diff-Based Sync for Operational Store Tables:
 * - Shift, ShiftSession, Expense, Refund, and WhatsAppMessageLog
 * Compares row state on both Local SQLite and Turso Cloud and writes only missing
 * or superseded rows so steady-state sync ticks incur zero redundant writes.
 */

const WA_STATUS_RANK = {
  READ: 4,
  DELIVERED: 3,
  FAILED: 2,
  SENT: 1
};

function normalizeVal(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  return val;
}

function rowsEqual(a, b, cols) {
  for (const col of cols) {
    const va = normalizeVal(a[col]);
    const vb = normalizeVal(b[col]);
    if (typeof va === 'number' || typeof vb === 'number') {
      if (Number(va ?? 0) !== Number(vb ?? 0) || (va === null) !== (vb === null)) {
        return false;
      }
    } else if (String(va ?? '') !== String(vb ?? '') || (va === null) !== (vb === null)) {
      return false;
    }
  }
  return true;
}

function shiftClosedScore(row, closedField, statusField) {
  let score = row[closedField] ? 2 : 0;
  if (String(row[statusField] || '').toUpperCase() === 'CLOSED') {
    score += 1;
  }
  return score;
}

function pickShiftWinner(localRow, cloudRow, closedField, statusField, cols) {
  if (rowsEqual(localRow, cloudRow, cols)) return 'EQUAL';
  const localScore = shiftClosedScore(localRow, closedField, statusField);
  const cloudScore = shiftClosedScore(cloudRow, closedField, statusField);
  if (localScore !== cloudScore) {
    return localScore > cloudScore ? 'LOCAL' : 'CLOUD';
  }
  return 'LOCAL';
}

function waPrecedenceTuple(row) {
  const rank = WA_STATUS_RANK[String(row.status || '').toUpperCase()] || 0;
  const tsScore = (row.readAt ? 4 : 0) + (row.deliveredAt ? 2 : 0) + (row.failedAt ? 1 : 0);
  const updatedMs = row.updatedAt ? Date.parse(row.updatedAt) || 0 : 0;
  return [rank, tsScore, updatedMs];
}

function pickWhatsAppWinner(localRow, cloudRow, cols) {
  if (rowsEqual(localRow, cloudRow, cols)) return 'EQUAL';
  const lt = waPrecedenceTuple(localRow);
  const ct = waPrecedenceTuple(cloudRow);
  for (let i = 0; i < lt.length; i++) {
    if (lt[i] !== ct[i]) {
      return lt[i] > ct[i] ? 'LOCAL' : 'CLOUD';
    }
  }
  return 'EQUAL';
}

export const OPERATIONAL_TABLE_SPECS = [
  {
    name: 'Shift',
    windowCol: 'openedAt',
    cols: [
      'id', 'tenantId', 'storeId', 'terminalId', 'employeeId', 'cashierName',
      'openingCash', 'closingCash', 'status', 'notes', 'openedAt', 'closedAt'
    ],
    pickWinner: (a, b, cols) => pickShiftWinner(a, b, 'closedAt', 'status', cols)
  },
  {
    name: 'ShiftSession',
    windowCol: 'opened_at',
    cols: [
      'id', 'tenantId', 'employee_id', 'opened_at', 'closed_at',
      'starting_cash', 'expected_cash', 'actual_cash', 'variance',
      'denominations', 'notes', 'status'
    ],
    pickWinner: (a, b, cols) => pickShiftWinner(a, b, 'closed_at', 'status', cols)
  },
  {
    name: 'Expense',
    windowCol: 'createdAt',
    cols: ['id', 'amount', 'category', 'description', 'type', 'vatPaid', 'recordedBy', 'createdAt'],
    pickWinner: (a, b, cols) => (rowsEqual(a, b, cols) ? 'EQUAL' : 'LOCAL')
  },
  {
    name: 'Refund',
    windowCol: 'createdAt',
    cols: [
      'id', 'tenantId', 'saleId', 'invoiceNo', 'refundedAmount',
      'reason', 'destination', 'itemsJson', 'processedBy', 'createdAt'
    ],
    pickWinner: () => 'EQUAL'
  },
  {
    name: 'WhatsAppMessageLog',
    windowCol: 'updatedAt',
    cols: [
      'id', 'tenantId', 'customerId', 'customerName', 'phone', 'messageType', 'status',
      'sentAt', 'deliveredAt', 'readAt', 'failedAt', 'errorMessage', 'pwaLink',
      'balanceSnapshot', 'createdAt', 'updatedAt'
    ],
    pickWinner: pickWhatsAppWinner
  }
];

function buildUpsertSql(tableName, cols) {
  const placeholders = cols.map(() => '?').join(', ');
  const updates = cols
    .filter((c) => c !== 'id')
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  return `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`;
}

async function upsertRow(targetDb, upsertSql, cols, row) {
  const args = cols.map((c) => normalizeVal(row[c]));
  await targetDb.execute({ sql: upsertSql, args });
}

export async function syncOperationalTable(localDb, cloudDb, spec, options = {}) {
  const lookbackDays = Number(options.lookbackDays || 0);
  const useWindow = lookbackDays > 0 && spec.windowCol;
  const whereClause = useWindow
    ? ` WHERE ${spec.windowCol} >= datetime('now', '-${Math.floor(lookbackDays)} days') OR ${spec.windowCol} IS NULL`
    : '';
  const selectSql = `SELECT ${spec.cols.join(', ')} FROM ${spec.name}${whereClause}`;
  const upsertSql = buildUpsertSql(spec.name, spec.cols);

  const [localRes, cloudRes] = await Promise.all([
    localDb.execute(selectSql),
    cloudDb.execute(selectSql)
  ]);

  const localMap = new Map();
  for (const r of localRes.rows || []) {
    if (r?.id) localMap.set(String(r.id), r);
  }

  const cloudMap = new Map();
  for (const r of cloudRes.rows || []) {
    if (r?.id) cloudMap.set(String(r.id), r);
  }

  let pushed = 0;
  let pulled = 0;
  let errors = 0;

  // Push missing or newer local rows up to Cloud
  for (const [id, localRow] of localMap.entries()) {
    const cloudRow = cloudMap.get(id);
    if (!cloudRow || spec.pickWinner(localRow, cloudRow, spec.cols) === 'LOCAL') {
      try {
        await upsertRow(cloudDb, upsertSql, spec.cols, localRow);
        pushed++;
      } catch {
        errors++;
      }
    }
  }

  // Pull missing or newer cloud rows down to Local
  for (const [id, cloudRow] of cloudMap.entries()) {
    const localRow = localMap.get(id);
    if (!localRow || spec.pickWinner(localRow, cloudRow, spec.cols) === 'CLOUD') {
      try {
        await upsertRow(localDb, upsertSql, spec.cols, cloudRow);
        pulled++;
      } catch {
        errors++;
      }
    }
  }

  return { table: spec.name, pushed, pulled, errors };
}

/**
 * Run bidirectional diff-sync across Shift, ShiftSession, Expense, Refund, and WhatsAppMessageLog.
 */
export async function syncOperationalTablesWithCloud(localDb, cloudDb, options = {}) {
  if (!localDb || !cloudDb) {
    return { skipped: true, results: [] };
  }

  const results = [];
  for (const spec of OPERATIONAL_TABLE_SPECS) {
    try {
      const stats = await syncOperationalTable(localDb, cloudDb, spec, options);
      results.push(stats);
    } catch (err) {
      results.push({ table: spec.name, pushed: 0, pulled: 0, errors: 1, errorMessage: err?.message });
    }
  }

  const summary = results.filter((r) => r.pushed > 0 || r.pulled > 0);
  if (summary.length > 0) {
    const detail = summary.map((r) => `${r.table}(+${r.pushed}↑/+${r.pulled}↓)`).join(', ');
    console.log(`☁️ [OperationalSync] Synced tables: ${detail}`);
  }

  return { skipped: false, results };
}
