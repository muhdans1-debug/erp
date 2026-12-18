import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { X, User, UserPlus, Banknote, Smartphone, CheckCircle2, ChevronRight, ArrowLeft, Save, IdCard, Phone, Wifi, Printer, FileClock, FileText, Settings, Trash2, ShieldAlert, ShieldCheck, MessageCircle, ArrowUpDown, Check, ShoppingCart, CreditCard, Users, Scale, Bell, BookOpen, Sparkles, Send } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { printKhataStatement, printKhataPaymentReceipt, printCardDepositReceipt, printCardDepositRefundVoucher, printCashAdvanceReceipt } from '../utils/printer';
import { kickCashDrawer } from '../services/cashDrawerService';
import { playThankYouVoice } from '../utils/sound';
import { CustomerDisplay } from '../plugins/CustomerDisplay';
import { db } from '../db';
import { generateBenefitPayPayload, getStoredBenefitPayConfig } from '../utils/benefitPay';
import { getManagerPin, verifyManagerPinAsync, createManagerAuthHeaders } from '../utils/authUtils';
import { getApiBaseUrl, DEFAULT_EDGE_API_URL, getResilientApiCandidates, filterIsolatedApiCandidates, buildKhataPwaUrl, getActiveStoreName, isIsolatedNonFlagshipStore } from '../utils/apiConfig';
import { saveOfflineKhataSettlement } from '../utils/nativeDb';
import { calculateProportionalMessAllocation } from '../utils/khataAllocation';
import { triggerTestTransactionNotification } from '../utils/pushNotification';
import { MessGroupsHubView } from './MessGroupsHubView';
import { PersonalStatementView } from './PersonalStatementView';
import { DepositAndSalfahWizard } from './DepositAndSalfahWizard';
import { AddCustomerBookBalanceModal } from './AddCustomerBookBalanceModal';
import { safeUUID } from '../utils/idUtils';
import { saveCustomerFastSnapshot } from '../utils/customerFastIndex';

interface Customer {
  id: string;
  name: string;
  phone?: string | null;
  cpr?: string | null;
  batchNo?: string | null;
  description?: string | null;
  cardUid?: string | null;
  currentBalance: number;
  balance?: number;
  personalBalance?: number;
  creditLimit?: number;
  isStale?: boolean;
  isOverLimit?: boolean;
  daysSinceLastPayment?: number;
  is_active?: number | boolean;
  isActive?: boolean;
  isFrozen?: boolean;
  mess_id?: string | null;
  messName?: string | null;
  mess_name?: string | null;
  isMessGroup?: boolean;
  messShare?: number;
  messGroupTotal?: number;
  mess_group_total?: number;
  messTotal?: number;
  mess_total?: number;
  messMemberCount?: number;
  members?: any[];
  messes?: {
    id: string;
    group_name: string;
    name?: string;
    groupTotal?: number;
    totalBalance?: number;
    memberCount?: number;
    memberShare?: number;
    myShare?: number;
  }[];
  mess_ids?: string[];
  isMultiMess?: boolean;
  hasMessGroup?: boolean;
  card_type?: string;
  card_deposit_amount?: number;
  depositAmount?: number;
  card_deposit_status?: string;
  card_deposit_receipt_no?: string;
  card_deposit_date?: string;
  payday_day_of_month?: number;
  cash_advance_balance?: number;
  depositStatus?: string;
  depositInCredit?: number;
}

interface MessMemberData {
  id: string;
  name: string;
  phone?: string | null;
  cpr?: string | null;
  cardUid?: string | null;
  nfcCardId?: string | null;
  batchNo?: string | null;
  currentBalance: number;
  balance?: number;
  spendPercentage?: number;
  equalSplitShare?: number;
}

interface MessGroupData {
  id: string;
  group_name: string;
  name?: string;
  memberCount: number;
  totalBalance: number;
  balance?: number;
  equalSplitShare?: number;
  members: MessMemberData[];
  messLedger?: any[];
}


interface KhataHubModalProps {
  onClose: () => void;
  apiBase?: string;
  onCustomerUpdated?: () => void;
  onSelectCustomerForCart?: (customer: Customer) => void;
  lastScannedCardUid?: string | null;
  showToast?: (message: string, type?: 'success' | 'info' | 'error') => void;
  initialCustomers?: Customer[];
}

export default function KhataHubModal({
  onClose,
  apiBase = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : 'http://localhost:3000',
  onCustomerUpdated,
  onSelectCustomerForCart,
  lastScannedCardUid,
  initialCustomers,
  showToast
}: KhataHubModalProps) {
  const [activeTab, setActiveTab] = useState<'SETTLE' | 'STATEMENT' | 'GROUPS' | 'NEW'>('SETTLE');
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [wizardCustomer, setWizardCustomer] = useState<Customer | null>(null);
  const [wizardInitialMode, setWizardInitialMode] = useState<'SELECT' | 'DEPOSIT_COLLECT' | 'DEPOSIT_REFUND' | 'SALFAH_DISPENSE' | 'SALFAH_REPAY'>('SELECT');
  const [bookBalanceCustomer, setBookBalanceCustomer] = useState<Customer | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const activeTabRef = useRef(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  const [targetCustomerForStatement, setTargetCustomerForStatement] = useState<any | null>(null);
  const [targetMessGroupId, setTargetMessGroupId] = useState<string | null>(null);
  // Unified single-pipeline state using parent-provided NFC card UID (eliminates duplicate listener collision)
  const [scannedUid, setScannedUid] = useState<string | null>(lastScannedCardUid || null);
  // Fresh scanned UID inside modal takes precedence over older prop
  const lastDetectedUid = scannedUid || lastScannedCardUid;
  const clearScan = useCallback(() => setScannedUid(null), []);

  useEffect(() => {
    if (lastScannedCardUid) {
      setScannedUid(lastScannedCardUid);
    }
  }, [lastScannedCardUid]);

  // Live NFC listener directly in KhataHubModal:
  // Card tap captures UID and updates scannedUid so the active tab handles it natively.
  // NEVER forcibly redirect tabs on card tap!
  useEffect(() => {
    const handleSunmiNfc = (e: any) => {
      const uid = e?.detail?.tag_id || e?.detail?.nfcId || (typeof e?.detail === 'string' ? e.detail : '');
      if (uid) {
        const cleanUid = uid.trim().toUpperCase();
        setScannedUid(cleanUid);
      }
    };
    window.addEventListener('sunmi-nfc-scan', handleSunmiNfc);
    window.addEventListener('sunmi-nfc-broadcast', handleSunmiNfc);
    return () => {
      window.removeEventListener('sunmi-nfc-scan', handleSunmiNfc);
      window.removeEventListener('sunmi-nfc-broadcast', handleSunmiNfc);
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/85 p-2 pt-2 md:pt-3 overflow-hidden">
      <div className="bg-[#0b090a] text-[#f8f9fa] rounded-[22px] border border-[#2b272a] shadow-2xl w-full max-w-4xl max-h-[96vh] overflow-hidden flex flex-col">
        {/* Header & Tabs */}
        <div className="bg-[#161416] border-b border-[#2b272a] shrink-0">
          <div className="flex justify-between items-center p-3 sm:p-4">
            <div className="flex items-center gap-3">
              <h3 className="text-xl sm:text-2xl font-black text-[#f8f9fa]">Khata Hub</h3>
              <button
                type="button"
                onClick={() => {
                  setWizardInitialMode('SELECT');
                  setIsWizardOpen(true);
                }}
                className="px-3.5 py-1.5 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] rounded-xl text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer"
                title="Guided Deposit & Salfah Touch Wizard"
              >
                <Banknote size={15} />
                <span>⚡ Touch Wizard</span>
              </button>
            </div>
            <button
              onClick={onClose}
              className="p-2.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#adb5bd] hover:text-[#f8f9fa] rounded-full active:scale-90 transition-transform cursor-pointer"
            >
              <X size={20} />
            </button>
          </div>
          <div className="flex w-full text-sm sm:text-base font-bold overflow-x-auto bg-[#0b090a] border-t border-[#2b272a]">
            <button
              onClick={() => setActiveTab('SETTLE')}
              className={`flex-1 py-3.5 border-b-4 transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${activeTab === 'SETTLE'
                ? 'border-[#10b981] text-[#f8f9fa] bg-[#161416] font-black'
                : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa] hover:bg-[#161416]/50'
                }`}
            >
              <CreditCard size={18} />
              <span>Central Payment</span>
            </button>
            <button
              onClick={() => setActiveTab('STATEMENT')}
              className={`flex-1 py-3.5 border-b-4 transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${activeTab === 'STATEMENT'
                ? 'border-[#10b981] text-[#f8f9fa] bg-[#161416] font-black'
                : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa] hover:bg-[#161416]/50'
                }`}
            >
              <FileText size={18} />
              <span>Personal Statement</span>
            </button>
            <button
              onClick={() => setActiveTab('GROUPS')}
              className={`flex-1 py-3.5 border-b-4 transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${activeTab === 'GROUPS'
                ? 'border-[#4f46e5] text-[#f8f9fa] bg-[#161416] font-black'
                : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa] hover:bg-[#161416]/50'
                }`}
            >
              <Users size={18} />
              <span>Mess Groups</span>
            </button>
            <button
              onClick={() => setActiveTab('NEW')}
              className={`flex-1 py-3.5 border-b-4 transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${activeTab === 'NEW'
                ? 'border-[#f8f9fa] text-[#f8f9fa] bg-[#161416] font-black'
                : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa] hover:bg-[#161416]/50'
                }`}
            >
              <UserPlus size={18} />
              <span>New Customer</span>
            </button>
          </div>
        </div>

        {/* Dynamic Content Area */}
        <div className="p-3 sm:p-4 bg-[#0b090a] min-h-[200px] max-h-[calc(100vh-130px)] overflow-y-auto">
          {activeTab === 'GROUPS' ? (
            <MessGroupsHubView
              apiBase={apiBase}
              initialGroupId={targetMessGroupId}
              scannedCardUid={lastDetectedUid}
              onSelectCustomerForCart={onSelectCustomerForCart}
              onOpenCustomerStatement={(cust) => {
                setTargetCustomerForStatement(cust);
                setActiveTab('STATEMENT');
              }}
              onClose={onClose}
              showToast={showToast}
              onCustomerUpdated={onCustomerUpdated}
            />
          ) : activeTab === 'STATEMENT' ? (
            <PersonalStatementView
              apiBase={apiBase}
              initialCustomer={targetCustomerForStatement}
              scannedCardUid={lastDetectedUid}
              onSelectCustomerForCart={onSelectCustomerForCart}
              onClose={onClose}
              showToast={showToast}
              onCustomerUpdated={onCustomerUpdated}
            />
          ) : activeTab === 'NEW' ? (
            <NewCustomerView
              apiBase={apiBase}
              lastScannedCardUid={lastScannedCardUid || lastDetectedUid}
              scannedCardUid={scannedUid}
              clearScan={clearScan}
              onCustomerCreated={() => {
                onCustomerUpdated?.();
                setActiveTab('SETTLE');
              }}
              showToast={showToast}
            />
          ) : (
            <SettleBalanceView
              apiBase={apiBase}
              initialCustomers={initialCustomers}
              onCustomerUpdated={onCustomerUpdated}
              onSelectCustomerForCart={onSelectCustomerForCart}
              onClose={onClose}
              showToast={showToast}
              initialCardUid={lastScannedCardUid || lastDetectedUid}
              scannedCardUid={scannedUid}
              clearScan={clearScan}
              initialTargetCustomer={targetCustomerForStatement}
              onClearTargetCustomer={() => setTargetCustomerForStatement(null)}
              onOpenStatementTab={(cust) => {
                setTargetCustomerForStatement(cust);
                setActiveTab('STATEMENT');
              }}
              onOpenMessGroupTab={(messId) => {
                setTargetMessGroupId(messId);
                setActiveTab('GROUPS');
              }}
              onOpenWizard={(cust, wMode) => {
                setWizardCustomer(cust);
                setWizardInitialMode(wMode);
                setIsWizardOpen(true);
              }}
              onOpenBookBalance={(cust) => setBookBalanceCustomer(cust)}
              refreshTrigger={refreshTrigger}
            />
          )}
        </div>

        {/* GUIDED DEPOSIT & SALFAH TOUCH WIZARD */}
        {isWizardOpen && (
          <DepositAndSalfahWizard
            isOpen={isWizardOpen}
            onClose={() => {
              setIsWizardOpen(false);
              setWizardCustomer(null);
            }}
            initialCustomer={wizardCustomer || targetCustomerForStatement}
            initialMode={wizardInitialMode}
            onCustomerUpdated={() => {
              setRefreshTrigger((prev) => prev + 1);
              onCustomerUpdated?.();
            }}
            showToast={showToast}
          />
        )}

        {/* GUIDED ADD BOOK BALANCE MODAL */}
        {bookBalanceCustomer && (
          <AddCustomerBookBalanceModal
            customer={bookBalanceCustomer}
            apiBase={apiBase}
            onClose={() => setBookBalanceCustomer(null)}
            onSuccess={(updatedCustomer) => {
              setBookBalanceCustomer(null);
              setRefreshTrigger((prev) => prev + 1);
              onCustomerUpdated?.();
              showToast?.(`Added book balance to ${updatedCustomer.name || bookBalanceCustomer.name}`, 'success');
            }}
            showToast={showToast}
          />
        )}
      </div>
    </div>
  );
}

// --- SUB-COMPONENTS ---

/**
 * Broadcasts live Khata payment details to Sunmi secondary customer-facing display & pole display.
 */
export function broadcastKhataPayment(
  customer: Customer | null,
  amount: number,
  isConfirmed: boolean = false,
  method?: string,
  receiptNo?: string
) {
  if (typeof window === 'undefined') return;

  const currentBal = customer ? Number(customer.currentBalance ?? customer.balance ?? 0) : 0;
  const payAmt = Number(amount || 0);
  const remainingBal = isConfirmed
    ? Math.max(0, currentBal)
    : Math.max(0, currentBal - payAmt);

  const qrPayload = (customer && payAmt > 0)
    ? generateBenefitPayPayload(
      payAmt,
      `KHATA-${customer.id}-${Date.now().toString().slice(-4)}`,
      getStoredBenefitPayConfig()
    )
    : null;

  const payload = {
    type: isConfirmed ? 'KHATA_PAYMENT_CONFIRMED' : 'KHATA_PAYMENT_PREVIEW',
    payload: {
      customer: customer ? {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        cpr: customer.cpr,
        currentBalance: currentBal,
        group_name: customer.batchNo || customer.description
      } : null,
      payAmount: payAmt,
      remainingBalance: remainingBal,
      paymentMethod: method || 'CASH',
      status: isConfirmed ? 'CONFIRMED' : (payAmt > 0 ? 'READY_TO_PAY' : 'ENTERING_AMOUNT'),
      qrPayload,
      receiptNo,
      timestamp: new Date().toISOString()
    }
  };

  try {
    localStorage.setItem('askar_khata_customer_display', JSON.stringify(payload));
    const ch1 = new BroadcastChannel('sunmi_dual_screen');
    ch1.postMessage(payload);
    ch1.close();

    const ch2 = new BroadcastChannel('askar_customer_display_channel');
    ch2.postMessage(payload);
    ch2.close();
  } catch (_) { }

  // Update hardware pole display
  if (customer) {
    if (isConfirmed) {
      CustomerDisplay.updateDisplay?.({
        text: `THANK YOU, ${customer.name.toUpperCase()}!\nPAID: BD ${payAmt.toFixed(3)}\nNEW BAL: BD ${remainingBal.toFixed(3)}`
      }).catch(() => { });
    } else {
      CustomerDisplay.updateDisplay?.({
        text: `${customer.name.toUpperCase()}\nOWED: BD ${currentBal.toFixed(3)}\nPAYING: BD ${payAmt.toFixed(3)}\nREM: BD ${remainingBal.toFixed(3)}`
      }).catch(() => { });
    }
  } else {
    CustomerDisplay.updateDisplay?.({
      text: `LAYALI SUPERMARKET\nWELCOME!`
    }).catch(() => { });
  }
}

export function resetCustomerDisplay() {
  const payload = { type: 'RESET_KHATA_DISPLAY' };
  try {
    localStorage.removeItem('askar_khata_customer_display');
    const ch1 = new BroadcastChannel('sunmi_dual_screen');
    ch1.postMessage(payload);
    ch1.close();
    const ch2 = new BroadcastChannel('askar_customer_display_channel');
    ch2.postMessage(payload);
    ch2.close();
  } catch (_) { }
}

function SettleBalanceView({
  apiBase,
  onCustomerUpdated,
  onSelectCustomerForCart,
  onClose,
  showToast,
  initialCardUid,
  scannedCardUid,
  clearScan,
  initialTargetCustomer,
  onClearTargetCustomer,
  onOpenStatementTab,
  onOpenMessGroupTab,
  onOpenWizard,
  onOpenBookBalance,
  refreshTrigger,
  initialCustomers
}: {
  apiBase: string;
  onCustomerUpdated?: () => void;
  onSelectCustomerForCart?: (customer: Customer) => void;
  onClose?: () => void;
  showToast?: (message: string, type?: 'success' | 'info' | 'error') => void;
  initialCardUid?: string | null;
  scannedCardUid?: string | null;
  clearScan?: () => Promise<void> | void;
  initialTargetCustomer?: any | null;
  onClearTargetCustomer?: () => void;
  onOpenStatementTab?: (customer: Customer) => void;
  onOpenMessGroupTab?: (messId: string) => void;
  onOpenWizard?: (customer: Customer, mode: 'SELECT' | 'DEPOSIT_COLLECT' | 'DEPOSIT_REFUND' | 'SALFAH_DISPENSE' | 'SALFAH_REPAY') => void;
  onOpenBookBalance?: (customer: Customer) => void;
  refreshTrigger?: number;
  initialCustomers?: Customer[];
}) {
  const [customers, setCustomers] = useState<Customer[]>(() => (initialCustomers && initialCustomers.length > 0 ? initialCustomers : []));
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [visibleCustomerCount, setVisibleCustomerCount] = useState(15);

  useEffect(() => {
    if (initialCustomers && initialCustomers.length > 0) {
      setCustomers((prev) => (prev.length === 0 ? initialCustomers : prev));
    }
  }, [initialCustomers]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, 200);
    return () => clearTimeout(timer);
  }, [search]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [alertSetupCustomer, setAlertSetupCustomer] = useState<Customer | null>(null);
  const [signedPairUrl, setSignedPairUrl] = useState<string>('');
  const [customerDevices, setCustomerDevices] = useState<any[]>([]);
  const [customerPendingBinds, setCustomerPendingBinds] = useState<any[]>([]);
  const [loadingPairQr, setLoadingPairQr] = useState(false);
  const [sendingOnboardingId, setSendingOnboardingId] = useState<string | null>(null);

  const handleSendCustomerOnboarding = async (cust: Customer) => {
    if (!cust?.id) return;
    if (!cust.phone || String(cust.phone).trim().length < 7) {
      if (showToast) showToast(`⚠️ ${cust.name} has no phone number registered.`, 'error');
      else alert(`⚠️ ${cust.name} has no phone number registered.`);
      return;
    }
    if (sendingOnboardingId) return;
    setSendingOnboardingId(cust.id);

    const pin = getManagerPin();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' };
    if (pin) headers['x-manager-pin'] = pin;

    const candidates = filterIsolatedApiCandidates([DEFAULT_EDGE_API_URL, apiBase, ...getResilientApiCandidates()]);
    let sentOk = false;
    let isSimulated = false;
    let isSkipped = false;
    let errMsg = 'Failed to send onboarding message';

    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/whatsapp/send-onboarding/${encodeURIComponent(cust.id)}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ force: true }),
          signal: AbortSignal.timeout(8000)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.success) {
          sentOk = true;
          isSimulated = Boolean(data?.simulated);
          isSkipped = Boolean(data?.skipped);
          break;
        }
        if (data?.error) errMsg = data.error;
      } catch (e: any) {
        if (e?.message) errMsg = e.message;
      }
    }

    setSendingOnboardingId(null);
    if (sentOk && isSimulated) {
      const simWarn = `⚠️ Test SIMULATION only: Logged for ${cust.name}, NOT sent to WhatsApp (enable WHATSAPP_TOKEN / ALLOW_LIVE_WHATSAPP).`;
      if (showToast) showToast(simWarn, 'error');
      else alert(simWarn);
    } else if (sentOk && isSkipped) {
      const skipNote = `ℹ️ ${cust.name} already has a recent onboarding message.`;
      if (showToast) showToast(skipNote, 'success');
      else alert(skipNote);
    } else if (sentOk) {
      if (showToast) showToast(`📲 Onboarding WhatsApp sent to ${cust.name}!`, 'success');
      else alert(`📲 Onboarding WhatsApp sent to ${cust.name}!`);
    } else {
      if (showToast) showToast(`❌ ${errMsg}`, 'error');
      else alert(`❌ ${errMsg}`);
    }
  };

  useEffect(() => {
    if (!alertSetupCustomer) {
      setSignedPairUrl('');
      setCustomerDevices([]);
      setCustomerPendingBinds([]);
      return;
    }
    let active = true;
    const custId = alertSetupCustomer.id;
    setSignedPairUrl(`https://askar-khata-pwa.vercel.app/tab/${encodeURIComponent(custId)}`);
    setLoadingPairQr(true);

    const loadPairAndDevices = async () => {
      const pin = getManagerPin();
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' };
      if (pin) headers['x-manager-pin'] = pin;

      const candidates = filterIsolatedApiCandidates([DEFAULT_EDGE_API_URL, apiBase, ...getResilientApiCandidates()]);

      for (const base of candidates) {
        try {
          const [pairRes, devRes, pendRes] = await Promise.all([
            fetch(`${base}/api/khata/create-pair-token/${encodeURIComponent(custId)}`, { method: 'POST', headers }),
            fetch(`${base}/api/customers/${encodeURIComponent(custId)}/devices`, { headers }),
            fetch(`${base}/api/khata/bind-requests/pending?t=${Date.now()}`, { headers })
          ]);
          if (pairRes.ok) {
            const pData = await pairRes.json();
            if (active && pData?.pairUrl) setSignedPairUrl(pData.pairUrl);
          }
          if (devRes.ok) {
            const dData = await devRes.json();
            if (active && Array.isArray(dData?.devices)) setCustomerDevices(dData.devices);
          }
          if (pendRes.ok) {
            const bData = await pendRes.json();
            if (active && Array.isArray(bData?.requests)) {
              setCustomerPendingBinds(bData.requests.filter((r: any) => r.customerId === custId));
            }
          }
          if (pairRes.ok) break;
        } catch { }
      }
      if (active) setLoadingPairQr(false);
    };
    loadPairAndDevices();
    return () => { active = false; };
  }, [alertSetupCustomer, apiBase]);

  const handleModalBindDecision = async (reqId: string, action: 'approve' | 'deny') => {
    if (!alertSetupCustomer) return;
    const pin = getManagerPin();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' };
    if (pin) headers['x-manager-pin'] = pin;

    const candidates = filterIsolatedApiCandidates([DEFAULT_EDGE_API_URL, apiBase, ...getResilientApiCandidates()]);
    setCustomerPendingBinds((prev) => prev.filter((r) => r.id !== reqId));

    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/khata/bind-requests/${encodeURIComponent(reqId)}/${action}`, {
          method: 'POST',
          headers
        });
        if (res.ok) {
          if (showToast) {
            showToast(action === 'approve' ? `✅ Approved phone pairing for ${alertSetupCustomer.name}` : `🛡️ Denied phone pairing`, action === 'approve' ? 'success' : 'info');
          }
          window.dispatchEvent(new CustomEvent('khata:bind-updated', { detail: { customerId: alertSetupCustomer.id, action } }));
          break;
        }
      } catch { }
    }
  };

  const handleRevokeCustomerDevices = async (custId: string) => {
    const pin = getManagerPin();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' };
    if (pin) headers['x-manager-pin'] = pin;

    const candidates = filterIsolatedApiCandidates([DEFAULT_EDGE_API_URL, apiBase, ...getResilientApiCandidates()]);

    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/customers/${encodeURIComponent(custId)}/devices/revoke`, {
          method: 'POST',
          headers,
          body: JSON.stringify({})
        });
        if (res.ok) {
          setCustomerDevices([]);
          showToast?.('🔒 All connected phones revoked for this account.', 'success');
          break;
        }
      } catch { }
    }
  };
  const [payAmount, setPayAmount] = useState('');
  const [forgiveGoodwill, setForgiveGoodwill] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isNfcLoading, setIsNfcLoading] = useState(false);
  const [paymentTarget, setPaymentTarget] = useState<'TOTAL' | 'PERSONAL' | 'MESS' | 'MESS_GROUP' | 'DEPOSIT' | 'CASH_ADVANCE'>('TOTAL');
  const [selectedPaymentMessId, setSelectedPaymentMessId] = useState<string | null>(null);
  const [paydayDueFilter, setPaydayDueFilter] = useState<boolean>(false);

  // Helper actions for Card Deposit & Payday Cash Advance (Salfah)
  const handleRefundDeposit = async (customer: Customer) => {
    const totalBal = getTotalBal(customer);
    if (totalBal > 0.001) {
      const msg = `❌ Cannot refund deposit: ${customer.name} owes BD ${totalBal.toFixed(3)}. All grocery debt must be fully cleared (BD 0.000) before refunding deposit.`;
      showToast ? showToast(msg, 'error') : alert(msg);
      return;
    }

    const depAmt = Number(customer.card_deposit_amount || 3);
    const confirmed = confirm(
      `💸 REFUND CARD DEPOSIT\n\nAre you sure you want to refund BD ${depAmt.toFixed(3)} in CASH to ${customer.name}?\n\n• Physical NFC card must be returned to cashier.\n• Cash drawer will open automatically.\n• A refund voucher will print.`
    );
    if (!confirmed) return;

    try {
      const res = await fetch(`${apiBase}/api/customers/${customer.id}/deposit/refund`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos'
        },
        body: JSON.stringify({ reason: 'Card returned by customer' })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        kickCashDrawer().catch(() => { });
        printCardDepositRefundVoucher({
          receiptNo: data.voucherNo || `REF-${Date.now().toString().slice(-6)}`,
          customerName: customer.name,
          customerPhone: customer.phone,
          customerCpr: customer.cpr,
          cardUid: customer.cardUid,
          refundAmount: depAmt,
          cashierName: 'Cashier 1'
        }).catch(() => { });

        showToast ? showToast(`✅ BD ${depAmt.toFixed(3)} deposit refunded in cash!`, 'success') : alert(`✅ Deposit refunded!`);
        const updated = {
          ...customer,
          card_deposit_amount: 0,
          card_deposit_status: 'REFUNDED',
          cardUid: null
        };
        setSelectedCustomer(updated);
        setCustomers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        onCustomerUpdated?.();
      } else {
        showToast ? showToast(`❌ ${data.error || 'Failed to refund deposit'}`, 'error') : alert(data.error);
      }
    } catch (err) {
      console.error(err);
      showToast ? showToast('❌ Error processing deposit refund', 'error') : alert('Error processing refund');
    }
  };

  const handleCollectDeposit = async (customer: Customer) => {
    const input = prompt(`Enter deposit amount in BHD to collect from ${customer.name}:`, '3.000');
    if (!input) return;
    const amount = parseFloat(input);
    if (isNaN(amount) || amount <= 0) {
      alert('Invalid deposit amount.');
      return;
    }

    try {
      const res = await fetch(`${apiBase}/api/customers/${customer.id}/deposit/collect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos'
        },
        body: JSON.stringify({
          depositAmount: amount,
          cardUid: customer.cardUid || undefined
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        kickCashDrawer().catch(() => { });
        printCardDepositReceipt({
          receiptNo: data.receiptNo || `DEP-${Date.now().toString().slice(-6)}`,
          customerName: customer.name,
          customerPhone: customer.phone,
          customerCpr: customer.cpr,
          cardUid: customer.cardUid,
          depositAmount: amount,
          cashierName: 'Cashier 1'
        }).catch(() => { });

        showToast ? showToast(`✅ BD ${amount.toFixed(3)} card deposit collected!`, 'success') : alert(`✅ Deposit collected!`);
        const updated = {
          ...customer,
          card_deposit_amount: amount,
          card_deposit_status: 'HELD',
          card_deposit_receipt_no: data.receiptNo
        };
        setSelectedCustomer(updated);
        setCustomers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        onCustomerUpdated?.();
      } else {
        showToast ? showToast(`❌ ${data.error || 'Failed to collect deposit'}`, 'error') : alert(data.error);
      }
    } catch (err) {
      console.error(err);
      showToast ? showToast('❌ Error collecting deposit', 'error') : alert('Error collecting deposit');
    }
  };

  const handleOpenCashAdvance = async (customer: Customer) => {
    const input = prompt(
      `💵 PAYDAY CASH ADVANCE (SALFAH)\n\nEnter cash amount in BHD to dispense to ${customer.name} from till:\n(Repayable on next payday: ${customer.payday_day_of_month || 28}th)`,
      '10.000'
    );
    if (!input) return;
    const amount = parseFloat(input);
    if (isNaN(amount) || amount <= 0) {
      alert('Invalid amount.');
      return;
    }

    try {
      const res = await fetch(`${apiBase}/api/customers/${customer.id}/cash-advance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pos-client': 'store-pos'
        },
        body: JSON.stringify({
          amount,
          notes: `Emergency salary advance due on ${customer.payday_day_of_month || 28}th`
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        kickCashDrawer().catch(() => { });
        printCashAdvanceReceipt({
          receiptNo: data.receiptNo || `SAL-${Date.now().toString().slice(-6)}`,
          customerName: customer.name,
          customerPhone: customer.phone,
          customerCpr: customer.cpr,
          advanceAmount: amount,
          newAdvanceBalance: data.newAdvanceBalance ?? ((Number(customer.cash_advance_balance || 0) + amount)),
          paydayDueDay: customer.payday_day_of_month || 28,
          cashierName: 'Cashier 1'
        }).catch(() => { });

        showToast ? showToast(`✅ Dispensed BD ${amount.toFixed(3)} Salfah from till!`, 'success') : alert('✅ Cash advance dispensed!');
        const updated = {
          ...customer,
          cash_advance_balance: data.newAdvanceBalance ?? ((Number(customer.cash_advance_balance || 0) + amount))
        };
        setSelectedCustomer(updated);
        setCustomers((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        onCustomerUpdated?.();
      } else {
        showToast ? showToast(`❌ ${data.error || 'Failed to issue cash advance'}`, 'error') : alert(data.error);
      }
    } catch (err) {
      console.error(err);
      showToast ? showToast('❌ Error issuing cash advance', 'error') : alert('Error issuing cash advance');
    }
  };

  // Helpers for multi-tier balances
  const getBal = (c: any) => Number(c?.currentBalance ?? c?.balance ?? 0);
  const getMessGroupTotal = (c: any, specificMessId?: string | null) => {
    if (!c) return 0;
    const targetId = specificMessId || (paymentTarget === 'MESS_GROUP' ? selectedPaymentMessId : null);
    if (targetId && Array.isArray(c.messes)) {
      const found = c.messes.find((m: any) => m.id === targetId);
      if (found) {
        return Number(found.groupTotal ?? found.totalBalance ?? 0);
      }
    }
    return Number(c.messGroupTotal ?? c.mess_group_total ?? c.messTotal ?? c.mess_total ?? (c.isMessGroup ? (c.totalBalance ?? c.balance ?? 0) : 0));
  };
  const getMessBal = (c: any, specificMessId?: string | null) => {
    if (!c) return 0;
    const targetId = specificMessId || (paymentTarget === 'MESS' ? selectedPaymentMessId : null);
    if (targetId && Array.isArray(c.messes)) {
      const found = c.messes.find((m: any) => m.id === targetId);
      if (found && (found.memberShare !== undefined || found.myShare !== undefined)) {
        return Math.max(0, Number(found.memberShare ?? found.myShare ?? 0));
      }
    }
    // 1. Direct explicit messShare from DB/API/state (respect 0 as fully paid - NEVER resurrect ghost room debt!)
    if (c.messShare !== undefined && c.messShare !== null) {
      return Math.max(0, Number(c.messShare));
    }
    // 2. Member share in messes array if explicitly specified
    if (c.messes && c.messes.length > 0) {
      const sumShares = c.messes.reduce((acc: number, m: any) => acc + Number(m.memberShare ?? m.myShare ?? 0), 0);
      if (sumShares > 0) return Number(sumShares.toFixed(3));
      const primary = c.messes[0];
      if (primary.members && Array.isArray(primary.members)) {
        const myMember = primary.members.find((m: any) => m.id === c.id);
        if (myMember && myMember.messShare !== undefined && myMember.messShare !== null) {
          return Math.max(0, Number(myMember.messShare));
        }
      }
    }
    return 0;
  };
  const getDepositInfo = (c: any) => {
    const amt = Number(c?.card_deposit_amount ?? c?.depositAmount ?? 0);
    const status = String(c?.card_deposit_status || c?.depositStatus || 'NONE').toUpperCase();
    const isHeld = status === 'HELD' || status === 'PAID' || status === 'CUSTODIAL';
    const isInCredit = status === 'IN_CREDIT' || status === 'DEFERRED_CREDIT' || status === 'DEFERRED_PAYDAY' || Boolean(c?.depositInCredit) || (amt > 0 && !isHeld && status !== 'REFUNDED');
    return {
      amount: amt,
      status,
      isInCredit,
      isHeld,
      badgeText: isInCredit
        ? `Credit Deposit (BD ${amt.toFixed(3)})`
        : isHeld
          ? `Deposited (BD ${amt.toFixed(3)})`
          : 'No Deposit',
      shortStatusText: isInCredit
        ? 'Credit Deposit'
        : isHeld
          ? 'Deposited'
          : 'No Deposit',
      textColorClass: isInCredit
        ? 'text-indigo-300'
        : isHeld
          ? 'text-emerald-800'
          : 'text-[#adb5bd]',
      badgeClass: isInCredit
        ? 'bg-[#221f21] border-[#383336] text-indigo-300'
        : isHeld
          ? 'bg-emerald-100 border-emerald-500/40 text-emerald-800'
          : 'bg-[#221f21] border-[#2b272a] text-[#adb5bd]'
    };
  };

  const getPersonalBal = (c: any) => {
    if (!c) return 0;
    if (c.personalBalance !== undefined && c.personalBalance !== null) {
      return Math.max(0, Number(Number(c.personalBalance).toFixed(3)));
    }
    const total = Number(c.currentBalance ?? c.balance ?? 0);
    const mess = getMessBal(c);
    return Math.max(0, Number((total - mess).toFixed(3)));
  };
  const getTotalBal = (c: any) => {
    if (!c) return 0;
    if (c.currentBalance !== undefined && c.currentBalance !== null) {
      return Math.max(0, Number(Number(c.currentBalance).toFixed(3)));
    }
    const pBal = getPersonalBal(c);
    const mBal = getMessBal(c);
    return Number((pBal + mBal).toFixed(3));
  };

  // New State for Edit/Archive Modal
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);

  // New State for the Running Balance Ledger
  const [viewMode, setViewMode] = useState<'PAY' | 'STATEMENT'>('PAY');
  const [statement, setStatement] = useState<any[]>([]);
  const [personalStatement, setPersonalStatement] = useState<any[]>([]);
  const [messStatement, setMessStatement] = useState<any[]>([]);
  const [isLoadingStatement, setIsLoadingStatement] = useState(false);
  const [statementStartDate, setStatementStartDate] = useState('');
  const [statementEndDate, setStatementEndDate] = useState('');
  const [statementTypeFilter, setStatementTypeFilter] = useState<'ALL' | 'CHARGES' | 'PAYMENTS'>('ALL');
  const [statementTab, setStatementTab] = useState<'PERSONAL' | 'MESS'>('PERSONAL');
  const [activeMessGroup, setActiveMessGroup] = useState<MessGroupData | null>(null);
  const [selectedMessMemberFilter, setSelectedMessMemberFilter] = useState<string | null>(null);
  const [messOnlyFilter, setMessOnlyFilter] = useState<boolean>(false);
  const [isSendingWhatsApp, setIsSendingWhatsApp] = useState(false);
  const [isBatchOnboarding, setIsBatchOnboarding] = useState(false);

  const setQuickRange = (preset: 'TODAY' | 'THIS_MONTH' | 'LAST_MONTH' | 'ALL') => {
    const now = new Date();
    if (preset === 'ALL') {
      setStatementStartDate('');
      setStatementEndDate('');
    } else if (preset === 'TODAY') {
      const todayStr = now.toISOString().slice(0, 10);
      setStatementStartDate(todayStr);
      setStatementEndDate(todayStr);
    } else if (preset === 'THIS_MONTH') {
      const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
      const todayStr = now.toISOString().slice(0, 10);
      setStatementStartDate(firstDay);
      setStatementEndDate(todayStr);
    } else if (preset === 'LAST_MONTH') {
      const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 10);
      const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().slice(0, 10);
      setStatementStartDate(firstDay);
      setStatementEndDate(lastDay);
    }
  };

  const filteredStatement = useMemo(() => {
    let source: any[] = [];
    if (selectedCustomer?.isMessGroup || statementTab === 'MESS') {
      source = messStatement.length > 0 ? messStatement : (activeMessGroup?.messLedger || statement.filter((item) => Boolean(item.mess_id)));
      if (selectedMessMemberFilter) {
        source = source.filter((item) => item.customerId === selectedMessMemberFilter);
      }
    } else {
      // PERSONAL TAB: Strictly personal tab entries (opening balances, SIM cards, personal tabs)
      source = personalStatement.length > 0 ? personalStatement : statement.filter((item) => !item.mess_id || item.mess_id === '');
    }

    if (!source || !Array.isArray(source)) return [];

    const start = statementStartDate ? new Date(statementStartDate) : null;
    const end = statementEndDate ? new Date(statementEndDate) : null;
    if (end) end.setHours(23, 59, 59, 999);

    let openingBal = 0;
    const dateFiltered: any[] = [];

    source.forEach((item) => {
      const dateStr = item.created_at || item.timestamp || item.createdAt;
      const txDate = dateStr ? new Date(dateStr) : new Date(0);
      const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.raw_amount || 0) < 0;
      const amt = Number(item.raw_amount !== undefined ? item.raw_amount : (isPayment ? -Math.abs(item.amount || item.total || 0) : Math.abs(item.amount || item.total || 0)));

      if (start && txDate < start) {
        // Prior transaction contributes to Balance Brought Forward (Opening Balance)
        openingBal += amt;
      } else if ((!start || txDate >= start) && (!end || txDate <= end)) {
        if (statementTypeFilter === 'CHARGES') {
          const isCharge = item.type === 'CHARGE' || item.type === 'SALE' || amt > 0;
          if (!isCharge) return;
        } else if (statementTypeFilter === 'PAYMENTS') {
          if (!isPayment) return;
        }
        dateFiltered.push(item);
      }
    });

    // Recompute chronological running balance starting from the true opening balance
    const chronological = [...dateFiltered].sort(
      (a, b) => new Date(a.created_at || a.timestamp || 0).getTime() - new Date(b.created_at || b.timestamp || 0).getTime()
    );

    let runBal = openingBal;
    const recomputed = chronological.map((item) => {
      const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.raw_amount || 0) < 0;
      const amt = Number(item.raw_amount !== undefined ? item.raw_amount : (isPayment ? -Math.abs(item.amount || item.total || 0) : Math.abs(item.amount || item.total || 0)));
      runBal += amt;
      return {
        ...item,
        running_balance: Number(runBal.toFixed(3)),
        runningBalance: Number(runBal.toFixed(3))
      };
    });

    // If a start date filter was applied and prior balance was non-zero, show explicit Opening Balance row
    if (start && Math.abs(openingBal) > 0.0001 && statementTypeFilter === 'ALL') {
      const obRow = {
        id: `ob_${statementStartDate}`,
        reference: 'Balance Brought Forward (Opening Balance)',
        type: 'OPENING_BALANCE',
        amount: Math.abs(openingBal),
        raw_amount: openingBal,
        running_balance: Number(openingBal.toFixed(3)),
        runningBalance: Number(openingBal.toFixed(3)),
        formattedDate: new Date(statementStartDate).toLocaleDateString('en-GB'),
        formattedTime: '00:00',
        created_at: new Date(statementStartDate).toISOString(),
        isOpeningBalanceRow: true
      };
      recomputed.unshift(obRow);
    }

    return recomputed.reverse();
  }, [statement, statementStartDate, statementEndDate, statementTypeFilter, statementTab, activeMessGroup, selectedMessMemberFilter, selectedCustomer]);

  const filteredDebitTotal = useMemo(() => {
    return filteredStatement.reduce((acc, item) => {
      const isCharge = item.type === 'CHARGE' || item.type === 'SALE' || Number(item.raw_amount || item.amount) > 0;
      return isCharge ? acc + Math.abs(Number(item.amount || item.total || 0)) : acc;
    }, 0);
  }, [filteredStatement]);

  const filteredCreditTotal = useMemo(() => {
    return filteredStatement.reduce((acc, item) => {
      const isPayment = item.type === 'PAYMENT' || item.type === 'WRITE_OFF' || Number(item.raw_amount || item.amount) < 0;
      return isPayment ? acc + Math.abs(Number(item.amount || item.total || 0)) : acc;
    }, 0);
  }, [filteredStatement]);

  const [sortParam, setSortParam] = useState<'highest' | 'stale' | 'lowest' | 'alpha'>('highest');

  // ⚡ Live mirror to Sunmi Customer-Facing Dual Screen & Pole Display
  useEffect(() => {
    if (selectedCustomer) {
      const amt = parseFloat(payAmount) || 0;
      broadcastKhataPayment(selectedCustomer, amt, false);
    } else {
      resetCustomerDisplay();
    }
  }, [selectedCustomer, payAmount]);

  useEffect(() => {
    return () => {
      resetCustomerDisplay();
    };
  }, []);

  // Fetch active customers for the Khata Hub
  const fetchKhataCustomers = async () => {
    try {
      // 0. Instant local SQLite warm hydration: Cashier sees customers in < 5ms without network waiting
      try {
        const localRes = await db.execute('SELECT * FROM Customer WHERE is_active = 1 OR is_active IS NULL');
        if (localRes?.rows && Array.isArray(localRes.rows) && localRes.rows.length > 0) {
          const warmList = localRes.rows.map((c: any) => ({
            id: c.id,
            name: c.name,
            phone: c.phone || '',
            cpr: c.cpr || '',
            cardUid: c.cardUid || c.nfcCardId || null,
            currentBalance: Number(c.currentBalance ?? c.balance ?? 0),
            balance: Number(c.currentBalance ?? c.balance ?? 0),
            personalBalance: Number(c.personalBalance ?? c.balance ?? 0),
            creditLimit: Number(c.creditLimit || 30.0),
            isActive: true,
            is_active: 1
          }));
          setCustomers((prev) => (prev.length === 0 ? warmList : prev));
        }
      } catch { }

      let data: any = null;
      let messGroupsList: any[] = [];
      const headers = {
        'x-pos-client': 'store-pos',
        'x-manager-pin': getManagerPin()
      };
      const rawCandidates = getResilientApiCandidates();
      const primaryCandidate = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : rawCandidates[0];
      const candidates = [primaryCandidate, ...rawCandidates.filter(c => c !== primaryCandidate)];

      // 1. Parallel fetch for Ledger and Mess Groups (zero sequential waiting)
      for (const url of candidates) {
        try {
          const [ledgerOutcome, messOutcome] = await Promise.allSettled([
            fetch(`${url}/khata/ledger?sort=${sortParam}`, {
              headers,
              signal: AbortSignal.timeout(1800)
            }).then(async (r) => (r.ok ? await r.json() : null)),
            fetch(`${url}/api/nfc/mess-groups`, {
              headers,
              signal: AbortSignal.timeout(1800)
            }).then(async (r) => (r.ok ? await r.json() : null))
          ]);

          const ledgerJson = ledgerOutcome.status === 'fulfilled' ? ledgerOutcome.value : null;
          const messJson = messOutcome.status === 'fulfilled' ? messOutcome.value : null;

          if (ledgerJson && (ledgerJson.customers || Array.isArray(ledgerJson))) {
            data = ledgerJson;
          }
          if (messJson?.messGroups && Array.isArray(messJson.messGroups)) {
            messGroupsList = messJson.messGroups;
          }

          if (data) break; // Successfully loaded from primary endpoint!
        } catch { }
      }

      // 2. Fast fallback to /api/customers if ledger was empty
      if (!data || (!data.customers && !Array.isArray(data))) {
        for (const url of candidates) {
          try {
            const res2 = await fetch(`${url}/api/customers`, {
              headers,
              signal: AbortSignal.timeout(1500)
            });
            if (res2.ok) {
              const json = await res2.json();
              if (json && (json.customers || Array.isArray(json))) {
                data = json;
                break;
              }
            }
          } catch { }
        }
      }

      const messGroupMap = new Map<string, any>();
      messGroupsList.forEach((mg) => {
        if (mg && mg.id) {
          messGroupMap.set(mg.id, mg);
        }
      });

      const list = (data && data.customers) || (Array.isArray(data) ? data : []);
      const normalized = list
        .map((c: any) => {
          const isAct = c.is_active !== 0 && c.is_active !== false && c.isActive !== false;
          const rawMesses = Array.isArray(c.messes) && c.messes.length > 0
            ? c.messes
            : (c.mess_id ? [{ id: c.mess_id, group_name: c.messName || c.mess_name || 'Mess Group' }] : []);
          const messes = rawMesses.map((m: any) => {
            const gMeta = messGroupMap.get(m.id);
            const myMember = gMeta?.members?.find((mem: any) => mem.id === c.id);
            const gTotal = m.groupTotal ?? gMeta?.totalBalance ?? 0;
            const mCount = m.memberCount ?? gMeta?.memberCount ?? (gMeta?.members?.length || 1);
            const mShare = m.memberShare ?? myMember?.messShare ?? 0;
            return {
              ...m,
              id: m.id,
              name: m.group_name || m.name || gMeta?.group_name || 'Mess Group',
              group_name: m.group_name || m.name || gMeta?.group_name || 'Mess Group',
              groupTotal: Number(Number(gTotal).toFixed(3)),
              totalBalance: Number(Number(gTotal).toFixed(3)),
              memberCount: Number(mCount),
              memberShare: Number(Number(mShare).toFixed(3)),
              myShare: Number(Number(mShare).toFixed(3))
            };
          });
          const primaryMessId = messes[0]?.id || c.mess_id || null;
          const groupMeta = primaryMessId ? messGroupMap.get(primaryMessId) : null;
          const hasMess = Boolean(c.hasMessGroup || messes.length > 0 || c.mess_id);
          const mgTotal = Number(c.messGroupTotal ?? c.mess_group_total ?? c.messTotal ?? c.mess_total ?? groupMeta?.totalBalance ?? 0);
          const mgCount = Number(c.messMemberCount ?? groupMeta?.memberCount ?? (groupMeta?.members?.length || messes.length || 1));

          // Resolve mess share with bulletproof accuracy:
          // 1. Direct explicit c.messShare from DB/API (respect 0 as fully paid - do NOT resurrect room split!)
          // 2. Sum of individual mess shares across all enrolled mess groups
          // 3. Fallback only if completely undefined/null
          let resolvedMessShare = 0;
          if (c.messShare !== undefined && c.messShare !== null) {
            resolvedMessShare = Math.max(0, Number(c.messShare));
          } else if (messes.length > 0) {
            resolvedMessShare = messes.reduce((acc: number, m: any) => acc + Number(m.memberShare || 0), 0);
          } else if (hasMess && groupMeta) {
            const memberRecord = groupMeta.members?.find((m: any) => m.id === c.id);
            if (memberRecord && memberRecord.messShare !== undefined && memberRecord.messShare !== null) {
              resolvedMessShare = Math.max(0, Number(memberRecord.messShare));
            }
          }

          const currentBal = Number(c.currentBalance ?? c.balance ?? 0);
          const personalBal = c.personalBalance !== undefined && c.personalBalance !== null
            ? Math.max(0, Number(c.personalBalance))
            : Math.max(0, Number((currentBal - resolvedMessShare).toFixed(3)));

          return {
            ...c,
            currentBalance: currentBal,
            balance: currentBal,
            personalBalance: Number(personalBal.toFixed(3)),
            messShare: Number(resolvedMessShare.toFixed(3)),
            messGroupTotal: mgTotal,
            mess_group_total: mgTotal,
            messTotal: mgTotal,
            mess_total: mgTotal,
            messMemberCount: mgCount,
            creditLimit: Number(c.creditLimit) > 0 ? Number(c.creditLimit) : (Number(c.credit_limit) > 0 ? Number(c.credit_limit) : 30.0),
            cardUid: c.cardUid || c.nfcCardId || null,
            mess_id: primaryMessId,
            messName: c.messName || c.mess_name || messes.map((m: any) => m.group_name).join(', ') || null,
            mess_name: c.mess_name || c.messName || messes.map((m: any) => m.group_name).join(', ') || null,
            messes,
            hasMessGroup: hasMess,
            isDual: hasMess && !c.isMessGroup,
            isMultiMess: messes.length > 1,
            isMessGroup: Boolean(c.isMessGroup),
            is_active: isAct ? 1 : 0,
            isActive: isAct,
            isFrozen: !isAct
          };
        });

      // Normalize Mess Groups as payable entities for 1-click room settlements
      const normalizedGroups = messGroupsList.map((mg: any) => ({
        id: mg.id,
        name: `👥 ${mg.group_name} (Mess Group Total)`,
        phone: mg.members?.[0]?.phone || '',
        cpr: '',
        cardUid: mg.cardTag || mg.assignedCard || null,
        batchNo: 'ROOM-MESS',
        currentBalance: Number(mg.totalBalance || 0),
        balance: Number(mg.totalBalance || 0),
        personalBalance: 0,
        messShare: Number(mg.equalSplitShare || 0),
        messGroupTotal: Number(mg.totalBalance || 0),
        mess_group_total: Number(mg.totalBalance || 0),
        messTotal: Number(mg.totalBalance || 0),
        mess_total: Number(mg.totalBalance || 0),
        messMemberCount: Number(mg.memberCount || mg.members?.length || 0),
        creditLimit: 200.0,
        mess_id: mg.id,
        messName: mg.group_name,
        mess_name: mg.group_name,
        messes: [{ id: mg.id, group_name: mg.group_name }],
        hasMessGroup: true,
        isDual: false,
        isMultiMess: false,
        isMessGroup: true,
        is_active: 1,
        isActive: true,
        isFrozen: false,
        members: mg.members || []
      }));

      const combined = [...normalized, ...normalizedGroups];
      if (combined.length > 0) {
        setCustomers(combined);
        if (normalized.length > 0) {
          saveCustomerFastSnapshot(normalized);
        }
        setSelectedCustomer((prev) => {
          if (!prev) return null;
          const fresh = combined.find((c) => c.id === prev.id);
          return fresh || prev;
        });
      }
    } catch (err) {
      console.error('Failed to load customers', err);
    }
  };

  useEffect(() => {
    fetchKhataCustomers();
  }, [apiBase, sortParam, refreshTrigger]);

  // 📡 Real-Time CRDT WebSocket Listener: Adjust customer balances live across all registers
  useEffect(() => {
    let ws: WebSocket | null = null;
    try {
      const wsHost = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : '';
      if (!wsHost || wsHost === 'localhost' || wsHost.includes('workers.dev') || wsHost.includes('pages.dev')) {
        return; // Standalone / Cloud mode: skip local LAN WS
      }
      ws = new WebSocket(`ws://${wsHost}:3000/ws`);

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'KHATA_BALANCE_UPDATED' && data.customerId) {
            const delta = Number(data.delta) || 0;

            // 1. Update customer in the active browse/search list
            setCustomers((prev) =>
              prev.map((c) => {
                if (c.id === data.customerId) {
                  const oldBal = Number(c.currentBalance ?? c.balance ?? 0);
                  const newBal = Number((oldBal + delta).toFixed(3));
                  return { ...c, currentBalance: newBal, balance: newBal };
                }
                return c;
              })
            );

            // 2. Update active customer details if currently selected
            setSelectedCustomer((prev) => {
              if (prev && prev.id === data.customerId) {
                const oldBal = Number(prev.currentBalance ?? prev.balance ?? 0);
                const newBal = Number((oldBal + delta).toFixed(3));
                return {
                  ...prev,
                  currentBalance: newBal,
                  balance: newBal
                };
              }
              return prev;
            });
          }

          if (data.type === 'KHATA_CUSTOMER_CREATED' && (data.customer || data.customerId)) {
            const newCust = data.customer || {
              id: data.customerId,
              name: data.name || 'New Customer',
              phone: data.phone || '',
              currentBalance: Number(data.openingBalance || 0),
              balance: Number(data.openingBalance || 0)
            };
            setCustomers((prev) => {
              if (prev.some((c) => c.id === newCust.id)) {
                return prev.map((c) => (c.id === newCust.id ? { ...c, ...newCust } : c));
              }
              return [newCust, ...prev];
            });
          }

          if (data.type === 'KHATA_CUSTOMER_DELETED' && data.customerId) {
            setCustomers((prev) => prev.filter((c) => c.id !== data.customerId));
            setSelectedCustomer((prev) => (prev?.id === data.customerId ? null : prev));
          }
        } catch { }
      };
    } catch { }

    return () => {
      if (ws) ws.close();
    };
  }, []);

  const handleCustomerSaved = (updated: Customer) => {
    setCustomers((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
    if (selectedCustomer && selectedCustomer.id === updated.id) {
      setSelectedCustomer((prev) => (prev ? { ...prev, ...updated } : null));
    }
    onCustomerUpdated?.();
  };

  const handleCustomerDeleted = (deletedId: string) => {
    // Immediately remove from list without page refresh
    setCustomers((prev) => prev.filter((c) => c.id !== deletedId));
    if (selectedCustomer && selectedCustomer.id === deletedId) {
      setSelectedCustomer(null);
    }
    onCustomerUpdated?.();
  };

  // Load statement for the selected customer with multi-endpoint fallback
  const loadStatement = async (customerId: string, forceMessMode: boolean = false) => {
    setIsLoadingStatement(true);
    let loaded = false;
    const candidates = getResilientApiCandidates();

    for (const url of candidates) {
      try {
        let res = await fetch(`${url}/api/customers/${customerId}/statement`, {
          headers: {
            'x-pos-client': 'store-pos',
            'x-manager-pin': getManagerPin()
          },
          signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) {
          res = await fetch(`${url}/api/khata/${customerId}`, {
            headers: {
              'x-pos-client': 'store-pos',
              'x-manager-pin': getManagerPin()
            },
            signal: AbortSignal.timeout(4000)
          });
        }
        if (res.ok) {
          const data = await res.json();
          const entries = data.statement || data.entries || data.sales || [];
          if (data.success && Array.isArray(entries)) {
            const pEntries = entries.filter((e: any) => !e.mess_id || e.mess_id === '');
            const mEntries = data.messGroup?.messLedger || entries.filter((e: any) => Boolean(e.mess_id));
            setPersonalStatement(pEntries);
            setMessStatement(mEntries);
            setStatement(entries);

            if (data.messGroup) {
              setActiveMessGroup(data.messGroup);
              if (forceMessMode || data.isMessStatement) {
                setStatementTab('MESS');
              } else {
                setStatementTab('PERSONAL');
              }
            } else {
              setActiveMessGroup(null);
              setStatementTab('PERSONAL');
            }
            setViewMode('STATEMENT');
            loaded = true;
            break;
          }
        }
      } catch {
        // try next candidate
      }
    }

    if (!loaded) {
      try {
        const localRows = await db.execute({
          sql: `SELECT * FROM KhataLedger WHERE customerId = ? ORDER BY timestamp DESC`,
          args: [customerId]
        });
        if (localRows.rows && localRows.rows.length > 0) {
          const rows = localRows.rows as any[];
          setStatement(rows);
          setPersonalStatement(rows.filter((e: any) => !e.mess_id || e.mess_id === ''));
          setMessStatement(rows.filter((e: any) => Boolean(e.mess_id)));
          setStatementTab(forceMessMode ? 'MESS' : 'PERSONAL');
          setViewMode('STATEMENT');
          loaded = true;
        }
      } catch (err) {
        console.warn('Local ledger read error', err);
      }
    }

    if (!loaded) {
      if (showToast) {
        showToast("⚠️ Could not load customer statement.", "error");
      } else {
        alert("Failed to load customer statement.");
      }
    }
    setIsLoadingStatement(false);
  };

  const handleShareMessWhatsApp = () => {
    if (!activeMessGroup) return;
    const memberCount = Math.max(1, activeMessGroup.members?.length || 1);
    const equalShare = (activeMessGroup.totalBalance / memberCount).toFixed(3);
    let msg = `*LAYALI SUPERMARKET - MESS EXPENSE STATEMENT*\n`;
    msg += `👥 Mess Group: ${activeMessGroup.group_name}\n`;
    msg += `📊 Total Camp Debt: BHD ${activeMessGroup.totalBalance.toFixed(3)}\n`;
    msg += `⚖️ Equal Share: BHD ${equalShare} / member\n\n`;
    msg += `*Member Debt Breakdown:*\n`;
    (activeMessGroup.members || []).forEach((m, idx) => {
      msg += `${idx + 1}. ${m.name}: BHD ${Number(m.currentBalance || 0).toFixed(3)} (${m.spendPercentage || 0}%)\n`;
    });
    msg += `\nPlease arrange payment at the counter or via BenefitPay. Thank you!`;
    const url = `https://wa.me/?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank');
  };

  const handleSendCustomerWhatsAppOnboarding = async (targetCustomer: Customer) => {
    if (!targetCustomer) return;
    if (!targetCustomer.phone || String(targetCustomer.phone).trim().length < 7) {
      if (showToast) showToast(`⚠️ ${targetCustomer.name} has no valid phone number.`, 'error');
      else alert(`${targetCustomer.name} has no valid phone number.`);
      return;
    }

    setIsSendingWhatsApp(true);
    try {
      const pin = getManagerPin();
      const res = await fetch(`${apiBase}/api/whatsapp/send-onboarding/${encodeURIComponent(targetCustomer.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ force: true })
      });
      const data = await res.json();
      if (res.ok && data.success && data.simulated) {
        const simWarn = `⚠️ Test SIMULATION only: Logged for ${targetCustomer.name}, NOT sent to WhatsApp.`;
        if (showToast) showToast(simWarn, 'error');
        else alert(simWarn);
      } else if (res.ok && data.success && data.skipped) {
        const skipMsg = `ℹ️ Digital card already sent earlier to ${targetCustomer.name}.`;
        if (showToast) showToast(skipMsg, 'success');
        else alert(skipMsg);
      } else if (res.ok && data.success) {
        if (showToast) showToast(`✅ Digital card sent via WhatsApp to ${targetCustomer.name}!`, 'success');
        else alert(`Digital card sent via WhatsApp to ${targetCustomer.name}!`);
      } else {
        if (showToast) showToast(`❌ WhatsApp failed: ${data.error || 'Check Meta connection'}`, 'error');
        else alert(`WhatsApp failed: ${data.error || 'Check Meta connection'}`);
      }
    } catch (err: any) {
      if (showToast) showToast(`❌ Error: ${err.message}`, 'error');
      else alert(`Error: ${err.message}`);
    } finally {
      setIsSendingWhatsApp(false);
    }
  };

  const handleBatchOnboardAll = async () => {
    try {
      const pin = getManagerPin();
      const previewRes = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ dryRun: true })
      });
      const preview = await previewRes.json();
      if (!preview.success) {
        alert(`Failed to check eligible customers: ${preview.error}`);
        return;
      }

      if (preview.eligibleToSend === 0) {
        alert('All customers with valid phone numbers have already received their digital card!');
        return;
      }

      const confirmed = window.confirm(
        `📲 WhatsApp Batch Onboard:\n\n` +
        `• Total Customers: ${preview.totalCustomers}\n` +
        `• Already Onboarded: ${preview.alreadyOnboardedCount}\n` +
        `• Missing Phone: ${preview.missingPhoneCount}\n\n` +
        `Ready to send the official digital card to all ${preview.eligibleToSend} customers now?`
      );
      if (!confirmed) return;

      setIsBatchOnboarding(true);
      if (showToast) showToast(`🚀 Sending digital card to ${preview.eligibleToSend} customers...`, 'info');

      const sendRes = await fetch(`${apiBase}/api/whatsapp/batch-onboard-existing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-manager-pin': pin },
        body: JSON.stringify({ dryRun: false, delayMs: 250 })
      });
      const result = await sendRes.json();

      if (result.success) {
        if (showToast) showToast(`🎉 WhatsApp Batch Complete! Sent: ${result.sentCount}, Failed: ${result.failCount}`, 'success');
        else alert(`WhatsApp Batch Complete! Sent: ${result.sentCount}, Failed: ${result.failCount}`);
      } else {
        if (showToast) showToast(`❌ Batch failed: ${result.error}`, 'error');
        else alert(`Batch failed: ${result.error}`);
      }
    } catch (err: any) {
      alert(`Error during batch onboarding: ${err.message}`);
    } finally {
      setIsBatchOnboarding(false);
    }
  };

  const [isRebalancingMess, setIsRebalancingMess] = useState(false);

  const handleRebalanceMessCards = async () => {
    if (!activeMessGroup || !activeMessGroup.id) return;
    const targetMessId = activeMessGroup.id;
    const groupName = activeMessGroup.group_name || 'Camp Mess';
    const memberCount = activeMessGroup.members?.length || 1;
    const eqShare = (activeMessGroup.equalSplitShare || (activeMessGroup.totalBalance / Math.max(1, memberCount))).toFixed(3);

    const confirmed = window.confirm(
      `⚖️ Split Camp Debt Equally Across All Cards?\n\n` +
      `Mess Group: ${groupName}\n` +
      `Total Debt: BHD ${Number(activeMessGroup.totalBalance || 0).toFixed(3)}\n` +
      `Active Cards: ${memberCount}\n` +
      `Target Equal Share per Card: BHD ${eqShare}\n\n` +
      `This will update the ledger so that every member card account has an exact balance of BHD ${eqShare}.\n\n` +
      `Proceed?`
    );
    if (!confirmed) return;

    setIsRebalancingMess(true);
    try {
      const res = await fetch(`${apiBase}/api/khata/mess/${encodeURIComponent(targetMessId)}/rebalance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-manager-pin': getManagerPin(),
          'x-pos-client': 'store-pos'
        }
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to rebalance mess group debt');
      }

      alert(`✅ Success: ${data.message || 'Camp balance split equally across all cards'}`);
      if (data.messGroup) {
        setActiveMessGroup(data.messGroup);
      }
      fetchKhataCustomers();
      if (onCustomerUpdated) onCustomerUpdated();
    } catch (err: any) {
      alert(`❌ Error: ${err?.message || 'Could not rebalance cards'}`);
    } finally {
      setIsRebalancingMess(false);
    }
  };

  const printStatement = () => {
    if (statementTab === 'MESS' && activeMessGroup) {
      const formattedStatement = filteredStatement.map((item) => ({
        id: item.id,
        amount: Number(item.amount || item.total || 0),
        type: item.type === 'SALE' || item.type === 'CHARGE' ? 'SALE' : 'PAYMENT',
        reference: item.reference || item.invoiceNo || 'Store Purchase',
        formattedDate: item.formattedDate || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleDateString() : ''),
        formattedTime: item.formattedTime || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''),
        runningBalance: Number(item.running_balance ?? item.runningBalance ?? 0)
      }));
      printKhataStatement({
        shopName: "LAYALI STORE - MESS STATEMENT",
        customerName: activeMessGroup.group_name,
        statement: formattedStatement,
        currentBalance: activeMessGroup.totalBalance,
        isMessStatement: true,
        messGroup: {
          group_name: activeMessGroup.group_name,
          memberCount: activeMessGroup.members?.length || activeMessGroup.memberCount || 0,
          totalBalance: activeMessGroup.totalBalance,
          equalSplitShare: activeMessGroup.equalSplitShare || Number((activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members?.length || 1)).toFixed(3)),
          members: (activeMessGroup.members || []).map(m => ({
            name: m.name,
            phone: m.phone,
            currentBalance: m.currentBalance,
            spendPercentage: m.spendPercentage,
            equalSplitShare: m.equalSplitShare || (activeMessGroup.equalSplitShare || Number((activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members?.length || 1)).toFixed(3)))
          }))
        },
        dateRange: (statementStartDate || statementEndDate)
          ? `${statementStartDate || 'Start'} to ${statementEndDate || 'Today'}`
          : undefined
      });
      return;
    }

    if (!selectedCustomer) return;
    const formattedStatement = filteredStatement.map((item) => ({
      id: item.id,
      amount: Number(item.amount || item.total || 0),
      type: item.type === 'SALE' || item.type === 'CHARGE' ? 'SALE' : 'PAYMENT',
      reference: item.reference || item.invoiceNo || 'Store Purchase',
      formattedDate: item.formattedDate || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleDateString() : ''),
      formattedTime: item.formattedTime || (item.created_at || item.timestamp ? new Date(item.created_at || item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''),
      runningBalance: Number(item.running_balance ?? item.runningBalance ?? 0)
    }));
    printKhataStatement({
      shopName: "LAYALI STORE - KHATA STATEMENT",
      customerName: selectedCustomer.name,
      customerPhone: selectedCustomer.phone,
      customerCpr: selectedCustomer.cpr,
      statement: formattedStatement,
      currentBalance: statementTab === 'PERSONAL'
        ? Number(selectedCustomer.personalBalance ?? selectedCustomer.currentBalance ?? 0)
        : Number(selectedCustomer.currentBalance ?? selectedCustomer.balance ?? 0),
      dateRange: (statementStartDate || statementEndDate)
        ? `${statementStartDate || 'Start'} to ${statementEndDate || 'Today'}`
        : undefined
    });
  };

  // NFC Card Lookup: Instant 0ms In-Memory Match + Multi-Endpoint Fallback
  const handleNfcLookup = async (uid: string) => {
    if (!uid || !uid.trim()) return;
    const cleanUid = uid.trim().toUpperCase();
    const cleanNoColon = cleanUid.replace(/[:\-]/g, '');
    setIsNfcLoading(true);

    // 1. ⚡ 0ms Instant In-Memory Match from loaded customers
    const localMatch = customers.find((c) => {
      const cUid = String(c.cardUid || (c as any).nfcCardId || '').toUpperCase();
      const cUidNoColon = cUid.replace(/[:\-]/g, '');
      return (cUid && cUid === cleanUid) || (cUidNoColon && cUidNoColon === cleanNoColon);
    });

    if (localMatch) {
      setSelectedCustomer(localMatch);
      setPaymentTarget('TOTAL');
      const bal = getTotalBal(localMatch);
      setPayAmount(bal > 0 ? bal.toFixed(3) : '');
      setViewMode('PAY');
      if (showToast) {
        showToast(`💳 Khata Card Recognized: ${localMatch.name}`, 'success');
      }
      setIsNfcLoading(false);
      // Trigger non-blocking background refresh so cached card/local state never masks fresh mess/ledger balances
      fetchKhataCustomers();
      return;
    }

    // 2. High-speed single lookup via authoritative candidate endpoint
    const primaryBase = getApiBaseUrl() || DEFAULT_EDGE_API_URL;
    const candidates = [
      primaryBase,
      primaryBase !== DEFAULT_EDGE_API_URL ? DEFAULT_EDGE_API_URL : ''
    ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);

    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/api/customers/by-card/${encodeURIComponent(cleanNoColon)}`, {
          headers: { 'x-manager-pin': getManagerPin(), 'x-pos-client': 'store-pos' },
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok) {
          const data = await res.json();
          const cust = data.customer || data;
          if (cust && (cust.id || cust.name)) {
            cust.currentBalance = Number(cust.currentBalance ?? cust.balance ?? 0);
            cust.balance = cust.currentBalance;

            const nfcMessShare = Number(cust.messShare ?? 0);
            cust.messShare = nfcMessShare;
            cust.personalBalance = cust.personalBalance !== undefined
              ? Number(cust.personalBalance)
              : Number(Math.max(0, cust.currentBalance - nfcMessShare).toFixed(3));
            cust.messGroupTotal = Number(cust.messGroupTotal ?? cust.messGroup?.totalBalance ?? 0);
            cust.messMemberCount = Number(cust.messMemberCount ?? cust.messGroup?.memberCount ?? 1);

            setSelectedCustomer(cust);
            setPaymentTarget('TOTAL');
            const bal = getTotalBal(cust);
            setPayAmount(bal > 0 ? bal.toFixed(3) : '');
            setViewMode('PAY');
            if (showToast) {
              showToast(`💳 Khata Card Recognized: ${cust.name}`, 'success');
            }
            setIsNfcLoading(false);
            return;
          }
        } else if (res.status === 404) {
          // Card explicitly not registered on server: stop querying redundant endpoints
          break;
        }
      } catch { }
    }

    setIsNfcLoading(false);
    const errMsg = `NFC Card (${cleanUid}) is not linked to any Khata account.`;
    if (showToast) {
      showToast(errMsg, 'error');
    } else {
      alert(errMsg);
    }
  };

  // Direct Hardware NFC Listener on Window
  useEffect(() => {
    const handleDirectScan = (e: any) => {
      const uid = e?.detail?.tag_id || e?.detail?.nfcId || (typeof e?.detail === 'string' ? e.detail : '');
      if (uid) {
        handleNfcLookup(uid);
      }
    };
    window.addEventListener('sunmi-nfc-scan', handleDirectScan);
    window.addEventListener('sunmi-nfc-broadcast', handleDirectScan);
    return () => {
      window.removeEventListener('sunmi-nfc-scan', handleDirectScan);
      window.removeEventListener('sunmi-nfc-broadcast', handleDirectScan);
    };
  }, [customers]);

  // Capacitor NFC Listener: triggers instantly when tag is discovered by SUNMI antenna
  useEffect(() => {
    if (scannedCardUid) {
      handleNfcLookup(scannedCardUid);
      clearScan?.();
    }
  }, [scannedCardUid]);

  // Handle card scanned before modal opened
  useEffect(() => {
    if (initialCardUid && !selectedCustomer) {
      handleNfcLookup(initialCardUid);
    }
  }, [initialCardUid]);

  // Handle external statement trigger (e.g. from NFC Manager Mess Groups list)
  useEffect(() => {
    if (initialTargetCustomer) {
      const cust = initialTargetCustomer;
      setSelectedCustomer(cust);
      setViewMode('STATEMENT');
      if (cust.isMessGroup || cust.mess_id) {
        setStatementTab('MESS');
        loadStatement(cust.id, true);
      } else {
        setStatementTab('PERSONAL');
        loadStatement(cust.id, false);
      }
      onClearTargetCustomer?.();
    }
  }, [initialTargetCustomer]);

  // Synchronize active payment mess id when selected customer changes
  useEffect(() => {
    setForgiveGoodwill(false);
    if (selectedCustomer) {
      setSelectedPaymentMessId(selectedCustomer.messes?.[0]?.id || selectedCustomer.mess_id || null);
    } else {
      setSelectedPaymentMessId(null);
    }
  }, [selectedCustomer?.id]);

  const handleSettle = async (method: 'CASH' | 'BENEFIT_PAY') => {
    if (!selectedCustomer) {
      alert('Please select a customer to settle.');
      return;
    }
    const amountNum = parseFloat(payAmount);
    if (isNaN(amountNum) || amountNum <= 0) {
      alert('Enter a valid amount in BD.');
      return;
    }

    const oldTotal = getTotalBal(selectedCustomer);
    const oldPersonal = getPersonalBal(selectedCustomer);
    const oldMess = getMessBal(selectedCustomer);

    const isMessGroupPayment = paymentTarget === 'MESS_GROUP' || Boolean(selectedCustomer.isMessGroup);
    const targetMessId = isMessGroupPayment
      ? (selectedPaymentMessId || selectedCustomer.mess_id || (selectedCustomer.messes?.[0]?.id ?? (selectedCustomer.isMessGroup ? selectedCustomer.id : null)))
      : (paymentTarget === 'MESS'
        ? (selectedPaymentMessId || (selectedCustomer.messes && selectedCustomer.messes.length === 1 ? selectedCustomer.messes[0].id : null))
        : (paymentTarget === 'TOTAL' && oldPersonal <= 0 && oldMess > 0 && selectedCustomer.messes && selectedCustomer.messes.length === 1
          ? (selectedPaymentMessId || selectedCustomer.messes[0].id)
          : null));

    let newPersonal = oldPersonal;
    let newMess = oldMess;
    let newCashAdvance = Number(selectedCustomer.cash_advance_balance || 0);
    const depInCredit = (selectedCustomer.card_deposit_status === 'IN_CREDIT' || selectedCustomer.depositStatus === 'IN_CREDIT')
      ? Number(selectedCustomer.card_deposit_amount || 0)
      : 0;

    let newDepositStatus = selectedCustomer.card_deposit_status || selectedCustomer.depositStatus || 'NONE';
    let newTotal = Math.max(0, oldTotal - amountNum);
    let updatedMesses = selectedCustomer.messes;

    if (paymentTarget === 'CASH_ADVANCE') {
      newCashAdvance = Math.max(0, Number((newCashAdvance - amountNum).toFixed(3)));
      newTotal = oldTotal;
    } else if (paymentTarget === 'DEPOSIT') {
      // 1. Personal grocery tab is 100% UNTOUCHED
      newPersonal = oldPersonal;
      // 2. Mess shares are 100% UNTOUCHED
      newMess = oldMess;
      // 3. Deposit transitions from IN_CREDIT to HELD
      newDepositStatus = 'HELD';
      // 4. New Total reflects cleared deposit liability
      newTotal = Number((newPersonal + newMess).toFixed(3));
    } else if (isMessGroupPayment) {
      // Paying the full communal room debt:
      // 1. The customer's personal tab is 100% UNTOUCHED
      newPersonal = oldPersonal;
      // 2. The specific mess room debt is paid, so this customer's share in that room becomes 0.000
      const paidMess = selectedCustomer.messes?.find((m: any) => m.id === targetMessId);
      const paidShare = paidMess ? Number(paidMess.memberShare ?? paidMess.myShare ?? 0) : oldMess;
      newMess = Math.max(0, Number((oldMess - paidShare).toFixed(3)));
      // 3. The customer's new account balance is strictly their untouched personal balance + remaining other mess shares
      newTotal = Number((newPersonal + newMess).toFixed(3));
      if (Array.isArray(selectedCustomer.messes)) {
        updatedMesses = selectedCustomer.messes.map((m: any) => {
          if (m.id === targetMessId) {
            return { ...m, groupTotal: 0, totalBalance: 0, memberShare: 0, myShare: 0 };
          }
          return m;
        });
      }
    } else if (paymentTarget === 'PERSONAL') {
      newPersonal = Math.max(0, Number((oldPersonal - amountNum).toFixed(3)));
      newMess = oldMess; // 100% untouched
      newTotal = Number((newPersonal + newMess).toFixed(3));
    } else if (paymentTarget === 'MESS') {
      newPersonal = oldPersonal; // 100% untouched
      newMess = Math.max(0, Number((oldMess - amountNum).toFixed(3)));
      newTotal = Number((newPersonal + newMess).toFixed(3));
      if (Array.isArray(selectedCustomer.messes)) {
        if (targetMessId && targetMessId !== 'ALL_MESSES') {
          updatedMesses = selectedCustomer.messes.map((m: any) => {
            if (m.id === targetMessId) {
              const curShare = Number(m.memberShare ?? m.myShare ?? 0);
              const remainingShare = Math.max(0, Number((curShare - amountNum).toFixed(3)));
              return { ...m, memberShare: remainingShare, myShare: remainingShare };
            }
            return m;
          });
        } else {
          const propRes = calculateProportionalMessAllocation(amountNum, selectedCustomer.messes);
          updatedMesses = selectedCustomer.messes.map((m: any) => {
            const rem = propRes.remainingDebt[m.id] !== undefined ? propRes.remainingDebt[m.id] : Math.max(0, Number(m.memberShare ?? m.myShare ?? 0));
            return { ...m, memberShare: rem, myShare: rem };
          });
          if (propRes.surplusToPersonal > 0) {
            newPersonal = Number((newPersonal - propRes.surplusToPersonal).toFixed(3));
          }
        }
      }
    } else {
      // Total settlement: clears personal first, then mess share, then card deposit
      let rem = amountNum;
      if (rem >= oldPersonal && oldPersonal > 0) {
        newPersonal = 0;
        rem = Number((rem - oldPersonal).toFixed(3));
      } else {
        newPersonal = Math.max(0, Number((oldPersonal - rem).toFixed(3)));
        rem = 0;
      }
      if (rem > 0 && oldMess > 0) {
        if (rem >= oldMess) {
          newMess = 0;
          rem = Number((rem - oldMess).toFixed(3));
        } else {
          newMess = Math.max(0, Number((oldMess - rem).toFixed(3)));
          rem = 0;
        }
      }
      if (rem >= depInCredit && depInCredit > 0) {
        newDepositStatus = 'HELD';
      }
      newTotal = Number((newPersonal + newMess).toFixed(3));
    }

    const targetPreDebt = paymentTarget === 'PERSONAL'
      ? oldPersonal
      : (paymentTarget === 'MESS' ? oldMess : oldTotal);
    const microLeftover = Number((targetPreDebt - amountNum).toFixed(3));
    const willForgiveGoodwill = forgiveGoodwill && microLeftover > 0 && microLeftover <= 0.500;
    if (willForgiveGoodwill) {
      newTotal = Math.max(0, Number((newTotal - microLeftover).toFixed(3)));
      if (paymentTarget === 'PERSONAL') newPersonal = 0;
      if (paymentTarget === 'MESS') newMess = 0;
    }

    const tempReceiptNo = `KH-${Date.now().toString().slice(-6)}`;
    const updated = {
      ...selectedCustomer,
      currentBalance: newTotal,
      balance: newTotal,
      personalBalance: newPersonal,
      messShare: newMess,
      card_deposit_status: newDepositStatus,
      depositStatus: newDepositStatus,
      depositInCredit: newDepositStatus === 'HELD' ? 0 : depInCredit,
      cash_advance_balance: newCashAdvance,
      messes: updatedMesses,
      messGroupTotal: isMessGroupPayment ? 0 : selectedCustomer.messGroupTotal,
      mess_group_total: isMessGroupPayment ? 0 : selectedCustomer.mess_group_total
    };

    // 1. Immediately update UI state & persistent fast snapshot (0ms delay - no modal freeze or stale refresh!)
    setSelectedCustomer(updated);
    setCustomers((prev) => {
      const next = prev.map((c) => {
        if (c.id === updated.id) return updated;
        if (isMessGroupPayment && targetMessId) {
          if (c.isMessGroup && c.id === targetMessId) {
            return {
              ...c,
              balance: 0,
              currentBalance: 0,
              totalBalance: 0,
              messGroupTotal: 0,
              mess_group_total: 0
            };
          }
          const hasRoom =
            c.mess_id === targetMessId ||
            (c as any).messId === targetMessId ||
            (Array.isArray(c.messes) && c.messes.some((m: any) => m.id === targetMessId));
          if (!c.isMessGroup && hasRoom) {
            const roomEntry = Array.isArray(c.messes)
              ? c.messes.find((m: any) => m.id === targetMessId)
              : null;
            const roomShare = Number(roomEntry?.memberShare ?? roomEntry?.myShare ?? 0);
            const nextPersonal = Number(c.personalBalance ?? 0);
            const nextMessShare = Math.max(0, Number((Number(c.messShare ?? 0) - roomShare).toFixed(3)));
            const nextTotal = Number((Math.max(0, nextPersonal) + nextMessShare).toFixed(3));
            const nextMesses = Array.isArray(c.messes)
              ? c.messes.map((m: any) =>
                  m.id === targetMessId
                    ? { ...m, groupTotal: 0, totalBalance: 0, memberShare: 0, myShare: 0 }
                    : m
                )
              : c.messes;
            return {
              ...c,
              balance: nextTotal,
              currentBalance: nextTotal,
              messShare: nextMessShare,
              messes: nextMesses,
              messGroupTotal: (c.mess_id === targetMessId || (c as any).messId === targetMessId) ? 0 : c.messGroupTotal,
              mess_group_total: (c.mess_id === targetMessId || (c as any).messId === targetMessId) ? 0 : c.mess_group_total
            };
          }
        }
        return c;
      });
      saveCustomerFastSnapshot(next.filter((c: any) => !c?.isMessGroup));
      return next;
    });
    setPayAmount('');
    setForgiveGoodwill(false);
    setIsSubmitting(false);

    const activeMessName = selectedCustomer.messes?.find((m: any) => m.id === targetMessId)?.group_name || selectedCustomer.messName || 'Mess Room';
    const targetDesc = isMessGroupPayment
      ? `Full Mess Group Total (${activeMessName})`
      : (paymentTarget === 'PERSONAL'
        ? 'Personal Tab'
        : (paymentTarget === 'MESS'
          ? `Mess Share (${activeMessName})`
          : (paymentTarget === 'DEPOSIT'
            ? 'Card Security Deposit'
            : (paymentTarget === 'CASH_ADVANCE' ? 'Payday Cash Advance' : 'Total Account'))));

    const goodwillText = willForgiveGoodwill ? ` (✨ BD ${microLeftover.toFixed(3)} Goodwill Waived)` : '';
    const msg = `✅ Received BD ${amountNum.toFixed(3)} for ${targetDesc} via ${method === 'BENEFIT_PAY' ? 'Benefit Pay' : 'Cash'}!${goodwillText} New Total: BD ${newTotal.toFixed(3)}`;
    showToast ? showToast(msg, 'success') : alert(msg);
    onCustomerUpdated?.();

    // 2. Hardware Cash Drawer Kick on physical currency (fire-and-forget)
    if (method === 'CASH') {
      kickCashDrawer().catch((err) => console.warn('Khata payment cash drawer kick error:', err));
    }

    // 3. Professional retail voice announcement (instant)
    playThankYouVoice('KHATA_PAYMENT', undefined, selectedCustomer);

    // 4. Broadcast confirmed settlement to customer-facing screen (instant)
    broadcastKhataPayment(updated, amountNum, true, method, tempReceiptNo);

    // 5. ⚡ NON-BLOCKING THERMAL RECEIPT PRINT (Elder-First 900-Black)
    const otherWalletLabel =
      paymentTarget === 'PERSONAL' && newMess > 0.001
        ? `Other Mess Share (${activeMessName})`
        : paymentTarget === 'MESS' && newPersonal > 0.001
          ? 'Other Personal Tab'
          : null;
    const otherWalletBal =
      paymentTarget === 'PERSONAL' && newMess > 0.001
        ? newMess
        : paymentTarget === 'MESS' && newPersonal > 0.001
          ? newPersonal
          : null;

    printKhataPaymentReceipt({
      customerId: selectedCustomer.id,
      customerName: selectedCustomer.name,
      walletTarget: targetDesc,
      customerPhone: selectedCustomer.phone,
      customerCpr: selectedCustomer.cpr,
      previousBalance: oldTotal,
      amountPaid: amountNum,
      newBalance: paymentTarget === 'PERSONAL' ? newPersonal : (paymentTarget === 'MESS' ? newMess : newTotal),
      personalBalance: newPersonal,
      messBalance: newMess,
      otherWalletLabel,
      otherWalletBalance: otherWalletBal,
      combinedBalance: newPersonal + newMess,
      paymentMethod: method,
      receiptNo: tempReceiptNo,
      cashierName: 'Cashier 01',
      timestamp: new Date()
    }).catch((printErr) => {
      console.warn('Sunmi receipt print skipped or errored:', printErr);
    });

    // 6. Resilient settlement persistence: try online sync first; fallback to durable offline queue on network failure
    (async () => {
      const settleId = safeUUID();
      const sanitizedMessId = targetMessId && targetMessId !== 'ALL_MESSES' ? targetMessId : null;

      try {
        const settleEndpointId = (isMessGroupPayment && sanitizedMessId) ? sanitizedMessId : selectedCustomer.id;
        const res = await fetch(`${apiBase}/api/customers/${settleEndpointId}/settle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: amountNum,
            amountPaid: amountNum,
            paymentMethod: method,
            paymentTarget,
            target: paymentTarget,
            messId: sanitizedMessId,
            mess_id: sanitizedMessId,
            forgiveMicroBalance: willForgiveGoodwill,
            forgiveGoodwill: willForgiveGoodwill,
            goodwillDiscount: willForgiveGoodwill ? microLeftover : 0,
            reference: `${targetDesc} Payment (${tempReceiptNo})`,
            receiptNo: tempReceiptNo,
            idempotencyKey: settleId
          }),
          signal: AbortSignal.timeout(6000)
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.receiptNo) {
            broadcastKhataPayment(updated, amountNum, true, method, data.receiptNo);
          }
          fetchKhataCustomers();
          return;
        }
        // If HTTP error (e.g. 500/503), throw to enter offline fallback
        throw new Error(`HTTP ${res.status}`);
      } catch (cloudErr) {
        console.warn('Network settlement failed, queueing to durable offline storage:', cloudErr);
        try {
          await saveOfflineKhataSettlement({
            id: settleId,
            idempotencyKey: settleId,
            customerId: selectedCustomer.id,
            amount: amountNum,
            paymentMethod: method,
            receiptNo: tempReceiptNo,
            reference: `${targetDesc} Payment (${tempReceiptNo})`,
            paymentTarget,
            target: paymentTarget,
            messId: sanitizedMessId,
            timestamp: new Date().toISOString()
          });
        } catch (queueErr) {
          console.warn('Offline settlement queue write notice:', queueErr);
        }
      }
    })();
  };

  const handleRePrintReceipt = async (entry: any) => {
    if (!selectedCustomer) return;
    const paidAmount = Math.abs(entry.amount);
    const newBal = entry.runningBalance;
    const prevBal = newBal + paidAmount;
    const originalMethod = String(entry.paymentMode || entry.paymentMethod || entry.mode || 'CASH').toUpperCase();
    await printKhataPaymentReceipt({
      customerId: selectedCustomer.id,
      customerName: selectedCustomer.name,
      walletTarget: entry.walletName || 'Khata Settlement (Reprint)',
      customerPhone: selectedCustomer.phone,
      customerCpr: selectedCustomer.cpr,
      previousBalance: prevBal,
      amountPaid: paidAmount,
      newBalance: newBal,
      paymentMethod: originalMethod.includes('BENEFIT') ? 'BENEFIT_PAY' : originalMethod,
      receiptNo: entry.receiptNo || `KH-REP-${entry.id ? entry.id.slice(0, 6) : Date.now().toString().slice(-6)}`,
      cashierName: 'Cashier 01',
      timestamp: entry.rawTimestamp || `${entry.formattedDate} ${entry.formattedTime}`
    });
  };

  // Auto-select if search query matches exact NFC card UID (wedge scanner or manual punch)
  useEffect(() => {
    const sClean = (search || '').trim().toUpperCase().replace(/[:\-]/g, '');
    if (sClean.length >= 8 && !selectedCustomer) {
      const exactMatch = customers.find((c) => {
        const cUid = String(c.cardUid || (c as any).nfcCardId || '').toUpperCase().replace(/[:\-]/g, '');
        return cUid && cUid === sClean;
      });
      if (exactMatch) {
        setSelectedCustomer(exactMatch);
        setPaymentTarget('TOTAL');
        const bal = getTotalBal(exactMatch);
        setPayAmount(bal > 0 ? bal.toFixed(3) : '');
        setViewMode('PAY');
        setSearch('');
        if (showToast) {
          showToast(`💳 Khata Card Recognized: ${exactMatch.name}`, 'success');
        }
      } else if (/^[0-9A-F]{8,24}$/i.test(sClean)) {
        handleNfcLookup(sClean);
      }
    }
  }, [search, customers, selectedCustomer]);

  const filtered = useMemo(() => {
    return customers.filter(c => {
      if (messOnlyFilter && !c.mess_id && !c.messName && !c.mess_name) return false;
      if (paydayDueFilter) {
        const todayDay = new Date().getDate();
        const pDay = Number(c.payday_day_of_month || 28);
        const isNearPayday = Math.abs(todayDay - pDay) <= 2 || (todayDay >= 27 && pDay >= 28) || Number(c.cash_advance_balance || 0) > 0;
        if (!isNearPayday) return false;
      }
      const s = (debouncedSearch || '').toLowerCase().trim();
      if (!s) return true;
      const sNoColon = s.replace(/[:\-]/g, '');
      const cUid = String(c.cardUid || (c as any).nfcCardId || '').toLowerCase();
      const cUidNoColon = cUid.replace(/[:\-]/g, '');

      return (
        (c.name && c.name.toLowerCase().includes(s)) ||
        (c.phone && c.phone.includes(s)) ||
        (c.cpr && c.cpr.toLowerCase().includes(s)) ||
        (c.batchNo && c.batchNo.toLowerCase().includes(s)) ||
        (cUid && (cUid.includes(s) || (sNoColon && cUidNoColon.includes(sNoColon)))) ||
        (c.messName && c.messName.toLowerCase().includes(s)) ||
        (c.mess_name && c.mess_name.toLowerCase().includes(s))
      );
    });
  }, [customers, messOnlyFilter, paydayDueFilter, debouncedSearch]);

  const displayedCustomers = useMemo(() => {
    // Hard-cap search results to 15 cards on low-power devices to avoid DOM thrashing
    if (debouncedSearch.trim()) return filtered.slice(0, 15);
    return filtered.slice(0, visibleCustomerCount);
  }, [filtered, debouncedSearch, visibleCustomerCount]);

  // If a customer is found (either manually or via NFC), show the Payment / Statement Flip Screen
  if (selectedCustomer) {
    return (
      <>
        <div className="space-y-4 animate-in slide-in-from-right-4 flex flex-col h-full">
          {/* Header & Sub-Navigation */}
          <div className="flex justify-between items-center mb-1">
            <button
              onClick={() => {
                setSelectedCustomer(null);
                setPayAmount('');
                setViewMode('PAY');
              }}
              className="flex items-center gap-2 text-[#f8f9fa] font-bold active:scale-95 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] px-4 py-2 rounded-xl transition-all cursor-pointer text-sm"
            >
              <ArrowLeft size={18} /> Back to Search
            </button>

            <div className="flex bg-[#161416] p-1 rounded-xl border border-[#2b272a] items-center gap-1 flex-wrap">
              <button
                onClick={() => setViewMode('PAY')}
                className={`px-5 py-2 rounded-lg font-bold text-sm transition-all cursor-pointer ${viewMode === 'PAY'
                  ? 'bg-[#f8f9fa] text-[#0b090a]'
                  : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                  }`}
              >
                Take Payment
              </button>
              <button
                onClick={() => {
                  if (onOpenStatementTab) {
                    onOpenStatementTab(selectedCustomer);
                  } else {
                    loadStatement(selectedCustomer.id);
                  }
                }}
                className={`flex items-center gap-2 px-5 py-2 rounded-lg font-bold text-sm transition-all cursor-pointer ${viewMode === 'STATEMENT'
                  ? 'bg-[#f8f9fa] text-[#0b090a]'
                  : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                  }`}
              >
                <FileClock size={16} /> View Statement
              </button>
              {onSelectCustomerForCart && (
                <button
                  type="button"
                  onClick={() => {
                    onSelectCustomerForCart(selectedCustomer);
                    onClose?.();
                  }}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg font-bold text-sm bg-[#4f46e5] hover:bg-indigo-500 text-white transition-all cursor-pointer active:scale-95 ml-1"
                  title="Link this customer to active cart for checkout"
                >
                  🛒 Link to Cart
                </button>
              )}
              {selectedCustomer.cardUid && (
                <span className="font-mono text-xs bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 px-2 py-0.5 rounded-md font-bold">
                  💳 NFC: {selectedCustomer.cardUid}
                </span>
              )}
              {selectedCustomer.messes && selectedCustomer.messes.length > 0 ? (
                selectedCustomer.messes.map((m: any) => (
                  <span key={m.id} className="text-xs bg-indigo-500/15 text-indigo-300 border border-indigo-500/35 px-2 py-0.5 rounded-md font-bold flex items-center gap-1">
                    👥 {m.group_name}
                  </span>
                ))
              ) : (selectedCustomer.messName || selectedCustomer.mess_name) ? (
                <span className="text-xs bg-indigo-500/15 text-indigo-300 border border-indigo-500/35 px-2 py-0.5 rounded-md font-bold flex items-center gap-1">
                  👥 {selectedCustomer.messName || selectedCustomer.mess_name}
                </span>
              ) : null}
            </div>
          </div>

          {/* Customer Identity & 3-Part Financial Balance Cards */}
          <div className="bg-[#161416] border border-[#2b272a] rounded-xl p-4 flex flex-col gap-3 shrink-0">
            <div className="flex justify-between items-start flex-wrap gap-2">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="text-2xl font-black text-[#f8f9fa]">{selectedCustomer.name}</h4>
                  {(selectedCustomer.is_active === 0 || selectedCustomer.isActive === false || selectedCustomer.isFrozen) && (
                    <span className="text-xs bg-rose-500/15 text-rose-300 border border-rose-500/35 px-2.5 py-0.5 rounded-md font-black uppercase tracking-wider flex items-center gap-1">
                      🔒 ACCOUNT FROZEN
                    </span>
                  )}
                  {selectedCustomer.batchNo && (
                    <span className="text-xs bg-[#221f21] border border-[#383336] text-[#ced4da] px-2.5 py-0.5 rounded-md uppercase tracking-wider font-extrabold">
                      {selectedCustomer.batchNo}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setEditingCustomer(selectedCustomer)}
                    title="Edit Customer"
                    className="p-1.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] rounded-lg active:scale-95 transition-all cursor-pointer flex items-center gap-1 text-xs font-bold"
                  >
                    <Settings size={15} /> Edit
                  </button>
                </div>
                <div className="text-[#adb5bd] font-medium flex flex-wrap items-center gap-2 mt-1 text-sm">
                  <span>{selectedCustomer.phone || 'No Phone on Record'}</span>
                  {selectedCustomer.cpr && (
                    <span className="text-[#adb5bd] font-mono text-xs">
                      · CPR: {selectedCustomer.cpr}
                    </span>
                  )}
                  {selectedCustomer.cardUid && (
                    <span className="font-mono text-xs bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 px-2 py-0.5 rounded-md font-bold">
                      💳 NFC: {selectedCustomer.cardUid}
                    </span>
                  )}
                </div>

                {/* Deposit Status & Actions & Salfah Advance Button */}
                <div className="flex items-center gap-2 flex-wrap mt-2">
                  {selectedCustomer.card_type === 'DIGITAL_PASS' ? (
                    <span className="text-xs bg-[#221f21] text-[#ced4da] border border-[#383336] px-2.5 py-1 rounded-lg font-bold flex items-center gap-1.5">
                      <span>Digital Pass (0 BD Deposit)</span>
                    </span>
                  ) : (() => {
                    const dep = getDepositInfo(selectedCustomer);
                    return (
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs border border-[#383336] bg-[#221f21] text-[#ced4da] px-2.5 py-1 rounded-lg font-bold uppercase tracking-wider flex items-center gap-1.5" title={dep.shortStatusText}>
                          <ShieldCheck size={14} className={dep.isInCredit ? 'text-indigo-400' : dep.isHeld ? 'text-emerald-400' : 'text-[#adb5bd]'} />
                          <span>{dep.badgeText}</span>
                        </span>
                        {dep.isInCredit && (
                          <button
                            type="button"
                            onClick={() => handleCollectDeposit(selectedCustomer)}
                            className="px-2.5 py-1 bg-[#10b981] hover:bg-emerald-400 active:scale-95 text-[#0b090a] font-black text-xs rounded-lg transition-all flex items-center gap-1 cursor-pointer"
                            title="Collect Deposit in Cash Now at Counter"
                          >
                            <span>Collect Cash</span>
                          </button>
                        )}
                        {dep.isHeld && (
                          <button
                            type="button"
                            onClick={() => onOpenWizard ? onOpenWizard(selectedCustomer, 'DEPOSIT_REFUND') : handleRefundDeposit(selectedCustomer)}
                            className="px-2.5 py-1 bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-bold text-xs rounded-lg transition-all flex items-center gap-1 cursor-pointer"
                            title="Refund Card Deposit in Cash upon card return (Customer must have 0 debt)"
                          >
                            <span>Refund Deposit</span>
                          </button>
                        )}
                        {!dep.isInCredit && !dep.isHeld && (
                          <button
                            type="button"
                            onClick={() => onOpenWizard ? onOpenWizard(selectedCustomer, 'DEPOSIT_COLLECT') : handleCollectDeposit(selectedCustomer)}
                            className="px-2 py-0.5 bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] font-bold text-[11px] rounded border border-[#383336] transition cursor-pointer"
                            title="Add Card Deposit"
                          >
                            + Add Deposit
                          </button>
                        )}
                      </div>
                    );
                  })()}

                  {/* Cash Advance (Salfah) */}
                  <button
                    type="button"
                    onClick={() => onOpenWizard ? onOpenWizard(selectedCustomer, 'SALFAH_DISPENSE') : handleOpenCashAdvance(selectedCustomer)}
                    className="px-2.5 py-1 bg-[#4f46e5] hover:bg-indigo-500 active:scale-95 text-white font-bold text-xs rounded-lg transition-all flex items-center gap-1 cursor-pointer"
                    title="Dispense emergency payday cash advance (Salfah) from till"
                  >
                    <Banknote size={13} />
                    <span>💵 Cash Advance (Salfah)</span>
                  </button>

                  {selectedCustomer.payday_day_of_month && (
                    <span className="text-xs bg-purple-50 text-purple-700 border border-purple-200 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1">
                      <span>📅 Payday: {selectedCustomer.payday_day_of_month}th</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Direct Statement Switchers */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => onOpenStatementTab?.(selectedCustomer)}
                  className="px-3 py-1.5 bg-teal-600 hover:bg-teal-700 active:scale-95 text-white font-bold text-xs rounded-lg transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
                  title="Open Dedicated Chronological Personal Statement"
                >
                  <FileText size={14} />
                  <span>📄 Personal Statement</span>
                </button>
                {(selectedCustomer.mess_id || selectedCustomer.hasMessGroup) && (
                  <button
                    type="button"
                    onClick={() => {
                      const mId = selectedCustomer.mess_id || selectedCustomer.messes?.[0]?.id;
                      if (mId && onOpenMessGroupTab) {
                        onOpenMessGroupTab(mId);
                      } else {
                        loadStatement(selectedCustomer.id, true);
                      }
                    }}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white font-bold text-xs rounded-lg transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
                    title={`Open ${selectedCustomer.messName || 'Mess'} Group Statement`}
                  >
                    <Users size={14} />
                    <span>👥 {selectedCustomer.messName || 'Mess'} Statement</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenBookBalance?.(selectedCustomer)}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 active:scale-95 text-white font-bold text-xs rounded-lg transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
                  title="Add previous physical paper book balance to this customer"
                >
                  <BookOpen size={14} />
                  <span>📖 + Book Balance</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSendCustomerWhatsAppOnboarding(selectedCustomer)}
                  disabled={isSendingWhatsApp}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold text-xs rounded-lg transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  title="Send official digital Khata card via WhatsApp"
                >
                  <MessageCircle size={14} />
                  <span>{isSendingWhatsApp ? '⏳ Sending...' : '📲 WhatsApp Card'}</span>
                </button>
              </div>
            </div>

            {/* Financial Breakdown Cards with Full Mess Room Visibility */}
            <div className={`grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-${Math.min(6, 3 + (selectedCustomer.messes?.length || (selectedCustomer.mess_id ? 2 : 1)))} gap-2.5 pt-1`}>
              {/* Personal Tab */}
              <div
                onClick={() => {
                  setPaymentTarget('PERSONAL');
                  setSelectedPaymentMessId(null);
                  setPayAmount(Math.max(0, getPersonalBal(selectedCustomer)).toFixed(3));
                }}
                className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${paymentTarget === 'PERSONAL'
                  ? 'bg-emerald-500/15 border-[#10b981]'
                  : 'bg-[#0b090a] border-[#2b272a] hover:border-[#383336]'
                  }`}
              >
                <div className="text-xs text-[#adb5bd] font-bold uppercase tracking-wider flex items-center justify-between">
                  <span>Personal Tab</span>
                  <User size={14} className="text-emerald-400" />
                </div>
                <div className="text-2xl font-black text-[#f8f9fa] mt-1">
                  BD {Math.max(0, getPersonalBal(selectedCustomer)).toFixed(3)}
                </div>
                <div className="text-[11px] text-[#adb5bd] mt-0.5">Private purchases</div>
              </div>

              {/* Card Security Deposit (Independent Entity) */}
              {(() => {
                const depInfo = getDepositInfo(selectedCustomer);
                const isSelected = paymentTarget === 'DEPOSIT';
                return (
                  <div
                    onClick={() => {
                      setPaymentTarget('DEPOSIT');
                      setSelectedPaymentMessId(null);
                      const targetAmt = depInfo.status === 'IN_CREDIT' ? depInfo.amount : (depInfo.amount || 3.0);
                      setPayAmount(targetAmt.toFixed(3));
                    }}
                    className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${isSelected
                      ? 'bg-rose-500/15 border-rose-500'
                      : 'bg-[#0b090a] border-[#2b272a] hover:border-[#383336]'
                      }`}
                  >
                    <div className="text-xs text-[#adb5bd] font-bold uppercase tracking-wider flex items-center justify-between">
                      <span>Card Deposit (تأمين)</span>
                      <ShieldCheck size={14} className={depInfo.isInCredit ? 'text-rose-400' : depInfo.isHeld ? 'text-emerald-400' : 'text-[#6c757d]'} />
                    </div>
                    <div className={`text-2xl font-black mt-1 ${depInfo.isInCredit ? 'text-indigo-300' : depInfo.isHeld ? 'text-emerald-400' : 'text-[#6c757d]'
                      }`}>
                      BD {depInfo.amount.toFixed(3)}
                    </div>
                    <div className="text-[11px] font-black uppercase tracking-wider mt-0.5">
                      {depInfo.isInCredit ? (
                        <span className="text-indigo-300">Credit Deposit</span>
                      ) : depInfo.isHeld ? (
                        <span className="text-emerald-400">Deposited</span>
                      ) : (
                        <span className="text-[#6c757d]">No Deposit</span>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* My Mess Share */}
              {(selectedCustomer.mess_id || selectedCustomer.hasMessGroup || selectedCustomer.isMessGroup) && (
                <div
                  onClick={() => {
                    setPaymentTarget('MESS');
                    setSelectedPaymentMessId(null);
                    setPayAmount(Math.max(0, getMessBal(selectedCustomer)).toFixed(3));
                  }}
                  className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${paymentTarget === 'MESS'
                    ? 'bg-[#4f46e5]/20 border-[#4f46e5]'
                    : 'bg-[#0b090a] border-[#2b272a] hover:border-[#383336]'
                    }`}
                >
                  <div className="text-xs text-indigo-300 font-bold uppercase tracking-wider flex items-center justify-between">
                    <span className="truncate">My Mess Share</span>
                    <Users size={14} className="text-indigo-400 shrink-0" />
                  </div>
                  <div className="text-2xl font-black text-[#f8f9fa] mt-1">
                    BD {Math.max(0, getMessBal(selectedCustomer)).toFixed(3)}
                  </div>
                  <div className="text-[11px] text-indigo-300 font-bold mt-1 truncate">
                    {selectedCustomer.messes && selectedCustomer.messes.length > 1
                      ? `${selectedCustomer.messes.length} Mess Groups Combined`
                      : 'Individual room share'}
                  </div>
                </div>
              )}

              {/* Full Mess Room Balances (Prominently displaying separate room debt for EACH enrolled mess) */}
              {selectedCustomer.messes && selectedCustomer.messes.length > 0 ? (
                selectedCustomer.messes.map((m: any) => {
                  const isFullMessSelected = paymentTarget === 'MESS_GROUP' && selectedPaymentMessId === m.id;
                  const isRoomShareSelected = paymentTarget === 'MESS' && selectedPaymentMessId === m.id;
                  const gTotal = Math.max(0, Number(m.groupTotal ?? m.totalBalance ?? 0));
                  const mShare = Math.max(0, Number(m.memberShare ?? m.myShare ?? 0));
                  const mName = m.group_name || m.name || 'Room Mess';
                  return (
                    <div
                      key={m.id}
                      className={`p-3 rounded-xl border-2 transition-all flex flex-col justify-between ${isFullMessSelected || isRoomShareSelected
                        ? 'bg-purple-50 border-purple-600 ring-2 ring-purple-200 shadow-xs'
                        : 'bg-purple-50/40 border-purple-200 hover:border-purple-300'
                        }`}
                    >
                      <div>
                        <div className="text-xs text-purple-700 font-bold uppercase tracking-wider flex items-center justify-between">
                          <span className="truncate" title={mName}>Full Mess: {mName}</span>
                          <Users size={14} className="text-purple-600 shrink-0" />
                        </div>
                        <div className="text-2xl font-black text-purple-800 mt-1">
                          BD {gTotal.toFixed(3)}
                        </div>
                        <div className="text-[11px] text-purple-700 font-bold mt-1 flex items-center justify-between">
                          <span className="truncate">My Share: BD {mShare.toFixed(3)}</span>
                          <span className="shrink-0">{m.memberCount || 2} members</span>
                        </div>
                      </div>

                      {/* Explicit Action Buttons for this specific room */}
                      <div className="mt-2.5 pt-2 border-t border-purple-200/60 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPaymentTarget('MESS');
                            setSelectedPaymentMessId(m.id);
                            setPayAmount(mShare.toFixed(3));
                          }}
                          className={`flex-1 py-1 px-2 rounded-lg text-[10px] font-black transition-all cursor-pointer ${isRoomShareSelected
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'bg-indigo-100 text-indigo-300 hover:bg-indigo-200'
                            }`}
                          title={`Pay only this customer's share (${mShare.toFixed(3)} BHD) in ${mName}`}
                        >
                          Pay Share (BD {mShare.toFixed(3)})
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPaymentTarget('MESS_GROUP');
                            setSelectedPaymentMessId(m.id);
                            setPayAmount(gTotal.toFixed(3));
                          }}
                          className={`flex-1 py-1 px-2 rounded-lg text-[10px] font-black transition-all cursor-pointer ${isFullMessSelected
                            ? 'bg-purple-700 text-white shadow-xs'
                            : 'bg-purple-200 text-purple-900 hover:bg-purple-300'
                            }`}
                          title={`Pay entire room communal debt (${gTotal.toFixed(3)} BHD) in ${mName}`}
                        >
                          Pay Room (BD {gTotal.toFixed(3)})
                        </button>
                      </div>
                    </div>
                  );
                })
              ) : (selectedCustomer.mess_id || selectedCustomer.hasMessGroup || selectedCustomer.isMessGroup) ? (
                <div
                  onClick={() => {
                    setPaymentTarget('MESS_GROUP');
                    setSelectedPaymentMessId(selectedCustomer.mess_id || null);
                    setPayAmount(Math.max(0, getMessGroupTotal(selectedCustomer)).toFixed(3));
                  }}
                  className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${paymentTarget === 'MESS_GROUP'
                    ? 'bg-purple-50 border-purple-600 ring-2 ring-purple-200 shadow-xs'
                    : 'bg-purple-50/40 border-purple-200 hover:border-purple-300'
                    }`}
                >
                  <div className="text-xs text-purple-700 font-bold uppercase tracking-wider flex items-center justify-between">
                    <span className="truncate">Full Room Mess</span>
                    <Users size={14} className="text-purple-600 shrink-0" />
                  </div>
                  <div className="text-2xl font-black text-purple-800 mt-1">
                    BD {Math.max(0, getMessGroupTotal(selectedCustomer)).toFixed(3)}
                  </div>
                  <div className="text-[11px] text-purple-700 font-bold mt-1 flex items-center justify-between">
                    <span className="truncate">👥 {selectedCustomer.messName || 'Room'}</span>
                    <span className="shrink-0">{selectedCustomer.messMemberCount || 2} members</span>
                  </div>
                </div>
              ) : null}

              {/* Total Owed */}
              <div
                onClick={() => {
                  setPaymentTarget('TOTAL');
                  setSelectedPaymentMessId(null);
                  setPayAmount(Math.max(0, getTotalBal(selectedCustomer)).toFixed(3));
                }}
                className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${paymentTarget === 'TOTAL'
                  ? 'bg-red-50 border-red-500 ring-2 ring-red-200 shadow-xs'
                  : 'bg-[#161416] border-[#2b272a] hover:border-[#383336]'
                  }`}
              >
                <div className="text-xs text-[#adb5bd] font-bold uppercase tracking-wider flex items-center justify-between">
                  <span>Grand Total Due</span>
                  <CreditCard size={14} className="text-red-500" />
                </div>
                <div className={`text-2xl font-black mt-1 ${getTotalBal(selectedCustomer) > 0 ? 'text-red-600' : 'text-emerald-600'}`}>
                  BD {Math.max(0, getTotalBal(selectedCustomer)).toFixed(3)}
                </div>
                <div className="text-[11px] text-[#adb5bd] mt-0.5">Personal + Mess share</div>
              </div>

              {/* Payday Cash Advance (Salfah) */}
              {Number(selectedCustomer.cash_advance_balance || 0) > 0 && (
                <div
                  onClick={() => {
                    setPaymentTarget('CASH_ADVANCE');
                    setSelectedPaymentMessId(null);
                    setPayAmount(Number(selectedCustomer.cash_advance_balance).toFixed(3));
                  }}
                  className={`p-3 rounded-xl border-2 transition-all cursor-pointer ${paymentTarget === 'CASH_ADVANCE'
                    ? 'bg-[#161416] border-amber-500 ring-2 ring-amber-200 shadow-xs'
                    : 'bg-[#161416] border-[#383336] hover:border-[#383336]'
                    }`}
                >
                  <div className="text-xs text-indigo-300 font-bold uppercase tracking-wider flex items-center justify-between">
                    <span>Payday Cash Advance</span>
                    <Banknote size={14} className="text-amber-600" />
                  </div>
                  <div className="text-2xl font-black text-[#ced4da] mt-1">
                    BD {Number(selectedCustomer.cash_advance_balance).toFixed(3)}
                  </div>
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-[11px] text-indigo-300 font-medium">
                      Due: Payday ({selectedCustomer.payday_day_of_month || 28}th)
                    </span>
                    {onOpenWizard && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWizard(selectedCustomer, 'SALFAH_REPAY');
                        }}
                        className="px-2 py-0.5 bg-amber-600 hover:bg-amber-700 active:scale-95 text-white font-bold text-[10px] rounded-md transition-all shadow-xs flex items-center gap-1 cursor-pointer"
                        title="Touch Settle Payday Cash Advance"
                      >
                        <span>⚡ Repay Salfah</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* DYNAMIC AREA: Payment vs Statement */}
          {viewMode === 'PAY' ? (
            <div className="flex-1 space-y-4 pt-1">
              {/* Target Allocation Buttons */}
              <div>
                <label className="block text-xs text-[#adb5bd] font-black uppercase tracking-wider mb-1.5">
                  Select Debt to Settle / اختر الحساب المراد سداده:
                </label>
                <div className="flex bg-[#161416] p-1 rounded-xl border border-[#2b272a] gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      setPaymentTarget('TOTAL');
                      setPayAmount(Math.max(0, getTotalBal(selectedCustomer)).toFixed(3));
                    }}
                    className={`flex-1 min-w-[120px] py-2.5 px-3 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${paymentTarget === 'TOTAL'
                      ? 'bg-rose-600 text-white'
                      : 'text-[#ced4da] hover:text-[#f8f9fa] bg-[#221f21]'
                      }`}
                  >
                    <CreditCard size={14} />
                    <span>Total Due (BD {getTotalBal(selectedCustomer).toFixed(3)})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPaymentTarget('PERSONAL');
                      setPayAmount(Math.max(0, getPersonalBal(selectedCustomer)).toFixed(3));
                    }}
                    className={`flex-1 min-w-[120px] py-2.5 px-3 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${paymentTarget === 'PERSONAL'
                      ? 'bg-[#10b981] text-[#0b090a]'
                      : 'text-[#ced4da] hover:text-[#f8f9fa] bg-[#221f21]'
                      }`}
                  >
                    <User size={14} />
                    <span>Personal Tab Only (BD {getPersonalBal(selectedCustomer).toFixed(3)})</span>
                  </button>
                  {(selectedCustomer.mess_id || selectedCustomer.hasMessGroup) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentTarget('MESS');
                        setSelectedPaymentMessId(null);
                        setPayAmount(Math.max(0, getMessBal(selectedCustomer)).toFixed(3));
                      }}
                      className={`flex-1 min-w-[120px] py-2.5 px-3 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${paymentTarget === 'MESS' && !selectedPaymentMessId
                        ? 'bg-[#4f46e5] text-white'
                        : 'text-[#ced4da] hover:text-[#f8f9fa] bg-[#221f21]'
                        }`}
                    >
                      <Users size={14} />
                      <span>My Mess Share Only (BD {getMessBal(selectedCustomer).toFixed(3)})</span>
                    </button>
                  )}
                  {selectedCustomer.messes && selectedCustomer.messes.length > 1 ? (
                    selectedCustomer.messes.map((m: any) => {
                      const isFullSelected = paymentTarget === 'MESS_GROUP' && selectedPaymentMessId === m.id;
                      const isShareSelected = paymentTarget === 'MESS' && selectedPaymentMessId === m.id;
                      const gTotal = Math.max(0, Number(m.groupTotal ?? m.totalBalance ?? 0));
                      const mShare = Math.max(0, Number(m.memberShare ?? m.myShare ?? 0));
                      const mName = m.group_name || m.name || 'Room';
                      return (
                        <div key={m.id} className="flex gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setPaymentTarget('MESS');
                              setSelectedPaymentMessId(m.id);
                              setPayAmount(mShare.toFixed(3));
                            }}
                            className={`py-2 px-2.5 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1 ${isShareSelected
                              ? 'bg-indigo-600 text-white shadow-xs'
                              : 'text-indigo-300 hover:text-indigo-300 bg-indigo-500/15 border border-indigo-500/35'
                              }`}
                            title={`Pay ${selectedCustomer.name}'s share (${mShare.toFixed(3)} BHD) in ${mName}`}
                          >
                            <Users size={13} />
                            <span>Share [{mName}] (BD {mShare.toFixed(3)})</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPaymentTarget('MESS_GROUP');
                              setSelectedPaymentMessId(m.id);
                              setPayAmount(gTotal.toFixed(3));
                            }}
                            className={`py-2 px-2.5 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1 ${isFullSelected
                              ? 'bg-purple-700 text-white shadow-xs'
                              : 'text-purple-700 hover:text-purple-900 bg-purple-50 border border-purple-200'
                              }`}
                            title={`Pay communal debt of whole room (${gTotal.toFixed(3)} BHD) in ${mName}`}
                          >
                            <Users size={13} />
                            <span>👥 Full [{mName}] (BD {gTotal.toFixed(3)})</span>
                          </button>
                        </div>
                      );
                    })
                  ) : (selectedCustomer.mess_id || selectedCustomer.hasMessGroup || selectedCustomer.isMessGroup) ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentTarget('MESS_GROUP');
                        setSelectedPaymentMessId(selectedCustomer.mess_id || null);
                        setPayAmount(Math.max(0, getMessGroupTotal(selectedCustomer)).toFixed(3));
                      }}
                      className={`flex-1 min-w-[150px] py-2.5 px-3 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${paymentTarget === 'MESS_GROUP'
                        ? 'bg-purple-700 text-white shadow-xs'
                        : 'text-purple-700 hover:text-purple-900 bg-purple-50 border border-purple-200'
                        }`}
                    >
                      <Users size={14} />
                      <span>👥 Pay Full Mess (BD {Math.max(0, getMessGroupTotal(selectedCustomer)).toFixed(3)})</span>
                    </button>
                  ) : null}
                  {/* Payday Cash Advance Option */}
                  {Number(selectedCustomer.cash_advance_balance || 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentTarget('CASH_ADVANCE');
                        setSelectedPaymentMessId(null);
                        setPayAmount(Number(selectedCustomer.cash_advance_balance).toFixed(3));
                      }}
                      className={`flex-1 min-w-[140px] py-2.5 px-3 rounded-lg font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 ${paymentTarget === 'CASH_ADVANCE'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'text-indigo-300 hover:text-[#f8f9fa] bg-[#161416] border border-[#383336]'
                        }`}
                    >
                      <Banknote size={14} />
                      <span>Salfah (BD {Number(selectedCustomer.cash_advance_balance).toFixed(3)})</span>
                    </button>
                  )}
                </div>
                {paymentTarget === 'MESS_GROUP' && (
                  <div className="mt-2 bg-purple-50 border border-purple-200 text-purple-900 rounded-xl p-2.5 text-xs flex items-center gap-2">
                    <Users size={16} className="text-purple-600 shrink-0" />
                    <span>
                      {(() => {
                        const activeMess = selectedCustomer.messes?.find((m: any) => m.id === selectedPaymentMessId);
                        const name = activeMess ? (activeMess.group_name || activeMess.name) : (selectedCustomer.messName || 'Room');
                        const bal = Math.max(0, activeMess ? Number(activeMess.groupTotal ?? 0) : getMessGroupTotal(selectedCustomer));
                        return (
                          <>
                            <strong>Full Mess Room Settlement ({name}):</strong> Clears collective room debt of <strong>BD {bal.toFixed(3)}</strong> for all members. <strong>Personal tab (BD {Math.max(0, getPersonalBal(selectedCustomer)).toFixed(3)}) will NOT be deducted or affected.</strong>
                          </>
                        );
                      })()}
                    </span>
                  </div>
                )}
                {paymentTarget === 'CASH_ADVANCE' && (
                  <div className="mt-2 bg-[#161416] border border-[#383336] text-[#ced4da] rounded-xl p-2.5 text-xs flex items-center gap-2">
                    <Banknote size={16} className="text-amber-600 shrink-0" />
                    <span>
                      <strong>Payday Cash Advance (سلفة نقدية):</strong> Collecting cash repayment for emergency advance issued on credit. <strong>Grocery debt is untouched.</strong>
                    </span>
                  </div>
                )}
              </div>

              {/* Dynamic Quick Fill Buttons based on active target */}
              {(() => {
                const activeBal = paymentTarget === 'PERSONAL'
                  ? Math.max(0, getPersonalBal(selectedCustomer))
                  : (paymentTarget === 'MESS'
                    ? (selectedPaymentMessId
                      ? Math.max(0, Number(selectedCustomer.messes?.find((m: any) => m.id === selectedPaymentMessId)?.memberShare ?? getMessBal(selectedCustomer)))
                      : Math.max(0, getMessBal(selectedCustomer)))
                    : (paymentTarget === 'MESS_GROUP'
                      ? (selectedPaymentMessId
                        ? Math.max(0, Number(selectedCustomer.messes?.find((m: any) => m.id === selectedPaymentMessId)?.groupTotal ?? getMessGroupTotal(selectedCustomer)))
                        : Math.max(0, getMessGroupTotal(selectedCustomer)))
                      : (paymentTarget === 'CASH_ADVANCE'
                        ? Math.max(0, Number(selectedCustomer.cash_advance_balance || 0))
                        : Math.max(0, getTotalBal(selectedCustomer)))));

                return activeBal > 0 ? (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs text-[#adb5bd] font-bold uppercase">Quick Fill:</span>
                    <button
                      type="button"
                      onClick={() => setPayAmount(activeBal.toFixed(3))}
                      className="px-3 py-1.5 text-xs font-bold bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] rounded-lg cursor-pointer active:scale-95 transition-all"
                    >
                      Full Target (BD {activeBal.toFixed(3)})
                    </button>
                    {activeBal > 0.200 && (
                      <button
                        type="button"
                        onClick={() => setPayAmount((activeBal / 2).toFixed(3))}
                        className="px-3 py-1.5 text-xs font-bold bg-[#221f21] hover:bg-amber-200 text-[#ced4da] rounded-lg cursor-pointer active:scale-95 transition-all"
                      >
                        50% (BD {(activeBal / 2).toFixed(3)})
                      </button>
                    )}
                    {activeBal > 0.100 && (
                      <button
                        type="button"
                        onClick={() => setPayAmount((activeBal / 4).toFixed(3))}
                        className="px-3 py-1.5 text-xs font-bold bg-indigo-100 hover:bg-indigo-200 text-indigo-300 rounded-lg cursor-pointer active:scale-95 transition-all"
                      >
                        25% (1/4) (BD {(activeBal / 4).toFixed(3)})
                      </button>
                    )}
                    {activeBal >= 5 && (
                      <button
                        type="button"
                        onClick={() => setPayAmount('5.000')}
                        className="px-3 py-1.5 text-xs font-bold bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] rounded-lg cursor-pointer active:scale-95 transition-all"
                      >
                        BD 5.000
                      </button>
                    )}
                    {activeBal >= 10 && (
                      <button
                        type="button"
                        onClick={() => setPayAmount('10.000')}
                        className="px-3 py-1.5 text-xs font-bold bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] rounded-lg cursor-pointer active:scale-95 transition-all"
                      >
                        BD 10.000
                      </button>
                    )}
                  </div>
                ) : null;
              })()}

              {/* Payment Entry Inputs */}
              <div className="grid grid-cols-2 gap-6 pt-2">
                <div>
                  <label className="block text-[#adb5bd] font-bold mb-2">Amount Paying Now (BD)</label>
                  <input
                    type="number"
                    step="0.001"
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    className="w-full text-3xl font-black p-4 bg-[#161416] text-[#f8f9fa] border border-[#383336] rounded-xl focus:border-[#10b981] outline-none transition-all placeholder:text-[#6c757d]"
                    placeholder="0.000"
                  />
                  {paymentTarget === 'MESS' && !selectedPaymentMessId && selectedCustomer.messes && selectedCustomer.messes.length > 1 && parseFloat(payAmount || '0') > 0 && (() => {
                    const parsedAmt = parseFloat(payAmount || '0');
                    const allocRes = calculateProportionalMessAllocation(parsedAmt, selectedCustomer.messes);
                    return (
                      <div className="mt-2.5 p-3 bg-indigo-500/15 border border-indigo-500/35 rounded-xl text-xs flex flex-col gap-1.5 shadow-xs">
                        <div className="flex items-center justify-between font-bold text-indigo-300">
                          <span className="flex items-center gap-1.5">
                            <Scale size={14} className="text-indigo-600" />
                            <span>Smart Proportional Split:</span>
                          </span>
                          {allocRes.surplusToPersonal > 0 && (
                            <span className="text-emerald-400 font-mono bg-emerald-100 px-2 py-0.5 rounded border border-emerald-500/40">
                              +BD {allocRes.surplusToPersonal.toFixed(3)} to Personal Advance
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2 pt-0.5">
                          {selectedCustomer.messes.map((m: any) => {
                            const alloc = allocRes.allocations[m.id] || 0;
                            const rem = allocRes.remainingDebt[m.id] !== undefined ? allocRes.remainingDebt[m.id] : Math.max(0, Number(m.memberShare ?? m.myShare ?? 0));
                            return (
                              <span key={m.id} className="bg-[#161416] px-2.5 py-1 rounded-lg border border-indigo-500/35 text-indigo-300 font-mono flex items-center gap-1.5 shadow-2xs">
                                <span className="font-sans font-bold text-[#ced4da]">{m.group_name || m.name}:</span>
                                <span className="font-black text-rose-600">-{alloc.toFixed(3)} BD</span>
                                <span className="text-[10px] text-slate-400">➔ rem: {rem.toFixed(3)}</span>
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                  {(() => {
                    const enteredAmt = parseFloat(payAmount || '0');
                    const targetBal = paymentTarget === 'PERSONAL'
                      ? getPersonalBal(selectedCustomer)
                      : (paymentTarget === 'MESS' ? getMessBal(selectedCustomer) : getTotalBal(selectedCustomer));
                    const remainingAfterPay = Number((targetBal - enteredAmt).toFixed(3));
                    if (enteredAmt > 0 && remainingAfterPay > 0 && remainingAfterPay <= 0.500) {
                      return (
                        <div className="mt-2.5 p-3 bg-[#161416] border-2 border-[#383336] rounded-xl flex items-center justify-between shadow-xs">
                          <div className="flex items-center gap-2">
                            <Sparkles className="text-amber-600 shrink-0" size={18} />
                            <div>
                              <div className="text-xs font-black text-[#f8f9fa]">
                                Leftover Micro-Balance: <span className="font-mono text-rose-600">BD {remainingAfterPay.toFixed(3)}</span> ({Math.round(remainingAfterPay * 1000)} fils)
                              </div>
                              <div className="text-[11px] text-indigo-300 font-medium">
                                Waive as Baqala Goodwill Discount so customer account clears cleanly?
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setForgiveGoodwill(!forgiveGoodwill)}
                            className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer ${forgiveGoodwill
                                ? 'bg-emerald-600 text-white shadow-xs'
                                : 'bg-[#161416] border border-[#4f46e5] text-[#ced4da] hover:bg-[#221f21]'
                              }`}
                          >
                            {forgiveGoodwill ? '✓ Goodwill Waived (0.000 BD)' : '✨ Forgive & Clear'}
                          </button>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>
                <div className="flex gap-3 items-end">
                  <button
                    onClick={() => handleSettle('CASH')}
                    disabled={isSubmitting || !payAmount || parseFloat(payAmount) <= 0}
                    className="flex-1 h-18 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xl rounded-xl active:scale-95 transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:active:scale-100 cursor-pointer shadow-sm"
                  >
                    <Banknote size={24} /> Cash
                  </button>
                  <button
                    onClick={() => handleSettle('BENEFIT_PAY')}
                    disabled={isSubmitting || !payAmount || parseFloat(payAmount) <= 0}
                    className="flex-1 h-18 bg-red-600 hover:bg-red-700 text-white font-bold text-xl rounded-xl active:scale-95 transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:active:scale-100 cursor-pointer shadow-sm"
                  >
                    <Smartphone size={24} /> Benefit
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col bg-[#161416] border border-[#2b272a] rounded-xl overflow-hidden min-h-[300px]">
              {/* Mess vs Personal Statement Tab Switcher */}
              {activeMessGroup && (
                <div className="bg-[#0b090a] p-2 border-b border-[#2b272a] flex items-center justify-between gap-2">
                  <div className="flex bg-[#161416] p-1 rounded-xl border border-[#2b272a] flex-1 max-w-md">
                    <button
                      type="button"
                      onClick={() => {
                        setStatementTab('PERSONAL');
                        setSelectedMessMemberFilter(null);
                      }}
                      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-black transition-all cursor-pointer ${statementTab === 'PERSONAL'
                        ? 'bg-[#f8f9fa] text-[#0b090a]'
                        : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                        }`}
                    >
                      👤 Personal Statement ({selectedCustomer.name})
                    </button>
                    <button
                      type="button"
                      onClick={() => setStatementTab('MESS')}
                      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-black flex items-center justify-center gap-1.5 transition-all cursor-pointer ${statementTab === 'MESS'
                        ? 'bg-[#4f46e5] text-white'
                        : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                        }`}
                    >
                      <Users size={14} />
                      <span>👥 Mess Statement ({activeMessGroup.group_name})</span>
                    </button>
                  </div>

                  {statementTab === 'MESS' && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleShareMessWhatsApp}
                        className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer shadow-xs active:scale-95 transition-all"
                        title="Share Room Split Breakdown on WhatsApp"
                      >
                        <MessageCircle size={13} />
                        <span className="hidden sm:inline">WhatsApp</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Mess Group Transparency Overview & Room Member Split Cards */}
              {statementTab === 'MESS' && activeMessGroup && (
                <div className="p-4 bg-gradient-to-r from-indigo-950 via-slate-900 to-indigo-900 text-white border-b border-indigo-800 space-y-4">
                  {/* Top Header & Fast Action Buttons */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-black uppercase tracking-wider text-indigo-300">
                          Mess Labor Camp Transparency
                        </span>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-500/30 text-indigo-200 border border-indigo-400/30">
                          {activeMessGroup.members.length} Room Members
                        </span>
                      </div>
                      <h3 className="text-lg font-black text-white mt-0.5 flex items-center gap-2">
                        <Users size={20} className="text-indigo-400" />
                        <span>{activeMessGroup.group_name}</span>
                      </h3>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {/* One-Click Split Balance Equally Across All Cards */}
                      <button
                        type="button"
                        onClick={handleRebalanceMessCards}
                        disabled={isRebalancingMess}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold text-xs rounded-xl transition-all shadow-sm flex items-center gap-1.5 cursor-pointer border border-indigo-400/40 disabled:opacity-50"
                        title="Distribute total camp debt equally across all member cards in the database"
                      >
                        <Scale size={14} className="text-amber-300" />
                        <span>{isRebalancingMess ? 'Splitting...' : '⚡ Split Balance to Cards'}</span>
                      </button>

                      <a
                        href={`https://wa.me/?text=${encodeURIComponent(
                          `📋 *LAYALI SUPERMARKET - MESS EXPENSE SPLIT*\n` +
                          `🏢 *Mess Group:* ${activeMessGroup.group_name}\n` +
                          `💰 *Total Camp Balance:* BD ${activeMessGroup.totalBalance.toFixed(3)}\n` +
                          `👥 *Members:* ${activeMessGroup.members.length}\n` +
                          `⚖️ *EQUAL SPLIT SHARE:* BD ${(activeMessGroup.equalSplitShare || (activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members.length))).toFixed(3)} / member\n` +
                          `----------------------------------------\n` +
                          `*Room Members Equal Split Balances:*\n` +
                          activeMessGroup.members.map((m) => {
                            const mEq = (m.equalSplitShare || activeMessGroup.equalSplitShare || (activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members.length))).toFixed(3);
                            return `• *${m.name}*:\n  ⚖️ Equal Split Due: *BD ${mEq}*\n  🛒 Card Purchases: BD ${Number(m.currentBalance || 0).toFixed(3)} (${m.spendPercentage || 0}%)`;
                          }).join('\n') +
                          `\n----------------------------------------\n` +
                          `Please settle your equal share at Layali Supermarket counter or via BenefitPay Fawri+. Thank you!`
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold text-xs rounded-xl transition-all shadow-sm flex items-center gap-1.5 cursor-pointer"
                        title="Share full mess debt breakdown to WhatsApp group"
                      >
                        <MessageCircle size={14} className="fill-white/20" />
                        <span>WhatsApp Group Split</span>
                      </a>
                    </div>
                  </div>

                  {/* 3 Prominent KPI Stat Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div className="bg-slate-900/80 border border-indigo-800/80 rounded-xl p-3 flex flex-col justify-between shadow-xs">
                      <div className="flex items-center justify-between text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Total Camp Debt</span>
                        <CreditCard size={14} className="text-emerald-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-emerald-400">
                          BD {activeMessGroup.totalBalance.toFixed(3)}
                        </span>
                        <span className="text-[10px] text-slate-400 block mt-0.5 font-medium">Collective room debt</span>
                      </div>
                    </div>

                    <div className="bg-slate-900/80 border border-emerald-500/50 rounded-xl p-3 flex flex-col justify-between shadow-xs ring-1 ring-emerald-500/20">
                      <div className="flex items-center justify-between text-emerald-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Equal Share / Card</span>
                        <Scale size={14} className="text-emerald-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-emerald-300">
                          BD {(activeMessGroup.equalSplitShare || (activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members.length))).toFixed(3)}
                        </span>
                        <span className="text-[10px] text-emerald-400/80 block mt-0.5 font-medium">
                          BD {activeMessGroup.totalBalance.toFixed(3)} ÷ {activeMessGroup.members.length} members
                        </span>
                      </div>
                    </div>

                    <div className="bg-slate-900/80 border border-indigo-800/80 rounded-xl p-3 flex flex-col justify-between shadow-xs">
                      <div className="flex items-center justify-between text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
                        <span>Active Camp Cards</span>
                        <Users size={14} className="text-indigo-400" />
                      </div>
                      <div className="mt-1">
                        <span className="text-xl font-black font-mono text-white">
                          {activeMessGroup.members.length} Cards
                        </span>
                        <span className="text-[10px] text-indigo-300/80 block mt-0.5 font-medium">
                          Registered camp members
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Member Cards Splitting Balance Equally */}
                  <div className="space-y-2 pt-2 border-t border-indigo-800/60">
                    <div className="flex items-center justify-between text-xs font-bold text-indigo-200 px-0.5">
                      <div className="flex items-center gap-1.5">
                        <CreditCard size={14} className="text-emerald-400" />
                        <span>Member Cards • Balance Split Equally ({activeMessGroup.members.length})</span>
                      </div>
                      {selectedMessMemberFilter ? (
                        <button
                          type="button"
                          onClick={() => setSelectedMessMemberFilter(null)}
                          className="text-amber-300 hover:underline text-[11px] font-bold cursor-pointer"
                        >
                          ✕ Showing 1 member • Click to clear filter
                        </button>
                      ) : (
                        <span className="text-[10px] text-indigo-400">Click card to filter transactions below</span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-72 overflow-y-auto pr-1 scroll-zone">
                      {activeMessGroup.members.map((m) => {
                        const isSelected = selectedMessMemberFilter === m.id;
                        const isMe = m.id === selectedCustomer.id;
                        const memberEqShare = Number(
                          m.equalSplitShare ||
                          activeMessGroup.equalSplitShare ||
                          (activeMessGroup.totalBalance / Math.max(1, activeMessGroup.members.length))
                        );
                        const cardBalance = Number(m.currentBalance || 0);
                        const diff = Number((cardBalance - memberEqShare).toFixed(3));

                        return (
                          <div
                            key={m.id}
                            onClick={() => setSelectedMessMemberFilter(isSelected ? null : m.id)}
                            className={`p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col justify-between ${isSelected
                              ? 'bg-gradient-to-br from-indigo-900 via-indigo-950 to-slate-900 border-emerald-400 shadow-lg ring-2 ring-emerald-400/40'
                              : 'bg-gradient-to-br from-slate-900/95 via-indigo-950/70 to-slate-900/95 border-indigo-700/60 hover:border-emerald-500/60 hover:shadow-md'
                              }`}
                          >
                            {/* Card Header: NFC Icon + Member Name + Split Status Badge */}
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <div className="w-7 h-7 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center shrink-0">
                                  <CreditCard size={15} className="text-emerald-400" />
                                </div>
                                <div className="min-w-0">
                                  <div className="font-bold text-white text-xs flex items-center gap-1.5 leading-tight truncate">
                                    <span className="truncate">{m.name}</span>
                                    {isMe && (
                                      <span className="text-[9px] font-black px-1.5 py-0.2 rounded bg-emerald-500/30 text-emerald-300 border border-emerald-500/40">
                                        You
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[10px] text-slate-400 font-mono block mt-0.5 truncate">
                                    {m.cardUid || m.nfcCardId ? `💳 ${m.cardUid || m.nfcCardId}` : 'Card: Linked'}
                                  </span>
                                </div>
                              </div>

                              <span
                                className={`text-[9px] font-black px-2 py-0.5 rounded-md border shrink-0 ${Math.abs(diff) <= 0.001
                                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                                  : diff > 0
                                    ? 'bg-sky-500/20 text-sky-300 border-sky-500/30'
                                    : 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                                  }`}
                              >
                                {Math.abs(diff) <= 0.001
                                  ? 'Balanced'
                                  : diff > 0
                                    ? `+BD ${diff.toFixed(3)} Paid`
                                    : `-BD ${Math.abs(diff).toFixed(3)} Due`}
                              </span>
                            </div>

                            {/* Card Middle: EQUAL SPLIT DUE (Hero Box) */}
                            <div className="my-2.5 p-2 bg-indigo-950/80 rounded-xl border border-indigo-800/60 flex items-center justify-between">
                              <div>
                                <span className="text-[10px] font-bold text-indigo-300 uppercase tracking-wider block">
                                  Equal Split Due
                                </span>
                                <span className="text-sm font-black font-mono text-emerald-400">
                                  BD {memberEqShare.toFixed(3)}
                                </span>
                              </div>
                              <div className="text-right">
                                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                                  Card Spent
                                </span>
                                <span className="text-xs font-bold font-mono text-slate-300">
                                  BD {cardBalance.toFixed(3)}
                                </span>
                              </div>
                            </div>

                            {/* Spend share progress bar */}
                            <div className="w-full h-1 bg-slate-950 rounded-full overflow-hidden mb-2">
                              <div
                                className="h-full bg-emerald-400 rounded-full transition-all"
                                style={{ width: `${Math.min(100, m.spendPercentage || 0)}%` }}
                              />
                            </div>

                            {/* Card Actions: Settle Equal Share & WhatsApp */}
                            <div className="pt-1.5 border-t border-indigo-800/40 flex items-center justify-between gap-1 flex-wrap">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedCustomer({ ...m, currentBalance: memberEqShare });
                                  setViewMode('PAY');
                                  setPayAmount(memberEqShare.toFixed(3));
                                }}
                                className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[10px] font-bold active:scale-95 transition-all cursor-pointer flex items-center gap-1 shadow-xs"
                                title={`Settle ${m.name}'s equal split share (BD ${memberEqShare.toFixed(3)})`}
                              >
                                <Banknote size={11} />
                                <span>Settle Equal (BD {memberEqShare.toFixed(3)})</span>
                              </button>

                              {Math.abs(cardBalance - memberEqShare) > 0.001 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedCustomer({ ...m, currentBalance: cardBalance });
                                    setViewMode('PAY');
                                    setPayAmount(cardBalance.toFixed(3));
                                  }}
                                  className="px-1.5 py-1 bg-indigo-950 hover:bg-indigo-900 text-indigo-300 border border-indigo-700/50 rounded-lg text-[9px] font-medium active:scale-95 transition-all cursor-pointer"
                                  title={`Settle card purchases: BD ${cardBalance.toFixed(3)}`}
                                >
                                  <span>Card (BD {cardBalance.toFixed(3)})</span>
                                </button>
                              )}

                              {m.phone && (
                                <a
                                  href={`https://wa.me/${m.phone.replace(/[^0-9]/g, '').length === 8 ? `973${m.phone.replace(/[^0-9]/g, '')}` : m.phone.replace(/[^0-9]/g, '')}?text=${encodeURIComponent(
                                    `Hello ${m.name}, your equal split share of ${activeMessGroup.group_name} at Layali Supermarket is BHD ${memberEqShare.toFixed(3)} (Card purchases: BHD ${cardBalance.toFixed(3)}). Total camp debt is BHD ${activeMessGroup.totalBalance.toFixed(3)}. Please arrange settlement soon.`
                                  )}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="p-1 bg-indigo-800 hover:bg-indigo-700 text-white rounded-lg active:scale-95 transition-all cursor-pointer"
                                  title="WhatsApp reminder"
                                >
                                  <MessageCircle size={12} />
                                </a>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* Statement Header & Date-to-Date Filter Bar */}
              <div className="p-3 border-b bg-[#0b090a] space-y-2">
                <div className="flex flex-wrap justify-between items-center gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-[#f8f9fa] flex items-center gap-2 text-sm">
                      <FileText size={18} className="text-[#adb5bd]" />
                      <span>{statementTab === 'MESS' ? 'Mess Itemized Ledger' : 'Transaction Ledger'}</span>
                    </h3>
                    <span className="text-xs font-bold px-2 py-0.5 bg-[#221f21] text-[#ced4da] rounded-full font-mono">
                      {filteredStatement.length} of {statement.length}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Type Filter Buttons */}
                    <div className="inline-flex rounded-lg bg-[#221f21] p-0.5 text-xs font-bold">
                      <button
                        type="button"
                        onClick={() => setStatementTypeFilter('ALL')}
                        className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${statementTypeFilter === 'ALL' ? 'bg-[#161416] text-[#f8f9fa] shadow-xs' : 'text-[#adb5bd] hover:text-[#f8f9fa]'}`}
                      >
                        All
                      </button>
                      <button
                        type="button"
                        onClick={() => setStatementTypeFilter('CHARGES')}
                        className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${statementTypeFilter === 'CHARGES' ? 'bg-[#161416] text-rose-700 shadow-xs' : 'text-[#adb5bd] hover:text-[#f8f9fa]'}`}
                      >
                        Purchases (+)
                      </button>
                      <button
                        type="button"
                        onClick={() => setStatementTypeFilter('PAYMENTS')}
                        className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${statementTypeFilter === 'PAYMENTS' ? 'bg-[#161416] text-emerald-400 shadow-xs' : 'text-[#adb5bd] hover:text-[#f8f9fa]'}`}
                      >
                        Payments (-)
                      </button>
                    </div>

                    <button
                      onClick={printStatement}
                      className="flex items-center gap-1.5 text-xs bg-slate-900 hover:bg-slate-800 text-white px-3 py-1.5 rounded-lg font-bold active:scale-95 cursor-pointer shadow-sm transition-all"
                      title={statementTab === 'MESS' ? "Print 58mm Mess Statement Slip" : "Print 58mm Statement Slip on Sunmi"}
                    >
                      <Printer size={14} />
                      <span>{statementTab === 'MESS' ? 'Print Mess Slip' : 'Print (58mm)'}</span>
                    </button>
                  </div>
                </div>

                {/* Date to Date Filter Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#2b272a] text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5 bg-[#161416] px-2.5 py-1 rounded-lg border border-[#383336] shadow-2xs">
                      <span className="text-[10px] font-black text-[#adb5bd] uppercase tracking-wider">FROM</span>
                      <input
                        type="date"
                        value={statementStartDate}
                        onChange={(e) => setStatementStartDate(e.target.value)}
                        className="text-xs font-bold text-[#f8f9fa] outline-none bg-transparent cursor-pointer"
                      />
                    </div>

                    <div className="flex items-center gap-1.5 bg-[#161416] px-2.5 py-1 rounded-lg border border-[#383336] shadow-2xs">
                      <span className="text-[10px] font-black text-[#adb5bd] uppercase tracking-wider">TO</span>
                      <input
                        type="date"
                        value={statementEndDate}
                        onChange={(e) => setStatementEndDate(e.target.value)}
                        className="text-xs font-bold text-[#f8f9fa] outline-none bg-transparent cursor-pointer"
                      />
                    </div>

                    {/* Quick Presets */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setQuickRange('TODAY')}
                        className={`px-2 py-1 rounded-md font-bold text-[11px] transition-all cursor-pointer ${statementStartDate && statementStartDate === statementEndDate && statementStartDate === new Date().toISOString().slice(0, 10)
                          ? 'bg-blue-600 text-white shadow-2xs'
                          : 'bg-[#221f21] hover:bg-[#221f21] text-[#ced4da]'
                          }`}
                      >
                        Today
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickRange('THIS_MONTH')}
                        className="px-2 py-1 bg-[#221f21] hover:bg-[#221f21] text-[#ced4da] rounded-md font-bold text-[11px] transition-all cursor-pointer"
                      >
                        This Month
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickRange('LAST_MONTH')}
                        className="px-2 py-1 bg-[#221f21] hover:bg-[#221f21] text-[#ced4da] rounded-md font-bold text-[11px] transition-all cursor-pointer"
                      >
                        Last Month
                      </button>
                      {(statementStartDate || statementEndDate || statementTypeFilter !== 'ALL' || selectedMessMemberFilter) && (
                        <button
                          type="button"
                          onClick={() => { setStatementStartDate(''); setStatementEndDate(''); setStatementTypeFilter('ALL'); setSelectedMessMemberFilter(null); }}
                          className="px-2 py-1 text-red-600 hover:bg-red-50 rounded-md font-bold text-[11px] transition-all cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Filtered Range Totals */}
                  <div className="flex items-center gap-3 font-mono text-[11px]">
                    <span className="text-rose-600 font-bold">
                      Charges: +BD {filteredDebitTotal.toFixed(3)}
                    </span>
                    <span className="text-emerald-600 font-bold">
                      Payments: -BD {filteredCreditTotal.toFixed(3)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Scrollable Statement Table with Sticky Header */}
              <div className="flex-1 overflow-y-auto scroll-zone max-h-[340px]">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-[#221f21] sticky top-0 border-b z-10">
                    <tr>
                      <th className="p-3 font-bold text-[#adb5bd] text-xs uppercase tracking-wider">Date & Time</th>
                      <th className="p-3 font-bold text-[#adb5bd] text-xs uppercase tracking-wider">
                        {statementTab === 'MESS' ? 'Shopper & Description' : 'Description'}
                      </th>
                      <th className="p-3 font-bold text-[#adb5bd] text-xs uppercase tracking-wider text-right">Debit (Charge)</th>
                      <th className="p-3 font-bold text-[#adb5bd] text-xs uppercase tracking-wider text-right">Credit (Paid)</th>
                      <th className="p-3 font-bold text-[#f8f9fa] text-xs uppercase tracking-wider text-right bg-[#221f21]">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#2b272a]">
                    {filteredStatement.map((entry) => (
                      <tr key={entry.id} className="hover:bg-[#0b090a] transition-colors">
                        <td className="p-3 text-sm text-[#adb5bd]">
                          <div className="font-bold text-[#f8f9fa]">{entry.formattedDate}</div>
                          <div className="text-xs text-slate-400 font-mono">{entry.formattedTime}</div>
                        </td>
                        <td className="p-3 text-sm font-bold text-[#f8f9fa]">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div>
                              <div>{entry.reference || (entry.type === 'PAYMENT' ? 'Cash Payment' : (entry.type === 'WRITE_OFF' ? 'Bad Debt Write-Off' : 'Grocery Purchase'))}</div>
                              {entry.shopperName && entry.shopperName !== 'Member' && (
                                <div className="text-[11px] text-indigo-300 font-medium mt-0.5 flex items-center gap-1">
                                  <Users size={11} />
                                  <span>Shopper: <strong>{entry.shopperName}</strong></span>
                                </div>
                              )}
                              {entry.memberName && statementTab === 'MESS' && (
                                <div className="text-[10px] text-[#adb5bd] font-normal">
                                  Charged to: {entry.memberName}
                                </div>
                              )}
                            </div>
                            {(entry.type === 'PAYMENT' || entry.raw_amount < 0) && (
                              <button
                                onClick={() => handleRePrintReceipt(entry)}
                                title="Re-print Khata Payment Slip on 58mm Printer"
                                className="px-2 py-1 text-xs bg-emerald-500/15 hover:bg-emerald-100 text-emerald-400 border border-emerald-500/40 rounded font-bold flex items-center gap-1 active:scale-95 cursor-pointer shadow-2xs transition-all"
                              >
                                <Printer size={12} /> Slip
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="p-3 font-mono font-bold text-red-500 text-right text-sm">
                          {entry.type === 'CHARGE' || entry.raw_amount > 0 ? `BD ${Number(entry.amount).toFixed(3)}` : '-'}
                        </td>
                        <td className="p-3 font-mono font-bold text-emerald-600 text-right text-sm">
                          {entry.type === 'PAYMENT' || entry.type === 'WRITE_OFF' || entry.raw_amount < 0 ? `BD ${Number(entry.amount).toFixed(3)}` : '-'}
                        </td>
                        <td className="p-3 font-mono font-black text-[#f8f9fa] text-right bg-[#0b090a] text-sm">
                          BD {Number(entry.running_balance ?? entry.runningBalance ?? 0).toFixed(3)}
                        </td>
                      </tr>
                    ))}
                    {filteredStatement.length === 0 && !isLoadingStatement && (
                      <tr>
                        <td colSpan={5} className="p-8 text-center text-slate-400 font-bold">
                          {statement.length === 0 ? 'No transaction history found for this customer.' : 'No transactions match the selected date filter.'}
                        </td>
                      </tr>
                    )}
                    {isLoadingStatement && (
                      <tr>
                        <td colSpan={5} className="p-8 text-center text-slate-400 font-bold">
                          Loading statement ledger...
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* Print Receipt Strip for @media print */}
              <div className="print-receipt hidden">
                <h2 style={{ textAlign: 'center', fontSize: '14px', fontWeight: 'bold' }}>LAYALI STORE</h2>
                <h3 style={{ textAlign: 'center', fontSize: '12px' }}>KHATA STATEMENT</h3>
                <p style={{ textAlign: 'center', fontSize: '10px' }}>================================</p>
                <p>Customer: {selectedCustomer.name}</p>
                {selectedCustomer.phone && <p>Phone: {selectedCustomer.phone}</p>}
                {selectedCustomer.cpr && <p>CPR: {selectedCustomer.cpr}</p>}
                {(statementStartDate || statementEndDate) && (
                  <p style={{ textAlign: 'center', fontSize: '10px' }}>
                    Filter: {statementStartDate || 'Start'} to {statementEndDate || 'Today'}
                  </p>
                )}
                <p>--------------------------------</p>
                <p style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>DATE / DESC</span>
                  <span>BALANCE</span>
                </p>
                <p>--------------------------------</p>
                {filteredStatement.slice().reverse().map(e => (
                  <div key={e.id} style={{ marginBottom: '4px' }}>
                    <p>{e.formattedDate} {e.formattedTime}</p>
                    <p style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>{e.type === 'SALE' ? '+GROCERY' : '-PAYMENT'} ({Number(e.amount || 0) > 0 ? `+${Number(e.amount || 0).toFixed(3)}` : Number(e.amount || 0).toFixed(3)})</span>
                      <span>BD {Number(e.runningBalance ?? e.running_balance ?? 0).toFixed(3)}</span>
                    </p>
                  </div>
                ))}
                <p>================================</p>
                <p style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', fontSize: '14px' }}>
                  <span>OUTSTANDING DUE:</span>
                  <span>BD {getBal(selectedCustomer).toFixed(3)}</span>
                </p>
                <p style={{ textAlign: 'center', marginTop: '6px', fontSize: '10px' }}>
                  Printed: {new Date().toLocaleString()}
                </p>
              </div>
            </div>
          )}
        </div>

        {editingCustomer && (
          <KhataEditModal
            customer={editingCustomer}
            onClose={() => setEditingCustomer(null)}
            onSaved={handleCustomerSaved}
            onDeleted={handleCustomerDeleted}
            apiBase={apiBase}
            showToast={showToast}
          />
        )}
      </>
    );
  }

  // Otherwise, show the Searchable List with the NFC waiting prompt
  return (
    <>
      <div className="space-y-3 animate-in slide-in-from-left-4 h-full flex flex-col">
        {/* Sticky Top-Pinned Search Bar & Filters */}
        <div className="sticky top-0 z-30 bg-[#0b090a] pt-0.5 pb-2 border-b border-[#2b272a] flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <div className="relative flex-1">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-[#adb5bd]">
              <CreditCard size={18} className="text-emerald-400" />
            </div>
            <input
              type="text"
              placeholder="🔍 Search Name, Phone, CPR, Mess, or Tap/Type NFC Card UID..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full text-base py-2.5 pl-10 pr-10 bg-[#161416] text-[#f8f9fa] border border-[#383336] rounded-xl focus:border-[#10b981] outline-none transition-all placeholder:text-[#6c757d] font-medium"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[#adb5bd] hover:text-[#f8f9fa] p-1 cursor-pointer"
                title="Clear Search"
              >
                <X size={16} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 bg-[#161416] p-1 rounded-xl border border-[#2b272a]">
            <button
              type="button"
              onClick={() => setMessOnlyFilter(!messOnlyFilter)}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center gap-1.5 ${messOnlyFilter
                ? 'bg-[#4f46e5] text-white'
                : 'bg-[#221f21] border border-[#383336] text-[#ced4da] hover:bg-[#2b272a]'
                }`}
              title="Filter customers belonging to shared mess/camp groups"
            >
              <Users size={13} />
              <span>Mess Groups</span>
            </button>
            <button
              type="button"
              onClick={() => setPaydayDueFilter(!paydayDueFilter)}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center gap-1.5 ${paydayDueFilter
                ? 'bg-[#4f46e5] text-white'
                : 'bg-[#221f21] border border-[#383336] text-[#ced4da] hover:bg-[#2b272a]'
                }`}
              title="Filter customers near/on payday or with open cash advances"
            >
              <span>Payday / Salfah</span>
            </button>
            <ArrowUpDown size={14} className="text-[#adb5bd] ml-1" />
            <select
              value={sortParam}
              onChange={(e: any) => setSortParam(e.target.value)}
              className="bg-[#221f21] border border-[#383336] rounded-lg px-2.5 py-1.5 text-xs font-bold text-[#f8f9fa] outline-none cursor-pointer"
            >
              <option value="highest">Highest Debt First</option>
              <option value="stale">Stale Debt (&gt;45d)</option>
              <option value="lowest">Lowest Balance</option>
              <option value="alpha">Alphabetical (A-Z)</option>
            </select>
            <button
              type="button"
              onClick={handleBatchOnboardAll}
              disabled={isBatchOnboarding}
              className="px-2.5 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center gap-1 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] disabled:opacity-50"
              title="Broadcast digital Khata card via WhatsApp to all eligible customers"
            >
              <MessageCircle size={13} />
              <span>{isBatchOnboarding ? 'Sending...' : 'Onboard All'}</span>
            </button>
          </div>
        </div>

        {/* Visual NFC Prompt - Compact Banner */}
        {!search && (
          <div className="bg-[#161416] border border-[#2b272a] text-[#f8f9fa] py-2 px-3.5 rounded-xl flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="relative flex h-7 w-7 items-center justify-center shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-20"></span>
                <div className="bg-[#10b981] p-1.5 rounded-full">
                  <Wifi size={14} className="text-[#0b090a]" />
                </div>
              </div>
              <div>
                <h4 className="font-bold text-sm flex items-center gap-2 leading-tight text-[#f8f9fa]">
                  Ready to Scan
                  {isNfcLoading && (
                    <span className="text-[10px] bg-emerald-500/20 text-emerald-300 font-mono px-1.5 py-0.5 rounded animate-pulse">
                      Reading card...
                    </span>
                  )}
                </h4>
                <p className="text-[#adb5bd] text-xs">Tap customer Khata card on terminal anytime</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleNfcLookup('04:8A:21:5A:F1:48:80')}
              className="text-[11px] bg-[#221f21] text-[#ced4da] hover:text-[#f8f9fa] px-2.5 py-1 rounded-lg border border-[#383336] hover:border-[#adb5bd] transition-colors cursor-pointer active:scale-95"
            >
              Simulate Scan
            </button>
          </div>
        )}

        {/* Scrollable Customer List */}
        <div className="flex-1 overflow-y-auto scroll-zone space-y-2.5 max-h-[calc(100vh-380px)] min-h-[160px] pr-1">
          {displayedCustomers.map((customer) => {
            const personalBal = getPersonalBal(customer);
            const messBal = getMessBal(customer);
            const messGroupTotal = getMessGroupTotal(customer);
            const totalBal = getTotalBal(customer);
            const hasMess = Boolean(customer.hasMessGroup || customer.mess_id || (customer.messes && customer.messes.length > 0) || customer.isMessGroup);
            const messName = customer.messName || customer.mess_name || (customer.messes?.[0]?.group_name) || 'Camp Mess';

            return (
              <div
                key={customer.id}
                className="w-full bg-[#161416] border border-[#2b272a] hover:border-[#383336] rounded-xl p-3.5 transition-all text-left flex flex-col gap-2.5"
              >
                {/* Top Row: Customer Identity & Tools */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-black text-lg text-[#f8f9fa]">{customer.name}</span>
                    {(customer.is_active === 0 || customer.isActive === false || customer.isFrozen) && (
                      <span className="text-[10px] bg-rose-500/15 text-rose-300 border border-rose-500/35 px-2 py-0.5 rounded-md font-black flex items-center gap-1">
                        🔒 FROZEN
                      </span>
                    )}
                    {customer.batchNo && (
                      <span className="text-[10px] bg-[#221f21] border border-[#383336] text-[#ced4da] px-2 py-0.5 rounded-md uppercase tracking-wider font-extrabold">
                        {customer.batchNo}
                      </span>
                    )}
                    {customer.cardUid && (
                      <span className="text-[10px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 px-2 py-0.5 rounded-md font-bold">
                        💳 {customer.cardUid}
                      </span>
                    )}
                    {customer.phone && (
                      <span className="text-xs text-[#adb5bd] font-medium">
                        📞 {customer.phone}
                      </span>
                    )}
                    {customer.card_type === 'DIGITAL_PASS' ? (
                      <span className="text-[10px] bg-[#221f21] text-[#ced4da] border border-[#383336] px-2 py-0.5 rounded-md font-bold">
                        Digital Pass
                      </span>
                    ) : (() => {
                      const dep = getDepositInfo(customer);
                      return (
                        <span className="text-[10px] border border-[#383336] bg-[#221f21] text-[#ced4da] px-2 py-0.5 rounded-md font-bold uppercase tracking-wider" title={dep.shortStatusText}>
                          {dep.badgeText}
                        </span>
                      );
                    })()}
                    {Number(customer.cash_advance_balance || 0) > 0 && (
                      <span className="text-[10px] bg-indigo-500/15 text-indigo-300 border border-indigo-500/35 px-2 py-0.5 rounded-md font-black">
                        Salfah: BD {Number(customer.cash_advance_balance).toFixed(3)}
                      </span>
                    )}
                    {customer.payday_day_of_month && (
                      <span className="text-[10px] bg-[#221f21] text-[#adb5bd] border border-[#383336] px-1.5 py-0.5 rounded font-mono">
                        Pay: {customer.payday_day_of_month}th
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {/* WhatsApp Reminder Button with Dual Balance Breakdown */}
                    {totalBal > 0 && customer.phone && (
                      <a
                        href={`https://wa.me/${(() => {
                          const d = customer.phone.replace(/[^0-9]/g, '');
                          return d.length === 8 ? `973${d}` : d;
                        })()}?text=${encodeURIComponent(
                          (() => {
                            const bp = getStoredBenefitPayConfig();
                            const storeDisplay = isIsolatedNonFlagshipStore() ? getActiveStoreName() : 'LAYALI SUPERMARKET';
                            const bpLines = (bp.mobileNumber || bp.iban || !isIsolatedNonFlagshipStore())
                              ? `\n📲 *Pay Instantly via BenefitPay (Fawri+):*\n` +
                                (bp.mobileNumber ? `• Registered Mobile: *${bp.mobileNumber}*\n` : '') +
                                (bp.merchantName ? `• Beneficiary Name: *${bp.merchantName}*\n` : '') +
                                (bp.iban ? `• IBAN: *${bp.iban}*\n` : '')
                              : '';
                            return (
                              `*${storeDisplay.toUpperCase()} - ACCOUNT STATEMENT / كشف حساب*\n` +
                              `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                              `👤 *Customer / العميل:* ${customer.name}\n` +
                              `• *Personal Tab / الحساب الشخصي:* BD ${personalBal.toFixed(3)}\n` +
                              ((customer.card_deposit_status === 'IN_CREDIT' || customer.card_deposit_status === 'DEFERRED_CREDIT' || customer.card_deposit_status === 'DEFERRED_PAYDAY' || customer.depositInCredit) ? `• *Card Deposit: Credit Deposit / تأمين البطاقة:* BD ${Number(customer.card_deposit_amount || 3).toFixed(3)}\n` : '') +
                              (hasMess ? `• *Mess Room (${messName}) / نصيب الميس:* BD ${messBal.toFixed(3)}\n` : '') +
                              `💰 *Grocery Balance Due / إجمالي حساب المشتريات:* *BHD ${totalBal.toFixed(3)}*\n\n` +
                              `📄 *View Live Digital Statement / كشف الحساب الإلكتروني:*\n` +
                              `${buildKhataPwaUrl(`/customer`, { id: customer.id })}\n` +
                              bpLines +
                              `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                              `Thank you for shopping with ${storeDisplay}! / شكراً لتسوقكم معنا!`
                            );
                          })()
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="p-2 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-400 rounded-lg border border-emerald-500/30 active:scale-90 transition-transform cursor-pointer"
                        title="Send WhatsApp Dual-Balance Reminder"
                      >
                        <MessageCircle size={16} />
                      </a>
                    )}
                    {/* Manual Send Official WhatsApp Onboarding Button */}
                    {customer.phone && (
                      <button
                        type="button"
                        disabled={sendingOnboardingId === customer.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSendCustomerOnboarding(customer);
                        }}
                        title="Send Official WhatsApp Onboarding Message (Template)"
                        className="p-2 bg-[#221f21] hover:bg-[#2b272a] text-indigo-300 rounded-lg border border-[#383336] active:scale-90 transition-transform cursor-pointer disabled:opacity-50"
                      >
                        <Send size={16} />
                      </button>
                    )}
                    {/* Setup Customer Phone Alerts & QR Button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setAlertSetupCustomer(customer);
                      }}
                      title="Setup Instant Alerts on Customer Phone (QR & WhatsApp)"
                      className="p-2 bg-[#221f21] hover:bg-[#2b272a] text-[#ced4da] rounded-lg border border-[#383336] active:scale-90 transition-transform cursor-pointer"
                    >
                      <Bell size={16} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingCustomer(customer);
                      }}
                      title="Edit Customer"
                      className="p-2 bg-[#221f21] hover:bg-[#2b272a] text-[#ced4da] rounded-lg active:scale-90 transition-transform cursor-pointer border border-[#383336]"
                    >
                      <Settings size={16} />
                    </button>
                  </div>
                </div>

                {/* Middle Row: Balances Breakdown */}
                <div className={`grid grid-cols-1 ${hasMess ? 'sm:grid-cols-5' : 'sm:grid-cols-3'} gap-2 bg-[#0b090a] p-2.5 rounded-xl border border-[#2b272a]`}>
                  {/* Personal Balance */}
                  <div className="bg-[#161416] p-2 rounded-lg border border-[#2b272a]">
                    <div className="text-[10px] text-[#adb5bd] font-black uppercase tracking-wider flex items-center gap-1">
                      <User size={12} className="text-emerald-400" />
                      <span>Personal Tab (شخصي)</span>
                    </div>
                    <div className={`text-base font-black mt-0.5 ${personalBal > 0 ? 'text-[#f8f9fa]' : 'text-[#6c757d]'}`}>
                      BD {personalBal.toFixed(3)}
                    </div>
                  </div>

                  {/* Card Security Deposit Column */}
                  {(() => {
                    const depInfo = getDepositInfo(customer);
                    return (
                      <div className="bg-[#161416] p-2 rounded-lg border border-[#2b272a]">
                        <div className="text-[10px] text-[#adb5bd] font-black uppercase tracking-wider flex items-center gap-1">
                          <ShieldCheck size={12} className={depInfo.isInCredit ? 'text-indigo-400' : 'text-emerald-400'} />
                          <span>Card Deposit (تأمين)</span>
                        </div>
                        <div className={`text-base font-black mt-0.5 ${depInfo.isInCredit ? 'text-indigo-300' : depInfo.isHeld ? 'text-emerald-400' : 'text-[#6c757d]'
                          }`}>
                          BD {depInfo.amount.toFixed(3)}
                        </div>
                        <div className="text-[9px] font-black uppercase tracking-wider">
                          {depInfo.isInCredit ? (
                            <span className="text-indigo-300">Credit Deposit</span>
                          ) : depInfo.isHeld ? (
                            <span className="text-emerald-400">Deposited</span>
                          ) : (
                            <span className="text-[#6c757d]">No Deposit</span>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {/* My Mess Share */}
                  {hasMess && (
                    <div className="bg-[#161416] p-2 rounded-lg border border-[#2b272a]">
                      <div className="text-[10px] text-indigo-300 font-black uppercase tracking-wider flex items-center gap-1">
                        <Users size={12} className="text-indigo-400" />
                        <span>My Mess Share</span>
                      </div>
                      <div className={`text-base font-black mt-0.5 ${messBal > 0 ? 'text-indigo-300' : 'text-[#6c757d]'}`}>
                        BD {messBal.toFixed(3)}
                      </div>
                    </div>
                  )}

                  {/* Full Mess Room Balance */}
                  {hasMess && (
                    <div className="bg-[#161416] p-2 rounded-lg border border-[#4f46e5]/40">
                      <div className="text-[10px] text-indigo-300 font-black uppercase tracking-wider flex items-center gap-1">
                        <Users size={12} className="text-indigo-400" />
                        <span>Full Mess Room</span>
                      </div>
                      <div className={`text-base font-black mt-0.5 ${messGroupTotal > 0 ? 'text-[#f8f9fa]' : 'text-[#6c757d]'}`}>
                        BD {messGroupTotal.toFixed(3)}
                      </div>
                      <div className="text-[9px] text-[#adb5bd] font-bold truncate">
                        {messName}
                      </div>
                    </div>
                  )}

                  {/* Total Combined Due */}
                  <div className="bg-[#161416] p-2 rounded-lg border border-[#2b272a]">
                    <div className="text-[10px] text-[#adb5bd] font-black uppercase tracking-wider flex items-center gap-1">
                      <CreditCard size={12} className="text-rose-400" />
                      <span>Total Due (الإجمالي)</span>
                    </div>
                    <div className={`text-base font-black mt-0.5 ${totalBal > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                      BD {totalBal.toFixed(3)}
                    </div>
                  </div>
                </div>

                {/* Bottom Row: Direct Action & Statement Buttons */}
                <div className="flex items-center justify-between flex-wrap gap-2 pt-1.5 border-t border-[#2b272a]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {/* Direct to Personal Statement */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onOpenStatementTab) {
                          onOpenStatementTab(customer);
                        } else {
                          setSelectedCustomer(customer);
                          loadStatement(customer.id, false);
                        }
                      }}
                      className="px-3 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-[#f8f9fa] font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer"
                      title="Open Chronological Personal Statement"
                    >
                      <FileText size={14} className="text-emerald-400" />
                      <span>Statement</span>
                    </button>

                    {/* Add Book Balance to Existing Member */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenBookBalance?.(customer);
                      }}
                      className="px-2.5 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-[#ced4da] font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer"
                      title="Add previous physical paper notebook balance to this customer"
                    >
                      <BookOpen size={14} />
                      <span>+ Book Bal</span>
                    </button>

                    {/* Send WhatsApp Digital Card */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSendCustomerWhatsAppOnboarding(customer);
                      }}
                      disabled={isSendingWhatsApp}
                      className="px-2.5 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-emerald-400 font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      title="Send digital Khata card via WhatsApp"
                    >
                      <MessageCircle size={14} />
                      <span>WhatsApp Card</span>
                    </button>

                    {/* Direct to Mess Group Statement */}
                    {hasMess && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const mId = customer.mess_id || customer.messes?.[0]?.id;
                          if (onOpenMessGroupTab && mId) {
                            onOpenMessGroupTab(mId);
                          } else {
                            setSelectedCustomer(customer);
                            loadStatement(customer.id, true);
                          }
                        }}
                        className="px-3 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-indigo-300 font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer"
                        title={`Open ${messName} Communal Room Statement`}
                      >
                        <Users size={14} />
                        <span>{messName} Mess</span>
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Direct Quick Action: Cash Advance (Salfah) */}
                    {onOpenWizard && !customer.isMessGroup && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWizard(customer, 'SALFAH_DISPENSE');
                        }}
                        className="px-2.5 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-[#ced4da] font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer"
                        title={`Dispense Cash Advance (Salfah) to ${customer.name}`}
                      >
                        <Banknote size={13} />
                        <span>Salfah</span>
                      </button>
                    )}

                    {/* Direct Quick Action: Cash Collect / Deposit */}
                    {onOpenWizard && !customer.isMessGroup && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const mode = (Number(customer.card_deposit_amount || 0) > 0 || customer.card_deposit_status === 'HELD')
                            ? 'DEPOSIT_REFUND'
                            : 'DEPOSIT_COLLECT';
                          onOpenWizard(customer, mode);
                        }}
                        className="px-2.5 py-1.5 bg-[#221f21] hover:bg-[#2b272a] active:scale-95 text-[#ced4da] font-bold text-xs rounded-lg transition-all border border-[#383336] flex items-center gap-1 cursor-pointer"
                        title={(Number(customer.card_deposit_amount || 0) > 0 || customer.card_deposit_status === 'HELD')
                          ? `Refund BD ${Number(customer.card_deposit_amount || 3).toFixed(3)} deposit for ${customer.name}`
                          : `Collect Card Deposit for ${customer.name}`}
                      >
                        <ShieldCheck size={13} />
                        <span>{(Number(customer.card_deposit_amount || 0) > 0 || customer.card_deposit_status === 'HELD') ? 'Refund' : 'Deposit'}</span>
                      </button>
                    )}

                    {/* Link to active cart */}
                    {onSelectCustomerForCart && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectCustomerForCart(customer);
                          onClose?.();
                        }}
                        className="px-3 py-1.5 bg-[#4f46e5] hover:bg-indigo-500 active:scale-95 text-white font-bold text-xs rounded-lg transition-all flex items-center gap-1 cursor-pointer"
                        title={`Link ${customer.name} to active cart`}
                      >
                        <ShoppingCart size={13} />
                        <span>Link Cart</span>
                      </button>
                    )}

                    {/* Open Settle Screen Button */}
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCustomer(customer);
                        setPaymentTarget(customer.isMessGroup ? 'MESS_GROUP' : 'TOTAL');
                        setPayAmount(totalBal > 0 ? totalBal.toFixed(3) : '');
                        setViewMode('PAY');
                      }}
                      className="px-4 py-1.5 bg-[#10b981] hover:bg-emerald-400 active:scale-95 text-[#0b090a] font-black text-xs rounded-lg transition-all flex items-center gap-1.5 cursor-pointer"
                    >
                      <Banknote size={15} />
                      <span>Settle / Pay (سداد)</span>
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
          {filtered.length > displayedCustomers.length && (
            <div className="pt-2 pb-4 flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCustomerCount((prev) => prev + 30)}
                className="px-5 py-2.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] active:scale-95 text-[#f8f9fa] font-bold text-xs rounded-xl transition-all cursor-pointer flex items-center gap-1.5"
              >
                <span>Show More Customers ({filtered.length - displayedCustomers.length} remaining)</span>
              </button>
            </div>
          )}
          {filtered.length === 0 && (
            <div className="text-center text-[#adb5bd] py-10 font-bold">
              No customers found{search ? ` for "${search}"` : ''}.
            </div>
          )}
        </div>
      </div>

      {editingCustomer && (
        <KhataEditModal
          customer={editingCustomer}
          onClose={() => setEditingCustomer(null)}
          onSaved={handleCustomerSaved}
          onDeleted={handleCustomerDeleted}
          apiBase={apiBase}
          showToast={showToast}
        />
      )}

      {/* Customer Alert Onboarding & QR Setup Modal */}
      {alertSetupCustomer && (
        <div className="fixed inset-0 z-[999999] bg-slate-950/85 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-sm w-full p-6 text-white shadow-2xl space-y-5 animate-in fade-in duration-200">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center justify-center">
                  <Bell size={20} />
                </div>
                <div>
                  <h3 className="font-extrabold text-base text-white">Customer Phone Alerts</h3>
                  <p className="text-xs text-slate-300 font-medium">{alertSetupCustomer.name}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAlertSetupCustomer(null)}
                className="w-8 h-8 rounded-full bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-slate-400 cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Signed 15-Minute Counter Pairing QR Code Container */}
            <div className="bg-white p-5 rounded-2xl flex flex-col items-center justify-center shadow-lg">
              {loadingPairQr ? (
                <div className="w-[170px] h-[170px] flex items-center justify-center text-slate-400 text-xs font-bold">
                  Generating Pair QR...
                </div>
              ) : (
                <QRCodeSVG
                  value={signedPairUrl || buildKhataPwaUrl(`/tab/${alertSetupCustomer.id}`)}
                  size={170}
                  level="M"
                />
              )}
              <p className="text-slate-900 font-extrabold text-xs mt-3 text-center">
                Scan with Customer Phone (No PIN Needed)
              </p>
              <p className="text-slate-500 text-[10px] text-center mt-0.5">
                15-min signed counter pairing link • Locks permanently to customer phone
              </p>
            </div>

            {/* Pending Counter Pairing Request for this customer */}
            {customerPendingBinds.map((reqItem) => (
              <div key={reqItem.id} className="p-3 bg-emerald-950/60 border border-emerald-500/40 rounded-2xl space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black text-emerald-300">📱 Waiting at Counter</span>
                  <span className="px-2 py-0.5 rounded bg-slate-950 text-emerald-300 font-mono font-black border border-emerald-500/30">
                    #{reqItem.shortCode}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handleModalBindDecision(reqItem.id, 'approve')}
                    className="py-2 px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black rounded-xl text-xs cursor-pointer"
                  >
                    ✅ Approve Phone
                  </button>
                  <button
                    type="button"
                    onClick={() => handleModalBindDecision(reqItem.id, 'deny')}
                    className="py-2 px-3 bg-rose-600/80 hover:bg-rose-500 text-white font-bold rounded-xl text-xs cursor-pointer"
                  >
                    ✕ Deny
                  </button>
                </div>
              </div>
            ))}

            {/* Connected Devices Registry & Lost-Phone Revoke */}
            <div className="p-3 bg-slate-950 border border-slate-800 rounded-2xl flex items-center justify-between gap-2 text-xs">
              <div>
                <div className="font-bold text-slate-200">
                  📱 Connected Phones: {customerDevices.length} / 2
                </div>
                <div className="text-[10px] text-slate-400">
                  {customerDevices.length > 0
                    ? customerDevices.map((d) => d.deviceLabel || 'Mobile').join(', ')
                    : 'No paired phones recorded yet'}
                </div>
              </div>
              {customerDevices.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleRevokeCustomerDevices(alertSetupCustomer.id)}
                  className="px-2.5 py-1.5 bg-rose-600/20 hover:bg-rose-600 text-rose-300 hover:text-white border border-rose-500/30 rounded-xl text-[10px] font-bold cursor-pointer transition"
                >
                  Reset Phones
                </button>
              )}
            </div>

            {/* Direct Actions */}
            <div className="space-y-2 pt-1">
              {alertSetupCustomer.phone && (
                <button
                  type="button"
                  disabled={sendingOnboardingId === alertSetupCustomer.id}
                  onClick={() => handleSendCustomerOnboarding(alertSetupCustomer)}
                  className="w-full py-3 px-4 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-2 active:scale-95 transition-all shadow-md cursor-pointer disabled:opacity-50"
                >
                  <Send size={16} />
                  <span>
                    {sendingOnboardingId === alertSetupCustomer.id
                      ? 'Sending Onboarding WhatsApp...'
                      : 'Send Official WhatsApp Onboarding (1-Tap)'}
                  </span>
                </button>
              )}

              <a
                href={`https://wa.me/${(() => {
                  const d = (alertSetupCustomer.phone || '').replace(/[^0-9]/g, '');
                  return d.length === 8 ? `973${d}` : d;
                })()}?text=${encodeURIComponent(
                  `*${(isIsolatedNonFlagshipStore() ? getActiveStoreName() : 'LAYALI SUPERMARKET').toUpperCase()}*\n` +
                  `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                  `👤 *Hello ${alertSetupCustomer.name},*\n` +
                  `Tap this link once to pair your phone and open your live Khata card:\n\n` +
                  `📲 *1-Tap Open & Pair Account:*\n` +
                  `${signedPairUrl || buildKhataPwaUrl(`/tab/${alertSetupCustomer.id}`)}\n\n` +
                  `Thank you for shopping with us!`
                )}`}
                target="_blank"
                rel="noreferrer"
                className="w-full py-3 px-4 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-2 active:scale-95 transition-all shadow-md"
              >
                <MessageCircle size={16} />
                <span>Send Setup Link via WhatsApp</span>
              </a>

              <button
                type="button"
                onClick={() => {
                  triggerTestTransactionNotification({
                    customerId: alertSetupCustomer.id,
                    customerName: alertSetupCustomer.name,
                    amount: 2.500,
                    txType: 'SALE'
                  });
                  if (showToast) showToast(`🔔 Sent test alert to ${alertSetupCustomer.name}!`, 'success');
                }}
                className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-2 active:scale-95 transition-all shadow-md cursor-pointer"
              >
                <Bell size={16} />
                <span>Send Instant Test Alert to Customer Phone</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function NewCustomerView({
  apiBase,
  lastScannedCardUid,
  scannedCardUid,
  clearScan,
  onCustomerCreated,
  showToast
}: {
  apiBase: string;
  lastScannedCardUid?: string | null;
  scannedCardUid?: string | null;
  clearScan?: () => Promise<void> | void;
  onCustomerCreated?: () => void;
  showToast?: (message: string, type?: 'success' | 'info' | 'error') => void;
}) {
  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    cpr: '',
    batchNo: '',
    previousBalance: '',
    description: '',
    cardUid: lastScannedCardUid || '',
    cardType: 'PHYSICAL_NFC' as 'PHYSICAL_NFC' | 'DIGITAL_PASS',
    depositAmount: '3.000',
    paydayDayOfMonth: '28'
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [messGroupsList, setMessGroupsList] = useState<any[]>([]);
  const [selectedMessGroupIds, setSelectedMessGroupIds] = useState<string[]>([]);
  const [cardStatus, setCardStatus] = useState<{
    status: 'idle' | 'checking' | 'valid' | 'conflict';
    message?: string;
  }>({ status: 'idle' });

  useEffect(() => {
    const fetchMessGroups = async () => {
      const candidates = getResilientApiCandidates();

      for (const base of candidates) {
        try {
          const res = await fetch(`${base}/api/nfc/mess-groups`, { signal: AbortSignal.timeout(3500) });
          if (res.ok) {
            const data = await res.json();
            const raw = data?.messGroups || data?.groups || (Array.isArray(data) ? data : []);
            if (Array.isArray(raw) && raw.length > 0) {
              setMessGroupsList(raw);
              return;
            }
          }
        } catch { }
      }
    };
    fetchMessGroups();
  }, [apiBase]);

  // Verification helper to check if card is already taken by another customer
  const checkCard = async (uid: string) => {
    if (!uid || !uid.trim()) {
      setCardStatus({ status: 'idle' });
      return;
    }
    setCardStatus({ status: 'checking', message: 'Verifying card in database...' });
    try {
      const res = await fetch(`${apiBase}/api/customers/nfc/${encodeURIComponent(uid.trim())}`, {
        headers: { 'x-pos-client': 'store-pos' }
      });
      const data = await res.json();
      if (data.success && data.customer) {
        setCardStatus({
          status: 'conflict',
          message: `⚠️ This card is already assigned to "${data.customer.name}" (Balance: BD ${Number(data.customer.currentBalance || 0).toFixed(3)})`
        });
      } else {
        setCardStatus({
          status: 'valid',
          message: '✅ New unlinked card ready to bind!'
        });
      }
    } catch {
      setCardStatus({ status: 'valid', message: 'Card ready to link' });
    }
  };

  const lastToastTimeRef = useRef<number>(0);

  // Live Sunmi NFC Tap Handler: Catches global broadcasts in addition to props
  useEffect(() => {
    const handleSunmiNfc = (e: any) => {
      const uid = e?.detail?.tag_id || e?.detail?.nfcId || (typeof e?.detail === 'string' ? e.detail : '');
      if (uid) {
        const clean = uid.trim().toUpperCase();
        setFormData(prev => ({ ...prev, cardUid: clean }));
        const now = Date.now();
        if (now - lastToastTimeRef.current > 600) {
          lastToastTimeRef.current = now;
          showToast?.(`💳 NFC Card Linked: ${clean}`, 'success');
        }
        checkCard(clean);
      }
    };
    window.addEventListener('sunmi-nfc-scan', handleSunmiNfc);
    window.addEventListener('sunmi-nfc-broadcast', handleSunmiNfc);
    return () => {
      window.removeEventListener('sunmi-nfc-scan', handleSunmiNfc);
      window.removeEventListener('sunmi-nfc-broadcast', handleSunmiNfc);
    };
  }, []);

  // Live NFC Tap Handler: When an NFC card touches the SUNMI antenna
  useEffect(() => {
    if (scannedCardUid) {
      const uid = scannedCardUid.trim().toUpperCase();
      setFormData(prev => ({ ...prev, cardUid: uid }));
      const now = Date.now();
      if (now - lastToastTimeRef.current > 600) {
        lastToastTimeRef.current = now;
        showToast?.(`💳 NFC Card Linked: ${uid}`, 'success');
      }
      checkCard(uid);
      clearScan?.();
    }
  }, [scannedCardUid]);

  // Initial card if passed from parent
  useEffect(() => {
    if (lastScannedCardUid && !formData.cardUid) {
      const uid = lastScannedCardUid.trim().toUpperCase();
      setFormData(prev => ({ ...prev, cardUid: uid }));
      checkCard(uid);
    }
  }, [lastScannedCardUid]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.name.trim()) {
      showToast ? showToast('Customer Name is required.', 'error') : alert('Customer Name is required.');
      return;
    }

    if (cardStatus.status === 'conflict') {
      const proceed = confirm(
        `${cardStatus.message}\n\nDo you want to reassign this card, or tap a different card? Press Cancel to choose a different card.`
      );
      if (!proceed) return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        ...formData,
        card_type: formData.cardType,
        card_deposit_amount: formData.cardType === 'DIGITAL_PASS' ? 0 : (parseFloat(formData.depositAmount) || 0),
        payday_day_of_month: parseInt(formData.paydayDayOfMonth) || 28,
        cardUid: formData.cardType === 'DIGITAL_PASS' ? '' : (formData.cardUid || null),
        mess_ids: selectedMessGroupIds,
        mess_id: selectedMessGroupIds[0] || null
      };

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos'
      };
      const mgrPin = getManagerPin();
      if (mgrPin) headers['x-manager-pin'] = mgrPin;

      const candidates = getResilientApiCandidates();

      let created = false;
      let lastError = '';

      for (const base of candidates) {
        for (const p of ['/api/customers', '/customers']) {
          try {
            const res = await fetch(`${base}${p}`, {
              method: 'POST',
              headers,
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(4000)
            });
            if (res.ok) {
              const data = await res.json();
              if (data.success || data.customer || data.id) {
                created = true;
                break;
              }
            } else {
              const err = await res.json().catch(() => ({}));
              if (err.error) lastError = err.error;
            }
          } catch { }
        }
        if (created) break;
      }

      if (created) {
        const msg = `✅ Khata Party "${formData.name.trim()}" added successfully!`;
        showToast ? showToast(msg, 'success') : alert(msg);
        setFormData({
          name: '',
          phone: '',
          cpr: '',
          batchNo: '',
          previousBalance: '',
          description: '',
          cardUid: '',
          cardType: 'PHYSICAL_NFC',
          depositAmount: '3.000',
          paydayDayOfMonth: '28'
        });
        setSelectedMessGroupIds([]);
        setCardStatus({ status: 'idle' });
        onCustomerCreated?.();
      } else {
        showToast ? showToast(`❌ ${lastError || 'Failed to create customer.'}`, 'error') : alert(lastError || 'Failed to create customer.');
      }
    } catch (error) {
      console.error(error);
      alert('Failed to create customer.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6 animate-in slide-in-from-left-4 h-full flex flex-col">
      <div className="flex-1 overflow-y-auto scroll-zone pr-2 space-y-6 max-h-[50vh]">

        {/* SECTION 1: Identity */}
        <div className="bg-[#161416] p-5 rounded-xl border border-[#2b272a]">
          <h4 className="flex items-center gap-2 text-sm font-bold text-[#adb5bd] uppercase tracking-wider mb-4">
            <IdCard size={18} /> Identity
          </h4>
          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <label className="block text-[#ced4da] font-bold mb-1">Full Name *</label>
              <input
                type="text"
                name="name"
                required
                value={formData.name}
                onChange={handleChange}
                className="w-full text-lg p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] transition-colors"
                placeholder="e.g. Mohammed Yaseen"
              />
            </div>
            <div>
              <label className="block text-[#ced4da] font-bold mb-1">CPR Number</label>
              <input
                type="text"
                name="cpr"
                value={formData.cpr}
                onChange={handleChange}
                className="w-full text-lg p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] font-mono transition-colors"
                placeholder="XXXXXXXXX"
                maxLength={9}
              />
            </div>
            <div>
              <label className="block text-[#ced4da] font-bold mb-1">Batch / Group No.</label>
              <input
                type="text"
                name="batchNo"
                value={formData.batchNo}
                onChange={handleChange}
                className="w-full text-lg p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] transition-colors"
                placeholder="e.g. B-452"
              />
            </div>
          </div>
        </div>

        {/* SECTION 2: Contact, Book Balance & Details */}
        <div className="bg-[#161416] p-5 rounded-xl border border-[#2b272a]">
          <h4 className="flex items-center gap-2 text-sm font-bold text-[#adb5bd] uppercase tracking-wider mb-4">
            <Phone size={18} /> Contact &amp; Book Debt
          </h4>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-[#ced4da] font-bold mb-1">Phone Number</label>
              <input
                type="tel"
                name="phone"
                value={formData.phone}
                onChange={handleChange}
                className="w-full text-lg p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] transition-colors"
                placeholder="+973 XXXXXXXX"
              />
            </div>
            <div>
              <label className="block text-[#ced4da] font-bold mb-1">
                Previous Book Balance (BD)
              </label>
              <div className="relative flex items-center">
                <span className="absolute left-3.5 font-bold text-[#adb5bd] text-sm">BD</span>
                <input
                  type="number"
                  step="0.005"
                  min="0"
                  name="previousBalance"
                  value={formData.previousBalance}
                  onChange={handleChange}
                  className="w-full text-lg p-3 pl-12 bg-[#0b090a] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] font-bold text-rose-400 font-mono transition-colors"
                  placeholder="0.000"
                />
              </div>
              <p className="text-[11px] text-[#adb5bd] mt-1 font-medium">
                Initial debt from paper notebook. Will post to Khata ledger immediately.
              </p>
            </div>
            <div className="md:col-span-2">
              <label className="block text-[#ced4da] font-bold mb-1">Description / Notes</label>
              <textarea
                name="description"
                value={formData.description}
                onChange={handleChange}
                rows={2}
                className="w-full text-lg p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] resize-none transition-colors"
                placeholder="e.g. Migrated from physical ledger book Page 34..."
              />
            </div>
          </div>
          {formData.previousBalance && parseFloat(formData.previousBalance) > 0 && (
            <div className="mt-3 p-3 bg-rose-500/15 border border-rose-500/35 rounded-xl text-xs font-bold text-rose-300 flex items-center gap-2">
              <span>📖</span>
              <span>
                <strong>Opening Balance:</strong> BD {parseFloat(formData.previousBalance).toFixed(3)} will be posted to the Khata statement upon creation.
              </span>
            </div>
          )}
        </div>

        {/* SECTION 3: Card Type, Security Deposit & Payday */}
        <div className="bg-[#161416] p-5 rounded-xl border border-[#2b272a]">
          <h4 className="flex items-center gap-2 text-sm font-bold text-[#adb5bd] uppercase tracking-wider mb-3">
            <CreditCard size={18} /> Card Type, Deposit &amp; Payday
          </h4>

          {/* Card Type Buttons */}
          <div className="grid grid-cols-2 gap-3 mb-4">
            <button
              type="button"
              onClick={() => {
                setFormData(prev => ({
                  ...prev,
                  cardType: 'PHYSICAL_NFC',
                  depositAmount: prev.depositAmount === '0.000' ? '3.000' : prev.depositAmount
                }));
              }}
              className={`p-3 rounded-xl border font-bold text-sm transition-all flex items-center justify-center gap-2 cursor-pointer ${formData.cardType === 'PHYSICAL_NFC'
                ? 'bg-[#4f46e5]/20 border-[#4f46e5] text-[#f8f9fa]'
                : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21]'
                }`}
            >
              <span>💳 Physical NFC Card</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFormData(prev => ({
                  ...prev,
                  cardType: 'DIGITAL_PASS',
                  depositAmount: '0.000',
                  cardUid: ''
                }));
                setCardStatus({ status: 'idle' });
              }}
              className={`p-3 rounded-xl border font-bold text-sm transition-all flex items-center justify-center gap-2 cursor-pointer ${formData.cardType === 'DIGITAL_PASS'
                ? 'bg-emerald-500/15 border-[#10b981] text-emerald-300'
                : 'bg-[#0b090a] border-[#2b272a] text-[#adb5bd] hover:bg-[#221f21]'
                }`}
            >
              <span>📱 Free Digital Pass (0 BD)</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            <div>
              <label className="block text-[#ced4da] font-bold mb-1">
                Card Deposit (BHD - Custodial Trust)
              </label>
              <div className="relative flex items-center">
                <span className="absolute left-3.5 font-bold text-[#adb5bd] text-sm">BD</span>
                <input
                  type="number"
                  step="0.500"
                  min="0"
                  disabled={formData.cardType === 'DIGITAL_PASS'}
                  name="depositAmount"
                  value={formData.depositAmount}
                  onChange={handleChange}
                  className={`w-full text-lg p-3 pl-12 border rounded-lg outline-none font-bold font-mono transition-colors ${formData.cardType === 'DIGITAL_PASS'
                    ? 'bg-[#0b090a] border-[#2b272a] text-[#6c757d]'
                    : 'bg-[#0b090a] border-[#383336] focus:border-[#10b981] text-emerald-400'
                    }`}
                  placeholder="3.000"
                />
              </div>
              <p className="text-[11px] text-[#adb5bd] mt-1 font-medium">
                {formData.cardType === 'DIGITAL_PASS'
                  ? 'Digital passes require 0 BD deposit.'
                  : 'Default 3.000 BD. 100% refundable upon card return in good condition.'}
              </p>
            </div>

            <div>
              <label className="block text-[#ced4da] font-bold mb-1">
                Salary Payday (Day of Month)
              </label>
              <select
                name="paydayDayOfMonth"
                value={formData.paydayDayOfMonth}
                onChange={(e) => setFormData(prev => ({ ...prev, paydayDayOfMonth: e.target.value }))}
                className="w-full text-lg p-3 bg-[#0b090a] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] font-bold text-[#f8f9fa] transition-colors cursor-pointer"
              >
                <option value="25">25th of month</option>
                <option value="26">26th of month</option>
                <option value="27">27th of month</option>
                <option value="28">28th of month (Standard)</option>
                <option value="29">29th of month</option>
                <option value="30">30th of month</option>
                <option value="1">1st of month</option>
                <option value="5">5th of month</option>
                <option value="10">10th of month</option>
              </select>
              <p className="text-[11px] text-[#adb5bd] mt-1 font-medium">
                For payday cash advances (Salfah) and debt collection alerts.
              </p>
            </div>
          </div>

          {formData.cardType === 'PHYSICAL_NFC' && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="block text-[#ced4da] font-bold">NFC Khata Card (Touch to Tap)</label>
                <span className="text-[11px] font-bold text-emerald-400 bg-[#221f21] border border-[#383336] px-2 py-0.5 rounded-full flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                  Antenna Active
                </span>
              </div>

              {/* Active Card Pill / Conflict Warning / Tap Indicator */}
              {formData.cardUid ? (
                <div className={`p-3.5 rounded-xl border mb-3 flex items-center justify-between ${cardStatus.status === 'conflict'
                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-200'
                  : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                  }`}>
                  <div className="flex items-center gap-2.5">
                    <span className="text-xl">💳</span>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-black text-sm text-[#f8f9fa]">{formData.cardUid}</span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider ${cardStatus.status === 'conflict' ? 'bg-rose-500/25 text-rose-300' : 'bg-emerald-500/25 text-emerald-300'
                          }`}>
                          {cardStatus.status === 'conflict' ? 'Already in Use' : 'Card Verified'}
                        </span>
                      </div>
                      {cardStatus.message && (
                        <p className={`text-xs mt-0.5 font-medium ${cardStatus.status === 'conflict' ? 'text-rose-300 font-bold' : 'text-emerald-300'
                          }`}>
                          {cardStatus.message}
                        </p>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setFormData(prev => ({ ...prev, cardUid: '' }));
                      setCardStatus({ status: 'idle' });
                    }}
                    className="text-xs font-bold text-[#ced4da] hover:text-rose-400 bg-[#221f21] border border-[#383336] px-2.5 py-1.5 rounded-lg active:scale-95 cursor-pointer transition-colors"
                  >
                    Clear / Retap
                  </button>
                </div>
              ) : (
                <div className="p-3.5 mb-3 bg-[#0b090a] border border-dashed border-[#383336] rounded-xl flex items-center justify-between text-[#f8f9fa]">
                  <div className="flex items-center gap-2.5">
                    <span className="text-xl animate-bounce">📶</span>
                    <div>
                      <p className="text-xs font-bold text-[#f8f9fa]">Hold customer NFC card near SUNMI reader</p>
                      <p className="text-[11px] text-[#adb5bd]">The UID will be automatically captured and verified instantly</p>
                    </div>
                  </div>
                  <span className="text-[10px] font-black uppercase tracking-wider bg-[#221f21] border border-[#383336] text-emerald-400 px-2 py-1 rounded">
                    0ms Ready
                  </span>
                </div>
              )}

              <div className="flex gap-2">
                <input
                  type="text"
                  name="cardUid"
                  value={formData.cardUid}
                  onChange={(e) => {
                    const val = e.target.value.toUpperCase();
                    setFormData(prev => ({ ...prev, cardUid: val }));
                    checkCard(val);
                  }}
                  className="flex-1 text-base p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-lg outline-none focus:border-[#10b981] font-mono"
                  placeholder="Or type card UID manually (e.g. 04:8A:21:5A)..."
                />
                {lastScannedCardUid && formData.cardUid !== lastScannedCardUid && (
                  <button
                    type="button"
                    onClick={() => {
                      const uid = lastScannedCardUid.trim().toUpperCase();
                      setFormData(prev => ({ ...prev, cardUid: uid }));
                      checkCard(uid);
                    }}
                    className="px-4 bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30 font-bold rounded-lg active:scale-95 transition-all cursor-pointer flex items-center gap-1.5 shrink-0 text-xs"
                  >
                    <CheckCircle2 size={16} /> Link Last ({lastScannedCardUid})
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* SECTION 4: Multi-Mess / Camp Accounts */}
        <div className="bg-[#161416] p-5 rounded-xl border border-[#2b272a] space-y-2">
          <div className="flex items-center justify-between">
            <label className="block text-[#f8f9fa] font-bold">
              Enroll in Mess / Camp Accounts (Multiple Allowed)
            </label>
            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-500/35 text-indigo-300">
              {selectedMessGroupIds.length} enrolled
            </span>
          </div>
          <p className="text-[11px] text-[#adb5bd]">
            A single member can be enrolled into 2 or more communal mess accounts simultaneously.
          </p>

          {messGroupsList.length === 0 ? (
            <p className="text-xs text-[#6c757d] italic">No mess groups available yet.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-1 border border-[#2b272a] rounded-xl bg-[#0b090a]">
              {messGroupsList.map((g) => {
                const isEnrolled = selectedMessGroupIds.includes(g.id);
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      setSelectedMessGroupIds((prev) =>
                        isEnrolled ? prev.filter((id) => id !== g.id) : [...prev, g.id]
                      );
                    }}
                    className={`p-2.5 rounded-xl border text-left transition flex items-center justify-between gap-2 cursor-pointer ${isEnrolled
                      ? 'bg-[#4f46e5]/20 border-[#4f46e5] text-[#f8f9fa] font-bold'
                      : 'bg-[#161416] border-[#2b272a] text-[#ced4da] hover:bg-[#221f21] font-medium'
                      }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <div
                        className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 border ${isEnrolled
                          ? 'bg-[#4f46e5] border-[#4f46e5] text-white'
                          : 'border-[#383336] bg-[#0b090a]'
                          }`}
                      >
                        {isEnrolled && <Check size={12} strokeWidth={3} />}
                      </div>
                      <div className="truncate">
                        <div className="text-xs truncate text-[#f8f9fa]">{g.group_name}</div>
                        <div className="text-[10px] text-[#adb5bd] font-normal">
                          {g.memberCount || 0} members
                        </div>
                      </div>
                    </div>
                    <Users size={14} className={isEnrolled ? 'text-indigo-400 shrink-0' : 'text-[#6c757d] shrink-0'} />
                  </button>
                );
              })}
            </div>
          )}
        </div>

      </div>

      {/* Sticky Save Button at the bottom */}
      <div className="pt-4 border-t border-[#2b272a] mt-auto">
        <button
          type="submit"
          disabled={!formData.name.trim() || isSubmitting}
          className="w-full h-16 bg-[#10b981] hover:bg-emerald-400 disabled:opacity-40 text-[#0b090a] font-black text-xl rounded-xl active:scale-95 flex items-center justify-center gap-2 transition-all cursor-pointer"
        >
          <Save size={24} /> {isSubmitting ? 'Creating...' : 'Create Khata Party'}
        </button>
      </div>
    </form>
  );
}

// --- KHATA EDIT & ARCHIVE (SOFT-DELETE) MODAL ---

interface KhataEditModalProps {
  customer: Customer;
  onClose: () => void;
  onSaved: (updatedCustomer: Customer) => void;
  onDeleted: (customerId: string) => void;
  apiBase?: string;
  showToast?: (message: string, type?: 'success' | 'info' | 'error') => void;
}

function KhataEditModal({
  customer,
  onClose,
  onSaved,
  onDeleted,
  apiBase = 'http://localhost:3000',
  showToast,
}: KhataEditModalProps) {
  const [name, setName] = useState(customer.name || '');
  const [phone, setPhone] = useState(customer.phone || '');
  const [cpr, setCpr] = useState(customer.cpr || '');
  const [batchNo, setBatchNo] = useState(customer.batchNo || '');
  const [creditLimit, setCreditLimit] = useState(String(customer.creditLimit || 30.0));
  const [selectedMessGroupIds, setSelectedMessGroupIds] = useState<string[]>(() => {
    if (Array.isArray(customer.mess_ids) && customer.mess_ids.length > 0) return customer.mess_ids;
    if (Array.isArray(customer.messes) && customer.messes.length > 0) return customer.messes.map((m: any) => m.id);
    if (customer.mess_id) return [customer.mess_id];
    return [];
  });
  const [messGroupsList, setMessGroupsList] = useState<any[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Security Deposit State for Existing Customer
  const [depositAmount, setDepositAmount] = useState<string>(() => String(customer.card_deposit_amount || customer.depositAmount || 3.0));
  const [depositStatus, setDepositStatus] = useState<string>(() => String(customer.card_deposit_status || 'NONE'));
  const [isProcessingDeposit, setIsProcessingDeposit] = useState(false);
  const [showRemoveCreditDepConfirm, setShowRemoveCreditDepConfirm] = useState(false);
  const [removeDepositPin, setRemoveDepositPin] = useState('');
  const [removeDepositPinErr, setRemoveDepositPinErr] = useState('');

  const handleChargeDepositAction = async (
    action: 'CHARGE_CREDIT' | 'COLLECT_CASH' | 'REFUND' | 'REMOVE_CREDIT_DEPOSIT',
    managerPinOverride?: string
  ) => {
    const amt = parseFloat(depositAmount) || 3.0;
    if (action === 'REFUND') {
      const curBal = Number(customer.currentBalance ?? customer.balance ?? 0);
      if (curBal > 0) {
        alert(`❌ Cannot refund deposit: ${customer.name} owes BD ${curBal.toFixed(3)}. All grocery debt must be BD 0.000 first.`);
        return;
      }
      if (!confirm(`💸 Are you sure you want to refund BD ${amt.toFixed(3)} deposit in CASH to ${customer.name}?`)) return;
    } else if (action === 'CHARGE_CREDIT') {
      if (!confirm(`💳 Charge BD ${amt.toFixed(3)} card deposit to ${customer.name}'s credit tab?\n\n• Added to their outstanding debt\n• Collected automatically when customer settles credit debt`)) return;
    } else if (action === 'COLLECT_CASH') {
      if (!confirm(`💵 Collect BD ${amt.toFixed(3)} card deposit in CASH at counter from ${customer.name}?`)) return;
    } else if (action === 'REMOVE_CREDIT_DEPOSIT') {
      const cleanPin = (managerPinOverride || removeDepositPin).trim();
      if (!cleanPin) {
        setRemoveDepositPinErr('Manager PIN is required');
        return;
      }
      const auth = await verifyManagerPinAsync(cleanPin, apiBase);
      if (!auth.authorized) {
        setRemoveDepositPinErr(auth.error || 'Invalid Manager PIN');
        return;
      }
      setRemoveDepositPinErr('');
    }

    setIsProcessingDeposit(true);
    try {
      const candidates = getResilientApiCandidates();
      let ok = false;
      let errStr = '';
      const mgrHeaders = action === 'REMOVE_CREDIT_DEPOSIT'
        ? await createManagerAuthHeaders((managerPinOverride || removeDepositPin).trim())
        : {};

      for (const base of candidates) {
        try {
          const res = await fetch(`${base}/api/customers/${customer.id}/update`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-pos-client': 'store-pos',
              ...mgrHeaders
            },
            body: JSON.stringify({
              depositAction: action,
              depositAmount: amt,
              ...(action === 'REMOVE_CREDIT_DEPOSIT' ? { managerPin: (managerPinOverride || removeDepositPin).trim() } : {})
            }),
            signal: AbortSignal.timeout(4000)
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && (data.success || data.customer)) {
            ok = true;
            const updatedCust = data.customer || {
              ...customer,
              card_deposit_amount: (action === 'REFUND' || action === 'REMOVE_CREDIT_DEPOSIT') ? 0 : amt,
              card_deposit_status: action === 'CHARGE_CREDIT'
                ? 'IN_CREDIT'
                : (action === 'COLLECT_CASH' ? 'HELD' : (action === 'REMOVE_CREDIT_DEPOSIT' ? 'NONE' : 'REFUNDED'))
            };
            setDepositStatus(updatedCust.card_deposit_status);
            if (action === 'REMOVE_CREDIT_DEPOSIT') {
              setDepositAmount('0');
              setShowRemoveCreditDepConfirm(false);
              setRemoveDepositPin('');
            }
            showToast ? showToast(`✅ Deposit updated: ${action}`, 'success') : alert(`✅ Deposit updated!`);
            onSaved(updatedCust);
            break;
          } else if (data.error) {
            errStr = data.error;
          }
        } catch { }
      }

      if (!ok) {
        if (action === 'REMOVE_CREDIT_DEPOSIT') {
          setRemoveDepositPinErr(errStr || 'Unable to remove credit deposit');
        } else {
          alert(`Failed: ${errStr || 'Unable to update deposit'}`);
        }
      }
    } catch (e: any) {
      if (action === 'REMOVE_CREDIT_DEPOSIT') {
        setRemoveDepositPinErr(e.message || 'Error removing credit deposit');
      } else {
        alert(`Error updating deposit: ${e.message}`);
      }
    } finally {
      setIsProcessingDeposit(false);
    }
  };

  useEffect(() => {
    if (customer) {
      setName(customer.name || '');
      setPhone(customer.phone || '');
      setCpr(customer.cpr || '');
      setBatchNo(customer.batchNo || '');
      setCreditLimit(String(customer.creditLimit || (customer as any).credit_limit || 30.0));
      const initialMessIds = Array.isArray(customer.mess_ids) && customer.mess_ids.length > 0
        ? customer.mess_ids
        : (Array.isArray(customer.messes) && customer.messes.length > 0
          ? customer.messes.map((m: any) => m.id)
          : (customer.mess_id ? [customer.mess_id] : []));
      setSelectedMessGroupIds(initialMessIds);

      const fetchMessGroups = async () => {
        const targetBase = (apiBase && !apiBase.includes('askar-khata-pwa.vercel.app')) ? apiBase : getApiBaseUrl();
        const candidates = filterIsolatedApiCandidates([
          targetBase,
          'http://192.168.8.45:3000',
          'http://localhost:3000',
          DEFAULT_EDGE_API_URL
        ]);

        for (const base of candidates) {
          try {
            const res = await fetch(`${base}/api/nfc/mess-groups`, { signal: AbortSignal.timeout(3500) });
            if (res.ok) {
              const data = await res.json();
              const raw = data?.messGroups || data?.groups || (Array.isArray(data) ? data : []);
              if (Array.isArray(raw) && raw.length > 0) {
                setMessGroupsList(raw);
                return;
              }
            }
          } catch { }
        }
      };
      fetchMessGroups();
    }
  }, [customer, apiBase]);

  // Manager PIN modal state (PIN 9999)
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');

  const handleSave = async () => {
    if (!name.trim()) {
      alert('Please enter a valid customer name.');
      return;
    }

    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }

    setIsSaving(true);
    try {
      const payload = {
        name: name.trim(),
        phone: phone.trim() || null,
        cpr: cpr.trim() || null,
        batchNo: batchNo.trim() || null,
        creditLimit: parseFloat(creditLimit) || 30.0,
        mess_ids: selectedMessGroupIds,
        mess_id: selectedMessGroupIds[0] || null,
      };

      // Optimistic local SQLite update so customer record updates instantly
      try {
        await db.execute({
          sql: `UPDATE Customer SET name = ?, phone = ?, cpr = ?, batchNo = ?, credit_limit = ?, mess_id = ? WHERE id = ?`,
          args: [name.trim(), phone.trim() || null, cpr.trim() || null, batchNo.trim() || null, parseFloat(creditLimit) || 30.0, selectedMessGroupIds[0] || null, customer.id]
        });
        await db.execute({
          sql: `DELETE FROM MessMember WHERE customer_id = ?`,
          args: [customer.id]
        });
        for (const mId of selectedMessGroupIds) {
          await db.execute({
            sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active)
                  VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1)
                  ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1`,
            args: [`mm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`, mId, customer.id]
          });
        }
      } catch (sqlErr) {
        console.warn('Local SQLite update non-blocking:', sqlErr);
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-pos-client': 'store-pos',
        'x-pos-key': '457738d4f57ef4ccdd606b4cbf78aa7de5c5e27327ce32b53e0a5fc4bf7f9d06'
      };
      const mgrPin = getManagerPin();
      if (mgrPin) headers['x-manager-pin'] = mgrPin;

      const candidates = getResilientApiCandidates();

      let saved = false;
      let lastError = '';

      for (const base of candidates) {
        const paths = [
          `/api/customers/${customer.id}`,
          `/customers/${customer.id}`,
          `/khata/${customer.id}`,
          `/api/khata/${customer.id}`,
          `/customers/${customer.id}/update`,
          `/api/customers/${customer.id}/update`
        ];

        for (const p of paths) {
          try {
            const method = p.includes('/update') ? 'POST' : 'PUT';
            const res = await fetch(`${base}${p}`, {
              method,
              headers,
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(4000)
            });
            if (res.ok) {
              const data = await res.json();
              if (data.success || data.customer || data.id) {
                saved = true;
                break;
              }
            } else {
              const err = await res.json().catch(() => ({}));
              if (err.error || err.details || err.message) {
                lastError = err.error || err.details || err.message;
              } else if (res.status === 401 || res.status === 403) {
                lastError = 'Manager authentication required';
              }
            }
          } catch { }
        }
        if (saved) break;
      }

      if (saved) {
        const enrolledMesses = messGroupsList.filter(g => selectedMessGroupIds.includes(g.id)).map(g => ({ id: g.id, group_name: g.group_name }));
        const updatedCustomer: Customer = {
          ...customer,
          name: name.trim(),
          phone: phone.trim() || null,
          cpr: cpr.trim() || null,
          batchNo: batchNo.trim() || null,
          creditLimit: parseFloat(creditLimit) || 30.0,
          mess_ids: selectedMessGroupIds,
          mess_id: selectedMessGroupIds[0] || null,
          messes: enrolledMesses,
          messName: enrolledMesses.map(m => m.group_name).join(', ') || null,
          mess_name: enrolledMesses.map(m => m.group_name).join(', ') || null,
          hasMessGroup: selectedMessGroupIds.length > 0,
          isMultiMess: selectedMessGroupIds.length > 1,
        };
        const msg = `Customer "${name.trim()}" updated successfully.`;
        showToast ? showToast(msg, 'success') : alert(msg);
        onSaved(updatedCustomer);
        onClose();
      } else {
        alert(lastError || 'Failed to update customer details.');
      }
    } catch (e) {
      console.error(e);
      alert('Network error while saving customer details.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteClick = () => {
    // 1. First-line validation: customer cannot be deleted if they still owe money
    const bal = Number(customer.currentBalance ?? customer.balance ?? 0);
    if (bal > 0.001) {
      const err = `Cannot delete customer with an outstanding balance (BD ${bal.toFixed(3)}). Settle all dues to BD 0.000 first.`;
      showToast ? showToast(err, 'error') : alert(err);
      return;
    }

    // 2. Open Manager PIN Verification Dialog
    setPinInput('');
    setPinError('');
    setShowPinModal(true);
  };

  const handleVerifyPinAndDelete = async (pinToVerify: string) => {
    // Protected by Manager PIN (bcrypt verified via backend or offline hash)
    const auth = await verifyManagerPinAsync(pinToVerify, apiBase);
    if (!auth.authorized) {
      setPinError(auth.error || 'Unauthorized - Incorrect Manager PIN');
      return;
    }

    setIsDeleting(true);
    try {
      const candidates = getResilientApiCandidates();

      let success = false;
      let lastErrMsg = '';

      for (const url of candidates) {
        try {
          const res = await fetch(`${url}/api/customers/${customer.id}`, {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'x-manager-pin': pinToVerify,
              'x-pos-client': 'store-pos'
            },
            signal: AbortSignal.timeout(5000)
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.success) {
            success = true;
            break;
          } else if (data.error) {
            lastErrMsg = data.error;
            if (res.status === 400 || res.status === 401 || res.status === 403) break;
          }
        } catch { }

        try {
          const res2 = await fetch(`${url}/khata/${customer.id}`, {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'x-manager-pin': pinToVerify,
              'x-pos-client': 'store-pos'
            },
            signal: AbortSignal.timeout(5000)
          });
          const data2 = await res2.json().catch(() => ({}));
          if (res2.ok && data2.success) {
            success = true;
            break;
          } else if (data2.error) {
            lastErrMsg = data2.error;
            if (res2.status === 400 || res2.status === 401 || res2.status === 403) break;
          }
        } catch { }
      }

      if (success) {
        const msg = `Customer "${customer.name}" deleted successfully.`;
        showToast ? showToast(msg, 'success') : alert(msg);
        onDeleted(customer.id);
        setShowPinModal(false);
        onClose();
      } else {
        const errMsg = lastErrMsg || 'Cannot delete customer. Ensure balance is BD 0.000 and Manager PIN is correct.';
        showToast ? showToast(errMsg, 'error') : alert(errMsg);
        setPinError(errMsg);
      }
    } catch (e: any) {
      console.error(e);
      alert(`Network error while deleting customer account: ${e?.message || e}`);
    } finally {
      setIsDeleting(false);
    }
  };

  // Global Escape & Hardware Back key listeners
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[60] flex flex-col justify-start sm:justify-center items-center bg-black/85 p-2 sm:p-4 overflow-y-auto animate-in fade-in"
    >
      <div className="bg-[#0b090a] text-[#f8f9fa] rounded-[22px] shadow-2xl w-full max-w-3xl lg:max-w-4xl max-h-[96vh] sm:max-h-[92vh] overflow-hidden border border-[#2b272a] flex flex-col my-auto">
        {/* Header - Fixed & Compact */}
        <div className="bg-[#161416] px-3 sm:px-5 py-2.5 sm:py-3 border-b border-[#2b272a] flex justify-between items-center shrink-0 gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="px-2.5 py-1.5 sm:px-3 sm:py-2 bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] font-bold text-xs sm:text-sm rounded-xl active:scale-95 transition-all cursor-pointer flex items-center gap-1.5 shrink-0 border border-[#383336]"
              title="Close and return"
            >
              <ArrowLeft size={18} />
              <span>Back</span>
            </button>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-black text-[#f8f9fa] truncate">Edit Khata Customer</h2>
              <p className="text-[10px] sm:text-xs text-[#adb5bd] font-mono truncate">ID: {customer.id.slice(0, 16)}...</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving || !name.trim()}
              className="px-3.5 sm:px-4 py-1.5 sm:py-2 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] font-black text-xs sm:text-sm rounded-xl active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Save Changes"
            >
              <Save size={16} />
              <span>{isSaving ? 'Saving...' : 'Save'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 sm:p-2 bg-[#221f21] hover:bg-[#2b272a] text-[#adb5bd] hover:text-[#f8f9fa] rounded-full active:scale-95 transition-transform cursor-pointer shrink-0 border border-[#383336]"
              title="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Scrollable Form Body - 2-Column Responsive Landscape Grid */}
        <div className="p-3 sm:p-5 overflow-y-auto flex-1 overscroll-contain">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4 items-start">
            {/* LEFT COLUMN: Customer Personal & Contact Info */}
            <div className="space-y-3 bg-[#161416] p-3.5 sm:p-4 rounded-2xl border border-[#2b272a]">
              <div className="border-b border-[#2b272a] pb-2">
                <span className="text-xs font-black uppercase tracking-wider text-[#adb5bd] flex items-center gap-1.5">
                  <User size={14} className="text-emerald-400" />
                  Account Details
                </span>
              </div>

              <div>
                <label className="block text-[#ced4da] font-bold text-xs sm:text-sm mb-1">Customer Name *</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Ali Ahmed"
                  className="w-full text-base p-2.5 sm:p-3 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] font-bold transition-all"
                />
              </div>

              <div>
                <label className="block text-[#ced4da] font-bold text-xs sm:text-sm mb-1">Phone Number</label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="e.g. 39991234"
                  className="w-full text-sm sm:text-base p-2.5 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] transition-all font-mono"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[#ced4da] font-bold text-xs mb-1">CPR / ID</label>
                  <input
                    type="text"
                    value={cpr}
                    onChange={(e) => setCpr(e.target.value)}
                    placeholder="Bahrain CPR"
                    className="w-full text-xs sm:text-sm p-2 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] transition-all font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[#ced4da] font-bold text-xs mb-1">Batch / Area</label>
                  <input
                    type="text"
                    value={batchNo}
                    onChange={(e) => setBatchNo(e.target.value)}
                    placeholder="Zone / Batch"
                    className="w-full text-xs sm:text-sm p-2 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] transition-all"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[#ced4da] font-bold text-xs sm:text-sm mb-1">
                  Hard Credit Limit (BHD)
                </label>
                <input
                  type="number"
                  step="1.0"
                  value={creditLimit}
                  onChange={(e) => setCreditLimit(e.target.value)}
                  placeholder="e.g. 30.000"
                  className="w-full text-sm sm:text-base p-2 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] font-mono transition-all font-bold"
                />
                <p className="text-[10px] text-[#adb5bd] mt-1">POS freezes sales when debt exceeds limit without Manager PIN.</p>
              </div>
            </div>

            {/* RIGHT COLUMN: Financial Standing & Communal Mess */}
            <div className="space-y-3">
              {/* Balance Card */}
              <div className="bg-[#161416] p-3.5 sm:p-4 rounded-2xl border border-[#2b272a] flex justify-between items-center">
                <div>
                  <span className="text-[11px] text-[#adb5bd] font-black uppercase tracking-wider block">Current Balance</span>
                  <p className="text-[10px] text-[#6c757d] mt-0.5">
                    {Number(customer.currentBalance ?? customer.balance ?? 0) > 0
                      ? 'Must be zero balance to archive/delete'
                      : 'Zero balance: eligible for archive'}
                  </p>
                </div>
                <div className={`text-xl sm:text-2xl font-black ${Number(customer.currentBalance ?? customer.balance ?? 0) > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                  BD {Number(customer.currentBalance ?? customer.balance ?? 0).toFixed(3)}
                </div>
              </div>

              {/* Communal Mess Accounts Membership */}
              <div className="bg-[#161416] p-3.5 sm:p-4 rounded-2xl border border-[#2b272a] space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-[#f8f9fa] font-bold text-xs sm:text-sm flex items-center gap-1.5">
                    <Users size={14} className="text-indigo-400" />
                    Communal Mess / Camp Accounts
                  </label>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/35">
                    {selectedMessGroupIds.length} enrolled
                  </span>
                </div>
                <p className="text-[10px] text-[#adb5bd]">
                  Select communal mess rooms this customer belongs to:
                </p>

                {messGroupsList.length === 0 ? (
                  <p className="text-xs text-[#6c757d] italic py-2">No mess groups available.</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto p-1 border border-[#2b272a] rounded-xl bg-[#0b090a] overscroll-contain">
                    {messGroupsList.map((g) => {
                      const isEnrolled = selectedMessGroupIds.includes(g.id);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => {
                            setSelectedMessGroupIds((prev) =>
                              isEnrolled ? prev.filter((id) => id !== g.id) : [...prev, g.id]
                            );
                          }}
                          className={`p-2 rounded-xl border text-left transition flex items-center justify-between gap-1.5 cursor-pointer ${isEnrolled
                            ? 'bg-[#4f46e5]/20 border-[#4f46e5] text-[#f8f9fa] font-bold'
                            : 'bg-[#161416] border-[#2b272a] text-[#ced4da] hover:bg-[#221f21] font-medium'
                            }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <div
                              className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 border ${isEnrolled
                                ? 'bg-[#4f46e5] border-[#4f46e5] text-white'
                                : 'border-[#383336] bg-[#0b090a]'
                                }`}
                            >
                              {isEnrolled && <Check size={12} strokeWidth={3} />}
                            </div>
                            <div className="truncate">
                              <div className="text-xs truncate text-[#f8f9fa]">{g.group_name}</div>
                              <div className="text-[9px] text-[#adb5bd] font-normal">
                                {g.memberCount || 0} members
                              </div>
                            </div>
                          </div>
                          <Users size={12} className={isEnrolled ? 'text-indigo-400 shrink-0' : 'text-[#6c757d] shrink-0'} />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* NFC Card info if exists */}
              {customer.cardUid && (
                <div className="bg-[#161416] p-2.5 rounded-xl border border-[#2b272a] flex items-center justify-between text-xs">
                  <span className="text-[#adb5bd] font-medium">Bound NFC Card:</span>
                  <span className="font-mono font-bold text-emerald-300 bg-emerald-500/15 px-2 py-0.5 rounded border border-emerald-500/35">
                    💳 {customer.cardUid}
                  </span>
                </div>
              )}

              {/* Security Deposit Management for Existing Customer */}
              <div className="bg-[#161416] p-3.5 sm:p-4 rounded-2xl border border-[#2b272a] space-y-3">
                <div className="flex items-center justify-between border-b border-[#2b272a] pb-2">
                  <label className="block text-[#f8f9fa] font-bold text-xs sm:text-sm flex items-center gap-1.5">
                    <ShieldCheck size={16} className="text-emerald-400" />
                    <span>Security Deposit Management</span>
                  </label>
                  {depositStatus === 'IN_CREDIT' || depositStatus === 'DEFERRED_CREDIT' || depositStatus === 'DEFERRED_PAYDAY' || (parseFloat(depositAmount) > 0 && depositStatus !== 'HELD' && depositStatus !== 'REFUNDED' && depositStatus !== 'NONE') ? (
                    <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-300 border border-rose-500/35">
                      IN CREDIT (DUE)
                    </span>
                  ) : depositStatus === 'HELD' ? (
                    <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                      HELD IN TRUST
                    </span>
                  ) : (
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-[#221f21] text-[#adb5bd] border border-[#383336]">
                      NO DEPOSIT
                    </span>
                  )}
                </div>

                <div>
                  <label className="block text-[#ced4da] font-bold text-xs mb-1">Deposit Amount (BHD)</label>
                  <input
                    type="number"
                    step="0.5"
                    value={depositAmount}
                    onChange={(e) => setDepositAmount(e.target.value)}
                    disabled={isProcessingDeposit}
                    className="w-full text-sm p-2 bg-[#0b090a] text-[#f8f9fa] border border-[#383336] rounded-xl outline-none focus:border-[#10b981] font-mono font-bold"
                  />
                  <p className="text-[10px] text-[#adb5bd] mt-1">Standard physical NFC card deposit is BD 3.000.</p>
                </div>

                {/* Action Buttons */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isProcessingDeposit || depositStatus === 'HELD'}
                    onClick={() => handleChargeDepositAction('CHARGE_CREDIT')}
                    className={`p-2.5 rounded-xl border text-xs font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition active:scale-95 ${depositStatus === 'IN_CREDIT'
                      ? 'bg-[#4f46e5]/20 border-[#4f46e5] text-[#f8f9fa] font-black'
                      : 'bg-[#221f21] hover:bg-[#2b272a] border-[#383336] text-[#ced4da]'
                      }`}
                    title="Charge deposit to customer credit tab. Collected when customer pays credit debt."
                  >
                    <div className="flex items-center gap-1">
                      <CreditCard size={14} className="text-indigo-400" />
                      <span>+ Charge to Credit</span>
                    </div>
                    <span className="text-[9px] text-[#adb5bd] font-normal">Collect with tab payment</span>
                  </button>

                  <button
                    type="button"
                    disabled={isProcessingDeposit || depositStatus === 'HELD'}
                    onClick={() => handleChargeDepositAction('COLLECT_CASH')}
                    className="p-2.5 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition active:scale-95"
                    title="Collect deposit in cash now at counter"
                  >
                    <div className="flex items-center gap-1">
                      <ShieldCheck size={14} className="text-emerald-400" />
                      <span>💵 Collect in Cash</span>
                    </div>
                    <span className="text-[9px] text-emerald-300/80 font-normal">Paid upfront at till</span>
                  </button>
                </div>

                {depositStatus === 'HELD' && (
                  <button
                    type="button"
                    disabled={isProcessingDeposit || Number(customer.currentBalance ?? customer.balance ?? 0) > 0}
                    onClick={() => handleChargeDepositAction('REFUND')}
                    className={`w-full p-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1.5 transition ${Number(customer.currentBalance ?? customer.balance ?? 0) > 0
                      ? 'bg-[#221f21] text-[#6c757d] border-[#2b272a] cursor-not-allowed'
                      : 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border-rose-500/35 cursor-pointer active:scale-95'
                      }`}
                    title={Number(customer.currentBalance ?? customer.balance ?? 0) > 0 ? 'Debt must be 0 to refund deposit' : 'Refund deposit upon card return'}
                  >
                    <span>Refund Deposit in Cash</span>
                    {Number(customer.currentBalance ?? customer.balance ?? 0) > 0 && (
                      <span className="text-[9px] text-[#adb5bd] font-normal">(Blocked: owes debt)</span>
                    )}
                  </button>
                )}

                {(depositStatus === 'IN_CREDIT' || depositStatus === 'DEFERRED_CREDIT' || depositStatus === 'DEFERRED_PAYDAY') && (
                  <div className="pt-1 space-y-2">
                    {!showRemoveCreditDepConfirm ? (
                      <button
                        type="button"
                        disabled={isProcessingDeposit}
                        onClick={() => {
                          setRemoveDepositPin('');
                          setRemoveDepositPinErr('');
                          setShowRemoveCreditDepConfirm(true);
                        }}
                        className="w-full p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer active:scale-95"
                        title="Remove deferred credit deposit and reset customer to No Deposit (NONE)"
                      >
                        <span>↩ Remove Credit Deposit (Reset to No Deposit)</span>
                      </button>
                    ) : (
                      <div className="p-3 rounded-xl bg-[#0b090a] border border-amber-500/50 space-y-2">
                        <div className="text-[11px] font-bold text-amber-300">
                          Manager PIN required to waive BD {(parseFloat(depositAmount) || 3.0).toFixed(3)} credit deposit &amp; reset to NONE:
                        </div>
                        <div className="flex gap-2">
                          <input
                            type="password"
                            inputMode="numeric"
                            data-prevent-scanner="true"
                            value={removeDepositPin}
                            onChange={(e) => {
                              setRemoveDepositPin(e.target.value);
                              setRemoveDepositPinErr('');
                            }}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleChargeDepositAction('REMOVE_CREDIT_DEPOSIT');
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                setShowRemoveCreditDepConfirm(false);
                              }
                            }}
                            placeholder="Manager PIN..."
                            className="flex-1 px-3 py-1.5 bg-[#161416] text-[#f8f9fa] placeholder:text-[#6c757d] border border-[#383336] rounded-lg text-xs font-mono outline-none focus:border-amber-400"
                          />
                          <button
                            type="button"
                            disabled={isProcessingDeposit}
                            onClick={() => handleChargeDepositAction('REMOVE_CREDIT_DEPOSIT')}
                            className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-black rounded-lg text-xs cursor-pointer transition disabled:opacity-50"
                          >
                            {isProcessingDeposit ? 'Saving...' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            disabled={isProcessingDeposit}
                            onClick={() => {
                              setShowRemoveCreditDepConfirm(false);
                              setRemoveDepositPin('');
                              setRemoveDepositPinErr('');
                            }}
                            className="px-2.5 py-1.5 bg-[#221f21] hover:bg-[#2b272a] text-[#ced4da] font-bold rounded-lg text-xs cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                        {removeDepositPinErr && (
                          <div className="text-[11px] font-bold text-rose-400">❌ {removeDepositPinErr}</div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Action Footer */}
        <div className="p-2.5 sm:p-3 bg-[#161416] border-t border-[#2b272a] flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 min-h-[44px] sm:min-h-[48px] bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] font-bold text-xs sm:text-sm rounded-xl active:scale-95 transition-all border border-[#383336] flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft size={16} />
            <span>Cancel</span>
          </button>
          <button
            type="button"
            onClick={handleDeleteClick}
            disabled={isDeleting}
            className="flex-1 min-h-[44px] sm:min-h-[48px] bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-300 font-black text-xs sm:text-sm rounded-xl active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Trash2 size={16} />
            <span>{isDeleting ? 'Archiving...' : 'Delete'}</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving || !name.trim()}
            className="flex-[2] min-h-[44px] sm:min-h-[48px] bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] font-black text-sm sm:text-base rounded-xl active:scale-95 transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Save size={18} />
            <span>{isSaving ? 'Saving...' : 'Save Changes'}</span>
          </button>
        </div>

        {/* Manager PIN Modal (9999) */}
        {showPinModal && (
          <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-2 sm:p-4 animate-in fade-in">
            <div className="bg-[#0b090a] text-[#f8f9fa] rounded-3xl p-5 sm:p-6 shadow-2xl w-full max-w-sm text-center border border-[#2b272a] max-h-[95dvh] overflow-y-auto">
              <div className="w-14 h-14 bg-rose-500/15 text-rose-400 border border-rose-500/35 rounded-full flex items-center justify-center mx-auto mb-2.5">
                <ShieldAlert size={28} />
              </div>
              <h4 className="text-xl sm:text-2xl font-black text-[#f8f9fa]">Manager Authorization</h4>
              <p className="text-xs text-[#adb5bd] mt-1 mb-3 leading-relaxed">
                Enter Manager PIN to authorize soft-deletion of account <strong className="text-[#f8f9fa]">{customer.name}</strong>.
              </p>

              {/* Masked PIN Display */}
              <div className="bg-[#161416] border border-[#383336] rounded-2xl py-2.5 px-4 mb-2.5">
                <div className="text-2xl sm:text-3xl font-mono tracking-widest text-[#f8f9fa] font-black min-h-[32px] flex items-center justify-center">
                  {pinInput ? '•'.repeat(pinInput.length) : <span className="text-[#6c757d] text-base tracking-normal">Enter 4-Digit PIN</span>}
                </div>
              </div>

              {pinError && (
                <div className="text-rose-300 text-xs sm:text-sm font-bold mb-2.5 bg-rose-500/15 py-1.5 px-3 rounded-lg border border-rose-500/35">
                  {pinError}
                </div>
              )}

              {/* SUNMI Touch Numpad (Massive Touch Targets) */}
              <div className="grid grid-cols-3 gap-2 mb-3">
                {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      setPinError('');
                      if (k === 'C') {
                        setPinInput('');
                      } else if (k === '⌫') {
                        setPinInput((prev) => prev.slice(0, -1));
                      } else {
                        if (pinInput.length < 4) {
                          const next = pinInput + k;
                          setPinInput(next);
                          if (next.length === 4) {
                            handleVerifyPinAndDelete(next);
                          }
                        }
                      }
                    }}
                    className="h-12 sm:h-14 bg-[#161416] hover:bg-[#221f21] text-[#f8f9fa] font-black text-xl rounded-xl active:scale-90 transition-transform cursor-pointer border border-[#2b272a]"
                  >
                    {k}
                  </button>
                ))}
              </div>

              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setShowPinModal(false)}
                  className="flex-1 py-3 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] font-bold rounded-xl active:scale-95 transition-all cursor-pointer text-sm sm:text-base min-h-[48px]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleVerifyPinAndDelete(pinInput)}
                  className="flex-1 py-3 bg-rose-600 hover:bg-rose-500 text-white font-bold rounded-xl active:scale-95 transition-all cursor-pointer text-sm sm:text-base min-h-[48px]"
                >
                  Confirm Delete
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


