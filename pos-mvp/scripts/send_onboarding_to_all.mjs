#!/usr/bin/env node

/**
 * Layali Askar Coldstore - WhatsApp Batch Onboarder
 * Dispatches the official Meta approved template "layali_onboarding"
 * to all eligible customers who have not received their digital Khata card yet.
 */

import readline from 'readline';
import { db } from '../db.js';
import {
  batchOnboardExistingCustomers,
  getWhatsAppConfig,
  sendOnboardingMessage
} from '../services/whatsappService.js';

function askConfirmation(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}

async function main() {
  console.log('\n================================================================');
  console.log('   🛒 LAYALI ASKAR COLDSTORE - WHATSAPP BATCH ONBOARDER');
  console.log('   Official Meta Cloud API Template: "layali_onboarding"');
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const isAutoYes = args.includes('--yes') || args.includes('-y');
  const isDryRun = args.includes('--dry-run');
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 300;
  const delayArg = args.find((a) => a.startsWith('--delay='));
  const delayMs = delayArg ? parseInt(delayArg.split('=')[1], 10) : 250;

  // 1. Verify Configuration
  const config = getWhatsAppConfig();
  console.log(`📡 Meta Sender Phone:   +973 3341 9252 (Layali)`);
  console.log(`📱 Phone Number ID:      ${config.phoneNumberId}`);
  console.log(`🌐 PWA Portal URL:       ${config.pwaBaseUrl}`);
  console.log(`🔒 Authentication:       Permanent System User Token (${config.isConfigured ? '✅ Active' : '❌ Not configured'})\n`);

  if (!config.isConfigured) {
    console.error('❌ Error: WhatsApp API is not configured in .env. Exiting.');
    process.exit(1);
  }

  // 2. Query Preview
  console.log('⏳ Scanning customer database for un-onboarded accounts...\n');
  const preview = await batchOnboardExistingCustomers({ dryRun: true });

  if (!preview.success) {
    console.error('❌ Error fetching customer preview:', preview.error);
    process.exit(1);
  }

  console.log('📊 DATABASE BREAKDOWN:');
  console.log(`   • Total Customers:       ${preview.totalCustomers}`);
  console.log(`   • Already Onboarded:     ${preview.alreadyOnboardedCount}`);
  console.log(`   • Missing Phone Numbers: ${preview.missingPhoneCount}`);
  console.log(`   • Ready to Onboard:      \x1b[32m\x1b[1m${preview.eligibleToSend} Customers\x1b[0m\n`);

  if (preview.eligibleToSend === 0) {
    console.log('🎉 All customers with valid phone numbers have already received their digital card!');
    process.exit(0);
  }

  if (isDryRun) {
    console.log('ℹ️ Running in --dry-run mode. Sample eligible recipients:');
    preview.eligibleCustomers.slice(0, 10).forEach((c, idx) => {
      console.log(`   ${idx + 1}. ${c.name} (${c.phone}) - Current Bal: BD ${Number(c.balance).toFixed(3)}`);
    });
    console.log('\n[Dry Run Finished - No messages were dispatched]');
    process.exit(0);
  }

  // 3. User Confirmation Prompt
  if (!isAutoYes) {
    const answer = await askConfirmation(
      `⚠️ Ready to send official WhatsApp onboarding message to all ${preview.eligibleToSend} customers?\nType 'yes' to proceed (or 'no' to cancel): `
    );
    if (answer !== 'yes' && answer !== 'y') {
      console.log('\n❌ Operation cancelled by user. No messages were sent.\n');
      process.exit(0);
    }
  }

  // 4. Execute Streaming Batch Dispatch
  console.log('\n🚀 Starting batch dispatch with safe rate-limiting delay (250ms)...\n');

  // Query actual un-onboarded customers with valid phone
  const query = `
    SELECT c.id, c.name, c.phone, COALESCE(c.balance, 0.0) AS balance,
           (SELECT COUNT(*) FROM WhatsAppMessageLog l 
            WHERE l.customerId = c.id 
              AND l.messageType = 'ONBOARDING' 
              AND l.status IN ('SENT', 'DELIVERED', 'READ')) AS onboardedCount
    FROM Customer c
    ORDER BY c.name ASC
  `;
  const dbRes = await db.execute(query);
  const eligible = (dbRes.rows || [])
    .filter((c) => Number(c.onboardedCount || 0) === 0 && c.phone && String(c.phone).trim().length >= 7)
    .slice(0, limit);

  let sent = 0;
  let failed = 0;
  const startTime = Date.now();

  for (let i = 0; i < eligible.length; i++) {
    const cust = eligible[i];
    const num = i + 1;
    const progress = `[${num}/${eligible.length}]`;
    process.stdout.write(`⏳ ${progress} Sending to ${cust.name} (${cust.phone})... `);

    try {
      const res = await sendOnboardingMessage(cust);
      if (res.success) {
        sent++;
        console.log(`\x1b[32m✅ Sent\x1b[0m (ID: ${res.messageId || 'wamid'})`);
      } else {
        failed++;
        console.log(`\x1b[31m❌ Failed\x1b[0m: ${res.error || 'Unknown'}`);
      }
    } catch (err) {
      failed++;
      console.log(`\x1b[31m❌ Error\x1b[0m: ${err.message}`);
    }

    if (delayMs > 0 && i < eligible.length - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

  // 5. Final Report
  console.log('\n================================================================');
  console.log('   🏁 BATCH DISPATCH COMPLETED');
  console.log('================================================================');
  console.log(`   • Attempted:             ${eligible.length}`);
  console.log(`   • Successfully Sent:     \x1b[32m\x1b[1m${sent}\x1b[0m`);
  console.log(`   • Failed:                \x1b[31m${failed}\x1b[0m`);
  console.log(`   • Total Time Taken:      ${durationSec}s`);
  console.log(`   • Live Telemetry:        http://localhost:3000/admin/?tab=whatsapp_analytics`);
  console.log('================================================================\n');

  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal batch onboarding error:', err);
  process.exit(1);
});
