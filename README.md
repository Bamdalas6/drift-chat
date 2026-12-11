# Drift

Anonymous one-to-one text chat with random people, anywhere in the world. No sign-up. People pick a nickname and a country (or "Prefer not to say"), and that's all a stranger sees. Chats vanish when you leave.

## Run it

```powershell
npm install
npm start
```

Open http://localhost:3000 in two browser tabs (or on two devices on the same network) to chat with yourself.

`npm run dev` restarts the server when you edit `server.js`. `npm test` runs the server tests.

## How it works

| Piece | File | What it does |
| --- | --- | --- |
| Server | `server.js` | Express serves the page. Socket.IO pairs people who are waiting, relays messages, and handles reports. |
| Page | `public/index.html`, `styles.css`, `app.js` | Welcome screen (nickname, country, interests, 18+ consent) and the chat screen. Ad banner at the top. Light and dark mode, works on phones. |
| Flags | `flag-icons` package | Flag images at `/flags/<code>.svg` and the country list at `/countries.json`. These are images, not emoji, because Windows can't show flag emoji. |
| Tests | `test/chat.test.js` | Pairing, interests, skipping, typing, message cleaning, rate limits, reports, bans. |

**Matching:** the person who has waited longest is matched first. If you add interests, you're paired with whoever shares the most with you. Someone you just skipped isn't matched with you again for a minute, unless nobody else is online.

**Avatar:** people pick one of 16 animal and character faces (a random one is chosen on the first visit). The list lives in `public/avatars.json`, which both the picker and the server read. To add or change avatars, edit that file: each entry has an `id`, an `emoji` and a background `hue` (0–360). Strangers see the avatar on the match card, in the chat header and next to their messages.

**Nickname and country:** nicknames are 2–20 letters, numbers, spaces, `_`, `'` or `-` in any language, so they can't contain links or @handles. The country must be a real ISO country or left unshared. Both are remembered on that device for next time. Chats never are.

**Chats vanish:** messages only exist in the open page. Closing the tab, reloading, skipping or going back to the start wipes them, and a page restored by the browser's Back button reloads fresh. The server never stores messages, except the reported person's messages when someone reports them.

**Ads:** the banner at the top of every screen (`<aside id="ad">` in `index.html`) is a placeholder sized for standard banners: 728 × 90 on desktop and 320 × 50 on phones. To show real ads, paste your ad network's code into `#ad-slot` in place of the placeholder spans, then allow the network's domains in the `Content-Security-Policy` header in `server.js`. Until you do that, the browser blocks outside scripts.

**Safety built in:**
- 18+ confirmation and community rules before anyone can chat
- Skip anyone at any time (Esc twice on a keyboard)
- Report: ends the chat, and the two people are never matched again
- 3 reports from different people within 24 hours block that connection for 24 hours
- Rate limits on messages and on skipping
- Messages are shown as plain text only. Links don't become clickable, and hidden characters used to disguise links are stripped.
- Nothing is stored except reports, in `data/reports.ndjson`. IP addresses are only kept as salted hashes.

## Settings

| Variable | Default | Use |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `CLIENT_IP_HEADER` | off | A header your host's edge sets to the visitor's real IP, which visitors can't fake. On Render (which sits behind Cloudflare) use `cf-connecting-ip`; `render.yaml` already does. When set, it decides who's who for bans. |
| `TRUST_PROXY` | `0` | Used when `CLIENT_IP_HEADER` isn't set or is missing: how many proxies sit in front of the server (e.g. `1` behind Nginx or on Railway). The server reads the visitor's IP from the address that proxy added, so faked `X-Forwarded-For` headers can't dodge bans. Don't rely on it alone on Render: there the chain differs between normal requests and WebSockets. |
| `IP_SALT` | random each start | Set to a long random string in production so report records from different days can be matched up. |

## Putting it online (free, with GitHub + Render)

Drift needs no API keys or tokens. GitHub stores the code for free. Render runs it, and its free plan supports the live chat connections. GitHub Pages and other static hosts can't run Drift, because the server has to stay running to keep people connected.

**1. Put the code on GitHub**

1. On github.com, click **New repository**. Name it `drift-chat`, leave it empty (no README, no .gitignore), and choose Public or Private.
2. In PowerShell, in this folder, run the three commands GitHub shows under "push an existing repository", which look like:

   ```powershell
   git remote add origin https://github.com/<your-username>/drift-chat.git
   git branch -M main
   git push -u origin main
   ```

   Git will open a browser window to sign in to GitHub the first time.

**2. Run it on Render**

1. Sign up at [render.com](https://render.com) with your GitHub account.
2. Click **New → Blueprint**, pick the `drift-chat` repository, and click **Apply**. Render reads `render.yaml` and sets everything up: the free plan, the Frankfurt region, the health check, and the `CLIENT_IP_HEADER`, `TRUST_PROXY` and `IP_SALT` settings.
3. After a few minutes you get a link like `https://drift-chat.onrender.com`. Share it and chat.

Every push to GitHub redeploys automatically.

**What the free plan means**

- It sleeps after 15 minutes with no visitors. The next visitor waits about a minute while it wakes up. Open chats keep it awake.
- 750 free hours a month, enough to keep one service up all month.
- When it sleeps or redeploys, the server's disk is wiped. That deletes `data/reports.ndjson` and resets bans. Fine for testing with friends. For a real launch, upgrade to a paid plan with a disk, or save reports to a database.

Other hosts that run Node with WebSockets (Railway, Fly.io, a VPS) work too: build with `npm ci --omit=dev`, start with `npm start`, and set `TRUST_PROXY=1` (or `CLIENT_IP_HEADER` if the host has a trusted IP header) and `IP_SALT`.

Everything is held in memory on one server, which is fine for a few thousand people at once. To run more than one server, move the waiting list and bans into Redis and add the Socket.IO Redis adapter.

## Before a public launch

- Read `data/reports.ndjson` regularly, or build a small admin page for it.
- Add a privacy policy and terms page, and check the age and data rules where your users live.
- Consider automatic filtering (a word list or a moderation API) and a CAPTCHA on the start button to slow down bots.
