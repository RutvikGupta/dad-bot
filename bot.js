const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  DEFAULT_TRIGGER_PATTERN, classifyWithFallback, resolveModels, matchesRegexFallback,
} = require('./greeting-classifier');
const { checkConnection } = require('./connection-health');
const { rawChatId, resolveChatId } = require('./chat-identity');
const { createUnlinkAlert } = require('./unlink-alert');

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');
const STATE_PATH = process.env.STATE_PATH || path.join(__dirname, 'state.json');
const SESSION_PATH = process.env.SESSION_PATH || path.join(__dirname, '.wwebjs_auth');
const HEARTBEAT_PATH = process.env.HEARTBEAT_PATH || path.join(__dirname, '.heartbeat');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`Missing config at ${CONFIG_PATH}. Copy config.example.json to config.json and fill it in.`);
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

if (!config.dadNumber || !config.replyMessage) {
  console.error('config.json must contain "dadNumber" (digits only, with country code) and "replyMessage".');
  process.exit(1);
}

const clientName = process.env.WHATSAPP_CLIENT || config.whatsappClient || 'webjs';
if (!['webjs', 'baileys'].includes(clientName)) {
  console.error(`Unknown WhatsApp client "${clientName}". Set WHATSAPP_CLIENT or "whatsappClient" to "webjs" or "baileys".`);
  process.exit(1);
}
const clientLibrary = clientName === 'baileys' ? 'baileys' : 'whatsapp-web.js';
const clientVersion = () => require(`${clientLibrary}/package.json`).version;

// Everything runs, but nothing is sent: no WhatsApp message and no phone alert.
const dryRun = process.env.DRY_RUN === '1';
if (dryRun) console.log('DRY RUN: no WhatsApp message or phone alert will be sent.');

const dadChatId = String(config.dadNumber).replace(/\D/g, '') + '@c.us';
const testChatId = config.testNumber
  ? String(config.testNumber).replace(/\D/g, '') + '@c.us'
  : null;
const monitoredChats = new Set([dadChatId]);
if (testChatId) monitoredChats.add(testChatId);
const replyOncePerDay = config.replyOncePerDay !== false;

const triggerPattern = config.triggerPattern
  ? new RegExp(config.triggerPattern, 'iu')
  : DEFAULT_TRIGGER_PATTERN;

const geminiApiKey = process.env.GEMINI_API_KEY || config.geminiApiKey;
const geminiModels = resolveModels(process.env.GEMINI_MODEL || config.geminiModel);
let geminiClient = null;
if (geminiApiKey) {
  try {
    const { GoogleGenAI } = require('@google/genai');
    geminiClient = new GoogleGenAI({ apiKey: geminiApiKey });
    console.log(`Gemini classifier enabled (${geminiModels.join(' -> ')}).`);
  } catch (err) {
    console.warn('@google/genai not installed; falling back to regex.', err.message);
  }
}

// A hung Gemini request would otherwise wedge the message queue forever, so every classify call is
// bounded (per model attempt). On timeout we try the next model, then fall back to regex.
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || config.geminiTimeoutMs || 15000);

async function isGoodMorningMessage(message) {
  const body = (message.body || '').trim();
  if (!body) return false;

  if (geminiClient) {
    try {
      const { answer, isYes, model } = await classifyWithFallback(geminiClient, body, {
        models: geminiModels,
        timeoutMs: GEMINI_TIMEOUT_MS,
        timezone: config.timezone || 'UTC',
        timestamp: message.timestamp,
        onError: (failedModel, err) => console.warn(
          `Gemini ${failedModel} failed (${err.status ? `HTTP ${err.status}` : err.message}); trying next model.`),
      });
      console.log(`[gemini ${model}] "${body}" -> ${answer} (${isYes ? 'match' : 'no match'})`);
      return isYes;
    } catch (err) {
      console.warn(`${err.message}; falling back to regex.`);
    }
  }

  const isMatch = matchesRegexFallback(body, {
    triggerPattern, timezone: config.timezone || 'UTC', timestamp: message.timestamp,
  });
  console.log(`[regex] "${body}" -> ${isMatch ? 'match' : 'no match'}`);
  return isMatch;
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    // Back-compat: migrate old {lastReplyDate: "..."} (global) to {lastReplyByChat: {dadChatId: "..."}}
    if (raw && typeof raw.lastReplyDate === 'string' && !raw.lastReplyByChat) {
      return { lastReplyByChat: { [dadChatId]: raw.lastReplyDate } };
    }
    return { ...raw, lastReplyByChat: (raw && raw.lastReplyByChat) || {} };
  } catch {
    return { lastReplyByChat: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function hasRepliedToday(chatId, today) {
  return loadState().lastReplyByChat[chatId] === today;
}

function recordReply(chatId, today) {
  const state = loadState();
  state.lastReplyByChat[chatId] = today;
  saveState(state);
}

const unlinkAlert = createUnlinkAlert({
  topic: dryRun ? undefined : config.ntfyTopic,
  loadAlertAt: () => loadState().unlinkAlertAt,
  saveAlertAt: ms => saveState({ ...loadState(), unlinkAlertAt: ms }),
});

// Liveness heartbeat: an external systemd watchdog restarts the bot if this file goes stale,
// which catches event-loop freezes (e.g. the OOM/swap thrash that silently wedged the box before
// — the process stays alive so systemd's Restart= never fires, but the interval below stops ticking).
function writeHeartbeat() {
  try {
    fs.writeFileSync(HEARTBEAT_PATH, String(Date.now()));
  } catch (err) {
    console.warn('Could not write heartbeat:', err.message);
  }
}

function localDateStr() {
  const tz = config.timezone || 'UTC';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

// Delay the reply by a random 2–15 min so it doesn't read as an instant auto-reply.
const MIN_DELAY_MS = 2 * 60 * 1000;
const MAX_DELAY_MS = 15 * 60 * 1000;

function randomDelayMs() {
  return MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1));
}

// Vary casing and occasionally append "!" so the reply isn't byte-identical day to day.
function randomizeReply(message) {
  const styles = [
    (s) => s.toLowerCase(),                                       // good morning papa
    (s) => s,                                                     // Good Morning Papa (as configured)
    (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(),  // Good morning papa
  ];
  let out = styles[Math.floor(Math.random() * styles.length)](message);
  if (Math.random() < 1 / 3) out += '!';
  return out;
}

// For the self-loop guard: ignore casing and trailing "!" since randomizeReply varies both.
function normalizeForEcho(s) {
  return (s || '').trim().toLowerCase().replace(/!+$/, '');
}

const lowMemoryMode = process.env.LOW_MEMORY === '1' || config.lowMemory === true;

// Each library is loaded only when chosen, so baileys never loads whatsapp-web.js or Chrome.
function createWhatsAppClient() {
  if (clientName === 'baileys') return require('./whatsapp-baileys').createClient({ sessionPath: SESSION_PATH });

  const { Client, LocalAuth } = require('whatsapp-web.js');
  return new Client({
    authStrategy: new LocalAuth({ dataPath: SESSION_PATH }),
    // Use current WhatsApp HTML on reconnect rather than replaying a stale cached build.
    webVersionCache: { type: 'none' },
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        ...(lowMemoryMode ? ['--single-process', '--no-zygote', '--disable-extensions', '--disable-background-networking'] : []),
      ],
    },
  });
}
const client = createWhatsAppClient();

let qrPngPath = process.env.QR_PATH || path.join(__dirname, 'qr.png');
let qrOpenedOnce = false;

// "node alive" (heartbeat ticking) is NOT the same as "WhatsApp connected". A reconnect can
// authenticate but stall before 'ready' — seen 2026-07-07, when a nightly restart got stuck in that
// state for 24h (heartbeat kept ticking, so the watchdog never noticed) and dad's next morning
// greeting went unanswered. Guard both ways: (a) heartbeat only while ready (below), so a stalled
// client goes stale and the watchdog restarts it; (b) hard-exit if 'ready' never arrives, so systemd
// restarts it fast instead of waiting for the next nightly restart.
const READY_TIMEOUT_MS = Number(process.env.READY_TIMEOUT_MS || config.readyTimeoutMs || 4 * 60 * 1000);
let isReady = false;
let startupPhase = 'initializing';
let readyTimer;
function startReadyDeadline() {
  clearTimeout(readyTimer);
  readyTimer = setTimeout(onReadyDeadline, READY_TIMEOUT_MS);
}
function onReadyDeadline() {
  if (!isReady) {
    console.error(`Did not reach 'ready' within ${(READY_TIMEOUT_MS / 60000).toFixed(1)} min (phase=${startupPhase}, ${clientLibrary}=${clientVersion()}); exiting for a clean restart. Repeated failures require checking client compatibility, not just restarting.`);
    process.exit(1);
  }
}
startReadyDeadline();

client.on('qr', async (qr) => {
  startupPhase = 'waiting for QR scan';
  // Unlinked: only a person can fix this, so wait for the scan instead of restarting under it.
  // Each new code refreshes the heartbeat; if codes stop coming, the watchdog restarts the bot.
  clearTimeout(readyTimer);
  writeHeartbeat();
  void unlinkAlert.unlinked();
  console.log('\nScan this QR in WhatsApp -> Settings -> Linked Devices -> Link a Device:\n');
  qrcodeTerminal.generate(qr, { small: true });
  try {
    await QRCode.toFile(qrPngPath, qr, { width: 512, margin: 2 });
    console.log(`QR also saved to ${qrPngPath}`);
    if (!qrOpenedOnce && process.platform === 'darwin') {
      execFile('open', [qrPngPath], () => {});
      qrOpenedOnce = true;
    }
  } catch (err) {
    console.warn('Could not save QR PNG:', err.message);
  }
});

client.on('authenticated', () => {
  startupPhase = 'authenticated; loading WhatsApp integration';
  // A fresh scan gets the full deadline to load. The event can repeat after 'ready'; ignore that.
  if (!isReady) {
    writeHeartbeat();
    startReadyDeadline();
  }
  console.log('Authenticated with WhatsApp.');
});

client.on('loading_screen', percent => {
  console.log(`WhatsApp loading: ${percent}%`);
});

client.on('auth_failure', (msg) => {
  console.error('Auth failure:', msg);
  process.exit(1);
});

client.on('ready', () => {
  isReady = true;
  startupPhase = 'ready';
  clearTimeout(readyTimer);
  unlinkAlert.linked();
  console.log(`Bot ready. Monitoring chats: ${[...monitoredChats].join(', ')}. replyOncePerDay=${replyOncePerDay}.`);
  void refreshHealth();
});

client.on('disconnected', (reason) => {
  isReady = false;
  console.error('Disconnected:', reason);
  process.exit(1);
});

async function handleCandidate(message, { viaSelf }) {
  // message.from is the sender, not the chat: for anything I send it is me. chatId is the chat's
  // phone-number ID, which the config and state.json use; rawChatId(message) is where replies go.
  const chatId = await resolveChatId(client, message);
  if (!monitoredChats.has(chatId)) return;
  // Self-chat only: the chat is the test number and the sender is that same chat, under either ID.
  if (viaSelf && (chatId !== testChatId || ![chatId, rawChatId(message)].includes(message.from))) return;

  // Self-loop guard: skip the bot's own reply echoes. Previously the once-per-day guard caught this,
  // but self-chat now bypasses once-per-day so we need explicit protection.
  // normalizeForEcho() ignores casing and trailing "!" since randomizeReply varies both.
  if (message.fromMe && normalizeForEcho(message.body) === normalizeForEcho(config.replyMessage)) {
    console.log(`[echo] skipping own reply in ${chatId}`);
    return;
  }

  // Self-chat is a testing surface — bypass the once-per-day cap so the user can test freely.
  // Dad's chat (and any other monitored chat) still respects the cap.
  const isTestChat = chatId === testChatId;
  const applyOnceGuard = replyOncePerDay && !isTestChat;

  const today = localDateStr();
  if (applyOnceGuard && hasRepliedToday(chatId, today)) {
    console.log(`[${today}] Already replied in ${chatId} today; skipping.`);
    return;
  }

  try {
    if (!(await isGoodMorningMessage(message))) return;

    if (applyOnceGuard) {
      // Claim today's slot before the next queued message is handled and before the timer fires,
      // so a second incoming "good morning" during the delay doesn't schedule a duplicate.
      recordReply(chatId, today);
    }

    // The test/self-chat is the testing surface — reply instantly so iteration isn't blocked by the
    // 2–15 min human-like delay. Real chats (e.g. dad) keep the randomized delay to look less bot-like.
    const delayMs = isTestChat ? 0 : randomDelayMs();
    const replyText = randomizeReply(config.replyMessage);
    if (isTestChat) {
      console.log(`[test] ${chatId}: replying "${replyText}" immediately (no delay).`);
    } else {
      const sendAt = new Date(Date.now() + delayMs);
      console.log(`[scheduled] ${chatId}: reply "${replyText}" at ${sendAt.toISOString()} (in ${(delayMs / 60000).toFixed(1)} min)`);
    }

    setTimeout(async () => {
      try {
        if (dryRun) {
          console.log(`[${new Date().toISOString()}] [dry run] Would have sent "${replyText}" to ${chatId}.`);
          return;
        }
        if (viaSelf) {
          await client.sendMessage(rawChatId(message), replyText);
        } else {
          await message.reply(replyText);
        }
        console.log(`[${new Date().toISOString()}] Replied "${replyText}" to ${chatId}.`);
      } catch (err) {
        console.error('Failed to send delayed reply:', err);
      }
    }, delayMs);
  } catch (err) {
    console.error('Failed to schedule reply:', err);
  }
}

// Handle messages one at a time. A classification can take tens of seconds when models fall back,
// so later messages wait in line instead of being dropped (the old in-flight lock discarded them).
let messageQueue = Promise.resolve();
function enqueueCandidate(message, options) {
  messageQueue = messageQueue
    .then(() => handleCandidate(message, options))
    .catch(err => console.error('Failed to handle message:', err));
}

client.on('message', (message) => {
  if (!message.fromMe) enqueueCandidate(message, { viaSelf: false });
});

// For self-testing: outgoing messages, acted on ONLY in the user's self-chat. Every message the user
// sends arrives here, including those to dad; handleCandidate drops them by the chat's ID.
if (testChatId) {
  client.on('message_create', (message) => {
    if (message.fromMe) enqueueCandidate(message, { viaSelf: true });
  });
}

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down.');
  try { await client.destroy(); } catch {}
  process.exit(0);
});

// Probe the browser every minute: the ready event alone cannot detect a later renderer freeze
// or a lost connection when the library misses its disconnected event. Two failed probes allow
// a brief network hiccup before restarting; the external watchdog still handles a frozen Node loop.
let healthCheckRunning = false;
let healthFailures = 0;
async function refreshHealth() {
  if (!isReady || healthCheckRunning) return;
  healthCheckRunning = true;
  try {
    await checkConnection(client);
    if (!isReady) return;
    healthFailures = 0;
    writeHeartbeat();
  } catch (err) {
    console.error(`WhatsApp health check failed (${++healthFailures}/2):`, err.message);
    if (healthFailures >= 2) {
      isReady = false;
      process.exit(1);
    }
  } finally {
    healthCheckRunning = false;
  }
}
setInterval(() => { void refreshHealth(); }, 60 * 1000);

console.log(`Starting ${clientLibrary} ${clientVersion()}.`);
client.initialize().catch(err => {
  console.error('WhatsApp initialization failed:', err);
  process.exit(1);
});
