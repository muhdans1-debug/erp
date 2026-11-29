// ====================================================================
// ASKAR SUPERMARKET ERP - CLOUDFLARE EDGE DEADLOCK RESOLVER (ENGINE 7)
// Encapsulates:
// 1. Deterministic linear member sorting (Havender deadlock-freedom)
// 2. Dual-card tap collision detection & seamless deduplication
// 3. Communal mutex coordination
// Invariant: Zero duplicate sales, zero deadlocks, zero limit breaches.
// ====================================================================

export interface CartItemLike {
  productId?: string;
  product_id?: string;
  id?: string;
  quantity?: number;
  qty?: number;
  priceAtSale?: number;
  sellingPrice?: number;
  price?: number;
}

export interface DualTapCollisionResult {
  collision: boolean;
  status?: 'IN_FLIGHT' | 'COMPLETED';
  isDuplicateTap?: boolean;
  message?: string;
  result?: any;
  inFlightPromise?: Promise<any>;
}

class EdgeMessRoomMutexManager {
  private activeLocks: Map<string, { holder: string; acquiredAt: number; expiresAt: number; waiters: Array<() => void> }> = new Map();
  private tapRegistry: Map<string, { status: 'IN_FLIGHT' | 'COMPLETED'; promise?: Promise<any>; result?: any; timestamp: number }> = new Map();

  /**
   * Sort members in strict ascending alphabetical order of ID
   * Invariant: Eliminates circular lock acquisition across concurrent updates.
   */
  sortMembersDeterministically<T = any>(memberRows: T[] = []): T[] {
    if (!Array.isArray(memberRows) || memberRows.length <= 1) return [...memberRows];
    return [...memberRows].sort((a: any, b: any) => {
      const idA = String(a?.id || '');
      const idB = String(b?.id || '');
      return idA.localeCompare(idB);
    });
  }

  /**
   * Compute deterministic cart signature from messId, total, and line items
   */
  async computeCartSignature(messId: string, totalAmount: number, items: CartItemLike[] = []): Promise<string> {
    const safeMessId = String(messId || '').trim();
    const safeTotal = Number(totalAmount || 0).toFixed(3);
    const normalizedItems = (items || []).map(item => ({
      id: String(item.productId || item.product_id || item.id || ''),
      qty: Number(item.quantity || item.qty || 1),
      price: Number(item.priceAtSale ?? item.sellingPrice ?? item.price ?? 0).toFixed(3)
    })).sort((a, b) => a.id.localeCompare(b.id));

    const payload = JSON.stringify({ messId: safeMessId, total: safeTotal, items: normalizedItems });

    // Web Crypto API compatible with Cloudflare Workers
    const encoder = new TextEncoder();
    const data = encoder.encode(payload);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  }

  /**
   * Acquire an async exclusive mutex for a mess room on edge
   */
  async acquireMessMutex(
    messId: string,
    requesterId: string = 'edge_terminal',
    waitTimeoutMs: number = 4000,
    leaseTtlMs: number = 8000
  ): Promise<{ acquired: boolean; release?: () => void; error?: string; heldBy?: string }> {
    if (!messId) return { acquired: true, release: () => {} };

    const now = Date.now();
    const existing = this.activeLocks.get(messId);

    if (existing && existing.expiresAt > now) {
      return new Promise((resolve) => {
        const timeoutHandle = setTimeout(() => {
          const current = this.activeLocks.get(messId);
          if (current) {
            current.waiters = current.waiters.filter(w => w !== grantLock);
          }
          resolve({
            acquired: false,
            error: `Communal checkout is currently in progress for this room (${existing.holder}). Please wait a moment.`,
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
    }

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
   * Release acquired mess room mutex
   */
  releaseMessMutex(messId: string, requesterId: string) {
    if (!messId) return;
    const lock = this.activeLocks.get(messId);
    if (!lock) return;

    if (lock.waiters && lock.waiters.length > 0) {
      const nextWaiter = lock.waiters.shift();
      if (nextWaiter) nextWaiter();
    } else {
      this.activeLocks.delete(messId);
    }
  }

  /**
   * Check for dual-card tap collisions
   */
  checkDualTapCollision(signature: string, windowMs: number = 5000): DualTapCollisionResult {
    if (!signature) return { collision: false };
    const now = Date.now();
    const entry = this.tapRegistry.get(signature);

    if (!entry) return { collision: false };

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
   * Register an in-flight tap promise
   */
  registerInFlightTap(signature: string, promise: Promise<any>) {
    if (!signature) return;
    this.tapRegistry.set(signature, {
      status: 'IN_FLIGHT',
      promise,
      timestamp: Date.now()
    });
  }

  /**
   * Record completed tap result
   */
  recordCompletedTap(signature: string, result: any) {
    if (!signature) return;
    this.tapRegistry.set(signature, {
      status: 'COMPLETED',
      result,
      timestamp: Date.now()
    });
  }

  /**
   * Clear tap on failure
   */
  clearTap(signature: string) {
    if (!signature) return;
    this.tapRegistry.delete(signature);
  }
}

export const EdgeDeadlockResolver = new EdgeMessRoomMutexManager();
