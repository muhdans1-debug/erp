// pos-mvp/services/chaosEngine.js
/**
 * Automated Chaos & Fault-Injection Engine (Dev / Staging / Authorized Testing)
 * - Safely simulates network partitions, database lock contention, and WebSocket drops
 * - Enforces a 60-Second Auto-Disarm Dead-Man's Switch to prevent accidental store impact
 * - Emits audit events to Flight-Recorder for every transition
 */

import { flightRecorder } from './flightRecorder.js';

const MAX_SAFETY_DURATION_SECONDS = 60;

class ChaosEngine {
  constructor() {
    this.activeScenario = null;
    this.armedUntil = null;
    this.disarmTimer = null;
    this.lastTriggeredAt = null;
    this.armedBy = null;
  }

  /**
   * Arm a chaos scenario with automatic disarm timeout
   */
  armScenario(scenario, durationSec = 30, armedBy = 'Manager') {
    const validScenarios = [
      'CHAOS_TURSO_BLACKOUT',
      'CHAOS_SQLITE_BUSY',
      'CHAOS_WS_FLAPPING',
      'CHAOS_PRINTER_OFFLINE'
    ];

    if (!validScenarios.includes(scenario)) {
      throw new Error(`Invalid chaos scenario: ${scenario}. Valid scenarios: ${validScenarios.join(', ')}`);
    }

    // Cap duration to safety limit
    const cappedDuration = Math.min(Math.max(1, durationSec), MAX_SAFETY_DURATION_SECONDS);

    // Clear existing timer if any
    if (this.disarmTimer) {
      clearTimeout(this.disarmTimer);
      this.disarmTimer = null;
    }

    this.activeScenario = scenario;
    this.armedUntil = Date.now() + (cappedDuration * 1000);
    this.lastTriggeredAt = new Date().toISOString();
    this.armedBy = armedBy;

    // Log to Flight Recorder
    flightRecorder.recordEvent({
      type: 'CHAOS_ARMED',
      category: 'CHAOS',
      level: 'WARN',
      details: {
        scenario,
        durationSeconds: cappedDuration,
        armedUntil: new Date(this.armedUntil).toISOString(),
        armedBy
      }
    });

    // Schedule auto-disarm
    this.disarmTimer = setTimeout(() => {
      this.disarm('AUTO_TIMER_EXPIRED');
    }, cappedDuration * 1000);

    return this.getStatus();
  }

  /**
   * Immediately disarm all active chaos scenarios
   */
  disarm(reason = 'MANUAL_DISARM') {
    if (this.disarmTimer) {
      clearTimeout(this.disarmTimer);
      this.disarmTimer = null;
    }

    const previousScenario = this.activeScenario;
    this.activeScenario = null;
    this.armedUntil = null;
    this.armedBy = null;

    if (previousScenario) {
      flightRecorder.recordEvent({
        type: 'CHAOS_DISARMED',
        category: 'CHAOS',
        level: 'INFO',
        details: {
          previousScenario,
          reason,
          disarmedAt: new Date().toISOString()
        }
      });
    }

    return {
      success: true,
      status: 'DISARMED',
      previousScenario,
      reason
    };
  }

  /**
   * Check whether a specific chaos scenario is currently active
   */
  isScenarioActive(scenario) {
    if (!this.activeScenario) return false;
    
    // Check if auto-expired
    if (this.armedUntil && Date.now() > this.armedUntil) {
      this.disarm('AUTO_EXPIRED_CHECK');
      return false;
    }

    return this.activeScenario === scenario;
  }

  /**
   * Get current engine status
   */
  getStatus() {
    const isArmed = Boolean(this.activeScenario && this.armedUntil && Date.now() < this.armedUntil);
    const remainingSeconds = isArmed ? Math.max(0, Math.ceil((this.armedUntil - Date.now()) / 1000)) : 0;

    return {
      isArmed,
      activeScenario: isArmed ? this.activeScenario : null,
      remainingSeconds,
      armedUntil: isArmed ? new Date(this.armedUntil).toISOString() : null,
      lastTriggeredAt: this.lastTriggeredAt,
      armedBy: this.armedBy,
      maxSafetyLimitSeconds: MAX_SAFETY_DURATION_SECONDS,
      availableScenarios: [
        {
          key: 'CHAOS_TURSO_BLACKOUT',
          title: 'Turso Cloud Blackout',
          description: 'Simulates complete Turso cloud connection drop / ECONNREFUSED to verify local SQLite outbox queue.'
        },
        {
          key: 'CHAOS_SQLITE_BUSY',
          title: 'SQLite BUSY Lock Jam',
          description: 'Simulates database write lock contention to verify exponential backoff & retry mechanisms.'
        },
        {
          key: 'CHAOS_WS_FLAPPING',
          title: 'WebSocket Terminal Flapping',
          description: 'Forces periodic disconnects on Sunmi terminals to verify seamless auto-reconnect.'
        },
        {
          key: 'CHAOS_PRINTER_OFFLINE',
          title: 'Thermal Printer Paper-Out / Timeout',
          description: 'Simulates ESC/POS hardware print timeouts to verify non-blocking background queue.'
        }
      ]
    };
  }
}

export const chaosEngine = new ChaosEngine();
export default chaosEngine;
