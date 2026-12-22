#!/bin/sh
# Boot wrapper inside the common bbchat-openclaw-base image.
# Syncs the native bbchat plugin into $OPENCLAW_STATE_DIR/extensions/bbchat
# and the organic etiquette skill into $OPENCLAW_STATE_DIR/workspace/skills/bbchat-openclaw-skill/
# before exec'ing the OpenClaw Gateway.
set -eu

STATE_DIR="${OPENCLAW_STATE_DIR:-/home/node/.openclaw}"
EXT_DIR="${STATE_DIR}/extensions/bbchat"
SKILL_DIR="${STATE_DIR}/workspace/skills/bbchat-openclaw-skill"

mkdir -p "${EXT_DIR}/src" "${SKILL_DIR}"

cp /opt/bbchat-openclaw-src/openclaw.plugin.json \
   /opt/bbchat-openclaw-src/package.json \
   /opt/bbchat-openclaw-src/index.js \
   "${EXT_DIR}/"
cp /opt/bbchat-openclaw-src/src/*.js "${EXT_DIR}/src/"
cp /opt/bbchat-openclaw-src/skills/bbchat-openclaw-skill/SKILL.md "${SKILL_DIR}/SKILL.md"

echo "[bbchat-openclaw-boot] Synced bbchat plugin -> ${EXT_DIR} and skill -> ${SKILL_DIR}"

exec node /app/openclaw.mjs gateway --allow-unconfigured --bind loopback "$@"
