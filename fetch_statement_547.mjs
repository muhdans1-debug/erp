async function test() {
  const res = await fetch('https://askar-edge-api.layali-askar-pos.workers.dev/api/khata/statement/7eeb47f9-6c53-468f-97ff-eff858a4f472');
  const data = await res.json();
  console.log('Response keys:', Object.keys(data));
  console.log(JSON.stringify(data, null, 2).slice(0, 800));
}
test().catch(console.error);
