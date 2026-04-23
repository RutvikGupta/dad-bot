# WhatsApp Good Morning Bot

A personal WhatsApp bot that auto-replies **"Good Morning Papa"** when my dad sends a "good morning" message — in any language, any form. Built as a gift for him that doesn't require him to change anything about how he already texts.

> This README doubles as a handoff document. Future agents or collaborators picking up this project can read top-to-bottom and understand the full system, the decisions made, and the operational context.

---

## What it does

- **Watches my WhatsApp** for incoming messages from dad's number
- **Classifies each message** with Gemini to detect "good morning" intent (any language, spelling, emoji)
- **Replies once per day** with "Good Morning Papa" — even if dad sends 5 good-mornings in a row, he gets exactly one reply
- **Never requires anything from dad** — he sends WhatsApp messages like he always has; the bot handles the rest invisibly

## Live conversation flow

```
Dad:  ☀️
Bot:  (Gemini → YES, replies) → "Good Morning Papa"

Dad:  shubh prabhat beta
Bot:  (already replied today → skips)

[next day]
Dad:  goood morning!
Bot:  (fresh day → replies) → "Good Morning Papa"
```

---

## Stack

| Layer | Choice | Why |
|---|---|---|
| **Runtime** | Node.js 20 LTS | Matches the whatsapp-web.js client's supported range |
| **WhatsApp client** | [`whatsapp-web.js`](https://github.com/pedroslopez/whatsapp-web.js) | Most mature unofficial JS client; uses real Chromium to drive WhatsApp Web protocol |
| **Browser** | Google Chrome stable (apt package) | Replaced Ubuntu's `chromium-browser` (a slow snap); `google-chrome-stable` installs fast and plays nice with Puppeteer |
| **Intent classification** | Gemini 2.5 Flash Lite ([@google/genai](https://www.npmjs.com/package/@google/genai)) | Cheap (~$0.0001/message), fast (~400ms), handles Hindi transliterated variants, emojis, elongated forms |
| **Fallback classifier** | Hand-tuned regex (Unicode-aware) | Fires when Gemini errors (429, 503, network) — bot keeps working |
| **Process manager** | systemd | Auto-restart on crash, boot-persistence, cgroup memory limits |
| **Host** | GCP e2-micro (Always Free, us-central1-a) | 1 vCPU shared, 1 GB RAM, 30 GB disk, $0/mo forever |
| **OS** | Ubuntu 22.04 LTS | Google's default image, widely documented, good Chrome support |
| **Linked auth** | WhatsApp Linked Devices (QR scan once, session persisted) | My phone can be offline; bot stays logged in |
| **Supervision** | 2 GB swapfile + cgroup `MemoryMax=900M` | Chrome + Node stays comfortably under the free-tier 1 GB RAM |

**Total monthly cost:** **$0.** Always Free compute + ~30 Gemini calls/month well under the free quota.

---

## Architecture

```
                        WhatsApp servers
                              │
                              ▼
                    ┌──────────────────┐
                    │ Google Chrome    │  ← headless, driven by Puppeteer
                    │ /usr/bin/google- │
                    │ chrome-stable    │
                    └──────────────────┘
                              │
                   whatsapp-web.js protocol
                              │
                              ▼
┌─────────────────────────────────────────────────────────┐
│                   bot.js (Node 20)                      │
│                                                         │
│  ┌─────────────────────────────────────────────────┐    │
│  │  Event listeners                                │    │
│  │   • `message`        → dad's incoming messages  │    │
│  │   • `message_create` → my self-chat (testing)   │    │
│  └─────────────────────────────────────────────────┘    │
│                        │                                │
│                        ▼                                │
│  ┌─────────────────────────────────────────────────┐    │
│  │  handleCandidate(message, { viaSelf })          │    │
│  │                                                 │    │
│  │  1. Check chatId ∈ monitoredChats               │    │
│  │  2. Skip echo of bot's own reply                │    │
│  │  3. Check per-chat once-per-day (bypass test)   │    │
│  │  4. Classify via isGoodMorningMessage()         │    │
│  │  5. Reply + record state                        │    │
│  └─────────────────────────────────────────────────┘    │
│                        │                                │
│                        ▼                                │
│  ┌────────────────────┐    ┌────────────────────────┐   │
│  │  Gemini 2.5 Flash  │ OR │  Regex fallback        │   │
│  │  Lite (@google/    │    │  /\b(?:g(?:o{2,}d|ud)? │   │
│  │  genai)            │    │  \s*mornin…             │   │
│  └────────────────────┘    └────────────────────────┘   │
│                                                         │
│                                                         │
│  Persistent state: .wwebjs_auth/  (WhatsApp session)    │
│                    state.json     (per-chat last reply) │
└─────────────────────────────────────────────────────────┘
                              │
                              ▼
                 systemd (whatsapp-bot.service)
                   • Auto-restart on crash
                   • MemoryMax=900M, MemoryHigh=700M
                   • 2 GB swap backing
                              │
                              ▼
                     Ubuntu 22.04 on GCP e2-micro
                         <VM_PUBLIC_IP>
```

---

## Features

### Intent classification (Gemini-primary, regex-fallback)

Each incoming message is sent to Gemini with this prompt:

```
Classify this WhatsApp message. Answer with exactly one word: YES if the
message is a "good morning" greeting (in any language — English like
"good morning", "gooood morning", "gm", "morning"; Hindi transliterated
like "subh prabhat", "suprabhat"; Hindi in Devanagari like "सुप्रभात";
or sunrise/sun emojis used as a morning greeting). Answer NO otherwise.
Reply with only YES or NO, nothing else.

Message: <body>
```

`maxOutputTokens=4, temperature=0`. Runs in ~300–500ms. If Gemini returns a 429 (free-tier RPM hit), 503 (transient overload), or any network/SDK error, the code falls back to a tuned regex that covers the common forms so the bot never goes silent.

### Once-per-day, per-chat

State is persisted as:

```json
{
  "lastReplyByChat": {
    "<DAD_NUMBER>@c.us": "2026-04-23"
  }
}
```

Dad's chat is capped at one reply per day (in his timezone, `Asia/Kolkata`). My own self-chat bypasses the cap — I can test the bot repeatedly by sending variations to myself without tripping the production rate limit.

### Self-testing

My own number is set as `testNumber` in config. The bot listens to `message_create` events for outgoing messages whose `from` (chat identifier) equals my self-chat. I send "good morning" variations in WhatsApp's "Message Yourself" chat and the bot replies in that same chat — no risk of accidentally triggering dad's chat.

### Memory safety

```
MemoryHigh=700M    # soft throttle — kernel reclaims aggressively
MemoryMax=900M     # hard cap — cgroup OOM-kills the service
MemorySwapMax=1G   # cap swap so runaway doesn't thrash disk
OOMPolicy=kill     # on cgroup OOM, kill & let systemd restart
StartLimitBurst=5  # stop restarting after 5 failures in 5min
                   #   (protects WhatsApp auth from hammering)
```

Steady state is ~550 MB, so there's ~350 MB headroom before the soft throttle kicks in and ~550 MB before kill.

### Self-loop prevention

When the bot replies "Good Morning Papa" in a self-chat, that outgoing message fires another `message_create` event — classifying its own reply as YES would create an infinite loop. Guarded by a body-match filter: any `fromMe=true` message whose body equals `config.replyMessage` is dropped at the top of `handleCandidate`.

---

## Deployment journey (case study)

This was built iteratively in one ~3-hour Claude Code session. The path tells a better story than the polished final state.

### 1. Starting point: local-only

First cut: Node + `whatsapp-web.js` running on my MacBook. QR scan to link, tuned regex matches "good morning" variants, self-test via WhatsApp's "Message Yourself" feature. Confirmed end-to-end: I text myself "good morning" → bot replies "Good Morning Papa" → second "good morning" within the same day gets skipped. ✅

Problem: my laptop sleeps. Need to deploy.

### 2. Deploy target: evaluated 10+ free hosting options

Researched current (2026) options against the workload constraints:
- 24/7 always-on (not request-driven)
- Needs headless Chrome (~500 MB–1 GB RAM)
- Persistent storage for WhatsApp session
- Long-lived WebSocket connection (must not sleep on idle)

Findings (in `/Users/rutvik/diseaseTools/tmp/free-hosting-research.md`):
- Render/Koyeb/Zeabur/Glitch — sleep on idle (dealbreaker)
- Fly.io, Railway — removed free tiers
- Deta Space, Okteto — shut down
- Back4App Containers — 256 MB RAM (too small)
- AWS — 12-month bomb, not Always Free
- **Oracle Cloud Always Free (ARM A1.Flex)** — best free option (24 GB RAM, 200 GB disk)
- **GCP e2-micro (Always Free)** — runner-up (1 GB RAM, tight but workable)

Picked GCP e2-micro. Marginal on memory but Google-native auth, simpler signup, and I already had a personal GCP account.

### 3. First deploy attempt: Fathom work project → blocked by IAM

Attempted `<WORK_GCP_PROJECT>`. IAM correctly denied `compute.networks.create` and `compute.instances.create`. This was the right outcome — work infra shouldn't run personal scripts. Switched to personal GCP account (`<GCP_PROJECT>`).

### 4. VM provisioning

```bash
gcloud compute instances create whatsapp-bot \
  --zone=us-central1-a \
  --machine-type=e2-micro \
  --image-family=ubuntu-2204-lts \
  --image-project=ubuntu-os-cloud \
  --boot-disk-size=30GB \
  --metadata=enable-oslogin=FALSE,ssh-keys=rutvik:$(cat ~/.ssh/whatsapp_bot_oracle.pub)
```

30 GB standard persistent disk is the Always-Free ceiling. ed25519 SSH key injected via instance metadata.

### 5. First setup attempt: apt collision

Tried `apt-get install chromium-browser`. On Ubuntu 22.04, `chromium-browser` is a transitional package that silently installs a **snap**. Snap installs are slow (~5 min) and Puppeteer has compatibility issues with snap-confined Chrome. Worse: a concurrent apt transaction from a prior session attempt held the dpkg lock, so the new install couldn't acquire it.

**Fix:** killed the hung apt process, ran `dpkg --configure -a` to recover state, then rewrote the setup to use **Google Chrome stable** via Google's apt repo:

```bash
wget -qO- https://dl.google.com/linux/linux_signing_key.pub | \
  sudo gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] \
  http://dl.google.com/linux/chrome/deb/ stable main" | \
  sudo tee /etc/apt/sources.list.d/google-chrome.list
sudo apt-get install -y google-chrome-stable
```

Fast (~30 s), well-behaved, no snap.

### 6. Chrome profile lock issue

Tarred the `.wwebjs_auth/` session from Mac → uploaded to VM → systemd started bot → Chrome errored:

> The profile appears to be in use by another Google Chrome process (74231) on another computer (rutviks-MacBook-Pro).

Chrome's profile directory contains hostname-specific lock files (`SingletonLock`, `SingletonSocket`, `SingletonCookie`) as symlinks to a socket on the originating machine. The tarball carried these across. **Fix:** `find /opt/whatsapp-bot/.wwebjs_auth -name 'Singleton*' -delete` after extract, then restart.

### 7. Puppeteer `--single-process` incompatibility

To save RAM on e2-micro, I'd initially set `LOW_MEMORY=1` which added `--single-process --no-zygote` to Chrome's args. Bot crashed with `Error: Requesting main frame too early!` — a known puppeteer bug with `--single-process`. **Fix:** dropped the flag. 2 GB swapfile compensates for the slightly higher RAM ceiling. Steady state is ~550 MB, well under the 900 MB cap.

### 8. LID (Linked ID) bug for self-chat

Added self-testing support: bot should monitor my own number so I can test by sending messages in WhatsApp's "Message Yourself" chat. Initial filter: `if (message.to !== testChatId) return;`. Didn't fire.

Debug logging revealed:
```
[dbg message_create] from=<YOUR_NUMBER>@c.us to=<LID_ID>@lid fromMe=true
```

WhatsApp's "Message Yourself" chat uses a **Linked ID** (`@lid`) format for `message.to`, not the `@c.us` format. The `from` field is still `@c.us` (the user's number). **Fix:** filter by `message.from` instead of `message.to` — `from` is the chat's WID (WhatsApp ID) regardless of direction.

```javascript
client.on('message_create', (message) => {
  if (!message.fromMe) return;
  if (message.from !== testChatId) return;  // ← chat-based filter, direction-agnostic
  handleCandidate(message, { viaSelf: true });
});
```

### 9. Gemini integration

Switched from regex-only to Gemini-primary with regex fallback. Tested the API against 30 sample strings (tmp `test-gemini-classifier.js`). Discovered the free-tier cap (10 RPM for `gemini-2.5-flash-lite`) but for a bot that processes 1–5 messages/day it's effectively unlimited.

---

## File layout

```
~/whatsapp-goodmorning-bot/
├── bot.js                          # main bot logic (~220 lines)
├── package.json                    # deps: whatsapp-web.js, @google/genai, qrcode-terminal, qrcode
├── package-lock.json
├── config.json                     # dadNumber, testNumber, replyMessage, tz, geminiApiKey (gitignored)
├── config.example.json             # template with placeholders
├── state.json                      # { lastReplyByChat: { "<chatId>": "YYYY-MM-DD" } }
├── .wwebjs_auth/                   # WhatsApp session (gitignored)
├── .gitignore
├── README.md                       # (this file)
├── test-gemini-classifier.js       # standalone Gemini accuracy harness
├── qr.png                          # auto-generated on first link
├── Dockerfile                      # (unused in final deploy; kept for portability)
├── docker-compose.yml              # (unused; alternate local-run path)
├── fly.toml                        # (vestigial; we chose GCP, not Fly)
└── deploy/
    ├── setup-vm.sh                 # idempotent VM bootstrap (apt, chrome, node, swap, user)
    ├── whatsapp-bot.service        # systemd unit with memory caps
    └── keepalive.sh                # (Oracle-only; unused on GCP)
```

### Key code sections in `bot.js`

| Concern | Location |
|---|---|
| Config + chat ID setup | lines 1–30 |
| Regex fallback pattern | line 30 |
| Gemini client init + `isGoodMorningMessage()` | lines 32–80 |
| State persistence + per-chat helpers | lines 82–110 |
| Puppeteer launch | lines 124–140 |
| `handleCandidate()` — the core handler | lines 178–230 |
| Event wiring (`message`, `message_create`) | lines 245–260 |

---

## Operations

### SSH to the VM

```bash
ssh -i ~/.ssh/whatsapp_bot_oracle rutvik@<VM_PUBLIC_IP>
# or
gcloud compute ssh whatsapp-bot --zone=us-central1-a --project=<GCP_PROJECT>
```

### Check status

```bash
sudo systemctl status whatsapp-bot
sudo journalctl -u whatsapp-bot -f      # tail live logs
sudo journalctl -u whatsapp-bot -n 50   # last 50 lines
```

### Restart

```bash
sudo systemctl restart whatsapp-bot
```

### Update bot code

```bash
# Locally:
vim ~/whatsapp-goodmorning-bot/bot.js

# Upload + restart:
scp -i ~/.ssh/whatsapp_bot_oracle ~/whatsapp-goodmorning-bot/bot.js \
  rutvik@<VM_PUBLIC_IP>:/tmp/bot.js
ssh -i ~/.ssh/whatsapp_bot_oracle rutvik@<VM_PUBLIC_IP> \
  'sudo mv /tmp/bot.js /opt/whatsapp-bot/bot.js && \
   sudo chown botuser:botuser /opt/whatsapp-bot/bot.js && \
   sudo systemctl restart whatsapp-bot'
```

### Update config (dad's number, reply message, API key)

```bash
ssh -i ~/.ssh/whatsapp_bot_oracle rutvik@<VM_PUBLIC_IP>
sudo -u botuser nano /opt/whatsapp-bot/config.json
sudo systemctl restart whatsapp-bot
```

### Reset once-per-day (force re-arm)

```bash
# On the VM:
sudo -u botuser bash -c 'echo "{}" > /opt/whatsapp-bot/state.json'
```

### Re-link WhatsApp (if session dies)

```bash
# Stop bot
sudo systemctl stop whatsapp-bot

# Clear session
sudo rm -rf /opt/whatsapp-bot/.wwebjs_auth

# Start bot interactively (not via systemd) to see QR
sudo -u botuser bash -c 'cd /opt/whatsapp-bot && node bot.js'
# Scan QR from phone
# Ctrl-C

# Restart under systemd
sudo systemctl start whatsapp-bot
```

### Monitor memory

```bash
sudo systemctl status whatsapp-bot | grep Memory
# Should show: Memory: ~550M (high: 700.0M max: 900.0M swap max: 1.0G available: ~150M)

sudo cat /sys/fs/cgroup/system.slice/whatsapp-bot.service/memory.current
```

---

## Config reference

`config.json`:

```json
{
  "dadNumber": "<DAD_NUMBER>",          // full intl, digits only
  "testNumber": "<YOUR_NUMBER>",          // my own for self-testing (optional)
  "replyMessage": "Good Morning Papa",
  "timezone": "Asia/Kolkata",           // IANA tz for date rollover
  "replyOncePerDay": true,              // applies to non-test chats only
  "geminiApiKey": "...",                // omit to force regex-only
  "geminiModel": "gemini-2.5-flash-lite",
  "triggerPattern": null                // optional regex override
}
```

---

## What the regex fallback matches

```regex
\b(?:g(?:o{2,}d|ud)?\s*mornin['’g]?
    |g['’]mornin['’g]?
    |gm
    |mornin['’g]?
    |subh\s*prabh?at
    |shubh\s*prabh?at
    |suprabh?at(?:am)?
  )\b
  |[☀🌅🌄🌞🌻]
  |सुप्रभात|शुभ\s*प्रभात
```

Covers:
- English: `good morning`, `gooood morning`, `goodmorning`, `gud morning`, `gm`, `morning`, `mornin`, `mornin'`, `g'morning`
- Hindi transliterated: `subh prabhat`, `shubh prabhat`, `suprabhat`, `suprabhatam`
- Hindi Devanagari: `सुप्रभात`, `शुभ प्रभात`
- Emojis: ☀️ 🌅 🌄 🌞 🌻

Accepted false positives (bounded by once-per-day cap): `tomorrow morning let's meet`, `god morning`.

---

## Risks and caveats

- **WhatsApp ToS.** `whatsapp-web.js` drives WhatsApp Web, which technically violates WhatsApp's Terms of Service. Risk on a light personal-use bot that replies ≤1 time per day is low but non-zero. Don't link a business-critical WhatsApp number.
- **Linked Devices session expiry.** If I don't use WhatsApp on my phone for ~30 days, WhatsApp auto-unlinks all devices. Bot will need re-linking via QR.
- **Gemini free-tier quota.** 10 RPM / 1500 per day for `gemini-2.5-flash-lite`. Well beyond what dad's messages will ever consume, but documented for future me.
- **e2-micro memory headroom is tight.** 550 MB steady + 350 MB headroom. Any chromium leak could OOM-kill. Systemd + 15s restart delay + 5-burst cap handle this gracefully.
- **Billing lock-in.** Always Free stays free as long as you stay within quotas. One accidental VM spin-up in a non-free region would start billing. The bot is configured to stay in us-central1-a which is always-free-eligible.

---

## For future agents picking up this project

If you're an AI agent asked to make changes here:

1. **Start by reading `bot.js` end-to-end.** It's ~220 lines and self-contained.
2. **The bot is running on a remote VM.** Local changes only reach it via the scp + restart flow documented above. Don't assume `npm start` locally affects production.
3. **Config contains a secret** (`geminiApiKey`). Don't commit it, don't log it, don't share it in Slack messages. Config file is `chmod 600` on the VM.
4. **Session data lives in `.wwebjs_auth/`.** Don't delete unless you intend to re-link WhatsApp. The session is tied to a single WhatsApp account; a second bot instance using the same session will be kicked out.
5. **Test in self-chat first.** The bot monitors both dad's chat (production) and my self-chat (test mode, no once-per-day cap). Self-chat is for verifying behavior. Dad's chat is real.
6. **Memory is the main constraint.** 900 MB hard cap. If you add a feature, benchmark memory before deploying.
7. **Date handling is timezone-sensitive.** Dad is in India, I'm in Toronto. The once-per-day boundary is Asia/Kolkata midnight (dad's day), not mine.
8. **Fallback matters.** When Gemini fails (rate limit, network, 503), the regex takes over. Don't break that path by accident.

---

## Possible future enhancements

- Multi-recipient support: loop over multiple family members with per-person reply messages
- Weekly digest: summarize which family members sent good-mornings each week
- Reply variations: pick from a set of responses so it doesn't feel robotic
- Time-aware replies: "Good night, Papa" if they text at night their time
- Voice note support: Gemini can classify audio too
- Web dashboard: small Next.js page to see today's exchanges
- Kill-switch: a WhatsApp command only I can send to pause/resume the bot

---

## License

Personal project — no license. Don't redeploy this verbatim on your own WhatsApp account without reading the ToS caveat above.

---

*Built in one session with Claude Code. Full session log and development conversation available on request.*
