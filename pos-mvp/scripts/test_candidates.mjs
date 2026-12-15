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
      expression: `(() => {
        // Let's see what getResilientApiCandidates does by reproducing its logic:
        const custom = (typeof window !== 'undefined' && (localStorage.getItem('master_server_url') || localStorage.getItem('server_ip'))) || '';
        let cleanCustom = '';
        if (custom && custom.trim() && !custom.includes('askar-khata-pwa.vercel.app') && !custom.includes('192.168.8.7') && !custom.includes('192.168.8.20')) {
          cleanCustom = custom.trim();
          if (!cleanCustom.startsWith('http://') && !cleanCustom.startsWith('https://')) {
            cleanCustom = cleanCustom.includes('.') ? 'https://' + cleanCustom : 'http://' + cleanCustom + ':3000';
          }
        }
        let originCandidate = '';
        if (typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null' && !window.location.origin.startsWith('file:')) {
          originCandidate = window.location.origin.replace(/\\/$/, '');
        }
        const isLocalHostMachine = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

        return [
          'https://askar-edge-api.layali-askar-pos.workers.dev',
          cleanCustom,
          originCandidate,
          isLocalHostMachine ? 'http://localhost:3000' : '',
          'http://192.168.8.7:3000'
        ].filter((val, idx, arr) => Boolean(val) && arr.indexOf(val) === idx);
      })()`,
      returnByValue: true
    }
  }));

  ws.on('message', d => {
    const data = JSON.parse(d);
    if (data.id === 1) {
      console.log('Candidates:', data.result?.result?.value);
      ws.close();
    }
  });
}

run().catch(console.error);
