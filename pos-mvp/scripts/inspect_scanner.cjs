const WebSocket = require('ws');

async function main() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const list = await res.json();
  const page = list.find(p => p.url === 'http://localhost/' || (p.title && p.title.includes('POS')));
  if (!page) {
    console.log('POS page not found', list);
    return;
  }
  console.log('Connecting to', page.id, page.title, page.url);
  const ws = new WebSocket(page.webSocketDebuggerUrl);

  ws.on('open', () => {
    // Check cart store and DOM
    const expr = `(() => {
      let cartState = null;
      try {
        const store = window.__cartStore || (window.useCartStore ? window.useCartStore.getState() : null);
        if (store) {
          cartState = { itemsCount: store.items ? store.items.length : 0 };
        }
      } catch (e) {
        cartState = e.message;
      }
      return {
        title: document.title,
        hash: window.location.hash,
        pathname: window.location.pathname,
        activeElement: document.activeElement ? (document.activeElement.tagName + ' ' + (document.activeElement.id || document.activeElement.className)) : null,
        cartCount: document.querySelectorAll('.cart-row, [data-testid="cart-item"]').length,
        bodyTextSnippet: document.body.innerText.substring(0, 300)
      };
    })()`;

    ws.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression: expr, returnByValue: true }
    }));
  });

  ws.on('message', (raw) => {
    const data = JSON.parse(raw);
    console.log('DOM State:', JSON.stringify(data.result?.result?.value, null, 2));
    process.exit(0);
  });
}

main().catch(console.error);
