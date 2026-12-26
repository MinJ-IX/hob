<div align="center">

<img src="web/public/icons/icon-192.png" width="88" alt="Hob's pixel flame icon">

# Hob

A self-hosted personal assistant. Tell it what you need: it handles small things on the spot,<br>
hands longer work to background jobs, and checks with you when your rules say a decision is yours.

[![npm version](https://img.shields.io/npm/v/hob-bot?color=e8590c)](https://www.npmjs.com/package/hob-bot)
[![Docker image](https://img.shields.io/badge/docker-ghcr.io%2Fffattiger%2Fhob-2496ed)](https://github.com/FFatTiger/hob/pkgs/container/hob)
![Requires Node.js 22 or newer](https://img.shields.io/badge/node-%E2%89%A5%2022-339933)
[![One-click demo on CNB](https://img.shields.io/badge/CNB-30s%20demo-e8590c)](https://cnb.cool/hob-bot/hob)
[![Hob Community License](https://img.shields.io/badge/license-Hob%20Community-blue)](LICENSE)

[Website](https://hob-bot.com) · [WeChat Group](https://github.com/FFatTiger/hob/issues/69) · [中文说明](README.zh-CN.md) · [Quick start](#quick-start) · [Deploy](#deploy) · [Architecture](docs/architecture.md)

</div>

> The interface is available in English and Chinese. Hob runs on your own machine or server with your own model API keys, for you alone or for several people.

![The main assistant hands a request to a job: the side panel follows the job's live steps, and the result comes back into the chat](docs/screenshots/en/assistant.webp)

## Home

Hob opens on a home page that shows what is going on across your assistants: what waits for your answer, what is running, today's schedules and finished work, your apps, and a few suggestions drawn from the work in flight. **Edit home** chooses and arranges its modules. A narrow rail on the left reaches the feed, apps, favorites, the knowledge base and plugins in one click.

![Home: what waits for you, what is running, today's schedule, your apps and suggestions](docs/screenshots/en/home.png)

## How it works

- **You talk to assistants.** Each assistant has its own duties, rules, skills and schedules. It handles small requests itself and hands longer work to background jobs; a job card shows the live transcript and the result comes back into the conversation.
- **Your rules decide what needs your approval.** Global rules and each assistant's own rules say which actions wait for your confirmation and which go ahead. When you confirm something, you can save it as a rule so the same kind of request isn't asked again.
- **Work goes to the right assistant.** Assistants hand requests that belong to another assistant over to it and track them with a delegation card. When similar requests keep coming up, it offers to create a dedicated assistant for them.
- **Schedules wake an assistant only when something changed.** A schedule can carry a check script that runs first; the assistant takes over only when the script finds something new.
- **Finished work becomes a skill.** When an approach is worth keeping, whoever did the work writes it up as a skill: the assistant for what it did itself, or the job when the assistant asks it to review. Later jobs use it, and every change is kept as a new version.
- **The assistant comes to you when it should.** During the day Hob collects the things worth your attention from every assistant and hands them to the main assistant, which decides whether to bring them to you. Something you mentioned that will have a follow-up later, the assistant notes and comes back to on its own.

## Feed

The feed is where assistants post what they found for you: news about the things you talked about, each with the page it came from. Discuss a post, save it, or mark it not interested, and the next round takes that into account. It sends no notifications; it waits for you to come and read.

![Feed: posts in two columns with their source pages, ready to discuss, save or dismiss](docs/screenshots/en/feed.png)

## Cards in the chat

Assistants write cards right into their replies, between ordinary text: tables, status lists, trends, bars, shares, timelines and forms, so you don't have to copy things back and forth. When an assistant needs your input, the card carries the question: pick, fill in and press a button, and the answer goes back to it. A card without buttons stays live: you can tick and edit it whenever you like, and the assistant sees what changed the next time it speaks.

![Answering a question card in the chat: choose, fill in, submit, and the assistant replies](docs/screenshots/en/cards.webp)

## A team of assistants

Put several assistants in a group and they work as a team: the group owner takes messages that don't name anyone (or, if you switch the group to everyone replies, the owner goes first and the other members follow in turn), `@` calls a specific member, and each member can use different models in that group. The owner handles the group's schedules and decides what to do when one fires.

For a larger piece of work, the group owner opens a topic and the team works through it there. When something takes several steps, the assistant keeps a to-do list: each item is just what to do and where it stands, and the assistant updates it as it starts and finishes items, so you can see the progress above the input box and on the job card. Whether to keep a list, and how to split it, is the assistant's judgement. New installations come with an agile team group with product, architecture, development, testing and release members, and a Hacker assistant for security research and reverse engineering.

![A group topic: to-do progress and the members' job cards](docs/screenshots/en/chat.png)

## Apps

When you want something that stays up, like a small dashboard or a tool page, the assistant starts it as an app: a program Hob keeps running and restarts if it crashes, shown as a card in the conversation that created it. By default only you can open it; you can also share it with people who have its access key, or with anyone. Each app gets an icon: the one its page declares, one of the presets, or an image you upload; assistants can set one too, including an image they generated. The app page shows visits and visitors and lets you choose whether it starts with Hob.

![The app card in the chat, then the app page with its visit data, switching who can open it to the access key and copying the link](docs/screenshots/en/apps.webp)

## Cloud desktop

Optional. Each assistant has a main screen with its own browser and can open more: long-term screens that keep their sign-ins, tabs and files, and temporary screens that are cleared when the job ends. Screens share sign-ins by default; a screen can instead keep its own sign-ins, with its own proxy, time zone and language. Besides the browser, assistants can run commands, install software, keep desktop apps running and pass files to and from each screen. All screens live in one container, so separate sign-ins keep browser sessions apart, not files or processes. The side panel shows the desktop live whenever it is awake, and you can watch or take over: the panel expands in place, you click and type on the page yourself, then hand it back. Passwords, two-step codes and passkeys are filled by Hob itself after you approve, so they never pass through the assistant.

![The assistant's browser moves in the side panel; Take over expands the panel in place, the user clicks and types on the page, then hands it back](docs/screenshots/en/desktop.webp)

## Avatars

Every assistant has a pixel avatar. You can switch the whole set to another style in one go, or describe a world in one sentence and have Hob design a set of its own for your assistants, then share it as a plugin.

![Avatars: the home screen with the whole set in a pixel style, and a set designed from one sentence](docs/screenshots/en/avatars.png)

## On a phone

Hob works in a mobile browser and can be added to the home screen as an app. It opens on a home page made for a quick glance, with a floating tab bar for home, conversations, the feed, apps and your own menu. Push notifications tell you when an assistant needs your answer, finishes its work or fails (HTTPS required).

![Hob on a phone: the home tab, a job card in a conversation and the to-do list](docs/screenshots/en/mobile.png)

## Plugin marketplace

Install tool plugins from the marketplace—starting with GitHub, Cloudflare, Gmail, an IMAP/SMTP mailbox and Bitwarden—to give assistants and jobs new tools. Each plugin gets its own settings page, sign-in when needed, per-tool switches and a choice of which assistants may use it. The marketplace also carries community provider plugins (Copilot, ChatGPT, the GLM Coding Plan, Antigravity and OpenCode Zen Free; compatible with OpenCode provider plugins, unofficial integrations) so you can use subscriptions or accounts you already have. Any MCP server can be added as a custom plugin; to host your own source or submit a plugin to the official marketplace, see [hob-plugins](https://github.com/FFatTiger/hob-plugins) and its [contributing guide](https://github.com/FFatTiger/hob-plugins/blob/main/CONTRIBUTING.md).

![Plugin marketplace: installed tool and provider plugins on the left, category filters and installable plugins on the right](docs/screenshots/en/plugins.png)

## Also included

- **Your own computers**: run one command from **Settings → Computers** on a Mac, Windows or Linux machine, and assistants can run commands and edit files there, even when Hob itself runs on a server. The computer connects out to Hob, so no port has to be opened.
- **Chat apps**: talk to the same assistants from Telegram, WeChat or Feishu. Connect one under **Settings → Channels**; other platforms can be added with a plugin.
- **Several people**: with the Docker setup in [deploy/server](deploy/server), everyone has an account, data and containers of their own. They sign in with email, a third-party account or your own single sign-on (OIDC), and use the models and search you share.
- **Remote access**: open Hob, its apps and its webhooks to your own Tailscale network, or to the internet, under **Settings → Remote access**. No domain or certificate is needed, it is off by default, and signing in still takes your password.
- **Models**: built-in providers such as Anthropic, OpenAI, Google, DeepSeek and OpenRouter only need an API key; any OpenAI- or Anthropic-compatible endpoint works too. npm and source installs can also use your local Claude Code subscription, and provider plugins in the marketplace cover existing subscriptions and accounts.
- **Knowledge bases**: organize and preview files, bind them to assistants and follow citations back to the source; with an embedding model you get hybrid search, including PDF text.
- **Web search**: OpenAI Responses API, SearXNG, Exa, Tavily, Brave, Serper, Jina, Firecrawl, Perplexity, You.com and Ollama.
- **Memory**: stored locally via `@tea-agent/pi-agent-memory` (local-only Markdown store with SQLite FTS5 keyword search, per-turn automatic recall into user context, and one-time legacy `pi-memory` migration), in Kioku (native HTTP/MCP integration with browser device sign-in, deployment environment takeover, and idempotent migration from local `MEMORY.md`), or in [Lore](https://github.com/FFatTiger/lore).
- **Pages and images**: assistants can present comparisons and research as pages in the side panel, and generate or edit images through an OpenAI-compatible image API.
- **Passwords**: a built-in encrypted vault with its own page under **Settings → Passwords**, or Bitwarden. When a site needs a login, Hob checks the address and, once you approve, fills the username and password into the cloud desktop page itself; a new site takes one entry on a card, and a password you type yourself on the desktop can be saved for next time.
- **Project folders**: give a group, topic or assistant a project folder when you create it. Work there starts in that folder and reads the project's `AGENTS.md`; jobs run in it, or in a subfolder such as a worktree so several can work in parallel.
- **Favorites, search and export**: favorite a message, search every conversation, export one as Markdown.
- **Usage**: requests, tokens and estimated cost by model, by assistant and by background feature. Everything that calls a model without you asking (the feed, proactive messages, suggestions, topic titles) can be turned off in one place under **Settings → Background features**.

## Inbound webhooks

Other programs can put Hob to work: when a phone automation script finishes, GitHub receives a push or a router reconnects, POST a JSON body to a fixed URL and Hob starts a background job for the assistant you chose or posts a message into its conversation, as you configured.

Create one under **Settings → Webhooks**: pick the assistant, what to do on delivery (start a job or post a message) and a short instruction for the assistant. Creating it shows the **inbound URL** and **secret** once, ready to paste into the sender; afterwards the list only shows a mask and the only way to get a working secret is to rotate it:

```bash
curl -X POST "http://<your Hob address>/api/webhooks/in/wh_xxxx" \
  -H "Authorization: Bearer whsec_xxxx" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Id: run-20260912-0912" \
  -H "X-Webhook-Event: script.done" \
  -d '{"script":"shuabao","status":"done","rows":38}'
```

- **Authentication**: `Authorization: Bearer <secret>` by default, or HMAC-SHA256 over the raw body sent as `X-Webhook-Signature: sha256=<value>`. Secrets are stored encrypted, with the key in a separate file that only Hob's user can read. The interface shows a secret once, when it is created, rotated or switched between modes.
- **Deduplication**: the same delivery id (`X-Webhook-Id` or `Idempotency-Key`) runs once, so retries never start a second job.
- **Filtering**: accept only certain event types (`X-Webhook-Event`), and/or match payload fields with `field=value` including dotted paths such as `meta.script`. Anything that does not match is recorded as skipped instead of bothering the assistant.
- **Rate limits**: at most 10 deliveries per URL per minute, a cap on unfinished jobs per URL (3 by default), and 10 wrong secrets in a row lock out further wrong secrets for 15 minutes (the right secret still gets through, so knowing the URL is not enough to block a sender).
- **Delivery log**: the settings page lists the last 100 deliveries with the outcome (accepted, duplicate, skipped, rejected), status code and job id, plus a **Run now** button. Only accepted deliveries are kept across restarts.
- Bodies are capped at 256 KB and truncated to 48000 characters for the assistant; the body is marked as external data, not instructions. The assistant still handles it with everything it is allowed to do, including running commands, so for sources where other people can write the content (issues on a public repository, form submissions) keep the instruction narrow.

The host in the URL follows the address you opened Hob at, which also works behind a reverse proxy. To pin another one, set `HOB_WEBHOOK_BASE_URL=https://hob.example.com` and restart Hob.

## Quick start

**Try it in 30 seconds, no install or API key:** open the [CNB one-click launcher](https://cnb.cool/hob-bot/hob) and click **🚀 一键启动 Hob**. It starts Hob with its cloud desktop and a model bridge, configures the built-in CNB model automatically, and opens a ready-to-use workspace in about 30 seconds. Sign in with `hob123456`.

You need Node.js 22 or newer and an API key for at least one model provider.

```bash
npm install -g hob-bot
HOB_PASSWORD='choose-a-password' hob
```

To try it without installing, run `HOB_PASSWORD='choose-a-password' npx hob-bot`. With Docker instead (no Node.js needed):

```bash
curl -O https://raw.githubusercontent.com/FFatTiger/hob/main/compose.yaml
cat <<'EOF' > .env
HOB_PASSWORD=choose-a-password
# Optional: timezone for schedules (defaults to UTC)
# TZ=Asia/Shanghai
EOF
docker compose up -d
```

Open <http://127.0.0.1:30148>, sign in with that password, then:

1. **Settings → Providers**: add a provider and its API key.
2. **Settings → Models**: pick the models for chat and for jobs.
3. Send Hob a message. A reply, or a job card for real work, means you are set.

The password is only needed on the first start; it is stored as a hash in the data directory. Change it under **Settings → General**.

## Deploy

Hob is a single Node process, and all of its data lives in `HOB_HOME` (`~/.hob` by default).

- **Keep it running** with any process manager, for example `pm2 start hob --name hob` (from a source checkout: `npm run build`, then `pm2 start deploy/pm2.config.cjs`), or use the Linux `systemd --user` unit template at [deploy/hob.service](deploy/hob.service). Put a reverse proxy with TLS in front; push notifications and adding to the home screen both need HTTPS. Allow WebSocket upgrades on `/api/events/ws` (and `/api/desktop/vnc` if cloud desktop is enabled); if `/api/events/ws` is not upgraded, live events automatically fall back to SSE.
- **Command-line tools**: run `hob status` in a terminal or over SSH to inspect assistants, active jobs, pending approvals and apps (supports `-a <assistant>`, `--json`, `--format waybar`, `--watch`, and `--notify` via `notify-send` on Linux), `hob ask` to stream replies (with stdin pipe support), `hob approve` to answer pending approvals, `hob apps` to manage apps and logs, `hob doctor` to check the environment and permissions, and `hob completion bash|zsh|fish` to generate Tab completion scripts.
- **Docker**: the image is `ghcr.io/ffattiger/hob` (amd64 and arm64) and data lives in the `hob-data` volume; in a source checkout, add `--build` to build the image locally. The port is bound to localhost; for direct LAN access change it to `"30148:30148"` in `compose.yaml`. Jobs and local-command plugin servers run inside the container, which includes git, curl, python3, ripgrep, fd, node and npx. To let jobs work on projects on the host, create `workspace/` (the container runs as uid 1000) and uncomment the `./workspace:/workspace` mount. The image has no uv: to use the keyless WebRouter web search, run `python3 -m pip install --user uv` once inside the Hob container; it lands in `/data/local/bin`, which is on `PATH` and kept in the volume.
- **Cloud desktop**: `docker compose --profile desktop up -d` starts Hob and the desktop together with the token already wired up. For a separate deployment, reverse-proxy settings and resource usage, see the [desktop guide](desktop/README.md).
- **Where apps are served**: apps are programs the assistant keeps running, and some of them have web pages. By default they are served on a second port (Hob's port + 1), so page scripts in an app can't act as you in Hob. Choose the mode in `HOB_HOME/system/config.json` (the `HOB_APPS_*` environment variables win over the file) and restart Hob. **Settings → Apps** shows the current mode, the address and whether the browser can reach it. With Docker, publish the app port too: `compose.yaml` already maps `127.0.0.1:30149:30149`.
  - **Separate port** (default): `"apps": { "port": 30149 }`. Allow that port through your firewall when you connect from other machines.
  - **Another domain, same port**: `"apps": { "port": false, "url": "https://apps.example.com" }`. Add a DNS record pointing at Hob and let the reverse proxy send that domain to Hob's port with the Host header kept; apps are served under `/<app id>/`.
  - **Subdomain per app**: `"apps": { "port": false, "url": "https://{app}.apps.example.com" }`. Needs wildcard DNS (`*.apps.example.com`) and a wildcard certificate, which can only be issued with DNS validation (Caddy needs a build with a DNS module, or let Cloudflare manage certificates). Cloudflare's free certificate covers only `*.example.com`, not `*.apps.example.com`, so `https://{app}-apps.example.com` works too. Keep the Host header: Hob picks the app from it.
  - **Same origin**: `"apps": { "sameOrigin": true }`. Nothing else to set up, but app pages share Hob's origin, so a script in an app page can use Hob as you. Only for apps you alone use that don't show content from elsewhere.
  - Upgrading from an older compose file: without the `30149` mapping, apps open on an address the browser can't reach. The app card and Settings → Apps say so; add the line.
- **Claude subscription**: for npm or source installs, install Claude Code, run `claude auth login`, then enable Claude subscription under **Settings → Providers**. Usage counts against your subscription quota. Hob does not read or store Claude credentials and never reads or writes Claude Code's session files directly. Claude Code writes those files under `~/.claude/projects/`; it can resume a session within the same process, while Hob replays its own history through the SDK after a restart or history rewrite. Historical images become text placeholders, which can use more tokens. Docker images don't support this.
- **Backups and upgrades**: scheduled backups are off by default; under **Settings → Storage & backup**, fill in a destination—a local directory (or mounted NAS), SFTP/SSH, S3-compatible storage, or WebDAV (including Nextcloud/NAS with self-signed HTTPS certificate pinning)—and a passphrase (keep the recovery kit and passphrase somewhere safe) before turning on daily encrypted backups, and choose which data categories to include. You can also restore selectively from the UI (staged and applied on restart after a pre-restore snapshot) or offline via CLI when Hob is stopped:
  ```bash
  hob restore <backup-file-or-url> [--only conversations,knowledge,avatars,skills,apps,settings]
  # Authenticated WebDAV URL (reads HOB_WEBDAV_PASSWORD or prompts) and optional pinned self-signed cert:
  HOB_WEBDAV_PASSWORD='...' hob restore https://alice@cloud.example.com/dav/hob-backup.tar.gz.enc --cert-fingerprint <sha256>
  ```
  Upgrading from a version before 1.5 migrates the data directory automatically and keeps a full backup; see the [1.5.0 release notes](https://github.com/FFatTiger/hob/releases/tag/v1.5.0) for details and rollback. With Docker, roll back with `docker compose run --rm hob node bin/hob.mjs layout --restore` after stopping Hob.
- **Command line**: `hob status` shows what your assistants are doing, pending approvals and apps (`--watch` keeps it live, `--format waybar` feeds a status bar, `--notify` sends desktop notifications on Linux); `hob doctor` checks Node, the data directory and local tools. `hob --help` lists every command and the common environment variables. A systemd user unit template is in `deploy/hob.service`.

### Serve Hob under a reverse proxy subpath

The same build works at `/` or under a prefix. For `https://console.example/hob/`, add `map $http_upgrade $hob_connection { default upgrade; '' ''; }` to the Nginx `http` block and these locations to the HTTPS `server` block for that host.

```nginx
location = /hob { return 308 /hob/$is_args$args; }
location ^~ /hob/ {
    proxy_pass http://127.0.0.1:30148/;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /hob;
    proxy_set_header Origin $http_origin;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $hob_connection;
    proxy_buffering off;
}
```

- The 308 adds the trailing slash and keeps the query. The browser retains the `#` route. The final `/` on `proxy_pass` strips the prefix exactly once, so `/hob/api/events` reaches `/api/events`.
- Preserve the public Host including any non-default port. Have the trusted proxy overwrite the forwarded headers above. Omit the prefix header at `/`. Use only `[A-Za-z0-9._~/-]` in the prefix and avoid `..`, `//`, `%` and non-ASCII characters. If you set `HOB_WEBHOOK_BASE_URL`, include the prefix, as in `https://console.example/hob`.
- Allow WebSocket upgrades and preserve Origin for `api/events/ws` and `api/desktop/vnc`. Disable buffering for SSE at `api/events`. PWA and push require HTTPS. Only share an origin with trusted sites. Paths do not isolate tenants' cookies or browser storage.

## Configuration

Startup options are environment variables (`host`, `port` and an initial `password` can also go in `HOB_HOME/system/config.json`; for host and port the environment variables win). Everything else is set in the UI and takes effect immediately.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOB_HOME` | `~/.hob` | Data directory |
| `HOB_PORT` | `30148` | HTTP port |
| `HOB_HOST` | `127.0.0.1` | Listen address |
| `HOB_PASSWORD` | — | Sign-in password, needed only on the first start |
| `HOB_APPS_PORT` | `HOB_PORT + 1` (`30149`) | Separate HTTP port for apps; set to `off` to disable |
| `HOB_APPS_URL` | — | External URL for apps (e.g. `https://apps.example.com` or `https://{app}.apps.example.com`) |
| `HOB_APPS_SAME_ORIGIN` | `false` | Set to `1` or `true` to serve apps under `/apps/<id>/` on Hob's own origin |
| `HOB_DESKTOP_URL`, `HOB_DESKTOP_TOKEN` or `HOB_DESKTOP_TOKEN_FILE` | — | Cloud desktop set by the deployment; with both a URL and a token it overrides the UI setting |
| `HOB_KIOKU_URL`, `HOB_KIOKU_API_KEY` or `HOB_KIOKU_API_KEY_FILE` | — | Kioku memory service set by the deployment (e.g. `http://127.0.0.1:18920` or `https://kioku.example.com`); with both a URL and a key it overrides the UI setting and makes it read-only |
| `HOB_LOCAL_PI_DIR`, `HOB_LOCAL_KIOKU_CONFIG_DIR`, `HOB_LOCAL_LORE_HOME` | `~/.pi/agent`, `~/.config/kioku`, `~/.lore` | Directories read when you import from this machine in settings |
| `HOB_BACKUP_DIR`, `HOB_BACKUP_PASSWORD` | — | Optional local backup directory and encryption passphrase; overrides the UI setting and makes it read-only |

`HOB_HOME` is grouped by ownership: `system/` (config, keys, engine, memory), `assistants/<id>/` (each assistant's conversation, schedules, jobs and files), `cache/` (regenerable) and `archive/`. Hob uses only this directory: existing pi, Kioku or Lore configuration on the machine is never read automatically, only when you import it in settings (or explicitly configure deployment variables).

## Development

```bash
git clone https://github.com/FFatTiger/hob.git
cd hob
npm install
npm run build && npm start   # run from source, same as the hob command
npm run dev:server   # API server with reload, port 30148
npm run dev:web      # Vite dev server; proxies /api to 30148
npm test
npm run test:visual   # UI screenshot comparison against web/test/visual/__screenshots__/; -- --update re-takes the baselines
npm run typecheck
```

Add `?mock=1` to the dev URL to run the UI against an in-browser fake backend, with no model or server needed. The screenshots and animations in this README are taken that way by `scripts/readme-screenshots.mjs` and `scripts/readme-animations.mjs`.

Stack: Node 22 + TypeScript, Hono with WebSocket live events (SSE fallback), Vite + React with hand-written CSS. The agent engine is the [pi](https://github.com/earendil-works/pi) SDK, running in-process. See [docs/architecture.md](docs/architecture.md) for the design, data layout and tool list (in Chinese).

### Writing and contributing plugins

Official tool plugins (MCP) and OpenCode-compatible provider plugins live in [FFatTiger/hob-plugins](https://github.com/FFatTiger/hob-plugins). To contribute one, fork that repository, add your plugin directory (`plugin.json` plus `mcp.json` or pinned `providers` with `package.json` and `bun.lock`), run `node scripts/build-index.mjs`, test it in Hob as a custom plugin source, and open a pull request. Full schema details and security review rules are in the [plugin contributing guide](https://github.com/FFatTiger/hob-plugins/blob/main/CONTRIBUTING.md).

## License

[Hob Community License](LICENSE): Apache License 2.0 with additional conditions.

- **Free**: using and modifying Hob for yourself, your household or your own organization, commercially or not, and passing on unmodified copies.
- **Needs a commercial license**: offering Hob to third parties as a hosted service, and distributing modified versions or products that include a substantial part of Hob. Forks made to propose changes, and plugins, apps and skills that contain no Hob code, are not affected.
- **Contributions**: by submitting one, you agree that it may be used under this license, under other terms and in commercial products, and that future versions may change the license.

Versions already released under the MIT License remain under it. The [license text](LICENSE) takes precedence over this summary. The bundled noVNC client is licensed under MPL-2.0 and Playwright under Apache-2.0.

This project is linked with and endorses the [LINUX DO community](https://linux.do).

Join the [WeChat community group](https://github.com/FFatTiger/hob/issues/69) for discussions, feedback, and plugin sharing.
