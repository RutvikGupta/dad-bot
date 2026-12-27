# Dad Bot

A tiny WhatsApp bot that auto-replies **"Good Morning Papa"** to my dad's morning greetings, motivational quotes, blessings, and uplifting text messages — in any language — so he never feels left on read.

Runs on a free GCP VM, classifies messages with Gemini (falls back to regex if Gemini is down), and stays within WhatsApp's "Linked Devices" flow so my phone can be offline.

## Stack

- **Node.js 20** + [`whatsapp-web.js`](https://github.com/pedroslopez/whatsapp-web.js) (drives headless Chrome to WhatsApp Web)
- **Google Chrome stable** (not Ubuntu's snap chromium — it's slow and buggy with Puppeteer)
- **Gemini Helium, Gemini 4 Hydrogen, then Gemini 3.5 Flash-Lite** via [`@google/genai`](https://www.npmjs.com/package/@google/genai) for text intent classification, falling through a chain of models when one is overloaded; Unicode-aware regex as last resort
- **systemd** for auto-restart, live WhatsApp health checks, daily restart, and cgroup memory caps (`MemoryMax=800M`)
- **GCP e2-micro** (Always Free, Ubuntu 22.04) — $0/month

## Features

- Catches any greeting form: `good morning`, `gooood morning`, `gm`, `subh prabhat`, `सुप्रभात`, `☀️`, `morning!`, etc.
- Recognizes standalone inspirational quotes and positive wishes as implicit morning greetings; ignores ordinary requests, news, and bedtime greetings
- Text only: does not read quote images
- One reply per day per chat (timezone-aware)
- Self-testing mode: bot can also monitor your own self-chat for testing without affecting dad's chat
- Self-loop guard prevents the bot from replying to its own reply
- Graceful degradation: model overloaded or rate-limited → next model in the chain → regex keeps the bot alive

## Quick start (local)

```bash
cp config.example.json config.json     # fill in dadNumber, replyMessage, geminiApiKey
npm install
npm start                                # scan QR on first run to link WhatsApp
```

## Deploying

See **[HANDOFF.md](./HANDOFF.md)** for the full setup walkthrough: GCP VM creation, SSH keys, systemd unit, memory tuning, WhatsApp session migration, and a case-study of every bug hit along the way (apt lock collisions, Chrome profile singletons, Puppeteer `--single-process` crashes, WhatsApp's LID vs @c.us chat ID quirk).

## Config

```jsonc
{
  "dadNumber": "15551234567",           // full international, digits only
  "testNumber": "15557654321",          // optional, your own for self-testing
  "replyMessage": "Good Morning Papa",
  "timezone": "Asia/Kolkata",           // IANA tz for "today" rollover
  "replyOncePerDay": true,
  "geminiApiKey": "AIza...",            // omit to force regex-only
  "geminiModel": "gemini-3.5-flash-lite", // optional: model(s) to try first; the default chain stays as fallback
  "ntfyTopic": ""                       // optional: ntfy.sh topic for a phone alert when WhatsApp unlinks the bot
}
```

For `ntfyTopic`, pick a long random name: anyone who knows it can read the alerts.

## Caveats

- `whatsapp-web.js` drives WhatsApp Web, which technically violates WhatsApp's ToS. Risk on a light personal-use bot that replies ≤1 time per day is low but non-zero.
- Don't link a business-critical WhatsApp number.
- The e2-micro VM has 1 GB RAM — 2 GB swapfile + systemd memory caps handle Chromium's footprint, but there's not much headroom.

## License

Personal project. Use as inspiration, not as a drop-in dependency for your production WhatsApp.
