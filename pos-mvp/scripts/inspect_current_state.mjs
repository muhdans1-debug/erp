import WebSocket from 'ws';

async function run() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const pages = await res.json();
  const mainPage = pages.find(p => p.title === 'Layali POS' && p.type === 'page');
  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  ws.send(JSON.stringify({
    id: 1,
    method: 'Runtime.evaluate',
    params: {
      expression: `(async () => {
        // Let's inspect React fiber tree or trigger a refresh
        // Find Khata Hub modal container or React root
        const root = document.querySelector('#root');
        // Let's test calling fetchKhataCustomers equivalent
        const headers = {
          'x-pos-client': 'store-pos',
          'x-manager-pin': '1234'
        };
        const url = 'https://askar-edge-api.layali-askar-pos.workers.dev';
        const res = await fetch(url + '/khata/ledger?sort=highest', { headers });
        const json = await res.json();
        const esa = json.customers?.find(c => c.name && c.name.toLowerCase().includes('esa'));

        // Also check if local SQLite has Customer table on Sunmi device
        return {
          resStatus: res.status,
          customerCount: json.customers?.length,
          esaFound: !!esa,
          esaName: esa?.name,
          esaBalance: esa?.balance,
          esaDepositStatus: esa?.card_deposit_status,
          esaDepositAmt: esa?.card_deposit_amount
        };
      })()`,
      awaitPromise: true,
      returnByValue: true
    }
  }));

  ws.on('message', d => {
    const data = JSON.parse(d);
    if (data.id === 1) {
      console.log('Result:', data.result?.result?.value);
      ws.close();
    }
  });
}

run().catch(console.error);
