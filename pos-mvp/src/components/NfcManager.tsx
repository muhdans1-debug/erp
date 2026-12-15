import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  CreditCard, Users, User, Search, RefreshCw, CheckCircle, AlertCircle,
  Trash2, Copy, Check, ArrowUpDown, Plus, X, Radio,
  ExternalLink, Banknote, FileText, BookOpen
} from 'lucide-react';
import { getApiBaseUrl, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';
import { getManagerPin } from '../utils/authUtils';
import { AddCustomerBookBalanceModal } from './AddCustomerBookBalanceModal';

interface NfcCardItem {
  tag_id: string;
  card_type: 'PERSONAL' | 'MESS' | 'DUAL';
  customer_id?: string;
  mess_id?: string;
  mess_ids?: string[];
  messes?: any[];
  group_name?: string | null;
  name: string;
  balance: number;
  personalBalance?: number;
  messBalance?: number;
  cpr?: string | null;
  phone?: string | null;
  batchNo?: string | null;
  memberCount?: number;
  members?: any[];
  createdAt?: string | null;
}

interface NfcManagerProps {
  apiBase?: string;
  initialTab?: 'CARDS' | 'MESS_GROUPS';
  onOpenCustomerStatement?: (customer: any) => void;
  onNavigateToKhata?: () => void;
  onSelectCustomerForCart?: (customerOrMess: any) => void;
}

export default function NfcManager({
  apiBase = getApiBaseUrl(),
  initialTab = 'CARDS',
  onOpenCustomerStatement,
  onNavigateToKhata,
  onSelectCustomerForCart
}: NfcManagerProps) {
  // Navigation Tab
  const [activeTab, setActiveTab] = useState<'CARDS' | 'MESS_GROUPS'>(initialTab);

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  // Standard POS Authorization Headers
  const getHeaders = (hasBody = false) => {
    const pin = getManagerPin();
    const headers: Record<string, string> = {
      'x-pos-client': 'store-pos'
    };
    if (pin) headers['x-manager-pin'] = pin;
    if (hasBody) headers['Content-Type'] = 'application/json';
    return headers;
  };

  // State
  const [cards, setCards] = useState<NfcCardItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({
    totalCards: 0,
    personalCards: 0,
    messCards: 0,
    dualCards: 0,
    totalOutstanding: 0
  });

  // Search & Filtering
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'PERSONAL' | 'MESS' | 'DUAL' | 'DEBTORS'>('ALL');
  const [sortOption, setSortOption] = useState<'highest' | 'lowest' | 'alpha_asc' | 'alpha_desc' | 'uid' | 'recent'>('highest');

  // Live Scanned Card Spotlight (from Sunmi Hardware Bridge)
  const [activeScannedCard, setActiveScannedCard] = useState<any | null>(null);
  const [isUnregisteredTap, setIsUnregisteredTap] = useState(false);
  const [isBridgeConnected, setIsBridgeConnected] = useState(false);
  const [recentScansLog, setRecentScansLog] = useState<{ id: string; tag_id: string; timestamp: string; partyName?: string; isNew: boolean }[]>([]);
  const lastProcessedTimeRef = useRef<number>(0);
  const lastProcessedUidRef = useRef<{ tag: string; time: number }>({ tag: '', time: 0 });

  // On-Demand Remote Scan Controls (5-Minute Inactivity Auto-Off)
  const [scanStatus, setScanStatus] = useState<'IDLE' | 'WAITING' | 'PROCESSING'>('IDLE');
  const scanStatusRef = useRef<'IDLE' | 'WAITING' | 'PROCESSING'>('IDLE');
  const scanTimeoutRef = useRef<any>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    scanStatusRef.current = scanStatus;
  }, [scanStatus]);

  const triggerRemoteScan = () => {
    setScanStatus('WAITING');
    setActiveScannedCard(null);
    setIsUnregisteredTap(false);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'REQUEST_MANAGER_SCAN' }));
    }

    if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
    scanTimeoutRef.current = setTimeout(() => {
      setScanStatus((curr) => (curr === 'WAITING' ? 'IDLE' : curr));
    }, 5 * 60 * 1000);
  };

  const cancelRemoteScan = () => {
    setScanStatus('IDLE');
    if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'MANAGER_SCAN_COMPLETE' }));
    }
  };

  // Manual Simulator / Tester
  const [simulatedTagInput, setSimulatedTagInput] = useState('');

  // Quick Assignment Modal / Inline Form State
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [assignTagId, setAssignTagId] = useState('');
  const [assignType, setAssignType] = useState<'PERSONAL' | 'MESS'>('PERSONAL');
  const [customersList, setCustomersList] = useState<any[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [personalMessGroupId, setPersonalMessGroupId] = useState('');
  const [selectedMessGroupIds, setSelectedMessGroupIds] = useState<string[]>([]);
  const [messGroupsList, setMessGroupsList] = useState<any[]>([]);
  const [selectedMessGroupId, setSelectedMessGroupId] = useState('');
  const [newMessGroupName, setNewMessGroupName] = useState('');
  const [messMemberIds, setMessMemberIds] = useState<string[]>([]);
  const [assignMemberSearch, setAssignMemberSearch] = useState('');

  // Mess Group Roster Management State
  const [showMessRosterModal, setShowMessRosterModal] = useState(false);
  const [selectedMessGroupForEdit, setSelectedMessGroupForEdit] = useState<any | null>(null);
  const [editGroupName, setEditGroupName] = useState('');
  const [editGroupTagId, setEditGroupTagId] = useState('');
  const [editGroupMembers, setEditGroupMembers] = useState<string[]>([]);
  const [editGroupPreviousBalance, setEditGroupPreviousBalance] = useState('');
  const [editGroupDescription, setEditGroupDescription] = useState('');
  const [memberSearchQuery, setMemberSearchQuery] = useState('');

  // Quick Create Customer on-the-fly
  const [showQuickCreateCustomer, setShowQuickCreateCustomer] = useState(false);
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [newCustCpr, setNewCustCpr] = useState('');
  const [newCustBatch, setNewCustBatch] = useState('');
  const [bookBalanceCustomer, setBookBalanceCustomer] = useState<any | null>(null);

  // Action status
  const [actionLoading, setActionLoading] = useState(false);
  const [notificationMsg, setNotificationMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [copiedTagId, setCopiedTagId] = useState<string | null>(null);

  const showNotification = (type: 'success' | 'error', text: string) => {
    setNotificationMsg({ type, text });
    setTimeout(() => setNotificationMsg(null), 3500);
  };

  // Resilient Multi-Candidate API Fetch Helper (prioritizes working Cloudflare Edge 24/7)
  const resilientApiFetch = useCallback(async (path: string, options: RequestInit = {}): Promise<Response> => {
    const candidates = [
      apiBase,
      DEFAULT_EDGE_API_URL,
      getApiBaseUrl(),
      'https://askar-edge-api.layali-askar-pos.workers.dev'
    ].filter((val, idx, arr): val is string => Boolean(val && val.trim()) && arr.indexOf(val) === idx);

    for (const base of candidates) {
      const cleanBase = base.trim().replace(/\/$/, '');
      const cleanPath = path.startsWith('/') ? path : `/${path}`;
      const url = `${cleanBase}${cleanPath}`;
      try {
        const isLocal = cleanBase.includes('192.168.') || cleanBase.includes('10.') || cleanBase.includes('localhost') || cleanBase.includes('127.0.0.1');
        const timeoutMs = isLocal ? 1500 : 4000;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch(url, {
          ...options,
          signal: options.signal || controller.signal
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 409) return res;
      } catch { }
    }
    const primaryUrl = `${(apiBase || DEFAULT_EDGE_API_URL).replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
    return fetch(primaryUrl, options);
  }, [apiBase]);

  // 1. Fetch Enrolled Cards & Metadata
  const loadCardsData = useCallback(async () => {
    try {
      setLoading(true);
      const res = await resilientApiFetch(`/api/nfc/cards?t=${Date.now()}`, {
        headers: getHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.success && Array.isArray(data.cards)) {
          setCards(data.cards);
          if (data.stats) {
            const accurateMessCards = data.cards.filter((c: any) => c.card_type === 'MESS' || c.card_type === 'DUAL' || Boolean(c.mess_id)).length;
            setStats({
              ...data.stats,
              messCards: Math.max(data.stats.messCards || 0, accurateMessCards)
            });
          }
        }
      }
    } catch (err: any) {
      console.warn('Failed to fetch cards:', err);
    } finally {
      setLoading(false);
    }
  }, [resilientApiFetch]);

  // 2. Fetch Customer Directory for Assignment
  const loadCustomers = useCallback(async () => {
    try {
      const res = await resilientApiFetch('/khata/ledger?sort=alpha', {
        headers: getHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) setCustomersList(data);
        else if (data?.customers) setCustomersList(data.customers);
      }
    } catch { }
  }, [resilientApiFetch]);

  // 3. Fetch Mess Groups
  const loadMessGroups = useCallback(async () => {
    try {
      const res = await resilientApiFetch('/api/nfc/mess-groups', {
        headers: getHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        const rawGroups = data?.messGroups || data?.groups || (Array.isArray(data) ? data : []);
        const normalized = rawGroups.map((g: any) => ({
          ...g,
          group_name: g.group_name || g.name || 'Unnamed Mess Group',
          assignedCard: g.assignedCard || g.cardTag || g.tag_id || null,
          cardTag: g.cardTag || g.assignedCard || g.tag_id || null,
          members: Array.isArray(g.members) ? g.members : [],
          memberCount: g.memberCount ?? (Array.isArray(g.members) ? g.members.length : 0),
          totalBalance: Number(g.totalBalance ?? g.balance ?? 0)
        }));
        setMessGroupsList(normalized);
      }
    } catch (err: any) {
      console.warn('Failed to fetch mess groups:', err);
    }
  }, [resilientApiFetch]);

  // Unified Refresh All
  const handleRefreshAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([loadCardsData(), loadCustomers(), loadMessGroups()]);
      showNotification('success', 'NFC Directory & Mess Groups refreshed!');
    } catch {
      showNotification('error', 'Failed to refresh directory');
    } finally {
      setLoading(false);
    }
  }, [loadCardsData, loadCustomers, loadMessGroups]);

  useEffect(() => {
    loadCardsData();
    loadCustomers();
    loadMessGroups();
  }, [loadCardsData, loadCustomers, loadMessGroups]);

  const handleHardwareTap = useCallback(async (tagId: string, preloadedCustomer?: any) => {
    const cleanId = (tagId || '').trim().toUpperCase();
    if (!cleanId) return;

    const now = Date.now();
    if (lastProcessedUidRef.current.tag === cleanId && (now - lastProcessedUidRef.current.time < 2500)) {
      return;
    }
    lastProcessedUidRef.current = { tag: cleanId, time: now };

    console.log(`📡 [NFC Manager Hub] Sunmi Hardware NFC Tap Received: ${cleanId}`);

    if (preloadedCustomer) {
      const resolvedType = preloadedCustomer.card_type || (preloadedCustomer.isMess ? 'MESS' : (preloadedCustomer.mess_id ? 'DUAL' : 'PERSONAL'));
      setActiveScannedCard({
        tag_id: cleanId,
        card_type: resolvedType,
        ...preloadedCustomer
      });
      setIsUnregisteredTap(false);
      setRecentScansLog(prev => [
        { id: String(Date.now()), tag_id: cleanId, timestamp: new Date().toLocaleTimeString(), partyName: preloadedCustomer.name, isNew: false },
        ...prev.slice(0, 9)
      ]);
      return;
    }

    // Lookup details
    try {
      const res = await resilientApiFetch(`/api/customers/nfc/${encodeURIComponent(cleanId)}`, {
        headers: getHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.customer) {
          const resolvedType = data.customer.card_type || (data.customer.isMess ? 'MESS' : (data.customer.mess_id ? 'DUAL' : 'PERSONAL'));
          setActiveScannedCard({
            tag_id: cleanId,
            card_type: resolvedType,
            ...data.customer
          });
          setIsUnregisteredTap(false);

          setRecentScansLog(prev => [
            { id: String(Date.now()), tag_id: cleanId, timestamp: new Date().toLocaleTimeString(), partyName: data.customer.name, isNew: false },
            ...prev.slice(0, 9)
          ]);
          return;
        }
      }
    } catch { }

    // Check if it's already in loaded cards list
    const matched = cards.find(c => c.tag_id.toUpperCase() === cleanId || c.tag_id.replace(/:/g, '').toUpperCase() === cleanId.replace(/:/g, ''));
    if (matched) {
      setActiveScannedCard(matched);
      setIsUnregisteredTap(false);
      setRecentScansLog(prev => [
        { id: String(Date.now()), tag_id: cleanId, timestamp: new Date().toLocaleTimeString(), partyName: matched.name, isNew: false },
        ...prev.slice(0, 9)
      ]);
      return;
    }

    // If unresolved, trigger Unregistered Spotlight
    setActiveScannedCard({ tag_id: cleanId });
    setIsUnregisteredTap(true);
    setAssignTagId(cleanId);
    setRecentScansLog(prev => [
      { id: String(Date.now()), tag_id: cleanId, timestamp: new Date().toLocaleTimeString(), partyName: 'Unregistered Card', isNew: true },
      ...prev.slice(0, 9)
    ]);
  }, [cards, resilientApiFetch]);

  // 4. WebSocket & HTTP Bridge Listener for Sunmi Hardware NFC Taps
  useEffect(() => {
    let unmounted = false;
    let ws: WebSocket | null = null;

    const connectWebSocket = () => {
      if (unmounted) return;
      try {
        let bridgeHost = '127.0.0.1';
        if (apiBase && !apiBase.includes('localhost') && !apiBase.includes('127.0.0.1')) {
          try {
            const u = new URL(apiBase.startsWith('http') ? apiBase : `http://${apiBase}`);
            if (u.hostname) bridgeHost = u.hostname;
          } catch { }
        } else if (window.location.hostname && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
          bridgeHost = window.location.hostname;
        }
        ws = new WebSocket(`ws://${bridgeHost}:3000/ws`);
        ws.onopen = () => {
          setIsBridgeConnected(true);
          wsRef.current = ws;
        };
        ws.onmessage = async (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'MANAGER_SCAN_RESULT' || data.type === 'NFC_SCANNED' || data.type === 'UNKNOWN_NFC_SCANNED') {
              const tag = data.payload?.tag_id || data.payload?.id;
              if (tag) {
                lastProcessedTimeRef.current = Date.now();
                await handleHardwareTap(tag, data.payload?.customer);
                // CRUCIAL: ONLY send MANAGER_SCAN_COMPLETE if this was an explicitly commanded manager scan!
                // Routine cashier counter taps (NFC_SCANNED) must NEVER trigger hardware shutdown!
                if (data.type === 'MANAGER_SCAN_RESULT') {
                  setScanStatus('IDLE');
                  if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'MANAGER_SCAN_COMPLETE' }));
                  }
                }
              }
            }
          } catch (err) {
            console.warn('WS message parse error:', err);
          }
        };
        ws.onerror = () => {
          setIsBridgeConnected(false);
          ws?.close();
        };
        ws.onclose = () => {
          setIsBridgeConnected(false);
          wsRef.current = null;
          if (!unmounted) setTimeout(connectWebSocket, 3000);
        };
      } catch {
        setIsBridgeConnected(false);
      }
    };

    // Direct Sunmi Antenna Scan Event Listener
    const handleSunmiDirectScan = (e: any) => {
      const tag = e?.detail?.tag_id || e?.detail?.nfcId || (typeof e?.detail === 'string' ? e.detail : '');
      if (tag) {
        lastProcessedTimeRef.current = Date.now();
        handleHardwareTap(tag, e?.detail?.customer);
      }
    };
    window.addEventListener('sunmi-nfc-scan', handleSunmiDirectScan);

    connectWebSocket();

    return () => {
      unmounted = true;
      window.removeEventListener('sunmi-nfc-scan', handleSunmiDirectScan);
      ws?.close();
      wsRef.current = null;
    };
  }, [apiBase, cards, resilientApiFetch]);

  // Cloud Edge Poller: ONLY active on laptops/desktops when scanStatus is WAITING
  useEffect(() => {
    const isNative = Boolean((window as any).Capacitor?.isNativePlatform?.());
    if (isNative || scanStatus !== 'WAITING') return;

    let active = true;
    const pollRelay = async () => {
      if (!active || (typeof document !== 'undefined' && document.hidden)) return;
      try {
        const res = await resilientApiFetch('/api/nfc/latest', {
          headers: getHeaders(),
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok && active) {
          const data = await res.json();
          const tag = data?.tag_id || data?.tagId || data?.latest?.tag_id || data?.latest?.tagId;
          const ts = Number(data?.timestamp || data?.latest?.timestamp || 0);
          const cust = data?.customer || data?.latest?.customer;
          if (tag && ts > lastProcessedTimeRef.current) {
            lastProcessedTimeRef.current = ts;
            setScanStatus('IDLE');
            await handleHardwareTap(tag, cust);

            // Clear after consuming
            resilientApiFetch('/api/nfc/latest/clear', {
              method: 'POST',
              headers: getHeaders(true)
            }).catch(() => { });
          }
        }
      } catch { }
    };

    pollRelay();
    const interval = setInterval(pollRelay, 4000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [scanStatus, resilientApiFetch, handleHardwareTap]);

  // Handle Manual Simulator
  const handleSimulateTap = () => {
    if (!simulatedTagInput.trim()) return;
    const clean = simulatedTagInput.trim().toUpperCase();
    resilientApiFetch('/api/nfc/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' },
      body: JSON.stringify({ tag_id: clean, terminalId: 'Laptop Simulator' })
    }).catch(() => { });
    setSimulatedTagInput('');
  };

  // Copy Tag to Clipboard
  const handleCopyTag = (uid: string) => {
    navigator.clipboard?.writeText(uid);
    setCopiedTagId(uid);
    setTimeout(() => setCopiedTagId(null), 1800);
  };

  // Submit Card Assignment
  const handleSaveAssignment = async () => {
    const cleanTag = assignTagId.trim().toUpperCase();
    if (!cleanTag) {
      showNotification('error', 'Please enter a valid NFC Tag ID.');
      return;
    }

    setActionLoading(true);
    try {
      if (assignType === 'PERSONAL') {
        let finalCustomerId = selectedCustomerId;

        // If creating customer on-the-fly
        if (showQuickCreateCustomer) {
          if (!newCustName.trim()) {
            showNotification('error', 'Customer name is required.');
            setActionLoading(false);
            return;
          }

          const createRes = await resilientApiFetch('/api/customers', {
            method: 'POST',
            headers: getHeaders(true),
            body: JSON.stringify({
              name: newCustName.trim(),
              phone: newCustPhone.trim() || null,
              cpr: newCustCpr.trim() || null,
              batchNo: newCustBatch.trim() || null,
              creditLimit: 30.0,
              mess_ids: selectedMessGroupIds,
              mess_id: selectedMessGroupIds[0] || personalMessGroupId || null
            })
          });

          const createData = await createRes.json();
          if (!createData?.success || !createData?.customer?.id) {
            showNotification('error', createData?.error || 'Failed to create new customer');
            setActionLoading(false);
            return;
          }
          finalCustomerId = createData.customer.id;
        }

        if (!finalCustomerId) {
          showNotification('error', 'Please select or create a customer to link.');
          setActionLoading(false);
          return;
        }

        const assignRes = await resilientApiFetch('/api/nfc/assign', {
          method: 'POST',
          headers: getHeaders(true),
          body: JSON.stringify({
            tag_id: cleanTag,
            card_type: 'PERSONAL',
            customer_id: finalCustomerId,
            mess_ids: selectedMessGroupIds,
            mess_id: selectedMessGroupIds[0] || personalMessGroupId || null
          })
        });

        const assignData = await assignRes.json();
        if (assignData?.success) {
          showNotification('success', `Card ${cleanTag} linked successfully to customer!`);
          setShowAssignModal(false);
          setActiveScannedCard(null);
          setIsUnregisteredTap(false);
          resetAssignmentForm();
          loadCardsData();
          loadCustomers();
          loadMessGroups();
        } else {
          showNotification('error', assignData?.error || 'Failed to assign card');
        }
      } else {
        // MESS Group Assignment
        if (!selectedMessGroupId && !newMessGroupName.trim()) {
          showNotification('error', 'Select an existing Mess Group or enter a new group name.');
          setActionLoading(false);
          return;
        }

        const assignRes = await resilientApiFetch('/api/nfc/assign', {
          method: 'POST',
          headers: getHeaders(true),
          body: JSON.stringify({
            tag_id: cleanTag,
            card_type: 'MESS',
            mess_id: selectedMessGroupId || null,
            mess_name: newMessGroupName.trim() || null,
            member_ids: messMemberIds
          })
        });

        const assignData = await assignRes.json();
        if (assignData?.success) {
          showNotification('success', `Mess Card ${cleanTag} activated successfully!`);
          setShowAssignModal(false);
          setActiveScannedCard(null);
          setIsUnregisteredTap(false);
          resetAssignmentForm();
          loadCardsData();
          loadMessGroups();
        } else {
          showNotification('error', assignData?.error || 'Failed to assign mess card');
        }
      }
    } catch (err: any) {
      showNotification('error', err.message || 'Error assigning card');
    } finally {
      setActionLoading(false);
    }
  };

  // Open Mess Roster Modal
  const handleOpenMessRosterModal = (group?: any) => {
    if (!group || group.id === 'new') {
      setSelectedMessGroupForEdit({ id: 'new', group_name: '', assignedCard: '', members: [] });
      setEditGroupName('');
      setEditGroupTagId('');
      setEditGroupMembers([]);
      setEditGroupPreviousBalance('');
      setEditGroupDescription('');
    } else {
      setSelectedMessGroupForEdit(group);
      setEditGroupName(group.group_name || '');
      setEditGroupTagId(group.assignedCard || group.cardTag || '');
      setEditGroupMembers(Array.isArray(group.members) ? group.members.map((m: any) => m.id) : []);
      setEditGroupPreviousBalance('');
      setEditGroupDescription('');
    }
    setMemberSearchQuery('');
    setShowMessRosterModal(true);
  };

  // Save updated Mess Roster (or create new group)
  const handleSaveMessRoster = async () => {
    if (!selectedMessGroupForEdit) return;
    if (!editGroupName.trim()) {
      showNotification('error', 'Group name is required.');
      return;
    }
    const isNew = selectedMessGroupForEdit.id === 'new';
    const cleanPrevBalance = editGroupPreviousBalance ? parseFloat(editGroupPreviousBalance) : 0;
    if (cleanPrevBalance > 0 && editGroupMembers.length === 0) {
      showNotification('error', 'Please select at least one room member to allocate the previous book balance.');
      return;
    }

    setActionLoading(true);
    try {
      const path = isNew
        ? '/api/nfc/mess-groups'
        : `/api/nfc/mess-groups/${selectedMessGroupForEdit.id}`;
      const method = isNew ? 'POST' : 'PUT';

      const payload: any = {
        group_name: editGroupName.trim(),
        member_ids: editGroupMembers,
        tag_id: editGroupTagId.trim() || null
      };

      if (isNew && cleanPrevBalance > 0) {
        payload.previousBalance = cleanPrevBalance;
        if (editGroupDescription.trim()) {
          payload.description = editGroupDescription.trim();
        }
      }

      const res = await resilientApiFetch(path, {
        method,
        headers: getHeaders(true),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data?.success) {
        if (!isNew && cleanPrevBalance > 0) {
          const balRes = await resilientApiFetch(`/api/nfc/mess-groups/${selectedMessGroupForEdit.id}/balance`, {
            method: 'POST',
            headers: getHeaders(true),
            body: JSON.stringify({
              previousBalance: cleanPrevBalance,
              description: editGroupDescription.trim() || undefined,
              member_ids: editGroupMembers
            })
          });
          const balData = await balRes?.json().catch(() => ({}));
          if (!balData?.success) {
            throw new Error(balData?.error || 'Roster updated but failed to allocate previous book balance');
          }
        }

        showNotification('success', isNew
          ? `Mess Group "${editGroupName}" created with ${editGroupMembers.length} workers${cleanPrevBalance > 0 ? ` and BD ${cleanPrevBalance.toFixed(3)} opening debt balance` : ''}!`
          : `Mess Group "${data.messGroup?.group_name || editGroupName}" updated${cleanPrevBalance > 0 ? ` & BD ${cleanPrevBalance.toFixed(3)} previous book balance allocated with zero drift` : ''}!`);
        setShowMessRosterModal(false);
        setSelectedMessGroupForEdit(null);
        await Promise.allSettled([loadMessGroups(), loadCardsData(), loadCustomers()]);
      } else {
        showNotification('error', data?.error || 'Failed to save mess group');
      }
    } catch (err: any) {
      showNotification('error', err.message || 'Error saving mess group');
    } finally {
      setActionLoading(false);
    }
  };

  // Disband Mess Group
  const handleDeleteMessGroup = async (groupId: string, groupName: string) => {
    if (!confirm(`Are you sure you want to disband Mess Group "${groupName}"? Workers will remain in directory, but will be unlinked from this group.`)) {
      return;
    }
    setActionLoading(true);
    // Optimistically eliminate from UI immediately to avoid any flickering resurrection
    setMessGroupsList(prev => prev.filter(g => g.id !== groupId && g.group_name !== groupName));

    try {
      // Multi-node broadcast delete: Send DELETE to both Local POS daemon and Cloud Edge concurrently
      const candidates = [
        apiBase,
        DEFAULT_EDGE_API_URL,
        getApiBaseUrl(),
        'https://askar-edge-api.layali-askar-pos.workers.dev'
      ].filter((val, idx, arr): val is string => Boolean(val && val.trim()) && arr.indexOf(val) === idx);

      const deletePromises = candidates.map(async (base) => {
        try {
          const cleanBase = base.trim().replace(/\/$/, '');
          return await fetch(`${cleanBase}/api/nfc/mess-groups/${groupId}`, {
            method: 'DELETE',
            headers: getHeaders()
          });
        } catch {
          return null;
        }
      });
      await Promise.allSettled(deletePromises);

      showNotification('success', `Mess Group "${groupName}" disbanded successfully.`);
      await Promise.allSettled([loadMessGroups(), loadCardsData(), loadCustomers()]);
    } catch (err: any) {
      showNotification('error', err.message || 'Error deleting group');
    } finally {
      setActionLoading(false);
    }
  };

  // Unlink / Erase Card
  const handleUnlinkCard = async (tagId: string) => {
    if (!confirm(`Are you sure you want to unlink card [${tagId}]? The customer will no longer be able to tap with this card.`)) {
      return;
    }

    try {
      const res = await resilientApiFetch('/api/nfc/unlink', {
        method: 'POST',
        headers: getHeaders(true),
        body: JSON.stringify({ tag_id: tagId })
      });
      const data = await res.json();
      if (data?.success) {
        showNotification('success', `Card ${tagId} unlinked successfully.`);
        if (activeScannedCard?.tag_id === tagId) {
          setActiveScannedCard(null);
        }
        await Promise.allSettled([loadCardsData(), loadMessGroups()]);
      } else {
        showNotification('error', data?.error || 'Failed to unlink card');
      }
    } catch (err: any) {
      showNotification('error', err.message || 'Failed to unlink card');
    }
  };

  const resetAssignmentForm = () => {
    setAssignTagId('');
    setSelectedCustomerId('');
    setSelectedMessGroupId('');
    setNewMessGroupName('');
    setPersonalMessGroupId('');
    setSelectedMessGroupIds([]);
    setMessMemberIds([]);
    setAssignMemberSearch('');
    setShowQuickCreateCustomer(false);
    setNewCustName('');
    setNewCustPhone('');
    setNewCustCpr('');
    setNewCustBatch('');
  };

  // Filter & Sort Logic ("move all sort nfc")
  const filteredAndSortedCards = useMemo(() => {
    let result = [...cards];

    // 1. Search Query filter
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter(c =>
        (c.tag_id || '').toLowerCase().includes(q) ||
        (c.name || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q) ||
        (c.cpr || '').toLowerCase().includes(q) ||
        (c.batchNo || '').toLowerCase().includes(q)
      );
    }

    // 2. Type Filter
    if (typeFilter === 'PERSONAL') {
      result = result.filter(c => c.card_type === 'PERSONAL');
    } else if (typeFilter === 'MESS') {
      result = result.filter(c => c.card_type === 'MESS' || c.card_type === 'DUAL' || Boolean(c.mess_id));
    } else if (typeFilter === 'DUAL') {
      result = result.filter(c => c.card_type === 'DUAL');
    } else if (typeFilter === 'DEBTORS') {
      result = result.filter(c => (Number(c.balance || 0)) > 0);
    }

    // 3. Sorting
    result.sort((a, b) => {
      const balA = Number(a.balance || 0);
      const balB = Number(b.balance || 0);

      switch (sortOption) {
        case 'highest':
          return balB - balA;
        case 'lowest':
          return balA - balB;
        case 'alpha_asc':
          return (a.name || '').localeCompare(b.name || '');
        case 'alpha_desc':
          return (b.name || '').localeCompare(a.name || '');
        case 'uid':
          return (a.tag_id || '').localeCompare(b.tag_id || '');
        case 'recent':
          return (new Date(b.createdAt || 0).getTime()) - (new Date(a.createdAt || 0).getTime());
        default:
          return balB - balA;
      }
    });

    return result;
  }, [cards, searchQuery, typeFilter, sortOption]);

  // Mess Groups filter & sort
  const filteredAndSortedMessGroups = useMemo(() => {
    let result = [...messGroupsList];

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      result = result.filter(g =>
        (g.group_name || '').toLowerCase().includes(q) ||
        (g.assignedCard || '').toLowerCase().includes(q) ||
        (g.cardTag || '').toLowerCase().includes(q) ||
        (Array.isArray(g.members) && g.members.some((m: any) =>
          (m.name || '').toLowerCase().includes(q) ||
          (m.cpr && String(m.cpr).toLowerCase().includes(q)) ||
          (m.phone && String(m.phone).toLowerCase().includes(q))
        ))
      );
    }

    result.sort((a, b) => {
      const balA = Number(a.totalBalance || 0);
      const balB = Number(b.totalBalance || 0);
      switch (sortOption) {
        case 'highest':
          return balB - balA;
        case 'lowest':
          return balA - balB;
        case 'alpha_asc':
          return (a.group_name || '').localeCompare(b.group_name || '');
        case 'alpha_desc':
          return (b.group_name || '').localeCompare(a.group_name || '');
        case 'uid':
          return (a.assignedCard || a.cardTag || '').localeCompare(b.assignedCard || b.cardTag || '');
        default:
          return balB - balA;
      }
    });

    return result;
  }, [messGroupsList, searchQuery, sortOption]);

  return (
    <div className="space-y-6 pb-12 animate-in fade-in duration-150">
      {/* Toast Notification */}
      {notificationMsg && (
        <div className={`fixed top-4 right-8 z-50 px-5 py-3 rounded-2xl shadow-2xl flex items-center gap-3 text-sm font-bold border transition ${notificationMsg.type === 'success'
          ? 'bg-emerald-600 text-white border-emerald-400'
          : 'bg-rose-600 text-white border-rose-400'
          }`}>
          {notificationMsg.type === 'success' ? <CheckCircle size={18} /> : <AlertCircle size={18} />}
          <span>{notificationMsg.text}</span>
        </div>
      )}

      {/* Header Banner & Live Hardware Antenna Link */}
      <div className="bg-slate-900 rounded-3xl p-6 sm:p-8 text-white shadow-xl border border-slate-800 relative overflow-hidden">
        <div className="absolute right-0 top-0 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />

        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-6 relative z-10">
          <div>
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-400 flex items-center justify-center text-[#f8f9fa] font-black shadow-lg">
                <CreditCard size={26} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-white">
                    NFC Card Manager
                  </h1>
                  <span className="px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-full">
                    Hardware Relay
                  </span>
                </div>
                <p className="text-xs sm:text-sm text-slate-400 mt-1">
                  Remote contactless card reader powered by physical Sunmi terminal across local network.
                </p>
              </div>
            </div>
          </div>

          {/* Connection Status & Live Antenna Badge */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="px-4 py-2.5 rounded-2xl border text-xs font-bold flex items-center gap-2.5 shadow-sm bg-emerald-950/80 border-emerald-500/50 text-emerald-300">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
              <span>
                {isBridgeConnected
                  ? 'Sunmi POS Terminal Linked (Direct WS 0ms)'
                  : 'Cloud Edge Relay Active (Listening for Sunmi & iPhone Taps)'}
              </span>
            </div>

            <button
              onClick={() => {
                resetAssignmentForm();
                setShowAssignModal(true);
              }}
              className="px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-[#f8f9fa] text-xs font-black rounded-2xl shadow-lg transition flex items-center gap-2 cursor-pointer"
            >
              <Plus size={16} />
              <span>Enroll New Card</span>
            </button>
          </div>
        </div>

        {/* On-Demand Remote Hardware Scan Bar */}
        <div className="mt-6 pt-6 border-t border-slate-800 flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3 w-full md:w-auto">
            {scanStatus === 'IDLE' ? (
              <button
                onClick={triggerRemoteScan}
                className="px-6 py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-black text-xs sm:text-sm rounded-2xl shadow-xl transition flex items-center gap-2.5 cursor-pointer transform hover:-translate-y-0.5 active:translate-y-0"
              >
                <Radio className="animate-pulse" size={18} />
                <span>Scan Customer Card (On-Demand)</span>
              </button>
            ) : scanStatus === 'WAITING' ? (
              <button
                onClick={cancelRemoteScan}
                className="px-6 py-3 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/50 font-black text-xs sm:text-sm rounded-2xl shadow-xl transition flex items-center gap-2.5 cursor-pointer"
              >
                <span className="w-3 h-3 rounded-full bg-amber-400 animate-ping shrink-0" />
                <span>Tap Card on Sunmi Terminal Now... (Click to Cancel)</span>
              </button>
            ) : (
              <div className="px-6 py-3 bg-blue-950/80 border border-blue-500/50 text-blue-300 font-black text-xs sm:text-sm rounded-2xl flex items-center gap-2.5">
                <RefreshCw className="animate-spin text-blue-400" size={18} />
                <span>Reading Card & Fetching Profile...</span>
              </div>
            )}

            <p className="text-xs text-slate-400 font-medium">
              {scanStatus === 'WAITING'
                ? 'Sunmi hardware transceiver is active. Screen locked until tap.'
                : 'Zero battery drain: NFC antenna activates only on demand.'}
            </p>
          </div>

          {/* Manual Simulator */}
          <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
            <input
              type="text"
              placeholder="Test UID (e.g. 04:8A:21:5A)..."
              value={simulatedTagInput}
              onChange={(e) => setSimulatedTagInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSimulateTap()}
              className="px-3.5 py-1.5 bg-slate-800 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-500 w-44 font-mono"
            />
            <button
              onClick={handleSimulateTap}
              disabled={!simulatedTagInput.trim()}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 text-xs font-bold rounded-xl transition cursor-pointer"
            >
              Simulate Tap
            </button>
          </div>
        </div>
      </div>

      {/* Active Card Spotlight (Appears whenever a card is tapped on Sunmi) */}
      {activeScannedCard && (
        <div className={`p-6 rounded-3xl shadow-xl border-2 transition animate-in slide-in-from-top-4 duration-200 ${isUnregisteredTap
          ? 'bg-[#161416] border-amber-500 text-[#f8f9fa]'
          : activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess
            ? 'bg-indigo-500/15 border-indigo-500 text-indigo-200'
            : activeScannedCard.card_type === 'DUAL' || activeScannedCard.isDual
              ? 'bg-indigo-500/15 border-purple-500 text-purple-950'
              : 'bg-emerald-500/15 border-emerald-500 text-[#f8f9fa]'
          }`}>
          <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
            <div className="flex items-center gap-5">
              <div className={`w-14 h-14 rounded-2xl flex items-center justify-center font-black text-white shrink-0 shadow-md ${isUnregisteredTap
                ? 'bg-amber-600'
                : activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess
                  ? 'bg-indigo-600'
                  : activeScannedCard.card_type === 'DUAL' || activeScannedCard.isDual
                    ? 'bg-purple-600'
                    : 'bg-emerald-600'
                }`}>
                {isUnregisteredTap ? <AlertCircle size={30} /> : (activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess) ? <Users size={30} /> : <CreditCard size={30} />}
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <span className={`px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider rounded-full ${isUnregisteredTap
                    ? 'bg-amber-200 text-[#ced4da] border border-[#383336]'
                    : (activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess)
                      ? 'bg-indigo-200 text-indigo-300 border border-indigo-300'
                      : (activeScannedCard.card_type === 'DUAL' || activeScannedCard.isDual)
                        ? 'bg-purple-200 text-purple-900 border border-purple-300'
                        : 'bg-emerald-200 text-emerald-300 border border-emerald-500/40'
                    }`}>
                    {isUnregisteredTap
                      ? '⚠️ Unregistered Card Tapped on Sunmi'
                      : (activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess)
                        ? '👥 Mess Group Card'
                        : (activeScannedCard.card_type === 'DUAL' || activeScannedCard.isDual)
                          ? '💳 Dual-Wallet Card'
                          : '👤 Personal Customer Card'}
                  </span>
                  <span className="font-mono text-xs font-bold text-[#adb5bd] flex items-center gap-1.5">
                    UID: {activeScannedCard.tag_id}
                    <button
                      onClick={() => handleCopyTag(activeScannedCard.tag_id)}
                      className="hover:text-[#f8f9fa] transition"
                      title="Copy UID"
                    >
                      {copiedTagId === activeScannedCard.tag_id ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} />}
                    </button>
                  </span>
                </div>

                <h2 className="text-2xl font-black tracking-tight mt-1">
                  {isUnregisteredTap
                    ? 'New Unassigned NFC Card'
                    : (activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess)
                      ? (activeScannedCard.group_name || activeScannedCard.name)
                      : activeScannedCard.name}
                </h2>

                {!isUnregisteredTap && (
                  <div className="text-xs text-[#adb5bd] mt-1">
                    {(activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess) ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Shared Account: <strong>{activeScannedCard.memberCount || activeScannedCard.members?.length || 0} Workers</strong></span>
                        <span>&bull;</span>
                        <span>Total Group Debt: <strong className="text-rose-600 text-sm font-black">{(Number(activeScannedCard.balance ?? activeScannedCard.currentBalance ?? 0)).toFixed(3)} BHD</strong></span>
                      </div>
                    ) : (activeScannedCard.card_type === 'DUAL' || activeScannedCard.isDual) ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Personal Debt: <strong className="text-rose-600 font-black">{(Number(activeScannedCard.personalBalance ?? activeScannedCard.balance ?? 0)).toFixed(3)} BHD</strong></span>
                        <span>&bull;</span>
                        <span>Mess Group: <strong>{activeScannedCard.group_name || 'Camp Mess'} ({activeScannedCard.memberCount || activeScannedCard.members?.length || 0} members)</strong></span>
                        <span>&bull;</span>
                        <span>Group Debt: <strong className="text-indigo-300 font-bold">{(Number(activeScannedCard.messBalance || 0)).toFixed(3)} BHD</strong></span>
                      </div>
                    ) : (
                      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>CPR: <strong className="text-[#f8f9fa]">{activeScannedCard.cpr || 'N/A'}</strong></span>
                        <span>&bull;</span>
                        <span>Phone: <strong className="text-[#f8f9fa]">{activeScannedCard.phone || 'N/A'}</strong></span>
                        <span>&bull;</span>
                        <span>Personal Debt: <strong className="text-rose-600 text-sm font-black">{(Number(activeScannedCard.balance || 0)).toFixed(3)} BHD</strong></span>
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Actions for the Active Card */}
            <div className="flex items-center gap-3 w-full md:w-auto justify-end">
              {isUnregisteredTap ? (
                <button
                  onClick={() => {
                    setAssignTagId(activeScannedCard.tag_id);
                    setShowAssignModal(true);
                  }}
                  className="px-5 py-2.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl shadow-md transition flex items-center gap-2 cursor-pointer"
                >
                  <Plus size={16} />
                  <span>Assign to Customer or Mess</span>
                </button>
              ) : (
                <>
                  {(activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess) ? (
                    <button
                      onClick={() => {
                        const targetId = activeScannedCard.mess_id || activeScannedCard.id?.replace(/^mess_/, '');
                        const found = messGroupsList.find(g => g.id === targetId);
                        handleOpenMessRosterModal(found || {
                          id: targetId,
                          group_name: activeScannedCard.group_name || activeScannedCard.name,
                          members: activeScannedCard.members || [],
                          assignedCard: activeScannedCard.tag_id
                        });
                      }}
                      className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow transition flex items-center gap-2 cursor-pointer"
                    >
                      <Users size={15} />
                      <span>Manage Group Roster</span>
                    </button>
                  ) : (
                    <button
                      onClick={() => {
                        if (onOpenCustomerStatement) {
                          onOpenCustomerStatement(activeScannedCard);
                        } else if (onNavigateToKhata) {
                          onNavigateToKhata();
                        }
                      }}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow transition flex items-center gap-2 cursor-pointer"
                    >
                      <ExternalLink size={15} />
                      <span>View Khata Profile</span>
                    </button>
                  )}

                  {activeScannedCard.card_type !== 'MESS' && !activeScannedCard.isMess && (
                    <button
                      onClick={() => {
                        setBookBalanceCustomer({
                          id: activeScannedCard.customer_id || activeScannedCard.id,
                          name: activeScannedCard.name,
                          balance: activeScannedCard.balance,
                          phone: activeScannedCard.phone,
                          cardUid: activeScannedCard.tag_id,
                          cpr: activeScannedCard.cpr
                        });
                      }}
                      className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl shadow transition flex items-center gap-2 cursor-pointer"
                      title="Add previous physical paper book balance"
                    >
                      <BookOpen size={15} />
                      <span>+ Book Balance</span>
                    </button>
                  )}

                  <button
                    onClick={() => {
                      setAssignTagId(activeScannedCard.tag_id);
                      setAssignType(activeScannedCard.card_type === 'MESS' || activeScannedCard.isMess ? 'MESS' : 'PERSONAL');
                      if (activeScannedCard.customer_id || activeScannedCard.id) {
                        setSelectedCustomerId(activeScannedCard.customer_id || activeScannedCard.id);
                      }
                      const existingMessIds = activeScannedCard.mess_ids || (activeScannedCard.messes?.map((m: any) => m.id)) || (activeScannedCard.mess_id ? [activeScannedCard.mess_id] : []);
                      setSelectedMessGroupIds(existingMessIds);
                      if (activeScannedCard.mess_id || existingMessIds.length > 0) {
                        setSelectedMessGroupId(existingMessIds[0] || activeScannedCard.mess_id || '');
                        setPersonalMessGroupId(existingMessIds[0] || activeScannedCard.mess_id || '');
                      }
                      setShowAssignModal(true);
                    }}
                    className="px-4 py-2 bg-[#221f21] hover:bg-[#2b272a] text-[#f8f9fa] text-xs font-bold rounded-xl transition cursor-pointer"
                  >
                    Reassign
                  </button>

                  <button
                    onClick={() => handleUnlinkCard(activeScannedCard.tag_id)}
                    className="p-2 bg-rose-100 hover:bg-rose-200 text-rose-300 rounded-xl transition cursor-pointer"
                    title="Unlink Card"
                  >
                    <Trash2 size={16} />
                  </button>
                </>
              )}

              <button
                onClick={() => {
                  setActiveScannedCard(null);
                  setIsUnregisteredTap(false);
                }}
                className="p-2 text-slate-400 hover:text-[#adb5bd] rounded-lg cursor-pointer"
                title="Dismiss Spotlight"
              >
                <X size={18} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* KPI Overview Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-slate-900 text-white flex items-center justify-center font-bold">
            <CreditCard size={22} />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Total Enrolled</p>
            <p className="text-2xl font-black text-[#f8f9fa] mt-0.5">{stats.totalCards}</p>
          </div>
        </div>

        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-500/20 text-emerald-300 flex items-center justify-center font-bold">
            <User size={22} />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Personal Cards</p>
            <p className="text-2xl font-black text-emerald-400 mt-0.5">{stats.personalCards}</p>
          </div>
        </div>

        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-purple-100 text-indigo-300 flex items-center justify-center font-bold">
            <CreditCard size={22} />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Dual Wallet</p>
            <p className="text-2xl font-black text-indigo-300 mt-0.5">{stats.dualCards || 0}</p>
          </div>
        </div>

        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-indigo-100 text-indigo-300 flex items-center justify-center font-bold">
            <Users size={22} />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Mess Groups</p>
            <p className="text-2xl font-black text-indigo-300 mt-0.5">{stats.messCards}</p>
          </div>
        </div>

        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm flex items-center gap-4 col-span-2 sm:col-span-1">
          <div className="w-12 h-12 rounded-xl bg-rose-100 text-rose-300 flex items-center justify-center font-bold">
            <Banknote size={22} />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Cardholder Debt</p>
            <p className="text-2xl font-black text-rose-600 mt-0.5">{(stats.totalOutstanding || 0).toFixed(3)} <span className="text-xs font-bold text-slate-400">BHD</span></p>
          </div>
        </div>
      </div>

      {/* Primary Navigation Tabs */}
      <div className="flex border-b border-[#2b272a] gap-4 mt-2">
        <button
          onClick={() => setActiveTab('CARDS')}
          className={`pb-3 px-3 font-bold text-sm flex items-center gap-2 border-b-2 transition cursor-pointer ${activeTab === 'CARDS'
            ? 'border-emerald-600 text-emerald-300'
            : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa]'
            }`}
        >
          <CreditCard size={18} />
          <span>NFC Cards Directory ({cards.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('MESS_GROUPS')}
          className={`pb-3 px-3 font-bold text-sm flex items-center gap-2 border-b-2 transition cursor-pointer ${activeTab === 'MESS_GROUPS'
            ? 'border-indigo-600 text-indigo-300'
            : 'border-transparent text-[#adb5bd] hover:text-[#f8f9fa]'
            }`}
        >
          <Users size={18} />
          <span>Mess & Camp Groups Roster ({messGroupsList.length})</span>
        </button>
      </div>

      {/* Directory Controls: Search, Filter Tabs & Sort Dropdown */}
      <div className="bg-[#161416] rounded-2xl p-4 border border-[#2b272a] shadow-sm flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
        {/* Search */}
        <div className="relative flex-1">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={17} />
          <input
            type="text"
            placeholder={activeTab === 'CARDS' ? "Search by UID, Customer Name, CPR, Phone..." : "Search mess groups by name, card UID, or worker member..."}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-[#0b090a] border border-[#2b272a] rounded-xl text-xs font-medium text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>

        {/* Filter Pills (only relevant for CARDS view) */}
        {activeTab === 'CARDS' && (
          <div className="flex items-center gap-1.5 p-1 bg-[#221f21] rounded-xl overflow-x-auto text-xs font-bold">
            <button
              onClick={() => setTypeFilter('ALL')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer whitespace-nowrap ${typeFilter === 'ALL' ? 'bg-[#161416] text-[#f8f9fa] shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                }`}
            >
              All Cards ({cards.length})
            </button>
            <button
              onClick={() => setTypeFilter('PERSONAL')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer whitespace-nowrap ${typeFilter === 'PERSONAL' ? 'bg-[#161416] text-emerald-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                }`}
            >
              Personal ({stats.personalCards})
            </button>
            <button
              onClick={() => setTypeFilter('DUAL')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer whitespace-nowrap ${typeFilter === 'DUAL' ? 'bg-[#161416] text-indigo-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                }`}
            >
              Dual Wallet ({stats.dualCards || 0})
            </button>
            <button
              onClick={() => setTypeFilter('MESS')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer whitespace-nowrap ${typeFilter === 'MESS' ? 'bg-[#161416] text-indigo-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                }`}
            >
              Mess Groups ({stats.messCards})
            </button>
            <button
              onClick={() => setTypeFilter('DEBTORS')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer whitespace-nowrap ${typeFilter === 'DEBTORS' ? 'bg-[#161416] text-rose-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                }`}
            >
              Debtors Only
            </button>
          </div>
        )}

        {/* Sort Dropdown */}
        <div className="flex items-center gap-2 shrink-0">
          <ArrowUpDown size={16} className="text-slate-400 shrink-0" />
          <select
            value={sortOption}
            onChange={(e: any) => setSortOption(e.target.value)}
            className="px-3 py-2 bg-[#0b090a] border border-[#2b272a] rounded-xl text-xs font-bold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer"
          >
            <option value="highest">Highest Debt First</option>
            <option value="lowest">Lowest Debt First</option>
            <option value="alpha_asc">Customer Name (A-Z)</option>
            <option value="alpha_desc">Customer Name (Z-A)</option>
            <option value="uid">Card UID</option>
            <option value="recent">Recently Enrolled</option>
          </select>

          <button
            onClick={handleRefreshAll}
            className="p-2 bg-[#221f21] hover:bg-[#221f21] text-[#adb5bd] rounded-xl transition cursor-pointer"
            title="Refresh Directory & Mess Groups"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {activeTab === 'MESS_GROUPS' ? (
        <div className="space-y-4">
          {/* Mess Groups Header Bar */}
          <div className="bg-[#161416] rounded-2xl p-4 border border-[#2b272a] shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-[#f8f9fa] flex items-center gap-2">
                <Users className="text-indigo-600" size={20} />
                <span>Mess & Camp Worker Groups</span>
              </h3>
              <p className="text-xs text-[#adb5bd] mt-0.5">
                Organize workers into shared mess accounts with split billing and group NFC cards.
              </p>
            </div>
            <button
              onClick={() => handleOpenMessRosterModal({ id: 'new', group_name: '', assignedCard: '', members: [] })}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black rounded-xl shadow transition flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <Plus size={15} />
              <span>Create New Mess Group</span>
            </button>
          </div>

          {/* Mess Groups Grid */}
          {loading && messGroupsList.length === 0 ? (
            <div className="bg-[#161416] rounded-2xl p-16 text-center border border-[#2b272a] shadow-sm text-slate-400">
              <RefreshCw size={36} className="mx-auto mb-3 animate-spin text-indigo-500 opacity-60" />
              <p className="font-bold text-[#ced4da]">Loading Mess Groups...</p>
              <p className="text-xs mt-1 text-slate-400">Fetching worker dining rosters from Cloud Edge</p>
            </div>
          ) : messGroupsList.length === 0 ? (
            <div className="bg-[#161416] rounded-2xl p-16 text-center border border-[#2b272a] shadow-sm text-slate-400">
              <Users size={40} className="mx-auto mb-3 opacity-30 text-indigo-500" />
              <p className="font-bold text-[#ced4da]">No Mess Groups Registered Yet</p>
              <p className="text-xs mt-1">Create your first camp or room mess group to bundle worker dining tabs.</p>
              <button
                onClick={() => handleOpenMessRosterModal({ id: 'new', group_name: '', assignedCard: '', members: [] })}
                className="mt-4 px-4 py-2 bg-indigo-600 text-white rounded-xl text-xs font-bold shadow hover:bg-indigo-700 cursor-pointer"
              >
                Create Mess Group Now
              </button>
            </div>
          ) : filteredAndSortedMessGroups.length === 0 ? (
            <div className="bg-[#161416] rounded-2xl p-12 text-center border border-[#2b272a] shadow-sm text-slate-400">
              <Search size={36} className="mx-auto mb-3 opacity-30 text-indigo-500" />
              <p className="font-bold text-[#ced4da]">No Matching Mess Groups</p>
              <p className="text-xs mt-1">No mess group matched "{searchQuery}".</p>
              <button
                onClick={() => setSearchQuery('')}
                className="mt-3 px-3 py-1.5 bg-[#221f21] hover:bg-[#221f21] text-[#ced4da] rounded-lg text-xs font-bold transition cursor-pointer"
              >
                Clear Search Filter
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredAndSortedMessGroups.map((group) => {
                const totalDebt = Number(group.totalBalance || 0);
                const memberList = Array.isArray(group.members) ? group.members : [];
                const boundCard = group.assignedCard || group.cardTag || '';

                return (
                  <div key={group.id} className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm hover:border-indigo-300 transition flex flex-col justify-between">
                    <div>
                      {/* Top Row: Title & Actions */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-300 flex items-center justify-center font-bold shrink-0">
                            <Users size={18} />
                          </div>
                          <div>
                            <h4 className="font-black text-sm text-[#f8f9fa] line-clamp-1">{group.group_name}</h4>
                            <p className="text-[11px] text-slate-400 font-medium">{group.memberCount || memberList.length} registered workers</p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => handleOpenMessRosterModal(group)}
                            className="px-2.5 py-1 bg-[#161416] hover:bg-[#221f21] text-indigo-300 rounded-lg text-xs font-bold transition cursor-pointer flex items-center gap-1 border border-[#383336]"
                            title="Add Previous Book Balance (Physical Ledger Debt)"
                          >
                            <BookOpen size={13} className="text-amber-600" />
                            <span>+ Book Balance</span>
                          </button>
                          <button
                            onClick={() => handleOpenMessRosterModal(group)}
                            className="p-1.5 hover:bg-indigo-500/15 text-indigo-600 rounded-lg transition cursor-pointer"
                            title="Edit Roster & Card"
                          >
                            <ExternalLink size={16} />
                          </button>
                          <button
                            onClick={() => handleDeleteMessGroup(group.id, group.group_name)}
                            className="p-1.5 hover:bg-rose-500/15 text-rose-600 rounded-lg transition cursor-pointer"
                            title="Disband Group"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>

                      {/* Hardware NFC Tag Badge */}
                      <div className="mt-4 p-2.5 bg-[#0b090a] border border-[#2b272a] rounded-xl flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <CreditCard size={15} className="text-slate-400 shrink-0" />
                          <span className="text-xs font-bold text-[#adb5bd] uppercase tracking-wider text-[10px]">Assigned NFC:</span>
                        </div>
                        {boundCard ? (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs font-bold text-[#f8f9fa] bg-[#161416] px-2 py-0.5 rounded border border-[#2b272a]">
                              {boundCard}
                            </span>
                            <button
                              onClick={() => handleCopyTag(boundCard)}
                              className="text-slate-400 hover:text-[#adb5bd]"
                              title="Copy UID"
                            >
                              {copiedTagId === boundCard ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} />}
                            </button>
                          </div>
                        ) : (
                          <button
                            onClick={() => handleOpenMessRosterModal(group)}
                            className="text-[10px] font-bold text-indigo-300 bg-[#161416] hover:bg-[#221f21] px-2 py-0.5 rounded-md border border-[#383336] cursor-pointer"
                          >
                            + Bind Physical Card
                          </button>
                        )}
                      </div>

                      {/* Worker Member Roster Preview */}
                      <div className="mt-4">
                        <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 mb-2">
                          Worker Members ({memberList.length})
                        </p>
                        {memberList.length === 0 ? (
                          <p className="text-xs text-amber-600 italic">No workers assigned to this group yet.</p>
                        ) : (
                          <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                            {memberList.slice(0, 5).map((m: any) => {
                              const memberEqShare = Number(m.equalSplitShare || (totalDebt / Math.max(1, memberList.length)));
                              const messDebt = Number(m.messShare ?? m.balance ?? 0);
                              return (
                                <div key={m.id} className="flex items-center justify-between text-xs py-1 px-2 rounded-lg bg-[#0b090a] border border-[#2b272a]">
                                  <div className="flex flex-col min-w-0 pr-2">
                                    <span className="font-bold text-[#f8f9fa] line-clamp-1">{m.name}</span>
                                    {Number(m.personalBalance || 0) > 0 && (
                                      <span className="text-[10px] text-slate-400 font-medium">
                                        Private: {Number(m.personalBalance).toFixed(3)} BHD
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex flex-col items-end shrink-0">
                                    <span className={`text-[11px] font-black ${messDebt > 0 ? 'text-rose-600' : 'text-[#adb5bd]'}`}>
                                      {messDebt.toFixed(3)} BHD
                                    </span>
                                    <span className="text-[9px] font-bold text-indigo-600">
                                      Equal: {memberEqShare.toFixed(3)} BHD
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                            {memberList.length > 5 && (
                              <p className="text-[10px] text-center text-slate-400 font-bold">
                                + {memberList.length - 5} more workers
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Bottom: Total Debt & Actions */}
                    <div className="mt-5 pt-3 border-t border-[#2b272a] flex items-center justify-between gap-2">
                      <div>
                        <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Total Group Debt</p>
                        <p className={`text-base font-black ${totalDebt > 0 ? 'text-rose-600' : 'text-[#ced4da]'}`}>
                          {totalDebt.toFixed(3)} <span className="text-xs font-bold text-slate-400">BHD</span>
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {onSelectCustomerForCart && (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectCustomerForCart({
                                id: group.id,
                                mess_id: group.id,
                                name: group.group_name,
                                group_name: group.group_name,
                                isMess: true,
                                hasMessGroup: true,
                                isDual: false,
                                card_type: 'MESS',
                                balance: totalDebt,
                                currentBalance: totalDebt,
                                creditLimit: 500.0,
                                credit_limit: 500.0,
                                cardUid: group.assignedCard || null,
                                members: memberList,
                                memberCount: memberList.length
                              });
                            }}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 shadow-sm shadow-emerald-600/20 cursor-pointer"
                            title="Select this Mess Group for the current checkout cart"
                          >
                            <CheckCircle size={14} />
                            <span>Select for Cart</span>
                          </button>
                        )}
                        {onOpenCustomerStatement && (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenCustomerStatement({
                                id: group.id,
                                name: group.group_name,
                                mess_id: group.id,
                                messName: group.group_name,
                                isMessGroup: true,
                                currentBalance: totalDebt,
                                balance: totalDebt
                              });
                            }}
                            className="px-3 py-1.5 bg-[#221f21] hover:bg-blue-100 text-indigo-300 text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer shadow-2xs"
                            title="View Collective Mess Statement & Member Split"
                          >
                            <FileText size={14} />
                            <span>Statement</span>
                          </button>
                        )}
                        <button
                          onClick={() => handleOpenMessRosterModal(group)}
                          className="px-3 py-1.5 bg-indigo-500/15 hover:bg-indigo-100 text-indigo-300 text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer"
                        >
                          <Users size={14} />
                          <span>Roster</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* Cards Directory Table */
        <div className="bg-[#161416] rounded-2xl border border-[#2b272a] shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#2b272a] bg-[#0b090a] text-[11px] font-black uppercase tracking-wider text-[#adb5bd]">
                  <th className="px-5 py-3.5">Physical Tag UID</th>
                  <th className="px-5 py-3.5">Card Type</th>
                  <th className="px-5 py-3.5">Cardholder / Group Name</th>
                  <th className="px-5 py-3.5">CPR & Contact</th>
                  <th className="px-5 py-3.5 text-right">Outstanding Khata Debt</th>
                  <th className="px-5 py-3.5 text-center">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2b272a] text-xs">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="px-5 py-12 text-center text-slate-400 font-bold">
                      <RefreshCw className="animate-spin inline mr-2" size={16} />
                      Loading NFC Card Directory...
                    </td>
                  </tr>
                ) : filteredAndSortedCards.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-5 py-16 text-center text-slate-400 font-medium">
                      <CreditCard size={36} className="mx-auto mb-2 opacity-30" />
                      No NFC cards found matching the selected filter.
                    </td>
                  </tr>
                ) : (
                  filteredAndSortedCards.map((card) => {
                    const balanceNum = Number(card.balance || 0);
                    const isPersonal = card.card_type === 'PERSONAL';

                    return (
                      <tr key={card.tag_id} className="hover:bg-[#0b090a] transition">
                        {/* Tag UID */}
                        <td className="px-5 py-4 font-mono font-bold text-[#f8f9fa]">
                          <div className="flex items-center gap-2">
                            <span className="bg-[#221f21] px-2.5 py-1 rounded-lg border border-[#2b272a] text-[#f8f9fa]">
                              {card.tag_id}
                            </span>
                            <button
                              onClick={() => handleCopyTag(card.tag_id)}
                              className="text-slate-400 hover:text-[#ced4da] transition"
                              title="Copy UID"
                            >
                              {copiedTagId === card.tag_id ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                            </button>
                          </div>
                        </td>

                        {/* Card Type Badge */}
                        <td className="px-5 py-4">
                          <span className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider border ${card.card_type === 'DUAL'
                            ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35'
                            : isPersonal
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                              : 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35'
                            }`}>
                            {card.card_type === 'DUAL' ? 'Dual Wallet' : isPersonal ? 'Personal' : 'Mess Group'}
                          </span>
                        </td>

                        {/* Cardholder / Group Name */}
                        <td className="px-5 py-4 font-bold text-[#f8f9fa]">
                          <div className="flex items-center gap-2">
                            {card.card_type === 'DUAL' ? (
                              <User size={15} className="text-purple-600 shrink-0" />
                            ) : isPersonal ? (
                              <User size={15} className="text-emerald-600 shrink-0" />
                            ) : (
                              <Users size={15} className="text-indigo-600 shrink-0" />
                            )}
                            <span>{card.name}</span>
                            {(() => {
                              const linkedMesses = messGroupsList.filter(g =>
                                g.id === card.mess_id || (card.customer_id && (g.members || []).some((m: any) => m.id === card.customer_id))
                              );
                              if (linkedMesses.length > 0 && card.card_type !== 'MESS') {
                                return (
                                  <div className="flex items-center gap-1 flex-wrap">
                                    {linkedMesses.map((mg) => (
                                      <button
                                        key={mg.id}
                                        type="button"
                                        onClick={() => handleOpenMessRosterModal(mg)}
                                        className="text-[10px] font-bold px-2 py-0.5 bg-indigo-500/15 hover:bg-indigo-100 text-indigo-300 rounded-full border border-indigo-500/35 cursor-pointer transition flex items-center gap-1"
                                        title={`View Roster for ${mg.group_name}`}
                                      >
                                        <Users size={11} />
                                        <span>{mg.group_name}</span>
                                      </button>
                                    ))}
                                  </div>
                                );
                              }
                              return null;
                            })()}
                            {card.card_type === 'MESS' && card.memberCount ? (
                              <button
                                onClick={() => {
                                  const mg = messGroupsList.find(g => g.id === card.mess_id || g.assignedCard === card.tag_id) || {
                                    id: card.mess_id || card.tag_id,
                                    group_name: card.name,
                                    assignedCard: card.tag_id,
                                    members: card.members || []
                                  };
                                  handleOpenMessRosterModal(mg);
                                }}
                                className="text-[10px] font-bold px-2 py-0.5 bg-indigo-100 hover:bg-indigo-200 text-indigo-300 rounded-full cursor-pointer transition flex items-center gap-1"
                                title="Manage Group Roster"
                              >
                                <Users size={11} />
                                <span>{card.memberCount} members</span>
                              </button>
                            ) : null}
                          </div>
                        </td>

                        {/* CPR & Contact */}
                        <td className="px-5 py-4 text-[#adb5bd]">
                          {card.card_type !== 'MESS' ? (
                            <div className="space-y-0.5">
                              <p className="font-semibold text-[#f8f9fa]">{card.phone || 'No Phone'}</p>
                              <p className="text-[11px] text-slate-400">CPR: {card.cpr || 'N/A'}</p>
                            </div>
                          ) : (
                            <span className="text-slate-400 text-xs italic">Shared Camp / Mess Account</span>
                          )}
                        </td>

                        {/* Outstanding Debt */}
                        <td className="px-5 py-4 text-right">
                          {card.card_type === 'DUAL' ? (
                            <div className="space-y-0.5">
                              <p className="font-black text-sm text-rose-600">
                                {(card.personalBalance || card.balance || 0).toFixed(3)} BHD
                              </p>
                              {card.messBalance !== undefined && (
                                <p className="text-[11px] font-bold text-indigo-600">
                                  Mess: {Number(card.messBalance).toFixed(3)} BHD
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className={`font-black text-sm ${balanceNum > 0 ? 'text-rose-600' : 'text-[#adb5bd]'}`}>
                              {balanceNum.toFixed(3)} BHD
                            </span>
                          )}
                        </td>

                        {/* Actions */}
                        <td className="px-5 py-4 text-center">
                          <div className="flex items-center justify-center gap-2">
                            {onSelectCustomerForCart && (
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectCustomerForCart({
                                    id: card.customer_id || card.mess_id,
                                    mess_id: card.mess_id,
                                    name: card.name,
                                    group_name: card.group_name,
                                    isMess: card.card_type === 'MESS',
                                    hasMessGroup: !!card.mess_id,
                                    isDual: card.card_type === 'DUAL',
                                    card_type: card.card_type,
                                    balance: Number(card.balance || 0),
                                    currentBalance: Number(card.balance || 0),
                                    creditLimit: 30.0,
                                    credit_limit: 30.0,
                                    cardUid: card.tag_id,
                                    members: card.members || [],
                                    memberCount: card.memberCount || 0
                                  });
                                }}
                                className="p-1.5 hover:bg-emerald-500/15 text-emerald-400 rounded-lg transition cursor-pointer"
                                title="Select for Active Cart"
                              >
                                <CheckCircle size={16} />
                              </button>
                            )}
                            {(card.card_type === 'MESS' || card.mess_id) && (
                              <button
                                onClick={() => {
                                  const mg = messGroupsList.find(g => g.id === card.mess_id || g.assignedCard === card.tag_id) || {
                                    id: card.mess_id || card.tag_id,
                                    group_name: card.group_name || card.name,
                                    assignedCard: card.tag_id,
                                    members: card.members || []
                                  };
                                  handleOpenMessRosterModal(mg);
                                }}
                                className="p-1.5 hover:bg-indigo-500/15 text-indigo-600 rounded-lg transition"
                                title="Manage Mess Roster"
                              >
                                <Users size={16} />
                              </button>
                            )}

                            {card.card_type !== 'MESS' && (
                              <button
                                onClick={() => {
                                  if (onOpenCustomerStatement) {
                                    onOpenCustomerStatement({ id: card.customer_id, name: card.name, balance: card.balance, phone: card.phone, cpr: card.cpr });
                                  } else if (onNavigateToKhata) {
                                    onNavigateToKhata();
                                  }
                                }}
                                className="p-1.5 hover:bg-emerald-500/15 text-emerald-400 rounded-lg transition"
                                title="Open Statement"
                              >
                                <ExternalLink size={16} />
                              </button>
                            )}

                            {card.card_type !== 'MESS' && card.customer_id && (
                              <button
                                onClick={() => {
                                  setBookBalanceCustomer({
                                    id: card.customer_id,
                                    name: card.name,
                                    balance: card.balance,
                                    phone: card.phone,
                                    cardUid: card.tag_id,
                                    cpr: card.cpr
                                  });
                                }}
                                className="p-1.5 hover:bg-[#161416] text-indigo-300 rounded-lg transition"
                                title="Add Previous Book Balance (Paper Ledger)"
                              >
                                <BookOpen size={16} />
                              </button>
                            )}

                            <button
                              onClick={() => {
                                setAssignTagId(card.tag_id);
                                setAssignType(card.card_type === 'MESS' ? 'MESS' : 'PERSONAL');
                                if (card.customer_id) setSelectedCustomerId(card.customer_id);
                                const existingMessIds = card.mess_ids || (card.messes?.map((m: any) => m.id)) || (card.mess_id ? [card.mess_id] : []);
                                setSelectedMessGroupIds(existingMessIds);
                                if (card.mess_id || existingMessIds.length > 0) {
                                  setSelectedMessGroupId(existingMessIds[0] || card.mess_id || '');
                                  setPersonalMessGroupId(existingMessIds[0] || card.mess_id || '');
                                }
                                setShowAssignModal(true);
                              }}
                              className="px-2.5 py-1 text-[11px] font-bold bg-[#221f21] hover:bg-[#221f21] text-[#ced4da] rounded-lg transition"
                            >
                              Reassign
                            </button>

                            <button
                              onClick={() => handleUnlinkCard(card.tag_id)}
                              className="p-1.5 hover:bg-rose-500/15 text-rose-600 rounded-lg transition"
                              title="Unlink Card"
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Live Scan History Feed (Bottom Audit Feed) */}
      {recentScansLog.length > 0 && (
        <div className="bg-[#161416] rounded-2xl p-5 border border-[#2b272a] shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-black text-[#f8f9fa] uppercase tracking-wider flex items-center gap-2">
              <Radio size={16} className="text-emerald-500 animate-pulse" />
              Live Sunmi Scanner Activity Feed
            </h3>
            <span className="text-xs text-slate-400 font-medium">Real-time hardware tap log</span>
          </div>

          <div className="divide-y divide-[#2b272a]">
            {recentScansLog.map((log) => (
              <div key={log.id} className="py-2.5 flex items-center justify-between text-xs">
                <div className="flex items-center gap-3">
                  <span className={`w-2 h-2 rounded-full ${log.isNew ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                  <span className="font-mono font-bold text-[#f8f9fa]">{log.tag_id}</span>
                  <span className="text-slate-400">&bull;</span>
                  <span className="font-semibold text-[#ced4da]">{log.partyName}</span>
                </div>
                <span className="text-slate-400 font-mono text-[11px]">{log.timestamp}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Card Enrollment / Assignment Modal */}
      {showAssignModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="bg-[#161416] rounded-3xl max-w-lg w-full p-6 sm:p-8 shadow-2xl border border-[#2b272a] animate-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-[#2b272a] pb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-300 flex items-center justify-center font-bold">
                  <CreditCard size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-black text-[#f8f9fa]">Enroll & Link NFC Card</h3>
                  <p className="text-xs text-[#adb5bd]">Bind physical card to Personal Customer or Mess Group</p>
                </div>
              </div>
              <button
                onClick={() => setShowAssignModal(false)}
                className="p-2 text-slate-400 hover:text-[#adb5bd] rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-4 mt-5">
              {/* Tag ID Input */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                    Card UID / Serial Number
                  </label>
                  <button
                    type="button"
                    onClick={scanStatus === 'WAITING' ? cancelRemoteScan : triggerRemoteScan}
                    className={`text-xs font-bold px-2.5 py-1 rounded-lg border transition flex items-center gap-1.5 cursor-pointer ${scanStatus === 'WAITING'
                      ? 'bg-[#221f21] border-[#383336] text-indigo-300 animate-pulse'
                      : 'bg-[#221f21] border-[#383336] text-indigo-300 hover:bg-blue-100'
                      }`}
                  >
                    <Radio size={13} className={scanStatus === 'WAITING' ? 'animate-ping' : ''} />
                    <span>{scanStatus === 'WAITING' ? 'Waiting for Tap...' : 'Scan via Sunmi'}</span>
                  </button>
                </div>
                <input
                  type="text"
                  placeholder="e.g. 04:8A:21:5A:F1:48:80"
                  value={assignTagId}
                  onChange={(e) => setAssignTagId(e.target.value)}
                  className="w-full px-4 py-2.5 bg-[#0b090a] border border-[#383336] rounded-xl text-sm font-mono font-bold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              {/* Type Switcher */}
              <div className="flex p-1 bg-[#221f21] rounded-xl text-xs font-bold">
                <button
                  type="button"
                  onClick={() => setAssignType('PERSONAL')}
                  className={`flex-1 py-2 rounded-lg transition cursor-pointer flex items-center justify-center gap-2 ${assignType === 'PERSONAL' ? 'bg-[#161416] text-emerald-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                    }`}
                >
                  <User size={15} />
                  <span>Personal Customer</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAssignType('MESS')}
                  className={`flex-1 py-2 rounded-lg transition cursor-pointer flex items-center justify-center gap-2 ${assignType === 'MESS' ? 'bg-[#161416] text-indigo-300 shadow-sm' : 'text-[#adb5bd] hover:text-[#f8f9fa]'
                    }`}
                >
                  <Users size={15} />
                  <span>Mess / Camp Group</span>
                </button>
              </div>

              {/* Personal Mode */}
              {assignType === 'PERSONAL' && (
                <div className="space-y-3 pt-2">
                  {!showQuickCreateCustomer ? (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                          Select Existing Customer
                        </label>
                        <button
                          type="button"
                          onClick={() => setShowQuickCreateCustomer(true)}
                          className="text-xs font-bold text-emerald-600 hover:text-emerald-400 flex items-center gap-1 cursor-pointer"
                        >
                          <Plus size={13} />
                          <span>Quick Create New</span>
                        </button>
                      </div>

                      <select
                        value={selectedCustomerId}
                        onChange={(e) => {
                          const cId = e.target.value;
                          setSelectedCustomerId(cId);
                          if (cId) {
                            const found = customersList.find((c) => c.id === cId);
                            if (found) {
                              const mIds = found.mess_ids || (found.messes?.map((m: any) => m.id)) || (found.mess_id ? [found.mess_id] : []);
                              setSelectedMessGroupIds(mIds);
                              setPersonalMessGroupId(mIds[0] || '');
                            }
                          } else {
                            setSelectedMessGroupIds([]);
                            setPersonalMessGroupId('');
                          }
                        }}
                        className="w-full px-3.5 py-2.5 bg-[#0b090a] border border-[#383336] rounded-xl text-xs font-semibold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      >
                        <option value="">-- Choose Customer from Directory --</option>
                        {customersList.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} {c.phone ? `(${c.phone})` : ''} - Debt: {(Number(c.balance || c.outstanding_balance || 0)).toFixed(3)} BHD
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div className="p-4 bg-emerald-500/15 border border-emerald-500/35 rounded-2xl space-y-3">
                      <div className="flex items-center justify-between">
                        <h4 className="text-xs font-black uppercase text-emerald-300 tracking-wider">
                          New Customer Profile
                        </h4>
                        <button
                          type="button"
                          onClick={() => setShowQuickCreateCustomer(false)}
                          className="text-[11px] font-bold text-[#adb5bd] hover:text-[#ced4da]"
                        >
                          Cancel & Pick Existing
                        </button>
                      </div>

                      <input
                        type="text"
                        placeholder="Full Name *"
                        value={newCustName}
                        onChange={(e) => setNewCustName(e.target.value)}
                        className="w-full px-3 py-2 bg-[#161416] border border-emerald-500/40 rounded-xl text-xs font-semibold text-[#f8f9fa] focus:outline-none"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          placeholder="Phone Number"
                          value={newCustPhone}
                          onChange={(e) => setNewCustPhone(e.target.value)}
                          className="w-full px-3 py-2 bg-[#161416] border border-emerald-500/40 rounded-xl text-xs text-[#f8f9fa] focus:outline-none"
                        />
                        <input
                          type="text"
                          placeholder="CPR (National ID)"
                          value={newCustCpr}
                          onChange={(e) => setNewCustCpr(e.target.value)}
                          className="w-full px-3 py-2 bg-[#161416] border border-emerald-500/40 rounded-xl text-xs text-[#f8f9fa] focus:outline-none"
                        />
                      </div>
                      <input
                        type="text"
                        placeholder="Batch / Group Code (e.g. BLK-4)"
                        value={newCustBatch}
                        onChange={(e) => setNewCustBatch(e.target.value)}
                        className="w-full px-3 py-2 bg-[#161416] border border-emerald-500/40 rounded-xl text-xs text-[#f8f9fa] focus:outline-none"
                      />
                    </div>
                  )}

                  {/* Multi-Mess / Dual-Wallet Membership Checklist */}
                  <div className="pt-2 border-t border-[#2b272a] space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-black uppercase tracking-wider text-[#ced4da]">
                        Enroll in Mess / Camp Accounts (Multiple Allowed)
                      </label>
                      <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-indigo-300">
                        {selectedMessGroupIds.length} enrolled
                      </span>
                    </div>
                    <p className="text-[11px] text-[#adb5bd]">
                      Select all communal groups this customer eats with. A single member can belong to 2 or more mess accounts simultaneously.
                    </p>

                    {messGroupsList.length === 0 ? (
                      <p className="text-xs text-slate-400 italic">No mess groups found. Create one under Mess Mode.</p>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-1 border border-[#2b272a] rounded-xl bg-[#0b090a]">
                        {messGroupsList.map((g) => {
                          const isEnrolled = selectedMessGroupIds.includes(g.id);
                          return (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => {
                                setSelectedMessGroupIds((prev) => {
                                  const next = isEnrolled ? prev.filter((id) => id !== g.id) : [...prev, g.id];
                                  setPersonalMessGroupId(next[0] || '');
                                  return next;
                                });
                              }}
                              className={`p-2.5 rounded-xl border text-left transition flex items-center justify-between gap-2 cursor-pointer ${isEnrolled
                                ? 'bg-indigo-500/15 border-purple-400 text-purple-950 font-bold shadow-xs'
                                : 'bg-[#161416] border-[#2b272a] text-[#ced4da] hover:bg-[#221f21] font-medium'
                                }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div
                                  className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 border ${isEnrolled
                                    ? 'bg-purple-600 border-purple-600 text-white'
                                    : 'border-[#383336] bg-[#161416]'
                                    }`}
                                >
                                  {isEnrolled && <Check size={12} strokeWidth={3} />}
                                </div>
                                <div className="truncate">
                                  <div className="text-xs truncate">{g.group_name}</div>
                                  <div className="text-[10px] text-slate-400 font-normal">
                                    {g.memberCount || 0} members
                                  </div>
                                </div>
                              </div>
                              <Users size={14} className={isEnrolled ? 'text-purple-600 shrink-0' : 'text-slate-300 shrink-0'} />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Mess Mode */}
              {assignType === 'MESS' && (
                <div className="space-y-3 pt-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#adb5bd] mb-1">
                      Link to Existing Mess Group
                    </label>
                    <select
                      value={selectedMessGroupId}
                      onChange={(e) => {
                        setSelectedMessGroupId(e.target.value);
                        if (e.target.value) {
                          setNewMessGroupName('');
                          const matchedGroup = messGroupsList.find(g => g.id === e.target.value);
                          if (matchedGroup && Array.isArray(matchedGroup.members)) {
                            setMessMemberIds(matchedGroup.members.map((m: any) => m.id));
                          }
                        }
                      }}
                      className="w-full px-3.5 py-2.5 bg-[#0b090a] border border-[#383336] rounded-xl text-xs font-semibold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    >
                      <option value="">-- Or Create New Group Below --</option>
                      {messGroupsList.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.group_name} ({g.memberCount || 0} members)
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="relative flex py-1 items-center">
                    <div className="flex-grow border-t border-[#2b272a]"></div>
                    <span className="flex-shrink mx-3 text-[10px] font-black uppercase tracking-wider text-slate-400">OR</span>
                    <div className="flex-grow border-t border-[#2b272a]"></div>
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#adb5bd] mb-1">
                      Create New Mess Group Name
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Camp 4 Block B Mess"
                      value={newMessGroupName}
                      onChange={(e) => {
                        setNewMessGroupName(e.target.value);
                        if (e.target.value) setSelectedMessGroupId('');
                      }}
                      className="w-full px-3.5 py-2 bg-[#161416] border border-[#383336] rounded-xl text-xs font-semibold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>

                  {/* Worker Member Selection */}
                  <div className="pt-2 border-t border-[#2b272a]">
                    <div className="flex items-center justify-between mb-2">
                      <label className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                        Assign Worker Members ({messMemberIds.length} selected)
                      </label>
                      <span className="text-[11px] font-bold text-indigo-600">
                        Total Debt: {messMemberIds.reduce((sum, id) => sum + (Number(customersList.find(c => c.id === id)?.balance || 0)), 0).toFixed(3)} BHD
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="Filter workers by name, phone or CPR..."
                      value={assignMemberSearch}
                      onChange={(e) => setAssignMemberSearch(e.target.value)}
                      className="w-full px-3 py-1.5 mb-2 bg-[#0b090a] border border-[#2b272a] rounded-lg text-xs"
                    />
                    <div className="max-h-40 overflow-y-auto space-y-1.5 border border-[#2b272a] rounded-xl p-2 bg-[#0b090a]">
                      {customersList
                        .filter(c => !assignMemberSearch.trim() || (c.name || '').toLowerCase().includes(assignMemberSearch.toLowerCase()) || (c.cpr && c.cpr.includes(assignMemberSearch)) || (c.phone && c.phone.includes(assignMemberSearch)))
                        .map(c => {
                          const isChecked = messMemberIds.includes(c.id);
                          return (
                            <label key={c.id} className={`flex items-center justify-between p-2 rounded-lg cursor-pointer transition text-xs ${isChecked ? 'bg-indigo-500/15 border border-indigo-500/35 font-bold' : 'hover:bg-[#221f21] font-medium'}`}>
                              <div className="flex items-center gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={(e) => {
                                    if (e.target.checked) setMessMemberIds([...messMemberIds, c.id]);
                                    else setMessMemberIds(messMemberIds.filter(id => id !== c.id));
                                  }}
                                  className="rounded border-[#383336] text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                                />
                                <span>{c.name}</span>
                                {c.phone && <span className="text-[10px] text-slate-400">({c.phone})</span>}
                              </div>
                              <span className={`text-[11px] ${Number(c.balance || 0) > 0 ? 'text-rose-600 font-bold' : 'text-slate-400'}`}>
                                {Number(c.balance || 0).toFixed(3)} BHD
                              </span>
                            </label>
                          );
                        })}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Modal Actions */}
            <div className="mt-6 pt-4 border-t border-[#2b272a] flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowAssignModal(false)}
                className="px-4 py-2 text-xs font-bold text-[#adb5bd] hover:text-[#f8f9fa] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionLoading || !assignTagId.trim()}
                onClick={handleSaveAssignment}
                className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black rounded-xl shadow-lg transition flex items-center gap-2 cursor-pointer"
              >
                {actionLoading ? <RefreshCw className="animate-spin" size={14} /> : <Check size={14} />}
                <span>Activate & Link Card</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mess Group Roster & Members Management Modal */}
      {showMessRosterModal && selectedMessGroupForEdit && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="bg-[#161416] rounded-3xl max-w-xl w-full p-6 sm:p-8 shadow-2xl border border-[#2b272a] animate-in zoom-in-95 duration-150 max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-[#2b272a] pb-4 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-100 text-indigo-300 flex items-center justify-center font-bold">
                  <Users size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-black text-[#f8f9fa]">
                    {selectedMessGroupForEdit.id === 'new' ? 'Create New Mess Group' : `Manage Mess Roster: ${selectedMessGroupForEdit.group_name}`}
                  </h3>
                  <p className="text-xs text-[#adb5bd]">Add or remove worker members and bind shared NFC card</p>
                </div>
              </div>
              <button
                onClick={() => {
                  setShowMessRosterModal(false);
                  setSelectedMessGroupForEdit(null);
                }}
                className="p-2 text-slate-400 hover:text-[#adb5bd] rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-4 mt-5 overflow-y-auto flex-1 pr-1">
              {/* Group Name */}
              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#adb5bd] mb-1">
                  Mess / Camp Group Name *
                </label>
                <input
                  type="text"
                  placeholder="e.g. Camp 4 Room 12 Mess"
                  value={editGroupName}
                  onChange={(e) => setEditGroupName(e.target.value)}
                  className="w-full px-4 py-2.5 bg-[#0b090a] border border-[#383336] rounded-xl text-sm font-bold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Linked NFC Card */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                    Shared Physical NFC Tag UID (Optional)
                  </label>
                  <button
                    type="button"
                    onClick={scanStatus === 'WAITING' ? cancelRemoteScan : triggerRemoteScan}
                    className={`text-xs font-bold px-2.5 py-1 rounded-lg border transition flex items-center gap-1.5 cursor-pointer ${scanStatus === 'WAITING'
                      ? 'bg-[#221f21] border-[#383336] text-indigo-300 animate-pulse'
                      : 'bg-indigo-500/15 border-indigo-500/35 text-indigo-300 hover:bg-indigo-100'
                      }`}
                  >
                    <Radio size={13} className={scanStatus === 'WAITING' ? 'animate-ping' : ''} />
                    <span>{scanStatus === 'WAITING' ? 'Waiting for Tap...' : 'Scan via Sunmi'}</span>
                  </button>
                </div>
                <input
                  type="text"
                  placeholder="e.g. 04:8A:21:5A:F1:48:80 (Leave blank to remove card)"
                  value={editGroupTagId}
                  onChange={(e) => setEditGroupTagId(e.target.value)}
                  className="w-full px-4 py-2 bg-[#0b090a] border border-[#383336] rounded-xl text-xs font-mono font-bold text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Previous Book Balance Migration (Both New and Existing Mess Groups) */}
              <div className="p-4 bg-[#161416] border border-[#383336] rounded-2xl space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <BookOpen size={16} className="text-amber-600" />
                    <label className="block text-xs font-black uppercase tracking-wider text-[#ced4da]">
                      {selectedMessGroupForEdit.id === 'new' ? 'Previous Book Balance (Physical Ledger Debt)' : '+ Add Previous Book Balance (Physical Ledger Debt)'}
                    </label>
                  </div>
                  <span className="text-[10px] font-black uppercase text-indigo-300 bg-[#221f21] px-2 py-0.5 rounded-full border border-[#383336]">
                    Paper Book Migration
                  </span>
                </div>

                <div>
                  <div className="relative">
                    <span className="absolute left-3.5 top-2.5 text-xs font-black text-indigo-300 select-none">
                      BD
                    </span>
                    <input
                      type="number"
                      step="0.005"
                      min="0"
                      placeholder="0.000 (e.g. 45.600)"
                      value={editGroupPreviousBalance}
                      onChange={(e) => setEditGroupPreviousBalance(e.target.value)}
                      className="w-full pl-11 pr-4 py-2.5 bg-[#161416] border border-[#383336] rounded-xl text-sm font-black text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-amber-500 placeholder:text-[#6c757d] font-mono"
                    />
                  </div>
                  {selectedMessGroupForEdit.id !== 'new' && (
                    <p className="text-[11px] text-indigo-300 mt-1 font-medium">
                      Leave at 0.000 if not adding debt. If entered, it will be split equally with zero fils drift across selected members.
                    </p>
                  )}
                </div>

                {parseFloat(editGroupPreviousBalance) > 0 && (
                  <div className="space-y-2">
                    {editGroupMembers.length > 0 ? (
                      <div className="p-2.5 bg-emerald-500/15 border border-emerald-500/35 rounded-xl text-xs flex items-center justify-between text-emerald-300 font-bold">
                        <span>⚖️ Zero-Drift Split:</span>
                        <span className="font-mono font-black text-emerald-300">
                          BD {parseFloat(editGroupPreviousBalance).toFixed(3)} ÷ {editGroupMembers.length} = BD {(parseFloat(editGroupPreviousBalance) / editGroupMembers.length).toFixed(3)} / member
                        </span>
                      </div>
                    ) : (
                      <div className="p-2.5 bg-[#221f21] border border-[#383336] rounded-xl text-xs text-[#ced4da] font-bold flex items-center gap-1.5">
                        <span>⚠️</span>
                        <span>Please select at least 1 room member below to allocate this opening book balance.</span>
                      </div>
                    )}

                    <div>
                      <label className="block text-[11px] font-bold text-indigo-300 uppercase tracking-wider mb-1">
                        Opening Balance Note / Reference (Optional)
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Migration from paper book page 14"
                        value={editGroupDescription}
                        onChange={(e) => setEditGroupDescription(e.target.value)}
                        className="w-full px-3 py-2 bg-[#161416] border border-[#383336] rounded-xl text-xs text-[#f8f9fa] focus:outline-none focus:ring-2 focus:ring-amber-500"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Worker Members Selector */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                    Group Workers / Members ({editGroupMembers.length} Selected)
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const filtered = customersList.filter(c => !memberSearchQuery.trim() || (c.name || '').toLowerCase().includes(memberSearchQuery.toLowerCase()) || (c.cpr && c.cpr.includes(memberSearchQuery)));
                        const newIds = Array.from(new Set([...editGroupMembers, ...filtered.map(c => c.id)]));
                        setEditGroupMembers(newIds);
                      }}
                      className="text-[11px] font-bold text-indigo-600 hover:text-indigo-300 cursor-pointer"
                    >
                      Select All Filtered
                    </button>
                    <span className="text-slate-300">&bull;</span>
                    <button
                      type="button"
                      onClick={() => setEditGroupMembers([])}
                      className="text-[11px] font-bold text-rose-600 hover:text-rose-300 cursor-pointer"
                    >
                      Clear All
                    </button>
                  </div>
                </div>

                <div className="relative mb-2">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={14} />
                  <input
                    type="text"
                    placeholder="Search customers by name, phone, or CPR..."
                    value={memberSearchQuery}
                    onChange={(e) => setMemberSearchQuery(e.target.value)}
                    className="w-full pl-9 pr-3 py-1.5 bg-[#0b090a] border border-[#2b272a] rounded-xl text-xs"
                  />
                </div>

                <div className="max-h-60 overflow-y-auto space-y-1.5 border border-[#2b272a] rounded-xl p-2 bg-[#0b090a]">
                  {(() => {
                    const nameCounts = new Map<string, number>();
                    for (const cust of customersList) {
                      const norm = String(cust.name || '').trim().toUpperCase();
                      if (norm) nameCounts.set(norm, (nameCounts.get(norm) || 0) + 1);
                    }
                    return customersList
                      .filter(c => !memberSearchQuery.trim() || (c.name || '').toLowerCase().includes(memberSearchQuery.toLowerCase()) || (c.cpr && c.cpr.includes(memberSearchQuery)) || (c.phone && c.phone.includes(memberSearchQuery)))
                      .map(c => {
                        const isChecked = editGroupMembers.includes(c.id);
                        const isDupName = (nameCounts.get(String(c.name || '').trim().toUpperCase()) || 0) > 1;
                        const cardStr = c.cardUid || c.nfcCardId;
                        return (
                          <label key={c.id} className={`flex items-center justify-between p-2.5 rounded-xl cursor-pointer transition text-xs border ${isChecked ? 'bg-indigo-500/15 border-indigo-500/35 font-bold' : 'bg-[#161416] border-transparent hover:bg-[#221f21] font-medium'}`}>
                            <div className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={(e) => {
                                  if (e.target.checked) setEditGroupMembers([...editGroupMembers, c.id]);
                                  else setEditGroupMembers(editGroupMembers.filter(id => id !== c.id));
                                }}
                                className="rounded border-[#383336] text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                              />
                              <div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <p className="text-[#f8f9fa]">{c.name}</p>
                                  {c.phone && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#221f21] text-emerald-300 font-mono font-bold border border-[#2b272a]">
                                      {c.phone}
                                    </span>
                                  )}
                                  {isDupName && (
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-black uppercase">
                                      Duplicate Name
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 text-[10px] text-slate-400 font-normal mt-0.5">
                                  {cardStr && <span className="font-mono">Card: …{String(cardStr).slice(-4)}</span>}
                                  {c.cpr && <span>CPR: {c.cpr}</span>}
                                  {c.batchNo && <span>Batch: {c.batchNo}</span>}
                                </div>
                              </div>
                            </div>
                            <div className="text-right">
                              <span className={`text-xs ${Number(c.balance || 0) > 0 ? 'text-rose-600 font-black' : 'text-[#adb5bd] font-semibold'}`}>
                                {Number(c.balance || 0).toFixed(3)} BHD
                              </span>
                              <p className="text-[10px] text-slate-400">Personal Khata</p>
                            </div>
                          </label>
                        );
                      });
                  })()}
                </div>
              </div>

              {/* Group Entity Debt & Enrolled Workers Box */}
              <div className="p-4 bg-indigo-500/15 border border-indigo-500/30 rounded-2xl flex items-center justify-between">
                <div>
                  <p className="text-[11px] font-black uppercase tracking-wider text-indigo-300">Communal Mess Account Debt</p>
                  <p className="text-xs text-indigo-300">Independent entity balance • {editGroupMembers.length} active roster workers</p>
                </div>
                <div className="text-right">
                  <p className="text-xl font-black text-indigo-300">
                    {Number(selectedMessGroupForEdit?.totalBalance ?? 0).toFixed(3)} <span className="text-xs font-bold text-indigo-600">BHD</span>
                  </p>
                  <p className="text-[10px] text-[#adb5bd] font-semibold">
                    Equal Share: {Number(((Number(selectedMessGroupForEdit?.totalBalance ?? 0)) / Math.max(1, editGroupMembers.length)).toFixed(3))} BHD / worker
                  </p>
                </div>
              </div>
            </div>

            {/* Modal Actions */}
            <div className="mt-5 pt-4 border-t border-[#2b272a] flex items-center justify-end gap-3 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setShowMessRosterModal(false);
                  setSelectedMessGroupForEdit(null);
                }}
                className="px-4 py-2 text-xs font-bold text-[#adb5bd] hover:text-[#f8f9fa] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionLoading || !editGroupName.trim()}
                onClick={handleSaveMessRoster}
                className="px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-black rounded-xl shadow-lg transition flex items-center gap-2 cursor-pointer"
              >
                {actionLoading ? <RefreshCw className="animate-spin" size={14} /> : <Check size={14} />}
                <span>{selectedMessGroupForEdit.id === 'new' ? 'Create Mess Group' : 'Save Mess Roster'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Customer Book Balance Modal */}
      {bookBalanceCustomer && (
        <AddCustomerBookBalanceModal
          customer={bookBalanceCustomer}
          apiBase={apiBase}
          onClose={() => setBookBalanceCustomer(null)}
          onSuccess={(updatedCustomer) => {
            setBookBalanceCustomer(null);
            loadCardsData();
            showNotification('success', `Added book balance to ${updatedCustomer.name || bookBalanceCustomer.name}`);
          }}
        />
      )}
    </div>
  );
}
