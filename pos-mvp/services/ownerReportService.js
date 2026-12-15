import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import cron from 'node-cron';
import { db } from '../db.js';
import { calcProfitAndLoss, roundBhd } from '../utils/posMath.js';
import {
  REGIONAL_TIMEZONE,
  REGIONAL_OFFSET_STRING,
  getRegionalParts,
  getRegionalDayRange,
  getRegionalIsoString
} from '../utils/time.js';
import {
  sendWhatsAppMessage,
  sendWhatsAppTemplateMessage,
  normalizeBahrainPhone,
  getWhatsAppConfig
} from './whatsappService.js';

const DATA_DIR = path.resolve(process.cwd(), fs.existsSync(path.resolve(process.cwd(), 'pos-mvp')) ? 'pos-mvp/data' : 'data');
const OWNER_REPORT_CONFIG_FILE = path.join(DATA_DIR, 'owner_report_config.json');

let tableEnsured = false;

export function formatBhd(value) {
  const num = Number(value || 0);
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3
  });
}

function getDefaultOwnerConfig() {
  const envPhonesRaw = process.env.OWNER_WHATSAPP_PHONE || '+97333419279';
  const envPhones = envPhonesRaw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  return {
    enabled: envPhones.length > 0,
    ownerPhones: envPhones,
    ownerName: 'Owner',
    storeName: 'Askar Supermarket',
    language: 'en', // 'en' | 'bilingual'
    dailyEnabled: true,
    dailyTime: '22:00', // HH:mm in Asia/Bahrain (AST)
    sendOnShiftClose: true,
    monthlyEnabled: true,
    monthlyDay: 1,
    monthlyTime: '09:00',
    yearlyEnabled: true,
    yearlyTime: '10:00',
    voidAlertThreshold: 3,
    lowStockLimit: 5,
    templateName: process.env.OWNER_WHATSAPP_TEMPLATE_NAME || 'askar_owner_summary_v2',
    updatedAt: getRegionalIsoString()
  };
}

export function loadOwnerReportConfig() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(OWNER_REPORT_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(OWNER_REPORT_CONFIG_FILE, 'utf-8'));
      const defaults = getDefaultOwnerConfig();
      const phones = Array.isArray(parsed.ownerPhones)
        ? parsed.ownerPhones.map((p) => String(p || '').trim()).filter(Boolean)
        : defaults.ownerPhones;
      return {
        ...defaults,
        ...parsed,
        ownerPhones: phones
      };
    }
  } catch (err) {
    console.warn('⚠️ [OwnerReport] Failed to load owner_report_config.json:', err?.message || err);
  }
  return getDefaultOwnerConfig();
}

export function saveOwnerReportConfig(patch = {}) {
  const current = loadOwnerReportConfig();
  const nextPhones = Array.isArray(patch.ownerPhones)
    ? patch.ownerPhones.map((p) => String(p || '').trim()).filter(Boolean)
    : current.ownerPhones;

  const updated = {
    ...current,
    ...patch,
    ownerPhones: nextPhones,
    language: patch.language === 'bilingual' ? 'bilingual' : (patch.language === 'en' ? 'en' : current.language),
    dailyTime: /^\d{2}:\d{2}$/.test(String(patch.dailyTime || '')) ? patch.dailyTime : current.dailyTime,
    monthlyTime: /^\d{2}:\d{2}$/.test(String(patch.monthlyTime || '')) ? patch.monthlyTime : current.monthlyTime,
    yearlyTime: /^\d{2}:\d{2}$/.test(String(patch.yearlyTime || '')) ? patch.yearlyTime : current.yearlyTime,
    templateName: typeof patch.templateName === 'string' && patch.templateName.trim()
      ? patch.templateName.trim()
      : (current.templateName || 'askar_owner_summary_v2'),
    updatedAt: getRegionalIsoString()
  };

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(OWNER_REPORT_CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf-8');
  } catch (err) {
    console.error('❌ [OwnerReport] Failed to save owner_report_config.json:', err?.message || err);
    throw err;
  }
  return updated;
}

export async function ensureOwnerReportLogTable() {
  if (tableEnsured) return;
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS OwnerReportLog (
        id TEXT PRIMARY KEY,
        reportType TEXT NOT NULL,
        periodKey TEXT NOT NULL,
        recipientPhone TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'SENT',
        triggerSource TEXT DEFAULT 'MANUAL',
        messageId TEXT,
        messagePreview TEXT,
        errorMessage TEXT,
        sentAt TEXT NOT NULL,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_owner_rep_lookup ON OwnerReportLog(reportType, periodKey, status);`);
    tableEnsured = true;
  } catch (err) {
    console.warn('⚠️ [OwnerReport] Log table init notice:', err?.message || err);
  }
}

export async function hasAlreadySentOwnerReport(reportType, periodKey) {
  await ensureOwnerReportLogTable();
  try {
    const res = await db.execute({
      sql: `SELECT id FROM OwnerReportLog WHERE reportType = ? AND periodKey = ? AND status IN ('SENT', 'SIMULATED') LIMIT 1`,
      args: [String(reportType).toUpperCase(), String(periodKey)]
    });
    return (res.rows || []).length > 0;
  } catch {
    return false;
  }
}

export async function getOwnerReportHistory(limit = 25) {
  await ensureOwnerReportLogTable();
  try {
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
    const res = await db.execute({
      sql: `SELECT id, reportType, periodKey, recipientPhone, status, triggerSource, messageId, messagePreview, errorMessage, sentAt
            FROM OwnerReportLog
            ORDER BY sentAt DESC
            LIMIT ?`,
      args: [safeLimit]
    });
    return res.rows || [];
  } catch {
    return [];
  }
}

function daysInMonth(yearNum, monthNum) {
  return new Date(yearNum, monthNum, 0).getDate();
}

function getPreviousMonth(yearNum, monthNum) {
  if (monthNum === 1) return { year: yearNum - 1, month: 12 };
  return { year: yearNum, month: monthNum - 1 };
}

function formatHumanDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-US', {
    timeZone: REGIONAL_TIMEZONE,
    weekday: 'long',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
}

function formatMonthTitle(yearNum, monthNum) {
  const dt = new Date(Date.UTC(yearNum, monthNum - 1, 15, 12, 0, 0));
  return dt.toLocaleDateString('en-US', {
    timeZone: REGIONAL_TIMEZONE,
    month: 'long',
    year: 'numeric'
  });
}

/**
 * Resolves exact Bahrain time bounds (+03:00) for daily, monthly, or yearly report + previous comparison period.
 */
export function resolveReportPeriods(type = 'daily', opts = {}) {
  const normalizedType = ['monthly', 'yearly'].includes(String(type).toLowerCase())
    ? String(type).toLowerCase()
    : 'daily';
  const nowParts = getRegionalParts();

  if (normalizedType === 'daily') {
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.date || ''))
      ? String(opts.date)
      : nowParts.dateOnly;
    const range = getRegionalDayRange(`${targetDate}T12:00:00${REGIONAL_OFFSET_STRING}`);
    const prevDt = new Date(range.startEpoch - 24 * 60 * 60 * 1000);
    const prevParts = getRegionalParts(prevDt);
    const prevRange = getRegionalDayRange(`${prevParts.dateOnly}T12:00:00${REGIONAL_OFFSET_STRING}`);

    return {
      reportType: 'DAILY',
      periodKey: targetDate,
      label: formatHumanDate(targetDate),
      shortLabel: targetDate,
      current: {
        startIso: range.startIso,
        endIso: range.endIso,
        startDateStr: targetDate,
        endDateStr: targetDate
      },
      previous: {
        startIso: prevRange.startIso,
        endIso: prevRange.endIso,
        label: 'Yesterday'
      }
    };
  }

  if (normalizedType === 'monthly') {
    let y = Number(nowParts.year);
    let m = Number(nowParts.month);
    if (/^\d{4}-\d{2}$/.test(String(opts.month || ''))) {
      const [yy, mm] = String(opts.month).split('-').map(Number);
      y = yy;
      m = mm;
    } else if (opts.usePreviousCompleted) {
      const prev = getPreviousMonth(y, m);
      y = prev.year;
      m = prev.month;
    }

    const mmStr = String(m).padStart(2, '0');
    const lastDay = String(daysInMonth(y, m)).padStart(2, '0');
    const prev = getPreviousMonth(y, m);
    const prevMmStr = String(prev.month).padStart(2, '0');
    const prevLastDay = String(daysInMonth(prev.year, prev.month)).padStart(2, '0');

    return {
      reportType: 'MONTHLY',
      periodKey: `${y}-${mmStr}`,
      label: `${formatMonthTitle(y, m)} (01–${lastDay} ${formatMonthTitle(y, m).slice(0, 3)})`,
      shortLabel: formatMonthTitle(y, m),
      current: {
        startIso: `${y}-${mmStr}-01T00:00:00.000${REGIONAL_OFFSET_STRING}`,
        endIso: `${y}-${mmStr}-${lastDay}T23:59:59.999${REGIONAL_OFFSET_STRING}`,
        startDateStr: `${y}-${mmStr}-01`,
        endDateStr: `${y}-${mmStr}-${lastDay}`
      },
      previous: {
        startIso: `${prev.year}-${prevMmStr}-01T00:00:00.000${REGIONAL_OFFSET_STRING}`,
        endIso: `${prev.year}-${prevMmStr}-${prevLastDay}T23:59:59.999${REGIONAL_OFFSET_STRING}`,
        label: formatMonthTitle(prev.year, prev.month)
      }
    };
  }

  // YEARLY
  let yearNum = Number(nowParts.year);
  if (/^\d{4}$/.test(String(opts.year || ''))) {
    yearNum = Number(opts.year);
  } else if (opts.usePreviousCompleted) {
    yearNum = yearNum - 1;
  }

  return {
    reportType: 'YEARLY',
    periodKey: String(yearNum),
    label: `Full Year ${yearNum}`,
    shortLabel: String(yearNum),
    current: {
      startIso: `${yearNum}-01-01T00:00:00.000${REGIONAL_OFFSET_STRING}`,
      endIso: `${yearNum}-12-31T23:59:59.999${REGIONAL_OFFSET_STRING}`,
      startDateStr: `${yearNum}-01-01`,
      endDateStr: `${yearNum}-12-31`
    },
    previous: {
      startIso: `${yearNum - 1}-01-01T00:00:00.000${REGIONAL_OFFSET_STRING}`,
      endIso: `${yearNum - 1}-12-31T23:59:59.999${REGIONAL_OFFSET_STRING}`,
      label: String(yearNum - 1)
    }
  };
}

function classifyPaymentType(rawType) {
  const raw = String(rawType || 'CASH').toUpperCase();
  if (['CREDIT', 'NFC_CREDIT', 'MESS_KHATA', 'KHATA', 'KHATA_CREDIT', 'CREDIT_PERSONAL', 'CREDIT_MESS'].includes(raw)) {
    return 'CREDIT';
  }
  if (['BENEFIT_PAY', 'BENEFITPAY', 'BENEFIT'].includes(raw)) {
    return 'BENEFIT_PAY';
  }
  if (['CARD', 'DEBIT_CARD', 'CREDIT_CARD'].includes(raw)) {
    return 'CARD';
  }
  return 'CASH';
}

function dateBetweenClause(col) {
  return `((${col} BETWEEN ? AND ?) OR (datetime(${col}) BETWEEN datetime(?) AND datetime(?)))`;
}

function dateRangeArgs(startIso, endIso) {
  return [startIso, endIso, startIso, endIso];
}

async function queryPeriodAggregate({ startIso, endIso }) {
  const args = dateRangeArgs(startIso, endIso);

  const [salesRes, itemsRes, voidRes, postTenderRes, khataRes, expRes] = await Promise.all([
    db.execute({
      sql: `SELECT id, total, totalAmount, vatTotal, totalVat, paymentType, createdAt
            FROM Sale
            WHERE ${dateBetweenClause('createdAt')}
              AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED'))`,
      args
    }),
    db.execute({
      sql: `SELECT i.saleId, i.productId, i.quantity, i.priceAtSale, i.costAtSale, i.vatAmount, p.name as productName, p.unitCost as productUnitCost, p.category
            FROM SaleItem i
            JOIN Sale s ON i.saleId = s.id
            LEFT JOIN Product p ON i.productId = p.id
            WHERE ${dateBetweenClause('s.createdAt')}
              AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))`,
      args
    }),
    db.execute({
      sql: `SELECT COUNT(*) as count, COALESCE(SUM(COALESCE(total, totalAmount, 0)), 0) as total
            FROM Sale
            WHERE ${dateBetweenClause('createdAt')}
              AND status = 'VOIDED'`,
      args
    }),
    db.execute({
      sql: `SELECT COUNT(*) as count FROM PostTenderVoidAlert WHERE ${dateBetweenClause('voidedAt')}`,
      args
    }).catch(() => ({ rows: [{ count: 0 }] })),
    db.execute({
      sql: `SELECT amount, type, reference, timestamp
            FROM KhataLedger
            WHERE ${dateBetweenClause('timestamp')}`,
      args
    }),
    db.execute({
      sql: `SELECT amount, type, category, description, createdAt
            FROM Expense
            WHERE ${dateBetweenClause('createdAt')}`,
      args
    })
  ]);

  const sales = salesRes.rows || [];
  const items = itemsRes.rows || [];
  const itemsBySale = new Map();
  items.forEach((it) => {
    if (!itemsBySale.has(it.saleId)) itemsBySale.set(it.saleId, []);
    itemsBySale.get(it.saleId).push(it);
  });

  let totalSales = 0;
  let totalVat = 0;
  let totalCogs = 0;
  let cashSales = 0;
  let cardSales = 0;
  let benefitSales = 0;
  let creditSales = 0;

  const dailyTotals = new Map();
  const monthlyTotals = new Map();
  const categoryTotals = new Map();

  for (const s of sales) {
    const amt = Number(s.total ?? s.totalAmount ?? 0);
    const vat = Number(s.vatTotal ?? s.totalVat ?? 0);
    totalSales += amt;
    totalVat += vat;

    const pType = classifyPaymentType(s.paymentType);
    if (pType === 'CASH') cashSales += amt;
    else if (pType === 'BENEFIT_PAY') benefitSales += amt;
    else if (pType === 'CARD') cardSales += amt;
    else if (pType === 'CREDIT') creditSales += amt;

    const p = getRegionalParts(s.createdAt);
    dailyTotals.set(p.dateOnly, (dailyTotals.get(p.dateOnly) || 0) + amt);
    const ym = `${p.year}-${p.month}`;
    monthlyTotals.set(ym, (monthlyTotals.get(ym) || 0) + amt);

    const saleItems = itemsBySale.get(s.id) || [];
    if (saleItems.length > 0) {
      for (const it of saleItems) {
        const qty = Number(it.quantity) || 1;
        const unitCost = Number(it.costAtSale || it.productUnitCost || 0);
        const lineRevenue = Number(it.priceAtSale || 0) * qty;
        totalCogs += unitCost > 0 ? unitCost * qty : lineRevenue * 0.78;

        const cat = String(it.category || 'GROCERY').trim();
        categoryTotals.set(cat, (categoryTotals.get(cat) || 0) + lineRevenue);
      }
    } else if (amt > 0) {
      totalCogs += amt * 0.78;
    }
  }

  // Khata credit granted vs collected (split Cash vs Bank/BenefitPay)
  let creditGiven = 0;
  let creditCollected = 0;
  let creditCollectedCash = 0;
  let creditCollectedBank = 0;

  for (const row of khataRes.rows || []) {
    const amt = Number(row.amount || 0);
    const t = String(row.type || '').toUpperCase();
    const ref = String(row.reference || '').toUpperCase();

    if (t === 'VOID_REVERSAL') continue;

    if (amt < 0 || t === 'PAYMENT' || t === 'SETTLEMENT') {
      const absAmt = Math.abs(amt);
      creditCollected += absAmt;
      if (ref.includes('BENEFIT') || ref.includes('CARD') || ref.includes('BANK') || ref.includes('TRANSFER')) {
        creditCollectedBank += absAmt;
      } else {
        creditCollectedCash += absAmt;
      }
    } else if (amt > 0) {
      creditGiven += amt;
    }
  }

  // Shop expenses vs Owner personal withdrawals
  let businessExpenses = 0;
  let personalWithdrawals = 0;
  const topExpenseCategories = new Map();

  for (const exp of expRes.rows || []) {
    const amt = Number(exp.amount || 0);
    const eType = String(exp.type || 'BUSINESS').toUpperCase();
    if (eType === 'PERSONAL') {
      personalWithdrawals += amt;
    } else {
      businessExpenses += amt;
      const cat = String(exp.category || 'General').trim();
      topExpenseCategories.set(cat, (topExpenseCategories.get(cat) || 0) + amt);
    }
  }

  const pnl = calcProfitAndLoss({
    grossRevenue: totalSales,
    totalVat,
    cogs: totalCogs,
    businessExpenses,
    personalWithdrawals
  });

  // Top & slowest breakdowns
  let bestDay = null;
  for (const [dateStr, val] of dailyTotals.entries()) {
    if (!bestDay || val > bestDay.total) {
      bestDay = { date: dateStr, label: formatHumanDate(dateStr), total: roundBhd(val) };
    }
  }

  let bestMonth = null;
  let slowestMonth = null;
  for (const [ym, val] of monthlyTotals.entries()) {
    const [yy, mm] = ym.split('-').map(Number);
    const entry = { month: ym, label: formatMonthTitle(yy, mm), total: roundBhd(val) };
    if (!bestMonth || val > bestMonth.total) bestMonth = entry;
    if (!slowestMonth || val < slowestMonth.total) slowestMonth = entry;
  }

  const topCategories = Array.from(categoryTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, total]) => ({ name, total: roundBhd(total) }));

  const topExpenses = Array.from(topExpenseCategories.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, total]) => ({ name, total: roundBhd(total) }));

  return {
    billCount: sales.length,
    totalSales: roundBhd(totalSales),
    netRevenue: pnl.netRevenue,
    avgBillValue: sales.length > 0 ? roundBhd(totalSales / sales.length) : 0,
    totalVat: roundBhd(totalVat),
    cashSales: roundBhd(cashSales),
    cardSales: roundBhd(cardSales),
    benefitSales: roundBhd(benefitSales),
    bankSales: roundBhd(cardSales + benefitSales),
    creditSales: roundBhd(creditSales),
    creditGiven: roundBhd(creditGiven),
    creditCollected: roundBhd(creditCollected),
    creditCollectedCash: roundBhd(creditCollectedCash),
    creditCollectedBank: roundBhd(creditCollectedBank),
    businessExpenses: roundBhd(businessExpenses),
    personalWithdrawals: roundBhd(personalWithdrawals),
    cogs: pnl.cogs,
    goodsProfit: pnl.grossProfit,
    grossMarginPct: pnl.grossMarginPct,
    netProfit: pnl.operatingProfit,
    netMarginPct: pnl.operatingMarginPct,
    cancelledBillsCount: Number(voidRes.rows?.[0]?.count || 0),
    cancelledBillsTotal: roundBhd(Number(voidRes.rows?.[0]?.total || 0)),
    postTenderAlertsCount: Number(postTenderRes.rows?.[0]?.count || 0),
    bestDay,
    bestMonth,
    slowestMonth,
    activeMonthsCount: monthlyTotals.size,
    topCategories,
    topExpenses
  };
}

/**
 * Generates plain-language store performance data for Daily, Monthly, or Yearly Owner Reports.
 */
export async function generateOwnerReportData(type = 'daily', opts = {}) {
  const config = loadOwnerReportConfig();
  const periods = resolveReportPeriods(type, opts);
  const args = dateRangeArgs(periods.current.startIso, periods.current.endIso);
  const thirtyDaysAgoIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [
    currentStats,
    prevStats,
    pendingDebtRes,
    overdueDebtRes,
    lowStockSummaryRes,
    lowStockRes,
    closedShiftsRes,
    openShiftRes
  ] = await Promise.all([
    queryPeriodAggregate(periods.current),
    queryPeriodAggregate(periods.previous),
    db.execute(`SELECT COALESCE(SUM(balance), 0) as total, COUNT(*) as count FROM Customer WHERE balance > 0.001`),
    db.execute({
      sql: `SELECT COUNT(*) as count, COALESCE(SUM(balance), 0) as total
            FROM Customer
            WHERE balance > 0.001 AND (updatedAt IS NULL OR updatedAt < ?)`,
      args: [thirtyDaysAgoIso]
    }),
    db.execute({
      sql: `SELECT
              COUNT(*) as totalCount,
              SUM(CASE WHEN COALESCE(stockQuantity, 0) <= 0 THEN 1 ELSE 0 END) as outOfStockCount,
              SUM(CASE WHEN COALESCE(stockQuantity, 0) > 0 THEN 1 ELSE 0 END) as lowOnlyCount
            FROM Product
            WHERE COALESCE(stockQuantity, 0) <= COALESCE(minThreshold, ?)
              AND TRIM(COALESCE(name, '')) != ''
              AND LOWER(name) NOT LIKE 'test%'
              AND LOWER(name) NOT LIKE 'trace%'
              AND LOWER(name) NOT LIKE 'debug%'`,
      args: [config.lowStockLimit || 5]
    }),
    db.execute({
      sql: `SELECT name, stockQuantity, minThreshold
            FROM Product
            WHERE COALESCE(stockQuantity, 0) <= COALESCE(minThreshold, ?)
              AND TRIM(COALESCE(name, '')) != ''
              AND LOWER(name) NOT LIKE 'test%'
              AND LOWER(name) NOT LIKE 'trace%'
              AND LOWER(name) NOT LIKE 'debug%'
            ORDER BY CASE WHEN COALESCE(stockQuantity, 0) <= 0 THEN 0 ELSE 1 END ASC, stockQuantity ASC, name ASC
            LIMIT 8`,
      args: [config.lowStockLimit || 5]
    }),
    db.execute({
      sql: `SELECT id, starting_cash, expected_cash, actual_cash, variance, closed_at
            FROM ShiftSession
            WHERE status = 'CLOSED' AND ${dateBetweenClause('closed_at')}
            ORDER BY closed_at DESC`,
      args
    }).catch(() => ({ rows: [] })),
    db.execute(`SELECT id, openingCash, openedAt FROM Shift WHERE status = 'OPEN' ORDER BY openedAt DESC LIMIT 1`).catch(() => ({ rows: [] }))
  ]);

  const totalPendingMarketCredit = roundBhd(Number(pendingDebtRes.rows?.[0]?.total || 0));
  const pendingDebtorsCount = Number(pendingDebtRes.rows?.[0]?.count || 0);
  const overdueCustomersCount = Number(overdueDebtRes.rows?.[0]?.count || 0);
  const overdueTotal = roundBhd(Number(overdueDebtRes.rows?.[0]?.total || 0));

  const lowStockItems = (lowStockRes.rows || []).map((r) => ({
    name: String(r.name || 'Item'),
    stockQuantity: Number(r.stockQuantity || 0),
    minThreshold: Number(r.minThreshold ?? (config.lowStockLimit || 5))
  }));
  const totalLowStockCount = Number(lowStockSummaryRes.rows?.[0]?.totalCount || lowStockItems.length);
  const outOfStockCount = Number(lowStockSummaryRes.rows?.[0]?.outOfStockCount || 0);
  const lowOnlyCount = Number(lowStockSummaryRes.rows?.[0]?.lowOnlyCount || Math.max(0, totalLowStockCount - outOfStockCount));

  // Cash box check (combines closed shifts variance + expected flow)
  const closedShifts = closedShiftsRes.rows || [];
  let totalExpectedDrawer = 0;
  let totalCountedCash = 0;
  let totalCashDifference = 0;
  let hasClosedShift = closedShifts.length > 0;

  for (const sh of closedShifts) {
    totalExpectedDrawer += Number(sh.expected_cash || 0);
    totalCountedCash += Number(sh.actual_cash || 0);
    totalCashDifference += Number(sh.variance || 0);
  }

  // Fallback expected cash in drawer from sales + khata cash - expenses when shift is still open
  const estimatedDrawerFromFlow = roundBhd(
    Math.max(0, currentStats.cashSales + currentStats.creditCollectedCash - currentStats.businessExpenses)
  );

  const expectedDrawerCash = hasClosedShift ? roundBhd(totalExpectedDrawer) : estimatedDrawerFromFlow;
  const countedDrawerCash = hasClosedShift ? roundBhd(totalCountedCash) : null;
  const cashDifference = hasClosedShift ? roundBhd(totalCashDifference) : null;

  // Comparison vs previous period
  const salesDelta = roundBhd(currentStats.totalSales - prevStats.totalSales);
  const salesDeltaPct = prevStats.totalSales > 0
    ? Number(((salesDelta / prevStats.totalSales) * 100).toFixed(1))
    : null;

  return {
    reportType: periods.reportType,
    periodKey: periods.periodKey,
    periodLabel: periods.label,
    shortLabel: periods.shortLabel,
    previousPeriodLabel: periods.previous.label,
    storeName: config.storeName || 'Askar Supermarket',
    generatedAt: getRegionalIsoString(),
    stats: currentStats,
    comparison: {
      previousTotalSales: prevStats.totalSales,
      salesDelta,
      salesDeltaPct
    },
    khataOverall: {
      totalPendingMarketCredit,
      pendingDebtorsCount,
      overdueCustomersCount,
      overdueTotal
    },
    cashBox: {
      hasClosedShift,
      shiftStillOpen: (openShiftRes.rows || []).length > 0,
      closedShiftsCount: closedShifts.length,
      expectedDrawerCash,
      countedDrawerCash,
      cashDifference
    },
    lowStock: {
      count: totalLowStockCount,
      outOfStockCount,
      lowOnlyCount,
      items: lowStockItems
    },
    safety: {
      cancelledBillsCount: currentStats.cancelledBillsCount,
      cancelledBillsTotal: currentStats.cancelledBillsTotal,
      postTenderAlertsCount: currentStats.postTenderAlertsCount,
      hasWarning:
        currentStats.cancelledBillsCount > (config.voidAlertThreshold || 3) ||
        currentStats.postTenderAlertsCount > 0 ||
        (cashDifference !== null && cashDifference < -1)
    }
  };
}

function buildComparisonLine(comparison, bilingual) {
  const { salesDelta, salesDeltaPct, previousTotalSales } = comparison;
  if (previousTotalSales <= 0) return '';
  const isUp = salesDelta >= 0;
  const arrow = isUp ? '📈' : '📉';
  const word = isUp ? 'UP' : 'DOWN';
  const arWord = isUp ? '(ارتفاع)' : '(انخفاض)';
  const sign = isUp ? '+' : '-';
  const pctText = salesDeltaPct !== null ? ` (${isUp ? '+' : ''}${salesDeltaPct}%)` : '';
  return bilingual
    ? `${arrow} *Vs ${comparison.previousPeriodLabel || 'Last Period'} ${arWord}:* ${word} ${sign}BD ${formatBhd(Math.abs(salesDelta))}${pctText}`
    : `${arrow} *Compared to ${comparison.previousPeriodLabel}:* ${word} ${sign}BD ${formatBhd(Math.abs(salesDelta))}${pctText}`;
}

/**
 * Formats Report Data into an elder-friendly plain-language WhatsApp message.
 */
export function formatOwnerWhatsAppMessage(reportData, language = 'en') {
  const bilingual = language === 'bilingual';
  const s = reportData.stats;
  const k = reportData.khataOverall;
  const box = reportData.cashBox;
  const sep = '━━━━━━━━━━━━━━━━━━';

  const lines = [];

  if (reportData.reportType === 'DAILY') {
    const lowStock = reportData.lowStock || { count: 0, outOfStockCount: 0, lowOnlyCount: 0, items: [] };
    lines.push(`🏪 *${reportData.storeName.toUpperCase()} — TODAY'S SUMMARY*`);
    if (bilingual) lines.push(`*(ملخص مبيعات اليوم — أسواق عسكر)*`);
    lines.push(`📅 ${reportData.periodLabel}`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📈 *REVENUE ANALYSIS (تحليل المبيعات)*` : `📈 *REVENUE ANALYSIS*`);
    lines.push(bilingual
      ? `💰 *TOTAL SALES TODAY (إجمالي المبيعات):* BD ${formatBhd(s.totalSales)} (${s.billCount} bills)`
      : `💰 *TOTAL SALES TODAY:* BD ${formatBhd(s.totalSales)} (${s.billCount} bills)`);
    lines.push(bilingual
      ? `🧾 *Average Bill (متوسط الفاتورة):* BD ${formatBhd(s.avgBillValue)} | VAT: BD ${formatBhd(s.totalVat)}`
      : `🧾 *Average Bill:* BD ${formatBhd(s.avgBillValue)} | VAT: BD ${formatBhd(s.totalVat)}`);
    const cmp = buildComparisonLine({ ...reportData.comparison, previousPeriodLabel: reportData.previousPeriodLabel }, bilingual);
    if (cmp) lines.push(cmp);
    if ((s.topCategories || []).length > 0) {
      lines.push(`🏆 *Top Categories:* ${s.topCategories.slice(0, 3).map((c) => `${c.name} (BD ${formatBhd(c.total)})`).join(', ')}`);
    }

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `💵 *CASH, BANK & KHATA SALES (تفصيل المبيعات)*` : `💵 *CASH, BANK & KHATA SALES*`);
    lines.push(bilingual
      ? `• Cash Sales (مبيعات كاش): BD ${formatBhd(s.cashSales)}`
      : `• Cash Sales: BD ${formatBhd(s.cashSales)}`);
    lines.push(bilingual
      ? `• Bank Sales / Card + BenefitPay (البنك والبطاقة): BD ${formatBhd(s.bankSales)}`
      : `• Bank Sales (Card & BenefitPay): BD ${formatBhd(s.bankSales)}`);
    lines.push(bilingual
      ? `• Khata Credit Sales (مبيعات آجل / دفتر): BD ${formatBhd(s.creditSales)}`
      : `• Khata Credit Sales: BD ${formatBhd(s.creditSales)}`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📒 *KHATA PAYMENTS & CREDIT (الآجل والتحصيل اليوم)*` : `📒 *KHATA PAYMENTS & CREDIT*`);
    lines.push(`• New Khata Credit Added: BD ${formatBhd(s.creditGiven)}`);
    lines.push(`• Khata Payments Collected: BD ${formatBhd(s.creditCollected)}`);
    if (s.creditCollected > 0) {
      lines.push(`  ↳ In Cash: BD ${formatBhd(s.creditCollectedCash)} | By Bank: BD ${formatBhd(s.creditCollectedBank)}`);
    }
    lines.push(bilingual
      ? `• *Total Market Credit Still Owed (إجمالي الديون بالسوق):* BD ${formatBhd(k.totalPendingMarketCredit)} (${k.pendingDebtorsCount} customers)`
      : `• *Total Market Credit Still Owed:* BD ${formatBhd(k.totalPendingMarketCredit)} (${k.pendingDebtorsCount} customers)`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📦 *CASH BOX CHECK (مراجعة صندوق الكاش)*` : `📦 *CASH BOX CHECK (MUST BE IN DRAWER)*`);
    if (box.hasClosedShift && box.countedDrawerCash !== null) {
      lines.push(`👉 *Expected Cash in Drawer:* BD ${formatBhd(box.expectedDrawerCash)}`);
      lines.push(`👉 *Cashier Counted:* BD ${formatBhd(box.countedDrawerCash)}`);
      const diff = box.cashDifference || 0;
      if (Math.abs(diff) <= 0.5) {
        lines.push(`✅ *Cash Matched Cleanly* (Diff: BD ${formatBhd(diff)})`);
      } else if (diff < 0) {
        lines.push(`⚠️ *Difference:* -BD ${formatBhd(Math.abs(diff))} (Short by ${formatBhd(Math.abs(diff))})`);
      } else {
        lines.push(`ℹ️ *Difference:* +BD ${formatBhd(diff)} (Extra in drawer)`);
      }
    } else {
      lines.push(`👉 *Expected Cash So Far:* BD ${formatBhd(box.expectedDrawerCash)}`);
      lines.push(`ℹ️ Shift still open — cashier has not closed the drawer count yet.`);
    }

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📊 *PROFIT & MARGIN (الأرباح ونسبة الربح)*` : `📊 *PROFIT & MARGIN (ESTIMATE)*`);
    lines.push(`• Net Sales (excl. VAT): BD ${formatBhd(s.netRevenue)}`);
    lines.push(`• Goods Profit: BD ${formatBhd(s.goodsProfit)} (${s.grossMarginPct || '0%'} margin on goods)`);
    lines.push(`• Minus Shop Expenses Paid: BD ${formatBhd(s.businessExpenses)}`);
    if ((s.topExpenses || []).length > 0) {
      lines.push(`  ↳ (${s.topExpenses.map((e) => `${e.name}: BD ${formatBhd(e.total)}`).join(', ')})`);
    }
    if (s.personalWithdrawals > 0) {
      lines.push(`• Owner Personal Cash Taken: BD ${formatBhd(s.personalWithdrawals)}`);
    }
    lines.push(bilingual
      ? `• *Net Profit Today (صافي الربح):* BD ${formatBhd(s.netProfit)} (${s.netMarginPct || '0%'} net profit margin) ✅`
      : `• *Net Profit Today:* BD ${formatBhd(s.netProfit)} (${s.netMarginPct || '0%'} net profit margin) ✅`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📦 *STOCK DETAILS (تفاصيل المخزون)*` : `📦 *STOCK DETAILS*`);
    if (lowStock.count <= 0) {
      lines.push(`✅ All active items have healthy stock levels.`);
    } else {
      lines.push(`• Out of Stock: ${lowStock.outOfStockCount || 0} item(s) | Low Stock: ${lowStock.lowOnlyCount || 0} item(s) (${lowStock.count} total)`);
      const previewList = (lowStock.items || []).slice(0, 5).map((x) => `${x.name} (${x.stockQuantity})`).join(', ');
      if (previewList) {
        lines.push(`• Watchlist: ${previewList}`);
      }
    }

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `🛡️ *SHOP SAFETY CHECK (فحص الأمان)*` : `🛡️ *SHOP SAFETY CHECK*`);
    const cancelNote = s.cancelledBillsCount > 3 ? '⚠️ Check' : 'Normal ✅';
    lines.push(`• Cancelled Bills: ${s.cancelledBillsCount} bills (BD ${formatBhd(s.cancelledBillsTotal)}) — ${cancelNote}`);
    if (reportData.safety.postTenderAlertsCount > 0) {
      lines.push(`⚠️ Cash Drawer Alerts: ${reportData.safety.postTenderAlertsCount} bill(s) cancelled right after payment — please check.`);
    } else if (!reportData.safety.hasWarning) {
      lines.push(`✅ Cash and billing checks look clean today.`);
    }

    lines.push('');
    lines.push(`Good night 🌙`);
    return lines.join('\n');
  }

  if (reportData.reportType === 'MONTHLY') {
    lines.push(`🏪 *${reportData.storeName.toUpperCase()} — MONTHLY REPORT*`);
    if (bilingual) lines.push(`*(التقرير الشهري — أسواق عسكر)*`);
    lines.push(`🗓️ ${reportData.periodLabel}`);
    lines.push('');
    lines.push(bilingual
      ? `💰 *TOTAL MONTH SALES (مبيعات الشهر):* BD ${formatBhd(s.totalSales)}`
      : `💰 *TOTAL MONTH SALES:* BD ${formatBhd(s.totalSales)}`);
    lines.push(`🧾 *Total Bills Served:* ${s.billCount.toLocaleString('en-US')} bills (Avg: BD ${formatBhd(s.avgBillValue)}/bill)`);
    const cmp = buildComparisonLine({ ...reportData.comparison, previousPeriodLabel: reportData.previousPeriodLabel }, bilingual);
    if (cmp) lines.push(cmp);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `💵 *TOTAL COLLECTION BREAKDOWN (تفصيل التحصيل)*` : `💵 *TOTAL COLLECTION BREAKDOWN*`);
    lines.push(`• Cash Received: BD ${formatBhd(s.cashSales)}`);
    lines.push(`• Bank (Card + BenefitPay): BD ${formatBhd(s.bankSales)}`);
    lines.push(`• Credit Given (Khata): BD ${formatBhd(s.creditSales)}`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `📒 *KHATA STATUS (وضع الديون والآجل)*` : `📒 *KHATA (MARKET CREDIT) STATUS*`);
    lines.push(`• Credit Given This Month: BD ${formatBhd(s.creditGiven)}`);
    lines.push(`• Credit Collected This Month: BD ${formatBhd(s.creditCollected)}`);
    lines.push(`• *Total Pending in Market:* BD ${formatBhd(k.totalPendingMarketCredit)} (${k.pendingDebtorsCount} customers)`);
    if (k.overdueCustomersCount > 0) {
      lines.push(`⚠️ Overdue > 30 Days: ${k.overdueCustomersCount} customers (BD ${formatBhd(k.overdueTotal)})`);
    }

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `💸 *EXPENSES & PROFIT SUMMARY (المصاريف والأرباح)*` : `💸 *EXPENSES & PROFIT SUMMARY*`);
    lines.push(`• Profit from Sales (after item cost): BD ${formatBhd(s.goodsProfit)} (${s.grossMarginPct || '0%'} margin on goods)`);
    lines.push(`• Total Shop Expenses Paid: BD ${formatBhd(s.businessExpenses)}`);
    if (s.personalWithdrawals > 0) {
      lines.push(`• Owner Personal Cash Taken: BD ${formatBhd(s.personalWithdrawals)}`);
    }
    lines.push(bilingual
      ? `• *Final Month Profit (صافي ربح الشهر):* BD ${formatBhd(s.netProfit)} (${s.netMarginPct || '0%'} net profit margin) ✅`
      : `• *Final Month Profit:* BD ${formatBhd(s.netProfit)} (${s.netMarginPct || '0%'} net profit margin) ✅`);

    lines.push('');
    lines.push(sep);
    lines.push(bilingual ? `🏆 *MONTH HIGHLIGHTS (أبرز نتائج الشهر)*` : `🏆 *BEST DAY & TOP CATEGORIES*`);
    if (s.bestDay) {
      lines.push(`• Best Sales Day: ${s.bestDay.label} (BD ${formatBhd(s.bestDay.total)})`);
    }
    if (s.topCategories.length > 0) {
      lines.push(`• Top Categories: ${s.topCategories.map((c) => c.name).join(', ')}`);
    }
    if (box.cashDifference !== null) {
      lines.push(`• Full Month Cash Box Difference: ${box.cashDifference >= 0 ? '+' : '-'}BD ${formatBhd(Math.abs(box.cashDifference))}`);
    }

    return lines.join('\n');
  }

  // YEARLY
  lines.push(`🏪 *${reportData.storeName.toUpperCase()} — YEARLY REPORT*`);
  if (bilingual) lines.push(`*(التقرير السنوي الشامل — أسواق عسكر)*`);
  lines.push(`📆 ${reportData.periodLabel}`);
  lines.push('');
  lines.push(bilingual
    ? `💰 *TOTAL YEAR SALES (إجمالي مبيعات السنة):* BD ${formatBhd(s.totalSales)}`
    : `💰 *TOTAL YEAR SALES:* BD ${formatBhd(s.totalSales)}`);
  const cmp = buildComparisonLine({ ...reportData.comparison, previousPeriodLabel: reportData.previousPeriodLabel }, bilingual);
  if (cmp) lines.push(cmp);
  lines.push(`🧾 *Total Bills Served:* ${s.billCount.toLocaleString('en-US')} customers`);

  lines.push('');
  lines.push(sep);
  lines.push(bilingual ? `💵 *YEARLY MONEY SUMMARY (ملخص الأموال السنوي)*` : `💵 *YEARLY MONEY SUMMARY*`);
  lines.push(`• Cash Collected (Sales): BD ${formatBhd(s.cashSales)}`);
  lines.push(`• Bank (Card + BenefitPay): BD ${formatBhd(s.bankSales)}`);
  lines.push(`• Credit Balance Left in Market: BD ${formatBhd(k.totalPendingMarketCredit)}`);

  lines.push('');
  lines.push(sep);
  lines.push(bilingual ? `💸 *PROFIT & EXPENSES (الأرباح والمصاريف)*` : `💸 *PROFIT & EXPENSES (FULL YEAR)*`);
  lines.push(`• Profit on Goods Sold: BD ${formatBhd(s.goodsProfit)}`);
  lines.push(`• Total Shop Expenses Paid: BD ${formatBhd(s.businessExpenses)}`);
  lines.push(`• Total VAT Collected (NBR): BD ${formatBhd(s.totalVat)}`);
  lines.push(bilingual
    ? `• *TOTAL NET PROFIT (صافي ربح السنة):* BD ${formatBhd(s.netProfit)} ✅`
    : `• *TOTAL NET PROFIT (YOUR EARNING):* BD ${formatBhd(s.netProfit)} ✅`);

  lines.push('');
  lines.push(sep);
  lines.push(bilingual ? `📅 *MONTH BY MONTH HIGHLIGHTS (أفضل وأقل شهر)*` : `📅 *MONTH BY MONTH HIGHLIGHTS*`);
  if (s.bestMonth) {
    lines.push(`• Best Month: ${s.bestMonth.label} (BD ${formatBhd(s.bestMonth.total)})`);
  }
  if (s.slowestMonth && s.slowestMonth.month !== s.bestMonth?.month) {
    lines.push(`• Slowest Month: ${s.slowestMonth.label} (BD ${formatBhd(s.slowestMonth.total)})`);
  }
  const avgMonth = s.activeMonthsCount > 0 ? s.totalSales / s.activeMonthsCount : s.totalSales;
  lines.push(`• Monthly Average Sales: BD ${formatBhd(avgMonth)}`);
  lines.push('');
  lines.push(`May the new year bring even more Barakah & growth 🤲`);

  return lines.join('\n');
}

export function buildWaMeLinks(phones, messageText) {
  return (phones || [])
    .map((raw) => {
      const normalized = normalizeBahrainPhone(raw);
      if (!normalized) return null;
      return {
        rawPhone: raw,
        normalizedPhone: normalized,
        url: `https://wa.me/${normalized}?text=${encodeURIComponent(messageText)}`
      };
    })
    .filter(Boolean);
}

function sanitizeTemplateParam(val) {
  const cleaned = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{5,}/g, '    ')
    .trim();
  return cleaned || '-';
}

/**
 * Builds human-readable safety status shared across WhatsApp template versions.
 */
function buildSafetyStatusSummary(reportData) {
  const s = reportData?.stats || {};
  const cashBox = reportData?.cashBox || {};
  const notes = [];
  if (cashBox.hasClosedShift && Math.abs(Number(cashBox.cashDifference || 0)) > 0.005) {
    const diff = Number(cashBox.cashDifference || 0);
    notes.push(`Cash diff ${diff >= 0 ? '+' : ''}BD ${formatBhd(diff)}`);
  }
  if ((reportData?.safety?.postTenderAlertsCount || 0) > 0) {
    notes.push(`${reportData.safety.postTenderAlertsCount} post-tender alert(s)`);
  }
  if ((s.cancelledBillsCount || 0) > 3) {
    notes.push(`${s.cancelledBillsCount} cancelled bills`);
  }
  if ((reportData?.lowStock?.count || 0) > 0) {
    notes.push(`${reportData.lowStock.count} low-stock item(s)`);
  }
  return notes.length > 0 ? notes.join('; ') : 'Cash matched cleanly';
}

function getSummaryTitle(reportData) {
  if (reportData?.reportType === 'MONTHLY') return 'Monthly Summary';
  if (reportData?.reportType === 'YEARLY') return 'Yearly Summary';
  return 'Daily Summary';
}

function getDrawerCashValue(reportData) {
  const s = reportData?.stats || {};
  const cashBox = reportData?.cashBox || {};
  if (cashBox.hasClosedShift) return Number(cashBox.expectedDrawerCash || 0);
  if (cashBox.expectedDrawerCash !== undefined && cashBox.expectedDrawerCash !== null) {
    return Number(cashBox.expectedDrawerCash || 0);
  }
  return Number(s.cashSales || 0);
}

/**
 * Builds the 9 ordered body parameters for the Meta-approved `askar_owner_summary` (v1) template.
 */
export function buildOwnerSummaryTemplateParams(reportData) {
  const s = reportData?.stats || {};
  const k = reportData?.khataOverall || {};

  return [
    getSummaryTitle(reportData),
    reportData?.periodLabel || reportData?.periodKey || '-',
    formatBhd(s.totalSales),
    `${Number(s.billCount || 0).toLocaleString('en-US')} bills`,
    formatBhd(getDrawerCashValue(reportData)),
    formatBhd(s.bankSales),
    formatBhd(s.netProfit),
    formatBhd(k.totalPendingMarketCredit),
    buildSafetyStatusSummary(reportData)
  ].map(sanitizeTemplateParam);
}

/**
 * Builds the 16 ordered body parameters for the expanded `askar_owner_summary_v2` Meta template
 * covering Revenue Analysis, Cash Sales, Khata Credit Sales, Khata Payments, Profit Margin, and Stock Details.
 */
export function buildOwnerSummaryV2TemplateParams(reportData) {
  const s = reportData?.stats || {};
  const k = reportData?.khataOverall || {};
  const cmp = reportData?.comparison || {};
  const lowStock = reportData?.lowStock || {};

  let comparisonSummary = 'No prior period baseline';
  if (Number(cmp.previousTotalSales || 0) > 0) {
    const delta = Number(cmp.salesDelta || 0);
    const isUp = delta >= 0;
    const sign = isUp ? '+' : '-';
    const pct = cmp.salesDeltaPct !== null && cmp.salesDeltaPct !== undefined
      ? ` (${isUp ? '+' : ''}${cmp.salesDeltaPct}%)`
      : '';
    const prevLabel = reportData?.previousPeriodLabel || 'previous';
    comparisonSummary = `${isUp ? 'UP' : 'DOWN'} ${sign}BD ${formatBhd(Math.abs(delta))}${pct} vs ${prevLabel}`;
  }

  const topCategoriesSummary = (s.topCategories || []).length > 0
    ? s.topCategories.slice(0, 3).map((c) => `${c.name} (BD ${formatBhd(c.total)})`).join(', ')
    : 'No category breakdown';

  const khataSalesText = Math.abs(Number(s.creditGiven || 0) - Number(s.creditSales || 0)) > 0.005
    ? `${formatBhd(s.creditSales)} (Total Debits: BD ${formatBhd(s.creditGiven)})`
    : formatBhd(s.creditSales);

  const khataCollectedText = Number(s.creditCollected || 0) > 0
    ? `${formatBhd(s.creditCollected)} (Cash: BD ${formatBhd(s.creditCollectedCash)}, Bank: BD ${formatBhd(s.creditCollectedBank)})`
    : formatBhd(0);

  const pendingText = `${formatBhd(k.totalPendingMarketCredit)} (${Number(k.pendingDebtorsCount || 0)} customers)`;

  const profitMarginSummary = `Goods BD ${formatBhd(s.goodsProfit)} (${s.grossMarginPct || '0%'} gross) | Net BD ${formatBhd(s.netProfit)} (${s.netMarginPct || '0%'} net) | Exp BD ${formatBhd(s.businessExpenses)}`;

  let stockSummary = 'All stock levels healthy';
  if (Number(lowStock.count || 0) > 0) {
    const outCount = Number(lowStock.outOfStockCount || 0);
    const lowCount = Number(lowStock.lowOnlyCount || Math.max(0, Number(lowStock.count || 0) - outCount));
    const names = (lowStock.items || []).slice(0, 3).map((item) => `${item.name} (${item.stockQuantity})`).join(', ');
    stockSummary = `${outCount} out of stock, ${lowCount} low${names ? ` (${names})` : ''}`;
  }

  const safetyNotes = [];
  const cashBox = reportData?.cashBox || {};
  if (cashBox.hasClosedShift && Math.abs(Number(cashBox.cashDifference || 0)) > 0.005) {
    const diff = Number(cashBox.cashDifference || 0);
    safetyNotes.push(`Cash diff ${diff >= 0 ? '+' : ''}BD ${formatBhd(diff)}`);
  } else {
    safetyNotes.push(cashBox.hasClosedShift ? 'Cash matched cleanly' : 'Shift open');
  }
  safetyNotes.push(`${Number(s.cancelledBillsCount || 0)} cancelled bills`);
  if ((reportData?.safety?.postTenderAlertsCount || 0) > 0) {
    safetyNotes.push(`${reportData.safety.postTenderAlertsCount} post-tender alerts`);
  }

  return [
    getSummaryTitle(reportData),
    reportData?.periodLabel || reportData?.periodKey || '-',
    formatBhd(s.totalSales),
    `${Number(s.billCount || 0).toLocaleString('en-US')} bills`,
    formatBhd(s.avgBillValue),
    comparisonSummary,
    topCategoriesSummary,
    formatBhd(s.cashSales),
    formatBhd(s.bankSales),
    khataSalesText,
    khataCollectedText,
    formatBhd(getDrawerCashValue(reportData)),
    pendingText,
    profitMarginSummary,
    stockSummary,
    safetyNotes.join('; ')
  ].map(sanitizeTemplateParam);
}

async function sendTemplateWithLangFallback(phone, templateName, params, templateLang = 'en') {
  let res = await sendWhatsAppTemplateMessage(phone, templateName, params, templateLang);
  if (!res.success && templateLang === 'en' && /132001|translation|language/i.test(String(res.error || ''))) {
    res = await sendWhatsAppTemplateMessage(phone, templateName, params, 'en_US');
  }
  return res;
}

/**
 * Generates and dispatches the Owner Report over WhatsApp Cloud API, logging delivery status cleanly.
 */
export async function dispatchOwnerReport(options = {}) {
  const {
    type = 'daily',
    date,
    month,
    year,
    language,
    phoneOverride,
    triggerSource = 'MANUAL',
    force = false,
    usePreviousCompleted = false
  } = options;

  await ensureOwnerReportLogTable();
  const config = loadOwnerReportConfig();
  const lang = language || config.language || 'en';
  const reportData = await generateOwnerReportData(type, {
    date,
    month,
    year,
    usePreviousCompleted
  });

  if (!force) {
    const alreadySent = await hasAlreadySentOwnerReport(reportData.reportType, reportData.periodKey);
    if (alreadySent) {
      return {
        success: true,
        skippedDuplicate: true,
        reportType: reportData.reportType,
        periodKey: reportData.periodKey,
        reason: `${reportData.reportType} report for ${reportData.periodKey} was already sent.`
      };
    }
  }

  const messageText = formatOwnerWhatsAppMessage(reportData, lang);
  const recipients = phoneOverride
    ? String(phoneOverride).split(',').map((s) => s.trim()).filter(Boolean)
    : config.ownerPhones;

  const waMeLinks = buildWaMeLinks(recipients, messageText);

  if (!recipients || recipients.length === 0) {
    return {
      success: false,
      error: 'No owner WhatsApp phone number is configured yet. Add an owner number first.',
      reportData,
      messageText,
      waMeLinks
    };
  }

  const templateName = String(
    process.env.OWNER_WHATSAPP_TEMPLATE_NAME || config.templateName || 'askar_owner_summary_v2'
  ).trim() || 'askar_owner_summary_v2';
  const templateLang = process.env.OWNER_WHATSAPP_TEMPLATE_LANG || 'en';
  const isV2Template = templateName === 'askar_owner_summary_v2' || templateName.endsWith('_v2');
  const primaryTemplateParams = isV2Template
    ? buildOwnerSummaryV2TemplateParams(reportData)
    : buildOwnerSummaryTemplateParams(reportData);
  const v1FallbackParams = isV2Template ? buildOwnerSummaryTemplateParams(reportData) : null;

  const deliveryResults = [];
  for (const phone of recipients) {
    // 1. Send configured approved Meta utility template first (bypasses 24h conversation window)
    let sendRes = await sendTemplateWithLangFallback(phone, templateName, primaryTemplateParams, templateLang);

    // 2. Zero-downtime fallback: if v2 is not yet approved/active on Meta, fall back cleanly to v1 (`askar_owner_summary`)
    if (!sendRes.success && isV2Template && v1FallbackParams) {
      console.warn(`⚠️ [OwnerReport] Template "${templateName}" failed (${sendRes.error}), falling back to "askar_owner_summary".`);
      sendRes = await sendTemplateWithLangFallback(phone, 'askar_owner_summary', v1FallbackParams, templateLang);
    }

    // 3. Fallback to plain text if template fails (works inside open 24h customer-initiated window)
    if (!sendRes.success) {
      console.warn(`⚠️ [OwnerReport] Template "${templateName}" failed (${sendRes.error}), falling back to plain text.`);
      sendRes = await sendWhatsAppMessage(phone, messageText);
    }
    const status = sendRes.success ? (sendRes.simulated ? 'SIMULATED' : 'SENT') : 'FAILED';
    const logId = crypto.randomUUID();
    const sentAt = getRegionalIsoString();

    try {
      await db.execute({
        sql: `INSERT INTO OwnerReportLog (
                id, reportType, periodKey, recipientPhone, status, triggerSource, messageId, messagePreview, errorMessage, sentAt
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          logId,
          reportData.reportType,
          reportData.periodKey,
          sendRes.to || phone,
          status,
          triggerSource,
          sendRes.messageId || null,
          messageText.slice(0, 500),
          sendRes.error || null,
          sentAt
        ]
      });
    } catch (logErr) {
      console.warn('⚠️ [OwnerReport] Could not write OwnerReportLog:', logErr?.message || logErr);
    }

    deliveryResults.push({
      recipient: sendRes.to || phone,
      status,
      simulated: Boolean(sendRes.simulated),
      messageId: sendRes.messageId || null,
      error: sendRes.error || null
    });
  }

  const anySuccess = deliveryResults.some((r) => r.status === 'SENT' || r.status === 'SIMULATED');
  return {
    success: anySuccess,
    reportType: reportData.reportType,
    periodKey: reportData.periodKey,
    whatsappApiConfigured: getWhatsAppConfig().isConfigured,
    reportData,
    messageText,
    waMeLinks,
    deliveryResults
  };
}

/**
 * Triggered automatically right when the night shift closes (if enabled in Owner Report Config).
 */
export async function triggerOwnerReportOnShiftClose() {
  const config = loadOwnerReportConfig();
  if (!config.enabled || !config.dailyEnabled || !config.sendOnShiftClose) return null;
  if (!config.ownerPhones || config.ownerPhones.length === 0) return null;

  const p = getRegionalParts();
  return await dispatchOwnerReport({
    type: 'daily',
    date: p.dateOnly,
    triggerSource: 'SHIFT_CLOSE',
    force: false
  });
}

let ownerCronJob = null;

/**
 * Registers the automated Asia/Bahrain schedule checking Daily, Monthly (1st), and Yearly (Jan 1) reports.
 * Reading config dynamically on each tick lets schedule edits in Admin Dashboard take effect immediately.
 */
export function startOwnerReportCron() {
  if (ownerCronJob) return ownerCronJob;

  ownerCronJob = cron.schedule(
    '* * * * *',
    async () => {
      try {
        const config = loadOwnerReportConfig();
        if (!config.enabled || !config.ownerPhones || config.ownerPhones.length === 0) return;

        const nowParts = getRegionalParts();
        const currentHm = nowParts.timeNoSeconds; // HH:mm in Asia/Bahrain

        // 1. Daily closing summary at configured time (default 22:00 AST)
        if (config.dailyEnabled && currentHm === (config.dailyTime || '22:00')) {
          await dispatchOwnerReport({
            type: 'daily',
            date: nowParts.dateOnly,
            triggerSource: 'CRON_DAILY',
            force: false
          });
        }

        // 2. Monthly summary on day N (default 1st of month at 09:00 AST) covering previous completed month
        if (
          config.monthlyEnabled &&
          Number(nowParts.day) === Number(config.monthlyDay || 1) &&
          currentHm === (config.monthlyTime || '09:00')
        ) {
          await dispatchOwnerReport({
            type: 'monthly',
            usePreviousCompleted: true,
            triggerSource: 'CRON_MONTHLY',
            force: false
          });
        }

        // 3. Yearly summary on Jan 1st at configured time (default 10:00 AST) covering previous completed year
        if (
          config.yearlyEnabled &&
          Number(nowParts.month) === 1 &&
          Number(nowParts.day) === 1 &&
          currentHm === (config.yearlyTime || '10:00')
        ) {
          await dispatchOwnerReport({
            type: 'yearly',
            usePreviousCompleted: true,
            triggerSource: 'CRON_YEARLY',
            force: false
          });
        }
      } catch (err) {
        console.warn('⚠️ [OwnerReport Cron Notice]:', err?.message || err);
      }
    },
    {
      timezone: REGIONAL_TIMEZONE
    }
  );

  console.log('✅ Automated Owner WhatsApp Report Scheduler Registered (Asia/Bahrain Daily/Monthly/Yearly)');
  return ownerCronJob;
}
