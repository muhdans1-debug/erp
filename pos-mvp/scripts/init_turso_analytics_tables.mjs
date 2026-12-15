// pos-mvp/scripts/init_turso_analytics_tables.mjs
import { tursoCloudClient } from '../db.js';

async function init() {
  if (!tursoCloudClient) {
    console.error('No tursoCloudClient active');
    process.exit(1);
  }

  console.log('Ensuring SystemHourlyHealth on Turso Cloud...');
  await tursoCloudClient.execute(`
    CREATE TABLE IF NOT EXISTS SystemHourlyHealth (
      id TEXT PRIMARY KEY,
      hourTimestamp DATETIME NOT NULL,
      hourLabel TEXT NOT NULL,
      totalTransactions INTEGER DEFAULT 0,
      totalScans INTEGER DEFAULT 0,
      totalItemsRung INTEGER DEFAULT 0,
      totalSalesBhd REAL DEFAULT 0.0,
      p50LatencyMs REAL DEFAULT 0.0,
      p95LatencyMs REAL DEFAULT 0.0,
      p99LatencyMs REAL DEFAULT 0.0,
      avgSqliteLockMs REAL DEFAULT 0.0,
      maxSqliteLockMs REAL DEFAULT 0.0,
      walSizeKb REAL DEFAULT 0.0,
      cloudSyncLatencyMs REAL DEFAULT 0.0,
      errorCount INTEGER DEFAULT 0,
      downtimeSeconds INTEGER DEFAULT 0,
      uptimePercentage REAL DEFAULT 100.0,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  console.log('Ensuring SystemDowntimeIncident on Turso Cloud...');
  await tursoCloudClient.execute(`
    CREATE TABLE IF NOT EXISTS SystemDowntimeIncident (
      id TEXT PRIMARY KEY,
      startTime DATETIME NOT NULL,
      endTime DATETIME,
      durationSeconds INTEGER,
      component TEXT NOT NULL,
      severity TEXT NOT NULL,
      triggerSource TEXT NOT NULL,
      rootCauseReason TEXT NOT NULL,
      technicalDetails TEXT,
      autoHealed INTEGER DEFAULT 1,
      recoveryAction TEXT,
      salesImpactSummary TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  console.log('✅ Successfully created analytics tables on Turso Cloud!');
}

init().catch(err => {
  console.error('Migration error:', err);
  process.exit(1);
});
