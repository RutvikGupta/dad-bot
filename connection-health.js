const { withTimeout } = require('./greeting-classifier');

async function checkConnection(client, timeoutMs = 15000) {
  const state = await withTimeout(client.getState(), timeoutMs, 'WhatsApp health check');
  if (state !== 'CONNECTED') throw new Error(`WhatsApp state is ${state}`);
}

module.exports = { checkConnection };
