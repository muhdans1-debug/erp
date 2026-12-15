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
  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  console.log('Clicking Edit button for Esa...');
  const clickResult = await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      // Find the gear icon button next to Esa
      const buttons = Array.from(document.querySelectorAll('button'));
      // Find buttons with Settings icon or near Esa
      const editBtn = buttons.find(b => {
        const hasSvg = b.querySelector('svg');
        const isNearEsa = b.closest('.bg-white')?.innerText?.includes('Esa');
        return isNearEsa && hasSvg && (b.title?.toLowerCase().includes('edit') || b.title?.toLowerCase().includes('setting') || b.className.includes('border-slate-200'));
      });

      if (editBtn) {
        editBtn.click();
        return { clicked: true, title: editBtn.title, html: editBtn.outerHTML };
      }
      return { clicked: false, totalButtons: buttons.length };
    })()`,
    returnByValue: true
  });

  console.log('Click result:', clickResult.result?.value);

  // Wait 1.5s for KhataEditModal to open
  await new Promise(r => setTimeout(r, 1500));

  const modalInspect = await send(ws, 'Runtime.evaluate', {
    expression: `(() => {
      const modalText = document.body.innerText;
      return {
        hasEditModal: modalText.includes('Edit Customer') || modalText.includes('Customer Profile') || modalText.includes('Security Deposit'),
        hasSecurityDeposit: modalText.includes('Security Deposit Management') || modalText.includes('Security Deposit'),
        hasChargeToCredit: modalText.includes('Charge to Credit') || modalText.includes('+ Charge to Credit'),
        hasCollectCash: modalText.includes('Collect in Cash') || modalText.includes('Collect Cash')
      };
    })()`,
    returnByValue: true
  });

  console.log('Modal inspect:', modalInspect.result?.value);
  ws.close();
}

run().catch(console.error);
