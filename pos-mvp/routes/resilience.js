// pos-mvp/routes/resilience.js
/**
 * Resilience & Chaos Harbor API Routes
 * - Flight-Recorder Ring Buffer Inspection & .crashpack download
 * - Automated Chaos & Fault-Injection Arming / Disarming
 * - Shadow Ledger Cryptographic Hash-Chain & Turso Parity
 */

import { flightRecorder } from '../services/flightRecorder.js';
import { chaosEngine } from '../services/chaosEngine.js';
import { ShadowLedger } from '../services/shadowLedger.js';
import { congestionGovernor } from '../services/congestionGovernor.js';
import { TimeTravelService } from '../services/timeTravel.js';
import { hardwareSentinel } from '../services/hardwareSentinel.js';
import { percentileTracker } from '../services/percentileTracker.js';
import { HotBackupService } from '../services/hotBackup.js';
import { getOffDeviceBackupStatus } from '../services/offDeviceBackup.js';
import { KhataScorerService } from '../services/khataScorer.js';
import { ShrinkageRadarService } from '../services/shrinkageRadar.js';
import { recordTerminalActions, queryTerminalActions } from '../services/terminalTelemetryService.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { l1ProductCache } from '../services/l1ProductCache.js';
import { db, tursoCloudClient } from '../db.js';
import { verifyManagerPin, managerAuth } from '../middleware/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOGS_DIR = path.resolve(__dirname, '../logs');

const PRIMARY_LOG_FILES = ['watchdog.log', 'server.log', 'reconciler.log', 'alerts.log'];
const ALLOWED_LOG_FILES = {
  'watchdog.log': 'watchdog.log',
  'watchdog.log.1': 'watchdog.log.1',
  'server.log': 'server.log',
  'server.log.1': 'server.log.1',
  'reconciler.log': 'reconciler.log',
  'reconciler.log.1': 'reconciler.log.1',
  'alerts.log': 'alerts.log',
  'alerts.log.1': 'alerts.log.1'
};

async function readLogTail(filePath, maxLines) {
  const stat = await fs.promises.stat(filePath);
  const maxBytes = 512 * 1024;
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;

  let text = '';
  if (length > 0) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      text = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  let lines = text.split(/\r?\n/);
  if (start > 0 && lines.length > 1) {
    lines = lines.slice(1);
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const tailLines = lines.slice(-maxLines);
  return {
    sizeBytes: stat.size,
    updatedAt: stat.mtime.toISOString(),
    truncatedByBytes: start > 0,
    lines: tailLines
  };
}

async function listAvailableLogs() {
  const results = [];
  for (const name of Object.keys(ALLOWED_LOG_FILES)) {
    const isPrimary = PRIMARY_LOG_FILES.includes(name);
    const fullPath = path.join(LOGS_DIR, name);
    try {
      const stat = await fs.promises.stat(fullPath);
      results.push({
        name,
        exists: true,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString()
      });
    } catch {
      if (isPrimary) {
        results.push({
          name,
          exists: false,
          sizeBytes: 0,
          updatedAt: null
        });
      }
    }
  }
  return results;
}

export default async function resilienceRoutes(fastify, options) {
  // 1. Flight Recorder - Recent Events (Public or Manager Protected)
  fastify.get('/api/flight-recorder/events', async (request, reply) => {
    const limit = Math.min(parseInt(request.query.limit || '100', 10), 500);
    const category = request.query.category || null;
    const events = flightRecorder.getRecentEvents(limit, category);

    return {
      success: true,
      count: events.length,
      totalEventsRecorded: flightRecorder.count,
      events
    };
  });

  // 2. Flight Recorder - Export Crashpack (.json download)
  fastify.get('/api/flight-recorder/export', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const crashpack = flightRecorder.generateCrashpack({
        triggeredBy: 'MANAGER_DOWNLOAD',
        requestedAt: new Date().toISOString()
      });

      reply.header('Content-Type', 'application/json');
      reply.header('Content-Disposition', `attachment; filename="${crashpack.fileName}"`);
      return reply.send(crashpack);
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 3. Chaos Engine - Get Status
  fastify.get('/api/chaos/status', async (request, reply) => {
    return {
      success: true,
      ...chaosEngine.getStatus()
    };
  });

  // 4. Chaos Engine - Arm Fault Scenario
  fastify.post('/api/chaos/arm', { preHandler: managerAuth }, async (request, reply) => {
    const { scenario, durationSec } = request.body || {};
    if (!scenario) {
      return reply.status(400).send({ success: false, error: 'Scenario key is required' });
    }

    try {
      const status = chaosEngine.armScenario(scenario, durationSec || 30, 'Manager Dashboard');
      return reply.send({
        success: true,
        message: `Chaos scenario '${scenario}' armed for ${status.remainingSeconds}s with 60s auto-disarm safety limit.`,
        ...status
      });
    } catch (err) {
      return reply.status(400).send({ success: false, error: err.message });
    }
  });

  // 5. Chaos Engine - Emergency Disarm
  fastify.post('/api/chaos/disarm', { preHandler: managerAuth }, async (request, reply) => {
    const result = chaosEngine.disarm('MANUAL_MANAGER_DISARM');
    return reply.send({
      success: true,
      message: 'All chaos scenarios disarmed. System operating under normal parameters.',
      ...result
    });
  });

  // 6. Shadow Ledger - Local Hash-Chain Verification
  fastify.get('/api/shadow-ledger/integrity', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const report = await ShadowLedger.verifyLocalChain(db);
      return reply.send({
        success: true,
        ...report
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 7. Shadow Ledger - Turso Parity Check
  fastify.get('/api/shadow-ledger/parity', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const parity = await ShadowLedger.verifyParityWithTurso(db, tursoCloudClient);
      return reply.send({
        success: true,
        ...parity
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 8. Shadow Ledger - Auto-Heal Replication Gaps
  fastify.post('/api/shadow-ledger/heal', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const healResult = await ShadowLedger.healReplicationGaps(db, tursoCloudClient);
      return reply.send(healResult);
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9. Store-Traffic Congestion Governor Status
  fastify.get('/api/engine/governor-status', async (request, reply) => {
    return {
      success: true,
      timestamp: new Date().toISOString(),
      governor: congestionGovernor.getStatus()
    };
  });

  // 10. Time-Travel Mutation Snapshots
  fastify.get('/api/time-travel/snapshots', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const limit = parseInt(request.query.limit || '50', 10);
      const entityType = request.query.entityType || null;
      const snapshots = await TimeTravelService.getRecentSnapshots(limit, entityType);
      return reply.send({
        success: true,
        count: snapshots.length,
        snapshots
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 11. Time-Travel Surgical Rollback
  fastify.post('/api/time-travel/rollback/:snapshotId', { preHandler: managerAuth }, async (request, reply) => {
    const { snapshotId } = request.params;
    const pin = request.headers['x-manager-pin'] || request.manager?.id || 'system';
    try {
      const result = await TimeTravelService.rollbackSnapshot(snapshotId, pin);
      return reply.send(result);
    } catch (err) {
      return reply.status(400).send({ success: false, error: err.message });
    }
  });

  // 12. Hardware Sentinel & NBR VAT Clock Drift
  fastify.get('/api/hardware/sentinel-status', async (request, reply) => {
    try {
      // Opportunistically reap zombie websockets during status poll
      hardwareSentinel.reapZombieSockets(fastify.websocketServer);
      // Check clock skew if turso is initialized
      await hardwareSentinel.checkClockSkew(tursoCloudClient);

      return reply.send({
        success: true,
        timestamp: new Date().toISOString(),
        sentinel: hardwareSentinel.getStatus()
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 13. Latency Percentiles (p50 / p95 / p99)
  fastify.get('/api/telemetry/percentiles', async () => {
    return {
      success: true,
      ...percentileTracker.getAllMetrics()
    };
  });

  // 13b. Persistent Terminal Click & Cashier Action Blackbox Audit
  fastify.post('/api/telemetry/actions', async (request, reply) => {
    try {
      const body = request.body || {};
      const events = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : [body]);
      const result = await recordTerminalActions(events);
      return result;
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to record terminal actions' });
    }
  });

  fastify.get('/api/telemetry/actions', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const actions = await queryTerminalActions(request.query || {});
      return {
        success: true,
        count: actions.length,
        actions
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err?.message || 'Failed to query terminal actions' });
    }
  });

  // 14. Hot SQLite Snapshots (VACUUM INTO)
  fastify.get('/api/system/backup/list', { preHandler: managerAuth }, async () => {
    const snapshots = HotBackupService.listSnapshots();
    return {
      success: true,
      count: snapshots.length,
      snapshots
    };
  });

  fastify.post('/api/system/backup/create', { preHandler: managerAuth }, async (request, reply) => {
    const trigger = request.body?.trigger || 'MANUAL_DASHBOARD';
    const result = await HotBackupService.createHotSnapshot(trigger);
    return reply.status(result.success ? 200 : 500).send(result);
  });

  fastify.get('/api/system/backup/status', { preHandler: managerAuth }, async () => {
    const hotSnapshots = HotBackupService.listSnapshots();
    const offDevice = getOffDeviceBackupStatus();
    return {
      success: true,
      hotSnapshots: {
        count: hotSnapshots.length,
        latest: hotSnapshots[0] || null
      },
      offDevice
    };
  });

  // 15. Behavior-Based Khata Credit Scores (0-100 Algorithm)
  fastify.get('/api/khata/credit-scores', { preHandler: managerAuth }, async (request, reply) => {
    const result = await KhataScorerService.calculateScores();
    return reply.status(result.success ? 200 : 500).send(result);
  });

  fastify.get('/api/khata/credit-score/:customerId', { preHandler: managerAuth }, async (request, reply) => {
    const { customerId } = request.params;
    const result = await KhataScorerService.calculateScores(customerId);
    return reply.status(result.success ? 200 : 500).send(result);
  });

  // 16. Ranked Shrinkage & Cashier Discrepancy Radar
  fastify.get('/api/reports/shrinkage-radar', { preHandler: managerAuth }, async (request, reply) => {
    const hours = parseInt(request.query?.hours || '24', 10);
    const result = await ShrinkageRadarService.getRadarReport(hours);
    return reply.status(result.success ? 200 : 500).send(result);
  });

  // 17. L1 Product Cache Stats & Manual Warmup
  fastify.get('/api/l1-cache/stats', async () => {
    return {
      success: true,
      timestamp: new Date().toISOString(),
      cache: l1ProductCache.getStats()
    };
  });

  fastify.post('/api/l1-cache/warmup', { preHandler: managerAuth }, async () => {
    const res = await l1ProductCache.warmUp();
    return res;
  });

  // 18. Remote System Log Viewer (Manager-PIN protected, strictly whitelisted filenames)
  fastify.get('/api/system/logs', { preHandler: managerAuth }, async (request, reply) => {
    const requestedFile = String(request.query?.file || 'watchdog.log').trim();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_LOG_FILES, requestedFile)) {
      return reply.status(400).send({
        success: false,
        error: 'Invalid log file name',
        allowedFiles: Object.keys(ALLOWED_LOG_FILES)
      });
    }

    const parsedLines = parseInt(request.query?.lines ?? '100', 10);
    const maxLines = Number.isFinite(parsedLines)
      ? Math.min(Math.max(1, parsedLines), 1000)
      : 100;

    const safeFile = ALLOWED_LOG_FILES[requestedFile];
    const targetPath = path.resolve(LOGS_DIR, safeFile);
    if (!targetPath.startsWith(LOGS_DIR + path.sep)) {
      return reply.status(400).send({
        success: false,
        error: 'Invalid log path'
      });
    }

    const availableFiles = await listAvailableLogs();

    try {
      const result = await readLogTail(targetPath, maxLines);
      return {
        success: true,
        file: safeFile,
        exists: true,
        linesRequested: maxLines,
        lineCount: result.lines.length,
        sizeBytes: result.sizeBytes,
        updatedAt: result.updatedAt,
        truncatedByBytes: result.truncatedByBytes,
        lines: result.lines,
        availableFiles
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return {
          success: true,
          file: safeFile,
          exists: false,
          linesRequested: maxLines,
          lineCount: 0,
          sizeBytes: 0,
          updatedAt: null,
          truncatedByBytes: false,
          lines: [],
          availableFiles
        };
      }
      return reply.status(500).send({
        success: false,
        error: err?.message || 'Failed to read log file'
      });
    }
  });
}
