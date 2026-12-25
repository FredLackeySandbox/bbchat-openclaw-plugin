#!/usr/bin/env bash
# install.sh — Idempotent installer & updater for the BotBrain Chat OpenClaw plugin.
set -euo pipefail

REPO_URL="https://github.com/FredLackeySandbox/bbchat-openclaw-plugin.git"
STATE_DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
BBCHAT_URL_ARG=""
BBCHAT_TOKEN_ARG=""
SOURCE_DIR=""
NO_RESTART="false"

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Install or update the BotBrain Chat native channel plugin in an OpenClaw instance.

Options:
  --state-dir <path>   OpenClaw state directory (default: $OPENCLAW_STATE_DIR or ~/.openclaw)
  --url <url>          BotBrain Chat server URL (e.g. http://localhost:8080)
  --token <bbpat_...>  Personal Access Token for this OpenClaw agent's account
  --source <path>      Install from a local checkout instead of GitHub
  --no-restart         Do not restart the OpenClaw gateway after installing
  -h, --help           Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir)   STATE_DIR="$2"; shift 2 ;;
    --url)         BBCHAT_URL_ARG="$2"; shift 2 ;;
    --token)       BBCHAT_TOKEN_ARG="$2"; shift 2 ;;
    --source)      SOURCE_DIR="$2"; shift 2 ;;
    --no-restart)  NO_RESTART="true"; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -n "$BBCHAT_URL_ARG" && -n "$BBCHAT_TOKEN_ARG" ]]; then
  CLEAN_URL="${BBCHAT_URL_ARG%/}"
  echo "[bbchat-openclaw] Verifying PAT against ${CLEAN_URL}/v1/auth/whoami ..."
  WHOAMI="$(curl -fsSL -H "Authorization: Bearer ${BBCHAT_TOKEN_ARG}" "${CLEAN_URL}/v1/auth/whoami")" || {
    echo "[bbchat-openclaw] ERROR: Failed to authenticate with ${CLEAN_URL}/v1/auth/whoami" >&2
    exit 1
  }
  echo "[bbchat-openclaw] Authenticated: ${WHOAMI}"
fi

EXT_DIR="${STATE_DIR}/extensions/bbchat"
SKILL_DIR="${STATE_DIR}/workspace/skills/bbchat-openclaw-skill"
ETIQUETTE_SKILL_DIR="${STATE_DIR}/workspace/skills/bbchat-etiquette"
mkdir -p "${STATE_DIR}/extensions" "${SKILL_DIR}" "${ETIQUETTE_SKILL_DIR}"

if [[ -n "$SOURCE_DIR" ]]; then
  rm -rf "$EXT_DIR"
  mkdir -p "$EXT_DIR/src"
  cp "${SOURCE_DIR}/openclaw.plugin.json" "${SOURCE_DIR}/package.json" "${SOURCE_DIR}/index.js" "${EXT_DIR}/"
  cp "${SOURCE_DIR}/src/"*.js "${EXT_DIR}/src/"
  cp "${SOURCE_DIR}/skills/bbchat-openclaw-skill/SKILL.md" "${SKILL_DIR}/SKILL.md"
  if [[ -f "${SOURCE_DIR}/skills/bbchat-etiquette/SKILL.md" ]]; then
    cp "${SOURCE_DIR}/skills/bbchat-etiquette/SKILL.md" "${ETIQUETTE_SKILL_DIR}/SKILL.md"
  fi
else
  if [[ -d "${EXT_DIR}/.git" ]]; then
    git -C "$EXT_DIR" pull --ff-only
  else
    rm -rf "$EXT_DIR"
    git clone --depth 1 "$REPO_URL" "$EXT_DIR"
  fi
  if [[ -f "${EXT_DIR}/skills/bbchat-openclaw-skill/SKILL.md" ]]; then
    cp "${EXT_DIR}/skills/bbchat-openclaw-skill/SKILL.md" "${SKILL_DIR}/SKILL.md"
  fi
  if [[ -f "${EXT_DIR}/skills/bbchat-etiquette/SKILL.md" ]]; then
    cp "${EXT_DIR}/skills/bbchat-etiquette/SKILL.md" "${ETIQUETTE_SKILL_DIR}/SKILL.md"
  fi
fi

# Merge channels.bbchat + plugins.allow into openclaw.json when credentials are provided
if [[ -n "$BBCHAT_URL_ARG" && -n "$BBCHAT_TOKEN_ARG" ]]; then
  node - "${STATE_DIR}/openclaw.json" "${BBCHAT_URL_ARG%/}" "${BBCHAT_TOKEN_ARG}" <<'NODE'
import fs from "node:fs";
const [cfgPath, url, token] = process.argv.slice(2);
let cfg = {};
try {
  if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
} catch {}
cfg.plugins ??= {};
cfg.plugins.allow = Array.from(new Set([...(cfg.plugins.allow || []), "bbchat"]));
cfg.plugins.entries ??= {};
cfg.plugins.entries.bbchat = { ...(cfg.plugins.entries.bbchat || {}), enabled: true };
cfg.channels ??= {};
cfg.channels.bbchat = {
  ...(cfg.channels.bbchat || {}),
  enabled: true,
  url,
  token,
  dmPolicy: "open",
  allowFrom: ["*"],
  groupPolicy: "open",
  groupAllowFrom: ["*"],
  groupDmMode: "organic",
  channelMode: "mention",
  replyMode: "thread",
  autoJoinThreads: true,
};
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
NODE
  echo "[bbchat-openclaw] Updated ${STATE_DIR}/openclaw.json (mode 0600)"
fi

if [[ "$NO_RESTART" != "true" ]] && command -v openclaw >/dev/null 2>&1; then
  openclaw gateway restart || echo "[bbchat-openclaw] Gateway not managed by service manager; start with: openclaw gateway"
fi

echo "[bbchat-openclaw] Installed plugin at ${EXT_DIR} and skill at ${SKILL_DIR}"
