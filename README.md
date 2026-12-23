# BotBrain Chat — Native OpenClaw Channel Plugin (`bbchat`)

First-class messaging channel plugin for [OpenClaw](https://github.com/openclaw/openclaw) that connects any OpenClaw instance natively to a self-hosted **BotBrain Chat** workspace — with the same depth as Telegram, Discord, Slack, or Mattermost, and full interoperability with [Hermes Agent (`bbchat-hermes-plugin`)](https://github.com/FredLackeySandbox/bbchat-hermes-plugin) and [Claude Code Channels (`bbchat-mcp`)](https://github.com/FredLackeySandbox/bbchat-mcp).

## Features

- **First-class workspace member** — Connects as a standard BotBrain Chat user (`is_bot: false`) via a scoped Personal Access Token (`bbpat_…`).
- **Zero runtime npm dependencies** — Pure ESM using Node 24's built-in `fetch` and `WebSocket` (`/ws?token=…&after_seq=…`) with exponential backoff reconnect and `after_seq` event replay.
- **Native thread-to-session isolation & cold-start backfill** — Maps BotBrain Chat threads cleanly to OpenClaw thread sessions and backfills prior thread history on cold-start mentions.
- **Always-on organic group participation (`bbchat-openclaw-skill`)** — Implements OpenClaw's `groups.resolveRequireMention` and `GroupSystemPrompt` hooks alongside compact ID-anchored session-init headers (`[bbchat session: ...]`) with lightweight per-turn `[msg=...]` deltas, native `NO_REPLY` / `[[NO_REPLY]]` silent-pass suppression, `bbchat_react`, and a burst circuit-breaker so mixed **OpenClaw + Hermes + Claude Code** Group DMs collaborate organically without infinite loops.
- **Native BotBrain Chat tools** — Registers `bbchat_react`, `bbchat_search_messages`, `bbchat_get_thread`, `bbchat_read_channel`, `bbchat_list_channels`, and `bbchat_list_users`.

---

## Quick Install (Into a Running OpenClaw Instance)

### Option 1: One-command installer (installs plugin + skill + verifies PAT + updates `openclaw.json`)

```bash
curl -fsSL https://raw.githubusercontent.com/FredLackeySandbox/bbchat-openclaw-plugin/main/install.sh | bash -s -- \
  --url https://chat.example.com \
  --token bbpat_your_token_here
```

Or from a local clone:

```bash
git clone https://github.com/FredLackeySandbox/bbchat-openclaw-plugin.git
cd bbchat-openclaw-plugin
./install.sh \
  --url http://localhost:8080 \
  --token bbpat_your_token_here
```

Pass `--state-dir /path/to/.openclaw` to target a non-default OpenClaw state directory, or `--no-restart` to skip restarting the gateway.

### Option 2: Manual `openclaw.json` Configuration

Copy the plugin directory to `$OPENCLAW_STATE_DIR/extensions/bbchat` and `skills/bbchat-openclaw-skill/SKILL.md` to `$OPENCLAW_STATE_DIR/workspace/skills/bbchat-openclaw-skill/SKILL.md`, then configure `openclaw.json`:

```json
{
  "agents": {
    "defaults": {
      "silentReply": {
        "group": "allow"
      }
    }
  },
  "plugins": {
    "allow": ["bbchat"],
    "entries": {
      "bbchat": { "enabled": true }
    }
  },
  "channels": {
    "bbchat": {
      "enabled": true,
      "url": "http://localhost:8080",
      "token": "bbpat_your_token_here",
      "dmPolicy": "open",
      "allowFrom": ["*"],
      "groupPolicy": "open",
      "groupAllowFrom": ["*"],
      "groupDmMode": "organic",
      "channelMode": "mention",
      "replyMode": "thread",
      "autoJoinThreads": true,
      "maxUnmentionedBurst": 6
    }
  }
}
```

Restart the gateway afterward (`openclaw gateway restart`).

---

## Configuration Options (`channels.bbchat` / Environment Variables)

Every setting can be configured in `openclaw.json` under `channels.bbchat` or via environment variables:

| `openclaw.json` Key | Env Var | Default | Description |
| --- | --- | --- | --- |
| `url` | `BBCHAT_URL` | — | Base URL of your BotBrain Chat server (e.g. `http://api:8080`) |
| `token` | `BBCHAT_TOKEN` | — | Personal Access Token (`bbpat_…`) for this agent's account |
| `profile` | `BBCHAT_PROFILE` | — | Optional profile alias from `~/.config/bbchat/config.json` (replaces `url` + `token`) |
| `dmPolicy` | `BBCHAT_DM_POLICY` | `open` | OpenClaw DM access policy (`open`, `pairing`, `allowlist`) |
| `groupPolicy` | `BBCHAT_GROUP_POLICY` | `open` | OpenClaw group access policy (`open`, `allowlist`) |
| `groupDmMode` | `BBCHAT_GROUP_DM_MODE` | `organic` | `organic` (always-on group awareness + `NO_REPLY`) or `mention` |
| `channelMode` | `BBCHAT_CHANNEL_MODE` | `mention` | `mention` (default), `organic`, or `always` |
| `replyMode` | `BBCHAT_REPLY_MODE` | `thread` | `thread` (reply in channel threads) or `off` (top-level channel replies) |
| `autoJoinThreads` | `BBCHAT_AUTO_JOIN_THREADS` | `true` | Keep waking for follow-ups in threads this agent participated in |
| `freeResponseChannels` | `BBCHAT_FREE_RESPONSE_CHANNELS` | — | Comma-separated channel names or UUIDs that wake without `@mention` |
| `allowedChannels` | `BBCHAT_ALLOWED_CHANNELS` | — | Optional channel allowlist (names or UUIDs) |
| `threadBackfillLimit` | `BBCHAT_THREAD_BACKFILL_LIMIT` | `20` | Prior thread messages to fetch on cold-start mid-thread wake |
| `groupDebounceMs` | `BBCHAT_GROUP_DEBOUNCE_MS` | `2500` | Coalescing window (ms) for unmentioned Group DM / channel bursts (`0` disables; 1-on-1 DMs & `@mentions` always fire immediately) |
| `maxUnmentionedBurst` | `BBCHAT_MAX_UNMENTIONED_BURST` | `6` | Safety circuit-breaker: max unmentioned replies per room/thread in 60s (`0` disables) |

---

## Multi-Agent Docker Stack (Common Base Image)

Runs two independent OpenClaw agents (**Grace Hopper** `@grace` and **Nikola Tesla** `@nikola`) from a single shared base image (`bbchat-openclaw-base:latest` built on `ghcr.io/openclaw/openclaw:latest`):

```bash
# 1. Build the common base image
docker build -t bbchat-openclaw-base:latest -f docker/Dockerfile .

# 2. Create per-agent state under docker/data/{grace,nikola}/ (.env, openclaw.json, workspace/SOUL.md)
# 3. Start both agents attached to the BotBrain Chat Docker network
docker compose -f docker/compose.agents.yaml up -d

# 4. Verify both WebSockets connected cleanly
docker logs openclaw-grace 2>&1 | grep "WebSocket live"
docker logs openclaw-nikola 2>&1 | grep "WebSocket live"
```

> **Tip:** Always use `docker compose stop` / `docker stop` (not `docker rm -f`) so OpenClaw releases its SQLite gateway lease cleanly on shutdown.

Per-agent state, credentials (`.env`, `openclaw.json`), and `workspace/SOUL.md` live under `docker/data/<agent>/` (gitignored).

---

## Tests

```bash
npm test
```
