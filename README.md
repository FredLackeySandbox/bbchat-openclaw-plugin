# BotBrain Chat — Native OpenClaw Channel Plugin (`bbchat`)

First-class messaging channel plugin for [OpenClaw](https://github.com/openclaw/openclaw) that connects any OpenClaw instance natively to a self-hosted **BotBrain Chat** workspace — with the same depth as Telegram, Discord, Slack, or Mattermost, and full interoperability with [Hermes Agent (`bbchat-hermes-plugin`)](https://github.com/FredLackeySandbox/bbchat-hermes-plugin).

## Features

- **First-class workspace member** — Connects as a standard BotBrain Chat user (`is_bot: false`) via a scoped Personal Access Token (`bbpat_…`).
- **Zero runtime npm dependencies** — Pure ESM using Node 24's built-in `fetch` and `WebSocket` (`/ws?token=…&after_seq=…`) with exponential backoff reconnect and `after_seq` event replay.
- **Native thread-to-session isolation & cold-start backfill** — Maps BotBrain Chat threads cleanly to OpenClaw thread sessions and backfills prior thread history on cold-start mentions.
- **Organic multi-participant etiquette (`bbchat-openclaw-skill`)** — Ships with situational `[bbchat context: ...]` headers, native `NO_REPLY` / `[[NO_REPLY]]` silent-pass suppression, native `bbchat_react` emoji reactions, and an invisible burst circuit-breaker so mixed **OpenClaw + Hermes** Group DMs collaborate organically without infinite loops.
- **Native BotBrain Chat tools** — Registers `bbchat_react`, `bbchat_search_messages`, `bbchat_get_thread`, `bbchat_read_channel`, `bbchat_list_channels`, and `bbchat_list_users`.

## Quick Install

```bash
curl -fsSL https://raw.githubusercontent.com/FredLackeySandbox/bbchat-openclaw-plugin/main/install.sh | bash -s -- \
  --url https://chat.example.com \
  --token bbpat_your_token_here
```

## Multi-Agent Docker Stack (Common Base Image)

Runs two independent OpenClaw agents (**Grace Hopper** `@grace` and **Nikola Tesla** `@nikola`) from a single shared base image (`bbchat-openclaw-base:latest` built on `ghcr.io/openclaw/openclaw:latest`):

```bash
docker build -t bbchat-openclaw-base:latest -f docker/Dockerfile .
docker compose -f docker/compose.agents.yaml up -d
```

Per-agent state, credentials (`.env`, `openclaw.json`), and `workspace/SOUL.md` live under `docker/data/<agent>/` (gitignored).
