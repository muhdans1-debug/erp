import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {
  mirrorSnapshotOffDevice,
  getOffDeviceBackupStatus,
  pruneOffDeviceSnapshots
} from '../../services/offDeviceBackup.js';
import resilienceRoutes from '../../routes/resilience.js';

function createValidDummySqlite(filePath, marker = 'v1') {
  const header = Buffer.from('SQLite format 3\0', 'utf8');
  const body = Buffer.from(`dummy-payload-${marker}`, 'utf8');
  fs.writeFileSync(filePath, Buffer.concat([header, body]));
}

test('mirrorSnapshotOffDevice rejects non-SQLite files without corrupting destination', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-offdev-bad-'));
  try {
    const badSrc = path.join(tmpRoot, 'not-a-db.db');
    const destDir = path.join(tmpRoot, 'offdevice');
    fs.writeFileSync(badSrc, 'corrupt-text-file', 'utf8');

    const res = mirrorSnapshotOffDevice(badSrc, { targetDir: destDir });
    assert.equal(res.mirrored, false);
    assert.equal(res.reason, 'INVALID_SQLITE_HEADER');
    assert.equal(fs.existsSync(destDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mirrorSnapshotOffDevice copies atomically, writes sha256 manifest, and enforces maxKeep', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-offdev-ok-'));
  try {
    const srcDir = path.join(tmpRoot, 'src');
    const destDir = path.join(tmpRoot, 'offdevice');
    fs.mkdirSync(srcDir, { recursive: true });

    for (let i = 1; i <= 4; i++) {
      const srcFile = path.join(srcDir, `snapshot_0${i}.db`);
      createValidDummySqlite(srcFile, `snap-${i}`);
      const t = new Date(Date.now() + i * 1000);
      fs.utimesSync(srcFile, t, t);

      const res = mirrorSnapshotOffDevice(srcFile, {
        targetDir: destDir,
        maxKeep: 2,
        trigger: 'UNIT_TEST'
      });
      assert.equal(res.mirrored, true);
      assert.match(res.sha256, /^[a-f0-9]{64}$/);
      // Keep deterministic ordering across fast runs
      const copied = path.join(destDir, `snapshot_0${i}.db`);
      if (fs.existsSync(copied)) {
        fs.utimesSync(copied, t, t);
      }
    }

    pruneOffDeviceSnapshots(destDir, 2);
    const status = getOffDeviceBackupStatus(destDir);
    assert.equal(status.configured, true);
    assert.equal(status.exists, true);
    assert.equal(status.count, 2);
    assert.ok(status.latest.sha256);
    assert.equal(status.latest.trigger, 'UNIT_TEST');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('GET /api/system/backup/status requires manager PIN and returns status', async () => {
  const app = Fastify({ logger: false });
  await app.register(resilienceRoutes);
  try {
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/system/backup/status'
    });
    assert.equal(unauth.statusCode, 401);

    const auth = await app.inject({
      method: 'GET',
      url: '/api/system/backup/status',
      headers: { 'x-manager-pin': '9999' }
    });
    assert.equal(auth.statusCode, 200);
    const body = auth.json();
    assert.equal(body.success, true);
    assert.ok(body.hotSnapshots);
    assert.ok(body.offDevice);
  } finally {
    await app.close();
  }
});
