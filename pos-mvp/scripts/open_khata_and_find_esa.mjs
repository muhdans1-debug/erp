import WebSocket from 'ws';

async function run() {
  const res = await fetch('http://127.0.0.1:9222/json');
  const pages = await res.json();
  const mainPage = pages.find(p => p.title === 'Layali POS' && p.type === 'page');
  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  function send(method, params = {}) {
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

  // 1. Open Khata Hub by dispatching F3 key event
  console.log('Dispatching F3 keydown...');
  await send('Runtime.evaluate', {
    expression: `(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', keyCode: 114, which: 114, bubbles: true }));
    })()`
  });

  // 2. Wait 2.5s for Khata Hub to mount and fetch customers
  await new Promise(r => setTimeout(r, 2500));

  // 3. Inspect what customers are loaded and find Esa
  const checkResult = await send('Runtime.evaluate', {
    expression: `(() => {
      // Find search input
      const inputs = Array.from(document.querySelectorAll('input'));
      const searchInput = inputs.find(i => i.placeholder && i.placeholder.includes('Search Name'));
      
      // Let's see all customer names currently rendered in DOM
      const cardTexts = Array.from(document.querySelectorAll('.font-black, .font-bold'))
        .map(el => el.textContent.trim())
        .filter(t => t.length > 2);

      return {
        hasSearchInput: !!searchInput,
        renderedSample: cardTexts.slice(0, 20)
      };
    })()`,
    returnByValue: true
  });

  console.log('After F3:', JSON.stringify(checkResult.result?.value, null, 2));

  // 4. Type "Esa" in search input
  console.log('Typing Esa into search input...');
  const searchResult = await send('Runtime.evaluate', {
    expression: `(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const searchInput = inputs.find(i => i.placeholder && i.placeholder.includes('Search Name'));
      if (searchInput) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(searchInput, 'Esa');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.dispatchEvent(new Event('change', { bubbles: true }));
        return { typed: true, val: searchInput.value };
      }
      return { typed: false };
    })()`,
    returnByValue: true
  });

  console.log('Search result:', searchResult.result?.value);

  // Wait 1.5s for debounce and render
  await new Promise(r => setTimeout(r, 1500));

  // 5. Inspect customer card in DOM for Esa
  const esaCard = await send('Runtime.evaluate', {
    expression: `(() => {
      const allText = document.body.innerText;
      const containsEsa = allText.includes('Esa') || allText.includes('ESA');
      // Look for Esa's card element
      const elements = Array.from(document.querySelectorAll('*'));
      const esaEl = elements.find(el => el.children.length === 0 && (el.textContent === 'ESA' || el.textContent === 'Esa'));
      let cardInfo = null;
      if (esaEl) {
        let parent = esaEl;
        for (let i = 0; i < 6; i++) {
          if (parent.parentElement) parent = parent.parentElement;
        }
        cardInfo = parent.innerText;
      }
      return { containsEsa, cardInfo };
    })()`,
    returnByValue: true
  });

  console.log('Esa Card DOM:', esaCard.result?.value);

  ws.close();
}

run().catch(console.error);
