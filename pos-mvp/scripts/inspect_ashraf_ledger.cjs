async function main() {
  const res = await fetch('http://localhost:3000/api/customers/9e0649d4-b811-45b2-b2b2-b6bab3a7ed8e/statement?all=true', {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const data = await res.json();
  const st = data.statement || [];
  console.log('Total entries:', st.length);
  console.log('Customer summary:', {
    name: data.customer?.name,
    currentBalance: data.customer?.currentBalance,
    personalBalance: data.customer?.personalBalance,
    messShare: data.customer?.messShare
  });
  st.forEach((e, idx) => {
    console.log(`#${idx + 1} [${e.type}] amt=${e.amount} (raw: ${e.raw_amount}) mess_id="${e.mess_id}" ref="${e.reference}" date=${e.timestamp}`);
  });
}
main().catch(console.error);
