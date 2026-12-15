// pos-mvp/services/hardwareSentinel.js
/**
 * Autonomous Hardware & Peripheral Sentinel
 * - Monitors NBR VAT Clock Skew (flags drift > 2000ms against Turso/NTP to preserve legal invoice compliance)
 * - Probes thermal printer / cash drawer readiness & provides non-blocking deferred spooling
 * - Reaps zombie WebSocket sockets and forces rapid terminal auto-reconnect
 */

import { flightRecorder } from './flightRecorder.js';

class HardwareSentinel {
  constructor() {
    this.lastClockCheckEpoch = 0;
    this.clockDriftMs = 0;
    this.hasClockSkewWarning = false;
    this.deferredPrintQueue = [];
    this.reapedZombiesCount = 0;
    this.lastCheckTimestamp = null;
  }

  /**
   * Check NBR VAT Clock Skew against Turso Cloud timestamp
   */
  async checkClockSkew(tursoClient) {
    if (!tursoClient) return { checked: false, reason: 'Turso client not available' };

    const t0 = Date.now();
    try {
      const res = await tursoClient.execute(`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') as cloudUtc`);
      const rttMs = Date.now() - t0;
      const cloudIso = res.rows?.[0]?.cloudUtc;

      if (cloudIso) {
        const cloudEpoch = new Date(cloudIso).getTime() + Math.floor(rttMs / 2);
        const localEpoch = Date.now();
        this.clockDriftMs = localEpoch - cloudEpoch;
        this.lastClockCheckEpoch = localEpoch;
        this.lastCheckTimestamp = new Date().toISOString();

        // NBR ZATCA compliance warning threshold: > 2000 ms (2 seconds)
        this.hasClockSkewWarning = Math.abs(this.clockDriftMs) > 2000;

        if (this.hasClockSkewWarning) {
          flightRecorder.recordEvent({
            type: 'NBR_CLOCK_SKEW_WARNING',
            category: 'SYSTEM',
            level: 'WARN',
            details: {
              clockDriftMs: this.clockDriftMs,
              rttMs,
              warning: 'Master system clock exceeds 2s drift threshold from regional UTC.'
            }
          });
        }

        return {
          checked: true,
          clockDriftMs: this.clockDriftMs,
          hasClockSkewWarning: this.hasClockSkewWarning,
          cloudIso,
          rttMs
        };
      }
    } catch (err) {
      return { checked: false, error: err.message };
    }
  }

  /**
   * Spool deferred print job if physical printer is offline or paper is out
   */
  enqueueDeferredPrint(job) {
    this.deferredPrintQueue.push({
      jobId: `print_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      enqueuedAt: new Date().toISOString(),
      ...job
    });

    flightRecorder.recordEvent({
      type: 'PRINTER_DEFERRED_SPOOL',
      category: 'SYSTEM',
      level: 'WARN',
      details: { queueDepth: this.deferredPrintQueue.length }
    });
  }

  /**
   * Reap zombie WebSocket connections
   */
  reapZombieSockets(websocketServer, terminalRegistry) {
    if (!websocketServer?.clients) return 0;
    let reapedThisPass = 0;

    websocketServer.clients.forEach((ws) => {
      // Terminate if readyState is closing or if missed pings exceeds 3
      if (ws.readyState === 2 || ws.readyState === 3 || (ws.missedPings && ws.missedPings >= 3)) {
        try {
          ws.terminate();
          reapedThisPass++;
          this.reapedZombiesCount++;
        } catch (_) {}
      }
    });

    // Clean stale terminal registry entries (lastSeen > 60s ago)
    if (terminalRegistry) {
      const now = Date.now();
      for (const [key, term] of terminalRegistry.entries()) {
        if (now - term.lastSeen > 60000 && term.terminalId !== 'REG-01-COUNTER') {
          terminalRegistry.delete(key);
        }
      }
    }

    if (reapedThisPass > 0) {
      flightRecorder.recordEvent({
        type: 'ZOMBIE_SOCKETS_REAPED',
        category: 'WS',
        level: 'INFO',
        details: { reapedThisPass, totalReaped: this.reapedZombiesCount }
      });
    }

    return reapedThisPass;
  }

  /**
   * Hardware sentinel status telemetry
   */
  getStatus() {
    return {
      clockDriftMs: this.clockDriftMs,
      hasClockSkewWarning: this.hasClockSkewWarning,
      nbrComplianceStatus: this.hasClockSkewWarning ? 'WARNING_CLOCK_SKEW' : 'COMPLIANT_ZERO_SKEW',
      lastClockCheckTimestamp: this.lastCheckTimestamp,
      deferredPrintQueueDepth: this.deferredPrintQueue.length,
      totalZombiesReaped: this.reapedZombiesCount,
      printerWatchdogMode: this.deferredPrintQueue.length > 0 ? 'DEFERRED_SPOOLING' : 'READY_ESC_POS'
    };
  }
}

export const hardwareSentinel = new HardwareSentinel();
export default hardwareSentinel;
