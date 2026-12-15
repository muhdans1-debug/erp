// pos-mvp/scripts/verify_cashier_health_bar.mjs
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9225;
const ARTIFACT_PATH = 'C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404/sunmi_cashier_realtime_health_bar.png';

async function run() {
  console.log('Spawning Headless Chrome to inspect Cashier Mini-Health Bar...');
  const chrome = spawn(CHROME_PATH, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--headless=new',
    '--disable-gpu',
    '--window-size=1280,800',
    'about:blank'
  ]);

  try {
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
    const send = (method, params = {}, sessionId = undefined) => {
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
        const req = { id: msgId, method, params };
        if (sessionId) req.sessionId = sessionId;
        ws.send(JSON.stringify(req));
      });
    };

    console.log('Navigating to http://localhost:3000/...');
    const target = await send('Target.createTarget', { url: 'http://localhost:3000/' });
    const attach = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sessionId = attach.sessionId;

    await send('Page.enable', {}, sessionId);
    await send('DOM.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);

    // Wait 2s for login screen
    await new Promise((r) => setTimeout(r, 2000));

    console.log('Dispatching 4 keypresses of "9" via CDP Input.dispatchKeyEvent...');
    for (let i = 0; i < 4; i++) {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: '9',
        code: 'Digit9',
        text: '9',
        unmodifiedText: '9'
      }, sessionId);
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: '9',
        code: 'Digit9'
      }, sessionId);
      await new Promise((r) => setTimeout(r, 300));
    }

    // Wait 2s for Open Cash Register modal
    await new Promise((r) => setTimeout(r, 2000));

    console.log('Submitting opening cash float to enter Checkout Screen...');
    await send('Runtime.evaluate', {
      expression: `(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const openBtn = buttons.find(b => b.innerText.includes('Open Register') || b.innerText.includes('Open Till') || b.innerText.includes('Confirm') || b.innerText.includes('Start'));
        if (openBtn) {
          openBtn.click();
          return 'Clicked Open Register button';
        }
        return 'Open button not found';
      })()`,
      returnByValue: true
    }, sessionId);

    // Wait 3.5s for CheckoutScreen to mount and receive WebSocket telemetry
    await new Promise((r) => setTimeout(r, 3500));

    const evalRes = await send('Runtime.evaluate', {
      expression: `(() => {
        const text = document.body.innerText || '';
        return {
          hasEdge: text.includes('Edge:'),
          hasWal: text.includes('WAL:'),
          hasCloud: text.includes('Cloud:'),
          hasQueued: text.includes('Queued'),
          allTextSnippet: text.slice(0, 300)
        };
      })()`,
      returnByValue: true
    }, sessionId);

    console.log('DOM Evaluation Result:', evalRes?.result?.value);

    // Capture screenshot
    const screenshotRes = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    if (screenshotRes?.data) {
      fs.writeFileSync(ARTIFACT_PATH, Buffer.from(screenshotRes.data, 'base64'));
      console.log('✅ Screenshot saved to:', ARTIFACT_PATH);
    }

    await send('Target.closeTarget', { targetId: target.targetId });
    ws.close();
  } finally {
    chrome.kill();
  }
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
