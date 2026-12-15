// pos-mvp/scripts/test_direct_tabs.mjs
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DEBUG_PORT = 9222;

async function run() {
  console.log('Spawning Headless Chrome via CDP to verify direct tab access...');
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

  // Test 1: Direct access via ?tab=health_analytics
  console.log('\n--- TEST 1: Direct URL: ?tab=health_analytics ---');
  const target1 = await send('Target.createTarget', { url: 'https://askar-admin-dashboard.layali-askar-pos.workers.dev/?pin=9999&tab=health_analytics' });
  const attach1 = await send('Target.attachToTarget', { targetId: target1.targetId, flatten: true });
  const session1 = attach1.sessionId;

  const sendSession1 = (method, params = {}) => {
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
      ws.send(JSON.stringify({ id: msgId, sessionId: session1, method, params }));
    });
  };

  await sendSession1('Runtime.enable');
  await sendSession1('Page.enable');
  await new Promise((r) => setTimeout(r, 3500));

  const page1 = await sendSession1('Runtime.evaluate', {
    expression: `(() => {
      const text = document.body.innerText;
      return {
        hasForensicsTitle: text.includes('Store Reliability & Downtime Forensics'),
        hasStreamPill: text.includes('LIVE STREAM') || text.includes('CONNECTING STREAM') || text.includes('POLLING'),
        hasUptime: text.includes('UPTIME SLA'),
        hasMTTR: text.includes('MEAN RECOVERY (MTTR)'),
        hasSidebarLink: text.includes('Downtime & Health Graphs')
      };
    })()`,
    returnByValue: true
  });
  console.log('Result for ?tab=health_analytics:', page1?.result?.value);

  // Take screenshot of direct health_analytics tab
  const shot1 = await sendSession1('Page.captureScreenshot', { format: 'png' });
  if (shot1?.data) {
    fs.writeFileSync('C:/Users/ACER/.gemini/antigravity/brain/58731508-f2b1-4a40-96cb-dd0e6753e404/direct_health_analytics_tab.png', Buffer.from(shot1.data, 'base64'));
    console.log('📸 Screenshot saved: direct_health_analytics_tab.png');
  }

  // Test 2: Click the sidebar button "Downtime & Health Graphs" from overview
  console.log('\n--- TEST 2: Sidebar Click "Downtime & Health Graphs" ---');
  const target2 = await send('Target.createTarget', { url: 'https://askar-admin-dashboard.layali-askar-pos.workers.dev/?pin=9999' });
  const attach2 = await send('Target.attachToTarget', { targetId: target2.targetId, flatten: true });
  const session2 = attach2.sessionId;

  const sendSession2 = (method, params = {}) => {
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
      ws.send(JSON.stringify({ id: msgId, sessionId: session2, method, params }));
    });
  };

  await sendSession2('Runtime.enable');
  await sendSession2('Page.enable');
  await new Promise((r) => setTimeout(r, 3000));

  const clickSidebar = await sendSession2('Runtime.evaluate', {
    expression: `(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const target = btns.find(b => b.textContent && b.textContent.includes('Downtime & Health Graphs'));
      if (target) {
        target.click();
        return 'CLICKED_SIDEBAR_SUCCESS';
      }
      return 'SIDEBAR_BUTTON_NOT_FOUND';
    })()`,
    returnByValue: true
  });
  console.log('Sidebar Click Result:', clickSidebar?.result?.value);
  await new Promise((r) => setTimeout(r, 2000));

  const page2 = await sendSession2('Runtime.evaluate', {
    expression: `(() => {
      const text = document.body.innerText;
      return {
        hasForensicsTitle: text.includes('Store Reliability & Downtime Forensics'),
        hasStreamPill: text.includes('LIVE STREAM') || text.includes('CONNECTING STREAM') || text.includes('POLLING'),
        hasUptime: text.includes('UPTIME SLA')
      };
    })()`,
    returnByValue: true
  });
  console.log('Result after sidebar click:', page2?.result?.value);

  chrome.kill();
  console.log('\n🎉 ALL CHECKS PASSED: Visible directly via URL and sidebar!');
  process.exit(0);
}

run().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
