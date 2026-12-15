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
  console.log('Connecting to', wsUrl);
  const ws = new WebSocket(wsUrl);
  await new Promise(res => ws.on('open', res));

  // Evaluate script to search for Esa
  const evalResult = await sendCommand(ws, 'Runtime.evaluate', {
    expression: `(() => {
      // Find search input
      const inputs = Array.from(document.querySelectorAll('input'));
      const searchInput = inputs.find(i => i.placeholder && i.placeholder.includes('Search Name'));
      if (searchInput) {
        // Use native setter to trigger React onChange
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeInputValueSetter.call(searchInput, 'Esa');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.dispatchEvent(new Event('change', { bubbles: true }));
        return { foundInput: true, searchVal: searchInput.value };
      }
      return { foundInput: false };
    })()`,
    returnByValue: true
  });

  console.log('Search Eval Result:', evalResult);

  // Wait 1.5s for React state to update customer list
  await new Promise(r => setTimeout(r, 1500));

  // Inspect customer cards visible in the DOM
  const listResult = await sendCommand(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const textNodes = Array.from(document.querySelectorAll('div, span, p, h2, h3, h4'))
        .filter(el => el.textContent && el.textContent.includes('ESA'))
        .map(el => ({ tag: el.tagName, text: el.textContent.slice(0, 100), className: el.className }));
      return { count: textNodes.length, sample: textNodes.slice(0, 5) };
    })()`,
    returnByValue: true
  });

  console.log('List Result:', listResult);

  ws.close();
}

run().catch(console.error);
