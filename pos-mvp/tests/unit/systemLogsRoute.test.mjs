import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import resilienceRoutes from '../../routes/resilience.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const logsDir = path.resolve(__dirname, '../../logs');

async function createTestApp() {
  const app = Fastify({ logger: false });
  await app.register(resilienceRoutes);
  return app;
}

test('GET /api/system/logs rejects unauthenticated requests', async () => {
  const app = await createTestApp();
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/system/logs?file=watchdog.log'
    });
    assert.equal(res.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('GET /api/system/logs strictly rejects path traversal and non-whitelisted files', async () => {
  const app = await createTestApp();
  try {
    const invalidFiles = ['../db.js', '..\\db.js', '../.env', 'package.json', 'watchdog.log/../../.env'];
    for (const badFile of invalidFiles) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/system/logs?file=${encodeURIComponent(badFile)}`,
        headers: { 'x-manager-pin': '9999' }
      });
      assert.equal(res.statusCode, 400, `Expected 400 for ${badFile}, got ${res.statusCode}`);
      const body = res.json();
      assert.equal(body.success, false);
    }
  } finally {
    await app.close();
  }
});

test('GET /api/system/logs tails whitelisted log file and clamps line limits', async () => {
  const app = await createTestApp();
  const sampleLogPath = path.join(logsDir, 'alerts.log');
  const hadExistingFile = fs.existsSync(sampleLogPath);
  const originalContent = hadExistingFile ? fs.readFileSync(sampleLogPath, 'utf8') : null;

  try {
    if (!hadExistingFile) {
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        sampleLogPath,
        ['line-1', 'line-2', 'line-3', 'line-4', 'line-5'].join('\n') + '\n',
        'utf8'
      );
    }

    const res = await app.inject({
      method: 'GET',
      url: '/api/system/logs?file=alerts.log&lines=3',
      headers: { 'x-manager-pin': '9999' }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.success, true);
    assert.equal(body.file, 'alerts.log');
    assert.equal(body.exists, true);
    assert.equal(body.linesRequested, 3);
    assert.ok(body.lineCount <= 3);
    if (!hadExistingFile) {
      assert.deepEqual(body.lines, ['line-3', 'line-4', 'line-5']);
    }

    const primaryNames = body.availableFiles.map((f) => f.name);
    for (const expected of ['watchdog.log', 'server.log', 'reconciler.log', 'alerts.log']) {
      assert.ok(primaryNames.includes(expected), `Missing ${expected} in availableFiles`);
    }

    const clampedHigh = await app.inject({
      method: 'GET',
      url: '/api/system/logs?file=alerts.log&lines=99999',
      headers: { 'x-manager-pin': '9999' }
    });
    assert.equal(clampedHigh.statusCode, 200);
    assert.equal(clampedHigh.json().linesRequested, 1000);

    const clampedLow = await app.inject({
      method: 'GET',
      url: '/api/system/logs?file=alerts.log&lines=-5',
      headers: { 'x-manager-pin': '9999' }
    });
    assert.equal(clampedLow.statusCode, 200);
    assert.equal(clampedLow.json().linesRequested, 1);
  } finally {
    if (!hadExistingFile && fs.existsSync(sampleLogPath)) {
      fs.unlinkSync(sampleLogPath);
    } else if (hadExistingFile && originalContent !== null) {
      fs.writeFileSync(sampleLogPath, originalContent, 'utf8');
    }
    await app.close();
  }
});
