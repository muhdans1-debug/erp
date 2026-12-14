// pos-mvp/src/components/PreviousBillsModal.tsx
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { 
  Printer, Search, X, Receipt, Eye, Clock, 
  FileText, RefreshCw, Calendar, ChevronDown, ChevronUp
} from 'lucide-react';
import { 
  RecentSale, 
  getRecentSales, 
  fetchRecentSalesFromDb,
  fetchSalesByDate,
  getSalesForDate
} from '../services/recentSalesService';
import { printFullReceipt, showToast } from '../utils/printer';
import { getRegionalParts } from '../utils/time';

interface PreviousBillsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type DateFilterPreset = 'ALL' | 'TODAY' | 'YESTERDAY' | 'CUSTOM';
type PaymentFilterPreset = 'ALL' | 'CASH' | 'BENEFIT' | 'KHATA';

export const PreviousBillsModal: React.FC<PreviousBillsModalProps> = ({ isOpen, onClose }) => {
  const [sales, setSales] = useState<RecentSale[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<PaymentFilterPreset>('ALL');
  const [dateFilter, setDateFilter] = useState<DateFilterPreset>('ALL');
  const [customDate, setCustomDate] = useState<string>('');
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [previewSale, setPreviewSale] = useState<RecentSale | null>(null);
  const [loading, setLoading] = useState(false);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Regional Date Keys
  const todayKey = useMemo(() => getRegionalParts().dateOnly, []);
  const yesterdayKey = useMemo(() => getRegionalParts(Date.now() - 86400000).dateOnly, []);

  // Helper to extract YYYY-MM-DD from ISO or localized timestamp
  const getDateKey = useCallback((isoString?: string): string => {
    if (!isoString) return '';
    try {
      return getRegionalParts(isoString).dateOnly;
    } catch {
      return (isoString || '').substring(0, 10);
    }
  }, []);

  // Format date header for daily grouping
  const formatDayHeader = useCallback((dateKey: string) => {
    const isToday = dateKey === todayKey;
    const isYesterday = dateKey === yesterdayKey;

    try {
      const parts = dateKey.split('-').map(Number);
      if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        const dateObj = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
        const dayNameEn = dateObj.toLocaleDateString('en-GB', { weekday: 'long' });
        const formattedEn = dateObj.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

        let titleEn = `${dayNameEn}, ${formattedEn}`;
        let badgeText = '';
        let badgeColor = 'bg-neutral-800 text-zinc-300 border-neutral-700';

        if (isToday) {
          titleEn = `Today • ${dayNameEn}, ${formattedEn}`;
          badgeText = 'TODAY (اليوم)';
          badgeColor = 'bg-green-500/20 text-green-400 border-green-500/30';
        } else if (isYesterday) {
          titleEn = `Yesterday • ${dayNameEn}, ${formattedEn}`;
          badgeText = 'YESTERDAY (أمس)';
          badgeColor = 'bg-blue-500/20 text-blue-400 border-blue-500/30';
        }

        return { titleEn, badgeText, badgeColor, isToday, isYesterday };
      }
    } catch {}

    return { 
      titleEn: dateKey || 'Past Bills', 
      badgeText: '', 
      badgeColor: 'bg-neutral-800 text-zinc-300 border-neutral-700', 
      isToday: false, 
      isYesterday: false 
    };
  }, [todayKey, yesterdayKey]);

  // Format date string for individual bill cards
  const formatBillDate = useCallback((isoString?: string): string => {
    if (!isoString) return '';
    try {
      const d = new Date(isoString);
      if (isNaN(d.getTime())) return isoString;
      return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return '';
    }
  }, []);

  // Format exact time for individual bill cards
  const formatBillTime = useCallback((isoString?: string): string => {
    if (!isoString) return '';
    try {
      const d = new Date(isoString);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
    } catch {
      return '';
    }
  }, []);

  // Helper to format date relative (e.g. 5m ago)
  const formatTimeAgo = useCallback((isoString?: string): string => {
    if (!isoString) return '';
    try {
      const date = new Date(isoString);
      if (isNaN(date.getTime())) return '';
      const now = new Date();
      const diffSecs = Math.floor((now.getTime() - date.getTime()) / 1000);

      if (diffSecs < 60) return 'Just now';
      const diffMins = Math.floor(diffSecs / 60);
      if (diffMins < 60) return `${diffMins}m ago`;
      const diffHours = Math.floor(diffMins / 60);
      if (diffHours < 24) return `${diffHours}h ago`;
      const diffDays = Math.floor(diffHours / 24);
      return `${diffDays}d ago`;
    } catch {
      return '';
    }
  }, []);

  // Initial load on open
  useEffect(() => {
    if (!isOpen) return;

    // 1. Instant synchronous read from localStorage
    const local = getRecentSales();
    if (local && local.length > 0) {
      setSales(local);
    }

    // 2. Fetch full historical bills from DB/API in background
    setLoading(true);
    fetchRecentSalesFromDb({ limit: 30, forceRefresh: true })
      .then((dbSales) => {
        if (Array.isArray(dbSales) && dbSales.length > 0) {
          setSales(dbSales);
        }
      })
      .finally(() => setLoading(false));

    // 3. Listen for any new sales completed reactively
    const handleUpdate = () => {
      setSales(getRecentSales());
    };
    window.addEventListener('askar-recent-sales-updated', handleUpdate);

    // Focus search input
    setTimeout(() => {
      searchInputRef.current?.focus();
    }, 100);

    return () => {
      window.removeEventListener('askar-recent-sales-updated', handleUpdate);
    };
  }, [isOpen]);

  // Handle ESC key to close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewSale) {
          setPreviewSale(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, previewSale, onClose]);

  // Handle selecting a Date Filter
  const handleSelectDateFilter = async (preset: DateFilterPreset, pickedCustomDate?: string) => {
    setDateFilter(preset);
    let targetDateKey: string | null = null;

    if (preset === 'ALL') {
      setLoading(true);
      try {
        const fetched = await fetchRecentSalesFromDb({ limit: 30, forceRefresh: true });
        if (fetched && fetched.length > 0) {
          setSales(fetched);
        }
      } catch (err) {
        console.warn('Failed to load all sales:', err);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (preset === 'TODAY') {
      targetDateKey = todayKey;
    } else if (preset === 'YESTERDAY') {
      targetDateKey = yesterdayKey;
    } else if (preset === 'CUSTOM') {
      const selected = pickedCustomDate || customDate || todayKey;
      setCustomDate(selected);
      targetDateKey = selected;
    }

    if (targetDateKey) {
      // Check if we already have sales for this date
      const existingForDay = getSalesForDate(targetDateKey, sales);
      if (existingForDay.length < 5) {
        setLoading(true);
        try {
          const fetched = await fetchSalesByDate(targetDateKey);
          if (fetched && fetched.length > 0) {
            setSales((prev) => {
              const prevMap = new Map<string, RecentSale>();
              for (const s of prev) if (s?.invoiceNo) prevMap.set(s.invoiceNo, s);
              for (const s of fetched) if (s?.invoiceNo) prevMap.set(s.invoiceNo, s);
              return Array.from(prevMap.values()).sort(
                (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
              );
            });
          }
        } catch (err) {
          console.warn('Failed to fetch sales for date:', targetDateKey, err);
        } finally {
          setLoading(false);
        }
      }
    }
  };

  // Manual refresh button
  const handleManualRefresh = async () => {
    setLoading(true);
    try {
      showToast('🔄 Refreshing previous bills...');
      let targetDate: string | undefined;
      if (dateFilter === 'TODAY') targetDate = todayKey;
      else if (dateFilter === 'YESTERDAY') targetDate = yesterdayKey;
      else if (dateFilter === 'CUSTOM' && customDate) targetDate = customDate;

      const freshSales = await fetchRecentSalesFromDb({ date: targetDate, limit: 30, forceRefresh: true });
      if (freshSales && freshSales.length > 0) {
        setSales(freshSales);
        showToast(`✅ Loaded ${freshSales.length} bills`);
      } else {
        showToast('ℹ️ No bills found');
      }
    } catch {
      showToast('❌ Refresh failed');
    } finally {
      setLoading(false);
    }
  };

  // Pagination: Load more historical bills on demand
  const handleLoadMore = async () => {
    setLoading(true);
    try {
      const nextLimit = sales.length + 30;
      let targetDate: string | undefined;
      if (dateFilter === 'TODAY') targetDate = todayKey;
      else if (dateFilter === 'YESTERDAY') targetDate = yesterdayKey;
      else if (dateFilter === 'CUSTOM' && customDate) targetDate = customDate;

      const more = await fetchRecentSalesFromDb({ date: targetDate, limit: nextLimit, forceRefresh: true });
      if (more && more.length > 0) {
        setSales(more);
        showToast(`✅ Loaded ${more.length} bills`);
      } else {
        showToast('ℹ️ No more bills available');
      }
    } catch {
      showToast('❌ Failed to load more bills');
    } finally {
      setLoading(false);
    }
  };

  // Filtered sales
  const filteredSales = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^#/, '').replace(/^inv-/, '');
    
    return sales.filter((s) => {
      // 1. Date Filter
      const saleDate = getDateKey(s.timestamp);
      if (dateFilter === 'TODAY' && saleDate !== todayKey) return false;
      if (dateFilter === 'YESTERDAY' && saleDate !== yesterdayKey) return false;
      if (dateFilter === 'CUSTOM' && customDate && saleDate !== customDate) return false;

      // 2. Payment filter
      if (filterMode === 'CASH' && !s.paymentMode?.toUpperCase().includes('CASH')) return false;
      if (filterMode === 'BENEFIT' && !s.paymentMode?.toUpperCase().includes('BENEFIT')) return false;
      if (filterMode === 'KHATA' && !['KHATA', 'CREDIT', 'CREDIT_PERSONAL'].includes(s.paymentMode?.toUpperCase())) return false;

      // 3. Query filter
      if (!q) return true;
      const invClean = (s.invoiceNo || '').toLowerCase().replace(/^#/, '').replace(/^inv-/, '');
      if (invClean.includes(q)) return true;
      if (s.customerName && s.customerName.toLowerCase().includes(q)) return true;
      if (s.paymentMode && s.paymentMode.toLowerCase().includes(q)) return true;
      if (saleDate.includes(q)) return true;
      
      // Also match item names
      if (s.items && s.items.some((it) => it.name && it.name.toLowerCase().includes(q))) return true;

      return false;
    });
  }, [sales, searchQuery, filterMode, dateFilter, customDate, todayKey, yesterdayKey, getDateKey]);

  // Total revenue of current filtered set
  const filteredTotalRevenue = useMemo(() => {
    return filteredSales.reduce((sum, s) => sum + (Number(s.total) || 0), 0);
  }, [filteredSales]);

  // Group filtered sales by day
  const groupedSales = useMemo(() => {
    const groups: Record<string, RecentSale[]> = {};
    for (const sale of filteredSales) {
      const key = getDateKey(sale.timestamp) || 'Other';
      if (!groups[key]) groups[key] = [];
      groups[key].push(sale);
    }

    // Sort dates descending (newest day first)
    const sortedKeys = Object.keys(groups).sort((a, b) => b.localeCompare(a));
    return sortedKeys.map((key) => {
      const daySales = groups[key];
      const dayTotal = daySales.reduce((acc, it) => acc + (Number(it.total) || 0), 0);
      return {
        dateKey: key,
        sales: daySales,
        count: daySales.length,
        totalAmount: dayTotal,
        header: formatDayHeader(key)
      };
    });
  }, [filteredSales, getDateKey, formatDayHeader]);

  // Toggle Day collapse
  const toggleDayCollapse = (dateKey: string) => {
    setCollapsedDays((prev) => ({
      ...prev,
      [dateKey]: !prev[dateKey]
    }));
  };

  // Handle reprint action
  const handleReprint = async (sale: RecentSale) => {
    const saleId = sale.invoiceNo;
    setPrintingId(saleId);
    try {
      showToast(`🖨️ Printing Receipt #${sale.invoiceNo}...`);

      const formattedItems = (sale.items || []).map((it) => ({
        id: it.name,
        name: it.name,
        nameAr: it.nameAr,
        qty: it.qty,
        price: it.price,
        vatRate: it.vatRate !== undefined ? it.vatRate : 10,
        is_weighed_item: it.is_weighed_item,
        scaleWeight: it.scaleWeight
      }));

      await printFullReceipt({
        invoiceNo: sale.invoiceNo,
        items: formattedItems as any,
        subtotal: sale.subtotal,
        vat: sale.vat,
        total: sale.total,
        paymentMode: sale.paymentMode,
        cashTendered: sale.cashTendered,
        changeDue: sale.changeDue,
        customerName: sale.customerName,
        customerCardUid: sale.customerCardUid,
        customerId: sale.customerId,
        cashierName: sale.cashierName || 'Register 01',
        transactionRef: sale.transactionRef,
        saleDate: sale.timestamp || undefined,
        reprintDate: new Date(),
        isReprint: true, // 🏷️ Tag as duplicate reprint
        isVoided: (sale as any).status === 'VOIDED',
        isMess: (sale as any).isMess,
        groupName: (sale as any).groupName,
        shopperName: (sale as any).shopperName,
        previousBalance: sale.previousBalance,
        newBalance: sale.newBalance
      });

      showToast(`✅ Receipt #${sale.invoiceNo} Printed!`);
    } catch (err) {
      console.error('Failed to reprint receipt:', err);
      showToast('❌ Failed to reprint receipt');
    } finally {
      setTimeout(() => setPrintingId(null), 800);
    }
  };

  if (!isOpen) return null;

  const mostRecent = sales[0] || null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-2 sm:p-4">
      <div className="w-full max-w-5xl h-[94vh] flex flex-col bg-[#0b090a] border border-[#2b272a] rounded-[22px] shadow-2xl overflow-hidden">
        
        {/* Top Header Bar */}
        <div className="flex items-center justify-between px-6 py-3.5 bg-[#161416] border-b border-[#2b272a]">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-[#221f21] rounded-xl border border-[#383336] text-emerald-400">
              <Receipt className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-xl font-black text-[#f8f9fa] tracking-wide flex items-center gap-2">
                PREVIOUS BILLS &amp; REPRINTS
                <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[#221f21] text-[#adb5bd] border border-[#383336]">
                  F9
                </span>
              </h2>
              <p className="text-xs text-[#adb5bd]">سجل الفواتير السابقة وإعادة الطباعة حسب التاريخ</p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="w-10 h-10 flex items-center justify-center rounded-full bg-[#221f21] hover:bg-[#2b272a] text-[#adb5bd] hover:text-[#f8f9fa] border border-[#383336] active:scale-95 transition-all cursor-pointer"
            title="Close [ESC]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Pinned Most Recent Bill Quick-Action (Zero-Search 1-Tap) */}
        {mostRecent && !searchQuery && dateFilter === 'ALL' && filterMode === 'ALL' && (
          <div className="bg-[#161416] border-b border-[#2b272a] px-6 py-2.5 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-2.5 h-2.5 rounded-full bg-[#10b981] shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] font-bold text-[#adb5bd] uppercase tracking-wider">LATEST BILL:</span>
                  <span className="text-sm font-black text-[#f8f9fa]">#{mostRecent.invoiceNo}</span>
                  <span className="text-xs text-emerald-400 font-bold">
                    {formatBillDate(mostRecent.timestamp)} • {formatBillTime(mostRecent.timestamp)}
                  </span>
                  <span className="text-xs text-[#adb5bd]">({formatTimeAgo(mostRecent.timestamp)})</span>
                </div>
                <div className="text-xs text-[#ced4da] truncate">
                  {mostRecent.items?.length || 0} items • {mostRecent.paymentMode} • <span className="font-bold text-emerald-400">BD {mostRecent.total.toFixed(3)}</span>
                </div>
              </div>
            </div>

            <button
              onClick={() => handleReprint(mostRecent)}
              disabled={printingId === mostRecent.invoiceNo}
              className="px-4 py-2 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] font-black rounded-xl text-xs flex items-center gap-2 active:scale-95 transition-all shrink-0 cursor-pointer disabled:opacity-50"
            >
              {printingId === mostRecent.invoiceNo ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>PRINTING...</span>
                </>
              ) : (
                <>
                  <Printer className="w-4 h-4" />
                  <span>REPRINT LAST BILL</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* Search & Date Filter Bar */}
        <div className="p-4 bg-[#0b090a] border-b border-[#2b272a] space-y-3">
          
          {/* Row 1: Search Input */}
          <div className="relative">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-[#adb5bd]" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search invoice digits (e.g. 5048), customer name, or item..."
              className="w-full h-11 pl-12 pr-10 bg-[#161416] border border-[#383336] rounded-xl text-[#f8f9fa] placeholder-[#6c757d] text-sm font-semibold focus:outline-none focus:border-[#f8f9fa] transition-colors"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-[#adb5bd] hover:text-[#f8f9fa]"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Row 2: Date Selector & Payment Method Filters */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            
            {/* Left: Date Presets */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-bold text-[#adb5bd] uppercase tracking-wider flex items-center gap-1 mr-1">
                <Calendar className="w-3.5 h-3.5 text-emerald-400" />
                Date:
              </span>
              
              <button
                onClick={() => handleSelectDateFilter('ALL')}
                className={`px-3.5 h-9 rounded-xl text-xs font-black transition-all cursor-pointer flex items-center gap-1.5 ${
                  dateFilter === 'ALL'
                    ? 'bg-[#f8f9fa] text-[#0b090a]'
                    : 'bg-[#161416] text-[#ced4da] hover:bg-[#221f21] border border-[#2b272a]'
                }`}
              >
                <span>All Dates</span>
                <span className="text-[10px] opacity-75">(الكل)</span>
              </button>

              <button
                onClick={() => handleSelectDateFilter('TODAY')}
                className={`px-3.5 h-9 rounded-xl text-xs font-black transition-all cursor-pointer flex items-center gap-1.5 ${
                  dateFilter === 'TODAY'
                    ? 'bg-[#f8f9fa] text-[#0b090a]'
                    : 'bg-[#161416] text-[#ced4da] hover:bg-[#221f21] border border-[#2b272a]'
                }`}
              >
                <span>Today</span>
                <span className="text-[10px] opacity-75">(اليوم)</span>
              </button>

              <button
                onClick={() => handleSelectDateFilter('YESTERDAY')}
                className={`px-3.5 h-9 rounded-xl text-xs font-black transition-all cursor-pointer flex items-center gap-1.5 ${
                  dateFilter === 'YESTERDAY'
                    ? 'bg-[#f8f9fa] text-[#0b090a]'
                    : 'bg-[#161416] text-[#ced4da] hover:bg-[#221f21] border border-[#2b272a]'
                }`}
              >
                <span>Yesterday</span>
                <span className="text-[10px] opacity-75">(أمس)</span>
              </button>

              {/* Pick Date Calendar Input */}
              <div className={`relative flex items-center rounded-xl border h-9 px-2 transition-all ${
                dateFilter === 'CUSTOM'
                  ? 'bg-[#221f21] border-[#f8f9fa] text-[#f8f9fa]'
                  : 'bg-[#161416] border-[#2b272a] text-[#ced4da] hover:border-[#383336]'
              }`}>
                <Calendar className="w-3.5 h-3.5 mr-1.5 text-[#adb5bd]" />
                <input
                  type="date"
                  value={customDate}
                  onChange={(e) => {
                    if (e.target.value) {
                      handleSelectDateFilter('CUSTOM', e.target.value);
                    }
                  }}
                  max={todayKey}
                  className="bg-transparent text-xs font-black text-[#f8f9fa] focus:outline-none cursor-pointer"
                  title="Choose a specific past date"
                />
                {dateFilter === 'CUSTOM' && (
                  <button
                    onClick={() => handleSelectDateFilter('ALL')}
                    className="ml-1 text-[#adb5bd] hover:text-[#f8f9fa]"
                    title="Clear date selection"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Right: Payment Mode Filter Chips */}
            <div className="flex items-center gap-1.5 overflow-x-auto">
              {(['ALL', 'CASH', 'BENEFIT', 'KHATA'] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => setFilterMode(mode)}
                  className={`px-3 h-8 rounded-lg text-xs font-black transition-all cursor-pointer whitespace-nowrap ${
                    filterMode === mode
                      ? 'bg-[#f8f9fa] text-[#0b090a]'
                      : 'bg-[#161416] border border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21] hover:text-[#f8f9fa]'
                  }`}
                >
                  {mode === 'BENEFIT' ? 'BENEFITPAY' : mode}
                </button>
              ))}
            </div>

          </div>
        </div>

        {/* Daily / Filtered Summary Bar */}
        <div className="px-6 py-2 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between text-xs">
          <div className="flex items-center gap-2 sm:gap-4 flex-wrap">
            <span className="font-bold text-[#ced4da]">
              {dateFilter === 'ALL' && 'All Dates (جميع التواريخ)'}
              {dateFilter === 'TODAY' && `Today: ${todayKey} (اليوم)`}
              {dateFilter === 'YESTERDAY' && `Yesterday: ${yesterdayKey} (أمس)`}
              {dateFilter === 'CUSTOM' && `Date: ${customDate}`}
            </span>
            <span className="text-[#383336]">•</span>
            <span className="text-[#adb5bd]">
              <strong className="text-[#f8f9fa]">{filteredSales.length}</strong> {filteredSales.length === 1 ? 'bill' : 'bills'}
            </span>
            <span className="text-[#383336]">•</span>
            <span className="text-[#adb5bd]">
              Total: <strong className="text-emerald-400 font-black">BD {filteredTotalRevenue.toFixed(3)}</strong>
            </span>
          </div>

          <button
            onClick={handleManualRefresh}
            disabled={loading}
            className="flex items-center gap-1.5 text-[#adb5bd] hover:text-[#f8f9fa] cursor-pointer transition-colors text-xs font-semibold shrink-0"
            title="Refresh from SQLite / Server"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-emerald-400' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Main Body: List + Slip Preview */}
        <div className="flex-1 overflow-hidden flex flex-col md:flex-row">
          
          {/* Bills List Grouped By Date */}
          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            {loading && sales.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-[#adb5bd] gap-3">
                <RefreshCw className="w-8 h-8 animate-spin text-emerald-400" />
                <p className="text-sm font-semibold">Loading sales from database...</p>
              </div>
            ) : filteredSales.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-[#adb5bd] gap-3">
                <FileText className="w-12 h-12 text-[#383336]" />
                <p className="text-base font-bold text-[#ced4da]">No transactions found</p>
                <p className="text-xs text-[#adb5bd] text-center max-w-sm">
                  {searchQuery 
                    ? `No sales match "${searchQuery}" for the chosen filters.` 
                    : dateFilter !== 'ALL'
                    ? 'No sales recorded for this date on this terminal.'
                    : 'No recent transactions recorded on this terminal.'}
                </p>
                {dateFilter !== 'ALL' && (
                  <button
                    onClick={() => handleSelectDateFilter('ALL')}
                    className="mt-2 px-4 py-2 bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] text-xs font-bold rounded-xl border border-[#383336] cursor-pointer"
                  >
                    View All Dates (عرض جميع التواريخ)
                  </button>
                )}
              </div>
            ) : (
              groupedSales.map((group) => {
                const isCollapsed = collapsedDays[group.dateKey] !== undefined ? collapsedDays[group.dateKey] : !group.header.isToday;

                return (
                  <div key={group.dateKey} className="space-y-2.5">
                    
                    {/* Day Group Header */}
                    <div 
                      onClick={() => toggleDayCollapse(group.dateKey)}
                      className="flex items-center justify-between px-4 py-2.5 bg-[#161416] border border-[#2b272a] rounded-xl cursor-pointer select-none hover:border-[#383336] transition-colors sticky top-0 z-10"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Calendar className="w-4 h-4 text-emerald-400 shrink-0" />
                        <span className="text-sm font-black text-[#f8f9fa] truncate">
                          {group.header.titleEn}
                        </span>
                        {group.header.badgeText && (
                          <span className={`text-[10px] font-black px-2 py-0.5 rounded border shrink-0 ${group.header.badgeColor}`}>
                            {group.header.badgeText}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-xs font-bold px-2 py-0.5 rounded bg-[#221f21] text-[#ced4da] border border-[#383336]">
                          {group.count} {group.count === 1 ? 'Bill' : 'Bills'}
                        </span>
                        <span className="text-sm font-black text-emerald-400">
                          BD {group.totalAmount.toFixed(3)}
                        </span>
                        {isCollapsed ? (
                          <ChevronDown className="w-4 h-4 text-[#adb5bd]" />
                        ) : (
                          <ChevronUp className="w-4 h-4 text-[#adb5bd]" />
                        )}
                      </div>
                    </div>

                    {/* Bills for this day */}
                    {!isCollapsed && (
                      <div className="space-y-2.5 pl-1 sm:pl-2">
                        {group.sales.map((sale, idx) => {
                          const isPrinting = printingId === sale.invoiceNo;
                          const isSelectedForPreview = previewSale?.invoiceNo === sale.invoiceNo;

                          return (
                            <div
                              key={`${sale.invoiceNo}-${idx}`}
                              className={`p-3.5 rounded-xl border transition-all ${
                                isSelectedForPreview
                                  ? 'bg-[#221f21] border-emerald-500 ring-1 ring-emerald-500/40'
                                  : 'bg-[#161416] border-[#2b272a] hover:border-[#383336]'
                              }`}
                            >
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                
                                {/* Left: Invoice, Date & Time, Meta */}
                                <div className="space-y-1.5 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-base font-black text-[#f8f9fa] tracking-wide">
                                      #{sale.invoiceNo}
                                    </span>
                                    
                                    {/* Payment Mode Badge */}
                                    <span className={`text-[11px] font-black px-2.5 py-0.5 rounded-md uppercase tracking-wider ${
                                      sale.paymentMode?.toUpperCase().includes('BENEFIT')
                                        ? 'bg-red-500/15 text-red-400 border border-red-500/30'
                                        : sale.paymentMode?.toUpperCase().includes('KHATA') || sale.paymentMode?.toUpperCase().includes('CREDIT')
                                        ? 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/30'
                                        : 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                                    }`}>
                                      {sale.paymentMode || 'CASH'}
                                    </span>

                                    {/* Date Badge */}
                                    <span className="text-xs font-bold px-2 py-0.5 rounded bg-[#221f21] text-[#ced4da] border border-[#383336] flex items-center gap-1.5">
                                      <Calendar className="w-3.5 h-3.5 text-emerald-400" />
                                      {formatBillDate(sale.timestamp)}
                                    </span>

                                    {/* Exact Time Badge */}
                                    <span className="text-xs text-[#adb5bd] flex items-center gap-1 font-medium">
                                      <Clock className="w-3.5 h-3.5 text-[#6c757d]" />
                                      {formatBillTime(sale.timestamp)}
                                      <span className="text-[#6c757d] font-normal">({formatTimeAgo(sale.timestamp)})</span>
                                    </span>
                                  </div>

                                  {/* Customer or Items Snippet */}
                                  <div className="text-xs text-[#ced4da] truncate">
                                    {sale.customerName ? (
                                      <span className="font-bold text-indigo-300 mr-2 bg-indigo-500/10 px-1.5 py-0.5 rounded border border-indigo-500/25">
                                        {sale.customerName}
                                      </span>
                                    ) : null}
                                    <span className="text-[#adb5bd]">
                                      {sale.items && sale.items.length > 0
                                        ? sale.items.map((it) => `${it.name}${it.qty > 1 ? ` (×${it.qty}${it.is_weighed_item ? 'kg' : ''})` : ''}`).join(', ')
                                        : 'Standard Sale'}
                                    </span>
                                  </div>
                                </div>

                                {/* Right: Total Amount & Action Buttons */}
                                <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#2b272a]">
                                  <div className="text-right">
                                    <div className="text-[11px] text-[#adb5bd]">Total</div>
                                    <div className="text-lg font-black text-emerald-400">
                                      BD {sale.total.toFixed(3)}
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-2">
                                    {/* Preview Button */}
                                    <button
                                      onClick={() => setPreviewSale(isSelectedForPreview ? null : sale)}
                                      className={`p-2.5 rounded-xl border transition-all cursor-pointer ${
                                        isSelectedForPreview
                                          ? 'bg-[#f8f9fa] text-[#0b090a] border-[#f8f9fa]'
                                          : 'bg-[#221f21] hover:bg-[#2b272a] text-[#ced4da] border-[#383336]'
                                      }`}
                                      title="Preview Thermal Receipt"
                                    >
                                      <Eye className="w-4 h-4" />
                                    </button>

                                    {/* Print Button */}
                                    <button
                                      onClick={() => handleReprint(sale)}
                                      disabled={isPrinting}
                                      className="h-10 px-4 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] font-black rounded-xl text-xs flex items-center gap-1.5 active:scale-95 transition-all cursor-pointer disabled:opacity-50"
                                      title="Reprint Bill"
                                    >
                                      {isPrinting ? (
                                        <>
                                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                          <span>PRINTING...</span>
                                        </>
                                      ) : (
                                        <>
                                          <Printer className="w-3.5 h-3.5" />
                                          <span>PRINT</span>
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </div>

                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                  </div>
                );
              })
            )}

            {sales.length >= 25 && !loading && (
              <div className="pt-2 pb-6 flex justify-center">
                <button
                  type="button"
                  onClick={handleLoadMore}
                  className="px-6 py-2.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-[#f8f9fa] font-bold text-xs rounded-xl border border-[#383336] flex items-center gap-2 cursor-pointer transition-all"
                >
                  <ChevronDown className="w-4 h-4 text-emerald-400" />
                  <span>Load More Bills (عرض المزيد من الفواتير)</span>
                </button>
              </div>
            )}
          </div>

          {/* Right Pane: Thermal Slip Live Preview */}
          {previewSale && (
            <div className="w-full md:w-80 lg:w-96 bg-[#0b090a] border-t md:border-t-0 md:border-l border-[#2b272a] flex flex-col h-full">
              
              <div className="p-3 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-emerald-400" />
                  <span className="text-xs font-bold text-[#f8f9fa] uppercase tracking-wider">
                    THERMAL SLIP PREVIEW
                  </span>
                </div>
                <button
                  onClick={() => setPreviewSale(null)}
                  className="p-1 rounded text-[#adb5bd] hover:text-[#f8f9fa] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Scrollable Receipt Preview Paper (Elder-First 900-Black) */}
              <div className="flex-1 overflow-y-auto p-3 bg-[#161416] flex justify-center">
                <div className="w-full max-w-[320px] bg-white text-black p-3 rounded shadow-2xl font-mono font-black text-xs select-text">
                  
                  {/* Shop Compact Header */}
                  <div className="text-center font-black text-sm">LAYALI SUPERMARKET أسواق ليالي</div>
                  <div className="text-center text-[10px] font-black text-black">CR: 790614189 | VAT: 200012345678901</div>
                  <div className="text-center text-[10px] font-black text-black">Tel: +973 33843855</div>
                  
                  {/* Solid Black Duplicate Notice */}
                  <div className="my-1.5 bg-black text-white py-1 px-2 text-center font-black text-[11px]">
                    *** DUPLICATE / REPRINT COPY ***
                  </div>

                  {/* Meta */}
                  <div className="flex justify-between text-[11px] font-black mt-1">
                    <span>INV: #{previewSale.invoiceNo}</span>
                    <span>{previewSale.paymentMode}</span>
                  </div>
                  <div className="flex justify-between text-[10px] font-black text-black">
                    <span>ORIG DATE:</span>
                    <span>{formatBillDate(previewSale.timestamp)} {formatBillTime(previewSale.timestamp)}</span>
                  </div>
                  <div className="flex justify-between text-[10px] font-black text-black">
                    <span>REPRINTED:</span>
                    <span>{formatBillDate(new Date().toISOString())} {formatBillTime(new Date().toISOString())}</span>
                  </div>
                  {previewSale.customerName && (
                    <div className="my-1.5 border-2 border-black text-center">
                      <div className="bg-black text-white text-[9px] font-black py-0.5">KHATA CUSTOMER</div>
                      <div className="text-sm font-black py-1 uppercase break-words px-1">{previewSale.customerName}</div>
                    </div>
                  )}

                  <div className="border-t border-dashed border-black my-1.5" />

                  {/* Items */}
                  {(previewSale.items || []).map((it, idx) => (
                    <div key={idx} className="my-0.5">
                      <div className="flex justify-between text-[11px] font-black">
                        <span className="truncate pr-1">{idx + 1}. {it.name}</span>
                        <span className="whitespace-nowrap">BD {(it.price * it.qty).toFixed(3)}*</span>
                      </div>
                      {(it.is_weighed_item || it.qty > 1) && (
                        <div className="text-[10px] font-black text-black pl-3">
                          {it.qty}{it.is_weighed_item ? 'kg' : 'x'} @ BD {it.price.toFixed(3)}
                        </div>
                      )}
                    </div>
                  ))}

                  <div className="border-t border-dashed border-black my-1.5" />

                  {/* Consolidated Subtotal & VAT */}
                  <div className="flex justify-between text-[10px] font-black text-black">
                    <span>Subtotal: BD {previewSale.subtotal.toFixed(3)}</span>
                    <span>VAT: BD {previewSale.vat.toFixed(3)}</span>
                  </div>
                  
                  {/* Solid Black Inverted Total */}
                  <div className="my-1.5 bg-black text-white py-1.5 px-2 text-center font-black">
                    <div className="text-[10px]">TOTAL / المجموع</div>
                    <div className="text-lg leading-tight">BD {previewSale.total.toFixed(3)}</div>
                  </div>

                  {previewSale.cashTendered !== undefined && (
                    <div className="flex justify-between text-[11px] font-black text-black mt-0.5">
                      <span>Paid: BD {previewSale.cashTendered.toFixed(3)}</span>
                      <span>Change: BD {(previewSale.changeDue || 0).toFixed(3)}</span>
                    </div>
                  )}

                  {/* Khata Balance */}
                  {previewSale.newBalance !== undefined && (
                    <div className="my-1 bg-black text-white py-1 px-2 text-center font-black">
                      <div className="text-[9px]">BALANCE DUE / المستحق</div>
                      <div className="text-base leading-tight">BD {Number(previewSale.newBalance).toFixed(3)}</div>
                    </div>
                  )}

                  <div className="text-center text-[10px] mt-2 font-black text-black">
                    Thank You! شكراً لزيارتكم
                  </div>
                  <div className="text-center text-[9px] font-black text-black">
                    Return/exchange within 3 days with bill
                  </div>
                </div>
              </div>

              {/* Bottom Print Button for Preview */}
              <div className="p-3 bg-[#161416] border-t border-[#2b272a]">
                <button
                  onClick={() => handleReprint(previewSale)}
                  disabled={printingId === previewSale.invoiceNo}
                  className="w-full h-12 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] font-black rounded-xl text-base flex items-center justify-center gap-2 active:scale-95 transition-all cursor-pointer disabled:opacity-50"
                >
                  {printingId === previewSale.invoiceNo ? (
                    <>
                      <RefreshCw className="w-5 h-5 animate-spin" />
                      <span>PRINTING...</span>
                    </>
                  ) : (
                    <>
                      <Printer className="w-5 h-5" />
                      <span>PRINT THIS BILL</span>
                    </>
                  )}
                </button>
              </div>

            </div>
          )}

        </div>

        {/* Footer Bar */}
        <div className="px-6 py-2.5 bg-[#161416] border-t border-[#2b272a] flex items-center justify-between text-xs text-[#adb5bd]">
          <div className="flex items-center gap-3">
            <span>Showing <strong className="text-[#f8f9fa]">{filteredSales.length}</strong> of {sales.length} transactions</span>
            <span>•</span>
            <span>Press <kbd className="px-1.5 py-0.5 rounded bg-[#221f21] text-[#ced4da] border border-[#383336]">ESC</kbd> to return</span>
          </div>

          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[#10b981]" />
            <span className="text-[#ced4da]">Sunmi Hardware Printer Ready</span>
          </div>
        </div>

      </div>
    </div>
  );
};
