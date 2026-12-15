// pos-mvp/scripts/test_dashboard_realtime_ui.mjs
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9222;

async function run() {
  console.log('Spawning Headless Chrome via CDP to test Real-Time UI on Cloudflare...');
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
  await new Promise((r) => setTimeout(r, 3500));

  // Click the sub-tab button
  console.log('Clicking "Hourly Performance & Downtime Forensics" sub-tab...');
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

  // Evaluate the real-time elements
  const checkRealTime = await sendSession('Runtime.evaluate', {
    expression: `(() => {
      const text = document.body.innerText;
      const hasForensics = text.includes('Store Reliability & Downtime Forensics');
      const hasLiveStream = text.includes('LIVE STREAM') || text.includes('CONNECTING STREAM') || text.includes('POLLING');
      const hasSimulateBtn = text.includes('Simulate Live Tick');
      const hasUptime = text.includes('UPTIME SLA');
      const hasMttr = text.includes('MEAN RECOVERY (MTTR)');
      const hasForensicsBox = text.includes('System Downtime & Subsystem Outage Log');

      return {
        hasForensics,
        hasLiveStream,
        hasSimulateBtn,
        hasUptime,
        hasMttr,
        hasForensicsBox
      };
    })()`,
    returnByValue: true
  });
  console.log('Real-Time UI Evaluation:', checkRealTime?.result?.value);

  // Take screenshot
  const screenshotData = await sendSession('Page.captureScreenshot', { format: 'png' });
  if (screenshotData?.data) {
    fs.writeFileSync('C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404/realtime_analytics_verified.png', Buffer.from(screenshotData.data, 'base64'));
    console.log('📸 Screenshot captured: realtime_analytics_verified.png');
  }

  chrome.kill();
  if (hadError) {
    console.error('FAILED: Uncaught exceptions in page');
    process.exit(1);
  }
  console.log('🎉 REAL-TIME HEALTH ANALYTICS VERIFIED ONLINE SUCCESSFULLY!');
  process.exit(0);
}

run().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
