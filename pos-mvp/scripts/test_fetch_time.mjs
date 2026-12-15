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
        const t0 = performance.now();
        try {
          const r = await fetch('https://askar-edge-api.layali-askar-pos.workers.dev/khata/ledger?sort=highest', {
            headers: { 'x-pos-client': 'store-pos' },
            signal: AbortSignal.timeout(2000)
          });
          const t1 = performance.now();
          return { ok: r.ok, status: r.status, ms: Math.round(t1 - t0) };
        } catch (e) {
          const t1 = performance.now();
          return { error: e.name + ': ' + e.message, ms: Math.round(t1 - t0) };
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
