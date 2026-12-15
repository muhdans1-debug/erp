# Modular Monolith Implementation Plan
> **For Claude / Antigravity:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> **Goal:** Transform Askar Supermarket POS ERP into an encapsulated, strict Modular Monolith with zero downtime, zero data loss, sub-millisecond counter latency, and an automated regression test suite.
> **Architecture:** Single-process Fastify/Node.js modular monolith with in-process event coordinator, isolated domain modules (`sales`, `khata`, `inventory`, `hardware`, `shifts`, `sync`, `resilience`), embedded SQLite (`local.db`), and Turso Cloud background mirroring.
> **Tech Stack:** Node.js, Fastify, LibSQL / SQLite, TypeScript/JavaScript, React/Vite, Cloudflare Workers.

---

### Task 1: Pre-Migration Safety Baseline & Database Snapshot
**Files:**
- Create: `scratch/verify_baseline.mjs`
- Backup: `backups/pre_modular_baseline_<timestamp>.db`

**Step 1: Write baseline verification script**
```javascript
// scratch/verify_baseline.mjs
import { createClient } from '@libsql/client';
import fs from 'fs';
const client = createClient({ url: 'file:pos-mvp/local.db' });
const tables = (await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows.map(r => r.name);
console.log(`Found ${tables.length} tables in local.db`);
```
**Step 2: Execute snapshot & verification**
Run: `node scratch/verify_baseline.mjs`
Expected: 39 tables verified.

---

### Task 2: Automated Regression Test Suite (`tests/regression.test.mjs`)
**Files:**
- Create: `pos-mvp/tests/regression.test.mjs`

**Step 1: Write test suite covering core workflows**
- Cash checkout + inventory decrement.
- Khata credit charge + customer balance update.
- Void sale + debt reversal + restock.
- Mess group proportional allocation.

**Step 2: Run test suite**
Run: `node --test pos-mvp/tests/regression.test.mjs`
Expected: PASS in < 3 seconds.

---

### Task 3: Encapsulate Khata Domain Module
**Files:**
- Create: `pos-mvp/modules/khata/khata.repository.js`
- Create: `pos-mvp/modules/khata/khata.service.js`
- Modify: `pos-mvp/routes/khata.js`

**Step 1: Implement KhataRepository & KhataService**
Isolate all mutations to `Customer`, `KhataLedger`, `MessGroup`, `MessMember`.

**Step 2: Verify zero regression**
Run: `node --test pos-mvp/tests/regression.test.mjs`
Expected: PASS.

---

### Task 4: Encapsulate Sales Domain Module
**Files:**
- Create: `pos-mvp/modules/sales/sales.repository.js`
- Create: `pos-mvp/modules/sales/sales.service.js`
- Modify: `pos-mvp/routes/sales.js`

**Step 1: Implement SalesRepository & SalesService**
Isolate all mutations to `Sale`, `SaleItem`, `InvoiceSequence`. Inter-module calls to Khata and Inventory use service methods instead of raw SQL.

**Step 2: Verify zero regression**
Run: `node --test pos-mvp/tests/regression.test.mjs`
Expected: PASS.

---

### Task 5: Encapsulate Hardware & Peripherals Module
**Files:**
- Create: `pos-mvp/modules/hardware/printer.service.js`
- Create: `pos-mvp/modules/hardware/scale.service.js`
- Create: `pos-mvp/modules/hardware/drawer.service.js`
- Modify: `pos-mvp/routes/hardware.js`

**Step 1: Implement isolated hardware drivers and logging**
**Step 2: Verify printing and scale decoding**
Run: `node scratch/test_hardware_drivers.mjs`
Expected: PASS.

---

### Task 6: Cloud Edge Core Unification
**Files:**
- Create: `pos-mvp/shared/core/domainRules.js`
- Modify: `askar-edge-api/src/routes/sales.ts`
- Modify: `askar-edge-api/src/routes/khata.ts`

**Step 1: Unify shared validation and debt calculation**
**Step 2: Deploy and verify parity**
Run: `npx wrangler deploy` in `askar-edge-api`
Expected: Cloud parity verified.
