// pos-mvp/services/alertService.js
/**
 * Askar Supermarket ERP - Multi-Channel Alert & Incident Dispatcher
 * Dispatches real-time alerts for server outages, network partitions, and data self-healing:
 * 1. In-App WebSocket Broadcast (to all active POS cashiers & manager dashboards)
 * 2. Telegram Bot Webhook (Direct to store owner's mobile phone)
 * 3. Generic Webhook (Discord / Slack / monitoring endpoint)
 * 4. Local Audit Log (pos-mvp/logs/alerts.log)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_DIR = path.join(__dirname, '..', 'logs');
const ALERT_LOG = path.join(LOG_DIR, 'alerts.log');
const CONFIG_FILE = path.join(__dirname, '..', 'alert_config.json');

// Ensure log directory exists
try {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (_) {}

let fastifyApp = null;
const recentAlerts = new Map(); // alertKey -> lastSentTimestamp

export function initAlertService(app) {
  fastifyApp = app;
}

function loadConfig() {
  let config = {
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
    webhookUrl: process.env.ALERT_WEBHOOK_URL || '',
    enableInAppAlerts: true,
    enableSoundChime: true,
    minIntervalMs: 300000 // 5 minutes deduplication
  };

  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const fileData = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      config = { ...config, ...fileData };
    }
  } catch (_) {}

  return config;
}

export function saveAlertConfig(newConfig) {
  try {
    const current = loadConfig();
    const merged = { ...current, ...newConfig };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.warn('[AlertService] Failed to save alert config:', e.message);
    return false;
  }
}

/**
 * Dispatch an incident or recovery alert across all configured channels
 * @param {Object} options
 * @param {'CRITICAL' | 'WARNING' | 'RECOVERED' | 'AUDIT'} options.severity
 * @param {string} options.title
 * @param {string} options.message
 * @param {string} [options.category] e.g. 'PROCESS', 'NETWORK', 'DATABASE', 'LEDGER'
 * @param {string} [options.alertKey] key for deduplication
 * @param {boolean} [options.force] bypass deduplication window
 */
export async function dispatchAlert({
  severity = 'WARNING',
  title,
  message,
  category = 'GENERAL',
  alertKey = null,
  force = false
}) {
  const config = loadConfig();
  const now = Date.now();
  const dedupKey = alertKey || `${category}_${severity}_${title}`;

  if (!force && severity !== 'RECOVERED') {
    const lastSent = recentAlerts.get(dedupKey);
    if (lastSent && (now - lastSent) < config.minIntervalMs) {
      console.log(`[AlertService] Suppressing duplicate alert within window: ${dedupKey}`);
      return { sent: false, reason: 'DEDUPLICATED' };
    }
  }
  recentAlerts.set(dedupKey, now);

  const timestamp = new Date().toISOString();
  const icon = getSeverityIcon(severity);
  const logEntry = `[${timestamp}] [${severity}] [${category}] ${title} - ${message}\n`;

  // 1. Write to local alerts log
  try {
    fs.appendFileSync(ALERT_LOG, logEntry, 'utf8');
  } catch (_) {}

  // 2. Broadcast via WebSocket to all connected Counter Registers & Manager Dashboards
  if (config.enableInAppAlerts && fastifyApp?.websocketServer?.clients) {
    const wsPayload = JSON.stringify({
      type: 'SYSTEM_ALERT_EVENT',
      payload: {
        id: `alert_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        severity,
        title: `${icon} ${title}`,
        message,
        category,
        timestamp,
        playChime: config.enableSoundChime && (severity === 'CRITICAL' || severity === 'WARNING')
      }
    });

    fastifyApp.websocketServer.clients.forEach((client) => {
      if (client.readyState === 1) { // 1 = OPEN
        try { client.send(wsPayload); } catch (_) {}
      }
    });
  }

  // 3. Dispatch to Telegram Bot (Store Owner Mobile)
  if (config.telegramBotToken && config.telegramChatId) {
    const tgText = `${icon} <b>ASKAR ERP • ${severity} ALERT</b>\n\n<b>${title}</b>\n${message}\n\n<i>Time: ${timestamp}</i>`;
    try {
      fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.telegramChatId,
          text: tgText,
          parse_mode: 'HTML'
        })
      }).catch((e) => console.warn('[AlertService] Telegram dispatch error:', e.message));
    } catch (_) {}
  }

  // 4. Dispatch to Generic Webhook (Discord / Slack)
  if (config.webhookUrl) {
    const hookBody = {
      content: `${icon} **[${severity}] ${title}**\n${message}\n*Time: ${timestamp}*`,
      embeds: [
        {
          title: `${icon} ${title}`,
          description: message,
          color: getSeverityColorHex(severity),
          timestamp
        }
      ]
    };
    try {
      fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(hookBody)
      }).catch((e) => console.warn('[AlertService] Webhook dispatch error:', e.message));
    } catch (_) {}
  }

  console.log(`📡 [AlertService] Dispatched ${severity} alert: "${title}"`);
  return { sent: true, timestamp };
}

function getSeverityIcon(sev) {
  switch (sev) {
    case 'CRITICAL': return '🚨';
    case 'WARNING': return '⚠️';
    case 'RECOVERED': return '🟢';
    case 'AUDIT': return 'ℹ️';
    default: return '📢';
  }
}

function getSeverityColorHex(sev) {
  switch (sev) {
    case 'CRITICAL': return 0xEF4444; // Red
    case 'WARNING': return 0xF59E0B; // Amber
    case 'RECOVERED': return 0x10B981; // Green
    case 'AUDIT': return 0x3B82F6; // Blue
    default: return 0x64748B; // Slate
  }
}
