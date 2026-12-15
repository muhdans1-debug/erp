# Existing Customer WhatsApp Onboarding & Delivery Analytics Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Enable 1-click WhatsApp onboarding for all existing Khata customers and provide a real-time Delivery Analytics Dashboard tracking delivery rates, open/read receipts (double blue checkmarks), and per-customer communication health.

**Architecture:** Outbound messages logged in a dedicated `WhatsAppMessageLog` database table. Inbound Meta Webhooks processed at the Cloudflare Edge API and local server to update delivery lifecycle (`SENT` ➔ `DELIVERED` ➔ `READ` ➔ `FAILED`). The Manager Dashboard visualizes delivery metrics, read rates, and provides 1-click batch onboarding with rate limiting.

**Tech Stack:** Node.js, Fastify, Cloudflare Workers, Turso / SQLite (`WhatsAppMessageLog`), React, Lucide Icons, Vite.

---

## 1. System Architecture & Lifecycle Flow

```mermaid
sequenceDiagram
    autonumber
    actor Manager as Store Manager
    participant Dash as Admin Dashboard
    participant Backend as POS Backend / DB
    participant Meta as Meta WhatsApp Cloud API
    participant Edge as Cloudflare Edge Webhook
    actor Customer as Customer Phone

    Note over Manager, Customer: Phase 1: Existing Customer Onboarding
    Manager->>Dash: Clicks "Onboard Existing Customers"
    Dash->>Backend: POST /api/whatsapp/batch-onboard-existing
    Backend->>Backend: Fetch existing customers without onboarding record
    Backend->>Backend: Create WhatsAppMessageLog (Status: QUEUED)
    Backend->>Meta: POST /messages (Rate-limited 200ms)
    Meta-->>Backend: 200 OK (wamid: ...)
    Backend->>Backend: Update log (Status: SENT, messageId: wamid)

    Note over Meta, Customer: Phase 2: Delivery & Read Telemetry
    Meta->>Customer: Delivers WhatsApp Message
    Meta->>Edge: Webhook status: "delivered"
    Edge->>Backend: Update WhatsAppMessageLog (Status: DELIVERED, deliveredAt)
    Customer->>Customer: Opens & Reads Message (Blue Checkmarks)
    Meta->>Edge: Webhook status: "read"
    Edge->>Backend: Update WhatsAppMessageLog (Status: READ, readAt)

    Note over Manager, Dash: Phase 3: Analytics Dashboard
    Manager->>Dash: Views "WhatsApp Analytics & Delivery" Tab
    Dash->>Backend: GET /api/whatsapp/analytics
    Backend-->>Dash: Returns Delivery Rate %, Read Rate %, and Activity Log
```

---

## 2. Core Capabilities

### A. Delivery Lifecycle Tracking
Every message is tracked through four distinct lifecycle states:
1. `SENT` ➔ Meta accepted the dispatch from our server.
2. `DELIVERED` (Gray double checkmark) ➔ Message physically arrived on the customer's device.
3. `READ` (Blue double checkmark) ➔ Customer opened the chat and viewed the message (stores exact `readAt` timestamp).
4. `FAILED` ➔ Message failed (records exact error, e.g. invalid phone number, unreachable network, or blocked).

### B. Existing Customer Onboarding Tool
* Analyzes all 115+ existing accounts in the database.
* Identifies which accounts have phone numbers vs which are missing numbers.
* Detects who has already received their onboarding PWA pass vs who hasn't.
* Safe 1-Click Batch Onboarding with:
  - Preview modal showing eligible customers, phone numbers, and starting balances.
  - Safe delay pacing (200ms between calls) to prevent rate limit spikes on Meta API.
  - Automatic skip for customers without phone numbers (flags them for counter phone collection).

### C. WhatsApp Delivery Analytics Page (`WhatsAppAnalytics.tsx`)
1. **Top KPI Header Cards**:
   - **Delivery Rate %**: `(Delivered / Sent) * 100` (Target: >95%)
   - **Read / Open Rate %**: `(Read / Delivered) * 100` (Knowing who actually opened their bill)
   - **Phone Coverage %**: `(Customers with Phone / Total Customers) * 100`
   - **Failed / Bounce Count**: Undeliverable messages with 1-click retry
2. **Onboard Existing Customers Command Center**:
   - Filter chips: `All Customers`, `Not Onboarded Yet`, `Delivered`, `Read`, `Missing Phone`
   - Batch Send Action with confirmation modal
3. **Real-Time Delivery Log Table**:
   - Customer Name & Phone Number
   - Message Type (`ONBOARDING` vs `PRE_PAYDAY_STATEMENT`)
   - Lifecycle Status Pill:
     - 🟡 `Sent`
     - ⚪ `Delivered`
     - 🔵 `Read (Seen)`
     - 🔴 `Failed` (with hoverable error detail)
   - Timestamp of dispatch & read
   - Action: 1-Click "Resend Message"

---

## 3. Database Schema: `WhatsAppMessageLog`

```sql
CREATE TABLE IF NOT EXISTS WhatsAppMessageLog (
    id TEXT PRIMARY KEY,                       -- Meta message ID (wamid...) or UUID
    tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
    customerId TEXT NOT NULL,
    customerName TEXT NOT NULL,
    phone TEXT NOT NULL,
    messageType TEXT NOT NULL,                 -- 'ONBOARDING' | 'PRE_PAYDAY_STATEMENT' | 'CUSTOM'
    status TEXT NOT NULL DEFAULT 'SENT',       -- 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'
    sentAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deliveredAt DATETIME,
    readAt DATETIME,
    failedAt DATETIME,
    errorMessage TEXT,
    pwaLink TEXT,
    balanceSnapshot REAL DEFAULT 0.0,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wa_log_customer ON WhatsAppMessageLog(customerId);
CREATE INDEX IF NOT EXISTS idx_wa_log_status ON WhatsAppMessageLog(status);
CREATE INDEX IF NOT EXISTS idx_wa_log_created ON WhatsAppMessageLog(createdAt DESC);
```

---

## 4. Bite-Sized Implementation Tasks

### Task 1: Create Database Table & Service Logging
**Files:**
- Modify: `pos-mvp/services/whatsappService.js`
- Modify: `pos-mvp/db.js`
- Test: `pos-mvp/tests/whatsapp_log.test.js`

**Actions:**
1. Initialize `WhatsAppMessageLog` schema in SQLite and Turso cloud.
2. In `whatsappService.js`, record a new entry in `WhatsAppMessageLog` every time `sendOnboardingMessage` or `sendPrePaydayStatementMessage` is invoked.

---

### Task 2: Implement Meta Webhook Receiver (Delivered & Read Updates)
**Files:**
- Create: `pos-mvp/routes/whatsappWebhook.js`
- Modify: `pos-mvp/server.js`
- Modify: `askar-edge-api/src/index.ts`

**Actions:**
1. Implement `GET /api/whatsapp/webhook` to handle Meta's verification challenge (`hub.challenge`).
2. Implement `POST /api/whatsapp/webhook` to handle Meta status updates:
   - When payload contains `statuses` with `status: "delivered"`: update `deliveredAt = timestamp`, `status = 'DELIVERED'`.
   - When payload contains `statuses` with `status: "read"`: update `readAt = timestamp`, `status = 'READ'`.
   - When payload contains `statuses` with `status: "failed"`: update `failedAt = timestamp`, `status = 'FAILED'`, and log `errors`.
3. Add matching webhook on Cloudflare Worker (`askar-edge-api`) to capture webhooks 24/7 and write directly to Turso database.

---

### Task 3: Build Analytics & Batch Onboarding API Endpoints
**Files:**
- Create: `pos-mvp/routes/whatsapp.js`
- Modify: `pos-mvp/routes/khata.js`

**Actions:**
1. `GET /api/whatsapp/analytics`: Returns KPI metrics (Total Sent, Delivered, Read, Failed, Phone Coverage) and recent activity logs.
2. `POST /api/whatsapp/batch-onboard-existing`:
   - Queries all active customers in the database.
   - Filters out customers who already received an Onboarding message in `WhatsAppMessageLog`.
   - Dispatches `sendOnboardingMessage` sequentially with 200ms delay.
   - Returns full breakdown of dispatched vs skipped customers.
3. `POST /api/whatsapp/retry/:logId`: Re-attempts sending a failed message.

---

### Task 4: Build Manager Dashboard WhatsApp Analytics Tab
**Files:**
- Create: `askar-admin-dashboard/src/components/WhatsAppAnalytics.tsx`
- Modify: `askar-admin-dashboard/src/ManagerDashboard.tsx`

**Actions:**
1. Create `WhatsAppAnalytics.tsx` component with:
   - Summary Metric Cards: Delivery Rate, Read / Seen Rate, Phone Coverage, Failed Messages.
   - Batch Onboarding Card: "Onboard Existing Customers" with preview dialog and progress bar.
   - Real-Time Message Ledger: Search, filter by status (`All`, `Delivered`, `Read`, `Failed`), customer name, phone, timestamps, and resend action.
2. Add `whatsapp_analytics` tab into `ManagerDashboard.tsx` sidebar / top navigation.

---

### Task 5: End-to-End Verification
**Actions:**
1. Verify database table initialization in `local.db` and Turso cloud.
2. Trigger test batch onboarding in dry-run mode and inspect eligible customers.
3. Simulate delivery and read webhooks and verify real-time status transitions from `SENT` ➔ `DELIVERED` ➔ `READ (Seen)`.
4. Inspect the analytics dashboard view on `http://localhost:5175`.
