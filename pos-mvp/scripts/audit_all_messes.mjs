async function auditAllMesses() {
  const edgeUrl = "https://askar-edge-api.layali-askar-pos.workers.dev";
  const headers = { "x-pos-client": "store-pos" };

  console.log("Fetching all Mess Groups from Edge API...");
  const res = await fetch(`${edgeUrl}/api/khata/messes`, { headers });
  const data = await res.json();
  const groups = Array.isArray(data) ? data : (data.messes || data.groups || data.data || []);

  console.log(`\nFound ${groups.length} Mess Group(s):`);
  console.log(JSON.stringify(groups, null, 2));

  for (const group of groups) {
    console.log(`\n========================================`);
    console.log(`GROUP: ${group.name} (ID: ${group.id})`);
    console.log(`Total Group Balance: BD ${(group.totalBalance || group.balance || 0).toFixed(3)}`);
    console.log(`Members Count: ${group.members?.length || group.memberCount || 0}`);
    
    // Fetch detailed member info if available
    if (group.members && group.members.length > 0) {
      console.log("Active Members:");
      group.members.forEach((m, idx) => {
        console.log(`  [${idx + 1}] ID: ${m.id} | Name: ${m.name} | Mess Share: BD ${(m.messShare || 0).toFixed(3)} | Personal Tab: BD ${(m.personalBalance || 0).toFixed(3)} | Total: BD ${(m.balance || 0).toFixed(3)}`);
      });
    }
  }
}

auditAllMesses().catch(console.error);
