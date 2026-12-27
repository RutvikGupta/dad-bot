# WhatsApp Good Morning Bot

A personal WhatsApp bot that auto-replies **"Good Morning Papa"** when my dad sends a "good morning" message — in any language, any form. Built as a gift for him that doesn't require him to change anything about how he already texts.

> This README doubles as a handoff document. Future agents or collaborators picking up this project can read top-to-bottom and understand the full system, the decisions made, and the operational context.

---

## Latest iteration — December 27, 2026

**Symptom:** no replies after December 15.

**Root cause:** WhatsApp ended the linked-device session at 11:45 UTC on December 15 (health check state `OPENING`, then a QR code on the next clean start). The logs do not show why. The code and the model chain were fine: that morning's greeting was answered. Only a new QR scan fixes this.

**Second fault, now fixed:** while waiting for a scan, the bot restarted every 4 minutes. The `ready` deadline kept running, and the missing heartbeat would also have triggered the watchdog. A scan made late in that window could be killed halfway.

- A QR code now stops the `ready` deadline and refreshes the heartbeat, so the bot waits for the scan. If new codes stop coming, the watchdog still restarts it after 5 minutes.
- After the scan, the full 4-minute deadline starts again, so a stalled load still restarts.
- `test-reliability.js` runs the real `bot.js` against a fake client for these cases.

**Third fault, now fixed:** about 5 minutes after the relink, WhatsApp began addressing chats by `@lid` IDs. The bot matched only `@c.us`, so dad's next greeting was dropped with no log line. The self-chat test had passed before the switch.

- `chat-identity.js` now resolves the chat to its phone-number ID.
- The old check used the sender, so messages the owner sent to other people could be taken for the self-chat test and classified. It now checks the chat.

**New model order, strongest first (owner's choice):** Helium → 4 Hydrogen → 3.5 Flash-Lite → regex. They answered 5, 4 and 11 of 11 hard cases, all correctly; the rest were "high demand" errors. A busy model costs at most 15 s, and dad's reply waits 2–15 min anyway.

**Startup hang, fixed by an upgrade:** `whatsapp-web.js` 1.34.7 signed in but never reached `ready` on two starts in a row. If the page reloads or finishes syncing before the client listens, it waits forever. **1.34.8** checks for that; the next start was ready in 45 s. The VM also swaps heavily while Chrome loads, and reading its 2.9 GB journal at that moment makes it worse: watch the age of `.heartbeat` instead.

**Chrome replaced by Baileys (owner's choice):** production now runs with `"whatsappClient": "baileys"` in `config.json`. Chrome used most of the 1 GB VM and was behind most of the startup failures below.

| On the VM | Chrome | Baileys 7.3.1 |
| --- | --- | --- |
| Memory after start | about 400 MB | 56 to 91 MB |
| Ready after a restart | 45 s or more | 2 s |

- `whatsapp-baileys.js` gives `bot.js` the same events and calls as `whatsapp-web.js`, so the greeting rules did not change. It reconnects by itself after short drops. If the link stays down, `bot.js` restarts after two failed health checks (about 2 minutes), which also drops a reply still waiting for its delay.
- Its session is `.wwebjs_auth/baileys/`. The Chrome session next to it is untouched.
- **One process per session.** Two bots on the same session keep disconnecting each other.
- `deploy/whatsapp-bot-next.service` runs a version beside the live one with `DRY_RUN=1` and its own session: it logs what it would send and sends nothing.
- **To go back to Chrome:** set `whatsappClient` to `webjs` and restart. Chrome's own linked session must still be valid, otherwise it shows a QR code.

**Known gap, now closed:** the bot sat unlinked for 12 days because nobody was told. With `ntfyTopic` set, it sends one phone alert and a daily reminder.

**To relink:** open `/opt/whatsapp-bot/qr.png` (it is replaced about every 20 seconds) and scan it in WhatsApp → Settings → Linked Devices. Backup: `/opt/whatsapp-bot-backup-20261227/` (root-only).

**After any relink:** test with a message that arrives after the bot's first restart, not only right after the scan.

## Previous iteration — September 23, 2026

**Symptom:** dad's daily quotes went unanswered on September 22 and 23. It looked like the prompt didn't recognize the new style: bilingual English/Hindi Bhagavad Gita verses ending in "Jai Shri Krishna".

**Root cause: model overload, not the prompt.** Logs showed `Gemini classify timed out after 10000ms` on 4 of 5 mornings (September 19, 21, 22, 23), so the bot fell back to the explicit-greeting regex. September 19 and 21 were still answered, but only because dad appended "Gooood Morning". The September 22 and 23 messages ended in "Jai Shri Krishna" and got no reply. Probes from the VM: `gemini-3.1-flash-lite` returned `503 "This model is currently experiencing high demand"` on most calls and took 8–34 s when it did answer. `gemini-3.5-flash` returned 503 on every call. The network was fine (TLS handshake in ~0.1 s). Every model that did respond classified synthetic look-alikes of the quotes as YES with the old prompt.

**Fix:**

- **Model fallback chain** (`DEFAULT_MODELS` in `greeting-classifier.js`): `gemma-4-26b-a4b-it` → `gemini-2.5-flash-lite` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → regex. Each attempt is bounded by 15 s (`GEMINI_TIMEOUT_MS`). A 503/429, timeout, or malformed answer moves on to the next model. Logs name the model that answered (`[gemini <model>]`) and each failed attempt.
- **Gemma 4 needs `thinkingLevel: 'minimal'`.** By default it thinks and uses up the 64-token budget before answering, which shows up as an "invalid classification". It rejects `thinkingBudget`. Minimal thinking applies to `gemini-3*` and `gemma-4*` models.
- **Free-tier quotas are per model and tiny.** `gemini-2.5-flash-lite` allows 10 requests/min and **20/day**, and quota resets at midnight Pacific (~07:00 UTC), which is *after* dad's morning. One run of the live suite against it uses up the day. Gemma 4 handled 53 requests at ~24/min with no 429s. Run the live suite against Gemma (the default). Only test a Gemini model when needed, and not just before dad's morning.
- **Model config:** `config.geminiModel` / `GEMINI_MODEL` accept one model, a comma-separated list, or an array. These are tried first, and the defaults are always appended. The production config no longer sets `geminiModel`.
- **Messages are queued, not dropped.** The old in-flight lock silently discarded any message that arrived during a classification. With fallbacks, a classification can take tens of seconds, so messages are now handled one at a time in order.
- **Morning-aware regex fallback:** between 04:00 and 12:00 in the configured timezone, it also accepts a quoted passage (≥20 chars) or a devotional sign-off: Jai Shri Krishna/Ram or Radhe Radhe, in Latin, Devanagari, or Gujarati script. Explicit greetings still match at any hour.
- **Prompt:** added a bullet for scripture and spiritual teachings (Gita verses, sayings of saints, bilingual text with verse references and devotional sign-offs), plus two examples. One of them is a sign-off followed by an ordinary request, which is NO.

**Validation (September 23):** offline `npm test` **11/11** on the VM, including the new fallback-chain and morning-regex tests and the watchdog scenarios. Live suite with the updated prompt: **53/53** on `gemma-4-26b-a4b-it`. The six new cases are synthetic Gita/quote forwards and sign-off-plus-request negatives. Real chat messages were read in the VM logs for diagnosis only and were not sent to Gemini again. After deployment the bot reached `ready` in 68 s with zero restarts and a fresh heartbeat. No outbound WhatsApp test messages were sent. Backup: `/opt/whatsapp-bot-backup-20260923/` (root-only).

**Recommendation:** enabling billing on the Gemini API key's project would remove the 20/day caps and get priority during "high demand" spikes. At 1–5 calls/day the cost is negligible. This is the owner's decision.

## Earlier iteration — September 18, 2026

**Incident:** `whatsapp-web.js` 1.34.6 authenticated but never emitted `ready` after the September 14 daily restart. The four-minute startup deadline correctly restarted the process, but restarting the same incompatible client could not repair it. The VM had adequate memory and disk; this was not the earlier OOM incident. Logs showed the last successful reply on September 14.

**Recovery:** upgraded and pinned the official `whatsapp-web.js` **1.34.7** release, which includes startup/injection fixes. The existing WhatsApp session was preserved. After the upgrade the client reached `ready` with zero automatic restarts. See [upstream release notes](https://github.com/wwebjs/whatsapp-web.js/releases/tag/v1.34.7).

**Reliability changes:**

- The heartbeat is now refreshed only after a bounded, live `client.getState()` probe returns `CONNECTED`. Two consecutive failed probes restart the process; a frozen browser probe times out after 15 seconds. A past `ready` event is no longer sufficient evidence of health.
- The watchdog also recovers a missing heartbeat after startup grace. It respects the current process's five-minute startup grace and does not race systemd while an automatic restart is in progress.
- Startup logs include the client version, loading progress, and phase on timeout. Initialization errors are explicitly logged before exiting.
- Self-chat replies call `client.sendMessage` directly, avoiding a chat-serialization lookup that failed against the current WhatsApp web app while reading history.
- WhatsApp HTML caching is disabled so reconnects load the current web app instead of replaying stale HTML. Authentication storage is retained.
- The client version is pinned and the lockfile committed. A future WhatsApp protocol change can still require a deliberate client update; no restart policy can guarantee compatibility with an external service.

**Greeting semantics:** text-only classification now accepts standalone motivational quotes, thoughts for the day, encouragement, affirmations, devotional blessings, gratitude, and positive life advice as implicit morning greetings, without requiring the word “morning.” The prompt was refined after reviewing a limited sample from dad's chat with the owner's permission. The model receives the message timestamp in the configured timezone as context. Explicit night/evening/birthday greetings, ordinary requests, plain weather updates, news, and discussion about quotes remain negative. Images are not downloaded or analyzed. The once-per-day rule and reply delay are unchanged.

**Model:** the default is the stable [**`gemini-3.1-flash-lite`**](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite), verified available with the deployment's existing key. Model selection is `GEMINI_MODEL` environment variable, then `config.geminiModel`, then the default. The production config must be updated too; changing only the default does not override an existing config value. The prompt and API call live in `greeting-classifier.js` and are shared with the live regression suite. Calls remain bounded by a 10-second timeout; invalid output and API errors fall back to the existing regex. Regex fallback recognizes explicit greetings, not the broader semantic quote interpretation.

**Validation commands:**

```bash
npm test   # offline regression tests for connection health and classifier failures
CONFIG_PATH=/opt/whatsapp-bot/config.json GEMINI_MODEL=gemini-3.1-flash-lite npm run test:classifier
```

The live suite uses synthetic examples and paces requests to avoid overwhelming free-tier limits. Never commit real chat samples, API keys, session data, or deployment credentials. Operations and host details remain in gitignored `DEPLOYMENT.local.md`.

Validation on September 18: **47/47 synthetic classifier cases** and **7/7 reliability tests** passed on the Linux VM, including seven watchdog scenarios. With explicit owner approval to send historical samples to Gemini, a separate private check passed **9/9 cases**: four original messages, four versions with the morning-greeting suffix removed, and one synthetic bedtime contrast. Only result counts are recorded here; historical message text is not part of this repository. At 06:10 UTC the final deployment had passed the former four-minute failure window with zero automatic restarts, an advancing heartbeat, approximately 450 MiB service memory, and a successful watchdog check. No outbound WhatsApp test messages were sent.

**Deploy all runtime modules together:** `bot.js`, `greeting-classifier.js`, and `connection-health.js`, plus `package.json`, `package-lock.json`, and the updated watchdog. Use `PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true npm ci --omit=dev` on the VM. Preserve `config.json`, `state.json`, and `.wwebjs_auth/`. Restart the bot only after installing dependencies and all modules. Verify `ready`, a live `CONNECTED` state, an advancing heartbeat, and no restarts beyond the four-minute startup deadline. The September repair backup is `/opt/whatsapp-bot-backup-20260918/` (root-only).

## Earlier iteration — June 2026

**Incident: the bot went silently dead for ~2 days.** Last successful reply was Jun 9; it was discovered dead on Jun 11. Root cause: the headless-Chrome footprint grew over multi-day uptime until the 1 GB VM went into an **OOM/swap thrash**. Critically, the process didn't *crash* — it **hung alive-but-frozen**, so systemd's `Restart=on-failure` (which only fires on process *exit*) never recovered it. The box was so starved that even `sshd` couldn't complete a connection. The original `MemoryMax=900M` was ≈ the whole 958 MB box, so the **host** thrashed before the cgroup could ever OOM-kill the service.

**Fix: layered self-healing supervision** (committed; deployed and verified on the VM):

1. **Self-heal the failure** — `whatsapp-bot.service`: `Restart=always` + `MemoryMax` lowered 900M→**800M** (`MemoryHigh` 700M→650M). A memory balloon now becomes a clean cgroup OOM-kill + restart instead of a host-wide hang, and the OS keeps enough RAM to stay reachable.
2. **Bound the leak** — `whatsapp-bot-restart.timer`: restarts the bot daily at **14:00 UTC** (deliberately clear of the ~00:00–03:00 UTC India-morning greeting window) so Chrome never runs long enough to thrash.
3. **Catch true hangs** — `whatsapp-bot-watchdog.timer` (every 2 min) runs `deploy/check-heartbeat.sh`: the bot writes a `.heartbeat` file every 60 s; if it goes stale >5 min (event-loop frozen) OR the unit gave up after `StartLimitBurst`, the watchdog `reset-failed`s and restarts it. This closes the exact "alive but frozen" gap that `Restart=` can't see.
4. **Code-level hang fix** — `bot.js`: the Gemini classify call is now bounded by a timeout (`GEMINI_TIMEOUT_MS`, default 10 s). A hung request previously could wedge the single in-flight lock and silently drop *all* messages; on timeout it now falls back to regex.

**Also in this iteration:**
- **Instant self-chat replies.** The 2–15 min randomized reply delay (added earlier to look less bot-like) made testing painful. The self/test chat now replies **immediately**; only real chats (dad) keep the random delay.

**Hosting note:** Vercel was considered and rejected — it's serverless and cannot run a 24/7 persistent headless-Chrome + WhatsApp-Web WebSocket. This bot needs an always-on host. The current GCP e2-micro is the right *kind* of platform; the only meaningful migration would be to the Oracle ARM free tier (24 GB RAM) if memory pressure ever returns.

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
| **Intent classification** | Helium → 4 Hydrogen → 3.5 Flash-Lite fallback chain ([@google/genai](https://www.npmjs.com/package/@google/genai)) | Text greetings, multilingual quotes, scripture, affirmations, and blessings; each model attempt bounded, next model on 503/429/timeout |
| **Fallback classifier** | Hand-tuned regex (Unicode-aware) | Fires only when every model fails; also accepts quotes and devotional sign-offs in the local morning |
| **Process manager** | systemd | Auto-restart on crash, boot-persistence, cgroup memory limits |
| **Host** | GCP e2-micro (Always Free, us-central1-a) | 1 vCPU shared, 1 GB RAM, 30 GB disk, $0/mo forever |
| **OS** | Ubuntu 22.04 LTS | Google's default image, widely documented, good Chrome support |
| **Linked auth** | WhatsApp Linked Devices (QR scan once, session persisted) | My phone can be offline; bot stays logged in |
| **Supervision** | systemd `Restart=always` + cgroup `MemoryMax=800M` + 2 GB swap + nightly-restart & heartbeat-watchdog timers | Self-healing: OOM-kill→restart, daily leak-bounding, and hang detection (see June 2026 iteration) |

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
│  │  Helium → Hydrogen │ OR │  Regex fallback        │   │
│  │  → Flash-Lite …    │    │  /\b(?:g(?:o{2,}d|ud)? │   │
│  │  (@google/genai)   │    │  \s*mornin…             │   │
│  └────────────────────┘    └────────────────────────┘   │
│                                                         │
│                                                         │
│  Persistent state: .wwebjs_auth/  (WhatsApp session)    │
│                    state.json     (per-chat last reply) │
└─────────────────────────────────────────────────────────┘
                              │
                              ▼
                 systemd (whatsapp-bot.service)
                   • Restart=always (+ cgroup OOM-kill)
                   • MemoryMax=800M, MemoryHigh=650M
                   • 2 GB swap backing
                   • watchdog.timer  → restart if frozen
                   • restart.timer   → nightly recycle (14:00 UTC)
                              │
                              ▼
                     Ubuntu 22.04 on GCP e2-micro
                         <VM_PUBLIC_IP>
```

---

## Features

### Intent classification (Gemini-primary, regex-fallback)

`greeting-classifier.js` is the source of truth for the system prompt. It asks whether “Good Morning Papa” naturally acknowledges the message, covering explicit greetings as well as uplifting quotes, affirmations, and blessings. The message and sender-local timestamp are separate JSON data, not prompt instructions. See the September iteration above for the inclusion/exclusion rules.

Models are tried in order (`DEFAULT_MODELS`; see the December 27 iteration). Gemini 3, Helium and Gemma 4 use minimal thinking and a 64-token output budget; Hydrogen needs low thinking and 1,024. Only exact `YES`/`NO` answers are accepted. An API failure, malformed answer, or attempt exceeding 15 seconds moves to the next model. Only after every model fails does the bot use the regex, which matches explicit greetings at any hour and quoted passages or devotional sign-offs in the local morning.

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

My own number is set as `testNumber` in config. The bot listens to `message_create` events for outgoing messages and acts only on those whose chat and sender are both my own number. I send "good morning" variations in WhatsApp's "Message Yourself" chat and the bot replies in that same chat — no risk of accidentally triggering dad's chat.

### Supervision & memory safety

Steady state is ~550 MB. The supervision is layered so the bot self-heals from both crashes *and* hangs (see the June 2026 iteration for why the original setup silently died):

```
# whatsapp-bot.service
Restart=always     # recover crashes AND clean exits (was on-failure)
MemoryHigh=650M    # soft throttle — kernel reclaims aggressively
MemoryMax=800M     # hard cap — cgroup OOM-kills the service, then Restart= revives it.
                   #   Kept < 958M total RAM so the HOST stays reachable when the bot balloons.
MemorySwapMax=1G   # cap swap so a runaway doesn't thrash disk
OOMPolicy=kill     # on cgroup OOM, kill & let systemd restart
StartLimitBurst=5  # stop restarting after 5 failures in 5min (anti auth-hammer);
                   #   the watchdog reset-faileds past this, so it can't permanently kill the bot
```

Two timers back this up:
- **`whatsapp-bot-restart.timer`** — nightly `systemctl restart` at 14:00 UTC. Bounds the slow Chrome leak before it ever reaches the cap. `Persistent=true` so a missed run (box off) fires on next boot.
- **`whatsapp-bot-watchdog.timer`** — every 2 min runs `deploy/check-heartbeat.sh`, which restarts the bot if the `.heartbeat` file is stale >5 min, or if the unit is inactive/failed. This catches freezes that `Restart=` is blind to (the process is alive, just not working).

**Heartbeat measures WhatsApp-readiness, not just node-liveness** (learned the hard way — see case study #11). `bot.js` writes the heartbeat every 60 s **only while `isReady` is true** (set on the `ready` event, cleared on `disconnected`). A client that authenticates but stalls before `ready` therefore lets the heartbeat go stale → the watchdog restarts it. As a faster backstop, `bot.js` also `process.exit(1)`s if it doesn't reach `ready` within `READY_TIMEOUT_MS` (default 4 min), so systemd restarts a stalled reconnect immediately instead of waiting for the nightly timer.

### Reply timing

To avoid reading as an instant auto-reply, real replies are delayed a **random 2–15 min** and the reply text's casing is varied per send (`good morning papa` / `Good Morning Papa` / occasional trailing `!`). **Exception:** the self/test chat replies **instantly** (`delayMs = 0`) so testing isn't blocked by the delay. The self-loop echo guard normalizes casing and trailing `!` so the bot still recognizes its own varied replies.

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

### 10. The silent death (June 2026) — hang, not crash

After ~7 weeks of running fine, the bot went dead for ~2 days with no alert. The lesson: **`Restart=on-failure` only catches processes that exit.** Chrome's memory crept up over multi-day uptime until the 1 GB box hit OOM/swap thrash and the process *froze* — alive but doing nothing — so systemd never restarted it, and `sshd` was too starved to even let me in. Diagnosis was forced through the GCP API instead of SSH: the instance showed `RUNNING` with port 22 accepting TCP but never returning an SSH banner — the textbook signature of a host thrashing in swap.

**Recovery:** `gcloud compute instances reset` (hard reboot) — the WhatsApp session survived, no re-link needed. **Permanent fix:** the layered supervision in the "Latest iteration" section above. The key insight for future me: on a memory-tight box, design so a balloon becomes a *clean kill* (cgroup `MemoryMax` well below total RAM + `Restart=always`) and add an external **liveness watchdog** for freezes — never rely on crash-detection alone.

### 11. The 24-hour stall (July 2026) — "alive" ≠ "ready"

A missed reply exposed a hole in the case-study-#10 fix. On 07-07 the **nightly restart** reconnected, logged `Authenticated with WhatsApp`, but **never reached `Bot ready`** — WhatsApp Web stalled mid-resync. The bot sat half-initialized for a full **24 hours**, until the *next* nightly restart happened to succeed. Dad's next-morning greeting landed in that window and got no reply.

Why nothing recovered it sooner — all three nets were blind to "alive but not ready":
- `Restart=always` needs an *exit*; the process never crashed.
- The **heartbeat watchdog was fooled**: the old heartbeat was a bare 60 s `setInterval`, which keeps ticking as long as node's event loop runs — it was measuring "node alive," not "WhatsApp connected." The stall kept stamping a fresh heartbeat, so the watchdog saw "healthy."
- The nightly restart is the only unconditional net, and it runs *once a day* — hence the 24 h.

**Fix:** heartbeat now only writes while `isReady` (so a stall goes stale → watchdog restarts in ~5 min), plus a `READY_TIMEOUT_MS` (4 min) in `bot.js` that `process.exit(1)`s if `ready` never fires → systemd restarts immediately. Lesson: a liveness signal must assert the thing that actually matters (WhatsApp connected), not a proxy for it (process running).

---

## File layout

```
~/whatsapp-goodmorning-bot/
├── bot.js                          # main bot logic
├── greeting-classifier.js          # Gemini prompt, model chain, regex fallback
├── connection-health.js            # live WhatsApp state probe
├── chat-identity.js                # resolves @lid chats to phone-number IDs
├── unlink-alert.js                 # ntfy phone alert when unlinked
├── package.json                    # deps: whatsapp-web.js, @google/genai, qrcode-terminal, qrcode
├── package-lock.json
├── config.json                     # dadNumber, testNumber, replyMessage, tz, geminiApiKey (gitignored)
├── config.example.json             # template with placeholders
├── state.json                      # { lastReplyByChat: { "<chatId>": "YYYY-MM-DD" }, unlinkAlertAt? }
├── .wwebjs_auth/                   # WhatsApp session (gitignored)
├── .gitignore
├── README.md                       # (this file)
├── test-gemini-classifier.js       # standalone Gemini accuracy harness
├── test-reliability.js             # offline tests (npm test)
├── test-unlink-alert.js            # offline tests (npm test)
├── qr.png                          # auto-generated on first link
├── Dockerfile                      # (unused in final deploy; kept for portability)
├── docker-compose.yml              # (unused; alternate local-run path)
├── fly.toml                        # (vestigial; we chose GCP, not Fly)
└── deploy/
    ├── setup-vm.sh                      # idempotent VM bootstrap (apt, chrome, node, swap, user)
    ├── whatsapp-bot.service             # systemd unit: Restart=always, MemoryMax=800M
    ├── whatsapp-bot-restart.service     # oneshot: systemctl restart whatsapp-bot
    ├── whatsapp-bot-restart.timer       # nightly recycle at 14:00 UTC (bounds Chrome leak)
    ├── whatsapp-bot-watchdog.service    # oneshot: runs check-heartbeat.sh
    ├── whatsapp-bot-watchdog.timer      # every 2 min liveness check
    ├── check-heartbeat.sh               # restarts bot if .heartbeat stale or unit down
    └── keepalive.sh                     # (Oracle-only; unused on GCP)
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

# Upload all runtime modules + dependency manifests:
scp -i ~/.ssh/whatsapp_bot_oracle bot.js greeting-classifier.js connection-health.js \
  chat-identity.js unlink-alert.js package.json package-lock.json rutvik@<VM_PUBLIC_IP>:/tmp/
ssh -i ~/.ssh/whatsapp_bot_oracle rutvik@<VM_PUBLIC_IP> \
  'set -e
   sudo systemctl stop whatsapp-bot-watchdog.timer
   trap "sudo systemctl start whatsapp-bot; sudo systemctl start whatsapp-bot-watchdog.timer" EXIT
   sudo systemctl stop whatsapp-bot
   for f in bot.js greeting-classifier.js connection-health.js chat-identity.js unlink-alert.js package.json package-lock.json; do
     sudo install -o botuser -g botuser -m 644 "/tmp/$f" "/opt/whatsapp-bot/$f"
   done
   cd /opt/whatsapp-bot
   sudo -u botuser env PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true npm ci --omit=dev'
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
# Should show: Memory: ~550M (high: 650.0M max: 800.0M swap max: 1.0G available: ~250M)

sudo cat /sys/fs/cgroup/system.slice/whatsapp-bot.service/memory.current
```

### Check supervision (timers + watchdog)

```bash
systemctl list-timers 'whatsapp-bot-*'        # next/last run of restart + watchdog timers
sudo journalctl -t wa-watchdog -n 20          # watchdog actions are logged here
stat -c %y /opt/whatsapp-bot/.heartbeat       # should update every ~60s while healthy
```

If you change a unit/timer file, redeploy it to `/etc/systemd/system/`, then `sudo systemctl daemon-reload`. The watchdog script lives at `/opt/whatsapp-bot/check-heartbeat.sh` (root-owned, `chmod 755`).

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
  "geminiModel": null,                  // optional model(s) to try first; the default chain stays as fallback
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
- **Gemini free-tier quota.** Per model and small: `gemini-2.5-flash-lite` is 10 RPM / 20 per day (September 2026). Dad's messages need only a few calls a day, but a live test run can use up a model's day. The fallback chain spreads load across models, and Gemma 4's quota is much larger. Free-tier models also get throttled first under "high demand" (503s).
- **e2-micro memory headroom is tight.** 550 MB steady on a 958 MB box. A slow Chrome leak over days *did* take it down once (June 2026) — and as a silent *hang*, not a clean crash, so the old `Restart=on-failure` missed it entirely. Now mitigated by `Restart=always` + `MemoryMax=800M` (clean OOM-kill) + nightly recycle + heartbeat watchdog. If memory pressure ever returns despite this, the real fix is migrating to the Oracle ARM free tier (24 GB RAM).
- **Billing lock-in.** Always Free stays free as long as you stay within quotas. One accidental VM spin-up in a non-free region would start billing. The bot is configured to stay in us-central1-a which is always-free-eligible.

---

## For future agents picking up this project

If you're an AI agent asked to make changes here:

1. **Start by reading `bot.js` end-to-end.** Then read the local modules it requires.
2. **The bot is running on a remote VM.** Local changes only reach it via the scp + restart flow documented above. Don't assume `npm start` locally affects production.
3. **Config contains a secret** (`geminiApiKey`). Don't commit it, don't log it, don't share it in Slack messages. Config file is `chmod 600` on the VM.
4. **Session data lives in `.wwebjs_auth/`.** Don't delete unless you intend to re-link WhatsApp. The session is tied to a single WhatsApp account; a second bot instance using the same session will be kicked out.
5. **Test in self-chat first.** The bot monitors both dad's chat (production) and my self-chat (test mode, no once-per-day cap). Self-chat is for verifying behavior. Dad's chat is real.
6. **Memory is the main constraint.** 800 MB hard cap on a 958 MB box. If you add a feature, benchmark memory before deploying. A leak here doesn't just crash — it can *hang* the whole VM (see case study #10), so the supervision (Restart=always + nightly restart + heartbeat watchdog) matters; don't remove it.
7. **Date handling is timezone-sensitive.** Dad is in India, I'm in Toronto. The once-per-day boundary is Asia/Kolkata midnight (dad's day), not mine.
8. **Fallback matters.** When a model fails (rate limit, network, 503), the next model in the chain is tried, and the regex takes over if all fail. Don't break that path by accident. Check logs for `failed (HTTP 503)` before blaming the prompt.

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
