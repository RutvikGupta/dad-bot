const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkConnection } = require('./connection-health');
const { classifyWithGemini } = require('./greeting-classifier');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('a connected WhatsApp client passes the health probe', async () => {
  await checkConnection({ getState: async () => 'CONNECTED' });
});

test('a disconnected client fails even if it was previously ready', async () => {
  await assert.rejects(checkConnection({ getState: async () => 'UNPAIRED' }), /UNPAIRED/);
});

test('a frozen browser does not leave the health probe hanging', async () => {
  await assert.rejects(checkConnection({ getState: () => new Promise(() => {}) }, 20), /timed out/);
});

test('a crashed browser fails the health probe', async () => {
  await assert.rejects(checkConnection({ getState: async () => { throw new Error('Target closed'); } }), /Target closed/);
});

test('malformed/empty model output raises an error so the bot uses regex fallback', async () => {
  for (const answer of ['', 'YESTERDAY', 'YES or NO', 'I cannot classify this']) {
    const client = { models: { generateContent: async () => ({ text: answer }) } };
    await assert.rejects(classifyWithGemini(client, 'good morning'), /invalid classification/);
  }
});

test('a hung classifier releases the in-flight handler via a timeout', async () => {
  const client = { models: { generateContent: () => new Promise(() => {}) } };
  await assert.rejects(classifyWithGemini(client, 'good morning', { timeoutMs: 20 }), /timed out/);
});

test('Linux watchdog recovers missing/stale heartbeats and respects startup/restart grace', {
  skip: process.platform !== 'linux',
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-watchdog-test-'));
  try {
    const calls = path.join(dir, 'calls');
    const heartbeat = path.join(dir, 'heartbeat');
    fs.writeFileSync(path.join(dir, 'systemctl'), `#!/usr/bin/env bash
case "$*" in
  *ActiveState*) echo "$MOCK_STATE" ;;
  *ActiveEnterTimestampMonotonic*) echo "$MOCK_STARTED" ;;
  *) echo "$*" >> "$MOCK_CALLS" ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'logger'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    const uptime = Math.floor(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
    for (const scenario of [
      { state: 'active', age: 600, heartbeatAge: 30, restart: false },
      { state: 'active', age: 600, heartbeatAge: 600, restart: true },
      { state: 'active', age: 600, heartbeatAge: null, restart: true },
      { state: 'active', age: 10, heartbeatAge: 600, restart: false },
      { state: 'active', age: 10, heartbeatAge: null, restart: false },
      { state: 'activating', age: 600, heartbeatAge: null, restart: false },
      { state: 'failed', age: 600, heartbeatAge: 30, restart: true },
    ]) {
      fs.writeFileSync(calls, '');
      fs.rmSync(heartbeat, { force: true });
      if (scenario.heartbeatAge !== null) {
        fs.writeFileSync(heartbeat, 'ready');
        const date = new Date(Date.now() - scenario.heartbeatAge * 1000);
        fs.utimesSync(heartbeat, date, date);
      }
      const result = spawnSync('bash', [path.join(__dirname, 'deploy/check-heartbeat.sh')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HEARTBEAT_PATH: heartbeat,
          MOCK_STATE: scenario.state, MOCK_STARTED: String((uptime - scenario.age) * 1000000), MOCK_CALLS: calls },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(calls, 'utf8').includes('restart whatsapp-bot'), scenario.restart, JSON.stringify(scenario));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
