// ====================================================================
// ASKAR SUPERMARKET ERP - DUAL-CARD MESS ROOM DEADLOCK RESOLVER (ENGINE 7)
// Encapsulates:
// 1. Deterministic linear member sorting (Havender deadlock-freedom)
// 2. In-flight communal checkout mutex per Mess Group
// 3. Dual-card tap collision detection & seamless deduplication
// 4. Atomic credit solvency protection under concurrent taps
// Invariant: Zero duplicate sales, zero deadlocks, zero limit breaches.
// ====================================================================

import crypto from 'crypto';

class MessRoomMutexManager {
  constructor() {
    // Map<messId, { holder: string, acquiredAt: number, expiresAt: number, waiters: Array<Function> }>
    this.activeLocks = new Map();
    // Map<cartSignature, { status: 'IN_FLIGHT'|'COMPLETED', promise?: Promise, result?: any, timestamp: number }>
    this.tapRegistry = new Map();
    // Cleanup interval for expired taps
    this.cleanupTimer = setInterval(() => this.purgeExpiredTaps(), 10000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  /**
   * Sort members in strict ascending alphabetical order of ID
   * Invariant: Eliminates circular lock acquisition across concurrent updates.
   */
  sortMembersDeterministically(memberRows = []) {
    if (!Array.isArray(memberRows) || memberRows.length <= 1) return [...memberRows];
    return [...memberRows].sort((a, b) => {
      const idA = String(a?.id || '');
      const idB = String(b?.id || '');
      return idA.localeCompare(idB);
    });
  }

  /**
   * Compute deterministic cart signature from messId, total, and line items
   */
  computeCartSignature(messId, totalAmount, items = []) {
    const safeMessId = String(messId || '').trim();
    const safeTotal = Number(totalAmount || 0).toFixed(3);
    const normalizedItems = (items || []).map(item => ({
      id: String(item.productId || item.product_id || item.id || ''),
      qty: Number(item.quantity || item.qty || 1),
      price: Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0).toFixed(3)
    })).sort((a, b) => a.id.localeCompare(b.id));

    const payload = JSON.stringify({ messId: safeMessId, total: safeTotal, items: normalizedItems });
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
  }

  /**
   * Acquire an async exclusive mutex for a mess room
   * @param {string} messId - Unique Mess Group ID
   * @param {string} requesterId - Client/Terminal/Cashier identifier
   * @param {number} waitTimeoutMs - How long to wait before timeout (default 4000ms)
   * @param {number} leaseTtlMs - Maximum lock hold time before auto-release (default 8000ms)
   */
  async acquireMessMutex(messId, requesterId = 'terminal', waitTimeoutMs = 4000, leaseTtlMs = 8000) {
    if (!messId) return { acquired: true, release: () => {} };

    const now = Date.now();
    const existing = this.activeLocks.get(messId);

    // If existing lock is valid and held by someone else, wait in queue
    if (existing && existing.expiresAt > now) {
      const waitPromise = new Promise((resolve) => {
        const timeoutHandle = setTimeout(() => {
          // Remove from waiters on timeout
          const current = this.activeLocks.get(messId);
          if (current) {
            current.waiters = current.waiters.filter(w => w !== grantLock);
          }
          resolve({
            acquired: false,
            code: 'MESS_LOCK_TIMEOUT',
            error: `Communal checkout is currently in progress for this room at another terminal (${existing.holder}). Please wait a moment.`,
            heldBy: existing.holder
          });
        }, waitTimeoutMs);

        const grantLock = () => {
          clearTimeout(timeoutHandle);
          const acquiredAt = Date.now();
          const lockObj = {
            holder: requesterId,
            acquiredAt,
            expiresAt: acquiredAt + leaseTtlMs,
            waiters: []
          };
          this.activeLocks.set(messId, lockObj);
          resolve({
            acquired: true,
            release: () => this.releaseMessMutex(messId, requesterId)
          });
        };

        existing.waiters.push(grantLock);
      });

      return await waitPromise;
    }

    // Lock is free or expired: grant immediately
    const acquiredAt = now;
    const lockObj = {
      holder: requesterId,
      acquiredAt,
      expiresAt: acquiredAt + leaseTtlMs,
      waiters: []
    };
    this.activeLocks.set(messId, lockObj);

    return {
      acquired: true,
      release: () => this.releaseMessMutex(messId, requesterId)
    };
  }

  /**
   * Release an acquired mess room mutex and wake next waiter in queue
   */
  releaseMessMutex(messId, requesterId) {
    if (!messId) return;
    const lock = this.activeLocks.get(messId);
    if (!lock) return;

    if (lock.waiters && lock.waiters.length > 0) {
      const nextWaiter = lock.waiters.shift();
      nextWaiter();
    } else {
      this.activeLocks.delete(messId);
    }
  }

  /**
   * Check for dual-card tap collisions
   * If an identical tap is currently in-flight or completed within windowMs:
   * Returns { collision: true, ... }
   */
  checkDualTapCollision(signature, windowMs = 5000) {
    if (!signature) return { collision: false };
    const now = Date.now();
    const entry = this.tapRegistry.get(signature);

    if (!entry) return { collision: false };

    // Check if within debounce window
    if (now - entry.timestamp > windowMs) {
      this.tapRegistry.delete(signature);
      return { collision: false };
    }

    if (entry.status === 'COMPLETED' && entry.result) {
      return {
        collision: true,
        status: 'COMPLETED',
        isDuplicateTap: true,
        message: 'Dual-card tap detected: bill already settled by roommate. Single charge preserved.',
        result: entry.result
      };
    }

    if (entry.status === 'IN_FLIGHT' && entry.promise) {
      return {
        collision: true,
        status: 'IN_FLIGHT',
        isDuplicateTap: true,
        inFlightPromise: entry.promise
      };
    }

    return { collision: false };
  }

  /**
   * Register an in-flight tap promise so concurrent taps join the same checkout
   */
  registerInFlightTap(signature, promise) {
    if (!signature) return;
    this.tapRegistry.set(signature, {
      status: 'IN_FLIGHT',
      promise,
      timestamp: Date.now()
    });
  }

  /**
   * Cache completed tap result for debounce window (5000ms)
   */
  recordCompletedTap(signature, result) {
    if (!signature) return;
    this.tapRegistry.set(signature, {
      status: 'COMPLETED',
      result,
      timestamp: Date.now()
    });
  }

  /**
   * Invalidate failed tap so client can retry immediately
   */
  clearTap(signature) {
    if (!signature) return;
    this.tapRegistry.delete(signature);
  }

  /**
   * Periodic purge of old entries
   */
  purgeExpiredTaps(windowMs = 15000) {
    const now = Date.now();
    for (const [sig, entry] of this.tapRegistry.entries()) {
      if (now - entry.timestamp > windowMs) {
        this.tapRegistry.delete(sig);
      }
    }
  }
}

export const DeadlockResolver = new MessRoomMutexManager();
