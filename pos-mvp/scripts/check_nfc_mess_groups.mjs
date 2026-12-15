async function checkMessGroups() {
  const edgeUrl = "https://askar-edge-api.layali-askar-pos.workers.dev";
  const localUrl = "http://localhost:3000";
  const headers = { "x-pos-client": "store-pos" };

  console.log("=== CHECKING EDGE API ===");
  try {
    const res = await fetch(`${edgeUrl}/api/nfc/mess-groups`, { headers });
    const data = await res.json();
    console.log("Edge Groups:", JSON.stringify(data, null, 2));
  } catch (err) {
    console.error("Edge error:", err.message);
  }

  console.log("\n=== CHECKING LOCAL FASTIFY ===");
  try {
    const res = await fetch(`${localUrl}/api/nfc/mess-groups`, { headers });
    const data = await res.json();
    console.log("Local Groups:", JSON.stringify(data, null, 2));
  } catch (err) {
    console.error("Local error:", err.message);
  }
}

checkMessGroups();
