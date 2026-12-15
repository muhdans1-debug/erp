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
        // Test fetch from inside the webview to Edge API
        try {
          const res = await fetch('https://askar-edge-api.layali-askar-pos.workers.dev/khata/ledger?sort=highest', {
            headers: { 'x-pos-client': 'store-pos' }
          });
          const json = await res.json();
          const esa = json.customers?.find(c => c.name && c.name.toLowerCase().includes('esa'));
          return {
            status: res.status,
            totalCustomers: json.customers?.length,
            esaFoundInEdge: !!esa,
            esa
          };
        } catch (e) {
          return { error: e.message, stack: e.stack };
        }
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
