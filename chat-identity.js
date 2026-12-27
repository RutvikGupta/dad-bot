const { setTimeout: sleep } = require('timers/promises');
const { withTimeout } = require('./greeting-classifier');

// WhatsApp addresses private chats by a private "<digits>@lid" ID, while the config and state.json
// use the phone-number "<number>@c.us" ID.
const LOOKUP_TIMEOUT_MS = Number(process.env.LOOKUP_TIMEOUT_MS || 5000);
const LOOKUP_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const phoneIds = new Map();

// The chat's ID as WhatsApp gave it, whichever direction the message went.
function rawChatId(message) {
  const remote = message.id?.remote || (message.fromMe ? message.to : message.from);
  return remote?._serialized || remote;
}

// Resolves to the chat's <number>@c.us ID, or the raw ID for a chat that has none.
// Resolves to null when the lookup keeps failing, so that nothing matches it.
async function resolveChatId(client, message) {
  const rawId = rawChatId(message);
  if (!rawId.endsWith('@lid')) return rawId;
  if (phoneIds.has(rawId)) return phoneIds.get(rawId);

  for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt++) {
    try {
      const [contact] = await withTimeout(client.getContactLidAndPhone([rawId]), LOOKUP_TIMEOUT_MS, 'Contact lookup');
      if (!contact?.pn) return rawId;
      phoneIds.set(rawId, contact.pn);
      return contact.pn;
    } catch {
      if (attempt < LOOKUP_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }
  }
  // No error details here: they can contain the chat's ID.
  console.warn(`Could not look up a chat's phone number after ${LOOKUP_ATTEMPTS} attempts; not replying to that message.`);
  return null;
}

module.exports = { rawChatId, resolveChatId };
