const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkConnection } = require('./connection-health');
const {
  DEFAULT_MODELS, classifyWithGemini, classifyWithFallback, resolveModels, matchesRegexFallback,
} = require('./greeting-classifier');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');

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

test('a hung classifier releases the message queue via a timeout', async () => {
  const client = { models: { generateContent: () => new Promise(() => {}) } };
  await assert.rejects(classifyWithGemini(client, 'good morning', { timeoutMs: 20 }), /timed out/);
});

test('an overloaded, hung, or garbled model falls through to the next model', async () => {
  const outcomes = {
    busy: () => Promise.reject(Object.assign(new Error('high demand'), { status: 503 })),
    hung: () => new Promise(() => {}),
    garbled: async () => ({ text: 'Thinking about it...' }),
    good: async () => ({ text: 'YES' }),
  };
  const client = { models: { generateContent: ({ model }) => outcomes[model]() } };
  const failed = [];
  const result = await classifyWithFallback(client, 'Count your blessings.', {
    models: ['busy', 'hung', 'garbled', 'good'], timeoutMs: 20, onError: model => failed.push(model),
  });
  assert.deepEqual(result, { answer: 'YES', isYes: true, model: 'good' });
  assert.deepEqual(failed, ['busy', 'hung', 'garbled']);
});

test('the bot falls back to regex only after every model fails', async () => {
  const client = { models: { generateContent: async () => { throw new Error('quota exceeded'); } } };
  await assert.rejects(classifyWithFallback(client, 'good morning', { models: ['a', 'b'] }), /All Gemini models failed/);
});

test('a configured model goes first and the default models remain as fallbacks', () => {
  assert.deepEqual(resolveModels(), DEFAULT_MODELS);
  assert.deepEqual(resolveModels(DEFAULT_MODELS[2]), [DEFAULT_MODELS[2], ...DEFAULT_MODELS.filter((_, i) => i !== 2)]);
  assert.deepEqual(resolveModels('x, y').slice(0, 2), ['x', 'y']);
  assert.deepEqual(resolveModels(['x', DEFAULT_MODELS[0]]), ['x', ...DEFAULT_MODELS]);
});

test('regex fallback accepts quotes and devotional sign-offs only in the local morning', () => {
  const at = iso => ({ timezone: 'Asia/Kolkata', timestamp: Date.parse(iso) / 1000 });
  const morning = at('2026-09-23T02:45:00Z'); // 08:15 IST
  const evening = at('2026-09-23T14:30:00Z'); // 20:00 IST
  for (const body of [
    'English: "Pleasure and pain come and go; bear them patiently." — Lord Krishna (Bhagavad Gita 2.14)\n\nJay Shri Krishna',
    '"Success is not final, failure is not fatal: it is the courage to continue that counts."',
    'राधे राधे',
    'Radhe Radhe',
    'જય શ્રી કૃષ્ણ',
    'Jai Shree Krushna',
  ]) {
    assert.equal(matchesRegexFallback(body, morning), true, body);
    assert.equal(matchesRegexFallback(body, evening), false, body);
  }
  assert.equal(matchesRegexFallback('Gooood Morning', evening), true);
  assert.equal(matchesRegexFallback('Please call me after lunch.', morning), false);
  assert.equal(matchesRegexFallback('He said "ok"', morning), false);
  assert.equal(matchesRegexFallback('hi', { ...morning, triggerPattern: /^hi$/iu }), true);
});

// Runs the real bot.js against a fake WhatsApp client that emits the given events, then goes quiet.
// Resolves with its exit code, or 'still running' if it outlives the ready deadline several times over.
async function runBot(events) {
  const deadlineMs = 300;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-startup-test-'));
  try {
    const file = name => path.join(dir, name);
    fs.writeFileSync(file('config.json'), JSON.stringify({ dadNumber: '15551234567', replyMessage: 'Good Morning Papa' }));
    fs.writeFileSync(file('stub.js'), `
const Module = require('module');
const load = Module._load;
class Client extends require('events') {
  async initialize() { for (const e of ${JSON.stringify(events)}) this.emit(e, 'x'); }
  async getState() { return 'CONNECTED'; }
}
Module._load = function (name, ...rest) {
  if (name === 'whatsapp-web.js') return { Client, LocalAuth: class {} };
  if (name === 'qrcode') return { toFile: async () => { throw new Error('stubbed'); } };
  return load.call(this, name, ...rest);
};`);
    const child = spawn(process.execPath, ['-r', file('stub.js'), path.join(__dirname, 'bot.js')], {
      stdio: 'ignore',
      env: { ...process.env, CONFIG_PATH: file('config.json'), STATE_PATH: file('state.json'),
        HEARTBEAT_PATH: file('heartbeat'), READY_TIMEOUT_MS: String(deadlineMs), GEMINI_API_KEY: '' },
    });
    let exitCode;
    const exited = new Promise(resolve => child.once('exit', code => { exitCode = code; resolve(); }));
    // The heartbeat marks the events as handled, so slow startup does not eat into the watch window.
    const giveUpAt = Date.now() + 60000;
    while (exitCode === undefined && !fs.existsSync(file('heartbeat')) && Date.now() < giveUpAt) await sleep(50);
    await Promise.race([exited, sleep(deadlineMs * 5)]);
    if (exitCode === undefined) {
      child.kill('SIGKILL');
      await exited;
      exitCode = 'still running';
    }
    return { exitCode, heartbeat: fs.existsSync(file('heartbeat')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('an unlinked bot waits for the QR scan, but a stalled startup still restarts', async () => {
  const [unlinked, stalled, stalledAfterScan, ready] = await Promise.all([
    runBot(['qr']),
    runBot([]),
    runBot(['qr', 'authenticated']),
    runBot(['authenticated', 'ready', 'authenticated']),
  ]);
  assert.deepEqual(unlinked, { exitCode: 'still running', heartbeat: true });
  assert.deepEqual(stalled, { exitCode: 1, heartbeat: false });
  assert.deepEqual(stalledAfterScan, { exitCode: 1, heartbeat: true });
  assert.deepEqual(ready, { exitCode: 'still running', heartbeat: true });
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
