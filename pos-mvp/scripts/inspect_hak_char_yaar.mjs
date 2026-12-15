async function inspectHakCharYaar() {
  const edgeUrl = "https://askar-edge-api.layali-askar-pos.workers.dev";
  const headers = { "x-pos-client": "store-pos" };

  console.log("=== 1. Fetching Mess Group Details & Ledger for HAK CHAR YAAR ===");
  try {
    const res = await fetch(`${edgeUrl}/api/nfc/mess-groups`, { headers });
    const data = await res.json();
    const group = (data.messGroups || []).find(g => 
      g.id === "mess_mwzdsdtee54s" || (g.name || g.group_name || "").toLowerCase().includes("hak")
    );
    console.log("Group Info:", JSON.stringify({
      id: group?.id,
      name: group?.name || group?.group_name,
      totalBalance: group?.totalBalance,
      members: group?.members,
      ledgerCount: group?.messLedger?.length
    }, null, 2));

    console.log("\nGroup Ledger Entries:");
    console.log(JSON.stringify(group?.messLedger, null, 2));
  } catch (err) {
    console.error("Error fetching group:", err);
  }

  console.log("\n=== 2. Fetching Raw Khata Ledger from Edge API ===");
  try {
    const res = await fetch(`${edgeUrl}/api/ledger?limit=100`, { headers });
    const data = await res.json();
    const allEntries = data.entries || data.ledger || data.data || [];
    const hakEntries = allEntries.filter(e => 
      e.mess_id === "mess_mwzdsdtee54s" || 
      (e.reference || "").toLowerCase().includes("hak") ||
      (e.messName || "").toLowerCase().includes("hak")
    );
    console.log(`Found ${hakEntries.length} entries for HAK CHAR YAAR in /api/ledger:`);
    console.log(JSON.stringify(hakEntries, null, 2));
  } catch (err) {
    console.error("Error fetching raw ledger:", err);
  }

  console.log("\n=== 3. Fetching Journal from Edge API ===");
  try {
    const res = await fetch(`${edgeUrl}/api/journal?limit=100`, { headers });
    const data = await res.json();
    const journalEntries = data.entries || data.journal || data.data || [];
    const hakJournal = journalEntries.filter(e => 
      e.mess_id === "mess_mwzdsdtee54s" || 
      (e.reference || "").toLowerCase().includes("hak")
    );
    console.log(`Found ${hakJournal.length} entries in /api/journal:`);
    console.log(JSON.stringify(hakJournal, null, 2));
  } catch (err) {
    console.error("Error fetching journal:", err);
  }
}

inspectHakCharYaar();
