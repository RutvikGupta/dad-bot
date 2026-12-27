const { test, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createUnlinkAlert } = require('./unlink-alert');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TOPIC = 'fake topic/?';

let logs;
beforeEach(() => {
  logs = [];
  mock.restoreAll();
  for (const method of ['log', 'error']) mock.method(console, method, line => logs.push(line));
});

// A fake phone service, clock and saved state shared by every instance built from it.
function harness({ respond = async () => ({ ok: true, status: 200 }) } = {}) {
  const h = { clock: 1_000_000, saved: undefined, writes: 0, requests: [], respond };
  h.create = overrides => createUnlinkAlert({
    topic: TOPIC,
    loadAlertAt: () => h.saved,
    saveAlertAt: ms => { h.saved = ms; h.writes += 1; },
    fetchImpl: (url, options) => { h.requests.push({ url, ...options }); return h.respond(url, options); },
    now: () => h.clock,
    ...overrides,
  });
  return h;
}

test('alerts once, then reminds every 24 hours, across restarts', async () => {
  const h = harness();
  await h.create().unlinked();
  assert.equal(h.requests.length, 1);
  assert.equal(h.saved, h.clock);

  h.clock += 24 * HOUR - 1;
  const restarted = h.create();
  await restarted.unlinked();
  assert.equal(h.requests.length, 1);

  h.clock += 1;
  await restarted.unlinked();
  await restarted.unlinked();
  assert.equal(h.requests.length, 2);
});

test('linked() clears the saved time once, so the next unlink alerts at once', async () => {
  const h = harness();
  const alert = h.create();
  alert.linked();
  assert.equal(h.writes, 0);

  await alert.unlinked();
  alert.linked();
  alert.linked();
  assert.equal(h.saved, undefined);
  assert.equal(h.writes, 2);

  await alert.unlinked();
  assert.equal(h.requests.length, 2);
});

test('a failed send is not recorded and is retried after 10 minutes', async () => {
  const failures = [
    async () => { throw new TypeError(`fetch failed for ${TOPIC}`); },
    async () => ({ ok: false, status: 429 }),
  ];
  for (const respond of failures) {
    const h = harness({ respond });
    const alert = h.create();
    await alert.unlinked();
    h.clock += 10 * MINUTE - 1;
    await alert.unlinked();
    assert.equal(h.requests.length, 1);
    assert.equal(h.writes, 0);

    h.clock += 1;
    h.respond = async () => ({ ok: true, status: 200 });
    await alert.unlinked();
    assert.equal(h.requests.length, 2);
    assert.equal(h.saved, h.clock);
  }
  assert.deepEqual(logs, [
    'Unlink alert failed (TypeError).', 'Unlink alert sent.',
    'Unlink alert failed (HTTP 429).', 'Unlink alert sent.',
  ]);
});

test('a rejection with no code or name is not recorded as sent', async () => {
  const h = harness({ respond: () => Promise.reject({}) });
  await h.create().unlinked();
  assert.equal(h.writes, 0);
  assert.deepEqual(logs, ['Unlink alert failed (unknown error).']);
});

test('overlapping calls send once', async () => {
  let answer;
  const h = harness({ respond: () => new Promise(resolve => { answer = resolve; }) });
  const alert = h.create();
  const calls = [alert.unlinked(), alert.unlinked()];
  answer({ ok: true, status: 200 });
  await Promise.all(calls);
  assert.equal(h.requests.length, 1);
});

test('a send that finishes after linked() does not delay the next alert', async () => {
  let answer;
  const h = harness({ respond: () => new Promise(resolve => { answer = resolve; }) });
  const alert = h.create();
  const first = alert.unlinked();
  alert.linked();
  answer({ ok: true, status: 200 });
  await first;
  assert.equal(h.saved, undefined);

  const second = alert.unlinked();
  answer({ ok: true, status: 200 });
  await second;
  assert.equal(h.requests.length, 2);
});

test('a hung send is aborted after 10 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({
    respond: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  const pending = h.create().unlinked();
  t.mock.timers.tick(9999);
  assert.equal(h.requests[0].signal.aborted, false);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(h.writes, 0);
  assert.deepEqual(logs, ['Unlink alert failed (AbortError).']);
});

test('storage errors neither reject nor repeat the alert', async () => {
  let requests = 0;
  const broken = () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  const alert = createUnlinkAlert({
    topic: TOPIC,
    loadAlertAt: broken,
    saveAlertAt: broken,
    fetchImpl: async () => { requests += 1; return { ok: true }; },
  });
  await alert.unlinked();
  await alert.unlinked();
  alert.linked();
  assert.equal(requests, 1);
});

test('without a topic nothing is sent or written', async () => {
  for (const topic of [undefined, '']) {
    const h = harness();
    h.saved = 1;
    const alert = h.create({ topic });
    await alert.unlinked();
    alert.linked();
    assert.equal(h.requests.length, 0);
    assert.equal(h.writes, 0);
  }
});

test('the request carries only the fixed text, to the encoded topic', async () => {
  const h = harness();
  await h.create().unlinked();
  const { signal, ...request } = h.requests[0];
  assert.deepEqual(request, {
    url: 'https://ntfy.sh/fake%20topic%2F%3F',
    method: 'POST',
    headers: { Title: 'Dad bot needs relinking', Priority: 'high' },
    body: 'WhatsApp unlinked the bot. Scan a new QR code: WhatsApp > Settings > Linked Devices.',
  });
});
