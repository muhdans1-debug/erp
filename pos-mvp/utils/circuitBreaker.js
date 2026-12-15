// pos-mvp/utils/circuitBreaker.js
// ====================================================================
// Lightweight 3-State Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN)
// Protects outbound Turso Cloud, Meta WhatsApp, FCM Push, and Control Plane
// calls from hanging checkout flows on degraded downstream APIs.
// ====================================================================

export const CIRCUIT_STATE = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN'
});

export class CircuitOpenError extends Error {
  /**
   * @param {string} circuitName
   * @param {number} retryAfterMs
   */
  constructor(circuitName, retryAfterMs = 0) {
    super(`Circuit breaker "${circuitName}" is OPEN; failing fast (retry in ${retryAfterMs}ms)`);
    this.name = 'CircuitOpenError';
    this.code = 'CIRCUIT_OPEN';
    this.circuitName = circuitName;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  /**
   * @param {object} [options]
   * @param {string} [options.name]
   * @param {number} [options.failureThreshold]
   * @param {number} [options.resetTimeoutMs]
   * @param {number} [options.halfOpenMaxAttempts]
   * @param {(event: { name: string, from: string, to: string, reason?: string }) => void} [options.onStateChange]
   */
  constructor({
    name = 'default',
    failureThreshold = 5,
    resetTimeoutMs = 30000,
    halfOpenMaxAttempts = 1,
    onStateChange = null
  } = {}) {
    this.name = String(name || 'default');
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 5);
    this.resetTimeoutMs = Math.max(100, Number(resetTimeoutMs) || 30000);
    this.halfOpenMaxAttempts = Math.max(1, Number(halfOpenMaxAttempts) || 1);
    this.onStateChange = typeof onStateChange === 'function' ? onStateChange : null;

    this.state = CIRCUIT_STATE.CLOSED;
    this.failureCount = 0;
    this.successCount = 0;
    this.halfOpenAttempts = 0;
    this.openedAt = 0;
    this.lastFailureAt = 0;
    this.lastSuccessAt = 0;
    this.lastError = null;
  }

  _transition(nextState, reason = '') {
    if (this.state === nextState) return;
    const prevState = this.state;
    this.state = nextState;
    if (nextState === CIRCUIT_STATE.OPEN) {
      this.openedAt = Date.now();
      this.halfOpenAttempts = 0;
    } else if (nextState === CIRCUIT_STATE.HALF_OPEN) {
      this.halfOpenAttempts = 0;
    } else if (nextState === CIRCUIT_STATE.CLOSED) {
      this.failureCount = 0;
      this.halfOpenAttempts = 0;
      this.openedAt = 0;
      this.lastError = null;
    }
    if (this.onStateChange) {
      try {
        this.onStateChange({ name: this.name, from: prevState, to: nextState, reason });
      } catch {}
    }
  }

  /**
   * Determines whether an outbound call may proceed right now.
   * Transitions OPEN -> HALF_OPEN once resetTimeoutMs has elapsed.
   */
  canExecute() {
    if (this.state === CIRCUIT_STATE.CLOSED) {
      return true;
    }
    if (this.state === CIRCUIT_STATE.OPEN) {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed >= this.resetTimeoutMs) {
        this._transition(CIRCUIT_STATE.HALF_OPEN, 'reset timeout elapsed');
        this.halfOpenAttempts = 1;
        return true;
      }
      return false;
    }
    if (this.state === CIRCUIT_STATE.HALF_OPEN) {
      if (this.halfOpenAttempts < this.halfOpenMaxAttempts) {
        this.halfOpenAttempts += 1;
        return true;
      }
      return false;
    }
    return false;
  }

  recordSuccess() {
    this.successCount += 1;
    this.lastSuccessAt = Date.now();
    this.failureCount = 0;
    this.lastError = null;
    if (this.state !== CIRCUIT_STATE.CLOSED) {
      this._transition(CIRCUIT_STATE.CLOSED, 'probe succeeded');
    }
  }

  recordFailure(error) {
    this.failureCount += 1;
    this.lastFailureAt = Date.now();
    this.lastError = error?.message || String(error || 'Unknown error');

    if (this.state === CIRCUIT_STATE.HALF_OPEN || this.failureCount >= this.failureThreshold) {
      this._transition(CIRCUIT_STATE.OPEN, this.lastError);
    }
  }

  /**
   * Executes an async outbound operation guarded by the circuit breaker.
   * Fails fast in <1ms when OPEN (or invokes optional fallback).
   * @template T
   * @param {() => Promise<T>} fn
   * @param {((err: Error) => T | Promise<T>) | null} [fallback]
   * @returns {Promise<T>}
   */
  async execute(fn, fallback = null) {
    if (!this.canExecute()) {
      const retryAfterMs = Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt));
      const openErr = new CircuitOpenError(this.name, retryAfterMs);
      if (typeof fallback === 'function') {
        return await fallback(openErr);
      }
      throw openErr;
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure(err);
      if (typeof fallback === 'function') {
        return await fallback(err);
      }
      throw err;
    }
  }

  reset() {
    this._transition(CIRCUIT_STATE.CLOSED, 'manual reset');
  }

  getStatus() {
    const retryAfterMs = this.state === CIRCUIT_STATE.OPEN
      ? Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt))
      : 0;
    return {
      name: this.name,
      state: this.state,
      failureCount: this.failureCount,
      successCount: this.successCount,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      openedAt: this.openedAt || null,
      lastFailureAt: this.lastFailureAt || null,
      lastSuccessAt: this.lastSuccessAt || null,
      lastError: this.lastError,
      retryAfterMs
    };
  }
}

const registry = new Map();

/**
 * Returns a shared named CircuitBreaker instance (creating it on first access).
 * @param {string} name
 * @param {object} [options]
 * @returns {CircuitBreaker}
 */
export function getCircuitBreaker(name, options = {}) {
  const key = String(name || 'default').trim();
  if (!registry.has(key)) {
    registry.set(key, new CircuitBreaker({ name: key, ...options }));
  }
  return registry.get(key);
}

export function getAllCircuitBreakerStatuses() {
  return Array.from(registry.values()).map((cb) => cb.getStatus());
}

export default CircuitBreaker;
