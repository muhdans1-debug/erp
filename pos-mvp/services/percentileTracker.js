// pos-mvp/services/percentileTracker.js
/**
 * Real-Time Latency Percentiles Tracker (p50 / p95 / p99)
 * - Uses rolling circular reservoir of the last 1,000 samples per channel
 * - Measures true tail latency rather than misleading averages
 * - Monitors SQLite write locks, WAL checkpoints, WebSocket fan-out, and Cloud sync
 */

class PercentileReservoir {
  constructor(capacity = 1000) {
    this.capacity = capacity;
    this.samples = [];
    this.index = 0;
  }

  record(latencyMs) {
    if (typeof latencyMs !== 'number' || isNaN(latencyMs) || latencyMs < 0) return;
    if (this.samples.length < this.capacity) {
      this.samples.push(latencyMs);
    } else {
      this.samples[this.index] = latencyMs;
      this.index = (this.index + 1) % this.capacity;
    }
  }

  getPercentiles() {
    if (this.samples.length === 0) {
      return { count: 0, p50: 0, p95: 0, p99: 0, min: 0, max: 0, avg: 0 };
    }

    const sorted = [...this.samples].sort((a, b) => a - b);
    const count = sorted.length;
    const sum = sorted.reduce((a, b) => a + b, 0);

    const getP = (p) => {
      const idx = Math.min(count - 1, Math.floor((p / 100) * count));
      return sorted[idx];
    };

    return {
      count,
      p50: Number(getP(50).toFixed(1)),
      p95: Number(getP(95).toFixed(1)),
      p99: Number(getP(99).toFixed(1)),
      min: Number(sorted[0].toFixed(1)),
      max: Number(sorted[count - 1].toFixed(1)),
      avg: Number((sum / count).toFixed(1))
    };
  }
}

class PercentileTracker {
  constructor() {
    this.channels = {
      sqlite_write_lock: new PercentileReservoir(1000),
      wal_checkpoint: new PercentileReservoir(500),
      ws_fanout: new PercentileReservoir(1000),
      cloud_sync: new PercentileReservoir(500)
    };
  }

  record(channel, latencyMs) {
    if (this.channels[channel]) {
      this.channels[channel].record(latencyMs);
    }
  }

  getAllMetrics() {
    return {
      timestamp: new Date().toISOString(),
      channels: {
        sqliteWriteLock: {
          targetP99Ms: 30,
          ...this.channels.sqlite_write_lock.getPercentiles()
        },
        walCheckpoint: {
          targetP99Ms: 100,
          ...this.channels.wal_checkpoint.getPercentiles()
        },
        wsFanout: {
          targetP99Ms: 8,
          ...this.channels.ws_fanout.getPercentiles()
        },
        cloudSync: {
          targetP99Ms: 400,
          ...this.channels.cloud_sync.getPercentiles()
        }
      }
    };
  }
}

export const percentileTracker = new PercentileTracker();
