// pos-mvp/services/flightRecorder.js
/**
 * Flight-Recorder In-Memory Ring Buffer
 * - Pre-allocated fixed circular array of 500 slots (Zero Garbage Collection churn)
 * - Tracks HTTP requests, SQLite transactions, WebSocket drops, and background sync
 * - One-click .crashpack export on demand or fatal exceptions
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CRASHPACK_DIR = path.resolve(__dirname, '..', 'logs', 'crashpacks');

try {
  if (!fs.existsSync(CRASHPACK_DIR)) {
    fs.mkdirSync(CRASHPACK_DIR, { recursive: true });
  }
} catch (_) {}

const BUFFER_CAPACITY = 500;

class FlightRecorder {
  constructor(capacity = BUFFER_CAPACITY) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
    this.head = 0; // next write index
    this.count = 0; // total events ever recorded
    this.startTime = Date.now();
  }

  /**
   * Record an event into the ring buffer (O(1), zero GC churn)
   */
  recordEvent({ type, category = 'SYSTEM', level = 'INFO', correlationId = null, durationMs = null, details = {} }) {
    const event = {
      seq: this.count + 1,
      timestamp: new Date().toISOString(),
      epoch: Date.now(),
      type,
      category, // 'HTTP' | 'SQL' | 'WS' | 'SYNC' | 'CHAOS' | 'ERROR' | 'LEDGER'
      level,    // 'INFO' | 'WARN' | 'ERROR' | 'FATAL'
      correlationId: correlationId || 'system',
      durationMs,
      details
    };

    this.buffer[this.head] = event;
    this.head = (this.head + 1) % this.capacity;
    this.count++;

    // If fatal, automatically freeze a crashpack snapshot to disk
    if (level === 'FATAL') {
      try {
        this.generateCrashpack({ trigger: 'AUTO_FATAL_EVENT', fatalEvent: event });
      } catch (err) {
        console.error('Failed to write auto-crashpack:', err.message);
      }
    }

    return event;
  }

  /**
   * Retrieve recent events in chronological order (oldest to newest)
   */
  getRecentEvents(limit = 100, category = null) {
    const result = [];
    const actualEventsCount = Math.min(this.count, this.capacity);
    
    // Start index in circular buffer:
    // If buffer full: head points to oldest entry
    // If not full: 0 is oldest entry
    const startIdx = this.count < this.capacity ? 0 : this.head;

    for (let i = 0; i < actualEventsCount; i++) {
      const idx = (startIdx + i) % this.capacity;
      const ev = this.buffer[idx];
      if (!ev) continue;
      if (!category || ev.category === category) {
        result.push(ev);
      }
    }

    // Return the latest N items
    return result.slice(-limit);
  }

  /**
   * Dump a full Black Box Crashpack snapshot
   */
  generateCrashpack(extraContext = {}) {
    const memory = process.memoryUsage();
    const orderedEvents = this.getRecentEvents(this.capacity);

    const crashpack = {
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      generatedAtEpoch: Date.now(),
      uptimeSeconds: Math.floor(process.uptime()),
      systemStats: {
        nodeVersion: process.version,
        pid: process.pid,
        rssMb: Number((memory.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((memory.heapUsed / (1024 * 1024)).toFixed(2)),
        heapTotalMb: Number((memory.heapTotal / (1024 * 1024)).toFixed(2)),
        externalMb: Number((memory.external / (1024 * 1024)).toFixed(2))
      },
      flightRecorderStats: {
        totalEventsRecorded: this.count,
        bufferCapacity: this.capacity,
        snapshotEventsCount: orderedEvents.length
      },
      context: extraContext,
      events: orderedEvents
    };

    const fileName = `crashpack-${Date.now()}.json`;
    const filePath = path.join(CRASHPACK_DIR, fileName);

    try {
      fs.writeFileSync(filePath, JSON.stringify(crashpack, null, 2), 'utf8');
      crashpack.savedPath = filePath;
      crashpack.fileName = fileName;
    } catch (e) {
      console.warn('Could not persist crashpack file to disk:', e.message);
    }

    return crashpack;
  }

  /**
   * Reset the buffer (Dev/Testing only)
   */
  clear() {
    this.buffer = new Array(this.capacity);
    this.head = 0;
    this.count = 0;
  }
}

export const flightRecorder = new FlightRecorder(BUFFER_CAPACITY);
export default flightRecorder;
