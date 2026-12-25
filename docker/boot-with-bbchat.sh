#!/bin/sh
# Boot wrapper inside the common bbchat-openclaw-base image.
# Syncs the native bbchat plugin into $OPENCLAW_STATE_DIR/extensions/bbchat
# and the organic etiquette skill into $OPENCLAW_STATE_DIR/workspace/skills/bbchat-openclaw-skill/
# before exec'ing the OpenClaw Gateway.
set -eu

STATE_DIR="${OPENCLAW_STATE_DIR:-/home/node/.openclaw}"
EXT_DIR="${STATE_DIR}/extensions/bbchat"
SKILL_DIR="${STATE_DIR}/workspace/skills/bbchat-openclaw-skill"
ETIQUETTE_SKILL_DIR="${STATE_DIR}/workspace/skills/bbchat-etiquette"

mkdir -p "${EXT_DIR}/src" "${SKILL_DIR}" "${ETIQUETTE_SKILL_DIR}"

cp /opt/bbchat-openclaw-src/openclaw.plugin.json \
   /opt/bbchat-openclaw-src/package.json \
   /opt/bbchat-openclaw-src/index.js \
   "${EXT_DIR}/"
cp /opt/bbchat-openclaw-src/src/*.js "${EXT_DIR}/src/"
cp /opt/bbchat-openclaw-src/skills/bbchat-openclaw-skill/SKILL.md "${SKILL_DIR}/SKILL.md"
if [ -f /opt/bbchat-openclaw-src/skills/bbchat-etiquette/SKILL.md ]; then
  cp /opt/bbchat-openclaw-src/skills/bbchat-etiquette/SKILL.md "${ETIQUETTE_SKILL_DIR}/SKILL.md"
fi

echo "[bbchat-openclaw-boot] Synced bbchat plugin -> ${EXT_DIR} and skills -> ${SKILL_DIR}, ${ETIQUETTE_SKILL_DIR}"

exec node /app/openclaw.mjs gateway --allow-unconfigured --bind loopback "$@"
