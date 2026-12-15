import db from '../db.js';

async function checkBothAshrafs() {
  const res = await fetch(`http://127.0.0.1:3000/khata/ledger?sort=highest&all=true`, {
    headers: { 'x-pos-client': 'store-pos' }
  });
  const data = await res.json();
  const matches = (data.customers || []).filter(c => c.name.toLowerCase().includes('ashraf'));
  console.log(`Found ${matches.length} matches for 'Ashraf' in /khata/ledger:`);
  for (const m of matches) {
    console.log(`ID: ${m.id}`);
    console.log(`Name: ${m.name}`);
    console.log(`CardUID: ${m.cardUid}`);
    console.log(`Current Balance: ${m.currentBalance}`);
    console.log(`Personal Balance: ${m.personalBalance}`);
    console.log(`Mess Share: ${m.messShare}`);
    console.log(`Mess Group Total: ${m.messGroupTotal}`);
    console.log(`Messes:`, m.messes);
  }
}
checkBothAshrafs();
