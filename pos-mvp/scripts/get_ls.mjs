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
        return {
          master_server_url: localStorage.getItem('master_server_url'),
          server_ip: localStorage.getItem('server_ip'),
          location: window.location.href
        };
      })()`,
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
