import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import legacy from '@vitejs/plugin-legacy';
import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Injects Vite production asset hashes directly into dist/sw.js for cold offline PWA launches (Resolved PWA-OFF-01)
const pwaPrecachePlugin = () => ({
  name: 'pwa-precache-injector',
  apply: 'build',
  writeBundle(_options, bundle) {
    const assetFiles = Object.keys(bundle)
      .filter((file) => file.endsWith('.js') || file.endsWith('.css'))
      .map((file) => `/${file}`);

    const swPath = path.resolve(__dirname, 'dist/sw.js');
    if (fs.existsSync(swPath)) {
      let swContent = fs.readFileSync(swPath, 'utf8');
      const assetsJson = JSON.stringify(assetFiles, null, 2);
      swContent = swContent.replace(
        '/* __BUILD_ASSETS_PLACEHOLDER__ */',
        `...${assetsJson},`
      );
      fs.writeFileSync(swPath, swContent, 'utf8');
    }
  }
});

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    legacy({
      targets: ['chrome >= 67', 'android >= 7', 'safari >= 13.4'],
      modernPolyfills: true,
      renderLegacyChunks: true
    }),
    pwaPrecachePlugin()
  ],
  server: {
    port: 5174,
    host: '0.0.0.0',
    proxy: {
      '/api': {
        target: process.env.VITE_API_URL || 'http://localhost:3000',
        changeOrigin: true,
        secure: false
      }
    }
  },
  build: {
    target: ['es2019', 'chrome72', 'safari13.4', 'edge79', 'firefox78'],
    cssTarget: ['chrome72', 'safari13.4', 'firefox78'],
    minify: 'terser',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom') || id.includes('node_modules/react-router')) {
            return 'vendor';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'icons';
          }
          if (id.includes('@capacitor')) {
            return 'capacitor';
          }
        }
      }
    }
  }
});
