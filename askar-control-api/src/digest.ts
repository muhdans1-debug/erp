import type { Client } from '@libsql/client/web';

export interface AlertEnv {
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  FOUNDER_ALERT_PHONE?: string;
}

export async function sendWhatsAppMessage(
  env: AlertEnv,
  rawRecipient: string,
  opts: {
    templateName?: string;
    languageCode?: string;
    bodyParams?: string[];
    otpCopyCode?: string;
    fallbackText: string;
  }
): Promise<{ status: string; method: 'TEMPLATE' | 'TEXT' | 'SKIPPED'; waMessageId: string | null; error: string | null }> {
  const token = (env.WHATSAPP_TOKEN || '').trim();
  const phoneId = (env.WHATSAPP_PHONE_NUMBER_ID || '1464441316757777').trim();
  const recipient = String(rawRecipient || '').replace(/\D/g, '');

  if (!token || !recipient) {
    return { status: 'SKIPPED_NO_TOKEN', method: 'SKIPPED', waMessageId: null, error: 'WHATSAPP_TOKEN or recipient missing' };
  }

  const endpoint = `https://graph.facebook.com/v21.0/${phoneId}/messages`;
  const cleanTemplate = (opts.templateName || '').trim();

  if (cleanTemplate) {
    const bodyComponent =
      opts.bodyParams && opts.bodyParams.length > 0
        ? [{ type: 'body', parameters: opts.bodyParams.map((txt) => ({ type: 'text', text: String(txt) })) }]
        : [];
    const copyButtonComponent = opts.otpCopyCode
      ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: String(opts.otpCopyCode) }] }]
      : [];

    const attempts: any[][] = copyButtonComponent.length
      ? [[...bodyComponent, ...copyButtonComponent], bodyComponent]
      : [bodyComponent];

    for (const comps of attempts) {
      try {
        const tplRes = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: recipient,
            type: 'template',
            template: {
              name: cleanTemplate,
              language: { code: opts.languageCode || 'en' },
              ...(comps.length ? { components: comps } : {})
            }
          })
        });
        const tplData = (await tplRes.json().catch(() => ({}))) as any;
        const tplMsgId = tplData?.messages?.[0]?.id || null;
        if (tplRes.ok && tplMsgId) {
          return { status: 'SENT', method: 'TEMPLATE', waMessageId: tplMsgId, error: null };
        }
      } catch {
        // Try next template shape or 24h text fallback
      }
    }
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: recipient,
        type: 'text',
        text: { body: opts.fallbackText.slice(0, 3800) }
      })
    });
    const data = (await res.json().catch(() => ({}))) as any;
    const msgId = data?.messages?.[0]?.id || null;
    return {
      status: res.ok && msgId ? 'SENT' : `HTTP_${res.status}`,
      method: 'TEXT',
      waMessageId: msgId,
      error: res.ok ? null : JSON.stringify(data?.error || data).slice(0, 240)
    };
  } catch (err: any) {
    return { status: 'FAILED', method: 'TEXT', waMessageId: null, error: err?.message || 'WhatsApp fetch failed' };
  }
}

export async function sendFounderWhatsAppText(env: AlertEnv, bodyText: string) {
  const recipient = env.FOUNDER_ALERT_PHONE || '+97333419279';
  return sendWhatsAppMessage(env, recipient, { fallbackText: bodyText });
}

export async function dispatchP1FounderAlertIfNeeded(
  db: Client,
  env: AlertEnv,
  fingerprint: string,
  title: string,
  details: string
) {
  // Enforce solo-founder anti-fatigue guardrail:
  // 1) Cooldown 4h per same fingerprint
  // 2) Max 4 P1 alerts in any rolling 24h window
  const [dupRes, dailyRes] = await Promise.all([
    db.execute({
      sql: `SELECT COUNT(*) as cnt FROM FounderAlertDeliveryLog
            WHERE alertType = 'P1_ESCALATION' AND fingerprint = ? AND sentAt >= datetime('now', '-4 hours')`,
      args: [fingerprint]
    }),
    db.execute({
      sql: `SELECT COUNT(*) as cnt FROM FounderAlertDeliveryLog
            WHERE alertType = 'P1_ESCALATION' AND sentAt >= datetime('now', '-24 hours')`,
      args: []
    })
  ]);

  if (Number(dupRes.rows?.[0]?.cnt || 0) > 0 || Number(dailyRes.rows?.[0]?.cnt || 0) >= 4) {
    return { skipped: true, reason: 'COOLDOWN_OR_DAILY_CAP' };
  }

  const msg = `🚨 ASKAR CONTROL PLANE [P1]\n${title}\n\n${details}\n\nConsole: https://askar-control-plane.vercel.app`;
  const sendRes = await sendFounderWhatsAppText(env, msg);
  const recipient = env.FOUNDER_ALERT_PHONE || '+97333419279';

  await db.execute({
    sql: `INSERT INTO FounderAlertDeliveryLog (id, alertType, channel, recipient, fingerprint, summary, status, waMessageId)
          VALUES (?, 'P1_ESCALATION', 'WHATSAPP', ?, ?, ?, ?, ?)`,
    args: [
      `alt_${crypto.randomUUID()}`,
      recipient,
      fingerprint,
      `${title}: ${details}`.slice(0, 280),
      sendRes.status,
      sendRes.waMessageId
    ]
  });

  return { skipped: false, ...sendRes };
}

export async function sendFounderMorningDigest(db: Client, env: AlertEnv) {
  const [storesRes, nodesRes, anomRes, probesRes, proofRes, drillRes, qRes] = await Promise.all([
    db.execute(`SELECT id, storeName, healthStatus FROM ControlStore`),
    db.execute(`SELECT status, outboxPending FROM ControlTerminalNode`),
    db.execute(`SELECT COUNT(*) as openCnt, SUM(CASE WHEN severity='P1' THEN 1 ELSE 0 END) as p1Cnt FROM AnomalyIssue WHERE status IN ('OPEN','ACKED')`),
    db.execute(`SELECT COUNT(*) as total, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) as pass FROM SyntheticProbeRun WHERE checkedAt >= datetime('now', '-24 hours')`),
    db.execute(`SELECT merkleParityMatch, allInvariantsPass, localLedgerCount FROM FinancialProofCheckpoint ORDER BY checkedAt DESC LIMIT 1`),
    db.execute(`SELECT integrityOk, backupFilename, drilledAt FROM BackupDrillLog ORDER BY drilledAt DESC LIMIT 1`),
    db.execute(`SELECT COUNT(*) as cnt FROM QuarantinedIp WHERE expiresAt IS NULL OR expiresAt > ?`, [new Date().toISOString()])
  ]);

  const stores = storesRes.rows || [];
  const onlineTerms = (nodesRes.rows || []).filter((n: any) => n.status === 'ONLINE').length;
  const totalTerms = (nodesRes.rows || []).length;
  const totalProbes = Number(probesRes.rows?.[0]?.total || 0);
  const passProbes = Number(probesRes.rows?.[0]?.pass || 0);
  const uptime = totalProbes > 0 ? ((passProbes / totalProbes) * 100).toFixed(2) : '100.00';
  const openCnt = Number(anomRes.rows?.[0]?.openCnt || 0);
  const p1Cnt = Number(anomRes.rows?.[0]?.p1Cnt || 0);
  const latestProof: any = proofRes.rows?.[0];
  const latestDrill: any = drillRes.rows?.[0];
  const qCnt = Number(qRes.rows?.[0]?.cnt || 0);

  const astNow = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const msg = [
    `🛰️ Askar Control Plane — Founder Morning Brief`,
    `📅 ${astNow} AST`,
    ``,
    `• Fleet: ${stores.length} Store(s) | Terminals Online: ${onlineTerms}/${totalTerms}`,
    `• 24h Canary Uptime: ${uptime}% (${passProbes}/${totalProbes} checks)`,
    `• Open Anomalies: ${openCnt} (${p1Cnt} P1 Critical) | Quarantined IPs: ${qCnt}`,
    `• Ledger Vault: ${latestProof ? `Rows=${latestProof.localLedgerCount}, Merkle=${Number(latestProof.merkleParityMatch) === 1 ? 'MATCH' : 'DRIFT'}` : 'Awaiting proof'}`,
    `• Restore Drill: ${latestDrill ? `${Number(latestDrill.integrityOk) === 1 ? 'PASS' : 'FAIL'} (${latestDrill.backupFilename})` : 'Pending'}`,
    ``,
    `Console: https://askar-control-plane.vercel.app`
  ].join('\n');

  const sendRes = await sendFounderWhatsAppText(env, msg);
  const recipient = env.FOUNDER_ALERT_PHONE || '+97333419279';
  const id = `alt_${crypto.randomUUID()}`;

  await db.execute({
    sql: `INSERT INTO FounderAlertDeliveryLog (id, alertType, channel, recipient, fingerprint, summary, status, waMessageId)
          VALUES (?, 'DAILY_MORNING_DIGEST', 'WHATSAPP', ?, 'DAILY_0830_AST', ?, ?, ?)`,
    args: [id, recipient, msg.slice(0, 280), sendRes.status, sendRes.waMessageId]
  });

  return { id, message: msg, ...sendRes };
}
