const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createClient } = require('./whatsapp-baileys');
const { checkConnection } = require('./connection-health');
const { resolveChatId } = require('./chat-identity');

const MINUTE = 60 * 1000;
const ME_PHONE = '15557654321@c.us';
const ME_BAILEYS = '15557654321:12@s.whatsapp.net';
const ME_LID = '100000000000001@lid';
const ME_LID_DEVICE = '100000000000001:12@lid';
const DAD_PHONE = '15551234567@c.us';
const DAD_BAILEYS = '15551234567@s.whatsapp.net';
const DAD_LID = '100000000000002@lid';
const GROUP_JID = '100000000000004@g.us';

function boom(statusCode, message = `Error ${statusCode}`) {
  return Object.assign(new Error(message), { output: { statusCode } });
}

function makeFakeSocketFactory({
  user = { id: ME_BAILEYS, lid: ME_LID_DEVICE },
  lidMap = {},
  onPing,
  onSend,
  useQueryOnly = false,
} = {}) {
  const sockets = [];
  const sent = [];
  const configs = [];
  let tagSeq = 0;

  const makeSocket = config => {
    configs.push(config);
    const ev = new EventEmitter();
    const waiters = new Map();
    const sock = {
      ev,
      ws: { isOpen: true, close() { sock.ws.isOpen = false; } },
      user,
      ended: false,
      pings: [],
      end() { sock.ended = true; sock.ws.isOpen = false; },
      async sendMessage(jid, content, options) {
        sent.push({ sock, jid, content, options });
        if (onSend) return onSend({ sock, jid, content, options });
        return { key: { remoteJid: jid, fromMe: true, id: `sent-${sent.length}` } };
      },
      signalRepository: {
        lidMapping: {
          async getPNForLID(lid) {
            return lidMap[lid] ?? null;
          },
        },
      },
    };

    if (useQueryOnly) {
      sock.query = async node => {
        sock.pings.push(node);
        if (onPing) return onPing(node, sock);
        return { tag: 'iq', attrs: { type: 'result' } };
      };
    } else {
      sock.generateMessageTag = () => `tag-${++tagSeq}`;
      sock.waitForMessage = id => new Promise((resolve, reject) => {
        waiters.set(id, { resolve, reject });
      });
      sock.sendNode = async node => {
        sock.pings.push(node);
        const waiter = waiters.get(node.attrs.id);
        if (!waiter) return;
        waiters.delete(node.attrs.id);
        if (onPing) {
          try {
            const reply = await onPing(node, sock);
            if (reply !== undefined) waiter.resolve(reply);
          } catch (err) {
            waiter.reject(err);
          }
          return;
        }
        waiter.resolve({ tag: 'iq', attrs: { type: 'result', id: node.attrs.id } });
      };
    }

    sockets.push(sock);
    return sock;
  };

  return { makeSocket, sockets, sent, configs };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setImmediate(resolve));
  }
}

function makeTempClient(t, fakeOpts = {}, clientOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-baileys-test-'));
  const fake = makeFakeSocketFactory(fakeOpts);
  const client = createClient({ sessionPath: dir, makeSocket: fake.makeSocket, ...clientOpts });
  t.after(async () => {
    await client.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, fake, client };
}

describe('connection lifecycle', () => {
  test('pairing emits qr, authenticated, reconnects immediately on 515 restart, and emits ready once', async t => {
    const { dir, fake, client } = makeTempClient(t);
    const events = [];
    for (const name of ['qr', 'authenticated', 'ready', 'disconnected', 'auth_failure']) {
      client.on(name, arg => events.push([name, arg]));
    }

    await client.initialize();
    assert.equal(fake.sockets.length, 1);

    fake.sockets[0].ev.emit('connection.update', { qr: 'qr-code-1' });
    fake.sockets[0].ev.emit('creds.update', { me: { id: ME_BAILEYS, lid: ME_LID_DEVICE } });
    fake.sockets[0].ev.emit('connection.update', { isNewLogin: true, qr: undefined });
    fake.sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(515, 'restart required') },
    });

    await waitFor(() => fake.sockets.length === 2);
    fake.sockets[1].ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();

    assert.deepEqual(events, [
      ['qr', 'qr-code-1'],
      ['authenticated', undefined],
      ['ready', undefined],
    ]);
    assert.equal(await client.getState(), 'CONNECTED');
    assert.equal(fs.existsSync(path.join(dir, 'baileys', 'creds.json')), true);
  });

  test('ordinary drops reconnect with growing backoff up to 1 minute without emitting disconnected, ready fires once, and delayed reply succeeds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { fake, client } = makeTempClient(t);

    const events = [];
    const incoming = [];
    for (const name of ['ready', 'disconnected']) client.on(name, arg => events.push([name, arg]));
    client.on('message', m => incoming.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();
    assert.deepEqual(events, [['ready', undefined]]);

    // Receive a message before the drop; its delayed reply will fire after reconnect.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: DAD_LID, remoteJidAlt: DAD_BAILEYS, fromMe: false, id: 'before-drop' },
        message: { conversation: 'good morning' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      }],
    });
    await flushMicrotasks();
    assert.equal(incoming.length, 1);

    // Verify exponential backoff: 1s, 2s, 4s, 8s, 16s, 32s, 60s, 60s (capped at 1 min).
    const dropCodes = [408, 428, 500, 503, 408, 428, 503, 408];
    const expectedDelays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    for (let i = 0; i < dropCodes.length; i++) {
      const countBefore = fake.sockets.length;
      fake.sockets.at(-1).ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: boom(dropCodes[i]) },
      });
      t.mock.timers.tick(expectedDelays[i] - 1);
      await flushMicrotasks();
      assert.equal(fake.sockets.length, countBefore, `attempt ${i + 1} fired too early`);
      t.mock.timers.tick(1);
      await flushMicrotasks();
      assert.equal(fake.sockets.length, countBefore + 1, `attempt ${i + 1} did not fire at ${expectedDelays[i]}ms`);
    }

    assert.deepEqual(events, [['ready', undefined]]);

    // Reconnect succeeds: no second 'ready', no 'disconnected', backoff resets, delayed reply works.
    fake.sockets.at(-1).ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();
    assert.deepEqual(events, [['ready', undefined]]);

    await incoming[0].reply('Good Morning Papa');
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.sent[0].sock, fake.sockets.at(-1));
    assert.equal(fake.sent[0].jid, DAD_LID);

    // Verify backoff reset to 1s on a later drop.
    const countAfterRecover = fake.sockets.length;
    fake.sockets.at(-1).ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(408) },
    });
    t.mock.timers.tick(1000);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, countAfterRecover + 1);
  });

  test('emits disconnected after 10 minutes without a connection and stops reconnecting', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { fake, client } = makeTempClient(t);

    const disconnects = [];
    client.on('disconnected', reason => disconnects.push(reason));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();

    // Drop and keep failing every attempt.
    let elapsed = 0;
    const stepDelays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000, 60000, 60000, 60000];
    for (const delay of stepDelays) {
      if (elapsed + delay >= 10 * MINUTE) break;
      fake.sockets.at(-1).ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: boom(408) },
      });
      t.mock.timers.tick(delay);
      elapsed += delay;
      await flushMicrotasks();
    }

    // One more drop with remaining time < 60s.
    fake.sockets.at(-1).ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(408) },
    });
    const remaining = 10 * MINUTE - elapsed;
    t.mock.timers.tick(remaining - 1);
    await flushMicrotasks();
    assert.deepEqual(disconnects, []);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.deepEqual(disconnects, ['RECONNECT_TIMEOUT']);

    const socketsAtTimeout = fake.sockets.length;
    t.mock.timers.tick(5 * MINUTE);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, socketsAtTimeout);
  });

  test('logout clears only the baileys subfolder, preserves sibling Chrome session, emits disconnected, and does not reconnect', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dir, fake, client } = makeTempClient(t);

    // Simulate an existing Chrome whatsapp-web.js session beside the Baileys subfolder.
    const chromeDir = path.join(dir, 'session');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(path.join(chromeDir, 'keep.txt'), 'chrome-session');

    const disconnects = [];
    client.on('disconnected', reason => disconnects.push(reason));

    await client.initialize();
    fake.sockets[0].ev.emit('creds.update', { me: { id: ME_BAILEYS } });
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    await waitFor(() => fs.existsSync(path.join(dir, 'baileys', 'creds.json')));

    fake.sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(401, 'logged out') },
    });

    await waitFor(() => disconnects.length === 1);
    assert.deepEqual(disconnects, ['LOGGED_OUT']);
    assert.equal(fs.existsSync(path.join(dir, 'baileys')), false);
    assert.equal(fs.readFileSync(path.join(chromeDir, 'keep.txt'), 'utf8'), 'chrome-session');

    t.mock.timers.tick(5 * MINUTE);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, 1);

    // Next start creates fresh unlinked credentials (ready for QR).
    const fake2 = makeFakeSocketFactory();
    const client2 = createClient({ sessionPath: dir, makeSocket: fake2.makeSocket });
    t.after(() => client2.destroy());
    await client2.initialize();
    assert.equal(fake2.configs[0].auth.creds.me, undefined);
  });

  test('session replaced (440) emits disconnected without fighting in a reconnect loop and keeps session files', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dir, fake, client } = makeTempClient(t);

    const disconnects = [];
    client.on('disconnected', reason => disconnects.push(reason));

    await client.initialize();
    fake.sockets[0].ev.emit('creds.update', { me: { id: ME_BAILEYS } });
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    await waitFor(() => fs.existsSync(path.join(dir, 'baileys', 'creds.json')));

    fake.sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(440, 'connection replaced') },
    });
    await flushMicrotasks();

    assert.deepEqual(disconnects, ['CONFLICT']);
    assert.equal(fs.existsSync(path.join(dir, 'baileys', 'creds.json')), true);

    t.mock.timers.tick(10 * MINUTE);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, 1);
  });

  test('sendMessage and reply called while reconnecting wait for open and send once, and never retry an already-handed send', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let failNextSend = false;
    const { fake, client } = makeTempClient(t, {
      onSend: async ({ sock }) => {
        if (failNextSend) {
          failNextSend = false;
          sock.ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: { error: boom(408) },
          });
          throw boom(428, 'Connection Closed mid-send');
        }
        return { key: { id: 'ok' } };
      },
    });

    const incoming = [];
    client.on('message', m => incoming.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();

    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: DAD_LID, remoteJidAlt: DAD_BAILEYS, fromMe: false, id: 'm-hold' },
        message: { conversation: 'good morning' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      }],
    });
    await flushMicrotasks();
    assert.equal(incoming.length, 1);

    // Drop connection; calls made during reconnect must hold instead of rejecting.
    fake.sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(408) },
    });

    let replySettled = false;
    let sendSettled = false;
    const replyPromise = incoming[0].reply('Good Morning Papa').then(() => { replySettled = true; });
    const sendPromise = client.sendMessage(ME_PHONE, 'self note').then(() => { sendSettled = true; });
    await flushMicrotasks();
    assert.equal(replySettled, false);
    assert.equal(sendSettled, false);
    assert.equal(fake.sent.length, 0);

    // First reconnect attempt also fails; waiters keep waiting.
    t.mock.timers.tick(1000);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, 2);
    fake.sockets[1].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(408) },
    });
    await flushMicrotasks();
    assert.equal(replySettled, false);
    assert.equal(sendSettled, false);

    // Second reconnect opens: both held sends execute exactly once on the new socket.
    t.mock.timers.tick(2000);
    await flushMicrotasks();
    assert.equal(fake.sockets.length, 3);
    fake.sockets[2].ev.emit('connection.update', { connection: 'open' });
    await Promise.all([replyPromise, sendPromise]);

    assert.equal(fake.sent.length, 2);
    assert.equal(fake.sent[0].sock, fake.sockets[2]);
    assert.equal(fake.sent[0].jid, DAD_LID);
    assert.equal(fake.sent[0].content.text, 'Good Morning Papa');
    assert.equal(fake.sent[1].sock, fake.sockets[2]);
    assert.equal(fake.sent[1].jid, '15557654321@s.whatsapp.net');
    assert.equal(fake.sent[1].content.text, 'self note');

    // A send already handed to an open socket that fails must NOT be retried after reconnect.
    failNextSend = true;
    await assert.rejects(() => client.sendMessage(DAD_PHONE, 'do not duplicate'), /Connection Closed mid-send/);
    assert.equal(fake.sent.length, 3);

    t.mock.timers.tick(1000);
    await flushMicrotasks();
    fake.sockets[3].ev.emit('connection.update', { connection: 'open' });
    await flushMicrotasks();
    assert.equal(fake.sent.length, 3);
  });

  test('waiting sends reject immediately when client hits logout, conflict, 10-minute timeout, or destroy', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    for (const scenario of ['logout', 'conflict', '10-minute timeout', 'destroy']) {
      const { fake, client } = makeTempClient(t);
      const incoming = [];
      client.on('message', m => incoming.push(m));
      await client.initialize();
      fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
      fake.sockets[0].ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { remoteJid: DAD_BAILEYS, fromMe: false, id: `m-${scenario}` },
          message: { conversation: 'gm' },
          messageTimestamp: Math.floor(Date.now() / 1000),
        }],
      });
      await flushMicrotasks();

      fake.sockets[0].ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: boom(408) },
      });
      const heldReply = incoming[0].reply('held reply');
      const heldSend = client.sendMessage(DAD_PHONE, 'held send');
      const replyCheck = assert.rejects(heldReply, /disconnected|destroyed|not connected/, scenario);
      const sendCheck = assert.rejects(heldSend, /disconnected|destroyed|not connected/, scenario);

      if (scenario === '10-minute timeout') {
        t.mock.timers.tick(10 * MINUTE);
        await flushMicrotasks();
      } else if (scenario === 'destroy') {
        await client.destroy();
      } else {
        t.mock.timers.tick(1000);
        await flushMicrotasks();
        fake.sockets[1].ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: boom(scenario === 'logout' ? 401 : 440) },
        });
      }

      await Promise.all([replyCheck, sendCheck]);
      await assert.rejects(() => client.sendMessage(DAD_PHONE, 'after terminal'), /not connected/, scenario);
    }
  });
});

describe('IDs, private @lid resolution, and targets', () => {
  test('resolves @lid chats from remoteJidAlt, lidMapping store, and sock.user for incoming and outgoing messages without leaking device suffixes', async t => {
    const lidMap = {
      '100000000000003@lid': '15550001111:0@s.whatsapp.net',
      '100000000000009@lid': '15559998888:7@s.whatsapp.net',
    };
    const { fake, client } = makeTempClient(t, { lidMap });

    const created = [];
    const incoming = [];
    client.on('message_create', m => created.push(m));
    client.on('message', m => incoming.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const ts = Math.floor(Date.now() / 1000);
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        // 1. Incoming @s.whatsapp.net with device suffix
        {
          key: { remoteJid: '15551234567:4@s.whatsapp.net', fromMe: false, id: 'id-pn' },
          message: { conversation: 'from pn' },
          messageTimestamp: ts,
        },
        // 2. Incoming @lid with remoteJidAlt carrying :0
        {
          key: { remoteJid: DAD_LID, remoteJidAlt: '15551234567:0@s.whatsapp.net', fromMe: false, id: 'id-lid-alt' },
          message: { conversation: 'from lid alt' },
          messageTimestamp: ts,
        },
        // 3. Incoming @lid resolved from Baileys lidMapping store (returns :0@s.whatsapp.net)
        {
          key: { remoteJid: '100000000000003@lid', fromMe: false, id: 'id-lid-store' },
          message: { conversation: 'from lid store' },
          messageTimestamp: ts,
        },
        // 4. Outgoing self-chat addressed by my own @lid (resolved via sock.user)
        {
          key: { remoteJid: ME_LID_DEVICE, fromMe: true, id: 'id-self-lid' },
          message: { conversation: 'self via lid' },
          messageTimestamp: ts,
        },
        // 5. Outgoing to another @lid where remoteJidAlt mistakenly carries my own phone (sender_pn quirk)
        {
          key: { remoteJid: '100000000000003@lid', remoteJidAlt: '15557654321@s.whatsapp.net', fromMe: true, id: 'id-out-other' },
          message: { conversation: 'to friend' },
          messageTimestamp: ts,
        },
        // 6. Group message
        {
          key: { remoteJid: GROUP_JID, participant: DAD_LID, participantAlt: DAD_BAILEYS, fromMe: false, id: 'id-group' },
          message: { conversation: 'group hi' },
          messageTimestamp: ts,
        },
      ],
    });
    await flushMicrotasks();

    assert.equal(created.length, 6);
    assert.equal(incoming.length, 4);

    // Every emitted ID must be free of device suffixes (:digits).
    for (const m of created) {
      for (const field of [m.id.remote, m.from, m.to]) {
        assert.doesNotMatch(field, /:\d+@/, `device suffix leaked in ${field}`);
      }
    }

    assert.deepEqual(created[0].id, { fromMe: false, remote: DAD_PHONE, id: 'id-pn' });
    assert.equal(created[0].from, DAD_PHONE);
    assert.equal(created[0].to, ME_PHONE);

    assert.deepEqual(created[1].id, { fromMe: false, remote: DAD_PHONE, id: 'id-lid-alt' });
    assert.equal(created[1].from, DAD_PHONE);
    assert.equal(created[1].to, ME_PHONE);

    assert.deepEqual(created[2].id, { fromMe: false, remote: '15550001111@c.us', id: 'id-lid-store' });
    assert.equal(created[2].from, '15550001111@c.us');

    assert.deepEqual(created[3].id, { fromMe: true, remote: ME_PHONE, id: 'id-self-lid' });
    assert.equal(created[3].from, ME_PHONE);
    assert.equal(created[3].to, ME_PHONE);

    // Must resolve to friend's phone via lidMapping, NOT my own self-chat!
    assert.deepEqual(created[4].id, { fromMe: true, remote: '15550001111@c.us', id: 'id-out-other' });
    assert.equal(created[4].from, ME_PHONE);
    assert.equal(created[4].to, '15550001111@c.us');

    assert.deepEqual(created[5].id, { fromMe: false, remote: GROUP_JID, id: 'id-group' });
    assert.equal(created[5].from, GROUP_JID);
    assert.equal(created[5].to, ME_PHONE);

    // getContactLidAndPhone works for learned remoteJidAlt, lidMapping store, and own LID.
    assert.deepEqual(
      await client.getContactLidAndPhone([DAD_LID, '100000000000009:2@lid', ME_LID, '100000000000099@lid']),
      [
        { lid: DAD_LID, pn: DAD_PHONE },
        { lid: '100000000000009@lid', pn: '15559998888@c.us' },
        { lid: ME_LID, pn: ME_PHONE },
        { lid: '100000000000099@lid', pn: null },
      ],
    );

    // Unresolved @lid stays @lid on the message and resolves later through chat-identity.js.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: '100000000000088@lid', fromMe: false, id: 'id-late-lid' },
        message: { conversation: 'hi' },
        messageTimestamp: ts,
      }],
    });
    await flushMicrotasks();
    const lateMsg = incoming.at(-1);
    assert.equal(lateMsg.id.remote, '100000000000088@lid');
    lidMap['100000000000088@lid'] = '15558887777:0@s.whatsapp.net';
    assert.equal(await resolveChatId(client, lateMsg), '15558887777@c.us');
  });

  test('never maps owner phone to another person LID, even when Baileys lidMapping store is poisoned', async t => {
    const OTHER_LID = '100000000000005@lid';
    const OTHER_PHONE = '15553334444@c.us';
    const OTHER_BAILEYS = '15553334444@s.whatsapp.net';

    // Simulate Baileys messages-recv.js storing the owner's sender_pn under another person's LID.
    const lidMap = {
      [OTHER_LID]: '15557654321:0@s.whatsapp.net',
    };
    const { fake, client } = makeTempClient(t, { lidMap });

    const created = [];
    client.on('message_create', m => created.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const ts = Math.floor(Date.now() / 1000);

    // 1. Outgoing message to unseen OTHER_LID with poisoned remoteJidAlt AND poisoned lidMapping store
    // must keep raw @lid (never resolve to owner's phone).
    fake.sockets[0].ev.emit('lid-mapping.update', { lid: OTHER_LID, pn: '15557654321@s.whatsapp.net' });
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: OTHER_LID, remoteJidAlt: '15557654321@s.whatsapp.net', fromMe: true, id: 'poison-1' },
        message: { conversation: 'good morning' },
        messageTimestamp: ts,
      }],
    });
    await flushMicrotasks();

    assert.equal(created[0].id.remote, OTHER_LID);
    assert.equal(created[0].to, OTHER_LID);
    assert.equal(created[0].from, ME_PHONE);
    assert.deepEqual(await client.getContactLidAndPhone([OTHER_LID]), [{ lid: OTHER_LID, pn: null }]);

    // 2. Later incoming message from OTHER_LID with the real phone still maps correctly.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: OTHER_LID, remoteJidAlt: OTHER_BAILEYS, fromMe: false, id: 'real-2' },
        message: { conversation: 'hello' },
        messageTimestamp: ts,
      }],
    });
    await flushMicrotasks();

    assert.equal(created[1].id.remote, OTHER_PHONE);
    assert.equal(created[1].from, OTHER_PHONE);
    assert.deepEqual(await client.getContactLidAndPhone([OTHER_LID]), [{ lid: OTHER_LID, pn: OTHER_PHONE }]);

    // 3. Subsequent poisoning via lid-mapping.update / outgoing sender_pn keeps the previously known correct number.
    fake.sockets[0].ev.emit('lid-mapping.update', { lid: OTHER_LID, pn: '15557654321@s.whatsapp.net' });
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: OTHER_LID, remoteJidAlt: '15557654321@s.whatsapp.net', fromMe: true, id: 'poison-3' },
        message: { conversation: 'good morning again' },
        messageTimestamp: ts,
      }],
    });
    await flushMicrotasks();

    assert.equal(created[2].id.remote, OTHER_PHONE);
    assert.equal(created[2].to, OTHER_PHONE);
    assert.deepEqual(await client.getContactLidAndPhone([OTHER_LID, ME_LID]), [
      { lid: OTHER_LID, pn: OTHER_PHONE },
      { lid: ME_LID, pn: ME_PHONE },
    ]);
  });

  test('sendMessage and reply target the right Baileys JIDs', async t => {
    const { fake, client } = makeTempClient(t);
    const incoming = [];
    client.on('message', m => incoming.push(m));

    await client.initialize();
    await assert.rejects(() => client.sendMessage(DAD_PHONE, 'too early'), /not connected/);

    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    await client.sendMessage(DAD_PHONE, 'to pn');
    await client.sendMessage('15551234567:9@c.us', 'strip device');
    await client.sendMessage(DAD_LID, 'to lid');
    await client.sendMessage(GROUP_JID, 'to group');

    const ts = Math.floor(Date.now() / 1000);
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '100000000000002:3@lid', remoteJidAlt: DAD_BAILEYS, fromMe: false, id: 'r-lid' },
          message: { conversation: 'gm' },
          messageTimestamp: ts,
        },
        {
          key: { remoteJid: '15551234567:5@s.whatsapp.net', fromMe: false, id: 'r-pn' },
          message: { conversation: 'gm' },
          messageTimestamp: ts,
        },
      ],
    });
    await flushMicrotasks();

    await incoming[0].reply('reply lid');
    await incoming[1].reply('reply pn');

    assert.deepEqual(
      fake.sent.map(({ jid, content, options }) => ({ jid, text: content.text, quotedId: options?.quoted?.key?.id })),
      [
        { jid: DAD_BAILEYS, text: 'to pn', quotedId: undefined },
        { jid: DAD_BAILEYS, text: 'strip device', quotedId: undefined },
        { jid: DAD_LID, text: 'to lid', quotedId: undefined },
        { jid: GROUP_JID, text: 'to group', quotedId: undefined },
        { jid: DAD_LID, text: 'reply lid', quotedId: 'r-lid' },
        { jid: DAD_BAILEYS, text: 'reply pn', quotedId: 'r-pn' },
      ],
    );
  });
});

describe('message body extraction and filtering', () => {
  test('extracts body for plain, extended, disappearing, view-once, image/video captions, and empty otherwise', async t => {
    const { fake, client } = makeTempClient(t);
    const msgs = [];
    client.on('message', m => msgs.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const ts = Math.floor(Date.now() / 1000);
    const wrap = (id, message) => ({
      key: { remoteJid: DAD_BAILEYS, fromMe: false, id },
      message,
      messageTimestamp: { toNumber: () => ts },
    });

    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        wrap('b1', { conversation: 'plain text' }),
        wrap('b2', { extendedTextMessage: { text: 'extended text' } }),
        wrap('b3', { ephemeralMessage: { message: { conversation: 'disappearing plain' } } }),
        wrap('b4', { ephemeralMessage: { message: { extendedTextMessage: { text: 'disappearing extended' } } } }),
        wrap('b5', { viewOnceMessage: { message: { imageMessage: { caption: 'view once image' } } } }),
        wrap('b6', { viewOnceMessageV2: { message: { videoMessage: { caption: 'view once v2 video' } } } }),
        wrap('b7', { viewOnceMessageV2Extension: { message: { conversation: 'view once ext' } } }),
        wrap('b8', { ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'nested' } } } } } }),
        wrap('b9', { imageMessage: { caption: 'image caption' } }),
        wrap('b10', { videoMessage: { caption: 'video caption' } }),
        wrap('b11', { imageMessage: {} }),
        wrap('b12', { videoMessage: {} }),
        wrap('b13', { audioMessage: { ptt: true } }),
        wrap('b14', { stickerMessage: {} }),
        wrap('b15', { documentWithCaptionMessage: { message: { documentMessage: { caption: 'ignore doc caption' } } } }),
      ],
    });
    await flushMicrotasks();

    assert.deepEqual(
      msgs.map(m => [m.id.id, m.body, m.timestamp]),
      [
        ['b1', 'plain text', ts],
        ['b2', 'extended text', ts],
        ['b3', 'disappearing plain', ts],
        ['b4', 'disappearing extended', ts],
        ['b5', 'view once image', ts],
        ['b6', 'view once v2 video', ts],
        ['b7', 'view once ext', ts],
        ['b8', 'nested', ts],
        ['b9', 'image caption', ts],
        ['b10', 'video caption', ts],
        ['b11', '', ts],
        ['b12', '', ts],
        ['b13', '', ts],
        ['b14', '', ts],
        ['b15', '', ts],
      ],
    );
  });

  test('skips protocol, reaction, status, channel, and undecrypted stub messages (allowing decrypted retry)', async t => {
    const { fake, client } = makeTempClient(t);
    const created = [];
    client.on('message_create', m => created.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const ts = Math.floor(Date.now() / 1000);
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-proto' }, message: { protocolMessage: { type: 0 } }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-eph-proto' }, message: { ephemeralMessage: { message: { protocolMessage: { type: 3 } } } }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-edit-proto' }, message: { editedMessage: { message: { protocolMessage: { type: 14 } } } }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-react' }, message: { reactionMessage: { text: '🙏' } }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-enc-react' }, message: { encReactionMessage: {} }, messageTimestamp: ts },
        { key: { remoteJid: 'status@broadcast', fromMe: false, id: 's-status' }, message: { conversation: 'status' }, messageTimestamp: ts },
        { key: { remoteJid: GROUP_JID, fromMe: false, id: 's-gstatus' }, isGroupStatus: true, message: { conversation: 'group status' }, messageTimestamp: ts },
        { key: { remoteJid: GROUP_JID, fromMe: false, id: 's-gstatus2' }, message: { groupStatusMessageV2: { message: { conversation: 'group status 2' } } }, messageTimestamp: ts },
        { key: { remoteJid: '120363000000000001@newsletter', fromMe: false, id: 's-chan' }, message: { conversation: 'channel' }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 's-skdm' }, message: { senderKeyDistributionMessage: {} }, messageTimestamp: ts },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'retry-id' }, messageStubType: 2, messageTimestamp: ts },
      ],
    });
    await flushMicrotasks();
    assert.equal(created.length, 0);

    // Retry of the undecrypted stub with the same ID must still be emitted once decrypted.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'retry-id' },
        message: { conversation: 'good morning after retry' },
        messageTimestamp: ts,
      }],
    });
    await flushMicrotasks();
    assert.deepEqual(created.map(m => [m.id.id, m.body]), [['retry-id', 'good morning after retry']]);
  });
});

describe('offline delivery, history sync, and deduplication', () => {
  test('emits late offline messages younger than 15 minutes, drops older ones and synced history, and emits each ID once', async t => {
    const fixedNow = 1_760_000_000_000;
    const nowSec = Math.floor(fixedNow / 1000);
    const { fake, client } = makeTempClient(t, {}, { now: () => fixedNow });

    const emitted = [];
    client.on('message_create', m => emitted.push(m));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    // Synced history is never emitted, even if messages are recent.
    fake.sockets[0].ev.emit('messaging-history.set', {
      chats: [],
      contacts: [],
      messages: [{
        key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'hist-1' },
        message: { conversation: 'from history' },
        messageTimestamp: nowSec - 5,
      }],
    });

    // Offline delivery (Baileys emits type: 'append' for stanzas with offline attr).
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'append',
      messages: [
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'late-ok' }, message: { conversation: '14m59s ago' }, messageTimestamp: nowSec - (15 * 60 - 1) },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'old-edge' }, message: { conversation: '15m00s ago' }, messageTimestamp: nowSec - 15 * 60 },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'old-hour' }, message: { conversation: '1h ago' }, messageTimestamp: nowSec - 3600 },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'no-ts' }, message: { conversation: 'missing ts' } },
      ],
    });

    // Stale placeholder resend (type: 'notify' with requestId) older than 15 min is dropped.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      requestId: 'pdo-1',
      messages: [
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'old-pdo' }, message: { conversation: 'old pdo' }, messageTimestamp: nowSec - 16 * 60 },
      ],
    });

    // Duplicates across append and notify are emitted once.
    fake.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'late-ok' }, message: { conversation: 'duplicate' }, messageTimestamp: nowSec },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'live-1' }, message: { conversation: 'first' }, messageTimestamp: nowSec },
        { key: { remoteJid: DAD_BAILEYS, fromMe: false, id: 'live-1' }, message: { conversation: 'second' }, messageTimestamp: nowSec },
      ],
    });
    await flushMicrotasks();

    assert.deepEqual(emitted.map(m => [m.id.id, m.body]), [
      ['late-ok', '14m59s ago'],
      ['live-1', 'first'],
    ]);
  });
});

describe('getState health probe', () => {
  test('returns CONNECTED only when the link answers the ping, and DISCONNECTED when dead or hung', async t => {
    let pingMode = 'ok';
    const { fake, client } = makeTempClient(
      t,
      {
        onPing: async node => {
          if (pingMode === 'ok') return { tag: 'iq', attrs: { type: 'result', id: node.attrs.id } };
          if (pingMode === 'throw') throw boom(428, 'Connection Closed');
          if (pingMode === 'hang') return undefined; // never resolves waiter
        },
      },
      { pingTimeoutMs: 40 },
    );

    // Not initialized / not open yet.
    assert.equal(await client.getState(), 'DISCONNECTED');
    await client.initialize();
    assert.equal(await client.getState(), 'DISCONNECTED');

    // Open and answering ping.
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    assert.equal(await client.getState(), 'CONNECTED');
    await checkConnection(client);
    assert.equal(fake.sockets[0].pings[0].attrs.xmlns, 'w:p');

    // Dead: ping rejects.
    pingMode = 'throw';
    assert.equal(await client.getState(), 'DISCONNECTED');
    await assert.rejects(checkConnection(client), /DISCONNECTED/);

    // Dead: ping hangs (blackholed TCP).
    pingMode = 'hang';
    assert.equal(await client.getState(), 'DISCONNECTED');

    // Dead: underlying ws closed.
    pingMode = 'ok';
    fake.sockets[0].ws.isOpen = false;
    assert.equal(await client.getState(), 'DISCONNECTED');

    // Works with query-only socket too.
    const q = makeTempClient(t, { useQueryOnly: true });
    await q.client.initialize();
    q.fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
    assert.equal(await q.client.getState(), 'CONNECTED');
  });
});

describe('Baileys config, silent logging, and hardened session storage', () => {
  test('config disables online presence, full history sync, status/channel JIDs, and silences logging', async t => {
    const { fake, client } = makeTempClient(t);
    await client.initialize();

    const cfg = fake.configs[0];
    assert.equal(cfg.markOnlineOnConnect, false);
    assert.equal(cfg.syncFullHistory, false);
    assert.equal(cfg.generateHighQualityLinkPreview, false);
    assert.equal(cfg.recentMessageCache.maxMessages, 32);

    const { proto } = await import('baileys');
    const { HistorySyncType } = proto.HistorySync;
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.FULL }), false);
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.RECENT }), false);
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.ON_DEMAND }), false);
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.INITIAL_STATUS_V3 }), false);
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.INITIAL_BOOTSTRAP }), true);
    assert.equal(cfg.shouldSyncHistoryMessage({ syncType: HistorySyncType.NON_BLOCKING_DATA }), true);

    assert.equal(cfg.shouldIgnoreJid('status@broadcast'), true);
    assert.equal(cfg.shouldIgnoreJid('120363000000000001@newsletter'), true);
    assert.equal(cfg.shouldIgnoreJid(DAD_BAILEYS), false);
    assert.equal(cfg.shouldIgnoreJid(DAD_LID), false);

    assert.equal(cfg.logger.level, 'silent');
    assert.equal(cfg.logger.child({ msgId: '1' }), cfg.logger);
    for (const method of ['trace', 'debug', 'info', 'warn', 'error']) {
      assert.doesNotThrow(() => cfg.logger[method]({ secret: 'body' }, 'msg'));
    }
  });

  test('writes session files atomically inside <sessionPath>/baileys with owner-only permissions', async t => {
    const { dir, fake, client } = makeTempClient(t);
    await client.initialize();

    const authDir = path.join(dir, 'baileys');
    assert.equal(fs.statSync(authDir).mode & 0o777, 0o700);

    fake.sockets[0].ev.emit('creds.update', { me: { id: ME_BAILEYS, name: 'owner' } });
    await waitFor(() => fs.existsSync(path.join(authDir, 'creds.json')));

    const credsPath = path.join(authDir, 'creds.json');
    assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600);
    const savedBefore = fs.readFileSync(credsPath, 'utf8');

    // Keys set/get/delete round-trip Buffers and keep 0o600 permissions.
    const { keys } = fake.configs[0].auth;
    const sampleBuf = Buffer.from([1, 2, 3, 4]);
    await keys.set({ 'pre-key': { '7': { public: sampleBuf, private: sampleBuf } } });
    const keyFile = path.join(authDir, 'pre-key-7.json');
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

    const loaded = await keys.get('pre-key', ['7']);
    assert.deepEqual(loaded['7'].public, sampleBuf);

    // No leftover .tmp files in authDir.
    assert.deepEqual(fs.readdirSync(authDir).filter(f => f.endsWith('.tmp')), []);

    // If a write fails mid-flight (e.g., rename blocked by a directory at target or unserializable data),
    // the previous creds.json stays intact and valid JSON.
    const circular = {};
    circular.self = circular;
    await assert.rejects(() => keys.set({ session: { bad: circular } }));
    assert.equal(fs.readFileSync(credsPath, 'utf8'), savedBefore);
    assert.deepEqual(fs.readdirSync(authDir).filter(f => f.endsWith('.tmp')), []);

    // Deleting a key removes the file.
    await keys.set({ 'pre-key': { '7': null } });
    assert.equal(fs.existsSync(keyFile), false);
  });

  test('keys.set batch and creds.update issued just before destroy() finish writing to disk before destroy resolves', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-baileys-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fake = makeFakeSocketFactory();
    const client = createClient({ sessionPath: dir, makeSocket: fake.makeSocket });
    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const { keys } = fake.configs[0].auth;
    const sessionA = Buffer.from('session-a-state');
    const sessionB = Buffer.from('session-b-state');
    const sessionC = Buffer.from('session-c-state');

    // Issue a multi-key keys.set batch and a creds.update without awaiting, then destroy immediately.
    const setPromise = keys.set({
      session: {
        '15551234567.0': sessionA,
        '15551234567.1': sessionB,
        '100000000000002_1.0': sessionC,
      },
    });
    fake.sockets[0].ev.emit('creds.update', {
      me: { id: ME_BAILEYS, name: 'flushed-before-destroy' },
    });

    await client.destroy();
    await setPromise;

    const authDir = path.join(dir, 'baileys');
    assert.equal(fs.existsSync(path.join(authDir, 'creds.json')), true);
    assert.equal(fs.existsSync(path.join(authDir, 'session-15551234567.0.json')), true);
    assert.equal(fs.existsSync(path.join(authDir, 'session-15551234567.1.json')), true);
    assert.equal(fs.existsSync(path.join(authDir, 'session-100000000000002_1.0.json')), true);

    // Reload from disk in a fresh client to confirm exact persistence.
    const fake2 = makeFakeSocketFactory();
    const client2 = createClient({ sessionPath: dir, makeSocket: fake2.makeSocket });
    t.after(() => client2.destroy());
    await client2.initialize();

    assert.equal(fake2.configs[0].auth.creds.me.name, 'flushed-before-destroy');
    const reloaded = await fake2.configs[0].auth.keys.get('session', [
      '15551234567.0',
      '15551234567.1',
      '100000000000002_1.0',
    ]);
    assert.deepEqual(reloaded['15551234567.0'], sessionA);
    assert.deepEqual(reloaded['15551234567.1'], sessionB);
    assert.deepEqual(reloaded['100000000000002_1.0'], sessionC);
  });

  test('logout with in-flight writes deletes baileys subfolder and never recreates it', async t => {
    const { dir, fake, client } = makeTempClient(t);
    const disconnects = [];
    client.on('disconnected', reason => disconnects.push(reason));

    await client.initialize();
    fake.sockets[0].ev.emit('connection.update', { connection: 'open' });

    const { keys } = fake.configs[0].auth;
    const inflight = keys.set({
      session: {
        'a.0': Buffer.from('a'),
        'b.0': Buffer.from('b'),
        'c.0': Buffer.from('c'),
      },
    });
    fake.sockets[0].ev.emit('creds.update', { me: { id: ME_BAILEYS } });
    fake.sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: boom(401, 'logged out') },
    });

    await waitFor(() => disconnects.length === 1);
    await inflight;

    assert.equal(fs.existsSync(path.join(dir, 'baileys')), false);
  });
});
