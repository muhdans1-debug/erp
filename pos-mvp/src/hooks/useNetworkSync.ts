// pos-mvp/src/hooks/useNetworkSync.ts
import { useEffect, useState, useRef } from 'react';
import { pushOfflineSales, scheduleOutboxFlush } from '../services/syncService';
import { getApiBaseUrl, getResilientApiCandidates, DEFAULT_EDGE_API_URL, CLOUD_GATEWAY_URL, LAN_SERVER_URL, discoverMasterServerIp, isLocalPosBackendOrigin, isIsolatedNonFlagshipStore, hasExplicitStoreBinding } from '../utils/apiConfig';
import { syncClockWithMasterServer, updateClockOffsetFromHeartbeat } from '../utils/time';
import { showTransactionNotification } from '../utils/pushNotification';

/**
 * Robust network probe that never crashes on older Android WebViews
 */
const fetchWithTimeout = async (url: string, timeoutMs: number = 2500, options?: RequestInit): Promise<Response> => {
  let timer: any;
  const timeoutPromise = new Promise<Response>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
  });
  try {
    const res = await Promise.race([fetch(url, options), timeoutPromise]);
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
};

/**
 * Headless Network & Offline Synchronization Hook with Cloud DR Fallback
 * Decouples WebSocket connections, heartbeat auto-reconnects, and background
 * offline sales synchronization from the React UI render tree.
 * Automatically initiates a 60-second outage watchdog to offer Cloudflare Emergency Mode.
 */
export const updateCounterArrivalState = async (
  id: string,
  status: 'DELIVERED' | 'LINKED' | 'DISMISSED',
  terminalId?: string
): Promise<void> => {
  if (!id) return;
  const term = terminalId || (typeof localStorage !== 'undefined' ? (localStorage.getItem('terminal_id') || 'T1') : 'T1');
  const candidates = getResilientApiCandidates();
  const payload = JSON.stringify({ status, terminalId: term });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-pos-client': 'store-pos'
  };
  await Promise.allSettled(
    candidates.map((base) =>
      fetchWithTimeout(`${base}/api/khata/counter-queue/${encodeURIComponent(id)}/state`, 2500, {
        method: 'POST',
        headers,
        body: payload
      }).catch(() => null)
    )
  );
};

export interface UseNetworkSyncOptions {
  enableTransport?: boolean;
}

export const useNetworkSync = (
  masterIp: string,
  onMessage?: (data: any) => void,
  options: UseNetworkSyncOptions = {}
) => {
  const enableTransport = options.enableTransport !== false;
  const [isServerOnline, setIsServerOnline] = useState(true);
  const [isCloudModeActive, setIsCloudModeActive] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('IS_CLOUD_DR_ACTIVE') === 'true';
    }
    return false;
  });
  const [showDrPrompt, setShowDrPrompt] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const onMessageRef = useRef(onMessage);
  const disconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  const isAndroid = typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);
  let cleanIp = (masterIp || '').replace(/^https?:\/\//, '').replace(/:[0-9]+.*$/, '').replace(/\/.*$/, '').trim();
  if (!cleanIp || (isAndroid && (cleanIp === 'localhost' || cleanIp === '127.0.0.1'))) {
    cleanIp = 'askar-edge-api.layali-askar-pos.workers.dev';
  }

  const getProbeCandidates = () => {
    const resilient = getResilientApiCandidates();
    if (isCloudModeActive) {
      return [DEFAULT_EDGE_API_URL, CLOUD_GATEWAY_URL, ...resilient].filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);
    }
    return resilient;
  };

  const checkServerHealth = async (): Promise<boolean> => {
    if (!hasExplicitStoreBinding()) return false;
    const bases = getProbeCandidates();
    for (const base of bases) {
      try {
        const probe = await fetchWithTimeout(`${base}/api/health`, 2000);
        if (probe.ok) return true;
      } catch {}
    }
    // If all configured candidates fail, attempt autonomous subnet / mDNS discovery
    try {
      const discovered = await discoverMasterServerIp();
      if (discovered) return true;
    } catch {}

    return false;
  };

  useEffect(() => {
    // Non-transport subscribers (e.g. CheckoutScreen) listen to the singleton coordinator's window bus
    // instead of opening duplicate WebSockets or racing on /present-at-counter ACKs.
    if (!enableTransport) {
      if (typeof window === 'undefined') return;
      const forwardEvent = (ev: Event) => {
        const detail = (ev as CustomEvent)?.detail;
        if (detail) onMessageRef.current?.(detail);
      };
      const forwardCounterQueue = (ev: Event) => {
        const detail = (ev as CustomEvent)?.detail;
        if (detail) onMessageRef.current?.({ ...detail, type: 'COUNTER_QUEUE_SYNC' });
      };
      const forwardFreeze = (ev: Event) => {
        const detail = (ev as CustomEvent)?.detail;
        if (detail) onMessageRef.current?.({ ...detail, type: 'CUSTOMER_FREEZE_CHANGED' });
      };
      window.addEventListener('master-ws-message', forwardEvent);
      window.addEventListener('counter-queue-sync', forwardCounterQueue);
      window.addEventListener('customer-freeze-changed', forwardFreeze);
      return () => {
        window.removeEventListener('master-ws-message', forwardEvent);
        window.removeEventListener('counter-queue-sync', forwardCounterQueue);
        window.removeEventListener('customer-freeze-changed', forwardFreeze);
      };
    }

    let isMounted = true;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;

    // Check if connecting directly to Cloudflare Edge Gateway
    const isEdgeGateway = cleanIp.includes('.workers.dev') || cleanIp.includes('layali-askar-pos');

    // 1. Establish WebSocket Connection (Connecting to local Master POS or LAN IP with dedicated WS daemon)
    const connectWs = () => {
      if (!isMounted) return;

      try {
        let wsTarget = cleanIp;
        if (isEdgeGateway) {
          // If host is Cloudflare Edge, connect WS to current browser host or LAN Master POS
          if (typeof window !== 'undefined' && window.location.hostname && !window.location.hostname.includes('workers.dev')) {
            wsTarget = isLocalPosBackendOrigin() ? window.location.host : `${window.location.hostname}:3000`;
          } else {
            wsTarget = isIsolatedNonFlagshipStore() ? '' : '192.168.8.45:3000';
          }
        } else if (!wsTarget.includes(':') && !wsTarget.endsWith('.ts.net')) {
          wsTarget = `${wsTarget}:3000`;
        }
        if (!wsTarget) return;

        const isSecureWs = typeof window !== 'undefined' && window.location.protocol === 'https:' && !wsTarget.startsWith('192.168.') && !wsTarget.startsWith('localhost');
        const wsUrl = `${isSecureWs ? 'wss:' : 'ws:'}//${wsTarget.replace(/^wss?:\/\//, '')}/ws`;
        console.log(`🔌 [WS NetworkSync] Connecting to: ${wsUrl}`);
        const ws = new WebSocket(wsUrl);

        let heartbeatInterval: any = null;
        const sendHeartbeat = () => {
          if (ws.readyState === WebSocket.OPEN) {
            const currentTerm = localStorage.getItem('terminal_id') || (isAndroid ? 'REG-01-SUNMI' : 'REG-01-COUNTER');
            const pendingSales = Number(localStorage.getItem('pending_sales_count') || 0);
            try {
              ws.send(JSON.stringify({
                type: 'TERMINAL_HEARTBEAT',
                terminalId: currentTerm,
                timestamp: Date.now(),
                pendingOfflineSales: pendingSales,
                appVersion: '1.4.2',
                peripherals: {
                  printer: (window as any).__printerOffline ? 'OFFLINE' : 'READY',
                  scanner: 'READY',
                  drawer: 'CLOSED',
                  customerScreen: 'SYNCHRONIZED'
                }
              }));
            } catch (_) {}
          }
        };

        ws.onopen = () => {
          if (typeof window !== 'undefined') {
            (window as any).__posWebSocket = ws;
          }
          syncClockWithMasterServer().catch(() => {});
          sendHeartbeat();
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          heartbeatInterval = setInterval(sendHeartbeat, 10000);

          if (isMounted) {
            setIsServerOnline(true);
            setShowDrPrompt(false);
            if (disconnectTimer.current) {
              clearTimeout(disconnectTimer.current);
              disconnectTimer.current = null;
            }
          }
        };

        ws.onclose = async () => {
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          if (typeof window !== 'undefined' && (window as any).__posWebSocket === ws) {
            (window as any).__posWebSocket = null;
          }
          if (!isMounted) return;

          // Before declaring server offline, probe local HTTP health across candidates
          const httpHealthy = await checkServerHealth();

          if (httpHealthy) {
            setIsServerOnline(true);
            setShowDrPrompt(false);
            if (disconnectTimer.current) {
              clearTimeout(disconnectTimer.current);
              disconnectTimer.current = null;
            }
          } else {
            setIsServerOnline(false);

            // If disconnected for 60 seconds without reconnection AND HTTP is down, trigger DR prompt
            if (!disconnectTimer.current) {
              disconnectTimer.current = setTimeout(async () => {
                if (!isMounted) return;
                const checkHealthy = await checkServerHealth();
                if (checkHealthy) {
                  setIsServerOnline(true);
                  setShowDrPrompt(false);
                  return;
                }
                setShowDrPrompt(true);
              }, 60000);
            }
          }

          // Auto-reconnect after 5 seconds without freezing the UI
          reconnectTimeout = setTimeout(connectWs, 5000);
        };

        ws.onerror = async () => {
          if (!isMounted) return;
          const isHealthy = await checkServerHealth();
          if (isHealthy) {
            setIsServerOnline(true);
            setShowDrPrompt(false);
            return;
          }
          setIsServerOnline(false);
        };

        ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data?.serverEpoch) {
              updateClockOffsetFromHeartbeat(data.serverEpoch);
            }
            if (data.type === 'PING') {
              try {
                ws.send(JSON.stringify({ type: 'PONG', clientEpoch: Date.now() }));
              } catch {}
              return;
            }
            if (data.type === 'SALE_COMPLETED') {
              console.log('Remote sale synced:', data.payload);
            }
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('master-ws-message', { detail: data }));

              const currentTerm = localStorage.getItem('terminal_id') || 'T1';
              const targetTerm = data.terminalId || data.payload?.terminalId || 'ALL';
              const isTargetedToUs = targetTerm === 'ALL' || targetTerm === currentTerm;

              if (data.type === 'PRINT_REQUEST') {
                window.dispatchEvent(new CustomEvent('sunmi-remote-print', { detail: data.payload }));
              } else if (data.type === 'TRANSACTION_NOTIFICATION' && data.payload) {
                // Centralized Push Notification for all transactions across the retail network
                showTransactionNotification(data.payload).catch(() => {});
                window.dispatchEvent(new CustomEvent('pwa-transaction-notification', { detail: data.payload }));
              } else if (data.type === 'PRINT_KHATA_STATEMENT') {
                window.dispatchEvent(new CustomEvent('sunmi-remote-print-statement', { detail: data.payload }));
              } else if (data.type === 'NFC_ASSIGNED') {
                window.dispatchEvent(new CustomEvent('sunmi-nfc-assigned', { detail: data.payload }));
              } else if (isTargetedToUs && (data.type === 'REMOTE_DRAWER_KICK' || data.type === 'DRAWER_KICK' || data.command === 'DRAWER_KICK')) {
                window.dispatchEvent(new CustomEvent('sunmi-remote-drawer-kick', { detail: data.payload || data }));
              } else if (isTargetedToUs && data.type === 'REMOTE_CLEAR_CART') {
                window.dispatchEvent(new CustomEvent('sunmi-remote-clear-cart'));
              } else if (isTargetedToUs && data.type === 'REMOTE_LOCK_REGISTER') {
                window.dispatchEvent(new CustomEvent('sunmi-remote-lock'));
              } else if (data.type === 'BENEFIT_PAY_SUCCESS' || data.type === 'REMOTE_BENEFIT_PAY_SUCCESS') {
                window.dispatchEvent(new CustomEvent('sunmi-remote-benefit-success', { detail: data.payload || data }));
              } else if (data.type === 'SYSTEM_ALERT_EVENT' && data.payload) {
                window.dispatchEvent(new CustomEvent('system-alert-event', { detail: data.payload }));
              } else if (data.type === 'TERMINAL_RESYNC_REQUEST') {
                console.log('🔄 [WS NetworkSync] Received fleet re-sync request from Master POS, flushing offline queues...');
                pushOfflineSales(isCloudModeActive ? 'cloud-dr' : cleanIp).catch(() => {});
              } else if (isTargetedToUs && (data.type === 'FLEET_RELOAD_COMMAND' || data.type === 'CLIENT_RELOAD' || data.type === 'FLEET_RELOAD' || data.type === 'RELOAD')) {
                console.log('🔄 [WS NetworkSync] Received remote reload trigger via Unified WS Bus, refreshing...');
                window.location.reload();
              } else if (data.type === 'COUNTER_QUEUE_SYNC' && Array.isArray(data.queue)) {
                window.dispatchEvent(new CustomEvent('counter-queue-sync', { detail: data }));
              } else if (data.type === 'CUSTOMER_AT_COUNTER' && data.customer) {
                window.dispatchEvent(new CustomEvent('customer-at-counter', { detail: data }));
              } else if (data.type === 'BIND_REQUESTS_SYNC' && Array.isArray(data.requests)) {
                window.dispatchEvent(new CustomEvent('bind-requests-sync', { detail: data }));
              } else if (data.type === 'CUSTOMER_FREEZE_CHANGED' && data.customerId) {
                window.dispatchEvent(new CustomEvent('customer-freeze-changed', { detail: data }));
              }
            }
            onMessageRef.current?.(data);
          } catch {}
        };

        wsRef.current = ws;
      } catch {
        if (isMounted) {
          setIsServerOnline(false);
          if (!disconnectTimer.current) {
            disconnectTimer.current = setTimeout(() => {
              if (isMounted) setShowDrPrompt(true);
            }, 60000);
          }
          reconnectTimeout = setTimeout(connectWs, 5000);
        }
      }
    };

    // 1b. Initiate WebSocket bus connection (auto-routes to local LAN master 192.168.8.45:3000 if edge gateway is configured)
    connectWs();

    // 2. Background Offline Sync Polling (30s safety net; checkout triggers immediate scheduleOutboxFlush)
    const syncInterval = setInterval(async () => {
      if (!hasExplicitStoreBinding()) return;
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        const canSync = isCloudModeActive || isServerOnline || (typeof navigator !== 'undefined' && navigator.onLine);
        if (canSync) {
          const syncedCount = await pushOfflineSales(isCloudModeActive ? 'cloud-dr' : cleanIp);
          if (syncedCount > 0) {
            console.log(`Synced ${syncedCount} offline sales to ${isCloudModeActive ? 'Cloudflare DR' : 'master'}.`);
          }
        }
      }
    }, 30000);

    // 2b. Background HTTP Heartbeat (20s) + LAN Auto-Heal (never stay trapped on Edge after temporary blip)
    const checkHealth = async () => {
      if (!isMounted || !hasExplicitStoreBinding()) return;
      const isHealthy = await checkServerHealth();
      if (isHealthy) {
        setIsServerOnline(true);
        setShowDrPrompt(false);
        if (disconnectTimer.current) {
          clearTimeout(disconnectTimer.current);
          disconnectTimer.current = null;
        }
        // If not intentionally in Cloud DR mode (and not isolated sandbox/tenant), heal sticky Edge override back to fast LAN master
        if (!isCloudModeActive && !isIsolatedNonFlagshipStore() && typeof window !== 'undefined') {
          const currentMaster = localStorage.getItem('master_server_url') || '';
          if (currentMaster.includes('.workers.dev')) {
            try {
              const lanRes = await fetchWithTimeout(`${LAN_SERVER_URL}/api/health`, 1200);
              if (lanRes.ok) {
                localStorage.setItem('master_server_url', LAN_SERVER_URL);
                localStorage.setItem('server_ip', '192.168.8.45');
                console.log('⚡ [LAN Auto-Heal] Switched active endpoint back to fast LAN master:', LAN_SERVER_URL);
              }
            } catch {}
          }
        }
      } else {
        setIsServerOnline(false);
      }
    };
    checkHealth();
    let healthTick = 0;
    const httpHealthInterval = setInterval(() => {
      healthTick++;
      // Thin Counter Mode: when WebSocket is already OPEN, only run HTTP health safety check every 60s (was 20s)
      const wsOpen = wsRef.current?.readyState === WebSocket.OPEN;
      if (wsOpen && healthTick % 3 !== 0) return;
      void checkHealth();
    }, 20000);

    const handleOnlineFlush = () => {
      scheduleOutboxFlush(150);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnlineFlush);
    }

    // 2c. Authoritative Counter Arrival Queue & Fallback Poller (3.5 seconds)
    // Never stops early on empty local response unless local Lenovo bridge explicitly confirms Edge is synced.
    let lastCounterBeaconTs = 0;
    const seenDeliveredIds = new Set<string>();
    const pollCounterBeacon = async () => {
      if (!isMounted || (typeof document !== 'undefined' && document.hidden) || !hasExplicitStoreBinding()) return;
      const candidates = getProbeCandidates();
      const term = (typeof localStorage !== 'undefined' ? localStorage.getItem('terminal_id') : null) || 'T1';
      const posHeaders = { 'x-pos-client': 'store-pos' };

      const enrichCustomerLocal = async (cust: any) => {
        if (!cust?.id || (cust.messes && cust.messes.length > 0)) return cust;
        try {
          const localRes = await fetchWithTimeout(`${getApiBaseUrl()}/api/customers/by-card/${encodeURIComponent(cust.id)}`, 1500);
          if (localRes.ok) {
            const localData = await localRes.json();
            const localCust = localData?.customer || localData;
            if (localCust && (localCust.hasMessGroup || (localCust.messes && localCust.messes.length > 0))) {
              return {
                ...localCust,
                ...cust,
                messes: localCust.messes || cust.messes,
                hasMessGroup: localCust.hasMessGroup !== undefined ? localCust.hasMessGroup : cust.hasMessGroup,
                isDual: localCust.isDual !== undefined ? localCust.isDual : cust.isDual,
                isMultiMess: localCust.isMultiMess !== undefined ? localCust.isMultiMess : cust.isMultiMess,
                messGroup: localCust.messGroup || cust.messGroup,
                group_name: localCust.group_name || cust.group_name,
                messName: localCust.messName || cust.messName,
                mess_id: localCust.mess_id || cust.mess_id,
                members: localCust.members || cust.members,
                memberCount: localCust.memberCount || cust.memberCount,
                messShare: localCust.messShare !== undefined ? localCust.messShare : cust.messShare,
                personalBalance: localCust.personalBalance !== undefined ? localCust.personalBalance : cust.personalBalance
              };
            }
          }
        } catch {}
        return cust;
      };

      for (const base of candidates) {
        try {
          let res = await fetchWithTimeout(`${base}/api/khata/counter-queue/pending?t=${Date.now()}`, 2200, { headers: posHeaders });
          if (res.status === 404) {
            // Legacy N-1 endpoint fallback
            res = await fetchWithTimeout(`${base}/api/khata/present-at-counter/latest?t=${Date.now()}`, 2000, { headers: posHeaders });
          }
          if (!res.ok) continue;

          const data = await res.json().catch(() => ({}));
          const rawQueue: any[] = Array.isArray(data?.queue)
            ? data.queue
            : (data?.beacon?.customer ? [{ id: data.beacon.id || 'active_beacon', customer: data.beacon.customer, terminalId: data.beacon.terminalId || 'T1', timestamp: data.beacon.timestamp || Date.now(), status: data.beacon.status || 'PENDING' }] : []);

          if (rawQueue.length > 0) {
            const enrichedQueue: any[] = [];
            for (const qItem of rawQueue) {
              if (!qItem?.customer) continue;
              const enrichedCust = await enrichCustomerLocal(qItem.customer);
              const itemId = String(qItem.id || `bcn_${qItem.timestamp || Date.now()}`);
              const normalizedItem = { ...qItem, id: itemId, customer: enrichedCust };
              enrichedQueue.push(normalizedItem);

              const tsNum = Number(qItem.timestamp || 0);
              if (!seenDeliveredIds.has(itemId) && qItem.status === 'PENDING') {
                seenDeliveredIds.add(itemId);
                if (tsNum > lastCounterBeaconTs) lastCounterBeaconTs = tsNum;
                fetchWithTimeout(`${base}/api/khata/counter-queue/${encodeURIComponent(itemId)}/state`, 2000, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-pos-client': 'store-pos' },
                  body: JSON.stringify({ status: 'DELIVERED', terminalId: term })
                }).catch(() => {});

                const eventData = {
                  type: 'CUSTOMER_AT_COUNTER',
                  id: itemId,
                  customer: enrichedCust,
                  terminalId: qItem.terminalId || 'T1',
                  timestamp: tsNum
                };
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('customer-at-counter', { detail: eventData }));
                  window.dispatchEvent(new CustomEvent('master-ws-message', { detail: eventData }));
                }
                onMessageRef.current?.(eventData);
              }
            }

            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('counter-queue-sync', { detail: { queue: enrichedQueue } }));
            }
            break;
          }

          // Only stop scanning secondary candidates if this server's Edge bridge is confirmed healthy or we reached Edge itself
          const isEdgeHost = base.includes('.workers.dev') || base === DEFAULT_EDGE_API_URL;
          const bridgeHealthy = Boolean(data?.bridgeMeta?.edgeHealthy);
          if (isEdgeHost || bridgeHealthy) {
            break;
          }
        } catch {}
      }
    };
    const counterBeaconInterval = setInterval(() => {
      // Thin Counter Mode: WebSocket already pushes CUSTOMER_AT_COUNTER live; only poll when WS is down
      if (wsRef.current?.readyState === WebSocket.OPEN) return;
      void pollCounterBeacon();
    }, 8000);
    const onVisibilityWake = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        pollCounterBeacon().catch(() => {});
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityWake);
    }

    // 3. Cleanup on unmount
    return () => {
      isMounted = false;
      if (disconnectTimer.current) {
        clearTimeout(disconnectTimer.current);
        disconnectTimer.current = null;
      }
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      clearInterval(syncInterval);
      clearInterval(httpHealthInterval);
      clearInterval(counterBeaconInterval);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnlineFlush);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityWake);
      }
    };
  }, [cleanIp, isCloudModeActive, enableTransport]);

  // Determine active API base dynamically from unified config
  const activeApiBase = getApiBaseUrl();

  const toggleCloudMode = (active: boolean) => {
    setIsCloudModeActive(active);
    if (typeof window !== 'undefined') {
      localStorage.setItem('IS_CLOUD_DR_ACTIVE', active ? 'true' : 'false');
    }
  };

  return {
    isServerOnline,
    showDrPrompt,
    setShowDrPrompt,
    isCloudModeActive,
    setIsCloudModeActive: toggleCloudMode,
    activeApiBase
  };
};
