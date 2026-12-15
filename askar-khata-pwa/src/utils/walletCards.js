/**
 * Normalized Tab Payload Parser & 3D Wallet Builder
 * Orders cards as: Personal (when active/solo) -> Room Mess Cards -> Outstanding Balance Owed (LAST),
 * so customers are not confronted by a large consolidated total on first launch while Mess-only users still land directly on their Mess card.
 */

export function normalizeTabPayload(data, fallbackCustomerId = '') {
  if (!data) return null;
  const custData = data.customer || data;
  const rawDeposit = data.deposit || custData.deposit || data.wallets?.deposit;
  const allTx =
    data.transactions ||
    data.statement ||
    data.entries ||
    data.recentPurchases ||
    data.ledger ||
    data.messGroup?.messLedger ||
    custData.transactions ||
    [];

  // Merge messes from root, customer, and wallets.messes so Edge responses without top-level memberShare still hydrate accurately
  const primaryMesses = Array.isArray(data.messes)
    ? data.messes
    : Array.isArray(custData.messes)
      ? custData.messes
      : [];
  const walletMesses = Array.isArray(data.wallets?.messes) ? data.wallets.messes : [];
  const walletMessMap = new Map(walletMesses.map((wm) => [String(wm.id), wm]));

  const baseMessList = primaryMesses.length > 0 ? primaryMesses : walletMesses;
  const mergedMesses = baseMessList.map((m) => {
    const wm = walletMessMap.get(String(m.id));
    const memberShare = Number(m.memberShare ?? m.myShare ?? wm?.memberShare ?? wm?.myShare ?? 0);
    const groupTotal = Number(m.groupTotal ?? m.totalBalance ?? wm?.groupTotal ?? wm?.totalBalance ?? 0);
    const memberCount = Number(m.memberCount ?? wm?.memberCount ?? 1);
    const equalSplitShare = Number(
      m.equalSplitShare ?? wm?.equalSplitShare ?? groupTotal / Math.max(1, memberCount)
    );
    return {
      ...wm,
      ...m,
      name: m.name || m.group_name || wm?.name || 'Room Mess',
      memberShare: Number(memberShare.toFixed(3)),
      myShare: Number(memberShare.toFixed(3)),
      groupTotal: Number(groupTotal.toFixed(3)),
      totalBalance: Number(groupTotal.toFixed(3)),
      memberCount,
      equalSplitShare: Number(equalSplitShare.toFixed(3))
    };
  });

  const computedMessSum = Number(
    mergedMesses.reduce((sum, m) => sum + Math.max(0, Number(m.memberShare ?? m.myShare ?? 0)), 0).toFixed(3)
  );
  const rawMessShare = custData.messShare ?? custData.mess_share ?? data.messShare;
  const messShareVal =
    rawMessShare !== undefined && rawMessShare !== null
      ? Math.max(0, Number(rawMessShare))
      : computedMessSum;

  const balanceVal = Number(custData.balance ?? custData.currentBalance ?? data.balance ?? data.currentBalance ?? 0);
  const depAmt = Number(
    custData.card_deposit_amount ?? rawDeposit?.amount ?? data.depositAmount ?? data.card_deposit_amount ?? 0
  );
  const depStatus = String(
    custData.card_deposit_status || rawDeposit?.status || data.card_deposit_status || data.depositStatus || 'NONE'
  ).toUpperCase();
  const depInCredit =
    depStatus === 'IN_CREDIT' ||
    depStatus === 'DEFERRED_CREDIT' ||
    depStatus === 'DEFERRED_PAYDAY' ||
    Boolean(rawDeposit?.inCredit) ||
    Boolean(custData.depositInCredit)
      ? depAmt
      : 0;

  const explicitPersonal = custData.personalBalance ?? custData.personal_balance ?? data.wallets?.personal;
  const personalVal =
    explicitPersonal !== undefined && explicitPersonal !== null
      ? Math.max(0, Number(explicitPersonal))
      : Math.max(0, Number((balanceVal - messShareVal - depInCredit).toFixed(3)));

  return {
    id: custData.id || data.id || fallbackCustomerId,
    name: custData.name || data.name || 'Valued Customer',
    cpr: custData.cpr || data.cpr || '—',
    phone: custData.phone || data.phone || '',
    barcodeCode: custData.barcodeCode || data.barcodeCode || '',
    balance: Number(balanceVal.toFixed(3)),
    personalBalance: Number(personalVal.toFixed(3)),
    messShare: Number(messShareVal.toFixed(3)),
    depositInCredit: Number(depInCredit.toFixed(3)),
    messes: mergedMesses,
    credit_limit: Number(custData.credit_limit ?? custData.creditLimit ?? data.credit_limit ?? data.creditLimit ?? 30.0),
    hasPin:
      custData.hasPin !== undefined
        ? Boolean(custData.hasPin)
        : data.hasPin !== undefined
          ? Boolean(data.hasPin)
          : undefined,
    is_active:
      custData.is_active !== undefined
        ? Number(custData.is_active)
        : data.is_active !== undefined
          ? Number(data.is_active)
          : custData.isActive === false
            ? 0
            : 1,
    card_deposit_amount: depAmt,
    card_deposit_status: depStatus,
    cash_advance_balance: Number(custData.cash_advance_balance ?? data.cash_advance_balance ?? 0),
    payday_day_of_month: Number(custData.payday_day_of_month ?? data.payday_day_of_month ?? 28),
    transactions: Array.isArray(allTx) ? allTx : [],
    recentPurchases: Array.isArray(allTx) ? allTx : [],
    cycleBreakdown: data.cycleBreakdown || custData.cycleBreakdown || null
  };
}

/**
 * Extract canonical Mess purchase amounts so every statement surface consistently displays
 * Purchased Total on top and Member Split Share below, while guarding settlements, deposits,
 * departure adjustments, and legacy entries without a valid group_total.
 */
export function getMessRowAmounts(tx) {
  if (!tx) {
    return {
      isDeposit: false,
      isPayment: false,
      isMessSplit: false,
      hasDualMessAmounts: false,
      fullBasketBill: 0,
      memberShareBill: 0,
      memberCount: 1
    };
  }
  const upperType = String(tx.type || '').toUpperCase();
  const refLower = String(tx.reference || '').toLowerCase();
  const isDeposit =
    upperType === 'DEPOSIT_DEFERRED' ||
    tx.subledger_type === 'DEPOSIT_DEFERRED' ||
    upperType === 'CARD_DEPOSIT' ||
    upperType === 'DEPOSIT_COLLECTED' ||
    tx.subledger_type === 'DEPOSIT' ||
    refLower.includes('card security deposit');
  const isDepartureAdjustment =
    upperType === 'MESS_REALLOCATION' ||
    upperType === 'MESS_DEPARTURE_OFFSET' ||
    String(tx.reference || '').includes('Departure Share') ||
    String(tx.reference || '').includes('Departure Clearance');
  const rawSignedAmt = Number(tx.raw_amount ?? tx.amount ?? 0);
  const isPayment =
    !isDeposit &&
    (upperType.includes('SETTLE') || upperType.includes('PAY') || rawSignedAmt < 0);
  const isVoided = Boolean(tx.is_voided || tx.isVoided || upperType === 'VOIDED');
  const isOpening = upperType.includes('OPENING') || upperType.includes('WRITE_OFF');
  const isPurchase =
    !isDeposit &&
    !isPayment &&
    !isDepartureAdjustment &&
    !isOpening &&
    !isVoided &&
    (upperType === 'PURCHASE' || upperType === 'CHARGE' || upperType === '');

  const isMessSplit =
    !isDeposit &&
    !isDepartureAdjustment &&
    Boolean(
      tx.subledger_type === 'MESS_SHARE' ||
        tx.mess_id ||
        tx.is_mess_split ||
        tx.group_total ||
        tx.category === 'MESS_SPLIT' ||
        refLower.includes('mess split')
    );

  const memberShareBill = Number(
    tx.split_share !== null && tx.split_share !== undefined
      ? Math.abs(Number(tx.split_share))
      : Math.abs(Number(tx.amount || 0))
  );
  const rawGroupTotal = Number(tx.group_total || tx.bill_total || 0);
  const fullBasketBill = rawGroupTotal > 0 ? rawGroupTotal : memberShareBill;
  const hasDualMessAmounts =
    isPurchase && isMessSplit && fullBasketBill > memberShareBill + 0.005;

  const inferredMembers =
    Number(tx.member_count || 0) ||
    (memberShareBill > 0.0005 ? Math.round(fullBasketBill / memberShareBill) : 1);
  const memberCount = inferredMembers > 1 ? inferredMembers : 1;

  return {
    isDeposit,
    isPayment,
    isMessSplit,
    hasDualMessAmounts,
    fullBasketBill: Number(fullBasketBill.toFixed(3)),
    memberShareBill: Number(memberShareBill.toFixed(3)),
    memberCount
  };
}

/**
 * Build dynamic 3D multi-card wallet from live ledger record.
 * INVARIANT: Order is Personal -> Mess Room Cards -> Outstanding Balance Owed (MASTER last).
 * When an account has Mess debt and 0 Personal / 0 Deposit, the 0.000 Personal card is omitted
 * so the user opens directly on their active Mess card rather than a misleading 0.000 card.
 */
export function buildWalletCardsFromLedger(ledger, lang = 'en') {
  if (!ledger) return [];
  const cards = [];
  const totalBalance = Number(ledger.balance ?? 0);
  const messes = Array.isArray(ledger.messes) ? ledger.messes : [];
  const totalMessShare = messes.reduce((sum, m) => sum + Number(m.memberShare ?? m.myShare ?? 0), 0);
  const depositInCredit = Number(ledger.depositInCredit || 0);
  const personalBal =
    ledger.personalBalance !== undefined && ledger.personalBalance !== null
      ? Math.max(0, Number(ledger.personalBalance))
      : Math.max(0, Number((totalBalance - totalMessShare - depositInCredit).toFixed(3)));

  const hasMessSplit = messes.length > 0 || totalMessShare > 0.0005;
  const hasBalanceDifference = Math.abs(totalBalance - personalBal) > 0.005 && totalBalance > 0;
  const showMasterTotalLast = hasMessSplit || hasBalanceDifference;
  const isFrozen = ledger.is_active === 0;

  // 1. Obsidian Personal Card (First whenever no mess split, or when personal > 0 or deposit active)
  if (!showMasterTotalLast || personalBal > 0 || depositInCredit > 0 || Number(ledger.card_deposit_amount || 0) > 0) {
    cards.push({
      id: 'card-personal',
      type: 'PERSONAL',
      title: lang === 'ar' ? 'بطاقة العضو الشخصية' : lang === 'ml' ? 'പേഴ്സണൽ അക്കൗണ്ട്' : 'Personal Member Card',
      cardTier: 'OBSIDIAN TITANIUM',
      accountCode: `KHT-${String(ledger.id || 'CUST').slice(-4)}-OB`,
      balance: personalBal,
      creditLimit: Number(ledger.credit_limit || ledger.creditLimit || 30.0),
      depositAmount: Number(ledger.card_deposit_amount || 0),
      depositStatus: String(ledger.card_deposit_status || 'NONE').toUpperCase(),
      depositInCredit: Number(ledger.depositInCredit || 0),
      theme: 'obsidian',
      accentColor: '#0071E3',
      chipStyle: 'gold',
      gradient: 'from-[#1C1C1C] via-[#141414] to-[#0D0D0D]',
      borderGlow:
        'border-[#0071E3]/40 shadow-[0_4px_12px_rgba(0,0,0,0.6),0_16px_36px_rgba(0,0,0,0.8),0_20px_50px_rgba(0,113,227,0.32)]',
      chipColor: 'from-[#0071E3] via-[#0077ED] to-[#003d7a]',
      isFrozen
    });
  }

  // 2. Royal Sapphire Mess Cards (One per Mess Group; `balance` stays strictly `memberShare` for isolated mess view)
  messes.forEach((mess, idx) => {
    const memberShare = Number(mess.memberShare ?? mess.myShare ?? 0);
    const roomTotal = Number(mess.groupTotal || mess.totalBalance || 0);
    const memberCount = Number(mess.memberCount || 1);
    const roommateSplit = Number(mess.equalSplitShare ?? roomTotal / Math.max(1, memberCount));
    const sharePercent =
      roomTotal > 0.0005
        ? Math.min(100, Math.max(0, Math.round((memberShare / roomTotal) * 100)))
        : Math.round(100 / Math.max(1, memberCount));

    cards.push({
      id: `card-mess-${mess.id || idx}`,
      type: 'MESS',
      messId: mess.id,
      title: mess.name || mess.group_name || `Mess Room #${idx + 1}`,
      cardTier: 'ROYAL SAPPHIRE',
      accountCode: `KHT-${String(ledger.id || 'CUST').slice(-4)}-M${idx + 1}`,
      balance: memberShare,
      roomTotal,
      memberCount,
      roommateSplit,
      sharePercent,
      creditLimit: roomTotal,
      theme: 'sapphire',
      accentColor: '#2563EB',
      chipStyle: 'silver',
      gradient: 'from-[#172554] via-[#0f172a] to-[#020617]',
      borderGlow:
        'border-blue-500/40 shadow-[0_4px_12px_rgba(0,0,0,0.6),0_16px_36px_rgba(0,0,0,0.8),0_20px_50px_rgba(37,99,235,0.35)]',
      chipColor: 'from-blue-400 via-blue-600 to-blue-800',
      isFrozen
    });
  });

  // 3. Consolidated Outstanding Balance Owed Card LAST whenever account has Mess or multi-component balance
  if (showMasterTotalLast) {
    const messBal =
      totalMessShare > 0
        ? Number(totalMessShare.toFixed(3))
        : Math.max(0, Number((totalBalance - personalBal - depositInCredit).toFixed(3)));
    cards.push({
      id: 'card-master',
      type: 'MASTER',
      title: lang === 'ar' ? 'إجمالي الرصيد المستحق' : lang === 'ml' ? 'ആകെ നൽകാനുള്ള തുക' : 'Outstanding Balance Owed',
      cardTier: 'TITANIUM EMERALD',
      accountCode: `KHT-${String(ledger.id || 'CUST').slice(-4)}-ALL`,
      balance: Number(totalBalance.toFixed(3)),
      personalBalance: personalBal,
      messBalance: messBal,
      depositBalance: depositInCredit,
      creditLimit: Number(ledger.credit_limit || ledger.creditLimit || 30.0),
      theme: 'emerald',
      accentColor: '#10B981',
      chipStyle: 'platinum',
      gradient: 'from-[#064e3b] via-[#022c22] to-[#01140e]',
      borderGlow:
        'border-emerald-500/40 shadow-[0_4px_12px_rgba(0,0,0,0.6),0_16px_36px_rgba(0,0,0,0.8),0_20px_50px_rgba(16,185,129,0.35)]',
      chipColor: 'from-emerald-400 via-emerald-600 to-emerald-800',
      isFrozen,
      breakdown: { personal: personalBal, messes, deposit: depositInCredit }
    });
  }

  return cards;
}
