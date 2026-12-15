// pos-mvp/scripts/debug_blank_screen.mjs
import { spawn } from 'child_process';
import http from 'http';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9222;

async function run() {
  console.log('Spawning Chrome with remote debugging on port 9222...');
  const chrome = spawn(CHROME_PATH, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ]);

  await new Promise((r) => setTimeout(r, 1500));

  // Get WebSocket debugger URL
  const versionData = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${DEBUG_PORT}/json/version`, (res) => {
      let raw = '';
      res.on('data', (c) => raw += c);
      res.on('end', () => resolve(JSON.parse(raw)));
    }).on('error', reject);
  });

  const wsUrl = versionData.webSocketDebuggerUrl;
  console.log('Connected to Chrome CDP:', wsUrl);

  const targetUrl = process.argv[2] || 'https://askar-admin-dashboard.layali-askar-pos.workers.dev/';
  console.log('Navigating to:', targetUrl);

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve) => ws.onopen = resolve);

  let id = 1;
  const send = (method, params = {}) => {
    return new Promise((resolve) => {
      const msgId = id++;
      const handler = (evt) => {
        const msg = JSON.parse(evt.data);
        if (msg.id === msgId) {
          ws.removeEventListener('message', handler);
          resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });
  };

  // Create new target
  const target = await send('Target.createTarget', { url: targetUrl });
  const targetId = target.targetId;

  // Attach to target
  const attach = await send('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = attach.sessionId;

  const sendSession = (method, params = {}) => {
    return new Promise((resolve) => {
      const msgId = id++;
      const handler = (evt) => {
        const msg = JSON.parse(evt.data);
        if (msg.id === msgId) {
          ws.removeEventListener('message', handler);
          resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: msgId, sessionId, method, params }));
    });
  };

  // Listen to console and exceptions
  ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.method === 'Runtime.consoleAPICalled') {
      const type = msg.params.type;
      const text = msg.params.args.map(a => a.value || a.description || JSON.stringify(a)).join(' ');
      if (type === 'error' || type === 'warning' || text.includes('Error')) {
        console.log(`[Browser ${type.toUpperCase()}]:`, text);
      }
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const desc = msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text;
      console.log('💥 [UNCAUGHT EXCEPTION]:', desc);
    }
  });

  await sendSession('Runtime.enable');
  await sendSession('Page.enable');

  await new Promise((r) => setTimeout(r, 4000));

  // Evaluate document.body.innerHTML
  const evalRes = await sendSession('Runtime.evaluate', {
    expression: 'document.getElementById("root")?.innerHTML || document.body?.innerHTML'
  });
  console.log('HTML in #root (first 200 chars):', evalRes?.result?.value?.slice(0, 200));

  chrome.kill();
  process.exit(0);
}

run().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
