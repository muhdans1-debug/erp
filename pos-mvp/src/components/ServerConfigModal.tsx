import React, { useState, useEffect } from 'react';
import {
  getVoicePrefs,
  saveVoicePrefs,
  getVoiceCacheStats,
  syncVoicePackInBackground,
  speakWelcome,
  speakThankYou,
  type VoicePrefs
} from '../utils/voiceEngine';
import { playNfcChime, playPaymentSuccessChime } from '../utils/sound';
import {
  getRegisterPrefix,
  getLocalInvoiceCounter,
  setRegisterPrefix,
  setLocalInvoiceCounter,
  previewNextInvoiceNumber,
} from '../utils/nbrInvoice';
import {
  getNetworkPrinterConfig,
  setNetworkPrinterConfig,
  testSunmiNetworkPrint,
  isNativeSunmiHardware
} from '../utils/networkPrinter';

export interface ServerConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeServerIp: string;
  onSaveServerIp: (ip: string) => void;
}

export const ServerConfigModal: React.FC<ServerConfigModalProps> = ({
  isOpen,
  onClose,
  activeServerIp,
  onSaveServerIp,
}) => {
  const [customServerIp, setCustomServerIp] = useState(activeServerIp);
  const [registerPrefix, setRegPrefixState] = useState(getRegisterPrefix());
  const [invoiceCounter, setInvCounterState] = useState(getLocalInvoiceCounter().toString());
  const [netPrinter, setNetPrinter] = useState(getNetworkPrinterConfig);
  const [testingSunmi, setTestingSunmi] = useState(false);
  const [voicePrefs, setVoicePrefs] = useState<VoicePrefs>(getVoicePrefs);
  const [voiceStats, setVoiceStats] = useState<{ cachedCount: number; ramReadyCount: number }>({ cachedCount: 0, ramReadyCount: 0 });
  const [syncingVoices, setSyncingVoices] = useState(false);
  const isNative = isNativeSunmiHardware();

  useEffect(() => {
    if (!isOpen) return;
    getVoiceCacheStats().then(setVoiceStats).catch(() => { });
  }, [isOpen]);

  if (!isOpen) return null;

  const nextPreview = previewNextInvoiceNumber(registerPrefix, parseInt(invoiceCounter, 10) || 1);

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: '100vw',
        height: '100vh',
        backgroundColor: 'rgba(15, 23, 42, 0.7)',
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
      }}
    >
      <div
        style={{
          backgroundColor: '#ffffff',
          borderRadius: '16px',
          maxWidth: '520px',
          width: '100%',
          maxHeight: '90vh',
          overflowY: 'auto',
          padding: '24px',
          boxShadow: '0 25px 50px -12px rgba(0,0,0,0.35)',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 'bold', color: '#0f172a' }}>
              ⚙️ Master Back-Office IP Setup
            </h3>
            <p style={{ margin: '4px 0 0 0', fontSize: '13px', color: '#64748b' }}>
              Point this SUNMI terminal to the store's central laptop
            </p>
          </div>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', fontSize: '18px', cursor: 'pointer', color: '#64748b' }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <label style={{ fontSize: '13px', fontWeight: 'bold', color: '#334155' }}>
            Master Server IPv4 Address or Hostname:
          </label>
          <input
            type="text"
            value={customServerIp}
            onChange={(e) => setCustomServerIp(e.target.value)}
            placeholder="e.g. http://askar-master.local:3000"
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '14px',
              fontFamily: 'monospace',
              width: '100%',
            }}
          />
          <p style={{ margin: 0, fontSize: '12px', color: '#94a3b8' }}>
            Currently active: <strong>{activeServerIp}</strong>
          </p>
        </div>

        {/* Quick Preset Buttons */}
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', color: '#64748b', alignSelf: 'center' }}>Presets:</span>
          <button
            onClick={() => setCustomServerIp('https://askar-edge-api.layali-askar-pos.workers.dev')}
            style={{
              padding: '6px 12px',
              borderRadius: '8px',
              border: '1.5px solid #0284c7',
              backgroundColor: '#f0f9ff',
              color: '#0369a1',
              fontWeight: 'bold',
              fontSize: '12px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px'
            }}
          >
            <span>☁️ Sovereign Cloud (No Laptop Required)</span>
            <span style={{ fontSize: '10px', backgroundColor: '#e0f2fe', padding: '1px 6px', borderRadius: '4px' }}>Recommended</span>
          </button>
          <button
            onClick={() => setCustomServerIp('http://192.168.8.45:3000')}
            style={{
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#f8fafc',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            💻 Laptop LAN (:3000)
          </button>
          <button
            onClick={() => setCustomServerIp('http://askar-master.local:3000')}
            style={{
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid #a7f3d0',
              backgroundColor: '#ecfdf5',
              color: '#065f46',
              fontWeight: 'bold',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            📡 mDNS
          </button>
          <button
            onClick={() => setCustomServerIp('http://localhost:3000')}
            style={{
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#f8fafc',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            Localhost (3000)
          </button>
        </div>

        {/* Bahrain NBR Article 53 Terminal Block Allocation */}
        <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>
            <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 'bold', color: '#0f172a' }}>
              🇧🇭 NBR Article 53 VAT Sequential Sequence
            </h4>
            <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: '#64748b' }}>
              Guarantees gapless sequential invoice numbers during offline outages.
            </p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label style={{ fontSize: '12px', fontWeight: 'bold', color: '#334155', display: 'block', marginBottom: '4px' }}>
                Register Prefix:
              </label>
              <input
                type="text"
                value={registerPrefix}
                onChange={(e) => setRegPrefixState(e.target.value)}
                placeholder="1"
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '13px',
                  fontFamily: 'monospace',
                }}
              />
              <span style={{ fontSize: '11px', color: '#94a3b8' }}>e.g. 1 (Sunmi 1), 2 (Laptop 2)</span>
            </div>

            <div>
              <label style={{ fontSize: '12px', fontWeight: 'bold', color: '#334155', display: 'block', marginBottom: '4px' }}>
                Next Offline Counter:
              </label>
              <input
                type="number"
                min="1"
                value={invoiceCounter}
                onChange={(e) => setInvCounterState(e.target.value)}
                placeholder="1"
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '13px',
                  fontFamily: 'monospace',
                }}
              />
              <span style={{ fontSize: '11px', color: '#94a3b8' }}>Next: <strong>{nextPreview}</strong></span>
            </div>
          </div>
        </div>

        {/* 🖨️ Sunmi Network Printer Across Central Server */}
        <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 'bold', color: '#0f172a' }}>
                🖨️ Sunmi Network Printer (Laptop Billing → Sunmi Receipt)
              </h4>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: '#64748b' }}>
                Bills completed on this laptop automatically print on the remote Sunmi terminal.
              </p>
            </div>
            <span style={{
              fontSize: '11px',
              padding: '2px 8px',
              borderRadius: '6px',
              backgroundColor: isNative ? '#f1f5f9' : (netPrinter.mode === 'SUNMI_NETWORK' ? '#ecfdf5' : '#f8fafc'),
              color: isNative ? '#64748b' : (netPrinter.mode === 'SUNMI_NETWORK' ? '#047857' : '#475569'),
              fontWeight: 'bold'
            }}>
              {isNative ? 'Physical Sunmi Device' : (netPrinter.mode === 'SUNMI_NETWORK' ? 'Network Sunmi Active' : 'Laptop Print')}
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', alignItems: 'center' }}>
            <div>
              <label style={{ fontSize: '12px', fontWeight: 'bold', color: '#334155', display: 'block', marginBottom: '4px' }}>
                Target Sunmi Terminal ID:
              </label>
              <input
                type="text"
                value={netPrinter.targetTerminal}
                onChange={(e) => setNetPrinter({ ...netPrinter, targetTerminal: e.target.value.toUpperCase() })}
                placeholder="T1"
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '13px',
                  fontFamily: 'monospace',
                }}
              />
              <span style={{ fontSize: '11px', color: '#94a3b8' }}>Default: <strong>T1</strong> (Counter 1 Sunmi)</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={async () => {
                  setTestingSunmi(true);
                  try {
                    await testSunmiNetworkPrint(netPrinter.targetTerminal);
                  } finally {
                    setTestingSunmi(false);
                  }
                }}
                disabled={testingSunmi}
                style={{
                  padding: '9px 14px',
                  borderRadius: '6px',
                  border: '1px solid #0284c7',
                  backgroundColor: '#f0f9ff',
                  color: '#0284c7',
                  fontWeight: 'bold',
                  fontSize: '12px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px'
                }}
              >
                <span>{testingSunmi ? 'Sending Test...' : '⚡ Test Sunmi Print'}</span>
              </button>
            </div>
          </div>
        </div>

        {/* POS Voice & Chime Studio (Neerja en-IN Neural) */}
        <div
          style={{
            backgroundColor: '#f0fdf4',
            border: '1px solid #bbf7d0',
            borderRadius: '10px',
            padding: '14px',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: '13px', fontWeight: 'bold', color: '#065f46' }}>
                🔊 POS Voice &amp; Chime Studio (Neerja Indian English)
              </div>
              <div style={{ fontSize: '11px', color: '#047857' }}>
                {voiceStats.ramReadyCount > 0
                  ? `${voiceStats.ramReadyCount} clips pre-decoded in RAM (<15ms onset) • ${voiceStats.cachedCount} IDB cached`
                  : '157 offline welcome + 157 rush checkout clips ready'}
              </div>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 'bold', color: '#065f46', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={voicePrefs.enabled}
                onChange={(e) => setVoicePrefs(saveVoicePrefs({ enabled: e.target.checked }))}
              />
              Voice On
            </label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px', fontSize: '12px', color: '#1e293b' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={voicePrefs.welcomeEnabled}
                onChange={(e) => setVoicePrefs(saveVoicePrefs({ welcomeEnabled: e.target.checked }))}
              />
              Card Welcome
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={voicePrefs.thankYouEnabled}
                onChange={(e) => setVoicePrefs(saveVoicePrefs({ thankYouEnabled: e.target.checked }))}
              />
              Thank-You
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={voicePrefs.privacyMode}
                onChange={(e) => setVoicePrefs(saveVoicePrefs({ privacyMode: e.target.checked }))}
              />
              Hide Name
            </label>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '12px', color: '#334155' }}>
            <span style={{ fontWeight: 'bold' }}>Rush Cadence:</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                onClick={() => setVoicePrefs(saveVoicePrefs({ cadenceMode: 'rush' }))}
                style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  border: voicePrefs.cadenceMode === 'rush' ? '1px solid #059669' : '1px solid #cbd5e1',
                  backgroundColor: voicePrefs.cadenceMode === 'rush' ? '#059669' : '#ffffff',
                  color: voicePrefs.cadenceMode === 'rush' ? '#ffffff' : '#334155',
                  fontWeight: 'bold',
                  fontSize: '11px',
                  cursor: 'pointer'
                }}
              >
                ⚡ Always Shortest
              </button>
              <button
                type="button"
                onClick={() => setVoicePrefs(saveVoicePrefs({ cadenceMode: 'auto' }))}
                style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  border: voicePrefs.cadenceMode === 'auto' ? '1px solid #059669' : '1px solid #cbd5e1',
                  backgroundColor: voicePrefs.cadenceMode === 'auto' ? '#059669' : '#ffffff',
                  color: voicePrefs.cadenceMode === 'auto' ? '#ffffff' : '#334155',
                  fontWeight: 'bold',
                  fontSize: '11px',
                  cursor: 'pointer'
                }}
              >
                Auto Rush Detect
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{ fontSize: '12px', fontWeight: 'bold', color: '#334155', minWidth: '82px' }}>
              Volume {Math.round(voicePrefs.volume * 100)}%
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(voicePrefs.volume * 100)}
              onChange={(e) => setVoicePrefs(saveVoicePrefs({ volume: Number(e.target.value) / 100 }))}
              style={{ flex: 1 }}
            />
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => {
                playNfcChime(true);
                void speakWelcome({ name: 'Malik' }, { ignoreCooldown: true, delayMs: 0 });
              }}
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #10b981',
                backgroundColor: '#ffffff',
                color: '#047857',
                fontWeight: 'bold',
                fontSize: '11px',
                cursor: 'pointer'
              }}
            >
              ▶ Test Instant Tap
            </button>
            <button
              type="button"
              onClick={() => {
                playPaymentSuccessChime();
                void speakThankYou({ type: 'SALE', delayMs: 45, ignoreDebounce: true });
              }}
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #10b981',
                backgroundColor: '#ffffff',
                color: '#047857',
                fontWeight: 'bold',
                fontSize: '11px',
                cursor: 'pointer'
              }}
            >
              ▶ Test Rush Checkout
            </button>
            <button
              type="button"
              disabled={syncingVoices}
              onClick={async () => {
                setSyncingVoices(true);
                try {
                  await syncVoicePackInBackground({ force: true });
                  const s = await getVoiceCacheStats();
                  setVoiceStats(s);
                } finally {
                  setSyncingVoices(false);
                }
              }}
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #cbd5e1',
                backgroundColor: '#ffffff',
                color: '#334155',
                fontWeight: 'bold',
                fontSize: '11px',
                cursor: 'pointer'
              }}
            >
              {syncingVoices ? 'Syncing...' : '↻ Sync Clips'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', borderTop: '1px solid #e2e8f0', paddingTop: '16px' }}>
          <button
            onClick={onClose}
            style={{
              padding: '10px 18px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#ffffff',
              color: '#475569',
              fontWeight: 600,
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            onClick={() => {
              setRegisterPrefix(registerPrefix);
              setLocalInvoiceCounter(invoiceCounter);
              setNetworkPrinterConfig(netPrinter);
              onSaveServerIp(customServerIp);
              onClose();
            }}
            style={{
              padding: '10px 20px',
              borderRadius: '8px',
              border: 'none',
              backgroundColor: '#059669',
              color: '#ffffff',
              fontWeight: 'bold',
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            Connect & Save
          </button>
        </div>
      </div>
    </div>
  );
};

export default ServerConfigModal;

