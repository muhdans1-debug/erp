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

  console.log('1. Waiting 1.5s for app initialization...');
  await new Promise(r => setTimeout(r, 1500));

  // 1. Open Khata Hub by clicking "+ Khata" or dispatching F3
  console.log('2. Opening Khata Hub...');
  await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      // Find button containing "+ Khata" or "Khata"
      const buttons = Array.from(document.querySelectorAll('button'));
      const khataBtn = buttons.find(b => b.textContent && b.textContent.includes('Khata'));
      if (khataBtn) {
        khataBtn.click();
        return 'Clicked button: ' + khataBtn.textContent.trim();
      }
      return 'No button found';
    })()`
  });

  // Wait 2.5s for Khata Hub to mount and load customer list
  await new Promise(r => setTimeout(r, 2500));

  // 2. Type "Esa" into search input
  console.log('3. Searching for Esa...');
  const searchResult = await send(ws, 'Runtime.evaluate', {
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

  // Wait 1.5s for filter to update
  await new Promise(r => setTimeout(r, 1500));

  // 3. Inspect Esa's card and verify deposit badge and isolated balances
  const inspectCard = await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const bodyText = document.body.innerText;
      const hasEsa = bodyText.includes('Esa') || bodyText.includes('ESA');
      const hasInCreditBadge = bodyText.includes('IN CREDIT (DUE): BD 3.000') || bodyText.includes('IN CREDIT (DUE)');
      const hasPersonalZero = bodyText.includes('BD 0.000');
      const hasDepositThree = bodyText.includes('BD 3.000');
      
      // Look for the specific card element
      const cards = Array.from(document.querySelectorAll('.scroll-zone > div'));
      const esaCard = cards.find(c => c.textContent && c.textContent.includes('Esa'));
      const cardDetails = esaCard ? esaCard.innerText : null;

      return { hasEsa, hasInCreditBadge, hasPersonalZero, hasDepositThree, cardDetails };
    })()`,
    returnByValue: true
  });
  console.log('Inspect card result:', inspectCard.result?.value);

  ws.close();
}

run().catch(console.error);
