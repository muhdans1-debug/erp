export interface PrintJobTask {
  id: string;
  label: string;
  run: () => Promise<boolean>;
}

const pendingJobs: PrintJobTask[] = [];
let activeRunning = false;
let completedCount = 0;
let failedCount = 0;

async function drainPrintQueue(): Promise<void> {
  if (activeRunning) return;
  activeRunning = true;
  try {
    while (pendingJobs.length > 0) {
      const job = pendingJobs.shift()!;
      try {
        const ok = await job.run();
        if (ok === false) failedCount += 1;
        else completedCount += 1;
      } catch (err) {
        failedCount += 1;
        console.warn(`⚠️ [PrintQueue] Job "${job.label}" failed cleanly:`, err);
      }
    }
  } finally {
    activeRunning = false;
  }
}

/**
 * Enqueues a thermal/browser print job into a strict 1-at-a-time FIFO serial queue so rapid
 * consecutive Sunmi receipts never collide or freeze checkout UI.
 */
export function enqueuePrintJob(run: () => Promise<boolean>, label = 'receipt'): string {
  const id = `pq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  if (pendingJobs.length >= 16) {
    pendingJobs.shift();
  }
  pendingJobs.push({ id, label, run });
  void drainPrintQueue();
  return id;
}

export function getPrintQueueStats() {
  return {
    pending: pendingJobs.length,
    isPrinting: activeRunning,
    completed: completedCount,
    failed: failedCount
  };
}

export function resetPrintQueueStatsForTest() {
  pendingJobs.length = 0;
  activeRunning = false;
  completedCount = 0;
  failedCount = 0;
}
