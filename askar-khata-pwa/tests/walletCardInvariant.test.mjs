import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWalletCardsFromLedger, getMessRowAmounts, normalizeTabPayload } from '../src/utils/walletCards.js';

test('Archetype 1: Personal-only customer displays Personal at Card 0 equal to Total', () => {
  const payload = {
    id: 'dbbfc63b-e33d-471d-9214-26df0d740a8b',
    name: 'Lakhwinder nass',
    balance: 12.6,
    personalBalance: 12.6,
    messShare: 0,
    messes: []
  };
  const ledger = normalizeTabPayload(payload, payload.id);
  const cards = buildWalletCardsFromLedger(ledger, 'en');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].type, 'PERSONAL');
  assert.equal(cards[0].balance, 12.6);
});

test('Archetype 2: Single-Mess customer with 0 personal debt lands on Mess at Card 0 (NEVER 0.000) and places Outstanding Balance Owed LAST', () => {
  const payload = {
    id: 'ee5e80db-4b16-45de-9433-bb5702483be2',
    name: 'Murtaza nass',
    balance: 4.659,
    personalBalance: 0,
    messShare: 4.659,
    messes: [
      { id: 'mess_1', name: 'ROOM 1 MESS', memberShare: 4.659, myShare: 4.659, groupTotal: 14.0, memberCount: 3 }
    ]
  };
  const ledger = normalizeTabPayload(payload, payload.id);
  const cards = buildWalletCardsFromLedger(ledger, 'en');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].type, 'MESS', 'Mess-only customer must land directly on MESS card rather than a 0.000 Personal card');
  assert.equal(cards[0].balance, 4.659, 'MESS card balance must stay pinned to memberShare for BenefitPay safety');
  assert.equal(cards[0].roomTotal, 14.0, 'MESS card roomTotal must preserve full room total for hero display');
  assert.equal(cards[cards.length - 1].type, 'MASTER', 'Outstanding Balance Owed card MUST be last');
  assert.equal(cards[cards.length - 1].balance, 4.659);
});

test('Archetype 3: Multi-Wallet customer (ZUBIR NASS) shows Personal (1.3) at Card 0, then Mess (1.687 share / 5.650 room), then Outstanding Balance Owed (2.987) LAST', () => {
  const payload = {
    id: '7e5a5b02-bc0e-430c-a6c6-f3afc09dbd73',
    name: 'ZUBIR NASS',
    balance: 2.987,
    personalBalance: 1.3,
    messShare: 1.687,
    messes: [
      { id: 'mess_1796133855786_no8k', name: 'ZUBAIR YASIR ASIF MESS', memberShare: 1.687, myShare: 1.687, groupTotal: 5.65, memberCount: 4 }
    ]
  };
  const ledger = normalizeTabPayload(payload, payload.id);
  const cards = buildWalletCardsFromLedger(ledger, 'en');
  assert.equal(cards.length, 3);
  assert.equal(cards[0].type, 'PERSONAL');
  assert.equal(cards[0].balance, 1.3);
  assert.equal(cards[1].type, 'MESS');
  assert.equal(cards[1].balance, 1.687);
  assert.equal(cards[1].roomTotal, 5.65);
  assert.equal(cards[2].type, 'MASTER');
  assert.equal(cards[2].balance, 2.987);
});

test('Archetype 4: Defensive fallback merges Edge legacy shape (wallets.messes when top-level messShare omitted)', () => {
  const edgeLegacyPayload = {
    success: true,
    customer: {
      id: '7e5a5b02-bc0e-430c-a6c6-f3afc09dbd73',
      name: 'ZUBIR NASS',
      balance: 2.987,
      personalBalance: 1.3,
      messes: [{ id: 'mess_1796133855786_no8k', name: 'ZUBAIR YASIR ASIF MESS' }]
    },
    messes: [{ id: 'mess_1796133855786_no8k', group_name: 'ZUBAIR YASIR ASIF MESS', totalBalance: 5.65 }],
    wallets: {
      personal: 1.3,
      messes: [{ id: 'mess_1796133855786_no8k', name: 'ZUBAIR YASIR ASIF MESS', memberShare: 1.687, groupTotal: 5.65, memberCount: 4 }]
    }
  };
  const ledger = normalizeTabPayload(edgeLegacyPayload, '7e5a5b02-bc0e-430c-a6c6-f3afc09dbd73');
  assert.equal(ledger.messShare, 1.687);
  const cards = buildWalletCardsFromLedger(ledger, 'en');
  assert.equal(cards[0].type, 'PERSONAL');
  assert.equal(cards[1].balance, 1.687);
  assert.equal(cards[cards.length - 1].type, 'MASTER');
  assert.equal(cards[cards.length - 1].balance, 2.987);
});

test('Archetype 5: Deposit-In-Credit with 0 Personal Debt shows Personal Deposit Card first and Consolidated MASTER last', () => {
  const payload = {
    id: 'cust_dep_only',
    name: 'Deposit Customer',
    balance: 5.0,
    personalBalance: 0,
    messShare: 0,
    card_deposit_amount: 5.0,
    card_deposit_status: 'IN_CREDIT',
    messes: []
  };
  const ledger = normalizeTabPayload(payload, payload.id);
  const cards = buildWalletCardsFromLedger(ledger, 'en');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].type, 'PERSONAL');
  assert.equal(cards[0].depositInCredit, 5.0);
  assert.equal(cards[1].type, 'MASTER');
  assert.equal(cards[1].balance, 5.0);
});

test('Mess statement row helper puts Purchased Total on top and Member Split below only for Mess purchases with group_total', () => {
  const messPurchase = getMessRowAmounts({
    type: 'CHARGE',
    subledger_type: 'MESS_SHARE',
    mess_id: 'mess_1',
    amount: 4.0,
    group_total: 12.0,
    member_count: 3
  });
  assert.equal(messPurchase.hasDualMessAmounts, true);
  assert.equal(messPurchase.fullBasketBill, 12.0);
  assert.equal(messPurchase.memberShareBill, 4.0);
  assert.equal(messPurchase.memberCount, 3);

  const messPayment = getMessRowAmounts({
    type: 'PAYMENT',
    mess_id: 'mess_1',
    amount: 4.0,
    raw_amount: -4.0,
    group_total: null
  });
  assert.equal(messPayment.hasDualMessAmounts, false);
  assert.equal(messPayment.isPayment, true);

  const departureRow = getMessRowAmounts({
    type: 'MESS_REALLOCATION',
    mess_id: 'mess_1',
    amount: 2.5,
    group_total: 10.0,
    reference: 'Roommate Departure Share'
  });
  assert.equal(departureRow.hasDualMessAmounts, false);

  const legacyNullGroupTotal = getMessRowAmounts({
    type: 'PURCHASE',
    subledger_type: 'MESS_SHARE',
    mess_id: 'mess_1',
    amount: 4.5,
    group_total: null
  });
  assert.equal(legacyNullGroupTotal.hasDualMessAmounts, false);
});
