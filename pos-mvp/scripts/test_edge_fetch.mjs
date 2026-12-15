async function run() {
  const edgeUrl = "https://askar-edge-api.layali-askar-pos.workers.dev";
  const headers = { "x-pos-client": "store-pos" };

  console.log("--- 1. Fetching Customer Statement for Muhammed kaleem ---");
  const res1 = await fetch(`${edgeUrl}/api/customers/567b3a2f-5beb-4766-bf61-7d237efa830d/statement`, { headers });
  const data1 = await res1.json();
  console.log("Customer data:", {
    name: data1.customer?.name,
    balance: data1.customer?.balance,
    currentBalance: data1.currentBalance,
    statementCount: data1.statement?.length
  });
  console.log("Statement entries:");
  console.table(data1.statement?.map(s => ({ id: s.id, amount: s.amount, type: s.type, ref: s.reference })));

  console.log("\n--- 2. Fetching Customer Statement for Malik salaman ---");
  const res2 = await fetch(`${edgeUrl}/api/customers/f8dd6c6f-fa2c-4734-b3d0-d2618639b92c/statement`, { headers });
  const data2 = await res2.json();
  console.log("Customer data:", {
    name: data2.customer?.name,
    balance: data2.customer?.balance,
    currentBalance: data2.currentBalance,
    statementCount: data2.statement?.length
  });
  console.log("Statement entries:");
  console.table(data2.statement?.map(s => ({ id: s.id, amount: s.amount, type: s.type, ref: s.reference })));

  console.log("\n--- 3. Fetching Mess Group Statement for HAK CHAR YAAR ---");
  const res3 = await fetch(`${edgeUrl}/api/nfc/mess-groups/mess_mwzdsdtee54s/statement`, { headers });
  const data3 = await res3.json();
  console.log("Mess Group data:", {
    name: data3.customer?.name || data3.messGroup?.group_name,
    totalBalance: data3.messGroup?.totalBalance,
    equalSplitShare: data3.messGroup?.equalSplitShare,
    statementCount: data3.statement?.length
  });
  console.log("Statement entries:");
  console.table(data3.statement?.map(s => ({ id: s.id, amount: s.amount, type: s.type, ref: s.reference })));
}

run().catch(console.error);
