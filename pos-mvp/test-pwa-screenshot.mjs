import { chromium } from 'playwright';

async function test() {
  const browser = await chromium.launch({ 
    headless: true, 
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' 
  });
  const page = await browser.newPage({ viewport: { width: 420, height: 880 } });
  await page.goto('https://askar-khata-pwa.vercel.app/tab/be9c91fd-e1b8-4905-9142-da32c90e46ea');
  await page.waitForTimeout(3000);
  
  // Try flipping the card
  const btns = await page.$$('button');
  for (const b of btns) {
    const txt = await b.innerText().catch(() => '');
    if (txt.includes('Flip') || txt.includes('قلب')) {
      await b.click();
      break;
    }
  }
  await page.waitForTimeout(1000);
  await page.screenshot({ path: 'C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf/pwa_khata_prefix_pass.png' });
  await browser.close();
  console.log('SUCCESS: Screen captured');
}

test().catch(err => {
  console.error(err);
  process.exit(1);
});
