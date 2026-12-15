const WebSocket = require('ws');

async function main() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const list = await res.json();
  const page = list.find(p => p.url === 'http://localhost/' || (p.title && p.title.includes('POS')));
  if (!page) {
    console.log('POS page not found');
    return;
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);

  ws.on('open', () => {
    // Inject event logger for keydown and custom events
    const expr = `(() => {
      window.__keyLogs = window.__keyLogs || [];
      if (!window.__loggerInstalled) {
        window.__loggerInstalled = true;
        window.addEventListener('keydown', (e) => {
          window.__keyLogs.push({
            type: 'keydown',
            key: e.key,
            code: e.code,
            keyCode: e.keyCode,
            which: e.which,
            target: e.target ? e.target.tagName : null,
            time: Date.now()
          });
        }, true);

        window.addEventListener('sunmiBarcodeScan', (e) => {
          window.__keyLogs.push({
            type: 'sunmiBarcodeScan',
            detail: e.detail,
            time: Date.now()
          });
        });

        window.addEventListener('hardware-barcode-scan', (e) => {
          window.__keyLogs.push({
            type: 'hardware-barcode-scan',
            detail: e.detail,
            time: Date.now()
          });
        });
      }
      return { status: 'installed', logsCount: window.__keyLogs.length, logs: window.__keyLogs.slice(-15) };
    })()`;

    ws.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression: expr, returnByValue: true }
    }));
  });

  ws.on('message', (raw) => {
    const data = JSON.parse(raw);
    console.log('Key logs:', JSON.stringify(data.result?.result?.value, null, 2));
    process.exit(0);
  });
}

main().catch(console.error);
