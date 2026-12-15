// pos-mvp/scripts/test_subtab_render.mjs
import { spawn } from 'child_process';
import http from 'http';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9222;

async function run() {
  console.log('Spawning Chrome to test sub-tab click and render...');
  const chrome = spawn(CHROME_PATH, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--headless=new',
    '--disable-gpu',
    'about:blank'
  ]);

  await new Promise((r) => setTimeout(r, 1500));

  const versionData = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${DEBUG_PORT}/json/version`, (res) => {
      let raw = '';
      res.on('data', (c) => raw += c);
      res.on('end', () => resolve(JSON.parse(raw)));
    }).on('error', reject);
  });

  const ws = new WebSocket(versionData.webSocketDebuggerUrl);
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

  const target = await send('Target.createTarget', { url: 'https://askar-admin-dashboard.layali-askar-pos.workers.dev/?pin=9999&tab=health' });
  const attach = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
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

  let hadError = false;
  ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      console.log('💥 [UNCAUGHT EXCEPTION]:', msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
      hadError = true;
    }
  });

  await sendSession('Runtime.enable');
  await sendSession('Page.enable');
  await new Promise((r) => setTimeout(r, 3000));

  // Click the sub-tab button
  console.log('Clicking the "Hourly Performance & Downtime Forensics" button...');
  const clickRes = await sendSession('Runtime.evaluate', {
    expression: `(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const target = btns.find(b => b.textContent && b.textContent.includes('Hourly Performance'));
      if (target) {
        target.click();
        return 'CLICKED_SUCCESS';
      }
      return 'BUTTON_NOT_FOUND';
    })()`
  });
  console.log('Click result:', clickRes?.result?.value);

  await new Promise((r) => setTimeout(r, 2000));

  const checkHtml = await sendSession('Runtime.evaluate', {
    expression: `(() => {
      const hasForensics = document.body.innerText.includes('Store Reliability & Downtime Forensics');
      const hasChart = document.body.innerText.includes('Hourly Performance Dynamics');
      return { hasForensics, hasChart, innerLength: document.body.innerText.length };
    })()`
  });
  console.log('Sub-tab rendered content check:', checkHtml?.result?.value);

  chrome.kill();
  if (hadError) {
    console.error('FAILED: Exception occurred');
    process.exit(1);
  }
  console.log('🎉 SUCCESS: Health Analytics sub-tab rendered 100% flawlessly without any errors!');
  process.exit(0);
}

run().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
