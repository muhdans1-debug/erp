import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import './index.css';
import './App.css';
import App from './App.jsx';
import { installGlobalTelemetryHandlers } from './utils/telemetryBeacon';

installGlobalTelemetryHandlers();

// Browser PWA: keep /sw.js active for offline support & W3C Web Push bar alerts.
// Native Android APK (Capacitor): avoid registering a Service Worker against localhost assets.
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  if (Capacitor.isNativePlatform()) {
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const reg of registrations) reg.unregister().catch(() => {});
    }).catch(() => {});
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
