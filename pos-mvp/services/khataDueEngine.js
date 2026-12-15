/**
 * ASKAR SUPERMARKET ERP - KHATA DUE-DATE & BILLING-CYCLE STATE ENGINE
 * Pure deterministic arithmetic in integer fils (1 BHD = 1000 fils) anchored to Asia/Bahrain dates.
 */

const BAHRAIN_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bahrain',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

/**
 * Converts a BHD number or string to integer fils cleanly.
 */
export function toFils(bhd) {
  return Math.round(Number(bhd || 0) * 1000);
}

/**
 * Converts integer fils back to 3-decimal BHD number.
 */
export function fromFils(fils) {
  return Number((Math.round(Number(fils || 0)) / 1000).toFixed(3));
}

/**
 * Formats a Date/ISO input into YYYY-MM-DD in Asia/Bahrain timezone.
 */
export function toBahrainIsoDate(input = new Date()) {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const dt = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid date input for Khata due engine: ${input}`);
  }
  return BAHRAIN_DATE_FMT.format(dt);
}

/**
 * Returns number of days in a Gregorian month (month1To12 in 1..12).
 */
export function daysInMonth(year, month1To12) {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

/**
 * Clamps a payday day (e.g. 28..31) to the last valid day of the target month.
 */
export function clampDayToMonth(year, month1To12, targetDay) {
  const safeDay = Math.max(1, Math.min(31, Number(targetDay || 28)));
  return Math.min(safeDay, daysInMonth(year, month1To12));
}

/**
 * Parses YYYY-MM-DD into numeric parts.
 */
export function parseIsoDateParts(isoDate) {
  const [y, m, d] = String(isoDate).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) throw new Error(`Invalid ISO date: ${isoDate}`);
  return { year: y, month: m, day: d };
}

/**
 * Formats YYYY, M, D integers to YYYY-MM-DD.
 */
export function formatIsoDate(year, month1To12, day) {
  return `${String(year).padStart(4, '0')}-${String(month1To12).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Adds deltaDays to a YYYY-MM-DD date using pure UTC calendar math.
 */
export function addDaysIsoDate(isoDate, deltaDays) {
  const { year, month, day } = parseIsoDateParts(isoDate);
  const dt = new Date(Date.UTC(year, month - 1, day + Number(deltaDays || 0)));
  return formatIsoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * Computes (laterIsoDate - earlierIsoDate) in whole calendar days.
 */
export function diffDaysIsoDate(laterIsoDate, earlierIsoDate) {
  const a = parseIsoDateParts(laterIsoDate);
  const b = parseIsoDateParts(earlierIsoDate);
  const utcA = Date.UTC(a.year, a.month - 1, a.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcA - utcB) / 86400000);
}

/**
 * Resolves the billing cycle window and due date for a SALARY_MONTHLY customer.
 * Handles short months (e.g. payday=31 -> Feb 28/29) and optional pre-payday cutoff rollover.
 */
export function resolveSalaryCycleWindow({
  paydayDay = 28,
  referenceDate = new Date(),
  cutoffDays = 2,
  graceDays = 3
} = {}) {
  const refIso = toBahrainIsoDate(referenceDate);
  const { year, month } = parseIsoDateParts(refIso);

  const dueThisMonthDay = clampDayToMonth(year, month, paydayDay);
  const dueThisMonthIso = formatIsoDate(year, month, dueThisMonthDay);
  const cutoffStartIso = addDaysIsoDate(dueThisMonthIso, -Math.max(0, Number(cutoffDays || 0)));

  let targetYear = year;
  let targetMonth = month;
  let dueDate = dueThisMonthIso;

  // If referenceDate falls on/after cutoff window (or after due date), bill on next month's payday cycle
  if (diffDaysIsoDate(refIso, cutoffStartIso) >= 0) {
    targetMonth += 1;
    if (targetMonth > 12) {
      targetMonth = 1;
      targetYear += 1;
    }
    dueDate = formatIsoDate(targetYear, targetMonth, clampDayToMonth(targetYear, targetMonth, paydayDay));
  }

  // Previous payday marks start of current cycle
  let prevYear = targetYear;
  let prevMonth = targetMonth - 1;
  if (prevMonth < 1) {
    prevMonth = 12;
    prevYear -= 1;
  }
  const prevDueIso = formatIsoDate(prevYear, prevMonth, clampDayToMonth(prevYear, prevMonth, paydayDay));
  const periodStart = addDaysIsoDate(prevDueIso, -Math.max(0, Number(cutoffDays || 0)));
  const periodEnd = addDaysIsoDate(dueDate, -Math.max(0, Number(cutoffDays || 0)) - 1);
  const graceUntil = addDaysIsoDate(dueDate, Math.max(0, Number(graceDays || 0)));
  const cycleKey = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}`;

  return {
    cycleKey,
    periodStart,
    periodEnd: diffDaysIsoDate(periodEnd, periodStart) >= 0 ? periodEnd : dueDate,
    dueDate,
    graceUntil
  };
}

/**
 * Strictly settles open billing cycles in FIFO order without resetting clocks on older cycles.
 */
export function allocatePaymentFilsToCycles(cyclesAsc, paymentFils) {
  let availableFils = Math.max(0, Math.round(Number(paymentFils || 0)));
  let paidAppliedFils = 0;

  const sorted = [...(cyclesAsc || [])].sort((a, b) => {
    const s = String(a.periodStart || '').localeCompare(String(b.periodStart || ''));
    if (s !== 0) return s;
    return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
  });

  const updatedCycles = sorted.map((cycle) => {
    const remaining = Math.max(0, Math.round(Number(cycle.remainingFils || 0)));
    if (remaining <= 0 || availableFils <= 0) {
      return {
        ...cycle,
        remainingFils: remaining,
        status: remaining === 0 ? 'SETTLED' : cycle.status
      };
    }

    const applied = Math.min(remaining, availableFils);
    const nextRemaining = remaining - applied;
    availableFils -= applied;
    paidAppliedFils += applied;

    return {
      ...cycle,
      paidFils: Math.round(Number(cycle.paidFils || 0)) + applied,
      remainingFils: nextRemaining,
      status: nextRemaining === 0 ? 'SETTLED' : cycle.status,
      settledNow: nextRemaining === 0
    };
  });

  return {
    updatedCycles,
    paidAppliedFils,
    surplusFils: availableFils
  };
}

/**
 * Evaluates current account due-date lifecycle and checkout enforcement policy
 * from open billing cycles + optional active Promise-to-Pay record.
 */
export function evaluateDueLifecycleState({
  todayIso = toBahrainIsoDate(new Date()),
  cycles = [],
  activePtp = null,
  dueSoonLeadDays = 2,
  softHoldAfterDays = 4,
  hardFreezeAfterDays = 10
} = {}) {
  const refIso = toBahrainIsoDate(todayIso);
  const openCycles = (cycles || [])
    .filter((c) => Number(c.remainingFils || 0) > 0 && c.status !== 'SETTLED')
    .sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));

  if (openCycles.length === 0) {
    return {
      status: 'SETTLED',
      enforcementLevel: 'ALLOW',
      oldestDueDate: null,
      nextDueDate: null,
      graceUntil: null,
      ptpUntil: null,
      totalRemainingFils: 0,
      overdueFils: 0,
      daysPastDue: 0
    };
  }

  const totalRemainingFils = openCycles.reduce((s, c) => s + Math.max(0, Math.round(Number(c.remainingFils || 0))), 0);
  const oldest = openCycles[0];
  const daysPastDue = Math.max(0, diffDaysIsoDate(refIso, oldest.dueDate));
  const daysUntilDue = diffDaysIsoDate(oldest.dueDate, refIso);

  const overdueCycles = openCycles.filter((c) => diffDaysIsoDate(refIso, c.dueDate) > 0);
  const overdueFils = overdueCycles.reduce((s, c) => s + Math.max(0, Math.round(Number(c.remainingFils || 0))), 0);

  // Check active Promise-to-Pay first
  if (activePtp && activePtp.status === 'ACTIVE' && activePtp.promisedUntil) {
    const ptpDaysOver = diffDaysIsoDate(refIso, activePtp.promisedUntil);
    if (ptpDaysOver <= 0) {
      return {
        status: 'PROMISE_TO_PAY',
        enforcementLevel: 'REMIND',
        oldestDueDate: oldest.dueDate,
        nextDueDate: oldest.dueDate,
        graceUntil: oldest.graceUntil,
        ptpUntil: activePtp.promisedUntil,
        totalRemainingFils,
        overdueFils,
        daysPastDue
      };
    }
    // Broken Promise-to-Pay escalates directly to HARD_FROZEN
    return {
      status: 'HARD_FROZEN',
      enforcementLevel: 'HARD_BLOCK',
      oldestDueDate: oldest.dueDate,
      nextDueDate: oldest.dueDate,
      graceUntil: oldest.graceUntil,
      ptpUntil: activePtp.promisedUntil,
      totalRemainingFils,
      overdueFils,
      daysPastDue
    };
  }

  const daysPastGrace = oldest.graceUntil ? diffDaysIsoDate(refIso, oldest.graceUntil) : daysPastDue;

  let status = 'OPEN_CURRENT';
  let enforcementLevel = 'ALLOW';

  if (daysPastDue >= hardFreezeAfterDays) {
    status = 'HARD_FROZEN';
    enforcementLevel = 'HARD_BLOCK';
  } else if (daysPastDue >= softHoldAfterDays || daysPastGrace > 0) {
    status = 'SOFT_HOLD';
    enforcementLevel = 'SOFT_HOLD';
  } else if (daysPastDue > 0) {
    status = 'GRACE_WINDOW';
    enforcementLevel = 'REMIND';
  } else if (daysUntilDue === 0) {
    status = 'DUE_TODAY';
    enforcementLevel = 'REMIND';
  } else if (daysUntilDue > 0 && daysUntilDue <= dueSoonLeadDays) {
    status = 'DUE_SOON';
    enforcementLevel = 'REMIND';
  }

  return {
    status,
    enforcementLevel,
    oldestDueDate: oldest.dueDate,
    nextDueDate: oldest.dueDate,
    graceUntil: oldest.graceUntil || oldest.dueDate,
    ptpUntil: null,
    totalRemainingFils,
    overdueFils,
    daysPastDue
  };
}
