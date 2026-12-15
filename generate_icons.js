const sharp = require('sharp');
const path = require('path');
const fs = require('fs');

const srcPath = 'C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf/.user_uploaded/media_1796028523569_e740406f.jpg';
const artifactDir = 'C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf';

async function main() {
  const cx = 512;
  const cy = 279;
  const radius = 178;
  const size = 360;
  const left = cx - Math.floor(size / 2);
  const top = cy - Math.floor(size / 2);

  // 1. Crop badge
  const cropped = await sharp(srcPath)
    .extract({ left, top, width: size, height: size })
    .toBuffer();

  // 2. Create high-resolution SVG circle mask
  const svgMask = Buffer.from(
    '<svg width="' + size + '" height="' + size + '">' +
    '<circle cx="' + (size / 2) + '" cy="' + (size / 2) + '" r="' + radius + '" fill="white" />' +
    '</svg>'
  );

  // 3. Mask to transparent background circle
  const roundBadge = await sharp(cropped)
    .composite([{ input: svgMask, blend: 'dest-in' }])
    .png()
    .toBuffer();

  // Save 512x512 master transparent circle
  const masterPath = path.join(artifactDir, 'layali_master_round.png');
  await sharp(roundBadge)
    .resize(512, 512, { kernel: sharp.kernel.lanczos3 })
    .png()
    .toFile(masterPath);
  console.log('Saved:', masterPath);

  // Also save a version on white background for square icons (if needed)
  const masterSquarePath = path.join(artifactDir, 'layali_master_square.png');
  await sharp({
    create: {
      width: 512,
      height: 512,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 }
    }
  })
    .composite([
      {
        input: await sharp(roundBadge).resize(460, 460, { kernel: sharp.kernel.lanczos3 }).png().toBuffer(),
        gravity: 'centre'
      }
    ])
    .png()
    .toFile(masterSquarePath);
  console.log('Saved:', masterSquarePath);

  // 4. Generate Android Adaptive Icon Foreground
  // In Android adaptive icons, the full canvas is 108dp x 108dp, and the safe central zone is 72dp x 72dp (which is 66.6% of the canvas).
  // Launchers like Pixel Launcher and One UI will mask this canvas into a circle, squircle, or rounded rect.
  // So the logo badge should be centered at ~70% size on a transparent canvas!
  const adaptiveDensities = [
    { name: 'mipmap-mdpi', size: 108, badgeSize: 76 },
    { name: 'mipmap-hdpi', size: 162, badgeSize: 114 },
    { name: 'mipmap-xhdpi', size: 216, badgeSize: 152 },
    { name: 'mipmap-xxhdpi', size: 324, badgeSize: 228 },
    { name: 'mipmap-xxxhdpi', size: 432, badgeSize: 304 }
  ];

  const androidResDir = path.resolve('pos-mvp/android/app/src/main/res');

  for (const density of adaptiveDensities) {
    const dir = path.join(androidResDir, density.name);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // A) Adaptive Foreground (transparent background, badge centered in safe zone)
    const badgeScaled = await sharp(roundBadge)
      .resize(density.badgeSize, density.badgeSize, { kernel: sharp.kernel.lanczos3 })
      .png()
      .toBuffer();

    const fgBuffer = await sharp({
      create: {
        width: density.size,
        height: density.size,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      }
    })
      .composite([{ input: badgeScaled, gravity: 'centre' }])
      .png()
      .toBuffer();

    const fgPath = path.join(dir, 'ic_launcher_foreground.png');
    fs.writeFileSync(fgPath, fgBuffer);
    console.log('Written:', fgPath, `${density.size}x${density.size}`);
  }

  // 5. Generate Legacy & Round Launcher Icons
  // mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192
  const legacyDensities = [
    { name: 'mipmap-mdpi', size: 48 },
    { name: 'mipmap-hdpi', size: 72 },
    { name: 'mipmap-xhdpi', size: 96 },
    { name: 'mipmap-xxhdpi', size: 144 },
    { name: 'mipmap-xxxhdpi', size: 192 }
  ];

  for (const density of legacyDensities) {
    const dir = path.join(androidResDir, density.name);

    // ic_launcher_round.png: The badge directly fills the circle
    const roundIconBuffer = await sharp(roundBadge)
      .resize(density.size, density.size, { kernel: sharp.kernel.lanczos3 })
      .png()
      .toBuffer();

    const roundIconPath = path.join(dir, 'ic_launcher_round.png');
    fs.writeFileSync(roundIconPath, roundIconBuffer);
    console.log('Written:', roundIconPath, `${density.size}x${density.size}`);

    // ic_launcher.png: Legacy launcher icon (also use the circular badge with crisp transparent corners)
    const legacyIconPath = path.join(dir, 'ic_launcher.png');
    fs.writeFileSync(legacyIconPath, roundIconBuffer);
    console.log('Written:', legacyIconPath, `${density.size}x${density.size}`);
  }

  // 6. Generate PWA Icons for askar-khata-pwa/public/
  const pwaDir = path.resolve('askar-khata-pwa/public');
  const pwa192 = await sharp(roundBadge)
    .resize(192, 192, { kernel: sharp.kernel.lanczos3 })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(pwaDir, 'pwa-192x192.png'), pwa192);
  console.log('Written:', path.join(pwaDir, 'pwa-192x192.png'));

  const pwa512 = await sharp(roundBadge)
    .resize(512, 512, { kernel: sharp.kernel.lanczos3 })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(pwaDir, 'pwa-512x512.png'), pwa512);
  console.log('Written:', path.join(pwaDir, 'pwa-512x512.png'));

  // Also in dist/ if dist exists
  const distDir = path.resolve('askar-khata-pwa/dist');
  if (fs.existsSync(distDir)) {
    fs.writeFileSync(path.join(distDir, 'pwa-192x192.png'), pwa192);
    fs.writeFileSync(path.join(distDir, 'pwa-512x512.png'), pwa512);
    console.log('Synced to askar-khata-pwa/dist');
  }

  // 7. Generate Splash screen assets for Android
  const splashDensities = [
    { dir: 'drawable', width: 480, height: 800, badge: 160 },
    { dir: 'drawable-land-hdpi', width: 800, height: 480, badge: 140 },
    { dir: 'drawable-land-mdpi', width: 480, height: 320, badge: 100 },
    { dir: 'drawable-land-xhdpi', width: 1280, height: 720, badge: 200 },
    { dir: 'drawable-land-xxhdpi', width: 1600, height: 960, badge: 250 },
    { dir: 'drawable-land-xxxhdpi', width: 1920, height: 1280, badge: 300 },
    { dir: 'drawable-port-hdpi', width: 480, height: 800, badge: 160 },
    { dir: 'drawable-port-mdpi', width: 320, height: 480, badge: 120 },
    { dir: 'drawable-port-xhdpi', width: 720, height: 1280, badge: 220 },
    { dir: 'drawable-port-xxhdpi', width: 960, height: 1600, badge: 280 },
    { dir: 'drawable-port-xxxhdpi', width: 1280, height: 1920, badge: 360 }
  ];

  for (const s of splashDensities) {
    const splashDir = path.join(androidResDir, s.dir);
    if (fs.existsSync(splashDir)) {
      const scaledBadge = await sharp(roundBadge)
        .resize(s.badge, s.badge, { kernel: sharp.kernel.lanczos3 })
        .png()
        .toBuffer();

      const splashBuffer = await sharp({
        create: {
          width: s.width,
          height: s.height,
          channels: 4,
          background: { r: 15, g: 23, b: 42, alpha: 1 } // #0f172a premium slate background matching POS/Khata dark theme
        }
      })
        .composite([{ input: scaledBadge, gravity: 'centre' }])
        .png()
        .toBuffer();

      fs.writeFileSync(path.join(splashDir, 'splash.png'), splashBuffer);
      console.log('Splash written:', path.join(splashDir, 'splash.png'));
    }
  }

  console.log('ALL ICONS AND SPLASH ASSETS SUCCESSFULLY GENERATED!');
}

main().catch(err => {
  console.error('ERROR in icon generator:', err);
  process.exit(1);
});
