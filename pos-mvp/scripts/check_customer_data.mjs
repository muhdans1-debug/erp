import WebSocket from 'ws';

async function getPageWsUrl() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const pages = await res.json();
  const mainPage = pages.find(p => p.title === 'Layali POS' && p.type === 'page');
  if (!mainPage) throw new Error('Main page not found');
  return mainPage.webSocketDebuggerUrl;
}

function sendCommand(ws, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 100000);
    const handler = (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id === id) {
        ws.off('message', handler);
        if (msg.error) reject(msg.error);
        else resolve(msg.result);
      }
    };
    ws.on('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function run() {
  const wsUrl = await getPageWsUrl();
  const ws = new WebSocket(wsUrl);
  await new Promise(res => ws.on('open', res));

  // Enable Log and Runtime
  await sendCommand(ws, 'Runtime.enable');
  await sendCommand(ws, 'Log.enable');

  const evalResult = await sendCommand(ws, 'Runtime.evaluate', {
    expression: `(async () => {
      // Test fetch customers from window / apiConfig
      const apiUrl = (window.__API_URL__ || '') + '/api/customers';
      let fetchRes = null;
      try {
        const r = await fetch(apiUrl);
        const data = await r.json();
        const esaCustomer = Array.isArray(data) ? data.find(c => c.name && c.name.toLowerCase().includes('esa')) : null;
        fetchRes = {
          status: r.status,
          total: Array.isArray(data) ? data.length : typeof data,
          foundEsa: !!esaCustomer,
          esa: esaCustomer
        };
      } catch (err) {
        fetchRes = { error: err.message };
      }

      // Check localStorage keys
      const lsKeys = Object.keys(localStorage);

      return {
        apiUrl,
        fetchRes,
        lsKeys
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  console.log('Inspection Result:', JSON.stringify(evalResult.result.value, null, 2));
  ws.close();
}

run().catch(console.error);
