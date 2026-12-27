// Phone alert through ntfy (https://docs.ntfy.sh/publish/) for when WhatsApp unlinks the bot.
const REMIND_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;

function createUnlinkAlert({ topic, loadAlertAt, saveAlertAt, fetchImpl = fetch, now = Date.now }) {
  if (!topic) return { unlinked: async () => {}, linked: () => {} };

  // Kept in memory too, so a failing save cannot cause an alert on every QR code.
  let alertAt;
  let failedAt;
  let sending;
  let links = 0; // lets a send that is still running notice that linked() was called

  // Log codes and names only: error messages can contain the URL, and so the topic.
  try {
    alertAt = loadAlertAt();
  } catch (error) {
    console.error(`Unlink alert time not loaded (${error?.code || error?.name}).`);
  }

  function remember(ms) {
    alertAt = ms;
    try {
      saveAlertAt(ms);
    } catch (error) {
      console.error(`Unlink alert time not saved (${error?.code || error?.name}).`);
    }
  }

  async function send() {
    const linksBefore = links;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let failure;
    try {
      const response = await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: { Title: 'Dad bot needs relinking', Priority: 'high' },
        body: 'WhatsApp unlinked the bot. Scan a new QR code: WhatsApp > Settings > Linked Devices.',
        signal: controller.signal,
      });
      if (!response.ok) failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = error?.cause?.code || error?.name || 'unknown error';
    } finally {
      clearTimeout(timer);
    }

    if (failure) console.error(`Unlink alert failed (${failure}).`);
    else console.log('Unlink alert sent.');
    if (links !== linksBefore) return;
    if (failure) failedAt = now();
    else remember(now());
  }

  return {
    async unlinked() {
      if (sending) return sending;
      if (failedAt !== undefined && now() - failedAt < RETRY_MS) return;
      if (alertAt !== undefined && now() - alertAt < REMIND_MS) return;
      sending = send().finally(() => { sending = undefined; });
      return sending;
    },

    linked() {
      links += 1;
      failedAt = undefined;
      if (alertAt !== undefined) remember(undefined);
    },
  };
}

module.exports = { createUnlinkAlert };
