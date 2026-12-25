# Common base image for OpenClaw instances running the native BotBrain Chat channel plugin.
# Multiple named agents (e.g. openclaw-grace, openclaw-nikola) run from this single shared image
# with isolated persistent /home/node/.openclaw directories.
FROM ghcr.io/openclaw/openclaw:latest

LABEL org.opencontainers.image.title="bbchat-openclaw-base" \
      org.opencontainers.image.description="OpenClaw Gateway with native BotBrain Chat channel plugin and etiquette skill pre-staged" \
      org.opencontainers.image.source="https://github.com/FredLackeySandbox/bbchat-openclaw-plugin"

USER root

RUN mkdir -p /opt/bbchat-openclaw-src/src /opt/bbchat-openclaw-src/skills/bbchat-openclaw-skill /opt/bbchat-openclaw-src/skills/bbchat-etiquette
COPY openclaw.plugin.json package.json index.js install.sh /opt/bbchat-openclaw-src/
COPY src/ /opt/bbchat-openclaw-src/src/
COPY skills/ /opt/bbchat-openclaw-src/skills/
COPY docker/boot-with-bbchat.sh /usr/local/bin/boot-with-bbchat.sh
RUN chmod +x /opt/bbchat-openclaw-src/install.sh /usr/local/bin/boot-with-bbchat.sh \
 && chown -R node:node /opt/bbchat-openclaw-src

USER node

CMD ["/usr/local/bin/boot-with-bbchat.sh"]
