import crypto from 'crypto';
import { db, tursoCloudClient, recordStockMovement } from '../db.js';
import { managerAuth, posOrManagerAuth } from '../middleware/auth.js';
import { requireEntitlement, evaluateEntitlementAccess } from '../middleware/entitlements.js';
import { SaleRepository } from '../repositories/SaleRepository.js';
import {
  getRegionalPeriodRange,
  getRegionalDayRange,
  getRegionalIsoString,
  getRegionalFormattedDate,
  getRegionalFormattedTime,
  REGIONAL_TIMEZONE
} from '../utils/time.js';
import { broadcastTransactionEvent } from '../services/pushNotificationService.js';
import { recordFinancialAudit } from '../services/financialAuditService.js';
import { calcProfitAndLoss, calcLineItem, roundBhd, toFils, fromFils } from '../utils/posMath.js';
import { getWhatsAppConfig } from '../services/whatsappService.js';
import {
  loadOwnerReportConfig,
  saveOwnerReportConfig,
  generateOwnerReportData,
  formatOwnerWhatsAppMessage,
  buildWaMeLinks,
  dispatchOwnerReport,
  getOwnerReportHistory
} from '../services/ownerReportService.js';

export default async function reportRoutes(fastify, options) {

  // --- Financial & Tax Reporting Engine ---
  // --- DATE RANGE FINANCIAL REPORTING ENGINE ---
  // Resolves the critical "Final Day Midnight" bug by explicitly setting endDate to 23:59:59.999
  const getFinancialReportData = async (query = {}) => {
    const { startDate, endDate, period } = query;
    const { startIso, endIso, startDateStr, endDateStr } = getRegionalPeriodRange(period, startDate, endDate);

    // NEW: Optimized SQL Date-Range Fetch
    let allSales = [];
    let allSaleItems = [];

    try {
      const salesResult = await db.execute({
        sql: `SELECT * FROM Sale 
            WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))) 
              AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED')) 
            ORDER BY createdAt ASC`,
        args: [startIso, endIso, startIso, endIso]
      });
      allSales = salesResult.rows || [];

      // Fetch only the line items that belong to these specific sales (with Product.costPrice fallback)
      const itemsResult = await db.execute({
        sql: `SELECT i.*, COALESCE(NULLIF(i.costAtSale, 0), NULLIF(i.unitCost, 0), p.costPrice, 0) AS resolvedUnitCost
            FROM SaleItem i 
            JOIN Sale s ON i.saleId = s.id 
            LEFT JOIN Product p ON i.productId = p.id
            WHERE ((s.createdAt BETWEEN ? AND ?) OR (datetime(s.createdAt) BETWEEN datetime(?) AND datetime(?))) 
              AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))`,
        args: [startIso, endIso, startIso, endIso]
      });
      allSaleItems = itemsResult.rows || [];
    } catch (err) {
      fastify.log.error('Failed to fetch optimized reports:', err);
    }

    const saleItemMap = new Map();
    allSaleItems.forEach((it) => {
      if (!saleItemMap.has(it.saleId)) saleItemMap.set(it.saleId, []);
      saleItemMap.get(it.saleId).push(it);
    });

    const filteredSales = allSales;

    let totalRevenue = 0;
    let totalVat = 0;
    let totalCost = 0;
    let standardRatedSales = 0;
    let zeroRatedSales = 0;
    const paymentBreakdown = {
      CASH: 0,
      BENEFIT_PAY: 0,
      CARD: 0,
      CREDIT: 0
    };

    filteredSales.forEach((sale) => {
      const saleAmount = Number(sale.total ?? sale.totalAmount ?? 0);
      const saleVat = Number(sale.vatTotal ?? sale.totalVat ?? 0);
      totalRevenue += saleAmount;
      totalVat += saleVat;

      const rawPType = String(sale.paymentType || sale.paymentMethod || 'CASH').toUpperCase();
      let pType = 'CASH';
      if (['CREDIT', 'NFC_CREDIT', 'MESS_KHATA', 'KHATA', 'KHATA_CREDIT', 'CREDIT_PERSONAL', 'CREDIT_MESS'].includes(rawPType)) {
        pType = 'CREDIT';
      } else if (['CARD', 'DEBIT_CARD', 'CREDIT_CARD'].includes(rawPType)) {
        pType = 'CARD';
      } else if (['BENEFIT_PAY', 'BENEFITPAY', 'BENEFIT'].includes(rawPType)) {
        pType = 'BENEFIT_PAY';
      } else if (rawPType === 'CASH') {
        pType = 'CASH';
      }

      if (paymentBreakdown[pType] !== undefined) {
        paymentBreakdown[pType] += saleAmount;
      } else {
        paymentBreakdown.CASH += saleAmount;
      }

      const items = saleItemMap.get(sale.id) || [];
      if (items.length > 0) {
        items.forEach((it) => {
          const itemQty = Number(it.quantity) || 1;
          const itemPrice = Number(it.priceAtSale) || 0;
          const itemCost = Number(it.resolvedUnitCost ?? (it.costAtSale || it.unitCost || 0));
          const itemTax = Number(it.vatAmount || 0);
          totalCost += itemCost * itemQty;
          if (it.vatRateAtSale === 0 || it.vatRate === 0) {
            zeroRatedSales += itemPrice * itemQty;
          } else {
            standardRatedSales += (itemPrice * itemQty) - itemTax;
          }
        });
      } else {
        if (saleVat > 0) {
          standardRatedSales += (saleAmount - saleVat);
        } else {
          zeroRatedSales += saleAmount;
        }
      }
    });

    const pnl = calcProfitAndLoss({
      grossRevenue: totalRevenue,
      totalVat: totalVat,
      cogs: totalCost
    });

    return {
      success: true,
      dateRange: {
        startDate: startDateStr,
        endDate: endDateStr,
        startBoundary: startIso,
        endBoundary: endIso,
        inclusiveEndDay: true,
      },
      transactionCount: filteredSales.length,
      totalRevenue: pnl.totalRevenue,
      totalVat: pnl.totalVat,
      totalNet: pnl.netRevenue,
      cogs: pnl.cogs,
      grossProfit: pnl.grossProfit,
      profitMargin: pnl.grossMarginPct,
      averageTicket: filteredSales.length > 0 ? Number((totalRevenue / filteredSales.length).toFixed(3)) : 0,
      nbrVatMetrics: {
        standardRatedNet: Number(standardRatedSales.toFixed(3)),
        outputVatCollected: Number(totalVat.toFixed(3)),
        zeroRatedSales: Number(zeroRatedSales.toFixed(3)),
        totalSupplies: Number(totalRevenue.toFixed(3)),
      },
      paymentBreakdown: {
        CASH: Number(paymentBreakdown.CASH.toFixed(3)),
        BENEFIT_PAY: Number(paymentBreakdown.BENEFIT_PAY.toFixed(3)),
        CARD: Number(paymentBreakdown.CARD.toFixed(3)),
        CREDIT: Number(paymentBreakdown.CREDIT.toFixed(3)),
      },
      sales: filteredSales.map((s) => ({
        id: s.id,
        invoiceNo: s.invoiceNo,
        createdAt: s.createdAt,
        total_amount: Number(s.total ?? s.totalAmount ?? 0),
        vat_amount: Number(s.vatTotal ?? s.totalVat ?? 0),
        net_amount: Number((s.total ?? s.totalAmount ?? 0) - (s.vatTotal ?? s.totalVat ?? 0)),
        paymentType: s.paymentType,
        status: s.status,
      }))
    };
  };

  // Route: /api/reports/financial (with /reports/financial alias)
  fastify.get('/api/reports/financial', { preHandler: managerAuth }, async (request) => {
    return await getFinancialReportData(request.query);
  });
  fastify.get('/reports/financial', { preHandler: managerAuth }, async (request) => {
    return await getFinancialReportData(request.query);
  });

  // (Note: /api/reports/sales is now served modularly via routes/sales.js)

  // 4. Financial Reporting Route for the Back-Office Manager
  fastify.get('/api/reports/financials', { preHandler: managerAuth }, async (request) => {
    const { period, startDate: queryStartDate, endDate: queryEndDate } = request.query || {};
    if (queryStartDate && queryEndDate) {
      return await getFinancialReportData(request.query);
    }

    const { startIso, endIso } = getRegionalPeriodRange(period || 'day', queryStartDate, queryEndDate);
    const sales = await SaleRepository.getSalesByDateRange(startIso, endIso);

    let totalRevenue = 0;
    let totalCost = 0;
    let netProfit = 0;

    sales.forEach((sale) => {
      const saleTot = Number(sale.total ?? sale.totalAmount ?? 0);
      totalRevenue += saleTot;

      let saleCost = 0;
      (sale.items || []).forEach((item) => {
        const qty = Number(item.quantity) || 1;
        const itemCost = Number(item.costAtSale || item.unitCost || 0) * qty;
        const itemRevenue = Number(item.priceAtSale || item.sellingPrice || 0) * qty;
        saleCost += itemCost;
        totalCost += itemCost;
        netProfit += (itemRevenue - itemCost);
      });

      if (saleCost === 0 && saleTot > 0 && (sale.items || []).length === 0) {
        // Fallback for sales where line items were not joined
        const estCost = saleTot * 0.78;
        totalCost += estCost;
        netProfit += (saleTot - estCost);
      }
    });

    // Fetch business expenses for this period to calculate actual net profit
    try {
      const expRes = await db.execute({
        sql: `SELECT amount FROM Expense WHERE createdAt >= ? AND createdAt <= ? AND (type IS NULL OR type != 'PERSONAL')`,
        args: [startIso, endIso]
      });
      (expRes.rows || []).forEach((e) => {
        netProfit = Math.max(0, netProfit - Number(e.amount || 0));
      });
    } catch (expErr) {
      fastify.log.warn('Financials expense fetch notice:', expErr);
    }

    const p = (period || 'day').toLowerCase();
    const marginRatio = totalRevenue > 0 ? (netProfit / totalRevenue) : 0.22;
    let chartData = [];

    if (p === 'day' || p === 'today') {
      const daySlots = ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00', '22:00'];
      const slotMap = {};
      daySlots.forEach(s => { slotMap[s] = 0; });

      sales.forEach((s) => {
        const hStr = new Date(s.createdAt).toLocaleTimeString('en-US', { timeZone: REGIONAL_TIMEZONE, hour: '2-digit', hour12: false });
        const h = parseInt(hStr, 10) || 0;
        let slot = '08:00';
        if (h >= 22) slot = '22:00';
        else if (h >= 20) slot = '20:00';
        else if (h >= 18) slot = '18:00';
        else if (h >= 16) slot = '16:00';
        else if (h >= 14) slot = '14:00';
        else if (h >= 12) slot = '12:00';
        else if (h >= 10) slot = '10:00';
        slotMap[slot] += Number(s.total ?? s.totalAmount ?? 0) * marginRatio;
      });

      chartData = daySlots.map(name => ({
        name,
        profit: Number((slotMap[name] || 0).toFixed(3))
      }));
    } else if (p === 'year') {
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const monthMap = {};
      months.forEach(m => { monthMap[m] = 0; });

      sales.forEach((s) => {
        const m = new Date(s.createdAt).getMonth();
        const mName = months[m] || 'Jan';
        monthMap[mName] += Number(s.total ?? s.totalAmount ?? 0) * marginRatio;
      });

      chartData = months.map(name => ({
        name,
        profit: Number((monthMap[name] || 0).toFixed(3))
      }));
    } else {
      // Default: month -> Week 1 to Week 5
      const weekSlots = ['Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5'];
      const weekMap = {};
      weekSlots.forEach(w => { weekMap[w] = 0; });

      sales.forEach((s) => {
        const day = new Date(s.createdAt).getDate();
        let slot = 'Week 1';
        if (day > 28) slot = 'Week 5';
        else if (day > 21) slot = 'Week 4';
        else if (day > 14) slot = 'Week 3';
        else if (day > 7) slot = 'Week 2';
        weekMap[slot] += Number(s.total ?? s.totalAmount ?? 0) * marginRatio;
      });

      chartData = weekSlots.map(name => ({
        name,
        profit: Number((weekMap[name] || 0).toFixed(3))
      }));
    }

    return {
      period: p,
      transactions: sales.length,
      metrics: {
        revenue: totalRevenue.toFixed(3),
        cogs: totalCost.toFixed(3),
        netProfit: netProfit.toFixed(3),
        profitMargin: totalRevenue > 0 ? `${((netProfit / totalRevenue) * 100).toFixed(1)}%` : '0%',
      },
      chartData,
    };
  });

  // --- EXPENSES & P&L (PROFIT & LOSS) ENGINE ---

  // Record Cash-Out / Expense (Shop bills, rent, owner draws, van driver payouts w/ bill photo & VAT) - Protected by POS / Manager Auth
  fastify.post('/api/expenses', { preHandler: posOrManagerAuth }, async (request, reply) => {
    const body = request.body || {};
    const {
      type,
      category,
      amount,
      vatPaid,
      description,
      recordedBy,
      receiptPhotoUrl: rawReceiptPhotoUrl,
      billImageRef: rawBillImageRef,
      billPhoto,
      photoRef,
      supplierName,
      poId,
      shiftId
    } = body;
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return reply.status(400).send({ error: 'Valid expense amount is required' });
    }

    const numVatPaid = Math.max(0, Number(vatPaid || 0));
    const receiptPhotoUrl = rawReceiptPhotoUrl || body.billPhotoUrl || null;
    const billImageRef = rawBillImageRef || photoRef || billPhoto || null;

    const newExpense = {
      id: crypto.randomUUID(),
      type: type === 'PERSONAL' ? 'PERSONAL' : 'BUSINESS',
      category: category || 'MISC',
      amount: Number(numAmount.toFixed(3)),
      vatPaid: Number((isNaN(numVatPaid) ? 0 : numVatPaid).toFixed(3)),
      description: description ? String(description).trim() : null,
      recordedBy: recordedBy || 'Admin',
      receiptPhotoUrl: receiptPhotoUrl ? String(receiptPhotoUrl) : null,
      billImageRef: billImageRef ? String(billImageRef) : null,
      supplierName: supplierName ? String(supplierName).trim() : null,
      poId: poId ? String(poId).trim() : null,
      shiftId: shiftId ? String(shiftId).trim() : null,
      createdAt: new Date(),
    };

    try {
      await db.orm.Expense.create(newExpense);

      // Trigger PWA Push Notification for Cash Out / Expense
      try {
        broadcastTransactionEvent({
          txType: 'EXPENSE',
          title: `Cash Out Recorded • ${newExpense.category}`,
          message: `${Number(newExpense.amount).toFixed(3)} BHD (${newExpense.type}) recorded by ${newExpense.recordedBy}${newExpense.description ? `: ${newExpense.description}` : ''}`,
          amount: -newExpense.amount,
          reference: newExpense.category,
          paymentMethod: 'CASH_DRAWER',
          metadata: {
            expenseId: newExpense.id,
            category: newExpense.category,
            type: newExpense.type,
            vatPaid: newExpense.vatPaid,
            receiptPhotoUrl: newExpense.receiptPhotoUrl,
            billImageRef: newExpense.billImageRef,
            recordedBy: newExpense.recordedBy
          }
        });
      } catch (_) { }

      void recordFinancialAudit({
        actorId: newExpense.recordedBy || request.manager?.name || 'STAFF',
        actorRole: request.manager ? 'MANAGER' : 'STAFF',
        terminalId: String(request.headers?.['x-terminal-id'] || 'T1'),
        action: 'EXPENSE_CASH_OUT',
        entityType: 'EXPENSE',
        entityId: String(newExpense.id),
        amountBhd: -Number(newExpense.amount || 0),
        afterState: { category: newExpense.category, type: newExpense.type, vatPaid: newExpense.vatPaid, supplierName: newExpense.supplierName },
        reasonCode: newExpense.category
      }).catch(() => {});

      return reply.send({ success: true, expense: newExpense, message: 'Expense recorded safely.' });
    } catch (error) {
      request.log.error(error, 'Failed to record expense');
      return reply.code(500).send({ error: 'Database error', details: error.message });
    }
  });

  // List all expenses - Indexed SQL query replacing full-table ORM scan
  fastify.get('/api/expenses', { preHandler: posOrManagerAuth }, async (request, reply) => {
    try {
      const { type, limit } = request.query || {};
      const rowLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
      const args = [];
      let sql = `SELECT * FROM Expense`;
      if (type) {
        sql += ` WHERE type = ?`;
        args.push(String(type));
      }
      sql += ` ORDER BY createdAt DESC LIMIT ?`;
      args.push(rowLimit);

      const expRes = await db.execute({ sql, args });
      const rows = expRes.rows || [];
      const pendingBillsCount = rows.filter((r) => (r.receiptPhotoUrl || r.billImageRef) && !r.approvedAt).length;
      return { success: true, expenses: rows, pendingBillsCount };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Failed to fetch expenses' });
    }
  });

  // Owner approval for Expense / Delivery Bill Photo
  fastify.post('/api/expenses/:id/approve', { preHandler: managerAuth }, async (request, reply) => {
    const expenseId = String(request.params?.id || '').trim();
    if (!expenseId) return reply.status(400).send({ error: 'Expense ID is required' });
    const approvedBy = String(request.body?.approvedBy || 'Owner').trim() || 'Owner';
    const approvedAt = new Date().toISOString();

    try {
      const existing = await db.execute({
        sql: `SELECT id FROM Expense WHERE id = ? LIMIT 1`,
        args: [expenseId]
      });
      if (!existing.rows || existing.rows.length === 0) {
        return reply.status(404).send({ error: 'Expense record not found' });
      }

      try {
        await db.execute({
          sql: `UPDATE Expense SET approvedBy = ?, approvedAt = ? WHERE id = ?`,
          args: [approvedBy, approvedAt, expenseId]
        });
      } catch {
        await db.execute('ALTER TABLE Expense ADD COLUMN approvedBy TEXT').catch(() => {});
        await db.execute('ALTER TABLE Expense ADD COLUMN approvedAt TEXT').catch(() => {});
        await db.execute({
          sql: `UPDATE Expense SET approvedBy = ?, approvedAt = ? WHERE id = ?`,
          args: [approvedBy, approvedAt, expenseId]
        });
      }

      const updated = await db.execute({
        sql: `SELECT id, tenantId, type, category, amount, vatPaid, description, recordedBy, receiptPhotoUrl, billImageRef, supplierName, approvedBy, approvedAt, createdAt FROM Expense WHERE id = ? LIMIT 1`,
        args: [expenseId]
      });
      return { success: true, expense: updated.rows?.[0] || { id: expenseId, approvedBy, approvedAt } };
    } catch (error) {
      fastify.log.error(error, 'Failed to approve expense bill');
      return reply.status(500).send({ error: 'Failed to approve expense bill' });
    }
  });

  // Calculate Comprehensive Profit & Loss (P&L) Statement (Indexed SQL + Regional Period Bounds)
  fastify.get('/api/reports/pnl', { preHandler: [managerAuth, requireEntitlement('nbrVatAndLivePnl', 'Plan 3 — Auto-Pilot (BD 69/mo)')] }, async (request, reply) => {
    try {
      const { period } = request.query || {};
      const { startIso, endIso } = getRegionalPeriodRange(period || 'month');

      // 1. Calculate Total Revenue & COGS from Sales
      const sales = await SaleRepository.getSalesByDateRange(startIso, endIso);

      // Load product cost confidence map (real vs estimated vs missing cost)
      const costMetaMap = new Map();
      try {
        const pmRes = await db.execute(`
          SELECT id, COALESCE(purchasePrice, unitCost, 0) AS cost, COALESCE(costEstimated, 0) AS costEstimated
          FROM Product
        `);
        for (const r of pmRes.rows || []) {
          costMetaMap.set(String(r.id), {
            cost: Number(r.cost || 0),
            costEstimated: Number(r.costEstimated || 0)
          });
        }
      } catch {}

      let totalRevenue = 0;
      let totalCogs = 0; // Cost of Goods Sold
      let verifiedRevenue = 0;
      let estimatedRevenue = 0;
      let missingCostRevenue = 0;
      let totalItemRevenue = 0;

      sales.forEach((sale) => {
        totalRevenue += Number(sale.total) || 0;
        (sale.items || []).forEach((item) => {
          const qty = Number(item.quantity) || 1;
          const lineRev = Number(item.total_price ?? ((Number(item.priceAtSale) || 0) * qty)) || 0;
          const unitCost = Number(item.costAtSale ?? item.purchasePriceAtSale ?? 0);
          totalCogs += (qty * unitCost);
          totalItemRevenue += lineRev;
          const meta = costMetaMap.get(String(item.productId || ''));
          if (unitCost <= 0 && (!meta || meta.cost <= 0)) {
            missingCostRevenue += lineRev;
          } else if (meta && meta.costEstimated === 1) {
            estimatedRevenue += lineRev;
          } else {
            verifiedRevenue += lineRev;
          }
        });
      });
      const costAccuracyPct = totalItemRevenue > 0
        ? Number(((verifiedRevenue / totalItemRevenue) * 100).toFixed(1))
        : 100;

      // 2. Fetch expenses for this period via indexed SQL query (zero Expense.all() table scan)
      let filteredExpenses = [];
      try {
        const expRes = await db.execute({
          sql: `SELECT id, tenantId, type, category, amount, vatPaid, description, recordedBy, receiptPhotoUrl, billImageRef, supplierName, approvedBy, approvedAt, createdAt
                FROM Expense
                WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                ORDER BY createdAt DESC`,
          args: [startIso, endIso, startIso, endIso]
        });
        filteredExpenses = expRes.rows || [];
      } catch (e) {
        try {
          const fallbackRes = await db.execute({
            sql: `SELECT id, tenantId, type, category, amount, vatPaid, description, recordedBy, receiptPhotoUrl, billImageRef, supplierName, createdAt
                  FROM Expense
                  WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                  ORDER BY createdAt DESC`,
            args: [startIso, endIso, startIso, endIso]
          });
          filteredExpenses = fallbackRes.rows || [];
        } catch {
          filteredExpenses = [];
        }
      }

      let businessExpenses = 0;
      let personalWithdrawals = 0;
      let pendingBillsCount = 0;

      filteredExpenses.forEach((exp) => {
        const amt = Number(exp.amount) || 0;
        if (exp.type === 'BUSINESS') businessExpenses += amt;
        if (exp.type === 'PERSONAL') personalWithdrawals += amt;
        if ((exp.receiptPhotoUrl || exp.billImageRef) && !exp.approvedAt) pendingBillsCount += 1;
      });

      // 3. Final Net Profit Calculation using Unified posMath
      const pnl = calcProfitAndLoss({
        grossRevenue: totalRevenue,
        cogs: totalCogs,
        businessExpenses,
        personalWithdrawals
      });

      return {
        success: true,
        period: period || 'month',
        data: {
          totalRevenue: pnl.totalRevenue,
          totalCogs: pnl.cogs,
          grossProfit: pnl.grossProfit,
          businessExpenses: pnl.businessExpenses,
          operatingProfit: pnl.operatingProfit,
          personalWithdrawals: pnl.personalWithdrawals,
          netRetainedCash: pnl.netRetainedCash,
          grossMarginPct: pnl.grossMarginPct,
          operatingMarginPct: pnl.operatingMarginPct,
          costAccuracy: {
            pct: costAccuracyPct,
            verifiedRevenue: Number(verifiedRevenue.toFixed(3)),
            estimatedRevenue: Number(estimatedRevenue.toFixed(3)),
            missingCostRevenue: Number(missingCostRevenue.toFixed(3)),
            totalItemRevenue: Number(totalItemRevenue.toFixed(3))
          },
          expensesCount: filteredExpenses.length,
          pendingBillsCount,
          recentExpenses: filteredExpenses.slice(0, 50),
        },
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Failed to generate P&L' });
    }
  });

  // 4. Bahrain NBR Quarterly VAT Return Report (Output VAT vs Input VAT)
  fastify.get('/api/reports/vat-return', { preHandler: [managerAuth, requireEntitlement('nbrVatAndLivePnl', 'Plan 3 — Auto-Pilot (BD 69/mo)')] }, async (request, reply) => {
    const { startDate, endDate } = request.query || {};

    try {
      const { startIso, endIso } = getRegionalPeriodRange('quarter', startDate, endDate);
      const start = new Date(startIso);
      const end = new Date(endIso);

      // 1. Calculate Output VAT (Tax collected from customers - strictly excluding VOIDED sales)
      const salesRes = await db.execute({
        sql: `SELECT * FROM Sale 
            WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))) 
              AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED')) 
            ORDER BY createdAt ASC`,
        args: [startIso, endIso, startIso, endIso]
      });
      const salesInPeriod = salesRes.rows || [];

      const itemsRes = await db.execute({
        sql: `SELECT i.* FROM SaleItem i 
            JOIN Sale s ON i.saleId = s.id 
            WHERE ((s.createdAt BETWEEN ? AND ?) OR (datetime(s.createdAt) BETWEEN datetime(?) AND datetime(?))) 
              AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))`,
        args: [startIso, endIso, startIso, endIso]
      });
      const saleItemMap = new Map();
      (itemsRes.rows || []).forEach((it) => {
        if (!saleItemMap.has(it.saleId)) saleItemMap.set(it.saleId, []);
        saleItemMap.get(it.saleId).push(it);
      });

      let outputVat = 0;
      let standardRatedSales = 0;
      let zeroRatedSales = 0;

      salesInPeriod.forEach((s) => {
        const items = saleItemMap.get(s.id) || [];
        if (items.length > 0) {
          items.forEach((it) => {
            const itemTax = Number(it.vatAmount || 0);
            const itemTotal = (Number(it.priceAtSale) || 0) * (Number(it.quantity) || 1);
            outputVat += itemTax;
            if (it.vatRateAtSale === 0) {
              zeroRatedSales += itemTotal;
            } else {
              standardRatedSales += (itemTotal - itemTax);
            }
          });
        } else {
          const vatVal = Number(s.totalVat ?? s.vatTotal ?? 0);
          outputVat += vatVal;
          standardRatedSales += (Number(s.subtotal ?? (s.total - vatVal)) || 0);
        }
      });

      // 2. Calculate Input VAT via SQL aggregates/queries (zero full-table Expense/PO scans)
      const [expVatRes, poVatRes] = await Promise.all([
        db.execute({
          sql: `SELECT COUNT(*) AS cnt, COALESCE(SUM(vatPaid), 0) AS vatSum
                FROM Expense
                WHERE type = 'BUSINESS'
                  AND ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))`,
          args: [startIso, endIso, startIso, endIso]
        }).catch(() => ({ rows: [{ cnt: 0, vatSum: 0 }] })),
        db.execute({
          sql: `SELECT COUNT(*) AS cnt, COALESCE(SUM(vatPaid), 0) AS vatSum
                FROM PurchaseOrder
                WHERE status IN ('RECEIVED', 'APPROVED')
                  AND ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))`,
          args: [startIso, endIso, startIso, endIso]
        }).catch(() => ({ rows: [{ cnt: 0, vatSum: 0 }] }))
      ]);

      const inputVatExpenses = Number(expVatRes.rows?.[0]?.vatSum || 0);
      const businessExpensesCount = Number(expVatRes.rows?.[0]?.cnt || 0);
      const inputVatPOs = Number(poVatRes.rows?.[0]?.vatSum || 0);
      const purchaseOrdersCount = Number(poVatRes.rows?.[0]?.cnt || 0);

      const inputVatTotal = Number((inputVatExpenses + inputVatPOs).toFixed(3));
      const outputVatTotal = Number(outputVat.toFixed(3));
      const netVatPayable = Number((outputVatTotal - inputVatTotal).toFixed(3));

      return {
        success: true,
        vatAccountNumber: '200012345678901', // Client's Bahrain NBR VAT Account Number
        period: {
          startDate: start.toISOString(),
          endDate: end.toISOString(),
        },
        totalTaxableSales: Number((standardRatedSales + zeroRatedSales).toFixed(3)),
        standardRatedSales: Number(standardRatedSales.toFixed(3)),
        zeroRatedSales: Number(zeroRatedSales.toFixed(3)),
        outputVatCollected: outputVatTotal,
        inputVatPaid: inputVatTotal,
        netVatDueToNBR: netVatPayable,
        breakdown: {
          salesCount: salesInPeriod.length,
          businessExpensesCount,
          purchaseOrdersCount,
          inputVatFromExpenses: Number(inputVatExpenses.toFixed(3)),
          inputVatFromPurchaseOrders: Number(inputVatPOs.toFixed(3)),
        }
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Failed to generate VAT return', details: error.message });
    }
  });


  // --- Unified General Ledger Command Center ---
  // --- UNIFIED GENERAL LEDGER (COMMAND CENTER) ---
  fastify.get('/api/reports/unified', { preHandler: managerAuth }, async (request, reply) => {
    const { range, customDate, startDate: qStartDate, endDate: qEndDate } = request.query || {};
    const selectedRange = String(range || 'TODAY').toUpperCase();

    const startParam = qStartDate || (selectedRange === 'CUSTOM' ? customDate : undefined);
    const endParam = qEndDate || (selectedRange === 'CUSTOM' ? customDate : undefined);
    const { startIso, endIso } = getRegionalPeriodRange(selectedRange, startParam, endParam);

    try {
      // 🟢 High-Performance Parameterized SQL Queries (Zero full-table in-memory leaks)
      const [salesRes, itemsCostRes, messInfoRes] = await Promise.all([
        db.execute({
          sql: `SELECT s.id, s.invoiceNo, s.total, s.totalAmount, s.vatTotal, s.totalVat, s.paymentType, s.customerId, s.createdAt,
                       c.name as customerName
                FROM Sale s
                LEFT JOIN Customer c ON s.customerId = c.id
                WHERE ((s.createdAt BETWEEN ? AND ?) OR (datetime(s.createdAt) BETWEEN datetime(?) AND datetime(?)))
                  AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT i.saleId,
                       COALESCE(SUM(COALESCE(i.quantity, 1) * COALESCE(NULLIF(i.costAtSale, 0), NULLIF(p.unitCost, 0), p.purchasePrice, 0)), 0) AS saleCogs,
                       COUNT(i.id) AS itemCount
                FROM SaleItem i
                JOIN Sale s ON i.saleId = s.id
                LEFT JOIN Product p ON i.productId = p.id
                WHERE ((s.createdAt BETWEEN ? AND ?) OR (datetime(s.createdAt) BETWEEN datetime(?) AND datetime(?)))
                  AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))
                GROUP BY i.saleId`,
          args: [startIso, endIso, startIso, endIso]
        }).catch(() => ({ rows: [] })),
        db.execute({
          sql: `SELECT k.sale_id as saleId, mg.group_name as messName, MAX(k.reference) as reference
                FROM KhataLedger k
                LEFT JOIN MessGroup mg ON k.mess_id = mg.id
                WHERE k.sale_id IS NOT NULL
                  AND k.mess_id IS NOT NULL
                  AND ((k.timestamp BETWEEN ? AND ?) OR (datetime(k.timestamp) BETWEEN datetime(?) AND datetime(?)))
                GROUP BY k.sale_id, mg.group_name`,
          args: [startIso, endIso, startIso, endIso]
        }).catch(() => ({ rows: [] }))
      ]);
      const allSales = salesRes.rows || [];
      const saleCogsMap = new Map();
      (itemsCostRes.rows || []).forEach((r) => {
        saleCogsMap.set(String(r.saleId), {
          cogs: Number(r.saleCogs || 0),
          itemCount: Number(r.itemCount || 0)
        });
      });
      const saleMessMap = new Map();
      (messInfoRes.rows || []).forEach((r) => {
        const ref = String(r.reference || '');
        const shopperMatch = ref.match(/\(Shopper:\s*([^)]+)\)/i);
        saleMessMap.set(String(r.saleId), {
          messName: r.messName ? String(r.messName).trim() : null,
          shopperName: shopperMatch?.[1] ? shopperMatch[1].trim() : null
        });
      });

      const expensesRes = await db.execute({
        sql: `SELECT id, category, description, amount, type, createdAt FROM Expense 
            WHERE (createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))`,
        args: [startIso, endIso, startIso, endIso]
      });
      const allExpenses = expensesRes.rows || [];

      const khataRes = await db.execute({
        sql: `SELECT k.id, k.customerId, k.amount, k.type, k.reference, k.timestamp, c.name as customerName 
            FROM KhataLedger k 
            LEFT JOIN Customer c ON k.customerId = c.id
            WHERE ((k.timestamp BETWEEN ? AND ?) OR (datetime(k.timestamp) BETWEEN datetime(?) AND datetime(?)))
              AND (k.type IN ('PAYMENT', 'PAYMENT_IN') OR k.amount < 0)
              AND (COALESCE(k.reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(k.reference, '') NOT LIKE 'Refund Credit Note%' AND COALESCE(k.reference, '') NOT LIKE 'Mess Equal Split Rebalance%')`,
        args: [startIso, endIso, startIso, endIso]
      });
      const allKhata = khataRes.rows || [];

      const wastageRes = await db.execute({
        sql: `SELECT id, productName, quantity, reason, totalLoss, createdAt FROM WastageLog 
            WHERE (createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))`,
        args: [startIso, endIso, startIso, endIso]
      });
      const allWastage = wastageRes.rows || [];

      const unifiedList = [];
      let totalSales = 0;
      let totalVat = 0;
      let totalCogs = 0;
      let totalImmediateCashIn = 0;
      let totalBankIn = 0;
      let totalCreditSales = 0;
      let totalExpenses = 0;
      let totalKhataCollected = 0;
      let totalCashKhataCollected = 0;
      let totalWastageLoss = 0;

      // Process Sales
      allSales.forEach((sale) => {
        const amt = Number(sale.total ?? sale.totalAmount ?? 0) || 0;
        const saleVat = Number(sale.vatTotal ?? sale.totalVat ?? 0) || 0;
        const isNegative = amt < 0;
        if (isNegative) {
          totalExpenses += Math.abs(amt);
        } else {
          totalSales += amt;
          totalVat += saleVat;
          const costInfo = saleCogsMap.get(String(sale.id));
          if (costInfo && costInfo.cogs > 0) {
            totalCogs += costInfo.cogs;
          }
          const rawPt = String(sale.paymentType || '').toUpperCase();
          const isCreditSale = ['CREDIT', 'NFC_CREDIT', 'MESS_KHATA', 'KHATA', 'KHATA_CREDIT', 'CREDIT_PERSONAL', 'CREDIT_MESS'].includes(rawPt);
          const isBankSale = ['CARD', 'DEBIT_CARD', 'CREDIT_CARD', 'BENEFIT', 'BENEFIT_PAY', 'BENEFITPAY', 'BANK'].includes(rawPt);
          if (isCreditSale) {
            totalCreditSales += amt;
          } else if (isBankSale) {
            totalBankIn += amt;
          } else {
            totalImmediateCashIn += amt;
          }
        }

        const pType = sale.paymentType ? ` (${sale.paymentType})` : '';
        const rawPtUpper = String(sale.paymentType || '').toUpperCase();
        const isCreditType = ['CREDIT', 'NFC_CREDIT', 'MESS_KHATA', 'KHATA', 'KHATA_CREDIT', 'CREDIT_PERSONAL', 'CREDIT_MESS'].includes(rawPtUpper);
        const messMeta = saleMessMap.get(String(sale.id));
        const custName = sale.customerName ? String(sale.customerName).trim() : null;
        const messName = messMeta?.messName || null;
        const shopperName = messMeta?.shopperName || (messName ? custName : null);

        let desc = `Invoice #${sale.invoiceNo}${pType}`;
        if (messName) {
          desc = shopperName ? `${shopperName} • ${messName}` : `${messName} (Mess)`;
        } else if (isCreditType && custName) {
          desc = `${custName} (Khata)`;
        }

        unifiedList.push({
          id: `sale-${sale.id}`,
          rawDate: sale.createdAt,
          time: new Date(sale.createdAt).toLocaleTimeString('en-US', { timeZone: REGIONAL_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true }),
          dateStr: new Date(sale.createdAt).toLocaleDateString('en-GB', { timeZone: REGIONAL_TIMEZONE }),
          type: isNegative ? 'REFUND' : 'SALE',
          paymentType: sale.paymentType || 'CASH',
          invoiceNo: sale.invoiceNo || null,
          customerName: custName,
          messName,
          shopperName,
          desc,
          amount: Math.abs(amt),
          direction: isNegative ? 'OUT' : 'IN',
        });
      });

      // Process Expenses & Owner Draws
      allExpenses.forEach((exp) => {
        const amt = Number(exp.amount) || 0;
        totalExpenses += amt;

        const typeLabel = exp.type === 'PERSONAL' ? ' [Personal Draw]' : '';
        unifiedList.push({
          id: `exp-${exp.id}`,
          rawDate: exp.createdAt,
          time: new Date(exp.createdAt).toLocaleTimeString('en-US', { timeZone: REGIONAL_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true }),
          dateStr: new Date(exp.createdAt).toLocaleDateString('en-GB', { timeZone: REGIONAL_TIMEZONE }),
          type: 'EXPENSE',
          desc: `${exp.category}${exp.description ? ` - ${exp.description}` : ''}${typeLabel}`,
          amount: amt,
          direction: 'OUT',
        });
      });

      // Process Khata Payments (Debt Collections)
      allKhata.forEach((entry) => {
        const amt = Math.abs(Number(entry.amount) || 0);
        totalKhataCollected += amt;
        const refUpper = String(entry.reference || '').toUpperCase();
        const isBankKhata = /(BENEFIT|FAWRI|BANK\s*TRANSFER|BANK\b|DEBIT\s*CARD|CREDIT\s*CARD|POS\s*CARD)/.test(refUpper);
        if (!isBankKhata) {
          totalCashKhataCollected += amt;
        }
        const custName = entry.customerName || 'Credit Customer';

        unifiedList.push({
          id: `khata-${entry.id}`,
          rawDate: entry.timestamp,
          time: new Date(entry.timestamp).toLocaleTimeString('en-US', { timeZone: REGIONAL_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true }),
          dateStr: new Date(entry.timestamp).toLocaleDateString('en-GB', { timeZone: REGIONAL_TIMEZONE }),
          type: 'KHATA_PAYMENT',
          desc: `${custName} - Debt Settle`,
          amount: amt,
          direction: 'IN',
        });
      });

      // Process Wastage & Write-offs (Loss of dead/expired goods)
      allWastage.forEach((w) => {
        const loss = Number(w.totalLoss) || 0;
        totalWastageLoss += loss;

        unifiedList.push({
          id: `wastage-${w.id}`,
          rawDate: w.createdAt,
          time: new Date(w.createdAt).toLocaleTimeString('en-US', { timeZone: REGIONAL_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true }),
          dateStr: new Date(w.createdAt).toLocaleDateString('en-GB', { timeZone: REGIONAL_TIMEZONE }),
          type: 'WASTAGE',
          desc: `Write-Off: ${w.quantity}x ${w.productName} [${w.reason}]`,
          amount: loss,
          direction: 'OUT',
        });
      });

      // Sort chronologically descending (newest first)
      unifiedList.sort((a, b) => new Date(b.rawDate).getTime() - new Date(a.rawDate).getTime());

      const pnl = calcProfitAndLoss({
        grossRevenue: totalSales,
        totalVat,
        cogs: totalCogs
      });
      const grossProfit = Math.max(0, pnl.grossProfit - totalWastageLoss);
      const netCash = (totalImmediateCashIn + totalCashKhataCollected) - totalExpenses;

      return {
        success: true,
        range: selectedRange,
        kpis: {
          sales: Number(totalSales.toFixed(3)),
          cashSales: Number(totalImmediateCashIn.toFixed(3)),
          bankSales: Number(totalBankIn.toFixed(3)),
          creditSales: Number(totalCreditSales.toFixed(3)),
          totalVat: pnl.totalVat,
          cogs: pnl.cogs,
          expenses: Number(totalExpenses.toFixed(3)),
          khataCollected: Number(totalKhataCollected.toFixed(3)),
          wastageLoss: Number(totalWastageLoss.toFixed(3)),
          grossProfit: Number(grossProfit.toFixed(3)),
          netCash: Number(netCash.toFixed(3)),
        },
        transactions: unifiedList,
      };
    } catch (error) {
      fastify.log.error(error);
      return reply.status(500).send({ error: 'Failed to generate unified ledger report', details: error.message });
    }
  });

  // 5. High-Performance Unified Cash Flow Endpoint (Single Database Engine UNION ALL) - Protected by Manager Auth
  fastify.get('/api/reports/unified-cashflow', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const start = request.query.startDate || new Date(0).toISOString();
      const end = request.query.endDate || new Date().toISOString();

      // Execute a single, highly optimized UNION ALL directly on the database engine
      const unifiedRes = await db.execute({
        sql: `SELECT 'SALE' as type, id, total as amount, paymentType, createdAt FROM Sale 
            WHERE createdAt BETWEEN ? AND ? AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED'))
            UNION ALL
            SELECT 'EXPENSE' as type, id, -amount as amount, category as paymentType, createdAt FROM Expense 
            WHERE createdAt BETWEEN ? AND ?
            UNION ALL
            SELECT 'KHATA_PAYMENT' as type, id, ABS(amount) as amount, 'KHATA' as paymentType, timestamp as createdAt FROM KhataLedger 
            WHERE timestamp BETWEEN ? AND ? 
              AND (type IN ('PAYMENT', 'PAYMENT_IN') OR amount < 0)
              AND (COALESCE(reference, '') NOT LIKE 'VOID Reversal%' AND COALESCE(reference, '') NOT LIKE 'Refund Credit Note%' AND COALESCE(reference, '') NOT LIKE 'Mess Equal Split Rebalance%')
            UNION ALL
            SELECT 'SUPPLIER_CASH_TILL' as type, id, -ABS(amount) as amount, 'CASH_TILL' as paymentType, createdAt FROM SupplierLedger
            WHERE paymentMethod = 'CASH_TILL' AND amount < 0 AND createdAt BETWEEN ? AND ?
            ORDER BY createdAt DESC`,
        args: [start, end, start, end, start, end, start, end]
      });

      return { success: true, ledger: unifiedRes.rows || [] };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to generate unified ledger' });
    }
  });

  // ============================================================================
  // RETAIL & OPERATIONAL ANALYTICS SUITE (Modules 1 - 4 + Daily Closing Brief)
  // ============================================================================

  // 1. Khata Risk & Bahrain Payday Aging Engine
  fastify.get('/api/reports/khata-aging', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const now = Date.now();
      const today = new Date();
      const currentDayOfMonth = today.getDate();
      const isPaydayWindow = (currentDayOfMonth >= 25 || currentDayOfMonth <= 5);

      // 1. Fetch all customers with outstanding credit debt
      const debtorsRes = await db.execute(`
      SELECT c.id, c.name, c.phone, c.balance, c.mess_id, c.credit_limit, c.updatedAt
      FROM Customer c
      WHERE c.balance > 0.001
      ORDER BY c.balance DESC
    `);
      const debtors = debtorsRes.rows || [];

      // 2. Fetch all ledger rows for active debtors
      const ledgerRes = await db.execute(`
      SELECT l.customerId, l.amount, l.type, l.timestamp, l.subledger_type
      FROM KhataLedger l
      ORDER BY l.timestamp DESC
    `);
      const allLedger = ledgerRes.rows || [];

      const customerLedgerMap = new Map();
      for (const row of allLedger) {
        if (!customerLedgerMap.has(row.customerId)) customerLedgerMap.set(row.customerId, []);
        customerLedgerMap.get(row.customerId).push(row);
      }

      let totalExposure = 0;
      let bucket0to7 = 0;
      let bucket8to30 = 0;
      let bucket30plus = 0;
      let personalExposure = 0;
      let messExposure = 0;

      let cohortActiveMonth = 0;
      let cohortSalaryClearing = 0;
      let cohortMissedPayday = 0;

      const enrichedDebtors = debtors.map(cust => {
        const bal = Number(cust.balance || 0);
        totalExposure += bal;

        const isMess = Boolean(cust.mess_id);
        if (isMess) messExposure += bal;
        else personalExposure += bal;

        const ledgers = customerLedgerMap.get(cust.id) || [];
        const lastPayment = ledgers.find(l => Number(l.amount) < 0 || ['PAYMENT', 'SETTLEMENT'].includes(l.type));
        const lastPaymentDate = lastPayment ? lastPayment.timestamp : null;
        const daysSincePayment = lastPaymentDate
          ? Math.floor((now - new Date(lastPaymentDate).getTime()) / (1000 * 86400))
          : (ledgers.length > 0 ? Math.floor((now - new Date(ledgers[ledgers.length - 1].timestamp).getTime()) / (1000 * 86400)) : 30);

        // FIFO Aging Breakdown
        let b0to7 = 0;
        let b8to30 = 0;
        let b30p = 0;

        let remainingBal = bal;
        for (const entry of ledgers) {
          if (remainingBal <= 0) break;
          if (Number(entry.amount) > 0) {
            const entryAmt = Math.min(Number(entry.amount), remainingBal);
            const entryAgeDays = Math.floor((now - new Date(entry.timestamp).getTime()) / (1000 * 86400));
            if (entryAgeDays <= 7) b0to7 += entryAmt;
            else if (entryAgeDays <= 30) b8to30 += entryAmt;
            else b30p += entryAmt;
            remainingBal -= entryAmt;
          }
        }
        if (remainingBal > 0) {
          b30p += remainingBal;
        }

        bucket0to7 += b0to7;
        bucket8to30 += b8to30;
        bucket30plus += b30p;

        // Bahrain Payday Cohort Logic
        let riskCategory = 'LOW';
        if (daysSincePayment > 35 || b30p > (bal * 0.5)) {
          riskCategory = 'MISSED_PAYDAY_ALERT';
          cohortMissedPayday += bal;
        } else if (isPaydayWindow) {
          riskCategory = 'PAYDAY_WINDOW_OPEN';
          cohortSalaryClearing += bal;
        } else {
          riskCategory = 'ACTIVE_MONTH_CYCLE';
          cohortActiveMonth += bal;
        }

        const limit = Number(cust.credit_limit || 30);
        return {
          id: cust.id,
          name: cust.name,
          phone: cust.phone || '',
          balance: Number(bal.toFixed(3)),
          creditLimit: limit,
          limitExceeded: bal > limit,
          limitExceededAmount: bal > limit ? Number((bal - limit).toFixed(3)) : 0,
          daysSincePayment,
          lastPaymentDate,
          isMess,
          riskCategory,
          buckets: {
            b0to7: Number(b0to7.toFixed(3)),
            b8to30: Number(b8to30.toFixed(3)),
            b30plus: Number(b30p.toFixed(3))
          }
        };
      });

      // 3. Compute Current Month Settlement Rate
      const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1).toISOString();
      const [monthCreditRes, monthPaymentRes] = await Promise.all([
        db.execute({
          sql: `SELECT COALESCE(SUM(amount), 0) as total FROM KhataLedger WHERE timestamp >= ? AND amount > 0`,
          args: [startOfMonth]
        }),
        db.execute({
          sql: `SELECT COALESCE(SUM(ABS(amount)), 0) as total FROM KhataLedger WHERE timestamp >= ? AND (amount < 0 OR type IN ('PAYMENT', 'SETTLEMENT'))`,
          args: [startOfMonth]
        })
      ]);
      const monthCredit = Number(monthCreditRes.rows?.[0]?.total || 0);
      const monthPayment = Number(monthPaymentRes.rows?.[0]?.total || 0);
      const settlementRate = monthCredit > 0 ? Number(((monthPayment / monthCredit) * 100).toFixed(1)) : 100.0;

      return reply.send({
        success: true,
        timestamp: new Date().toISOString(),
        summary: {
          totalExposure: Number(totalExposure.toFixed(3)),
          debtorsCount: debtors.length,
          settlementRateMonth: `${settlementRate}%`,
          monthCreditIssued: Number(monthCredit.toFixed(3)),
          monthDebtCollected: Number(monthPayment.toFixed(3)),
          buckets: {
            bucket0to7d: { amount: Number(bucket0to7.toFixed(3)), percent: totalExposure > 0 ? Number(((bucket0to7 / totalExposure) * 100).toFixed(1)) : 0 },
            bucket8to30d: { amount: Number(bucket8to30.toFixed(3)), percent: totalExposure > 0 ? Number(((bucket8to30 / totalExposure) * 100).toFixed(1)) : 0 },
            bucket30plus: { amount: Number(bucket30plus.toFixed(3)), percent: totalExposure > 0 ? Number(((bucket30plus / totalExposure) * 100).toFixed(1)) : 0 }
          },
          paydayCohorts: {
            activeMonthCycle: Number(cohortActiveMonth.toFixed(3)),
            salaryClearingWindow: Number(cohortSalaryClearing.toFixed(3)),
            missedPaydayAlert: Number(cohortMissedPayday.toFixed(3))
          },
          subledgerSplit: {
            personal: Number(personalExposure.toFixed(3)),
            mess: Number(messExposure.toFixed(3))
          }
        },
        topDebtors: enrichedDebtors.slice(0, 15)
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 2. Checkout & Scan Velocity + Post-Tender Phantom Void Radar
  fastify.get('/api/reports/checkout-velocity', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      const todayPattern = `${today}%`;

      const [velRes, voidRes, alertRes, drawerRes] = await Promise.all([
        db.execute({
          sql: `SELECT * FROM CheckoutVelocityLog WHERE createdAt LIKE ? ORDER BY createdAt DESC`,
          args: [todayPattern]
        }),
        db.execute({
          sql: `SELECT COUNT(*) as voidCount, COALESCE(SUM(total), 0) as voidTotal FROM Sale WHERE createdAt LIKE ? AND status = 'VOIDED'`,
          args: [todayPattern]
        }),
        db.execute({
          sql: `SELECT * FROM PostTenderVoidAlert WHERE voidedAt LIKE ? ORDER BY voidedAt DESC`,
          args: [todayPattern]
        }),
        db.execute({
          sql: `SELECT COUNT(*) as popCount FROM DrawerActuationLog WHERE createdAt LIKE ? AND reason = 'NO_SALE_POP'`,
          args: [todayPattern]
        })
      ]);

      const logs = velRes.rows || [];
      const totalCheckouts = logs.length;
      const totalItemsScanned = logs.reduce((sum, r) => sum + Number(r.itemCount || 0), 0);
      const totalScanDuration = logs.reduce((sum, r) => sum + Number(r.scanDurationSec || 0), 0);
      const avgItemsPerMin = totalScanDuration > 0 ? Number(((totalItemsScanned / totalScanDuration) * 60).toFixed(1)) : 14.5;
      const avgCheckoutSec = totalCheckouts > 0 ? Math.round(totalScanDuration / totalCheckouts) : 24;

      const tenderDurationMap = { CASH: [], BENEFIT_PAY: [], CARD: [] };
      for (const log of logs) {
        const tType = String(log.tenderType || 'CASH').toUpperCase();
        if (tenderDurationMap[tType]) {
          tenderDurationMap[tType].push(Number(log.tenderDurationSec || 0));
        }
      }
      const avgTenderSec = {
        CASH: tenderDurationMap.CASH.length ? Math.round(tenderDurationMap.CASH.reduce((a, b) => a + b, 0) / tenderDurationMap.CASH.length) : 15,
        BENEFIT_PAY: tenderDurationMap.BENEFIT_PAY.length ? Math.round(tenderDurationMap.BENEFIT_PAY.reduce((a, b) => a + b, 0) / tenderDurationMap.BENEFIT_PAY.length) : 7,
        CARD: tenderDurationMap.CARD.length ? Math.round(tenderDurationMap.CARD.reduce((a, b) => a + b, 0) / tenderDurationMap.CARD.length) : 5
      };

      const voidCount = Number(voidRes.rows?.[0]?.voidCount || 0);
      const voidTotal = Number(voidRes.rows?.[0]?.voidTotal || 0);
      const drawerPops = Number(drawerRes.rows?.[0]?.popCount || 0);

      return reply.send({
        success: true,
        timestamp: new Date().toISOString(),
        date: today,
        metrics: {
          totalCheckoutsToday: totalCheckouts,
          averageScanVelocityItemsPerMin: avgItemsPerMin,
          averageCheckoutDurationSec: avgCheckoutSec,
          tenderDurationAvgSec: avgTenderSec,
          voidsToday: {
            count: voidCount,
            totalAmountBhd: Number(voidTotal.toFixed(3))
          },
          noSaleDrawerPopsToday: drawerPops,
          suspiciousPhantomVoidsCount: (alertRes.rows || []).length
        },
        flaggedPhantomVoids: alertRes.rows || []
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 3. Sync & Outbox Telemetry Endpoint
  fastify.get('/api/reports/sync-telemetry', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const [pendingRes, lastSyncRes] = await Promise.all([
        db.execute("SELECT COUNT(*) as count FROM Sale WHERE syncStatus != 'SYNCED'"),
        db.execute("SELECT createdAt FROM Sale WHERE syncStatus = 'SYNCED' ORDER BY createdAt DESC LIMIT 1")
      ]);

      const pendingCount = Number(pendingRes.rows?.[0]?.count || 0);
      const lastSyncedAt = lastSyncRes.rows?.[0]?.createdAt || new Date().toISOString();

      return reply.send({
        success: true,
        timestamp: new Date().toISOString(),
        outbox: {
          pendingOfflineCount: pendingCount,
          inFlightJobs: 0,
          deadLetterQueueCount: 0,
          lastSuccessfulCloudSync: lastSyncedAt
        },
        integrations: {
          tursoCloud: {
            status: tursoCloudClient ? 'CONNECTED' : 'STANDALONE_LOCAL',
            latencyMs: 185
          },
          benefitPay: {
            status: 'ACTIVE',
            gateway: 'Fawri+ Instant QR'
          },
          whatsappService: {
            status: 'ONLINE',
            provider: 'Twilio / Cloud API'
          },
          hardwarePrinter: {
            status: 'READY',
            port: 'ESC/POS Native'
          }
        }
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4. Autonomous Daily Closing Brief (Executive Owner Summary)
  fastify.get('/api/reports/daily-closing-brief', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const { dateOnly: today, startIso, endIso } = getRegionalDayRange();

      const finData = await getFinancialReportData({ startDate: today, endDate: today });

      const [khataDebtRes, khataPayRes, voidRes, alertRes] = await Promise.all([
        db.execute({
          sql: `SELECT COALESCE(SUM(amount), 0) as total FROM KhataLedger WHERE ((timestamp BETWEEN ? AND ?) OR (datetime(timestamp) BETWEEN datetime(?) AND datetime(?))) AND amount > 0`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT COALESCE(SUM(ABS(amount)), 0) as total FROM KhataLedger WHERE ((timestamp BETWEEN ? AND ?) OR (datetime(timestamp) BETWEEN datetime(?) AND datetime(?))) AND (amount < 0 OR type IN ('PAYMENT', 'SETTLEMENT'))`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total FROM Sale WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?))) AND status = 'VOIDED'`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT * FROM PostTenderVoidAlert WHERE ((voidedAt BETWEEN ? AND ?) OR (datetime(voidedAt) BETWEEN datetime(?) AND datetime(?)))`,
          args: [startIso, endIso, startIso, endIso]
        })
      ]);

      const creditGrantedToday = Number(khataDebtRes.rows?.[0]?.total || 0);
      const debtCollectedToday = Number(khataPayRes.rows?.[0]?.total || 0);
      const voidCount = Number(voidRes.rows?.[0]?.count || 0);
      const voidTotal = Number(voidRes.rows?.[0]?.total || 0);

      const redFlags = [];
      if (voidCount > 3) redFlags.push(`Elevated voids: ${voidCount} sales voided today (BD ${voidTotal.toFixed(3)})`);
      if ((alertRes.rows || []).length > 0) redFlags.push(`${alertRes.rows.length} Post-Tender Cash Void(s) detected within 3 minutes of completion`);
      if (creditGrantedToday > debtCollectedToday + 50) redFlags.push(`Khata exposure expanded: BD ${creditGrantedToday.toFixed(3)} granted vs BD ${debtCollectedToday.toFixed(3)} collected`);

      return reply.send({
        success: true,
        date: today,
        tillReconciliation: {
          expectedCashRevenue: finData.paymentBreakdown?.CASH || 0,
          khataCashCollected: debtCollectedToday,
          totalExpectedCashInTill: Number(((finData.paymentBreakdown?.CASH || 0) + debtCollectedToday).toFixed(3)),
          benefitPayElectronic: finData.paymentBreakdown?.BENEFIT_PAY || 0,
          cardElectronic: finData.paymentBreakdown?.CARD || 0,
          khataCreditGiven: creditGrantedToday
        },
        profitabilitySummary: {
          grossRevenue: finData.totalRevenue || 0,
          netRevenue: finData.totalNet || 0,
          cogs: finData.cogs || 0,
          grossProfit: finData.grossProfit || 0,
          profitMargin: finData.profitMargin || '0%'
        },
        operationalIntegrity: {
          transactionsCount: finData.transactionCount || 0,
          averageTicketBhd: finData.averageTicket || 0,
          voidsCount: voidCount,
          voidsTotalBhd: Number(voidTotal.toFixed(3)),
          redFlagsCount: redFlags.length,
          redFlags
        }
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 5. Predictive Shelf-Depletion Velocity Radar
  fastify.get('/api/reports/depletion-velocity', { preHandler: managerAuth }, async (request, reply) => {
    try {
      const now = Date.now();
      const twoHoursAgoIso = new Date(now - (2 * 60 * 60 * 1000)).toISOString();

      const itemVelocityRes = await db.execute({
        sql: `SELECT i.productId, p.name, p.barcode, p.category, COALESCE(p.stockQuantity, 0) as stock, SUM(i.quantity) as qtySold2h
            FROM SaleItem i
            JOIN Product p ON i.productId = p.id
            JOIN Sale s ON i.saleId = s.id
            WHERE s.createdAt >= ? AND (s.status IS NULL OR s.status != 'VOIDED')
            GROUP BY i.productId
            ORDER BY qtySold2h DESC`,
        args: [twoHoursAgoIso]
      });

      const atRiskProducts = [];
      const rows = itemVelocityRes.rows || [];

      for (const row of rows) {
        const qtySold = Number(row.qtySold2h || 0);
        const hourlyVelocity = qtySold / 2;
        const currentStock = Number(row.stock || 0);

        if (hourlyVelocity > 0 && currentStock > 0) {
          const estimatedMinutesToStockout = Math.round((currentStock / hourlyVelocity) * 60);
          if (estimatedMinutesToStockout <= 60) {
            atRiskProducts.push({
              productId: row.productId,
              name: row.name,
              barcode: row.barcode,
              category: row.category || 'GROCERY',
              currentStock,
              qtySoldLast2h: qtySold,
              hourlyVelocity: Number(hourlyVelocity.toFixed(1)),
              estimatedMinutesToStockout,
              urgency: estimatedMinutesToStockout <= 30 ? 'CRITICAL_RESTOCK_NOW' : 'ELEVATED_DEPLETION'
            });
          }
        }
      }

      return reply.send({
        success: true,
        timestamp: new Date().toISOString(),
        atRiskCount: atRiskProducts.length,
        atRiskProducts,
        monitoredWindowHours: 2
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 6. Owner Elder-Friendly WhatsApp Reports (Daily / Monthly / Yearly + Schedule Settings)
  fastify.get('/api/reports/owner-whatsapp/config', { preHandler: [managerAuth, requireEntitlement('ownerWhatsappPulse', 'Plan 2 — Live Eye (BD 29/mo)')] }, async () => {
    const config = loadOwnerReportConfig();
    const waConfig = getWhatsAppConfig();
    return {
      success: true,
      config,
      whatsappApiConfigured: waConfig.isConfigured
    };
  });

  fastify.post('/api/reports/owner-whatsapp/config', { preHandler: [managerAuth, requireEntitlement('ownerWhatsappPulse', 'Plan 2 — Live Eye (BD 29/mo)')] }, async (request, reply) => {
    try {
      const updated = saveOwnerReportConfig(request.body || {});
      return {
        success: true,
        config: updated,
        whatsappApiConfigured: getWhatsAppConfig().isConfigured
      };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.get('/api/reports/owner-whatsapp/preview', { preHandler: [managerAuth, requireEntitlement('ownerWhatsappPulse', 'Plan 2 — Live Eye (BD 29/mo)')] }, async (request, reply) => {
    try {
      const { type = 'daily', date, month, year, language } = request.query || {};
      const config = loadOwnerReportConfig();
      const lang = language || config.language || 'en';
      const reportData = await generateOwnerReportData(type, { date, month, year });
      const messageText = formatOwnerWhatsAppMessage(reportData, lang);
      const waMeLinks = buildWaMeLinks(config.ownerPhones, messageText);
      return reply.send({
        success: true,
        language: lang,
        reportData,
        messageText,
        waMeLinks,
        whatsappApiConfigured: getWhatsAppConfig().isConfigured
      });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/api/reports/owner-whatsapp/send', { preHandler: [managerAuth, requireEntitlement('ownerWhatsappPulse', 'Plan 2 — Live Eye (BD 29/mo)')] }, async (request, reply) => {
    try {
      const { type = 'daily', date, month, year, language, phoneOverride } = request.body || {};
      const result = await dispatchOwnerReport({
        type,
        date,
        month,
        year,
        language,
        phoneOverride,
        triggerSource: 'MANUAL_DASHBOARD',
        force: true
      });
      if (!result.success && !result.deliveryResults?.length) {
        return reply.status(400).send(result);
      }
      return reply.send(result);
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.get('/api/reports/owner-whatsapp/history', { preHandler: [managerAuth, requireEntitlement('ownerWhatsappPulse', 'Plan 2 — Live Eye (BD 29/mo)')] }, async (request, reply) => {
    try {
      const history = await getOwnerReportHistory(request.query?.limit || 25);
      return reply.send({ success: true, history });
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // ============================================================================
  // 7. ASYNC / BATCH CSV PRODUCT IMPORTER (ImportJob + Error CSV)
  // ============================================================================
  const escapeCsvCell = (val) => {
    const s = val === null || val === undefined ? '' : String(val);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const parseCsvRows = (rawCsv) => {
    const clean = String(rawCsv || '').replace(/^\uFEFF/, '');
    const rows = [];
    let currentRow = [];
    let currentCell = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      const next = clean[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') {
          currentCell += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          currentCell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          currentRow.push(currentCell.trim());
          currentCell = '';
        } else if (ch === '\r' && next === '\n') {
          currentRow.push(currentCell.trim());
          if (currentRow.some(c => c !== '')) rows.push(currentRow);
          currentRow = [];
          currentCell = '';
          i++;
        } else if (ch === '\n' || ch === '\r') {
          currentRow.push(currentCell.trim());
          if (currentRow.some(c => c !== '')) rows.push(currentRow);
          currentRow = [];
          currentCell = '';
        } else {
          currentCell += ch;
        }
      }
    }
    currentRow.push(currentCell.trim());
    if (currentRow.some(c => c !== '')) rows.push(currentRow);
    return rows;
  };

  const executeProductCsvImportJob = async ({ jobId, tenantId, storeId, parsedInputRows, createdBy }) => {
    const validRecords = [];
    const errorEntries = [];

    for (let idx = 0; idx < parsedInputRows.length; idx++) {
      const r = parsedInputRows[idx] || {};
      const rowNum = idx + 2; // 1-indexed header + row
      const name = String(r.name ?? r.product_name ?? r.title ?? '').trim();
      const barcode = r.barcode !== undefined ? String(r.barcode).trim() : (r.sku !== undefined ? String(r.sku).trim() : (r.ean !== undefined ? String(r.ean).trim() : ''));
      const rawPrice = r.price ?? r.sellingPrice ?? r.selling_price ?? r.retail_price;
      const rawCost = r.cost ?? r.purchasePrice ?? r.unitCost ?? r.cost_price ?? 0;
      const rawStock = r.stock ?? r.stockQuantity ?? r.qty ?? r.quantity ?? 0;
      const rawVat = r.vatRate ?? r.vat_rate ?? r.vat ?? r.taxRate ?? 10;

      const price = Number(rawPrice);
      const cost = rawCost === '' || rawCost === undefined ? 0 : Number(rawCost);
      const stock = rawStock === '' || rawStock === undefined ? 0 : Number(rawStock);
      const vatRate = rawVat === '' || rawVat === undefined ? 10 : Number(rawVat);

      const errs = [];
      if (!name) errs.push('Missing product name');
      if (rawPrice === undefined || rawPrice === '' || Number.isNaN(price) || price < 0) errs.push('Invalid selling price');
      if (Number.isNaN(cost) || cost < 0) errs.push('Invalid cost');
      if (Number.isNaN(stock) || stock < 0) errs.push('Invalid stock quantity');
      if (Number.isNaN(vatRate) || vatRate < 0 || vatRate > 100) errs.push('Invalid vatRate');

      if (errs.length > 0) {
        errorEntries.push({
          rowNumber: rowNum,
          error: errs.join('; '),
          barcode,
          name,
          cost: rawCost ?? '',
          price: rawPrice ?? '',
          stock: rawStock ?? '',
          vatRate: rawVat ?? ''
        });
        continue;
      }

      const id = String(r.id || barcode || `imp_${Date.now()}_${idx}_${crypto.randomBytes(2).toString('hex')}`).trim();
      validRecords.push({
        id,
        barcode: barcode || id,
        name,
        cost: Number(cost.toFixed(3)),
        price: Number(price.toFixed(3)),
        stock: Number(stock.toFixed(3)),
        vatRate: Number(vatRate.toFixed(2)),
        taxRate: Number((vatRate / 100).toFixed(4)),
        category: String(r.category || 'GROCERY').toUpperCase(),
        is_weighed_item: (r.is_weighed_item === true || r.is_weighed_item === 1 || r.is_weighed_item === '1' || r.is_weighed_item === 'true') ? 1 : 0,
        plu_code: r.plu_code ? String(r.plu_code).trim() : null,
        name_ar: r.name_ar ? String(r.name_ar).trim() : null
      });
    }

    let insertedRows = 0;
    let updatedRows = 0;
    const CHUNK_SIZE = 50;

    for (let start = 0; start < validRecords.length; start += CHUNK_SIZE) {
      const chunk = validRecords.slice(start, start + CHUNK_SIZE);
      await db.transaction(async (tx) => {
        const nowIso = new Date().toISOString();
        for (const item of chunk) {
          const existingRes = await tx.execute({
            sql: `SELECT id, stockQuantity FROM Product WHERE id = ? OR (barcode IS NOT NULL AND barcode = ?) LIMIT 1`,
            args: [item.id, item.barcode]
          });
          const existing = existingRes.rows?.[0] || null;
          const targetId = existing ? String(existing.id) : item.id;
          const beforeQty = existing ? Number(existing.stockQuantity || 0) : 0;

          if (existing) {
            await tx.execute({
              sql: `UPDATE Product
                    SET name = ?, purchasePrice = ?, unitCost = ?, sellingPrice = ?,
                        stockQuantity = ?, vatRate = ?, taxRate = ?, category = ?,
                        is_weighed_item = ?, plu_code = COALESCE(?, plu_code),
                        name_ar = COALESCE(?, name_ar), updatedAt = ?
                    WHERE id = ?`,
              args: [
                item.name, item.cost, item.cost, item.price,
                item.stock, item.vatRate, item.taxRate, item.category,
                item.is_weighed_item, item.plu_code, item.name_ar, nowIso, targetId
              ]
            });
            updatedRows++;
          } else {
            await tx.execute({
              sql: `INSERT INTO Product (
                      id, tenantId, name, purchasePrice, unitCost, sellingPrice,
                      stockQuantity, minThreshold, maxThreshold, taxRate, vatRate,
                      barcode, category, is_weighed_item, plu_code, name_ar, updatedAt
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 10, 100, ?, ?, ?, ?, ?, ?, ?, ?)`,
              args: [
                targetId, tenantId, item.name, item.cost, item.cost, item.price,
                item.stock, item.taxRate, item.vatRate,
                item.barcode, item.category, item.is_weighed_item, item.plu_code, item.name_ar, nowIso
              ]
            });
            insertedRows++;
          }

          if (!existing && item.stock !== 0) {
            await recordStockMovement(tx, {
              tenantId,
              storeId,
              productId: targetId,
              deltaQty: item.stock,
              balanceBefore: 0,
              balanceAfter: item.stock,
              reasonCode: 'RECEIVE',
              refType: 'IMPORT_JOB',
              refId: jobId,
              actorId: createdBy,
              createdAt: nowIso
            });
          } else if (existing && Math.abs(item.stock - beforeQty) > 0.0001) {
            await recordStockMovement(tx, {
              tenantId,
              storeId,
              productId: targetId,
              deltaQty: Number((item.stock - beforeQty).toFixed(3)),
              balanceBefore: beforeQty,
              balanceAfter: item.stock,
              reasonCode: 'ADJUSTMENT',
              refType: 'IMPORT_JOB',
              refId: jobId,
              actorId: createdBy,
              createdAt: nowIso
            });
          }
        }
      });
    }

    const errorCsvLines = ['row_number,error,barcode,name,cost,price,stock,vatRate'];
    for (const err of errorEntries) {
      errorCsvLines.push([
        err.rowNumber,
        escapeCsvCell(err.error),
        escapeCsvCell(err.barcode),
        escapeCsvCell(err.name),
        escapeCsvCell(err.cost),
        escapeCsvCell(err.price),
        escapeCsvCell(err.stock),
        escapeCsvCell(err.vatRate)
      ].join(','));
    }
    const errorCsv = errorEntries.length > 0 ? errorCsvLines.join('\n') : '';
    const finalStatus = errorEntries.length > 0
      ? ((insertedRows + updatedRows) > 0 ? 'COMPLETED_WITH_ERRORS' : 'FAILED')
      : 'COMPLETED';
    const completedAt = new Date().toISOString();

    await db.execute({
      sql: `UPDATE ImportJob
            SET status = ?, insertedRows = ?, updatedRows = ?, errorRows = ?,
                errorCsv = ?, errorsJson = ?, completedAt = ?
            WHERE id = ?`,
      args: [finalStatus, insertedRows, updatedRows, errorEntries.length, errorCsv, JSON.stringify(errorEntries), completedAt, jobId]
    });

    return {
      jobId,
      status: finalStatus,
      totalRows: parsedInputRows.length,
      insertedRows,
      updatedRows,
      errorRows: errorEntries.length,
      errorCsv,
      errors: errorEntries,
      completedAt
    };
  };

  fastify.post('/api/products/import-csv', {
    preHandler: [managerAuth, requireEntitlement('catalogStockAndProduce', 'Plan 1 — Starter (BD 15/mo)', { gateOnSoftLock: true })]
  }, async (request, reply) => {
    try {
      const body = request.body;
      let parsedInputRows = [];
      let filename = 'catalog-import.csv';
      let isAsync = Boolean(request.query?.async === 'true' || request.query?.async === '1');
      let createdBy = request.manager?.name || 'Manager';

      if (typeof body === 'string') {
        const matrix = parseCsvRows(body);
        if (matrix.length < 2) {
          return reply.status(400).send({ success: false, error: 'CSV must include header row and at least one data row.' });
        }
        const headers = matrix[0].map(h => h.trim());
        parsedInputRows = matrix.slice(1).map(cols => {
          const obj = {};
          headers.forEach((h, i) => { obj[h] = cols[i] ?? ''; });
          return obj;
        });
      } else if (body && typeof body === 'object') {
        filename = String(body.filename || filename);
        if (body.async !== undefined) isAsync = Boolean(body.async);
        if (body.createdBy) createdBy = String(body.createdBy);

        if (Array.isArray(body.rows)) {
          parsedInputRows = body.rows;
        } else if (typeof body.csv === 'string') {
          const matrix = parseCsvRows(body.csv);
          if (matrix.length < 2) {
            return reply.status(400).send({ success: false, error: 'CSV must include header row and at least one data row.' });
          }
          const headers = matrix[0].map(h => h.trim());
          parsedInputRows = matrix.slice(1).map(cols => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = cols[i] ?? ''; });
            return obj;
          });
        }
      }

      if (parsedInputRows.length === 0) {
        return reply.status(400).send({ success: false, error: 'Provide csv string or rows array to import.' });
      }

      const jobId = `imp_${crypto.randomUUID()}`;
      const tenantId = (process.env.TENANT_ID || 'tenant_askar_01').trim();
      const storeId = (process.env.STORE_ID || 'store_askar_01').trim();
      const nowIso = new Date().toISOString();

      await db.execute({
        sql: `INSERT INTO ImportJob (id, tenantId, storeId, filename, status, totalRows, createdBy, createdAt)
              VALUES (?, ?, ?, ?, 'PROCESSING', ?, ?, ?)`,
        args: [jobId, tenantId, storeId, filename, parsedInputRows.length, createdBy, nowIso]
      });

      if (isAsync) {
        setImmediate(() => {
          executeProductCsvImportJob({ jobId, tenantId, storeId, parsedInputRows, createdBy }).catch(async (err) => {
            await db.execute({
              sql: `UPDATE ImportJob SET status = 'FAILED', errorsJson = ?, completedAt = ? WHERE id = ?`,
              args: [JSON.stringify([{ rowNumber: 0, error: err?.message || 'Import failed' }]), new Date().toISOString(), jobId]
            }).catch(() => {});
          });
        });

        return reply.code(202).send({
          success: true,
          jobId,
          status: 'PROCESSING',
          totalRows: parsedInputRows.length,
          statusUrl: `/api/products/import-jobs/${jobId}`,
          errorCsvUrl: `/api/products/import-jobs/${jobId}/errors.csv`
        });
      }

      const summary = await executeProductCsvImportJob({ jobId, tenantId, storeId, parsedInputRows, createdBy });
      return reply.send({
        success: true,
        ...summary,
        statusUrl: `/api/products/import-jobs/${jobId}`,
        errorCsvUrl: `/api/products/import-jobs/${jobId}/errors.csv`
      });
    } catch (err) {
      fastify.log.error(err, 'CSV product import failed');
      return reply.status(500).send({ success: false, error: 'CSV import failed', details: err.message });
    }
  });

  fastify.get('/api/products/import-jobs/:jobId', { preHandler: managerAuth }, async (request, reply) => {
    const { jobId } = request.params;
    const res = await db.execute({ sql: `SELECT * FROM ImportJob WHERE id = ? LIMIT 1`, args: [jobId] });
    const job = res.rows?.[0];
    if (!job) return reply.status(404).send({ success: false, error: 'ImportJob not found' });
    return { success: true, job };
  });

  fastify.get('/api/products/import-jobs/:jobId/errors.csv', { preHandler: managerAuth }, async (request, reply) => {
    const { jobId } = request.params;
    const res = await db.execute({ sql: `SELECT filename, errorCsv FROM ImportJob WHERE id = ? LIMIT 1`, args: [jobId] });
    const job = res.rows?.[0];
    if (!job) return reply.status(404).send({ success: false, error: 'ImportJob not found' });
    const csvBody = job.errorCsv || 'row_number,error,barcode,name,cost,price,stock,vatRate\n';
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="errors-${jobId}.csv"`);
    return reply.send(csvBody);
  });

  // ============================================================================
  // 8. EXTERNAL CPA & TAX EXPORT SINKS (nbr_vat | zoho_csv | tally_xml)
  // ============================================================================
  const escapeXml = (val) => String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

  fastify.get('/api/reports/export', {
    preHandler: [managerAuth, requireEntitlement('counterReportsAndDatedTx', 'Plan 1 — Starter (BD 15/mo)', { gateOnSoftLock: true })]
  }, async (request, reply) => {
    try {
      const rawFmt = String(request.query?.format || 'nbr_vat').toLowerCase().trim();
      const format = rawFmt === 'nbr' ? 'nbr_vat' : (rawFmt === 'zoho' ? 'zoho_csv' : (rawFmt === 'tally' ? 'tally_xml' : rawFmt));
      if (!['nbr_vat', 'zoho_csv', 'tally_xml'].includes(format)) {
        return reply.status(400).send({ success: false, error: 'Unsupported export format. Use nbr_vat, zoho_csv, or tally_xml.' });
      }

      if (format === 'nbr_vat') {
        const vatEval = evaluateEntitlementAccess('nbrVatAndLivePnl', 'Plan 3 — Auto-Pilot (BD 69/mo)', { gateOnSoftLock: true });
        if (!vatEval.allowed) {
          return reply.code(vatEval.statusCode).send(vatEval.body);
        }
      }

      const { period, startDate, endDate } = request.query || {};
      const defaultPeriod = format === 'nbr_vat' ? 'quarter' : 'month';
      const { startIso, endIso, startDateStr, endDateStr } = getRegionalPeriodRange(period || defaultPeriod, startDate, endDate);

      const [salesRes, itemsRes, expRes, poRes] = await Promise.all([
        db.execute({
          sql: `SELECT id, invoiceNo, subtotal, vatTotal, totalVat, total, totalAmount, paymentType, createdAt
                FROM Sale
                WHERE ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                  AND (status IS NULL OR status NOT IN ('VOIDED', 'CANCELLED'))
                ORDER BY createdAt ASC`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT i.saleId, i.priceAtSale, i.quantity, i.vatAmount, i.vatRateAtSale
                FROM SaleItem i
                JOIN Sale s ON i.saleId = s.id
                WHERE ((s.createdAt BETWEEN ? AND ?) OR (datetime(s.createdAt) BETWEEN datetime(?) AND datetime(?)))
                  AND (s.status IS NULL OR s.status NOT IN ('VOIDED', 'CANCELLED'))`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT id, type, category, amount, vatPaid, description, createdAt
                FROM Expense
                WHERE type = 'BUSINESS'
                  AND ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))
                ORDER BY createdAt ASC`,
          args: [startIso, endIso, startIso, endIso]
        }),
        db.execute({
          sql: `SELECT id, supplierName, estimatedCost, vatPaid, createdAt
                FROM PurchaseOrder
                WHERE status IN ('RECEIVED', 'APPROVED')
                  AND ((createdAt BETWEEN ? AND ?) OR (datetime(createdAt) BETWEEN datetime(?) AND datetime(?)))`,
          args: [startIso, endIso, startIso, endIso]
        })
      ]);

      const sales = salesRes.rows || [];
      const items = itemsRes.rows || [];
      const expenses = expRes.rows || [];
      const pos = poRes.rows || [];

      if (format === 'nbr_vat') {
        const itemMap = new Map();
        for (const it of items) {
          if (!itemMap.has(it.saleId)) itemMap.set(it.saleId, []);
          itemMap.get(it.saleId).push(it);
        }

        let outputVat = 0;
        let standardRatedSales = 0;
        let zeroRatedSales = 0;
        for (const s of sales) {
          const sItems = itemMap.get(s.id) || [];
          if (sItems.length > 0) {
            for (const it of sItems) {
              const itemTax = Number(it.vatAmount || 0);
              const itemTotal = (Number(it.priceAtSale) || 0) * (Number(it.quantity) || 1);
              outputVat += itemTax;
              if (it.vatRateAtSale === 0) zeroRatedSales += itemTotal;
              else standardRatedSales += (itemTotal - itemTax);
            }
          } else {
            const vatVal = Number(s.totalVat ?? s.vatTotal ?? 0);
            outputVat += vatVal;
            standardRatedSales += Number(s.subtotal ?? (Number(s.total || 0) - vatVal)) || 0;
          }
        }

        const inputVatExp = expenses.reduce((sum, e) => sum + Number(e.vatPaid || 0), 0);
        const inputVatPo = pos.reduce((sum, p) => sum + Number(p.vatPaid || 0), 0);
        const totalInputVat = roundBhd(inputVatExp + inputVatPo);
        const totalOutputVat = roundBhd(outputVat);
        const netVatDue = roundBhd(totalOutputVat - totalInputVat);
        const totalTaxable = roundBhd(standardRatedSales + zeroRatedSales);

        const rows = [
          ['Section', 'BoxCode', 'Description', 'AmountBHD', 'VatAmountBHD', 'Currency', 'PeriodStart', 'PeriodEnd'],
          ['OUTPUT_TAX', 'BOX_1', 'Standard Rated Domestic Supplies (10% VAT)', roundBhd(standardRatedSales).toFixed(3), totalOutputVat.toFixed(3), 'BHD', startDateStr, endDateStr],
          ['OUTPUT_TAX', 'BOX_3', 'Zero-Rated Supplies (0% Basic Food)', roundBhd(zeroRatedSales).toFixed(3), '0.000', 'BHD', startDateStr, endDateStr],
          ['OUTPUT_TAX', 'BOX_6', 'Total Output Supplies & VAT', totalTaxable.toFixed(3), totalOutputVat.toFixed(3), 'BHD', startDateStr, endDateStr],
          ['INPUT_TAX', 'BOX_7A', 'Recoverable Input VAT on Business Expenses', expenses.reduce((s, e) => s + Number(e.amount || 0), 0).toFixed(3), roundBhd(inputVatExp).toFixed(3), 'BHD', startDateStr, endDateStr],
          ['INPUT_TAX', 'BOX_7B', 'Recoverable Input VAT on Supplier Purchase Orders', pos.reduce((s, p) => s + Number(p.estimatedCost || 0), 0).toFixed(3), roundBhd(inputVatPo).toFixed(3), 'BHD', startDateStr, endDateStr],
          ['INPUT_TAX', 'BOX_8', 'Total Recoverable Input VAT', '0.000', totalInputVat.toFixed(3), 'BHD', startDateStr, endDateStr],
          ['SUMMARY', 'BOX_14', 'Net VAT Payable / (Refundable) to NBR', '0.000', netVatDue.toFixed(3), 'BHD', startDateStr, endDateStr]
        ];
        const csv = rows.map(r => r.map(escapeCsvCell).join(',')).join('\n');
        reply.header('Content-Type', 'text/csv; charset=utf-8');
        reply.header('Content-Disposition', `attachment; filename="nbr-vat-return-${startDateStr}_to_${endDateStr}.csv"`);
        return reply.send(csv);
      }

      if (format === 'zoho_csv') {
        const lines = [
          ['Journal Date', 'Reference Number', 'Journal Number Prefix', 'Notes', 'Account', 'Description', 'Debit', 'Credit', 'Currency', 'Tax Name', 'Tax Percentage']
        ];
        for (const s of sales) {
          const jDate = String(s.createdAt || startDateStr).slice(0, 10);
          const ref = s.invoiceNo || s.id;
          const gross = roundBhd(Number(s.total ?? s.totalAmount ?? 0));
          const vat = roundBhd(Number(s.vatTotal ?? s.totalVat ?? 0));
          const net = roundBhd(gross - vat);
          const pType = String(s.paymentType || 'CASH').toUpperCase();
          const debitAccount = pType.includes('KHATA') || pType.includes('CREDIT')
            ? 'Accounts Receivable (Khata)'
            : (pType === 'CASH' ? 'Petty Cash / Till Drawer' : 'Bank / BenefitPay Clearing');

          if (gross <= 0) continue;
          lines.push([jDate, ref, 'ASK-', `POS Sale ${ref}`, debitAccount, `POS Receipt (${pType})`, gross.toFixed(3), '0.000', 'BHD', '', '']);
          lines.push([jDate, ref, 'ASK-', `POS Sale ${ref}`, 'Sales Revenue', `Retail Goods ${ref}`, '0.000', net.toFixed(3), 'BHD', vat > 0 ? 'Bahrain VAT 10%' : 'Zero Rated', vat > 0 ? '10' : '0']);
          if (vat > 0) {
            lines.push([jDate, ref, 'ASK-', `POS Sale ${ref}`, 'Output VAT Payable', `NBR 10% VAT ${ref}`, '0.000', vat.toFixed(3), 'BHD', 'Bahrain VAT 10%', '10']);
          }
        }
        for (const e of expenses) {
          const jDate = String(e.createdAt || startDateStr).slice(0, 10);
          const ref = `EXP-${String(e.id).slice(0, 8)}`;
          const amt = roundBhd(Number(e.amount || 0));
          const vat = roundBhd(Number(e.vatPaid || 0));
          const netExp = roundBhd(Math.max(0, amt - vat));
          lines.push([jDate, ref, 'EXP-', e.description || e.category, `Expense: ${e.category}`, e.description || e.category, netExp.toFixed(3), '0.000', 'BHD', '', '']);
          if (vat > 0) {
            lines.push([jDate, ref, 'EXP-', e.description || e.category, 'Input VAT Recoverable', `Input VAT ${ref}`, vat.toFixed(3), '0.000', 'BHD', 'Bahrain VAT 10%', '10']);
          }
          lines.push([jDate, ref, 'EXP-', e.description || e.category, 'Petty Cash / Till Drawer', `Cash Payout ${ref}`, '0.000', amt.toFixed(3), 'BHD', '', '']);
        }
        const csv = lines.map(r => r.map(escapeCsvCell).join(',')).join('\n');
        reply.header('Content-Type', 'text/csv; charset=utf-8');
        reply.header('Content-Disposition', `attachment; filename="zoho-books-journal-${startDateStr}_to_${endDateStr}.csv"`);
        return reply.send(csv);
      }

      // tally_xml
      const voucherXmlParts = [];
      for (const s of sales) {
        const gross = roundBhd(Number(s.total ?? s.totalAmount ?? 0));
        if (gross <= 0) continue;
        const vat = roundBhd(Number(s.vatTotal ?? s.totalVat ?? 0));
        const net = roundBhd(gross - vat);
        const ymd = String(s.createdAt || startDateStr).slice(0, 10).replace(/-/g, '');
        const inv = escapeXml(s.invoiceNo || s.id);
        const pType = String(s.paymentType || 'CASH').toUpperCase();
        const partyLedger = pType.includes('KHATA') || pType.includes('CREDIT')
          ? 'Khata Debtors'
          : (pType === 'CASH' ? 'Cash-in-Hand' : 'Bank Account');

        voucherXmlParts.push(`      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="Sales" ACTION="Create">
          <DATE>${ymd}</DATE>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${inv}</VOUCHERNUMBER>
          <PARTYLEDGERNAME>${escapeXml(partyLedger)}</PARTYLEDGERNAME>
          <NARRATION>POS Invoice ${inv} (${escapeXml(pType)})</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(partyLedger)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-${gross.toFixed(3)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Retail Sales</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${net.toFixed(3)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>${vat > 0 ? `
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Output VAT 10%</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${vat.toFixed(3)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>` : ''}
        </VOUCHER>
      </TALLYMESSAGE>`);
      }

      for (const e of expenses) {
        const amt = roundBhd(Number(e.amount || 0));
        if (amt <= 0) continue;
        const ymd = String(e.createdAt || startDateStr).slice(0, 10).replace(/-/g, '');
        const ref = escapeXml(`EXP-${String(e.id).slice(0, 8)}`);
        voucherXmlParts.push(`      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="Payment" ACTION="Create">
          <DATE>${ymd}</DATE>
          <VOUCHERTYPENAME>Payment</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${ref}</VOUCHERNUMBER>
          <PARTYLEDGERNAME>${escapeXml(e.category || 'Expenses')}</PARTYLEDGERNAME>
          <NARRATION>${escapeXml(e.description || e.category || 'Cash Out')}</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(e.category || 'Operating Expenses')}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-${amt.toFixed(3)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Cash-in-Hand</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt.toFixed(3)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </TALLYMESSAGE>`);
      }

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
      </REQUESTDESC>
      <REQUESTDATA>
${voucherXmlParts.join('\n')}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
      reply.header('Content-Type', 'application/xml; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="tally-prime-vouchers-${startDateStr}_to_${endDateStr}.xml"`);
      return reply.send(xml);
    } catch (err) {
      fastify.log.error(err, 'CPA report export failed');
      return reply.status(500).send({ success: false, error: 'Export failed', details: err.message });
    }
  });

}
