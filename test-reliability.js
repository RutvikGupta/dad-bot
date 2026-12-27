const { describe, test } = require('node:test');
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
// An event is a lifecycle event name or a message. `lookups` lists what successive lookups of a @lid
// give (a phone ID, 'throw' or 'hang'; the last one repeats).
// Resolves with its exit code, or 'still running' if it outlives the ready deadline several times over.
// With `until`, stops as soon as the output matches it and also resolves with the output and state.
// `state` is what state.json holds at the start. fetch is faked: each call prints "[alert] <url>".
// "[events handled]" prints after the events and any work that needs no timer.
// The same fake stands in for whatsapp-web.js and ./whatsapp-baileys; loading either prints
// "[loaded] <name>". `env` adds environment variables. `fireTimers` makes the reply delay pass at once.
async function runBot(events, { config = {}, lookups = {}, state: savedState, until, env = {}, fireTimers } = {}) {
  const deadlineMs = 300;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-startup-test-'));
  try {
    const file = name => path.join(dir, name);
    fs.writeFileSync(file('config.json'), JSON.stringify({ dadNumber: '15551234567', replyMessage: 'Good Morning Papa', ...config }));
    if (savedState) fs.writeFileSync(file('state.json'), JSON.stringify(savedState));
    fs.writeFileSync(file('stub.js'), `
const Module = require('module');
const load = Module._load;
const lookups = ${JSON.stringify(lookups)};
globalThis.fetch = async url => { console.log('[alert]', url); return { ok: true, status: 200 }; };
if (${Boolean(fireTimers)}) {
  const wait = setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms >= 60000 ? 0 : ms, ...args);
}
class Client extends require('events') {
  async initialize() {
    for (const e of ${JSON.stringify(events)}) {
      if (typeof e === 'string') { this.emit(e, 'x'); continue; }
      // As in whatsapp-web.js: every message is created, and only an incoming one is also a 'message'.
      const message = { ...e, reply: async text => console.log('[sent]', e.fromMe ? e.to : e.from, text) };
      this.emit('message_create', message);
      if (!e.fromMe) this.emit('message', message);
    }
    setImmediate(() => console.log('[events handled]'));
  }
  async getState() { return 'CONNECTED'; }
  async sendMessage(chatId, text) { console.log('[sent]', chatId, text); }
  async getContactLidAndPhone([lid]) {
    console.log('[lookup]', lid);
    const answer = lookups[lid].length > 1 ? lookups[lid].shift() : lookups[lid][0];
    if (answer === 'throw') throw new Error('Evaluation failed for ' + lid);
    if (answer === 'hang') return new Promise(() => {});
    return [{ lid, pn: answer }];
  }
}
Module._load = function (name, ...rest) {
  if (name.startsWith('whatsapp-web.js')) {
    console.log('[loaded]', name);
    return name.endsWith('package.json') ? load.call(this, name, ...rest) : { Client, LocalAuth: class {} };
  }
  if (name === './whatsapp-baileys') {
    console.log('[loaded]', name);
    return { createClient: ({ sessionPath }) => { console.log('[session]', sessionPath); return new Client(); } };
  }
  if (name === 'baileys/package.json') return { version: '0.0.0' };
  if (name === 'qrcode') return { toFile: async file => { console.log('[qr file]', file); throw new Error('stubbed'); } };
  return load.call(this, name, ...rest);
};`);
    const child = spawn(process.execPath, ['-r', file('stub.js'), path.join(__dirname, 'bot.js')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CONFIG_PATH: file('config.json'), STATE_PATH: file('state.json'),
        HEARTBEAT_PATH: file('heartbeat'), READY_TIMEOUT_MS: String(deadlineMs), GEMINI_API_KEY: '',
        LOOKUP_TIMEOUT_MS: '100', WHATSAPP_CLIENT: '', DRY_RUN: '', QR_PATH: '', ...env },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    let exitCode;
    const exited = new Promise(resolve => child.once('close', code => { exitCode = code; resolve(); }));
    // The heartbeat marks the events as handled, so slow startup does not eat into the watch window.
    const handled = () => (until ? until.test(output) : fs.existsSync(file('heartbeat')));
    const giveUpAt = Date.now() + (until ? 10000 : 60000);
    while (exitCode === undefined && !handled() && Date.now() < giveUpAt) await sleep(50);
    if (!until) await Promise.race([exited, sleep(deadlineMs * 5)]);
    if (exitCode === undefined) {
      child.kill('SIGKILL');
      await exited;
      exitCode = 'still running';
    }
    const heartbeat = fs.existsSync(file('heartbeat'));
    if (!until) return { exitCode, heartbeat };
    const state = fs.existsSync(file('state.json'))
      ? JSON.parse(fs.readFileSync(file('state.json'), 'utf8')) : { lastReplyByChat: {} };
    return { exitCode, output, state };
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

// Made-up IDs: each person has a phone ID and the private @lid ID WhatsApp now addresses chats by.
const ME = '15557654321@c.us';
const DAD = '15551234567@c.us';
const FRIEND = '15550001111@c.us';
const ME_LID = '100000000000001@lid';
const DAD_LID = '100000000000002@lid';
const FRIEND_LID = '100000000000003@lid';
const GROUP = '100000000000004@g.us';
const lookups = { [ME_LID]: [ME], [DAD_LID]: [DAD], [FRIEND_LID]: [FRIEND] };
const config = { testNumber: '15557654321' };

const incoming = (chat, body) => ({ id: { remote: chat }, fromMe: false, from: chat, to: ME, body });
const outgoing = (chat, body, from = ME) => ({ id: { remote: chat }, fromMe: true, from, to: chat, body });
const sentTo = output => [...output.matchAll(/^\[sent\] (\S+)/gm)].map(match => match[1]);
const lookupCount = (output, lid) => output.split(`[lookup] ${lid}\n`).length - 1;
// Messages are handled in order, so the instant reply to this one means all before it were handled.
const lastSelfGreeting = outgoing(ME_LID, 'good morning');

describe('chats that WhatsApp addresses by a private ID', { concurrency: true }, () => {
  test("dad's greeting from an @lid chat is matched and counts for today under his phone ID", async () => {
    const first = { ...incoming(DAD_LID, 'good morning'), id: { remote: { _serialized: DAD_LID } } };
    const { output, state } = await runBot(['ready', first, incoming(DAD_LID, 'good morning')],
      { config, lookups, until: /Already replied/ });
    assert.ok(output.includes(`[scheduled] ${DAD}`), output);
    assert.ok(output.includes(`Already replied in ${DAD} today`), output);
    assert.deepEqual(Object.keys(state.lastReplyByChat), [DAD]);
    assert.equal(lookupCount(output, DAD_LID), 1);
  });

  test('the same greeting from an @c.us chat still works, with no lookup', async () => {
    const { output, state } = await runBot(['ready', incoming(DAD, 'good morning')],
      { config, until: /\[scheduled\]/ });
    assert.ok(output.includes(`[scheduled] ${DAD}`), output);
    assert.deepEqual(Object.keys(state.lastReplyByChat), [DAD]);
    assert.doesNotMatch(output, /\[lookup\]/);
  });

  test('a greeting in my self-chat gets an instant reply in that chat, in each ID form', async () => {
    const { output } = await runBot(
      ['ready', outgoing(ME_LID, 'good morning'), outgoing(ME_LID, 'gm', ME_LID), outgoing(ME, 'good morning')],
      { config, lookups, until: /(\[sent\][^]*){3}/ });
    assert.deepEqual(sentTo(output), [ME_LID, ME_LID, ME]);
  });

  test('what I send to dad or a stranger is never classified, logged or answered', async () => {
    const { output } = await runBot(['ready', outgoing(DAD_LID, 'good morning private-one'),
      outgoing(FRIEND_LID, 'good morning private-two'), lastSelfGreeting], { config, lookups, until: /\[sent\]/ });
    assert.doesNotMatch(output, /private-/);
    assert.equal(sentTo(output).length, 1, output);
  });

  test('a test number that is not mine does not expose what I send there', async () => {
    const { output } = await runBot(
      ['ready', outgoing(FRIEND_LID, 'good morning private-three'), incoming(DAD, 'good morning')],
      { config: { testNumber: '15550001111' }, lookups, until: /\[scheduled\]/ });
    assert.doesNotMatch(output, /private-|\[sent\]/);
  });

  test("a stranger's greeting and a group greeting are ignored", async () => {
    const group = { ...incoming(GROUP, 'good morning private-group'), author: DAD_LID };
    const { output, state } = await runBot(
      ['ready', incoming(FRIEND_LID, 'good morning private-stranger'), group, lastSelfGreeting],
      { config, lookups, until: /\[sent\]/ });
    assert.doesNotMatch(output, /private-|\[scheduled\]/);
    assert.equal(sentTo(output).length, 1, output);
    assert.deepEqual(state.lastReplyByChat, {});
  });

  test('a lookup that fails once and then works still matches', async () => {
    const { output } = await runBot(['ready', incoming(DAD_LID, 'good morning')],
      { config, lookups: { [DAD_LID]: ['throw', DAD] }, until: /\[scheduled\]/ });
    assert.ok(output.includes(`[scheduled] ${DAD}`), output);
    assert.equal(lookupCount(output, DAD_LID), 2);
  });

  test('a lookup that never works warns once, without the ID or text, and blocks nothing', async () => {
    const { exitCode, output } = await runBot(['ready', incoming(DAD_LID, 'good morning private-hung'),
      incoming(FRIEND_LID, 'good morning private-failed'), incoming(DAD, 'good morning')],
    { config, lookups: { [DAD_LID]: ['hang'], [FRIEND_LID]: ['throw'] }, until: /\[scheduled\]/ });
    assert.equal(exitCode, 'still running');
    assert.ok(output.includes(`[scheduled] ${DAD}`), output);
    const warnings = output.split('\n').filter(line => line.includes('look up'));
    assert.equal(warnings.length, 2, output);
    assert.doesNotMatch(warnings.join(), /@|\d{6}/);
    assert.doesNotMatch(output, /private-|Evaluation failed/);
  });
});

describe('the phone alert when WhatsApp unlinks the bot', { concurrency: true }, () => {
  const config = { ntfyTopic: 'made-up-topic' };
  const until = /\[events handled\]/;
  const alerts = output => [...output.matchAll(/^\[alert\] (\S+)/gm)].map(match => match[1]);
  const hourAgo = () => Date.now() - 60 * 60 * 1000;

  test('several QR codes send one alert and save the time, keeping an old-format state', async () => {
    const startedAt = Date.now();
    const { output, state } = await runBot(['qr', 'qr', 'qr'],
      { config, state: { lastReplyDate: '2026-01-01' }, until });
    assert.deepEqual(alerts(output), ['https://ntfy.sh/made-up-topic']);
    assert.ok(state.unlinkAlertAt >= startedAt, JSON.stringify(state));
    assert.deepEqual(state.lastReplyByChat, { [DAD]: '2026-01-01' });
  });

  test('a saved time from an hour ago sends none, and survives recording a reply', async () => {
    const unlinkAlertAt = hourAgo();
    const { output, state } = await runBot(['qr', incoming(DAD, 'good morning')],
      { config, state: { lastReplyByChat: {}, unlinkAlertAt }, until });
    assert.deepEqual(alerts(output), []);
    assert.deepEqual(Object.keys(state.lastReplyByChat), [DAD]);
    assert.equal(state.unlinkAlertAt, unlinkAlertAt);
  });

  test('ready clears the saved time and keeps lastReplyByChat', async () => {
    const lastReplyByChat = { [DAD]: '2026-01-01' };
    const { state } = await runBot(['ready'],
      { config, state: { lastReplyByChat, unlinkAlertAt: hourAgo() }, until });
    assert.deepEqual(state, { lastReplyByChat });
  });

  test('without ntfyTopic nothing is sent', async () => {
    const { output, state } = await runBot(['qr'], { until });
    assert.deepEqual(alerts(output), []);
    assert.deepEqual(state, { lastReplyByChat: {} });
  });
});

describe('the choice of WhatsApp client', { concurrency: true }, () => {
  test('whatsapp-web.js stays the default', async () => {
    const { output } = await runBot(['qr'], { until: /\[events handled\]/ });
    assert.match(output, /\[loaded\] whatsapp-web\.js$/m);
    assert.match(output, /Starting whatsapp-web\.js \d/);
    assert.match(output, /\[qr file\] .*qr\.png$/m);
    // The checkout's own path may contain "baileys", so match only what the bot or the fake prints.
    assert.doesNotMatch(output, /whatsapp-baileys|Starting baileys|DRY RUN/);
  });

  test('baileys, set by the environment or config, never loads whatsapp-web.js', async () => {
    const until = /\[events handled\]/;
    for (const { output } of await Promise.all([
      runBot(['qr'], { until, env: { WHATSAPP_CLIENT: 'baileys', SESSION_PATH: '/made-up/session', QR_PATH: '/made-up/qr.png' } }),
      runBot(['qr'], { until, config: { whatsappClient: 'baileys' }, env: { SESSION_PATH: '/made-up/session', QR_PATH: '/made-up/qr.png' } }),
    ])) {
      assert.match(output, /\[session\] \/made-up\/session$/m);
      assert.match(output, /Starting baileys \d/);
      assert.match(output, /\[qr file\] \/made-up\/qr\.png$/m);
      assert.doesNotMatch(output, /whatsapp-web/);
    }
    // The ready deadline names the client too.
    const { output } = await runBot([], { until: /exiting for a clean restart/, env: { WHATSAPP_CLIENT: 'baileys' } });
    assert.match(output, /baileys=\d/);
    assert.doesNotMatch(output, /whatsapp-web/);
  });

  test('an unknown client stops the bot with a clear message', async () => {
    const { exitCode, output } = await runBot(['ready'],
      { until: /Starting|events handled/, env: { WHATSAPP_CLIENT: 'made-up' } });
    assert.equal(exitCode, 1, output);
    assert.match(output, /Unknown WhatsApp client "made-up".*webjs.*baileys/);
    assert.doesNotMatch(output, /\[loaded\]/);
  });
});

describe('dry run', { concurrency: true }, () => {
  const both = ['ready', incoming(DAD, 'good morning'), outgoing(ME, 'good morning')];

  test('sends nothing on either reply path, and logs what it would have sent', async () => {
    const run = env => runBot(both, { config, env, fireTimers: true, until: /(\] (Replied|\[dry run\]) [^]*){2}/ });
    const [live, dry] = await Promise.all([run({}), run({ DRY_RUN: '1' })]);
    assert.deepEqual(sentTo(live.output).sort(), [DAD, ME], live.output);
    assert.deepEqual(sentTo(dry.output), [], dry.output);
    assert.match(dry.output, /DRY RUN: no WhatsApp message or phone alert will be sent/);
    for (const chat of [DAD, ME]) {
      assert.match(dry.output, new RegExp(`^\\[\\d{4}-[^\\]]+\\] \\[dry run\\] Would have sent ".+" to ${chat}\\.$`, 'm'));
    }
    assert.doesNotMatch(dry.output, /\] Replied /);
    assert.deepEqual(Object.keys(dry.state.lastReplyByChat), [DAD]);
  });

  test('sends no phone alert', async () => {
    const { output } = await runBot(['qr'],
      { config: { ntfyTopic: 'made-up-topic' }, env: { DRY_RUN: '1' }, until: /\[events handled\]/ });
    assert.doesNotMatch(output, /\[alert\]/);
  });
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
