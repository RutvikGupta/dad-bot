const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');
const STATE_PATH = process.env.STATE_PATH || path.join(__dirname, 'state.json');
const SESSION_PATH = process.env.SESSION_PATH || path.join(__dirname, '.wwebjs_auth');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`Missing config at ${CONFIG_PATH}. Copy config.example.json to config.json and fill it in.`);
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

if (!config.dadNumber || !config.replyMessage) {
  console.error('config.json must contain "dadNumber" (digits only, with country code) and "replyMessage".');
  process.exit(1);
}

const dadChatId = String(config.dadNumber).replace(/\D/g, '') + '@c.us';
const testChatId = config.testNumber
  ? String(config.testNumber).replace(/\D/g, '') + '@c.us'
  : null;
const monitoredChats = new Set([dadChatId]);
if (testChatId) monitoredChats.add(testChatId);
const replyOncePerDay = config.replyOncePerDay !== false;

const triggerPattern = config.triggerPattern
  ? new RegExp(config.triggerPattern, 'iu')
  : /\b(?:g(?:o{2,}d|ud)?\s*mornin['’g]?|g['’]mornin['’g]?|gm|mornin['’g]?|subh\s*prabh?at|shubh\s*prabh?at|suprabh?at(?:am)?)\b|[☀🌅🌄🌞🌻]|सुप्रभात|शुभ\s*प्रभात/iu;

const geminiApiKey = process.env.GEMINI_API_KEY || config.geminiApiKey;
const geminiModel = config.geminiModel || 'gemini-2.5-flash-lite';
let geminiClient = null;
if (geminiApiKey) {
  try {
    const { GoogleGenAI } = require('@google/genai');
    geminiClient = new GoogleGenAI({ apiKey: geminiApiKey });
    console.log(`Gemini classifier enabled (${geminiModel}).`);
  } catch (err) {
    console.warn('@google/genai not installed; falling back to regex.', err.message);
  }
}

const CLASSIFY_PROMPT = 'Classify this WhatsApp message. Answer with exactly one word: YES if the message is a "good morning" greeting (in any language — English like "good morning", "gooood morning", "gm", "morning"; Hindi transliterated like "subh prabhat", "suprabhat"; Hindi in Devanagari like "सुप्रभात"; or sunrise/sun emojis used as a morning greeting). Answer NO otherwise. Reply with only YES or NO, nothing else.\n\nMessage:';

async function classifyWithGemini(body) {
  const resp = await geminiClient.models.generateContent({
    model: geminiModel,
    contents: `${CLASSIFY_PROMPT} ${body}`,
    config: { maxOutputTokens: 4, temperature: 0 },
  });
  const answer = (resp.text || '').trim().toUpperCase();
  return { answer, isYes: answer.startsWith('Y') };
}

async function isGoodMorningMessage(text) {
  const body = (text || '').trim();
  if (!body) return false;

  if (geminiClient) {
    try {
      const { answer, isYes } = await classifyWithGemini(body);
      console.log(`[gemini] "${body}" -> ${answer} (${isYes ? 'match' : 'no match'})`);
      return isYes;
    } catch (err) {
      console.warn('Gemini call failed, falling back to regex:', err.message);
    }
  }

  const isMatch = triggerPattern.test(body);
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
    return { lastReplyByChat: (raw && raw.lastReplyByChat) || {} };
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

function localDateStr() {
  const tz = config.timezone || 'UTC';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

const lowMemoryMode = process.env.LOW_MEMORY === '1' || config.lowMemory === true;

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: SESSION_PATH }),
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

let qrPngPath = path.join(__dirname, 'qr.png');
let qrOpenedOnce = false;

client.on('qr', async (qr) => {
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
  console.log('Authenticated with WhatsApp.');
});

client.on('auth_failure', (msg) => {
  console.error('Auth failure:', msg);
  process.exit(1);
});

client.on('ready', () => {
  console.log(`Bot ready. Monitoring chats: ${[...monitoredChats].join(', ')}. replyOncePerDay=${replyOncePerDay}.`);
});

client.on('disconnected', (reason) => {
  console.error('Disconnected:', reason);
  process.exit(1);
});

let inFlight = false;

async function handleCandidate(message, { viaSelf }) {
  // In whatsapp-web.js, message.from is always the chat's WID (chat partner's @c.us, or your own @c.us for self-chat)
  // regardless of direction. message.to for self-chat is sometimes a @lid (Linked ID), so don't rely on it.
  const chatId = message.from;
  if (!monitoredChats.has(chatId)) return;
  if (message.fromMe && !viaSelf) return;

  // Self-loop guard: skip the bot's own reply echoes. Previously the once-per-day guard caught this,
  // but self-chat now bypasses once-per-day so we need explicit protection.
  if (message.fromMe && (message.body || '').trim() === config.replyMessage.trim()) {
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

  if (inFlight) return;
  inFlight = true;
  try {
    if (!(await isGoodMorningMessage(message.body))) return;

    if (applyOnceGuard) {
      if (hasRepliedToday(chatId, today)) {
        console.log(`[${today}] Race: already replied in ${chatId} today; skipping.`);
        return;
      }
      recordReply(chatId, today);
    }

    if (viaSelf) {
      const chat = await client.getChatById(chatId);
      await chat.sendMessage(config.replyMessage);
    } else {
      await message.reply(config.replyMessage);
    }
    console.log(`[${new Date().toISOString()}] Replied "${config.replyMessage}" to ${chatId}.`);
  } catch (err) {
    console.error('Failed to reply:', err);
  } finally {
    inFlight = false;
  }
}

client.on('message', (message) => handleCandidate(message, { viaSelf: false }));

// For self-testing: listen to outgoing messages but ONLY in the user's self-chat.
// Filter by message.from (chat ID); self-chat's `from` is user's own @c.us, dad-chat's `from` is dad's @c.us.
// This correctly excludes messages the user sends TO dad (message.from would be dadChatId, not testChatId).
if (testChatId) {
  client.on('message_create', (message) => {
    if (!message.fromMe) return;
    if (message.from !== testChatId) return;
    handleCandidate(message, { viaSelf: true });
  });
}

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down.');
  try { await client.destroy(); } catch {}
  process.exit(0);
});

client.initialize();
