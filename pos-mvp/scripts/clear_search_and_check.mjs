import WebSocket from 'ws';

async function run() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const pages = await res.json();
  const mainPage = pages.find(p => p.title === 'Layali POS' && p.type === 'page');
  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  // Get React component state or evaluate what is in the DOM
  ws.send(JSON.stringify({
    id: 1,
    method: 'Runtime.evaluate',
    params: {
      expression: `(() => {
        // Let's clear search input and see what customers appear in the list!
        const inputs = Array.from(document.querySelectorAll('input'));
        const searchInput = inputs.find(i => i.placeholder && i.placeholder.includes('Search Name'));
        if (searchInput) {
          const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          nativeInputValueSetter.call(searchInput, '');
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
          searchInput.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Also let's check all customer names displayed in the list
        const customerCards = Array.from(document.querySelectorAll('.font-black, .font-bold'))
          .map(el => el.textContent.trim())
          .filter(t => t.length > 2 && !t.includes('BD') && !t.includes('Pay') && !t.includes('Cart'));

        return {
          cleared: true,
          namesInDom: customerCards.slice(0, 15)
        };
      })()`,
      returnByValue: true
    }
  }));

  ws.on('message', d => {
    const data = JSON.parse(d);
    if (data.id === 1) {
      console.log('DOM check:', data.result?.result?.value);
      ws.close();
    }
  });
}

run().catch(console.error);
