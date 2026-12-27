const EventEmitter = require('events');
const fs = require('fs/promises');
const path = require('path');

const OFFLINE_MAX_AGE_MS = 15 * 60 * 1000;
const DISCONNECT_TIMEOUT_MS = 10 * 60 * 1000;
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 60 * 1000;
const PING_TIMEOUT_MS = 10 * 1000;
const DESTROY_TIMEOUT_MS = 5 * 1000;
const MAX_CACHE_ENTRIES = 2000;
const AUTH_SUBFOLDER = 'baileys';

const noop = () => {};
const silentLogger = {
  level: 'silent',
  child() { return silentLogger; },
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
};

let baileysPromise;
function loadBaileys() {
  if (!baileysPromise) baileysPromise = import('baileys');
  return baileysPromise;
}

function parseJid(jid) {
  if (typeof jid !== 'string') return null;
  const sep = jid.indexOf('@');
  if (sep <= 0) return null;
  const server = jid.slice(sep + 1);
  const rawUser = jid.slice(0, sep);
  const noDevice = rawUser.split(':')[0];
  const isUserServer = server === 's.whatsapp.net' || server === 'c.us' || server === 'hosted'
    || server === 'lid' || server === 'hosted.lid';
  const user = isUserServer ? noDevice.split('_')[0] : noDevice;
  if (!user) return null;
  return { user, server };
}

function toExternalJid(jid) {
  const parsed = parseJid(jid);
  if (!parsed) return '';
  const { user, server } = parsed;
  if (server === 's.whatsapp.net' || server === 'c.us' || server === 'hosted') return `${user}@c.us`;
  if (server === 'lid' || server === 'hosted.lid') return `${user}@lid`;
  return `${user}@${server}`;
}

function toBaileysJid(jid) {
  const parsed = parseJid(jid);
  if (!parsed) return '';
  const { user, server } = parsed;
  if (server === 'c.us' || server === 's.whatsapp.net' || server === 'hosted') return `${user}@s.whatsapp.net`;
  if (server === 'lid' || server === 'hosted.lid') return `${user}@lid`;
  return `${user}@${server}`;
}

const isPhoneExternal = jid => typeof jid === 'string' && jid.endsWith('@c.us');
const isLidExternal = jid => typeof jid === 'string' && jid.endsWith('@lid');

function unwrapMessage(message) {
  let content = message;
  for (let i = 0; i < 5 && content && typeof content === 'object'; i++) {
    const next = content.ephemeralMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.viewOnceMessageV2Extension?.message
      || content.deviceSentMessage?.message;
    if (!next) break;
    content = next;
  }
  return content;
}

function isSkippedMessage(rawMsg) {
  const key = rawMsg?.key;
  if (!key?.id || !key?.remoteJid) return true;
  const remote = toExternalJid(key.remoteJid);
  if (!remote || remote === 'status@broadcast' || remote.endsWith('@newsletter')) return true;
  if (rawMsg.statusKind || rawMsg.isGroupStatus) return true;
  if (!rawMsg.message || typeof rawMsg.message !== 'object') return true;
  if (rawMsg.message.groupStatusMessage || rawMsg.message.groupStatusMessageV2) return true;
  if (rawMsg.message.editedMessage?.message?.protocolMessage) return true;

  const content = unwrapMessage(rawMsg.message);
  if (!content || typeof content !== 'object') return true;
  if (content.groupStatusMessage || content.groupStatusMessageV2) return true;
  if (content.protocolMessage || content.reactionMessage || content.encReactionMessage) return true;

  const realKeys = Object.keys(content).filter(
    k => k !== 'senderKeyDistributionMessage' && k !== 'messageContextInfo' && content[k] != null,
  );
  return realKeys.length === 0;
}

function extractBody(rawMessage) {
  const content = unwrapMessage(rawMessage);
  if (!content || typeof content !== 'object') return '';
  if (typeof content.conversation === 'string') return content.conversation;
  if (typeof content.extendedTextMessage?.text === 'string') return content.extendedTextMessage.text;
  if (typeof content.imageMessage?.caption === 'string') return content.imageMessage.caption;
  if (typeof content.videoMessage?.caption === 'string') return content.videoMessage.caption;
  return '';
}

function toTimestampSeconds(rawTs) {
  if (rawTs == null) return 0;
  let value = rawTs;
  if (typeof value === 'object') {
    value = typeof value.toNumber === 'function' ? value.toNumber() : value.low;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

const fixFileName = file => file?.replace(/\//g, '__')?.replace(/\\/g, '__')?.replace(/:/g, '-');

async function fsyncDir(dirPath) {
  let fh;
  try {
    fh = await fs.open(dirPath, 'r');
    await fh.sync();
  } catch (err) {
    if (!['EINVAL', 'EISDIR', 'EPERM', 'EBADF', 'EACCES', 'ENOTSUP'].includes(err?.code)) {
      throw err;
    }
  } finally {
    await fh?.close().catch(() => {});
  }
}

let tmpSeq = 0;

async function createAuthState(authDir, baileys) {
  const { BufferJSON, initAuthCreds, proto } = baileys;
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  await fs.chmod(authDir, 0o700);

  const fileChains = new Map();
  const activeOps = new Set();
  let closing = false;
  let aborted = false;

  function trackOp(promise) {
    activeOps.add(promise);
    const cleanup = () => activeOps.delete(promise);
    promise.then(cleanup, cleanup);
    return promise;
  }

  function withFileLock(filePath, fn) {
    const prev = fileChains.get(filePath) || Promise.resolve();
    const next = prev.then(fn);
    const tail = next.catch(() => {}).finally(() => {
      if (fileChains.get(filePath) === tail) fileChains.delete(filePath);
    });
    fileChains.set(filePath, tail);
    return next;
  }

  async function writeAtomic(filePath, text) {
    if (aborted) return;
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
    let fh;
    try {
      fh = await fs.open(tmpPath, 'w', 0o600);
      await fh.writeFile(text, 'utf8');
      await fh.sync();
      await fh.close();
      fh = undefined;
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, filePath);
      await fsyncDir(authDir);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  function writeData(data, file) {
    const filePath = path.join(authDir, fixFileName(file));
    const text = JSON.stringify(data, BufferJSON.replacer);
    return withFileLock(filePath, () => {
      if (aborted) return;
      return writeAtomic(filePath, text);
    });
  }

  function readData(file) {
    const filePath = path.join(authDir, fixFileName(file));
    return withFileLock(filePath, async () => {
      let raw;
      try {
        raw = await fs.readFile(filePath, 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
      return JSON.parse(raw, BufferJSON.reviver);
    });
  }

  function removeData(file) {
    const filePath = path.join(authDir, fixFileName(file));
    return withFileLock(filePath, async () => {
      if (aborted) return;
      try {
        await fs.unlink(filePath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    });
  }

  const creds = (await readData('creds.json')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(ids.map(async id => {
            let value = await readData(`${type}-${id}.json`);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== null && value !== undefined) data[id] = value;
          }));
          return data;
        },
        set: data => {
          if (closing || aborted) return Promise.resolve();
          return trackOp((async () => {
            const writes = [];
            const deletions = [];
            for (const category in data) {
              for (const id in data[category]) {
                const value = data[category][id];
                const file = `${category}-${id}.json`;
                if (value) writes.push({ file, value });
                else deletions.push(file);
              }
            }
            for (const { file, value } of writes) {
              if (aborted) return;
              await writeData(value, file);
            }
            if (aborted) return;
            await Promise.all(deletions.map(file => removeData(file)));
          })());
        },
        clear: () => {
          if (closing || aborted) return Promise.resolve();
          return trackOp((async () => {
            const entries = await fs.readdir(authDir).catch(() => []);
            await Promise.all(
              entries
                .filter(f => f !== 'creds.json' && (f.endsWith('.json') || f.endsWith('.tmp')))
                .map(f => fs.unlink(path.join(authDir, f)).catch(() => {})),
            );
          })());
        },
      },
    },
    saveCreds: () => {
      if (closing || aborted) return Promise.resolve();
      return trackOp(writeData(creds, 'creds.json'));
    },
    drainAndClose: async (timeoutMs = DESTROY_TIMEOUT_MS) => {
      closing = true;
      let timer;
      try {
        await Promise.race([
          Promise.allSettled([...activeOps, ...fileChains.values()]),
          new Promise(resolve => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        aborted = true;
      }
    },
    abortAndDrain: async () => {
      closing = true;
      aborted = true;
      await Promise.allSettled([...activeOps, ...fileChains.values()]);
    },
  };
}

function getStatusCode(lastDisconnect) {
  const err = lastDisconnect?.error;
  return err?.output?.statusCode ?? err?.statusCode ?? err?.data?.statusCode;
}

function createClient({
  sessionPath,
  makeSocket,
  now = Date.now,
  pingTimeoutMs = PING_TIMEOUT_MS,
  destroyTimeoutMs = DESTROY_TIMEOUT_MS,
  disconnectTimeoutMs = DISCONNECT_TIMEOUT_MS,
  baseReconnectDelayMs = BASE_RECONNECT_DELAY_MS,
  maxReconnectDelayMs = MAX_RECONNECT_DELAY_MS,
  offlineMaxAgeMs = OFFLINE_MAX_AGE_MS,
} = {}) {
  if (!sessionPath) throw new Error('sessionPath is required');

  const client = new EventEmitter();
  const authDir = path.join(sessionPath, AUTH_SUBFOLDER);

  let baileys = null;
  let authStore = null;
  let activeSock = null;
  let isConnected = false;
  let readyEmitted = false;
  let authenticatedEmitted = false;
  let destroyed = false;
  let terminal = false;
  let reconnectAttempt = 0;
  let consecutiveRestarts = 0;
  let reconnectTimer = null;
  let disconnectTimer = null;
  let pendingSave = Promise.resolve();
  let upsertChain = Promise.resolve();

  const seenIds = new Set();
  const lidToPn = new Map();
  const openWaiters = new Set();

  function rememberSeenId(id) {
    seenIds.add(id);
    if (seenIds.size > MAX_CACHE_ENTRIES) {
      seenIds.delete(seenIds.values().next().value);
    }
  }

  function readMeIds() {
    const user = activeSock?.user || authStore?.state?.creds?.me;
    return {
      mePhone: toExternalJid(user?.id),
      meLid: toExternalJid(user?.lid),
    };
  }

  function isForbiddenOwnerMapping(extLid, extPn, mePhone, meLid) {
    return Boolean(mePhone && extPn === mePhone && extLid !== meLid);
  }

  function rememberLidPn(lid, pn) {
    const extLid = toExternalJid(lid);
    const extPn = toExternalJid(pn);
    if (!isLidExternal(extLid) || !isPhoneExternal(extPn)) return false;
    const { mePhone, meLid } = readMeIds();
    if (isForbiddenOwnerMapping(extLid, extPn, mePhone, meLid)) return false;
    if (lidToPn.has(extLid)) lidToPn.delete(extLid);
    lidToPn.set(extLid, extPn);
    if (lidToPn.size > MAX_CACHE_ENTRIES) {
      lidToPn.delete(lidToPn.keys().next().value);
    }
    return true;
  }

  function getMeIds() {
    const { mePhone, meLid } = readMeIds();
    if (meLid && mePhone) rememberLidPn(meLid, mePhone);
    return { mePhone, meLid };
  }

  async function resolveLidToPn(lid) {
    const extLid = toExternalJid(lid);
    if (!isLidExternal(extLid)) return null;
    const { mePhone, meLid } = getMeIds();
    if (meLid && extLid === meLid && mePhone) return mePhone;
    const cached = lidToPn.get(extLid);
    if (cached) {
      if (!isForbiddenOwnerMapping(extLid, cached, mePhone, meLid)) return cached;
      lidToPn.delete(extLid);
    }

    const store = activeSock?.signalRepository?.lidMapping;
    if (store?.getPNForLID) {
      const rawPn = await store.getPNForLID(extLid);
      const extPn = toExternalJid(rawPn);
      if (isPhoneExternal(extPn) && !isForbiddenOwnerMapping(extLid, extPn, mePhone, meLid)) {
        rememberLidPn(extLid, extPn);
        return extPn;
      }
    }
    return null;
  }

  function resolveOpenWaiters() {
    if (openWaiters.size === 0) return;
    const waiters = [...openWaiters];
    openWaiters.clear();
    for (const waiter of waiters) waiter.resolve();
  }

  function rejectOpenWaiters(err) {
    if (openWaiters.size === 0) return;
    const waiters = [...openWaiters];
    openWaiters.clear();
    for (const waiter of waiters) waiter.reject(err);
  }

  async function waitForConnectedSocket() {
    while (true) {
      if (destroyed || terminal) {
        throw new Error('WhatsApp client is not connected');
      }
      if (activeSock && isConnected) {
        return activeSock;
      }
      if (!readyEmitted && !reconnectTimer && !disconnectTimer) {
        throw new Error('WhatsApp client is not connected');
      }
      await new Promise((resolve, reject) => {
        openWaiters.add({ resolve, reject });
      });
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearDisconnectTimer() {
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  }

  function clearTimers() {
    clearReconnectTimer();
    clearDisconnectTimer();
  }

  function closeSocket(sock) {
    if (!sock) return;
    try {
      if (typeof sock.end === 'function') {
        void Promise.resolve(sock.end()).catch(() => {});
      } else if (typeof sock.ws?.close === 'function') {
        void Promise.resolve(sock.ws.close()).catch(() => {});
      }
    } catch {}
  }

  function startDisconnectTimer() {
    if (disconnectTimer || destroyed || terminal) return;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = null;
      if (destroyed || terminal || isConnected) return;
      terminal = true;
      isConnected = false;
      clearReconnectTimer();
      const oldSock = activeSock;
      activeSock = null;
      closeSocket(oldSock);
      rejectOpenWaiters(new Error('WhatsApp client disconnected (RECONNECT_TIMEOUT)'));
      client.emit('disconnected', 'RECONNECT_TIMEOUT');
    }, disconnectTimeoutMs);
    disconnectTimer.unref?.();
  }

  function scheduleReconnect(delayMs) {
    if (destroyed || terminal) return;
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (destroyed || terminal) return;
      void openSocket();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  function scheduleBackoffReconnect() {
    reconnectAttempt += 1;
    const delay = Math.min(maxReconnectDelayMs, baseReconnectDelayMs * 2 ** (reconnectAttempt - 1));
    scheduleReconnect(delay);
  }

  async function handleLogout() {
    terminal = true;
    isConnected = false;
    clearTimers();
    const oldSock = activeSock;
    activeSock = null;
    closeSocket(oldSock);
    rejectOpenWaiters(new Error('WhatsApp client disconnected (LOGGED_OUT)'));
    await pendingSave.catch(() => {});
    if (authStore) await authStore.abortAndDrain();
    await fs.rm(authDir, { recursive: true, force: true });
    if (!destroyed) client.emit('disconnected', 'LOGGED_OUT');
  }

  async function handleUpsert(event) {
    const messages = event?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return;
    const isOfflineOrResend = event.type !== 'notify' || Boolean(event.requestId);

    for (const rawMsg of messages) {
      if (destroyed || terminal) return;
      if (isSkippedMessage(rawMsg)) continue;

      const rawTs = toTimestampSeconds(rawMsg.messageTimestamp);
      const nowMs = now();
      if (isOfflineOrResend) {
        if (rawTs <= 0 || (nowMs - rawTs * 1000) >= offlineMaxAgeMs) continue;
      }

      const msgId = rawMsg.key.id;
      if (seenIds.has(msgId)) continue;
      rememberSeenId(msgId);

      const { mePhone, meLid } = getMeIds();
      if (rawMsg.key.participant && rawMsg.key.participantAlt) {
        rememberLidPn(rawMsg.key.participant, rawMsg.key.participantAlt);
        rememberLidPn(rawMsg.key.participantAlt, rawMsg.key.participant);
      }

      const rawRemoteExt = toExternalJid(rawMsg.key.remoteJid);
      const rawAltExt = toExternalJid(rawMsg.key.remoteJidAlt);
      const fromMe = Boolean(rawMsg.key.fromMe);

      let remote = rawRemoteExt;
      if (isPhoneExternal(rawRemoteExt)) {
        if (isLidExternal(rawAltExt)) rememberLidPn(rawAltExt, rawRemoteExt);
      } else if (isLidExternal(rawRemoteExt)) {
        if (meLid && rawRemoteExt === meLid && mePhone) {
          remote = mePhone;
        } else if (
          isPhoneExternal(rawAltExt)
          && !isForbiddenOwnerMapping(rawRemoteExt, rawAltExt, mePhone, meLid)
        ) {
          rememberLidPn(rawRemoteExt, rawAltExt);
          remote = rawAltExt;
        } else {
          const resolved = await resolveLidToPn(rawRemoteExt).catch(() => null);
          if (resolved) remote = resolved;
        }
      }

      if (destroyed || terminal) return;

      const from = fromMe ? (mePhone || meLid || remote) : remote;
      const to = fromMe ? remote : (mePhone || meLid || '');
      const replyJid = toBaileysJid(rawMsg.key.remoteJid);
      const timestamp = rawTs > 0 ? rawTs : Math.floor(nowMs / 1000);
      const body = extractBody(rawMsg.message);

      const message = {
        id: { fromMe, remote, id: msgId },
        from,
        to,
        fromMe,
        body,
        timestamp,
        reply: text => sendQuoted(replyJid, text, rawMsg),
      };

      client.emit('message_create', message);
      if (!fromMe) client.emit('message', message);
    }
  }

  function buildSocketConfig() {
    const { HistorySyncType } = baileys.proto.HistorySync;
    const allowedHistoryTypes = new Set([
      HistorySyncType.INITIAL_BOOTSTRAP,
      HistorySyncType.NON_BLOCKING_DATA,
    ]);
    return {
      auth: authStore.state,
      logger: silentLogger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: ({ syncType }) => allowedHistoryTypes.has(syncType),
      shouldIgnoreJid: jid => jid === 'status@broadcast' || Boolean(jid?.endsWith('@newsletter')),
      generateHighQualityLinkPreview: false,
      recentMessageCache: { maxMessages: 32 },
      getMessage: async () => undefined,
    };
  }

  async function openSocket() {
    if (destroyed || terminal) return;
    await pendingSave.catch(() => {});
    if (destroyed || terminal) return;

    const factory = makeSocket || baileys.makeWASocket || baileys.default;
    let sock;
    try {
      sock = factory(buildSocketConfig());
    } catch {
      startDisconnectTimer();
      scheduleBackoffReconnect();
      return;
    }

    activeSock = sock;
    const { DisconnectReason } = baileys;

    sock.ev.on('creds.update', update => {
      if (sock !== activeSock || destroyed || terminal) return;
      if (update && update !== authStore.state.creds) {
        Object.assign(authStore.state.creds, update);
      }
      const me = authStore.state.creds.me;
      if (me?.lid && me?.id) rememberLidPn(me.lid, me.id);
      const save = authStore.saveCreds();
      pendingSave = pendingSave.then(() => save, () => save).catch(() => {});
    });

    sock.ev.on('lid-mapping.update', mapping => {
      if (sock !== activeSock || destroyed || terminal || !mapping) return;
      rememberLidPn(mapping.lid, mapping.pn);
    });

    sock.ev.on('connection.update', update => {
      if (sock !== activeSock || destroyed || terminal || !update) return;

      if (update.qr) {
        isConnected = false;
        authenticatedEmitted = false;
        reconnectAttempt = 0;
        consecutiveRestarts = 0;
        clearDisconnectTimer();
        client.emit('qr', update.qr);
      }

      if (update.isNewLogin && !authenticatedEmitted) {
        authenticatedEmitted = true;
        client.emit('authenticated');
      }

      if (update.connection === 'open') {
        isConnected = true;
        reconnectAttempt = 0;
        consecutiveRestarts = 0;
        clearDisconnectTimer();
        getMeIds();
        if (!authenticatedEmitted) {
          authenticatedEmitted = true;
          client.emit('authenticated');
        }
        if (!readyEmitted) {
          readyEmitted = true;
          client.emit('ready');
        }
        resolveOpenWaiters();
        return;
      }

      if (update.connection === 'close') {
        isConnected = false;
        const statusCode = getStatusCode(update.lastDisconnect);

        if (statusCode === DisconnectReason.loggedOut) {
          void handleLogout();
          return;
        }
        if (statusCode === DisconnectReason.connectionReplaced) {
          terminal = true;
          clearTimers();
          activeSock = null;
          rejectOpenWaiters(new Error('WhatsApp client disconnected (CONFLICT)'));
          client.emit('disconnected', 'CONFLICT');
          return;
        }
        if (
          statusCode === DisconnectReason.forbidden
          || statusCode === DisconnectReason.multideviceMismatch
        ) {
          terminal = true;
          clearTimers();
          activeSock = null;
          const msg = update.lastDisconnect?.error?.message || `Auth error (${statusCode})`;
          rejectOpenWaiters(new Error(`WhatsApp client disconnected (${msg})`));
          if (!readyEmitted) client.emit('auth_failure', msg);
          else client.emit('disconnected', `AUTH_${statusCode}`);
          return;
        }

        startDisconnectTimer();
        if (statusCode === DisconnectReason.restartRequired && consecutiveRestarts === 0) {
          consecutiveRestarts += 1;
          scheduleReconnect(0);
          return;
        }
        scheduleBackoffReconnect();
      }
    });

    sock.ev.on('messages.upsert', event => {
      if (sock !== activeSock || destroyed || terminal) return;
      upsertChain = upsertChain.then(() => handleUpsert(event)).catch(() => {});
    });
  }

  async function sendQuoted(replyJid, text, rawMsg) {
    if (!replyJid) throw new Error('Invalid chat ID');
    const sock = await waitForConnectedSocket();
    return sock.sendMessage(replyJid, { text }, { quoted: rawMsg });
  }

  client.initialize = async () => {
    if (destroyed) throw new Error('WhatsApp client was destroyed');
    baileys = await loadBaileys();
    try {
      authStore = await createAuthState(authDir, baileys);
    } catch (err) {
      terminal = true;
      client.emit('auth_failure', err.message || 'Failed to load session');
      throw err;
    }
    await openSocket();
  };

  client.destroy = async () => {
    destroyed = true;
    isConnected = false;
    clearTimers();
    const oldSock = activeSock;
    activeSock = null;
    closeSocket(oldSock);
    rejectOpenWaiters(new Error('WhatsApp client was destroyed'));
    if (authStore) await authStore.drainAndClose(destroyTimeoutMs);
  };

  function pingSocket(sock) {
    if (
      typeof sock.generateMessageTag === 'function'
      && typeof sock.waitForMessage === 'function'
      && typeof sock.sendNode === 'function'
    ) {
      const id = sock.generateMessageTag();
      const ping = {
        tag: 'iq',
        attrs: { id, to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
        content: [{ tag: 'ping', attrs: {} }],
      };
      const wait = sock.waitForMessage(id, pingTimeoutMs);
      wait.catch(() => {});
      return sock.sendNode(ping).then(() => wait);
    }
    if (typeof sock.query === 'function') {
      return sock.query(
        {
          tag: 'iq',
          attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
          content: [{ tag: 'ping', attrs: {} }],
        },
        pingTimeoutMs,
      );
    }
    return Promise.reject(new Error('Socket cannot be probed'));
  }

  client.getState = async () => {
    if (destroyed || terminal || !activeSock || !isConnected) return 'DISCONNECTED';
    const sock = activeSock;
    if (sock.ws && sock.ws.isOpen === false) return 'DISCONNECTED';

    let timer;
    try {
      await Promise.race([
        pingSocket(sock),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Ping timed out')), pingTimeoutMs);
        }),
      ]);
      return sock === activeSock && isConnected && !destroyed && !terminal ? 'CONNECTED' : 'DISCONNECTED';
    } catch {
      return 'DISCONNECTED';
    } finally {
      clearTimeout(timer);
    }
  };

  client.sendMessage = async (chatId, text) => {
    const jid = toBaileysJid(chatId);
    if (!jid) throw new Error('Invalid chat ID');
    const sock = await waitForConnectedSocket();
    return sock.sendMessage(jid, { text });
  };

  client.getContactLidAndPhone = async ids => {
    const results = [];
    for (const rawId of ids || []) {
      const ext = toExternalJid(rawId);
      if (isLidExternal(ext)) {
        const pn = await resolveLidToPn(ext);
        results.push({ lid: ext, pn: pn || null });
      } else if (isPhoneExternal(ext)) {
        results.push({ lid: null, pn: ext });
      } else {
        results.push({ lid: ext || rawId, pn: null });
      }
    }
    return results;
  };

  return client;
}

module.exports = { createClient };
