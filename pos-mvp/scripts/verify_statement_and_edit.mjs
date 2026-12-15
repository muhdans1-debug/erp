import WebSocket from 'ws';

function send(ws, method, params = {}) {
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
  const res = await fetch('http://127.0.0.1:9222/json');
  const pages = await res.json();
  const mainPage = pages.find(p => p.title === 'Layali POS' && p.type === 'page');
  if (!mainPage) throw new Error('Main page not found');
  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  console.log('1. Typing Esa in Personal Statement search...');
  await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const sInput = inputs.find(i => i.placeholder && i.placeholder.includes('Search customer'));
      if (sInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(sInput, 'Esa');
        sInput.dispatchEvent(new Event('input', { bubbles: true }));
        sInput.dispatchEvent(new Event('change', { bubbles: true }));
        return 'Typed Esa';
      }
      return 'Input not found';
    })()`
  });

  await new Promise(r => setTimeout(r, 1000));

  console.log('2. Clicking Esa to open Statement Detail View...');
  await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const items = Array.from(document.querySelectorAll('.space-y-2 > div'));
      const esaItem = items.find(i => i.textContent && i.textContent.includes('Esa'));
      if (esaItem) {
        esaItem.click();
        return 'Clicked Esa item';
      }
      return 'Esa item not found';
    })()`
  });

  await new Promise(r => setTimeout(r, 2000));

  ws.close();
}

run().catch(console.error);
