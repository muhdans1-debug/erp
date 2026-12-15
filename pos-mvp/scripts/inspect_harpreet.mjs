async function test() {
  try {
    const res = await fetch("https://askar-edge-api.layali-askar-pos.workers.dev/api/customers", {
      headers: { "x-pos-client": "store-pos" }
    });
    const data = await res.json();
    const custs = Array.isArray(data) ? data : (data.customers || data.data || []);
    const matches = custs.filter(c => (c.name || "").toLowerCase().includes("harpreet") || (c.name || "").toLowerCase().includes("singh"));
    console.log("Matches on Cloudflare D1:", JSON.stringify(matches, null, 2));

    const resMesses = await fetch("https://askar-edge-api.layali-askar-pos.workers.dev/api/khata/messes", {
      headers: { "x-pos-client": "store-pos" }
    });
    const messData = await resMesses.json();
    console.log("Mess Groups on Cloudflare:", JSON.stringify(messData, null, 2));
  } catch (err) {
    console.error(err);
  }
}
test();
