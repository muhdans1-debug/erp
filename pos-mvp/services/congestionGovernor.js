// pos-mvp/services/congestionGovernor.js
/**
 * Store-Traffic Congestion Governor & Adaptive Schedulers
 * - Dynamically throttles background sync & heavy audits during cashier rush hours
 * - Opportunistically drains outbox queues and truncates SQLite WAL during counter idle windows
 * - Scales cloud batch sizing using AIMD based on real WAN round-trip latency
 */

import { flightRecorder } from './flightRecorder.js';

class CongestionGovernor {
  constructor() {
    this.lastSaleTimestamp = 0;
    this.recentRequestTimestamps = [];
    this.wanRttMs = 150;
    this.lastWalTruncateTimestamp = 0;
    this.currentBatchSize = 15;
    this.rushThresholdWindowMs = 15000; // 15 seconds since last sale = RUSH_HOUR
    this.idleThresholdWindowMs = 30000; // 30 seconds quiet = IDLE_DRAIN
    this.minWalTruncateIntervalMs = 15 * 60 * 1000; // 15 minutes between forced truncates
  }

  /**
   * Stamped whenever a sale is rung up or tendered at the counter
   */
  recordCounterActivity() {
    this.lastSaleTimestamp = Date.now();
  }

  /**
   * Stamped on every HTTP request to track sliding-window request velocity
   */
  recordRequest() {
    const now = Date.now();
    this.recentRequestTimestamps.push(now);
    // Keep only timestamps within the last 10 seconds
    const cutoff = now - 10000;
    while (this.recentRequestTimestamps.length > 0 && this.recentRequestTimestamps[0] < cutoff) {
      this.recentRequestTimestamps.shift();
    }
  }

  /**
   * Update rolling WAN RTT to Turso Cloud
   */
  updateWanRtt(rttMs) {
    if (typeof rttMs === 'number' && rttMs >= 0) {
      // Exponential moving average (alpha = 0.3)
      this.wanRttMs = Math.round((0.7 * this.wanRttMs) + (0.3 * rttMs));
    }
  }

  /**
   * Determine current Store Traffic State
   */
  getStoreTrafficState() {
    const now = Date.now();
    const timeSinceLastSale = now - this.lastSaleTimestamp;
    const requestsPerSecond = this.recentRequestTimestamps.length / 10;

    if (timeSinceLastSale < this.rushThresholdWindowMs || requestsPerSecond > 4.0) {
      return 'RUSH_HOUR';
    } else if (timeSinceLastSale > this.idleThresholdWindowMs && requestsPerSecond < 1.0) {
      return 'IDLE_DRAIN';
    } else {
      return 'NORMAL';
    }
  }

  /**
   * Returns whether background jobs should pause to prevent counter lock contention
   */
  shouldThrottleBackgroundSync() {
    return this.getStoreTrafficState() === 'RUSH_HOUR';
  }

  /**
   * Adaptive AIMD Batch Sizing based on real WAN RTT
   */
  getRecommendedSyncBatchSize() {
    const state = this.getStoreTrafficState();
    if (state === 'RUSH_HOUR') {
      return 1; // Minimal single-item or paused
    }

    // AIMD scale based on WAN RTT
    if (this.wanRttMs < 180) {
      // Good latency: scale up
      this.currentBatchSize = Math.min(50, this.currentBatchSize + 5);
    } else if (this.wanRttMs > 800) {
      // High latency or congestion: halve batch size (Multiplicative Decrease)
      this.currentBatchSize = Math.max(3, Math.floor(this.currentBatchSize / 2));
    } else {
      // Moderate latency (180ms - 800ms)
      this.currentBatchSize = 15;
    }

    return this.currentBatchSize;
  }

  /**
   * Opportunistic WAL truncation during store idle windows
   */
  async runOpportunisticIdleMaintenance(db) {
    const state = this.getStoreTrafficState();
    if (state !== 'IDLE_DRAIN') return { executed: false, reason: 'Store is not in IDLE_DRAIN state' };

    const now = Date.now();
    if (now - this.lastWalTruncateTimestamp < this.minWalTruncateIntervalMs) {
      return { executed: false, reason: 'Maintenance throttled (minimum 15m interval)' };
    }

    try {
      const t0 = Date.now();
      const res = await db.execute('PRAGMA wal_checkpoint(TRUNCATE)');
      const durationMs = Date.now() - t0;
      this.lastWalTruncateTimestamp = now;

      flightRecorder.recordEvent({
        type: 'OPPORTUNISTIC_WAL_TRUNCATE',
        category: 'SQL',
        level: 'INFO',
        durationMs,
        details: { state: 'IDLE_DRAIN', checkpointResult: res.rows?.[0] }
      });

      return {
        executed: true,
        durationMs,
        timestamp: new Date().toISOString()
      };
    } catch (err) {
      return { executed: false, error: err.message };
    }
  }

  /**
   * Telemetry summary for UI and monitoring
   */
  getStatus() {
    const now = Date.now();
    const state = this.getStoreTrafficState();
    const timeSinceLastSaleSec = Math.floor((now - this.lastSaleTimestamp) / 1000);
    const requestsPerSecond = Number((this.recentRequestTimestamps.length / 10).toFixed(1));

    return {
      state, // 'RUSH_HOUR' | 'NORMAL' | 'IDLE_DRAIN'
      timeSinceLastSaleSec,
      requestsPerSecond,
      wanRttMs: this.wanRttMs,
      recommendedBatchSize: this.getRecommendedSyncBatchSize(),
      isSyncThrottled: this.shouldThrottleBackgroundSync(),
      lastWalTruncateEpoch: this.lastWalTruncateTimestamp,
      lastWalTruncateIso: this.lastWalTruncateTimestamp ? new Date(this.lastWalTruncateTimestamp).toISOString() : null
    };
  }
}

export const congestionGovernor = new CongestionGovernor();
export default congestionGovernor;
