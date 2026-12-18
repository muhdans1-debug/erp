import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { db } from '../db.js';
import { getAllCustomersWithBalances, getCustomerWithBalanceById, fetchMessGroupDetails, syncCustomerMessMemberships, syncPersonalNfcCardRegistry } from './khata.js';
import { verifyManagerPin, isManagerAuthorized, isPosOrStaffAuthorized } from '../middleware/auth.js';
import { extractCustomerLookupToken } from '../shared/scanClassifier.js';
import {
  enqueueLocalCounterBeacon,
  listLocalCounterQueue,
  updateLocalCounterBeaconState,
  mirrorCounterStateToEdge,
  getBridgeStatus,
  broadcastBridgeWsEvent
} from '../services/counterBridge.js';
import { mirrorCustomerToCloud, mirrorMessGroupToCloud, mirrorMessGroupRosterToCloud, mirrorMessCardToCloud, mirrorMessGroupTombstoneToCloud, mirrorLedgerEntryToCloud, recordOutboxEvent } from '../services/cloudSync.js';

// Helper to resolve an NFC tag UID to either a DUAL (Personal + Mess), PERSONAL customer, or generic MESS group
const resolveNfcTagDetails = async (uid) => {
  if (!uid || typeof uid !== 'string') return null;
  const cleanInput = extractCustomerLookupToken(uid);

  let customer = null;

  // 0. Direct UUID, ID, CPR or phone lookup (Digital Khata Pass scan)
  try {
    const digitsOnly = cleanInput.replace(/\D/g, '');
    const withPlus973 = digitsOnly.length >= 8 ? `+973${digitsOnly.slice(-8)}` : cleanInput;
    const withoutPlus = digitsOnly.length >= 8 ? digitsOnly.slice(-8) : cleanInput;

    const directRes = await db.execute({
      sql: `SELECT id FROM Customer 
            WHERE id = ? 
               OR LOWER(id) = LOWER(?)
               OR (LENGTH(?) >= 6 AND LOWER(id) LIKE LOWER(?) || '%')
               OR phone = ? 
               OR phone = ?
               OR phone = ?
               OR (LENGTH(?) >= 8 AND phone LIKE '%' || ?)
               OR cpr = ?
               OR (LENGTH(?) >= 7 AND cpr LIKE '%' || ?)
               OR access_token = ?
            LIMIT 1`,
      args: [
        cleanInput, 
        cleanInput, 
        cleanInput, cleanInput,
        cleanInput, 
        withPlus973, 
        withoutPlus, 
        withoutPlus, withoutPlus,
        cleanInput,
        digitsOnly, digitsOnly,
        cleanInput
      ]
    });
    if (directRes.rows?.[0]?.id) {
      customer = await getCustomerWithBalanceById(directRes.rows[0].id);
    }
  } catch (err) {
    console.warn('Direct customer pass lookup note:', err?.message);
  }

  const cleanUid = cleanInput.toUpperCase();
  const cleanNoColon = cleanUid.replace(/[:\-]/g, '');

  let nfcCard = null;

  // 1. Check NfcCard (for communal MESS cards) + prioritize authoritative Customer card columns over stale NfcCard rows
  if (!customer && cleanNoColon.length >= 4) {
    try {
      const res = await db.execute({
        sql: `
          SELECT tag_id, card_type, customer_id, mess_id 
          FROM NfcCard 
          WHERE UPPER(tag_id) = ? 
             OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?
          LIMIT 1
        `,
        args: [cleanUid, cleanNoColon]
      });
      if (res.rows && res.rows.length > 0) {
        nfcCard = res.rows[0];
      }
    } catch (err) {
      console.warn('NfcCard check note:', err?.message);
    }

    const isPureMessTag = Boolean(nfcCard && String(nfcCard.card_type || '').toUpperCase() === 'MESS' && !nfcCard.customer_id && nfcCard.mess_id);

    if (!isPureMessTag) {
      // Authoritative direct SQL lookup on Customer columns first so reassigned cards are never hijacked by stale NfcCard rows
      try {
        const cardRes = await db.execute({
          sql: `SELECT id FROM Customer 
                WHERE UPPER(COALESCE(nfcCardId, '')) = ? 
                   OR UPPER(COALESCE(cardUid, '')) = ? 
                   OR UPPER(COALESCE(nfc_card_id, '')) = ? 
                   OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ? 
                   OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ? 
                   OR REPLACE(REPLACE(UPPER(COALESCE(nfc_card_id, '')), ':', ''), '-', '') = ?
                ORDER BY COALESCE(is_active, 1) DESC
                LIMIT 1`,
          args: [cleanUid, cleanUid, cleanUid, cleanNoColon, cleanNoColon, cleanNoColon]
        });
        
        if (cardRes.rows?.[0]?.id) {
          customer = await getCustomerWithBalanceById(cardRes.rows[0].id);
        }
      } catch (e) {
        console.warn('Direct NFC SQL lookup note:', e?.message);
      }
    }

    if (!customer && nfcCard && nfcCard.customer_id) {
      customer = await getCustomerWithBalanceById(nfcCard.customer_id);
    }
  }

  // Look up all messes this customer belongs to (from MessMember and legacy mess_id)
  let customerMesses = [];
  if (customer) {
    try {
      const mRes = await db.execute({
        sql: `SELECT DISTINCT g.id, g.group_name 
              FROM MessMember mm
              JOIN MessGroup g ON mm.mess_id = g.id
              WHERE mm.customer_id = ? AND mm.is_active = 1
                AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
              UNION
              SELECT g.id, g.group_name
              FROM Customer c
              JOIN MessGroup g ON c.mess_id = g.id
              WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
                AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
                AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
              ORDER BY group_name ASC`,
        args: [customer.id, customer.id]
      });
      for (const row of mRes.rows || []) {
        const d = await fetchMessGroupDetails(row.id);
        if (d) customerMesses.push(d);
      }
    } catch { }
  }

  // 4. Determine mess group ID (from customerMesses OR nfcCard.mess_id)
  const primaryMess = customerMesses[0] || (nfcCard?.mess_id ? await fetchMessGroupDetails(nfcCard.mess_id) : null);

  // CASE A: DUAL-WALLET or MULTI-MESS (Customer identified AND belongs to 1 or more Mess Groups)
  if (customer && (customerMesses.length > 0 || primaryMess)) {
    const rawMessShare = customer.messShare !== undefined && customer.messShare !== null
      ? Math.max(0, Number(customer.messShare))
      : (primaryMess?.equalSplitShare !== undefined ? Number(primaryMess.equalSplitShare) : 0);
    const resolvedMessShare = Number(rawMessShare.toFixed(3));
    const resolvedMessGroupTotal = Number((customer.messGroupTotal || primaryMess?.totalBalance || 0).toFixed(3));
    const resolvedMemberCount = Number(customer.messMemberCount || primaryMess?.memberCount || (primaryMess?.members?.length || 1));
    const currentBal = Number(customer.currentBalance ?? customer.balance ?? 0);
    const personalBal = customer.personalBalance !== undefined && customer.personalBalance !== null
      ? Number(customer.personalBalance)
      : Math.max(0, Number((currentBal - resolvedMessShare).toFixed(3)));

    return {
      ...customer,
      currentBalance: currentBal,
      balance: currentBal,
      personalBalance: personalBal,
      messShare: resolvedMessShare,
      messGroupTotal: resolvedMessGroupTotal,
      mess_group_total: resolvedMessGroupTotal,
      messTotal: resolvedMessGroupTotal,
      mess_total: resolvedMessGroupTotal,
      messMemberCount: resolvedMemberCount,
      hasMessGroup: true,
      isDual: true,
      isMultiMess: customerMesses.length > 1,
      messes: customerMesses,
      isMess: false, // Default to personal or ready to choose
      card_type: customerMesses.length > 1 ? 'MULTI_MESS' : 'DUAL',
      tag_id: cleanUid,
      mess_id: primaryMess?.id,
      group_name: primaryMess?.group_name,
      messGroup: primaryMess,
      members: primaryMess?.members,
      memberCount: resolvedMemberCount,
      shopper: {
        id: customer.id,
        name: customer.name
      }
    };
  }

  // CASE B: Pure Personal Customer (Not linked to any Mess Group)
  if (customer && customerMesses.length === 0 && !primaryMess) {
    return {
      ...customer,
      personalBalance: customer.currentBalance,
      hasMessGroup: false,
      isDual: false,
      isMultiMess: false,
      messes: [],
      isMess: false,
      card_type: 'PERSONAL',
      tag_id: cleanUid
    };
  }

  // CASE C: Pure Mess Group Card (Generic group card, no specific individual assigned)
  if (!customer && primaryMess) {
    return {
      isMess: true,
      hasMessGroup: true,
      isDual: false,
      isMultiMess: false,
      messes: [primaryMess],
      card_type: 'MESS',
      tag_id: cleanUid,
      mess_id: primaryMess.id,
      group_name: primaryMess.group_name,
      id: `mess_${primaryMess.id}`,
      name: `👥 ${primaryMess.group_name}`,
      members: primaryMess.members,
      memberCount: primaryMess.memberCount,
      currentBalance: primaryMess.totalBalance
    };
  }

  return null;
};



export { resolveNfcTagDetails };

export default async function hardwareRoutes(fastify, options) {
  let latestNfcScanEvent = null;

  // --- NFC Card, Mess Groups, and Relay Hardware Routes ---
// 2. NFC Customer Lookup (by card UID) - Upgraded to resolve PERSONAL, MESS, and DUAL-WALLET cards
const handleNfcLookup = async (request, reply) => {
  try {
    const { uid } = request.params;
    if (!uid) {
      return reply.status(400).send({ success: false, error: 'UID is required' });
    }
    const resolved = await resolveNfcTagDetails(uid);
    if (!resolved) {
      return reply.status(404).send({ success: false, error: 'Unregistered Card', tag_id: uid });
    }

    return { success: true, customer: resolved, ...resolved };
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'NFC lookup failed' });
  }
};

fastify.get('/api/customers/nfc/:uid', handleNfcLookup);

// (latestNfcScanEvent initialized above)

// Remote NFC Hardware Relay endpoint (called by Sunmi terminal over Wi-Fi/RJ45)
fastify.post('/api/nfc/relay', async (request, reply) => {
  try {
    const { tag_id, id, customer } = request.body || {};
    const cleanId = (tag_id || id || '').trim().toUpperCase();
    if (!cleanId) {
      return reply.status(400).send({ success: false, error: 'tag_id is required' });
    }

    console.log(`📡 [Fastify NFC Relay] Card tapped on Sunmi: ${cleanId}`);

    // Resolve customer if not passed
    let resolvedCustomer = customer;
    if (!resolvedCustomer) {
      const customers = await getAllCustomersWithBalances();
      resolvedCustomer = customers.find((c) => {
        if (!c.cardUid) return false;
        const cUid = c.cardUid.trim().toUpperCase();
        return cUid === cleanId || cUid.replace(/:/g, '') === cleanId.replace(/:/g, '');
      }) || null;
    }

    latestNfcScanEvent = {
      tag_id: cleanId,
      id: cleanId,
      customer: resolvedCustomer,
      timestamp: Date.now()
    };

    // Broadcast via unified Fastify WebSocket bus
    if (fastify.websocketServer?.clients) {
      const event = {
        type: 'NFC_SCANNED',
        payload: { tag_id: cleanId, id: cleanId, customer: resolvedCustomer, scannedAt: new Date().toISOString() }
      };
      fastify.websocketServer.clients.forEach((client) => {
        if (client.readyState === 1) {
          client.send(JSON.stringify(event));
        }
      });
    }

    return { success: true, tag_id: cleanId, customer: resolvedCustomer };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

fastify.get('/api/nfc/latest', async () => {
  return {
    success: true,
    latest: latestNfcScanEvent,
    tag_id: latestNfcScanEvent?.tag_id || null,
    id: latestNfcScanEvent?.id || null,
    customer: latestNfcScanEvent?.customer || null,
    timestamp: latestNfcScanEvent?.timestamp || 0
  };
});

fastify.post('/api/nfc/latest/clear', async () => {
  latestNfcScanEvent = null;
  return { success: true };
});

let liveCartSnapshot = null;
let lastLocalCartPostEpoch = 0;
let lastEdgeMirrorFetchEpoch = 0;
const fleetCartSnapshots = new Map(); // terminalId -> snapshot

// Helper to hydrate fleetCartSnapshots from StoreSetting in SQLite/LibSQL and Edge Cloud
async function loadFleetSnapshotsFromDb() {
  const now = Date.now();
  try {
    const res = await db.execute({
      sql: `SELECT value FROM StoreSetting WHERE key = 'fleet_registers_registry' LIMIT 1`,
      args: []
    });
    if (res.rows && res.rows.length > 0 && res.rows[0].value) {
      const parsed = JSON.parse(String(res.rows[0].value));
      if (parsed && typeof parsed === 'object') {
        for (const tid of Object.keys(parsed)) {
          const dbReg = parsed[tid];
          const memReg = fleetCartSnapshots.get(tid);
          if (!memReg || (dbReg.lastSeen && dbReg.lastSeen >= (memReg.updatedAtEpoch || 0))) {
            fleetCartSnapshots.set(tid, {
              ...memReg,
              ...dbReg,
              updatedAtEpoch: dbReg.lastSeen || dbReg.updatedAt || now
            });
          }
        }
      }
    }
  } catch {}

  // Edge Cloud Mirroring: If no register posted directly to Lenovo LAN in the last 15s,
  // mirror live cart state from Cloudflare Edge (throttled to at most 1 req/sec).
  const hasRecentLocalPost = lastLocalCartPostEpoch > 0 && (now - lastLocalCartPostEpoch) < 15000;
  if (!hasRecentLocalPost && (now - lastEdgeMirrorFetchEpoch) >= 1000) {
    lastEdgeMirrorFetchEpoch = now;
    try {
      const edgeRes = await fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/register/cart/live', {
        signal: AbortSignal.timeout(2000)
      });
      if (edgeRes.ok) {
        const edgeData = await edgeRes.json();
        if (Array.isArray(edgeData.registers)) {
          for (const reg of edgeData.registers) {
            fleetCartSnapshots.set(reg.terminalId, {
              ...reg,
              lastSeen: reg.lastSeen ? Number(reg.lastSeen) : 0,
              updatedAtEpoch: reg.lastSeen ? Number(reg.lastSeen) : 0
            });
          }
          persistFleetSnapshotsToDb().catch(() => {});
        }
      }
    } catch {}
  }
}

async function persistFleetSnapshotsToDb() {
  try {
    const fleetObj = Object.fromEntries(fleetCartSnapshots);
    await db.execute({
      sql: `INSERT INTO StoreSetting (key, value, updatedAt)
            VALUES ('fleet_registers_registry', ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET
              value = excluded.value,
              updatedAt = CURRENT_TIMESTAMP`,
      args: [JSON.stringify(fleetObj)]
    });
  } catch {}
}

// Live Register Cart Snapshot & Ingest (Multi-Register Fleet Spy Support)
fastify.get('/api/register/cart/live', async () => {
  await loadFleetSnapshotsFromDb();
  const now = Date.now();
  const registers = [];
  for (const [tid, reg] of fleetCartSnapshots.entries()) {
    const lastTs = reg.lastSeen && Number(reg.lastSeen) > 0 ? Number(reg.lastSeen) : 0;
    const isOnline = lastTs > 0 && (now - lastTs) < 45000;
    registers.push({
      ...reg,
      isOnline,
      connectionStatus: isOnline ? 'ONLINE' : 'OFFLINE',
      secondsSinceLastSeen: lastTs > 0 ? Math.floor((now - lastTs) / 1000) : 999999
    });
  }

  // Ensure default counters exist in the fleet view
  const defaultIds = ['T1', 'T2', 'T3', 'T4', 'M1', 'M2'];
  for (const defId of defaultIds) {
    if (!registers.some(r => r.terminalId === defId)) {
      registers.push({
        terminalId: defId,
        terminalName: defId === 'T1' ? 'Counter 1 (Sunmi D2 Mini)' : defId === 'T2' ? 'Counter 2 (Feitian F100 Mobile)' : defId === 'T4' ? 'Counter 4 (Desktop Web POS 2)' : defId.startsWith('M') ? `Floor Phone (${defId})` : 'Counter 3 (Desktop Web POS 1)',
        cashierName: 'Cashier',
        status: 'IDLE',
        items: [],
        itemCount: 0,
        total: 0,
        customerName: 'Walk-in',
        isOnline: false,
        connectionStatus: 'OFFLINE',
        secondsSinceLastSeen: 999999
      });
    }
  }

  registers.sort((a, b) => a.terminalId.localeCompare(b.terminalId));

  return {
    success: true,
    registers,
    activeCount: registers.filter(r => r.isOnline).length,
    timestamp: now
  };
});

fastify.post('/api/register/cart/live', async (request) => {
  const body = request.body || {};
  const tid = normalizeTerminal(body.terminalId || 'T1');
  const nowEpoch = Date.now();
  lastLocalCartPostEpoch = nowEpoch;
  const nowIso = new Date().toISOString();
  const clientUuid = body.clientUuid || body.clientId || null;

  const regSnapshot = {
    terminalId: tid,
    terminalName: body.terminalName || (tid === 'T1' ? 'Counter 1 (Sunmi D2 Mini)' : tid === 'T2' ? 'Counter 2 (Feitian F100 Mobile)' : tid === 'T4' ? 'Counter 4 (Desktop Web POS 2)' : tid.startsWith('M') ? `Floor Phone (${tid})` : 'Counter 3 (Desktop Web POS 1)'),
    cashierName: body.cashierName || 'Cashier',
    clientUuid,
    items: body.items || [],
    itemCount: body.itemCount || (body.items || []).length,
    total: Number(body.total || 0),
    customer: body.customer || null,
    customerName: body.customerName || (body.customer ? body.customer.name : 'Walk-in'),
    activeCartId: body.activeCartId || '1',
    status: (body.items && body.items.length > 0) ? 'ACTIVE_CART' : 'IDLE',
    updatedAt: nowIso,
    updatedAtEpoch: nowEpoch,
    lastSeen: nowEpoch,
    isOnline: true
  };

  fleetCartSnapshots.set(tid, regSnapshot);
  persistFleetSnapshotsToDb().catch(() => {});

  liveCartSnapshot = {
    type: 'CART_UPDATED',
    payload: regSnapshot
  };

  if (fastify.websocketServer?.clients) {
    const msg = JSON.stringify(liveCartSnapshot);
    fastify.websocketServer.clients.forEach((c) => {
      if (c.readyState === 1) c.send(msg);
    });
  }

  // Return any pending print jobs or fleet commands for this terminal
  const targetId = tid;
  const now = Date.now();
  const commands = [];

  for (const job of pendingPrintJobs) {
    if (job.status === 'PENDING' && (now - job.createdAt < 60000)) {
      if (job.terminalId === targetId || job.terminalId === 'ALL') {
        commands.push({
          command: 'PRINT_REQUEST',
          type: 'PRINT_REQUEST',
          payload: job.payload,
          id: job.id
        });
        job.status = 'DELIVERED';
      }
    }
  }

  pendingFleetCommands = pendingFleetCommands.filter(cmd => {
    if (now - cmd.timestamp > 60000) return false;
    if (cmd.terminalId === targetId || cmd.terminalId === 'ALL') {
      commands.push({
        command: cmd.command,
        type: cmd.command,
        payload: cmd.payload,
        id: cmd.id
      });
      return false;
    }
    return true;
  });

  return { ok: true, commands, serverEpoch: Date.now(), serverTime: Date.now() };
});

// Cash Drawer Kick Endpoint (Supports Manager PIN, Authorized Token, and Fleet Relay)
const handleDrawerKick = async (request, reply) => {
  try {
    const body = request.body || {};
    const rawTerminal = body.terminalId || body.targetTerminal || 'T1';
    const terminalId = normalizeTerminal(rawTerminal);

    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager PIN or valid manager token required to actuate cash drawer.' });
    }

    const kickPayload = {
      saleTotal: body.saleTotal,
      reason: body.reason || 'MANUAL_TRIGGER',
      cashier: body.cashierName || 'Cashier',
      timestamp: Date.now()
    };

    // 1. WebSocket Broadcast to all connected terminals
    let wsDelivered = false;
    if (fastify.websocketServer?.clients) {
      const kickEvent = JSON.stringify({
        type: 'REMOTE_DRAWER_KICK',
        command: 'DRAWER_KICK',
        terminalId,
        payload: kickPayload,
        sentAt: new Date().toISOString()
      });
      fastify.websocketServer.clients.forEach((client) => {
        if (client.readyState === 1) {
          client.send(kickEvent);
          wsDelivered = true;
        }
      });
    }

    // 2. Enqueue in pendingFleetCommands for heartbeat polling fallback
    const cmdId = `kick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    pendingFleetCommands.push({
      id: cmdId,
      terminalId,
      command: 'DRAWER_KICK',
      payload: kickPayload,
      timestamp: Date.now()
    });

    fastify.log.info(`⚡ [Cash Drawer] Kick dispatched to terminal ${terminalId} (WS: ${wsDelivered}, QueueId: ${cmdId})`);

    return {
      success: true,
      dispatched: true,
      terminalId,
      commandId: cmdId,
      message: `Cash drawer kick signal dispatched to terminal ${terminalId}`
    };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
};

fastify.post('/api/hardware/drawer-kick', handleDrawerKick);
fastify.post('/api/hardware/drawer/kick', handleDrawerKick);

// GET /api/nfc/cards - List all enrolled NFC cards with comprehensive balances and metadata
fastify.get('/api/nfc/cards', async (request, reply) => {
  try {
    const allCustomers = await getAllCustomersWithBalances();
    const customerMap = new Map(allCustomers.map(c => [c.id, c]));

    let nfcCardRows = [];
    try {
      const tRes = await db.execute(`SELECT tag_id, card_type, customer_id, mess_id, createdAt FROM NfcCard`);
      nfcCardRows = tRes.rows || [];
    } catch { }

    // Include any customer who has cardUid set in Customer table
    const cardTagSet = new Set(nfcCardRows.map(r => (r.tag_id || '').toUpperCase()));
    for (const cust of allCustomers) {
      if (cust.cardUid && !cardTagSet.has(cust.cardUid.toUpperCase())) {
        nfcCardRows.push({
          tag_id: cust.cardUid,
          card_type: 'PERSONAL',
          customer_id: cust.id,
          mess_id: cust.mess_id || null,
          createdAt: cust.createdAt || new Date().toISOString()
        });
        cardTagSet.add(cust.cardUid.toUpperCase());
      }
    }

    const enrichedCards = [];
    for (const card of nfcCardRows) {
      const tagId = (card.tag_id || '').trim().toUpperCase();
      if (!tagId) continue;

      const isExplicitMess = card.card_type === 'MESS' || (!card.customer_id && card.mess_id);

      if (isExplicitMess) {
        let messGroup = null;
        try {
          messGroup = await fetchMessGroupDetails(card.mess_id);
        } catch { }

        enrichedCards.push({
          tag_id: tagId,
          card_type: 'MESS',
          mess_id: card.mess_id,
          name: messGroup?.group_name || 'Mess Group',
          memberCount: messGroup?.memberCount || 0,
          members: messGroup?.members || [],
          balance: messGroup?.totalBalance || 0,
          personalBalance: 0,
          messBalance: messGroup?.totalBalance || 0,
          cpr: null,
          phone: null,
          batchNo: null,
          createdAt: card.createdAt || null
        });
      } else {
        // Individual Card: Check if Customer has a linked Mess Group (DUAL-WALLET)
        const cust = customerMap.get(card.customer_id) || allCustomers.find(c => c.cardUid?.toUpperCase() === tagId);
        const custMessId = cust?.mess_id || card.mess_id;
        let messGroup = null;
        if (custMessId) {
          try {
            messGroup = await fetchMessGroupDetails(custMessId);
          } catch { }
        }

        const isDual = Boolean(messGroup);
        const cardType = isDual ? 'DUAL' : 'PERSONAL';
        const personalBalance = (cust?.personalBalance !== undefined && cust?.personalBalance !== null)
          ? Number(cust.personalBalance)
          : Math.max(0, Number(((cust?.balance || cust?.currentBalance || 0) - (messGroup?.totalBalance || 0)).toFixed(3)));
        const messBalance = messGroup?.totalBalance || 0;

        enrichedCards.push({
          tag_id: tagId,
          card_type: cardType,
          customer_id: cust?.id || card.customer_id,
          name: cust?.name || 'Unknown Customer',
          balance: personalBalance,
          personalBalance,
          messBalance,
          mess_id: custMessId || null,
          group_name: messGroup?.group_name || null,
          memberCount: messGroup?.memberCount || 0,
          members: messGroup?.members || [],
          cpr: cust?.cpr || null,
          phone: cust?.phone || null,
          batchNo: cust?.batchNo || null,
          createdAt: card.createdAt || cust?.createdAt || null
        });
      }
    }

    const totalCards = enrichedCards.length;
    const personalCards = enrichedCards.filter(c => c.card_type === 'PERSONAL').length;
    const messCards = enrichedCards.filter(c => c.card_type === 'MESS' || c.card_type === 'DUAL' || Boolean(c.mess_id)).length;
    const dualCards = enrichedCards.filter(c => c.card_type === 'DUAL').length;
    const totalOutstanding = enrichedCards.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0);

    return {
      success: true,
      cards: enrichedCards,
      stats: {
        totalCards,
        personalCards,
        messCards,
        dualCards,
        totalOutstanding
      }
    };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// POST /api/nfc/assign - Assign card to Personal Customer or Mess Group (Secured by Manager Authorization)
fastify.post('/api/nfc/assign', async (request, reply) => {
  try {
    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager authorization required to assign NFC card.' });
    }

    const { tag_id, card_type, customer_id, mess_id, mess_ids, mess_name, member_ids } = request.body || {};
    const cleanTag = (tag_id || '').trim().toUpperCase();
    if (!cleanTag) {
      return reply.status(400).send({ success: false, error: 'tag_id is required' });
    }

    if (card_type === 'MESS') {
      let targetMessId = mess_id;
      if (!targetMessId && mess_name) {
        targetMessId = 'mess_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        try {
          await db.execute({
            sql: `INSERT INTO MessGroup (id, tenantId, group_name, createdAt) VALUES (?, 'tenant_1', ?, datetime('now'))`,
            args: [targetMessId, mess_name.trim()]
          });
        } catch { }
      }

      // If members provided, attach them to this mess group without wiping their other groups
      if (targetMessId && Array.isArray(member_ids)) {
        try {
          for (const mId of member_ids) {
            const exists = await db.execute({
              sql: 'SELECT 1 FROM MessMember WHERE mess_id = ? AND customer_id = ? LIMIT 1',
              args: [targetMessId, mId]
            });
            if (!exists.rows || exists.rows.length === 0) {
              const mmId = `mm_${crypto.randomUUID().substring(0, 8)}`;
              await db.execute({
                sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at)
                      VALUES (?, 'tenant_askar_01', ?, ?, 'MEMBER', 1, datetime('now'))`,
                args: [mmId, targetMessId, mId]
              });
            }
            await db.execute({
              sql: `UPDATE Customer SET mess_id = COALESCE(mess_id, ?) WHERE id = ?`,
              args: [targetMessId, mId]
            });
          }
        } catch (e) {
          console.warn('Attach members to mess notice:', e?.message);
        }
      }

      // Upsert into NfcCard
      try {
        await db.execute({
          sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
                VALUES (?, 'MESS', NULL, ?, datetime('now'))
                ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id;`,
          args: [cleanTag, targetMessId]
        });
      } catch { }

      if (fastify.websocketServer?.clients) {
        const event = {
          type: 'NFC_ASSIGNED',
          payload: { tag_id: cleanTag, card_type: 'MESS', mess_id: targetMessId, assignedAt: new Date().toISOString() }
        };
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify(event));
          }
        });
      }

      const messGroupDetails = await fetchMessGroupDetails(targetMessId);
      return { success: true, tag_id: cleanTag, card_type: 'MESS', mess_id: targetMessId, messGroup: messGroupDetails };
    } else {
      if (!customer_id) {
        return reply.status(400).send({ success: false, error: 'customer_id is required for personal card' });
      }

      // Synchronize multiple mess groups (or single mess group) via MessMember junction table
      const targetMessIds = mess_ids !== undefined ? mess_ids : (mess_id !== undefined ? mess_id : undefined);
      if (targetMessIds !== undefined) {
        await syncCustomerMessMemberships(customer_id, targetMessIds);
      }

      const primaryMessId = Array.isArray(targetMessIds) ? (targetMessIds[0] || null) : (targetMessIds || null);

      await db.orm.Customer.where({ id: customer_id }).update({ cardUid: cleanTag });
      try {
        await db.execute({
          sql: 'UPDATE Customer SET nfc_card_id = ?, cardUid = ?, nfcCardId = ? WHERE id = ?',
          args: [cleanTag, cleanTag, cleanTag, customer_id]
        });
      } catch { }
      await syncPersonalNfcCardRegistry(db, customer_id, cleanTag, primaryMessId);

      const updated = await getCustomerWithBalanceById(customer_id);
      if (updated) {
        mirrorCustomerToCloud(updated).catch(() => {});
      }
      if (fastify.websocketServer?.clients) {
        const event = {
          type: 'NFC_ASSIGNED',
          payload: { tag_id: cleanTag, card_type: 'PERSONAL', customer: updated, target_name: updated?.name, assignedAt: new Date().toISOString() }
        };
        fastify.websocketServer.clients.forEach((client) => {
          if (client.readyState === 1) {
            client.send(JSON.stringify(event));
          }
        });
      }
      return { success: true, tag_id: cleanTag, card_type: 'PERSONAL', customer: updated };
    }
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// POST /api/nfc/unlink - Unbind / Erase an NFC card (Secured by Manager Authorization)
fastify.post('/api/nfc/unlink', async (request, reply) => {
  try {
    const auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager authorization required to unlink NFC card.' });
    }

    const { tag_id } = request.body || {};
    const cleanTag = (tag_id || '').trim().toUpperCase();
    if (!cleanTag) {
      return reply.status(400).send({ success: false, error: 'tag_id is required' });
    }

    const cleanNoColon = cleanTag.replace(/[:\-]/g, '');
    let affectedCustomerIds = [];
    try {
      const holdersRes = await db.execute({
        sql: `SELECT id FROM Customer
              WHERE UPPER(COALESCE(cardUid, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                 OR UPPER(COALESCE(nfcCardId, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                 OR UPPER(COALESCE(nfc_card_id, '')) = ?`,
        args: [cleanTag, cleanNoColon, cleanTag, cleanNoColon, cleanTag]
      });
      affectedCustomerIds = (holdersRes.rows || []).map((r) => String(r.id));
    } catch { }

    try {
      await db.execute({
        sql: `UPDATE Customer SET cardUid = NULL, nfc_card_id = NULL, nfcCardId = NULL, updatedAt = datetime('now') WHERE UPPER(cardUid) = ? OR UPPER(COALESCE(nfc_card_id, '')) = ? OR UPPER(COALESCE(nfcCardId, '')) = ? OR REPLACE(UPPER(cardUid), ':', '') = ?`,
        args: [cleanTag, cleanTag, cleanTag, cleanNoColon]
      });
      await db.execute({
        sql: `DELETE FROM NfcCard WHERE UPPER(tag_id) = ? OR REPLACE(UPPER(tag_id), ':', '') = ?`,
        args: [cleanTag, cleanNoColon]
      });
    } catch { }

    // Mirror card release to Turso Cloud (and record outbox fallback if offline)
    await recordOutboxEvent(db, 'CARD_REBOUND', affectedCustomerIds[0] || cleanTag, {
      tagId: cleanTag,
      tag_id: cleanTag,
      action: 'UNBIND',
      previousHolderId: affectedCustomerIds[0] || null,
      targetCustomerId: null
    }).catch(() => {});
    for (const affId of affectedCustomerIds) {
      getCustomerWithBalanceById(affId).then((cObj) => {
        if (cObj) mirrorCustomerToCloud(cObj).catch(() => {});
      }).catch(() => {});
    }

    return { success: true, tag_id: cleanTag, message: 'Card unlinked successfully' };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// Helper: Inspect current physical NFC card binding status (includes inactive/deleted holders)
const inspectNfcCardState = async (rawUid) => {
  const cleanUid = String(rawUid || '').trim().toUpperCase();
  const cleanNoColon = cleanUid.replace(/[:\-]/g, '');

  const nfcRes = await db.execute({
    sql: `SELECT tag_id, card_type, customer_id, mess_id, createdAt
          FROM NfcCard
          WHERE UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?
          LIMIT 1`,
    args: [cleanUid, cleanNoColon]
  }).catch(() => ({ rows: [] }));
  const nfcRow = nfcRes.rows?.[0] || null;

  const custRes = await db.execute({
    sql: `SELECT id, name, phone, is_active, cardUid, nfcCardId, nfc_card_id, mess_id,
                 COALESCE(card_deposit_amount, 0) AS card_deposit_amount,
                 COALESCE(card_deposit_status, 'NONE') AS card_deposit_status
          FROM Customer
          WHERE UPPER(COALESCE(cardUid, '')) = ?
             OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
             OR UPPER(COALESCE(nfcCardId, '')) = ?
             OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
             OR UPPER(COALESCE(nfc_card_id, '')) = ?
             OR (? IS NOT NULL AND id = ?)
          LIMIT 1`,
    args: [cleanUid, cleanNoColon, cleanUid, cleanNoColon, cleanUid, nfcRow?.customer_id || null, nfcRow?.customer_id || null]
  }).catch(() => ({ rows: [] }));
  const custRow = custRes.rows?.[0] || null;

  if (nfcRow?.card_type === 'MESS' && nfcRow?.mess_id && !custRow) {
    const messDetails = await fetchMessGroupDetails(nfcRow.mess_id).catch(() => null);
    return {
      status: 'BOUND_MESS',
      tag_id: cleanUid,
      requiresManagerPin: true,
      holder: {
        id: nfcRow.mess_id,
        name: messDetails?.group_name || nfcRow.mess_id,
        cardType: 'MESS',
        isActive: true,
        currentBalance: Number(messDetails?.totalBalance || 0),
        memberCount: Number(messDetails?.memberCount || 0),
        cardDepositAmount: 0,
        cardDepositStatus: 'NONE'
      }
    };
  }

  if (custRow) {
    const balRes = await db.execute({
      sql: `SELECT COALESCE(SUM(amount), 0) AS bal FROM KhataLedger WHERE customerId = ?`,
      args: [custRow.id]
    }).catch(() => ({ rows: [{ bal: 0 }] }));
    const currentBalance = Number(balRes.rows?.[0]?.bal || 0);
    const isActive = custRow.is_active === undefined || custRow.is_active === null || Number(custRow.is_active) === 1;
    const depAmt = Number(custRow.card_deposit_amount || 0);
    const depStatus = String(custRow.card_deposit_status || 'NONE').toUpperCase();
    const requiresManagerPin = Boolean(isActive && (Math.abs(currentBalance) > 0.001 || depStatus === 'HELD'));

    return {
      status: isActive ? 'BOUND_PERSONAL' : 'BOUND_INACTIVE',
      tag_id: cleanUid,
      requiresManagerPin,
      holder: {
        id: custRow.id,
        name: custRow.name,
        phone: custRow.phone || null,
        cardType: 'PERSONAL',
        isActive,
        currentBalance,
        cardDepositAmount: depAmt,
        cardDepositStatus: depStatus,
        messId: custRow.mess_id || null
      }
    };
  }

  return {
    status: 'AVAILABLE',
    tag_id: cleanUid,
    requiresManagerPin: false,
    holder: null
  };
};

// GET /api/nfc/inspect/:uid - Inspect current card assignment, debt & deposit status before bind/rebind
fastify.get('/api/nfc/inspect/:uid', async (request, reply) => {
  try {
    const { uid } = request.params || {};
    if (!uid || !String(uid).trim()) {
      return reply.status(400).send({ success: false, error: 'Card UID is required' });
    }
    const info = await inspectNfcCardState(uid);
    return { success: true, ...info };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: 'Failed to inspect card', details: err?.message });
  }
});

// POST /api/nfc/rebind - Atomic Card Unbind or Account-to-Account Transfer with Debt/Deposit Safety Gate
fastify.post('/api/nfc/rebind', async (request, reply) => {
  try {
    const posAuth = await isPosOrStaffAuthorized(request);
    const mgrAuth = await isManagerAuthorized(request);
    if (!posAuth.authorized && !mgrAuth.authorized) {
      return reply.code(401).send({ success: false, error: 'POS or Manager authorization required.' });
    }

    const body = request.body || {};
    const cleanUid = String(body.tag_id || body.cardUid || '').trim().toUpperCase();
    const action = String(body.action || 'REBIND').trim().toUpperCase();
    const targetCustomerId = body.targetCustomerId ? String(body.targetCustomerId).trim() : null;
    const forceTransfer = Boolean(body.forceTransfer);
    const reason = String(body.reason || '').trim() || (action === 'UNBIND' ? 'Card released at counter' : 'Card transferred to new holder');

    if (!cleanUid) {
      return reply.status(400).send({ success: false, error: 'tag_id is required' });
    }
    if (action !== 'UNBIND' && action !== 'REBIND') {
      return reply.status(400).send({ success: false, error: 'action must be UNBIND or REBIND' });
    }
    if (action === 'REBIND' && !targetCustomerId) {
      return reply.status(400).send({ success: false, error: 'targetCustomerId is required for REBIND' });
    }

    const currentState = await inspectNfcCardState(cleanUid);
    const oldHolder = currentState.holder;
    const isSameHolder = action === 'REBIND' && oldHolder?.id && oldHolder.id === targetCustomerId;

    // Enforce Manager PIN ONLY when previous holder is active and has non-zero balance or held deposit (or Mess card)
    if (!isSameHolder && currentState.requiresManagerPin && !mgrAuth.authorized) {
      return reply.code(403).send({
        success: false,
        requiresManagerPin: true,
        code: 'MANAGER_PIN_REQUIRED',
        error: `Manager PIN required: card currently belongs to ${oldHolder?.name || 'another holder'} with active balance or held deposit.`,
        holder: oldHolder
      });
    }

    if (!isSameHolder && action === 'REBIND' && oldHolder?.isActive && Math.abs(Number(oldHolder.currentBalance || 0)) > 0.001 && !forceTransfer) {
      return reply.code(409).send({
        success: false,
        requiresManagerPin: true,
        code: 'CONFIRM_DEBT_TRANSFER',
        error: `${oldHolder.name} still owes BD ${Number(oldHolder.currentBalance).toFixed(3)}. Confirm transfer to move card (old debt stays on ${oldHolder.name}).`,
        holder: oldHolder
      });
    }

    const cleanNoColon = cleanUid.replace(/[:\-]/g, '');
    let targetCustomer = null;
    if (action === 'REBIND') {
      const tRes = await db.execute({ sql: `SELECT id, name, mess_id FROM Customer WHERE id = ? LIMIT 1`, args: [targetCustomerId] });
      if (!tRes.rows || tRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Target customer not found' });
      }
      targetCustomer = tRes.rows[0];
    }

    await db.transaction(async (tx) => {
      // 1. Clear card UID from all previous customer rows
      await tx.execute({
        sql: `UPDATE Customer
              SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL
              WHERE UPPER(COALESCE(cardUid, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(cardUid, '')), ':', ''), '-', '') = ?
                 OR UPPER(COALESCE(nfcCardId, '')) = ?
                 OR REPLACE(REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', ''), '-', '') = ?
                 OR UPPER(COALESCE(nfc_card_id, '')) = ?`,
        args: [cleanUid, cleanNoColon, cleanUid, cleanNoColon, cleanUid]
      });

      // 2. Clean NfcCard registry
      await tx.execute({
        sql: `DELETE FROM NfcCard
              WHERE UPPER(tag_id) = ? OR REPLACE(REPLACE(UPPER(tag_id), ':', ''), '-', '') = ?`,
        args: [cleanUid, cleanNoColon]
      });

      // 3. Bind to target customer if REBIND
      if (action === 'REBIND' && targetCustomerId) {
        await tx.execute({
          sql: `UPDATE Customer SET cardUid = ?, nfcCardId = ?, nfc_card_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?`,
          args: [cleanUid, cleanUid, cleanUid, targetCustomerId]
        });

        const depRaw = body.depositAmount !== undefined ? Number(body.depositAmount) : undefined;
        if (depRaw !== undefined && !Number.isNaN(depRaw) && depRaw >= 0) {
          const depMode = String(body.depositPaymentMode || 'DEFERRED_PAYDAY').toUpperCase();
          const depStatus = depRaw > 0 ? (depMode === 'DEFERRED_PAYDAY' ? 'DEFERRED_PAYDAY' : 'HELD') : 'NONE';
          const receiptNo = depRaw > 0 ? `DEP-${Date.now().toString().slice(-6)}` : null;
          await tx.execute({
            sql: `UPDATE Customer
                  SET card_deposit_amount = ?, card_deposit_status = ?, card_deposit_receipt_no = COALESCE(?, card_deposit_receipt_no),
                      card_type = ?
                  WHERE id = ?`,
            args: [depRaw, depStatus, receiptNo, body.cardType || 'PHYSICAL_NFC', targetCustomerId]
          });
        }

        await syncPersonalNfcCardRegistry(tx, targetCustomerId, cleanUid, targetCustomer?.mess_id || null);
      }

      // 4. Write immutable SecurityAuditLog event
      await tx.execute({
        sql: `INSERT INTO SecurityAuditLog (id, eventType, actorId, targetId, detailsJson, createdAt)
              VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        args: [
          `sec_${crypto.randomUUID()}`,
          action === 'UNBIND' ? 'CARD_UNBOUND' : 'CARD_REBOUND',
          mgrAuth.employee?.id || posAuth.employee?.id || 'COUNTER',
          targetCustomerId || oldHolder?.id || cleanUid,
          JSON.stringify({
            tagId: cleanUid,
            action,
            previousHolderId: oldHolder?.id || null,
            previousHolderName: oldHolder?.name || null,
            previousBalance: oldHolder?.currentBalance ?? 0,
            newCustomerId: targetCustomerId,
            reason
          })
        ]
      }).catch(() => {});
    });

    const updatedCustomer = action === 'REBIND' && targetCustomerId
      ? await getCustomerWithBalanceById(targetCustomerId).catch(() => null)
      : null;

    // Broadcast instant update across counter WebSocket bus
    if (fastify.websocketServer?.clients) {
      const eventPayload = JSON.stringify({
        type: 'NFC_ASSIGNED',
        payload: {
          tag_id: action === 'REBIND' ? cleanUid : null,
          action,
          previous_holder_id: oldHolder?.id || null,
          customer: updatedCustomer,
          assignedAt: new Date().toISOString()
        }
      });
      fastify.websocketServer.clients.forEach((client) => {
        if (client.readyState === 1) client.send(eventPayload);
      });
    }

    await recordOutboxEvent(db, 'CARD_REBOUND', targetCustomerId || cleanUid, {
      tagId: cleanUid,
      tag_id: cleanUid,
      action,
      previousHolderId: oldHolder?.id || null,
      targetCustomerId
    }).catch(() => {});

    if (oldHolder?.id && !isSameHolder) {
      getCustomerWithBalanceById(oldHolder.id).then((prevObj) => {
        if (prevObj) mirrorCustomerToCloud(prevObj).catch(() => {});
      }).catch(() => {});
    }
    if (updatedCustomer) {
      mirrorCustomerToCloud(updatedCustomer).catch(() => {});
    }

    return {
      success: true,
      action,
      tag_id: cleanUid,
      previousHolder: oldHolder,
      customer: updatedCustomer
    };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: 'Failed to rebind card', details: err?.message });
  }
});

// GET /api/nfc/mess-groups - List all Mess Groups enriched with member count and balances
fastify.get('/api/nfc/mess-groups', async (request, reply) => {
  try {
    const isLite = request.query?.lite === '1' || request.query?.summary === '1';
    let groups = [];
    try {
      const res = await db.execute(`SELECT id, group_name, createdAt FROM MessGroup WHERE id NOT IN (SELECT id FROM DisbandedMessGroup) ORDER BY group_name ASC`);
      groups = res.rows || [];
    } catch { }

    // Preload customer balances ONCE instead of inside N+1 mess loop
    const allCustomers = await getAllCustomersWithBalances();
    const customerMap = new Map(allCustomers.map(c => [c.id, c]));

    const enrichedGroups = await Promise.all(
      groups.map(async (group) => {
        const details = await fetchMessGroupDetails(group.id, {
          customerMap,
          includeLedger: !isLite
        });
        const cardTag = details?.assignedCard || null;
        return {
          id: group.id,
          group_name: group.group_name,
          createdAt: group.createdAt,
          memberCount: details?.memberCount || 0,
          members: details?.members || [],
          totalBalance: details?.totalBalance || 0,
          equalSplitShare: details?.equalSplitShare || (details?.totalBalance ? Number((details.totalBalance / Math.max(1, (details.members?.length || 1))).toFixed(3)) : 0),
          messLedger: isLite ? [] : (details?.messLedger || []),
          assignedCard: cardTag,
          cardTag: cardTag
        };
      })
    );

    return { success: true, messGroups: enrichedGroups, groups: enrichedGroups };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// POST /api/nfc/mess-groups - Create a new Mess Group with initial members, optional opening debt balance, and optional NFC Card
fastify.post('/api/nfc/mess-groups', async (request, reply) => {
  try {
    let auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      auth = await isPosOrStaffAuthorized(request);
    }
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager or POS terminal authorization required to create mess group.' });
    }

    const { group_name, member_ids, tag_id, previousBalance, openingBalance, initialBalance, description } = request.body || {};
    if (!group_name || !group_name.trim()) {
      return reply.status(400).send({ success: false, error: 'group_name is required' });
    }

    const rawPrev = Number(previousBalance ?? openingBalance ?? initialBalance ?? 0);
    const cleanPrevBalance = (!isNaN(rawPrev) && rawPrev > 0) ? Number(rawPrev.toFixed(3)) : 0;

    if (cleanPrevBalance > 0) {
      if (!Array.isArray(member_ids) || member_ids.length === 0) {
        return reply.status(400).send({
          success: false,
          error: 'Please select at least one room member to allocate the opening book balance.'
        });
      }
    }

    const messId = 'mess_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const cleanName = group_name.trim();
    const createTsMs = Date.now();

    try {
      await db.execute({
        sql: `DELETE FROM DisbandedMessGroup WHERE id = ?`,
        args: [messId]
      });
      await db.execute({
        sql: `INSERT INTO MessGroup (id, tenantId, group_name, roster_updated_ms, createdAt) VALUES (?, 'tenant_1', ?, ?, datetime('now'))`,
        args: [messId, cleanName, createTsMs]
      });

      if (Array.isArray(member_ids)) {
        for (const mId of member_ids) {
          // 1. Insert into MessMember junction table
          await db.execute({
            sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                  VALUES (?, 'tenant_1', ?, ?, 'MEMBER', 1, datetime('now'), ?)
                  ON CONFLICT(mess_id, customer_id) DO UPDATE SET is_active = 1, updated_at_ms = excluded.updated_at_ms`,
            args: ['mm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), messId, mId, createTsMs]
          });
          // 2. Backward compatibility fallback
          await db.execute({
            sql: `UPDATE Customer SET mess_id = ? WHERE id = ? AND (mess_id IS NULL OR mess_id = '')`,
            args: [messId, mId]
          });
        }
      }

      // 3. Post Previous Book Balance using Zero-Fils Drift Odd-Member Split Algorithm
      if (cleanPrevBalance > 0 && Array.isArray(member_ids) && member_ids.length > 0) {
        // Idempotency check: prevent duplicate migration within 60s
        const dupCheck = await db.execute({
          sql: `SELECT id FROM KhataLedger 
                WHERE mess_id = ? AND type = 'OPENING_BALANCE'
                  AND (created_at >= datetime('now', '-60 seconds') OR timestamp >= datetime('now', '-60 seconds'))
                LIMIT 1`,
          args: [messId]
        });
        if (dupCheck.rows && dupCheck.rows.length > 0) {
          fastify.log.warn(`Suppressed duplicate opening balance submission for mess ${messId}`);
          return reply.send({
            success: true,
            message: 'Duplicate opening balance submission suppressed (idempotency guard)',
            duplicateSuppressed: true,
            messGroup: { id: messId, name: cleanName }
          });
        }

        const totalFils = Math.round(cleanPrevBalance * 1000);
        const baseFils = Math.floor(totalFils / member_ids.length);
        const remainderFils = totalFils % member_ids.length;

        const splits = Array(member_ids.length).fill(baseFils);
        for (let i = 0; i < remainderFils; i++) {
          splits[i] += 1;
        }

        const nowIso = new Date().toISOString();
        const defaultRef = `Mess Opening Balance: ${cleanName} (${member_ids.length} members) - Physical Book Migration`;
        const refText = (description && String(description).trim())
          ? `Opening Balance: ${String(description).trim()}`
          : defaultRef;

        for (let i = 0; i < member_ids.length; i++) {
          const mId = member_ids[i];
          const shareAmount = Number((splits[i] / 1000).toFixed(3));
          const ledgerId = `OB-MESS-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}-${i}`;

          // Insert into KhataLedger
          await db.execute({
            sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
                  VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
            args: [ledgerId, mId, shareAmount, refText, shareAmount, nowIso, nowIso, messId]
          });

          // Update Customer.balance to match exact sum of ledger amounts
          await db.execute({
            sql: `UPDATE Customer 
                  SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                      updatedAt = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [mId, mId]
          });

          // Mirror ledger entry to cloud
          mirrorLedgerEntryToCloud({
            id: ledgerId,
            customerId: mId,
            amount: shareAmount,
            type: 'OPENING_BALANCE',
            reference: refText,
            timestamp: nowIso,
            created_at: nowIso,
            tenantId: 'tenant_askar_01',
            mess_id: messId,
            subledger_type: 'MESS_SHARE',
            syncStatus: 'PENDING'
          }).catch(() => {});
        }

        try {
          await recordOutboxEvent(db, 'MESS_OPENING_BALANCE', messId, {
            messId,
            groupName: cleanName,
            totalBalance: cleanPrevBalance,
            memberCount: member_ids.length,
            splits,
            reference: refText
          });
        } catch {}
      }

      const rawTag = tag_id;
      const cleanTag = (rawTag !== undefined && rawTag !== null && String(rawTag).trim() !== '' && String(rawTag).trim().toLowerCase() !== 'null')
        ? String(rawTag).trim().toUpperCase()
        : (rawTag === null || (typeof rawTag === 'string' && rawTag.trim() === '') ? null : undefined);

      if (cleanTag) {
        await db.execute({
          sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
                VALUES (?, 'MESS', NULL, ?, datetime('now'))
                ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id;`,
          args: [cleanTag, messId]
        });
        await db.execute({
          sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL
                WHERE UPPER(COALESCE(cardUid, '')) = ? 
                   OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                   OR UPPER(COALESCE(nfcCardId, '')) = ?
                   OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?`,
          args: [cleanTag, cleanTag.replace(/[:\-]/g, ''), cleanTag, cleanTag.replace(/[:\-]/g, '')]
        });
        mirrorMessCardToCloud(messId, cleanTag).catch(() => {});
      }
      mirrorMessGroupToCloud({ id: messId, group_name: cleanName, roster_updated_ms: createTsMs }).catch(() => {});
      if (Array.isArray(member_ids)) {
        mirrorMessGroupRosterToCloud(messId, member_ids, createTsMs).catch(() => {});
      }
    } catch (e) {
      console.warn('Mess group creation DB error:', e);
    }

    const details = await fetchMessGroupDetails(messId);
    return { success: true, messGroup: details };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// PUT /api/nfc/mess-groups/:id - Update Mess Group Name and/or Member Roster (Secured by Manager Authorization)
fastify.put('/api/nfc/mess-groups/:id', async (request, reply) => {
  try {
    let auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      auth = await isPosOrStaffAuthorized(request);
    }
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager or POS terminal authorization required to update mess group.' });
    }

    const { id } = request.params;
    const { group_name, member_ids, tag_id, forceRemoveWithBalance } = request.body || {};

    if (!id) {
      return reply.status(400).send({ success: false, error: 'Group ID is required' });
    }

    const rosterUpdatedMs = Date.now();
    if (Array.isArray(member_ids) && forceRemoveWithBalance !== true) {
      const cleanNextSet = new Set(member_ids.map(x => String(x || '').trim()).filter(Boolean));
      const curActiveRes = await db.execute({
        sql: `SELECT mm.customer_id, c.name, c.phone,
                     ROUND(COALESCE((SELECT SUM(amount) FROM KhataLedger k WHERE k.mess_id = mm.mess_id AND k.customerId = mm.customer_id), 0), 3) AS messShare
              FROM MessMember mm
              JOIN Customer c ON c.id = mm.customer_id
              WHERE mm.mess_id = ? AND mm.is_active = 1`,
        args: [id]
      });
      const blockedRemovals = (curActiveRes.rows || [])
        .filter(r => !cleanNextSet.has(String(r.customer_id)) && Math.abs(Number(r.messShare || 0)) > 0.001)
        .map(r => ({
          id: r.customer_id,
          name: r.name,
          phone: r.phone || null,
          messShare: Number(r.messShare || 0)
        }));
      if (blockedRemovals.length > 0) {
        const desc = blockedRemovals.map(b => `${b.name}${b.phone ? ` (${b.phone})` : ''}: BD ${b.messShare.toFixed(3)}`).join(', ');
        return reply.code(409).send({
          success: false,
          code: 'REQUIRES_DEPARTURE_SETTLEMENT',
          error: `Cannot quietly uncheck member(s) with unpaid Mess share (${desc}). Use "Exit Mess" in Mess Hub to Settle, Absorb, or Move to Personal Tab cleanly.`,
          membersWithBalance: blockedRemovals
        });
      }
    }

    try {
      if (group_name && group_name.trim()) {
        await db.execute({
          sql: `UPDATE MessGroup SET group_name = ? WHERE id = ?`,
          args: [group_name.trim(), id]
        });
      }

      if (Array.isArray(member_ids)) {
        const cleanIds = [...new Set(member_ids.map(x => String(x || '').trim()).filter(Boolean))];
        // LWW soft-deactivation (never hard DELETE, preventing cloud-sync resurrection ping-pong)
        await db.execute({
          sql: `UPDATE MessGroup SET roster_updated_ms = ? WHERE id = ?`,
          args: [rosterUpdatedMs, id]
        });
        await db.execute({
          sql: `UPDATE MessMember SET is_active = 0, updated_at_ms = ? WHERE mess_id = ?`,
          args: [rosterUpdatedMs, id]
        });
        for (const mId of cleanIds) {
          await db.execute({
            sql: `INSERT INTO MessMember (id, tenantId, mess_id, customer_id, role, is_active, joined_at, updated_at_ms)
                  VALUES (?, 'tenant_1', ?, ?, 'MEMBER', 1, datetime('now'), ?)
                  ON CONFLICT(mess_id, customer_id) DO UPDATE SET
                    is_active = 1,
                    updated_at_ms = excluded.updated_at_ms`,
            args: ['mm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), id, mId, rosterUpdatedMs]
          });
          // Backward compatibility
          await db.execute({
            sql: `UPDATE Customer SET mess_id = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ? AND (mess_id IS NULL OR mess_id = '')`,
            args: [id, mId]
          });
        }

        // Cleanly unlink members that were removed from this mess group
        if (cleanIds.length > 0) {
          const placeholders = cleanIds.map(() => '?').join(',');
          await db.execute({
            sql: `UPDATE Customer SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = Customer.id AND is_active = 1 LIMIT 1), updatedAt = CURRENT_TIMESTAMP
                  WHERE mess_id = ? AND id NOT IN (${placeholders})`,
            args: [id, ...cleanIds]
          });
        } else {
          await db.execute({
            sql: `UPDATE Customer SET mess_id = (SELECT mess_id FROM MessMember WHERE customer_id = Customer.id AND is_active = 1 LIMIT 1), updatedAt = CURRENT_TIMESTAMP WHERE mess_id = ?`,
            args: [id]
          });
        }
      }

      const rawTag = tag_id;
      const cleanTag = (rawTag !== undefined && rawTag !== null && String(rawTag).trim() !== '' && String(rawTag).trim().toLowerCase() !== 'null')
        ? String(rawTag).trim().toUpperCase()
        : (rawTag === null || (typeof rawTag === 'string' && rawTag.trim() === '') ? null : undefined);

      if (cleanTag !== undefined) {
        if (cleanTag) {
          await db.execute({
            sql: `INSERT INTO NfcCard (tag_id, card_type, customer_id, mess_id, createdAt) 
                  VALUES (?, 'MESS', NULL, ?, datetime('now'))
                  ON CONFLICT(tag_id) DO UPDATE SET card_type = 'MESS', customer_id = NULL, mess_id = excluded.mess_id;`,
            args: [cleanTag, id]
          });
          await db.execute({
            sql: `UPDATE Customer SET cardUid = NULL, nfcCardId = NULL, nfc_card_id = NULL
                  WHERE UPPER(COALESCE(cardUid, '')) = ? 
                     OR REPLACE(UPPER(COALESCE(cardUid, '')), ':', '') = ?
                     OR UPPER(COALESCE(nfcCardId, '')) = ?
                     OR REPLACE(UPPER(COALESCE(nfcCardId, '')), ':', '') = ?`,
            args: [cleanTag, cleanTag.replace(/[:\-]/g, ''), cleanTag, cleanTag.replace(/[:\-]/g, '')]
          });
          mirrorMessCardToCloud(id, cleanTag).catch(() => {});
        } else {
          await db.execute({
            sql: `DELETE FROM NfcCard WHERE mess_id = ?`,
            args: [id]
          });
          mirrorMessCardToCloud(id, null).catch(() => {});
        }
      }
      if (group_name && group_name.trim()) {
        mirrorMessGroupToCloud({ id, group_name: group_name.trim(), roster_updated_ms: rosterUpdatedMs }).catch(() => {});
      }
      if (Array.isArray(member_ids)) {
        const cleanIds = [...new Set(member_ids.map(x => String(x || '').trim()).filter(Boolean))];
        const rosterOutboxId = await recordOutboxEvent(db, 'MESS_GROUP_ROSTER_SYNC', id, {
          groupId: id,
          memberIds: cleanIds,
          updatedAtMs: rosterUpdatedMs
        }).catch(() => null);
        mirrorMessGroupRosterToCloud(id, cleanIds, rosterUpdatedMs).then((ok) => {
          if (ok && rosterOutboxId) {
            db.execute({
              sql: `UPDATE OutboxEvent SET status = 'PROCESSED', processedAt = datetime('now') WHERE id = ?`,
              args: [rosterOutboxId]
            }).catch(() => {});
          }
        }).catch(() => {});
      }
    } catch { }

    const details = await fetchMessGroupDetails(id);
    return { success: true, messGroup: details };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// POST /api/nfc/mess-groups/:id/balance - Add / Post Previous Book Balance to an existing Mess Group
fastify.post('/api/nfc/mess-groups/:id/balance', async (request, reply) => {
  try {
    let auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      auth = await isPosOrStaffAuthorized(request);
    }
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager or POS terminal authorization required to post mess opening balance.' });
    }

    const { id } = request.params;
    const { previousBalance, openingBalance, amount, description, member_ids } = request.body || {};
    const rawPrev = Number(previousBalance ?? openingBalance ?? amount ?? 0);
    const cleanPrevBalance = (!isNaN(rawPrev) && rawPrev > 0) ? Number(rawPrev.toFixed(3)) : 0;

    if (cleanPrevBalance <= 0) {
      return reply.status(400).send({ success: false, error: 'Please enter a valid balance amount greater than BD 0.000.' });
    }

    const groupResult = await db.execute({
      sql: `SELECT id, group_name FROM MessGroup WHERE id = ? LIMIT 1`,
      args: [id]
    });
    if (!groupResult.rows || groupResult.rows.length === 0) {
      return reply.status(404).send({ success: false, error: 'Mess Group not found.' });
    }
    const cleanName = groupResult.rows[0].group_name || 'Mess Group';

    // Resolve target member IDs: either explicitly passed or from MessMember junction table
    let targetMemberIds = Array.isArray(member_ids) && member_ids.length > 0 ? member_ids : [];
    if (targetMemberIds.length === 0) {
      const membersRes = await db.execute({
        sql: `SELECT customer_id FROM MessMember WHERE mess_id = ? AND is_active = 1`,
        args: [id]
      });
      targetMemberIds = (membersRes.rows || []).map(r => r.customer_id).filter(Boolean);
      if (targetMemberIds.length === 0) {
        // Fallback to Customer table
        const legacyRes = await db.execute({
          sql: `SELECT id FROM Customer WHERE mess_id = ?`,
          args: [id]
        });
        targetMemberIds = (legacyRes.rows || []).map(r => r.id).filter(Boolean);
      }
    }

    if (targetMemberIds.length === 0) {
      return reply.status(400).send({ success: false, error: 'Cannot allocate balance: This mess group has 0 enrolled members.' });
    }

    // Zero-Fils Drift Odd-Member Split Algorithm
    const totalFils = Math.round(cleanPrevBalance * 1000);
    const baseFils = Math.floor(totalFils / targetMemberIds.length);
    const remainderFils = totalFils % targetMemberIds.length;

    const splits = Array(targetMemberIds.length).fill(baseFils);
    for (let i = 0; i < remainderFils; i++) {
      splits[i] += 1;
    }

    const nowIso = new Date().toISOString();
    const defaultRef = `Mess Previous Balance: ${cleanName} (${targetMemberIds.length} members) - Physical Book Migration`;
    const refText = (description && String(description).trim())
      ? `Opening Balance: ${String(description).trim()}`
      : defaultRef;

    for (let i = 0; i < targetMemberIds.length; i++) {
      const mId = targetMemberIds[i];
      const shareAmount = Number((splits[i] / 1000).toFixed(3));
      const ledgerId = `OB-MESS-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}-${i}`;

      await db.execute({
        sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, running_balance, syncStatus, timestamp, created_at, tenantId, mess_id, subledger_type)
              VALUES (?, ?, ?, 'OPENING_BALANCE', ?, ?, 'PENDING', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
        args: [ledgerId, mId, shareAmount, refText, shareAmount, nowIso, nowIso, id]
      });

      await db.execute({
        sql: `UPDATE Customer 
              SET balance = (SELECT ROUND(COALESCE(SUM(amount), 0), 3) FROM KhataLedger WHERE customerId = ?),
                  updatedAt = CURRENT_TIMESTAMP
              WHERE id = ?`,
        args: [mId, mId]
      });

      mirrorLedgerEntryToCloud({
        id: ledgerId,
        customerId: mId,
        amount: shareAmount,
        type: 'OPENING_BALANCE',
        reference: refText,
        timestamp: nowIso,
        created_at: nowIso,
        tenantId: 'tenant_askar_01',
        mess_id: id,
        subledger_type: 'MESS_SHARE',
        syncStatus: 'PENDING'
      }).catch(() => {});
    }

    try {
      await recordOutboxEvent(db, 'MESS_OPENING_BALANCE', id, {
        messId: id,
        groupName: cleanName,
        totalBalance: cleanPrevBalance,
        memberCount: targetMemberIds.length,
        splits,
        reference: refText
      });
    } catch {}

    const details = await fetchMessGroupDetails(id);
    return {
      success: true,
      message: `Posted BD ${cleanPrevBalance.toFixed(3)} previous book balance across ${targetMemberIds.length} members with zero drift.`,
      messGroup: details,
      totalAdded: cleanPrevBalance,
      memberCount: targetMemberIds.length
    };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// DELETE /api/nfc/mess-groups/:id - Disband Mess Group and unlink its cards (Secured by Manager Authorization)
fastify.delete('/api/nfc/mess-groups/:id', async (request, reply) => {
  try {
    let auth = await isManagerAuthorized(request);
    if (!auth.authorized) {
      auth = await isPosOrStaffAuthorized(request);
    }
    if (!auth.authorized) {
      return reply.code(401).send({ success: false, error: 'Manager or POS terminal authorization required to disband mess group.' });
    }

    const { id } = request.params;
    if (!id) {
      return reply.status(400).send({ success: false, error: 'Group ID is required' });
    }

    try {
      const gRes = await db.execute({ sql: `SELECT group_name FROM MessGroup WHERE id = ? LIMIT 1`, args: [id] });
      const gName = gRes.rows?.[0]?.group_name || 'Disbanded Group';

      await db.execute({
        sql: `INSERT INTO DisbandedMessGroup (id, group_name, tenantId, disbandedAt)
              VALUES (?, ?, 'tenant_askar_01', datetime('now'))
              ON CONFLICT(id) DO NOTHING`,
        args: [id, gName]
      });
      await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id = ?`, args: [id] });
      await db.execute({ sql: `UPDATE Customer SET mess_id = NULL WHERE mess_id = ?`, args: [id] });
      await db.execute({ sql: `DELETE FROM NfcCard WHERE mess_id = ?`, args: [id] });
      await db.execute({ sql: `DELETE FROM MessGroup WHERE id = ?`, args: [id] });
      mirrorMessGroupTombstoneToCloud(id, gName).catch(() => {});
    } catch (err) {
      fastify.log.warn('Disband mess group notice:', err.message);
    }

    return { success: true, message: `Mess Group ${id} disbanded successfully` };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// GET /api/customers/:id/messes - Returns all mess groups a customer is currently enrolled in
fastify.get('/api/customers/:id/messes', async (request, reply) => {
  try {
    const { id } = request.params;
    const res = await db.execute({
      sql: `SELECT DISTINCT g.id, g.group_name, COALESCE(mm.role, 'MEMBER') as role, 
                            COALESCE(mm.is_active, 1) as is_active, 
                            COALESCE(mm.joined_at, g.createdAt) as joined_at,
                            (SELECT COUNT(*) FROM MessMember WHERE mess_id = g.id AND is_active = 1) as activeMemberCount
            FROM MessGroup g
            JOIN MessMember mm ON g.id = mm.mess_id
            WHERE mm.customer_id = ? AND mm.is_active = 1
              AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
            UNION
            SELECT g.id, g.group_name, 'MEMBER' as role, 1 as is_active, g.createdAt as joined_at,
                   (SELECT COUNT(*) FROM MessMember WHERE mess_id = g.id AND is_active = 1) as activeMemberCount
            FROM Customer c
            JOIN MessGroup g ON c.mess_id = g.id
            WHERE c.id = ? AND c.mess_id IS NOT NULL AND c.mess_id != ''
              AND g.id NOT IN (SELECT id FROM DisbandedMessGroup)
              AND NOT EXISTS (SELECT 1 FROM MessMember WHERE customer_id = c.id)
            ORDER BY g.group_name ASC`,
      args: [id, id]
    });
    return { success: true, messes: res.rows || [] };
  } catch (err) {
    return reply.status(500).send({ success: false, error: err.message });
  }
});

// Legacy / alias route - upgraded for both Personal & Mess Cards
fastify.get('/api/customers/by-card/:uid', async (request, reply) => {
  const { uid } = request.params;
  const resolved = await resolveNfcTagDetails(uid);
  if (!resolved) {
    return reply.status(404).send({ error: 'Card not registered to any customer or mess group', tag_id: uid });
  }
  return resolved;
});

// 1-Tap Customer Beacon: Durable multi-customer CounterBeaconQueue + LAN WebSocket Broadcast
fastify.post('/api/khata/present-at-counter', async (request, reply) => {
  const { customerId, terminalId } = request.body || {};
  if (!customerId) {
    return reply.status(400).send({ success: false, error: 'customerId is required' });
  }
  const cleanId = String(customerId).trim();
  const resolved = await resolveNfcTagDetails(cleanId);
  if (!resolved || (!resolved.customer && !resolved.id)) {
    return reply.status(404).send({ success: false, error: 'Customer not found' });
  }

  const activeCust = resolved.customer || resolved;
  const term = terminalId || 'T1';
  const record = await enqueueLocalCounterBeacon(db, {
    customer: activeCust,
    terminalId: term
  });
  const localQueue = await listLocalCounterQueue(db, Date.now());

  // Broadcast both stacked queue & legacy single event over LAN WebSocket
  broadcastBridgeWsEvent({
    type: 'COUNTER_QUEUE_SYNC',
    queue: localQueue,
    bridgeMeta: getBridgeStatus(),
    timestamp: Date.now()
  }, fastify.websocketServer);

  broadcastBridgeWsEvent({
    type: 'CUSTOMER_AT_COUNTER',
    id: record.id,
    terminalId: term,
    customer: activeCust,
    timestamp: new Date(record.timestamp).toISOString()
  }, fastify.websocketServer);

  return {
    success: true,
    beaconId: record.id,
    status: record.status,
    message: `${activeCust.name} announced at counter`,
    customer: activeCust,
    terminalId: term,
    timestamp: record.timestamp
  };
});

fastify.get('/api/khata/present-at-counter/latest', async () => {
  const queue = await listLocalCounterQueue(db, Date.now());
  const pending = queue.find((q) => q.status === 'PENDING') || null;
  if (pending) {
    return {
      success: true,
      bridgeMeta: getBridgeStatus(),
      beacon: {
        id: pending.id,
        customer: pending.customer,
        terminalId: pending.terminalId,
        timestamp: pending.timestamp,
        status: pending.status
      }
    };
  }
  return { success: true, bridgeMeta: getBridgeStatus(), beacon: null };
});

fastify.post('/api/khata/present-at-counter/ack', async (request) => {
  const body = request.body || {};
  const targetId = String(body.id || 'active_beacon');
  const terminalId = String(body.terminalId || 'T1');
  const res = await updateLocalCounterBeaconState(db, { id: targetId, status: 'DELIVERED', terminalId });
  if (res?.id && res.id !== 'active_beacon') {
    mirrorCounterStateToEdge(res.id, 'DELIVERED', terminalId).catch(() => {});
  }
  return { success: true, acknowledged: true, ...res };
});

fastify.get('/api/khata/counter-queue/pending', async () => {
  const queue = await listLocalCounterQueue(db, Date.now());
  return {
    success: true,
    bridgeMeta: getBridgeStatus(),
    queue
  };
});

fastify.post('/api/khata/counter-queue/:id/state', async (request, reply) => {
  const id = String(request.params?.id || '').trim();
  if (!id) return reply.status(400).send({ success: false, error: 'id required' });
  const body = request.body || {};
  const status = String(body.status || 'DELIVERED').toUpperCase();
  const terminalId = String(body.terminalId || 'T1');
  const res = await updateLocalCounterBeaconState(db, { id, status, terminalId });
  mirrorCounterStateToEdge(res.id, res.status, terminalId).catch(() => {});
  const localQueue = await listLocalCounterQueue(db, Date.now());
  broadcastBridgeWsEvent({
    type: 'COUNTER_QUEUE_SYNC',
    queue: localQueue,
    bridgeMeta: getBridgeStatus(),
    timestamp: Date.now()
  }, fastify.websocketServer);
  return { success: true, ...res };
});

fastify.get('/api/khata/present-at-counter/status/:id', async (request, reply) => {
  const id = String(request.params?.id || '').trim();
  const res = await db.execute({
    sql: `SELECT id, status, terminal_id, created_at_ms, expires_at_ms, acked_by, acked_at_ms
          FROM CounterBeaconQueue WHERE id = ? LIMIT 1`,
    args: [id]
  });
  const row = res.rows?.[0];
  if (!row) return reply.status(404).send({ success: false, found: false, status: 'NOT_FOUND' });
  const expired = Number(row.expires_at_ms || 0) <= Date.now() && row.status === 'PENDING';
  return {
    success: true,
    found: true,
    id: String(row.id),
    status: expired ? 'EXPIRED' : String(row.status),
    terminalId: String(row.terminal_id || 'T1'),
    ackedBy: row.acked_by || null,
    ackedAtMs: Number(row.acked_at_ms || 0)
  };
});

// =========================================================================
// 🖨️ NETWORK SUNMI PRINTER DISPATCH & FLEET COMMAND QUEUE
// Enables billing on Laptop and automated instant receipt printing on Sunmi
// =========================================================================

let pendingPrintJobs = [];
let pendingFleetCommands = [];

const normalizeTerminal = (raw) => {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean || clean === 'SUNMI-D2-REG01' || clean === '1' || clean === 'SUNMI' || clean === 'T1') return 'T1';
  if (clean === 'F100' || clean === '2' || clean === 'T2') return 'T2';
  if (clean === 'LAPTOP-01' || clean === 'WEB-POS' || clean === '3' || clean === 'T3' || clean === 'DESKTOP' || clean === 'LAPTOP') return 'T3';
  if (clean === 'LAPTOP-02' || clean === 'WEB-POS-2' || clean === '4' || clean === 'T4' || clean === 'DESKTOP2') return 'T4';
  if (clean === 'PHONE-01' || clean === 'MOBILE-01' || clean === 'M1' || clean === 'PHONE1') return 'M1';
  if (clean === 'PHONE-02' || clean === 'MOBILE-02' || clean === 'M2' || clean === 'PHONE2') return 'M2';
  return clean;
};

// Dispatch print job across WebSocket and save to pending queue
const dispatchNetworkPrint = (job) => {
  const now = Date.now();
  pendingPrintJobs.push(job);
  // Prune jobs older than 5 minutes
  pendingPrintJobs = pendingPrintJobs.filter(j => now - j.createdAt < 300000);

  // 1. Instant Push via WebSocket to connected Sunmi terminals
  console.log('📡 [Hardware Print Dispatch] wsServer exists:', Boolean(fastify.websocketServer), 'Clients size:', fastify.websocketServer?.clients?.size);
  if (fastify.websocketServer?.clients) {
    let wsDelivered = false;
    const wsEvent = JSON.stringify({
      type: 'PRINT_REQUEST',
      jobId: job.id,
      terminalId: job.terminalId,
      payload: job.payload,
      sentAt: new Date().toISOString()
    });
    fastify.websocketServer.clients.forEach((c) => {
      if (c.readyState === 1) { // 1 = OPEN
        c.send(wsEvent);
        wsDelivered = true;
      }
    });
    if (wsDelivered) {
      job.status = 'WS_DELIVERED';
    }
  }
};

// POST /api/print & /api/hardware/print: Dispatch receipt from Laptop to Sunmi
const handlePrintDispatch = async (request, reply) => {
  try {
    const body = request.body || {};
    const rawTerminal = body.terminalId || body.targetTerminal || 'T1';
    const terminalId = normalizeTerminal(rawTerminal);
    const payload = body.payload || body;
    const jobId = body.jobId || `print_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const job = {
      id: jobId,
      terminalId,
      type: 'PRINT_REQUEST',
      payload,
      status: 'PENDING',
      createdAt: Date.now()
    };

    dispatchNetworkPrint(job);
    fastify.log.info(`🖨️ [Server Print Queue] Print job ${jobId} dispatched to terminal ${terminalId}`);

    // If CASH sale, also broadcast cash drawer kick signal to Sunmi RJ11 solenoid
    if (payload.paymentMode === 'CASH' || payload.paymentMethod === 'CASH') {
      const kickMsg = JSON.stringify({
        type: 'REMOTE_DRAWER_KICK',
        command: 'DRAWER_KICK',
        terminalId,
        payload: { saleTotal: payload.total || payload.paidAmount, paymentMode: 'CASH' },
        sentAt: new Date().toISOString()
      });
      if (fastify.websocketServer?.clients) {
        fastify.websocketServer.clients.forEach((c) => {
          if (c.readyState === 1) c.send(kickMsg);
        });
      }
      pendingFleetCommands.push({
        id: `kick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        terminalId,
        command: 'DRAWER_KICK',
        payload: { saleTotal: payload.total || payload.paidAmount, paymentMode: 'CASH' },
        timestamp: Date.now()
      });
    }

    return {
      success: true,
      jobId,
      terminalId,
      message: `Print job enqueued and broadcast to Sunmi Terminal ${terminalId}`
    };
  } catch (err) {
    fastify.log.error(err);
    return reply.status(500).send({ success: false, error: err.message });
  }
};

fastify.post('/api/print', handlePrintDispatch);
fastify.post('/api/hardware/print', handlePrintDispatch);

// GET /api/print/pending: Sunmi polls for pending print jobs
fastify.get('/api/print/pending', async (request) => {
  const target = normalizeTerminal(request.query?.terminalId || 'T1');
  const now = Date.now();
  const jobs = [];

  for (const job of pendingPrintJobs) {
    if (job.status === 'PENDING' && (now - job.createdAt < 60000)) {
      if (job.terminalId === target || job.terminalId === 'ALL' || target === 'ALL') {
        jobs.push({
          id: job.id,
          command: 'PRINT_REQUEST',
          type: 'PRINT_REQUEST',
          payload: job.payload,
          createdAt: job.createdAt
        });
        job.status = 'DELIVERED';
      }
    }
  }

  return { success: true, terminalId: target, count: jobs.length, jobs, commands: jobs };
});

// POST /api/print/complete: Acknowledge printed receipt
fastify.post('/api/print/complete', async (request) => {
  const { jobId } = request.body || {};
  if (jobId) {
    const job = pendingPrintJobs.find(j => j.id === jobId);
    if (job) job.status = 'PRINTED';
  }
  return { success: true };
});

// POST /api/register/command: Fleet command bridge (drawer kick, clear cart, remote print)
fastify.post('/api/register/command', async (request, reply) => {
  try {
    const body = request.body || {};
    const terminalId = normalizeTerminal(body.terminalId || body.terminal);
    const rawCmd = String(body.command || body.type || '').trim().toUpperCase();
    if (!rawCmd) return reply.status(400).send({ error: 'command required' });

    const cleanCmd = rawCmd.startsWith('REMOTE_') ? rawCmd.replace('REMOTE_', '') : rawCmd;
    if (cleanCmd === 'DRAWER_KICK' || cleanCmd.includes('DRAWER')) {
      const auth = await isManagerAuthorized(request);
      if (!auth.authorized) {
        return reply.status(401).send({ error: 'Manager authorization required for drawer actuation' });
      }
    }
    const cmdId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const newCmd = {
      id: cmdId,
      terminalId,
      command: cleanCmd,
      payload: body.payload || {},
      timestamp: Date.now()
    };
    pendingFleetCommands.push(newCmd);

    // Broadcast over WebSocket if open
    if (fastify.websocketServer?.clients) {
      const msg = JSON.stringify({
        type: cleanCmd,
        command: cleanCmd,
        terminalId,
        payload: newCmd.payload
      });
      fastify.websocketServer.clients.forEach(c => {
        if (c.readyState === 1) c.send(msg);
      });
    }

    return { success: true, dispatched: true, terminalId, command: cleanCmd, commandId: cmdId };
  } catch (err) {
    return reply.status(500).send({ error: 'Command dispatch failed', details: err?.message });
  }
});

// GET /api/register/command: Poll for fleet commands
fastify.get('/api/register/command', async (request) => {
  const terminalId = normalizeTerminal(request.query?.terminalId || 'ALL');
  const now = Date.now();
  const matched = [];

  pendingFleetCommands = pendingFleetCommands.filter(cmd => {
    if (now - cmd.timestamp > 60000) return false;
    if (cmd.terminalId === terminalId || cmd.terminalId === 'ALL' || terminalId === 'ALL') {
      matched.push({
        command: cmd.command,
        type: cmd.command,
        payload: cmd.payload,
        id: cmd.id
      });
      return false; // Remove popped command
    }
    return true;
  });

  return { success: true, terminalId, commands: matched };
});

// Autonomous Multi-Register Heartbeat Ingest & Command Relay (3.5s loop in App.tsx)
const handleRegisterHeartbeat = async (request) => {
  const body = request.body || {};
  const query = request.query || {};
  const rawTerminal = body.terminalId || body.id || query.terminalId || query.id || 'T1';
  const terminalId = normalizeTerminal(rawTerminal);
  const clientUuid = body.clientUuid || query.clientUuid || null;
  const now = Date.now();
  const matched = [];

  const existing = fleetCartSnapshots.get(terminalId) || {
    terminalId,
    terminalName: terminalId === 'T1' ? 'Counter 1 (Sunmi D2 Mini)' : terminalId === 'T2' ? 'Counter 2 (Feitian F100 Mobile)' : terminalId === 'T4' ? 'Counter 4 (Desktop Web POS 2)' : terminalId.startsWith('M') ? `Floor Phone (${terminalId})` : 'Counter 3 (Desktop Web POS 1)',
    cashierName: body.cashierName || 'Cashier',
    items: [],
    itemCount: 0,
    total: 0,
    customerName: 'Walk-in',
    status: 'IDLE'
  };

  fleetCartSnapshots.set(terminalId, {
    ...existing,
    terminalId,
    clientUuid: clientUuid || existing.clientUuid || null,
    cashierName: body.cashierName || existing.cashierName,
    updatedAtEpoch: now,
    lastSeen: now,
    isOnline: true
  });
  persistFleetSnapshotsToDb().catch(() => {});

  // 1. Pop pending fleet commands
  pendingFleetCommands = pendingFleetCommands.filter(cmd => {
    if (now - cmd.timestamp > 60000) return false;
    if (cmd.terminalId === terminalId || cmd.terminalId === 'ALL' || terminalId === 'ALL') {
      matched.push({
        command: cmd.command,
        type: cmd.command,
        payload: cmd.payload,
        id: cmd.id
      });
      return false;
    }
    return true;
  });

  // 2. Pop pending print jobs
  for (let i = pendingPrintJobs.length - 1; i >= 0; i--) {
    const job = pendingPrintJobs[i];
    if (job.status === 'PENDING' && (job.terminalId === terminalId || job.terminalId === 'ALL')) {
      matched.push({
        command: 'PRINT_REQUEST',
        type: 'PRINT_REQUEST',
        payload: job.payload,
        id: job.id,
        jobId: job.id
      });
      job.status = 'DISPATCHED';
    }
  }

  const registersList = Array.from(fleetCartSnapshots.values()).map(r => ({
    ...r,
    isOnline: (now - (r.updatedAtEpoch || r.lastSeen || 0)) < 45000,
    secondsSinceLastSeen: Math.floor((now - (r.updatedAtEpoch || r.lastSeen || 0)) / 1000)
  }));

  return {
    success: true,
    terminalId,
    timestamp: now,
    serverEpoch: now,
    commands: matched,
    registers: registersList
  };
};

fastify.post('/api/register/heartbeat', handleRegisterHeartbeat);
fastify.get('/api/register/heartbeat', handleRegisterHeartbeat);


}
