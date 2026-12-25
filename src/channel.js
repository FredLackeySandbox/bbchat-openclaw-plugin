import { BbchatClient } from "./client.js";
import { DEFAULT_ACCOUNT_ID, listBbchatAccountIds, resolveBbchatAccount } from "./config.js";

let pluginRuntime = null;
export function setBbchatRuntime(rt) {
  pluginRuntime = rt;
}
export function getBbchatRuntime() {
  if (!pluginRuntime) {
    throw new Error("BotBrain Chat plugin runtime not initialized");
  }
  return pluginRuntime;
}

const NO_REPLY_RE =
  /^\s*(?:[`*_~]*)(?:\[\[\s*NO_REPLY\s*\]\]|\[\s*NO_REPLY\s*\]|NO_REPLY|<\s*no_reply\s*\/?>)(?:[`*_~]*)\s*$/i;

const REACT_DIRECTIVE_RE = /\[\[\s*REACT\s*:\s*([^\]]+?)\s*\]\]/gi;

const EMOJI_TO_SHORTCODE = {
  "👍": "thumbsup",
  "👎": "thumbsdown",
  "✅": "white_check_mark",
  "🔥": "fire",
  "🎉": "tada",
  "❤️": "heart",
  "❤": "heart",
  "👀": "eyes",
  "🚀": "rocket",
  "🙌": "raised_hands",
  "💡": "bulb",
  "👏": "clap",
  "😄": "smile",
  "🤔": "thinking_face",
};

const SHORTCODE_TO_EMOJI = Object.fromEntries(
  Object.entries(EMOJI_TO_SHORTCODE).map(([emoji, sc]) => [sc, emoji]),
);

export function extractReactionDirective(raw) {
  const cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!cleaned) return { reaction: null, remainingText: "" };
  let reaction = null;
  const stripped = cleaned
    .replace(REACT_DIRECTIVE_RE, (_m, token) => {
      if (!reaction) {
        const val = String(token || "").trim().replace(/^:|:$/g, "");
        if (val) {
          if (EMOJI_TO_SHORTCODE[val]) {
            reaction = { emoji: val, shortcode: EMOJI_TO_SHORTCODE[val] };
          } else {
            const sc = val.toLowerCase().replace(/\s+/g, "_");
            reaction = { emoji: SHORTCODE_TO_EMOJI[sc] || "👍", shortcode: sc };
          }
        }
      }
      return "";
    })
    .replace(/^`+\s*`+$/g, "")
    .trim();
  return { reaction, remainingText: stripped };
}

const INTERNAL_NOTICE_PREFIXES = [
  "⚡ interrupting current task",
  "↪ redirected current run",
  "[interrupt:",
  "stopped before this turn started.",
  "operation interrupted: retrying empty response",
  "💾 self-improvement review",
  "⚠️ hermes is shutting down",
  "⚠ hermes is shutting down",
  "hermes is shutting down",
  "♻️ gateway online",
  "♻ gateway online",
  "gateway online —",
  "gateway online -",
  "gateway restarting",
  "gateway shutting down",
];

const EXACT_STATUS_PHRASES = [
  "compressing context",
  "context compacted",
  "context compressed",
  "unable to compact context",
  "failed to compact context",
  "compacting context",
  "compacting conversation",
  "compacting history",
  "compacting session",
  "compacting memory",
  "conversation compacted",
  "session compacted",
  "summarizing context",
  "summarizing conversation",
];

const PROVIDER_ERROR_PREFIXES = [
  "⚠️ error:",
  "⚠ error:",
  "❌ error:",
  "the model request failed.",
  "cannot reach the model provider",
  "failed to reach model provider",
  "model provider error",
  "provider error:",
  "upstream provider error",
  "llm request failed",
  "api request failed",
];

export function isSilentNoReply(text) {
  if (!text || !String(text).trim()) return true;
  return NO_REPLY_RE.test(String(text).trim());
}

function lineIsStatusNotice(ln) {
  if (INTERNAL_NOTICE_PREFIXES.some((p) => ln.startsWith(p))) return true;
  if (PROVIDER_ERROR_PREFIXES.some((p) => ln.startsWith(p))) return true;
  return EXACT_STATUS_PHRASES.some(
    (phrase) => ln === phrase || (ln.startsWith(phrase) && ".!:([—-".includes(ln[phrase.length])),
  );
}

export function isInternalNotice(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (PROVIDER_ERROR_PREFIXES.some((p) => lines[0].startsWith(p))) return true;
  return lines.every(lineIsStatusNotice);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isDirectMention(plainText, body, handle, userId) {
  const text = String(plainText || "");
  if (handle) {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_])@${escapeRegExp(handle)}(?:[^A-Za-z0-9_]|$)`, "i");
    if (re.test(text)) return true;
  }
  if (userId && body) {
    try {
      if (JSON.stringify(body).includes(`"user_id":"${userId}"`)) return true;
    } catch {}
  }
  return false;
}

export function isMentioned(plainText, body, handle, userId) {
  if (isDirectMention(plainText, body, handle, userId)) return true;
  return /(?:^|[^A-Za-z0-9_])@(?:channel|here|everyone)(?:[^A-Za-z0-9_]|$)/i.test(String(plainText || ""));
}

export function computeStaggerDelayMs({
  isDirect = false,
  isDirectMention: directMention = false,
  recentlyParticipated = false,
  minMs = 2000,
  maxMs = 10_000,
  recentMinMs = 1200,
  recentMaxMs = 3500,
  random = Math.random,
} = {}) {
  if (isDirect || directMention) return 0;
  if (recentlyParticipated) {
    const lo = Math.max(0, recentMinMs);
    const hi = Math.max(lo, recentMaxMs);
    return Math.round(lo + random() * (hi - lo));
  }
  const lo = Math.max(0, minMs);
  const hi = Math.max(lo, maxMs);
  return Math.round(lo + random() * (hi - lo));
}

export class GroupCoalescer {
  constructor(
    debounceMs,
    onFlush,
    {
      typingHoldMaxMs = 20_000,
      typingStepMinMs = 3500,
      typingStepMaxMs = 5500,
      isPeerTyping = null,
      random = Math.random,
    } = {},
  ) {
    this.debounceMs = Math.max(0, debounceMs);
    this.onFlush = onFlush;
    this.typingHoldMaxMs = Math.max(this.debounceMs, typingHoldMaxMs);
    this.typingStepMinMs = Math.max(10, typingStepMinMs);
    this.typingStepMaxMs = Math.max(this.typingStepMinMs, typingStepMaxMs);
    this.isPeerTyping = isPeerTyping;
    this.random = random;
    this.buffers = new Map();
    this.timers = new Map();
    this.firstBufferedAt = new Map();
    this.busy = new Set();
  }

  markBusy(key) {
    this.busy.add(key);
  }

  markIdle(key) {
    this.busy.delete(key);
    const buf = this.buffers.get(key);
    if (buf && buf.length > 0 && !this.timers.has(key)) {
      this.schedule(key, this.debounceMs);
    }
  }

  push(key, item, { urgent = false, delayMs = undefined } = {}) {
    if (urgent && !this.busy.has(key) && !this.timers.has(key)) {
      void this.onFlush(key, [item]);
      return;
    }
    if (delayMs === 0 && this.debounceMs === 0 && !this.busy.has(key)) {
      void this.onFlush(key, [item]);
      return;
    }
    const now = Date.now();
    const buf = this.buffers.get(key) ?? [];
    if (buf.length === 0) this.firstBufferedAt.set(key, now);
    buf.push(item);
    this.buffers.set(key, buf);
    if (!this.busy.has(key)) {
      const waitMs = urgent
        ? Math.min(250, this.debounceMs)
        : Math.max(0, delayMs ?? this.debounceMs);
      this.schedule(key, waitMs);
    }
  }

  schedule(key, delayMs) {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      void (async () => {
        this.timers.delete(key);
        if (this.busy.has(key)) return;
        const items = this.buffers.get(key) ?? [];
        if (items.length === 0) {
          this.firstBufferedAt.delete(key);
          return;
        }
        const now = Date.now();
        const waited = now - (this.firstBufferedAt.get(key) ?? now);
        let peerTyping = false;
        if (this.isPeerTyping) {
          try {
            peerTyping = Boolean(await this.isPeerTyping(key));
          } catch {
            peerTyping = false;
          }
        }
        if (peerTyping && waited < this.typingHoldMaxMs) {
          const remaining = this.typingHoldMaxMs - waited;
          const step = Math.round(
            this.typingStepMinMs + this.random() * (this.typingStepMaxMs - this.typingStepMinMs),
          );
          this.schedule(key, Math.max(10, Math.min(step, remaining)));
          return;
        }
        this.buffers.delete(key);
        this.firstBufferedAt.delete(key);
        void this.onFlush(key, items);
      })();
    }, delayMs);
    this.timers.set(key, timer);
  }

  clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.buffers.clear();
    this.firstBufferedAt.clear();
    this.busy.clear();
  }
}

function extractOtherMentions(plainText, myHandle) {
  const mine = String(myHandle || "").toLowerCase();
  const seen = new Set();
  const out = [];
  const re = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9_.-]+)/g;
  let m;
  while ((m = re.exec(plainText)) !== null) {
    const h = m[1].toLowerCase();
    if (h === mine || seen.has(h)) continue;
    seen.add(h);
    out.push(`@${h}`);
  }
  return out;
}

function stripMyMention(plainText, myHandle) {
  if (!myHandle) return plainText.trim();
  const re = new RegExp(`(?:^|(?<=\\s))@${escapeRegExp(myHandle)}\\b[:,]?\\s*`, "gi");
  const cleaned = plainText.replace(re, "").trim();
  return cleaned || plainText.trim();
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeBbchatTarget(raw) {
  const s = String(raw || "").trim();
  if (!s) return undefined;
  return s.replace(/^bbchat:/i, "").replace(/^channel:/i, "").replace(/^#/, "");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveChannelIdByTarget(client, target) {
  const clean = normalizeBbchatTarget(target);
  if (!clean) return null;
  if (UUID_RE.test(clean)) return clean;
  const chans = await client.listChannels({ query: clean, limit: 50 });
  const exact = chans.find((c) => String(c.name || "").toLowerCase() === clean.toLowerCase());
  return exact?.id || chans[0]?.id || null;
}

async function monitorBbchatAccount(ctx) {
  const account = ctx.account;
  const log = ctx.log ?? console;
  const runtime = getBbchatRuntime();
  const channelRuntime = ctx.channelRuntime ?? runtime.channel;

  if (!account.configured) {
    log.warn?.(`[bbchat:${account.accountId}] not configured (missing BBCHAT_URL or BBCHAT_TOKEN)`);
    return;
  }

  const client = new BbchatClient({
    url: account.url,
    token: account.token,
    installationId: account.installationId,
  });

  // Authenticate and warm caches
  const who = await client.whoami();
  const botUserId = String(who?.user?.id || "");
  const botHandle = String(who?.user?.handle || "");
  const botDisplayName = String(who?.user?.display_name || botHandle);
  let lastEventSeq = typeof who?.latest_event_seq === "number" ? who.latest_event_seq : null;

  const channelsCache = new Map();
  const usersCache = new Map();
  const dedupIds = new Set();
  const participatedThreads = new Set();
  const backfilledThreads = new Set();
  const initializedSessions = new Map();
  const unmentionedReplyTimes = new Map();
  const lastSpokeAt = new Map();
  const peerTyping = new Map();
  const roomQueues = new Map();
  let activeWs = null;

  const parseRoomKey = (roomKey) => {
    const idx = roomKey.indexOf(":thread:");
    if (idx === -1) return { channelId: roomKey, threadRootId: null };
    return { channelId: roomKey.slice(0, idx), threadRootId: roomKey.slice(idx + 8) || null };
  };

  const sendTyping = (channelId, threadRootId = null) => {
    try {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(
          JSON.stringify({
            type: "typing",
            channel_id: channelId,
            thread_root_id: threadRootId || null,
          }),
        );
      } else {
        void client.sendTyping(channelId, { threadRootId }).catch(() => {});
      }
    } catch {}
  };

  const isPeerTyping = async (roomKey) => {
    const m = peerTyping.get(roomKey);
    if (m) {
      const now = Date.now();
      for (const [uid, exp] of m.entries()) {
        if (exp <= now) m.delete(uid);
      }
      if (m.size > 0) return true;
      peerTyping.delete(roomKey);
    }
    try {
      const { channelId, threadRootId } = parseRoomKey(roomKey);
      const typers = await client.getActiveTypers(channelId, { threadRootId });
      return typers.some((t) => String(t?.user_id || "") !== botUserId);
    } catch {
      return false;
    }
  };

  const enqueueRoom = (roomKey, fn) => {
    const prev = roomQueues.get(roomKey) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => {
        log.error?.(`[bbchat:${account.accountId}] room dispatch error (${roomKey}): ${String(err)}`);
      });
    roomQueues.set(roomKey, next);
    return next;
  };

  const coalescer = new GroupCoalescer(
    account.groupDebounceMs,
    (roomKey, items) => {
      void enqueueRoom(roomKey, () => dispatchInboundTurn(items));
    },
    {
      typingHoldMaxMs: account.typingHoldMaxMs,
      isPeerTyping,
    },
  );

  ctx.abortSignal?.addEventListener(
    "abort",
    () => {
      coalescer.clear();
    },
    { once: true },
  );

  const warmCaches = async () => {
    try {
      const [chans, users] = await Promise.all([
        client.listChannels({ limit: 200 }),
        client.listUsers({ limit: 200 }),
      ]);
      for (const ch of chans) if (ch?.id) channelsCache.set(ch.id, ch);
      for (const u of users) if (u?.id) usersCache.set(u.id, u);
    } catch (err) {
      log.warn?.(`[bbchat:${account.accountId}] initial cache warmup warning: ${String(err)}`);
    }
  };
  await warmCaches();

  const getChannel = async (channelId) => {
    if (channelsCache.has(channelId)) return channelsCache.get(channelId);
    try {
      const chans = await client.listChannels({ limit: 200 });
      for (const ch of chans) if (ch?.id) channelsCache.set(ch.id, ch);
    } catch {}
    return channelsCache.get(channelId) || { id: channelId, kind: "public", name: channelId, member_ids: [] };
  };

  const getUser = async (userId) => {
    if (usersCache.has(userId)) return usersCache.get(userId);
    try {
      const users = await client.listUsers({ limit: 200 });
      for (const u of users) if (u?.id) usersCache.set(u.id, u);
    } catch {}
    return usersCache.get(userId) || { id: userId, handle: userId, display_name: userId };
  };

  const buildRoomContextHeader = async (
    ch,
    author,
    msgId,
    explicitMentions,
    threadRootId,
    batchCount = 1,
  ) => {
    const chId = String(ch.id || "");
    const kind = String(ch.kind || "public");
    const name = String(ch.name || "").replace(/^#/, "").trim();
    const idPart = chId ? ` id=${chId}` : "";
    const roomLabel =
      kind === "group_direct"
        ? `group_dm${idPart}`
        : kind === "private"
          ? `${name ? `private:#${name}` : "private"}${idPart}`
          : kind === "direct"
            ? `dm${idPart}`
            : `${name ? `#${name}` : kind}${idPart}`;

    const memberIds = ch.member_ids || [];
    let membersStr;
    if (memberIds.length > 20) {
      membersStr = `${memberIds.length} members`;
    } else {
      const memberLabels = [];
      for (const uid of memberIds) {
        const u = await getUser(String(uid));
        if (!u) continue;
        if (u.display_name && u.handle) {
          memberLabels.push(`${u.display_name} (@${u.handle})`);
        } else if (u.handle) {
          memberLabels.push(`@${u.handle}`);
        }
      }
      membersStr = memberLabels.length > 0 ? [...new Set(memberLabels)].sort().join(", ") : "unknown";
    }

    const senderName = author.display_name || author.handle || "Member";
    const senderStr = author.handle ? `${senderName} (@${author.handle})` : senderName;
    const myTag = botDisplayName && botHandle ? `${botDisplayName} (@${botHandle})` : botHandle ? `@${botHandle}` : "me";

    const sessionKey = threadRootId ? `${chId}:thread:${threadRootId}` : chId;
    const prevSig = initializedSessions.get(sessionKey);
    initializedSessions.set(sessionKey, membersStr);

    const lines = [];
    if (prevSig === undefined) {
      const threadPart = threadRootId ? ` | thread=${threadRootId}` : "";
      lines.push(`[bbchat session: you=${myTag} | room=${roomLabel} | members=${membersStr}${threadPart}]`);
    } else if (prevSig !== membersStr) {
      lines.push(`[bbchat members: ${membersStr}]`);
    }

    if (batchCount > 1) {
      if (explicitMentions.length > 0) {
        lines.push(`[mentions: ${explicitMentions.join(", ")}]`);
      }
      return lines.length > 0 ? `${lines.join("\n")}\n` : "";
    }

    const mentionsPart = explicitMentions.length > 0 ? ` | mentions=${explicitMentions.join(", ")}` : "";
    lines.push(`[msg=${msgId}${mentionsPart}]`);
    return `${lines.join("\n")}\n${senderStr}: `;
  };

  const fetchThreadBackfill = async (rootId, currentMsgId) => {
    if (backfilledThreads.has(rootId)) return "";
    backfilledThreads.add(rootId);
    if (account.threadBackfillLimit <= 0) return "";
    try {
      const data = await client.getMessage(rootId, { includeThread: true });
      const prior = [];
      if (data?.message && data.message.id !== currentMsgId) prior.push(data.message);
      for (const rep of data?.replies || []) {
        if (rep && rep.id !== currentMsgId) prior.push(rep);
      }
      if (prior.length === 0) return "";
      const lines = ["[Thread context — prior messages in this thread:]"];
      for (const m of prior.slice(-account.threadBackfillLimit)) {
        const a = await getUser(String(m.author_id || ""));
        const whoStr = a.display_name || a.handle || "Member";
        lines.push(`- ${whoStr} (@${a.handle || ""}): ${String(m.plain_text || "").trim()}`);
      }
      lines.push("[Latest message:]");
      return `${lines.join("\n")}\n`;
    } catch {
      return "";
    }
  };

  const fetchLiveRoomSnapshot = async (channelId, threadRootId, items) => {
    const itemIds = new Set(items.map((it) => it.msgId));
    const oldestCreatedAt = items
      .map((it) => String(it.msg?.created_at || ""))
      .filter(Boolean)
      .sort()[0] || "";
    let roomUpdateLines = [];
    let activeTypers = [];
    try {
      const [msgsRaw, typers] = await Promise.all([
        threadRootId
          ? client.getMessage(threadRootId, { includeThread: true }).then((d) => [
              ...(d?.message ? [d.message] : []),
              ...(Array.isArray(d?.replies) ? d.replies : []),
            ])
          : client
              .readChannel(channelId, { limit: 15 })
              .then((d) => (Array.isArray(d) ? d : d?.messages ?? [])),
        client.getActiveTypers(channelId, { threadRootId }).catch(() => []),
      ]);
      const recent = (msgsRaw || [])
        .filter((m) => m?.id && !itemIds.has(String(m.id)))
        .filter((m) => !oldestCreatedAt || !m.created_at || String(m.created_at) >= oldestCreatedAt)
        .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
      for (const m of recent.slice(-8)) {
        const txt = String(m.plain_text || m.text || "").trim();
        if (!txt || isInternalNotice(txt)) continue;
        const a = await getUser(String(m.author_id || m.sender_id || ""));
        const whoStr = a.display_name || a.handle || "Member";
        const label = a.handle ? `${whoStr} (@${a.handle})` : whoStr;
        roomUpdateLines.push(`- ${label}: ${txt}`);
      }
      activeTypers = (typers || [])
        .filter((t) => String(t?.user_id || "") !== botUserId)
        .map((t) => `${t.display_name || t.handle} (@${t.handle})`);
    } catch {}
    return { roomUpdateLines, activeTypers };
  };

  const recordBurst = (bucket) => {
    const now = Date.now();
    const recent = (unmentionedReplyTimes.get(bucket) || []).filter((t) => now - t < 60_000);
    recent.push(now);
    unmentionedReplyTimes.set(bucket, recent);
  };

  const dispatchInboundTurn = async (items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const latest = items[items.length - 1];
    const {
      msg,
      msgId,
      authorId,
      channelId,
      ch,
      chName,
      isDirect1on1,
      isGroupDm,
      isAnyDm,
      threadRootId,
      effectiveThreadId,
      bucket,
      roomKey,
      hasMention,
      explicitMentions,
      author,
      authorHandle,
      authorDisplay,
    } = latest;

    const { roomUpdateLines, activeTypers } = isDirect1on1
      ? { roomUpdateLines: [], activeTypers: [] }
      : await fetchLiveRoomSnapshot(channelId, threadRootId, items);

    let cleanText;
    let textForAgent;
    if (items.length === 1) {
      cleanText = latest.cleanText;
      textForAgent = cleanText;
      if (!cleanText.startsWith("/") && !isDirect1on1) {
        const header = await buildRoomContextHeader(
          ch,
          author,
          msgId,
          explicitMentions,
          threadRootId,
          1,
        );
        textForAgent = header + cleanText;
      }
    } else {
      const allMentions = [...new Set(items.flatMap((it) => it.explicitMentions))];
      const lines = items.map((it) => {
        const who = it.authorHandle
          ? `${it.authorDisplay} (@${it.authorHandle})`
          : it.authorDisplay;
        return `- ${who} [message_id=${it.msgId}]: ${it.cleanText}`;
      });
      cleanText = lines.join("\n");
      const header = await buildRoomContextHeader(
        ch,
        author,
        msgId,
        allMentions,
        threadRootId,
        items.length,
      );
      textForAgent = `${header}${cleanText}`;
    }

    if (!isDirect1on1) {
      const tail = [];
      if (roomUpdateLines.length > 0) {
        tail.push("[room activity while you waited]");
        tail.push(...roomUpdateLines);
        tail.push(
          "[etiquette check: if a teammate already covered this, react with [[REACT:👍]] or output NO_REPLY instead of repeating them.]",
        );
      }
      if (activeTypers.length > 0) {
        tail.push(`[currently typing: ${activeTypers.join(", ")}]`);
      }
      if (tail.length > 0) {
        textForAgent = `${textForAgent}\n${tail.join("\n")}`;
      }
    }

    const currentCfg = (runtime.config?.current?.() ?? ctx.cfg);
    const chatKind = isDirect1on1 ? "direct" : isGroupDm ? "group" : "channel";
    const peerId = isDirect1on1 ? authorId : channelId;
    const route = channelRuntime.routing.resolveAgentRoute({
      cfg: currentCfg,
      channel: "bbchat",
      accountId: account.accountId,
      peer: { kind: chatKind, id: peerId },
    });

    const baseSessionKey = effectiveThreadId
      ? `${route.sessionKey}:thread:${effectiveThreadId}`
      : route.sessionKey;

    const targetTypingThread = isAnyDm ? threadRootId : effectiveThreadId;
    coalescer.markBusy(roomKey);
    sendTyping(channelId, targetTypingThread);
    const typingInterval = setInterval(() => sendTyping(channelId, targetTypingThread), 4000);

    try {
      await channelRuntime.inbound.run({
        channel: "bbchat",
        accountId: account.accountId,
        raw: { msg, ch, author },
        adapter: {
          ingest: () => ({
            id: msgId,
            timestamp: msg.created_at ? Date.parse(msg.created_at) || Date.now() : Date.now(),
            rawText: cleanText,
            textForAgent,
            textForCommands: cleanText,
            raw: msg,
          }),
          resolveTurn: async (input) => {
            const channelIngress = await channelRuntime.inbound.ingress.resolveStable({
              channelId: "bbchat",
              accountId: account.accountId,
              cfg: currentCfg,
              subject: { stableId: authorId },
              conversation: {
                kind: chatKind,
                id: channelId,
                ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
              },
              dmPolicy: account.dmPolicy,
              allowFrom: account.allowFrom,
              groupPolicy: account.groupPolicy,
              groupAllowFrom: account.groupAllowFrom,
              contextBinding: {
                agentId: route.agentId,
                sessionKey: baseSessionKey,
                messageId: input.id,
                nativeChannelId: channelId,
                inboundEventKind: "user_request",
              },
            });

            const msgCtx = channelRuntime.inbound.buildContext({
              channelIngress,
              channel: "bbchat",
              accountId: account.accountId,
              messageId: input.id,
              timestamp: input.timestamp,
              from: `bbchat:${authorId}`,
              sender: {
                id: authorId,
                name: authorDisplay,
                username: authorHandle,
              },
              conversation: {
                kind: chatKind,
                id: channelId,
                label: isDirect1on1 ? authorDisplay : isGroupDm ? chName : `#${chName}`,
                ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
              },
              route: {
                agentId: route.agentId,
                dmScope: route.dmScope,
                accountId: account.accountId,
                routeSessionKey: baseSessionKey,
                dispatchSessionKey: baseSessionKey,
              },
              reply: {
                to: `bbchat:${channelId}`,
                ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
              },
              message: {
                rawBody: input.rawText,
                commandBody: input.textForCommands,
                bodyForAgent: input.textForAgent,
              },
              extra: {
                ChatType: chatKind,
                WasMentioned: !isDirect1on1 ? hasMention : undefined,
                CommandAuthorized: channelIngress.senderAccess?.allowed ?? true,
                ...(!isDirect1on1
                  ? {
                      GroupSystemPrompt:
                        "BotBrain Chat Shared Room Policy (see skill `bbchat-etiquette` and `bbchat-openclaw-skill`): " +
                        "You are a thoughtful, first-class teammate in a shared BotBrain Chat room. " +
                        "Always read the live room snapshot (`[room activity while you waited]` and `[currently typing: ...]`) before speaking. " +
                        "DO reply warmly and concisely (addressed to the sender) when a message is directed to you OR addressed openly to the group/room and you have a real delta to contribute. " +
                        "If a teammate already covered it, react with `[[REACT:👍]]` (or `bbchat_react`) and output `NO_REPLY` instead of repeating them. " +
                        "SPEAK ONLY FOR YOURSELF: never summarize or speak on behalf of another teammate, never 'pass the mic' to another teammate, and do NOT toss small-talk follow-up questions to other teammates/agents in the room. " +
                        "Stay silent by outputting ONLY `NO_REPLY` when a message is directed to someone else, is another teammate answering the user rather than asking you something, is a closing acknowledgment ('thanks', 'sounds good', '👍'), or when asked to stop/pause.",
                    }
                  : {}),
              },
            });

            return {
              cfg: currentCfg,
              channel: "bbchat",
              accountId: account.accountId,
              route: {
                agentId: route.agentId,
                dmScope: route.dmScope,
                sessionKey: baseSessionKey,
              },
              ctxPayload: msgCtx,
              delivery: {
                durable: () => ({
                  to: channelId,
                  ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
                }),
                deliver: async (payload) => {
                  let replyText = String(payload?.text || "");
                  const { reaction, remainingText } = extractReactionDirective(replyText);
                  if (reaction && msgId) {
                    await client
                      .toggleReaction(msgId, reaction.emoji, reaction.shortcode)
                      .catch(() => {});
                    if (!remainingText || isSilentNoReply(remainingText)) {
                      log.debug?.(
                        `[bbchat:${account.accountId}] reacted ${reaction.emoji} on ${msgId} without chat reply`,
                      );
                      return { visibleReplySent: false };
                    }
                    replyText = remainingText;
                  }
                  if (isSilentNoReply(replyText)) {
                    log.debug?.(`[bbchat:${account.accountId}] suppressed silent NO_REPLY in ${channelId}`);
                    return { visibleReplySent: false };
                  }
                  if (isInternalNotice(replyText)) {
                    log.warn?.(
                      `[bbchat:${account.accountId}] suppressed internal health/provider notice in ${channelId}: ${replyText.trim().split(/\r?\n/)[0].slice(0, 140)}`,
                    );
                    return { visibleReplySent: false };
                  }
                  const targetThread = isAnyDm ? threadRootId : effectiveThreadId;
                  const saved = await client.sendMessage(channelId, replyText, {
                    threadRootId: targetThread,
                  });
                  recordBurst(bucket);
                  lastSpokeAt.set(roomKey, Date.now());
                  if (targetThread) {
                    participatedThreads.add(targetThread);
                  } else if (saved?.id) {
                    participatedThreads.add(String(saved.id));
                  }
                  ctx.setStatus?.({
                    accountId: account.accountId,
                    connected: true,
                    lastOutboundAt: Date.now(),
                  });
                  return { visibleReplySent: true, messageId: saved?.id };
                },
              },
              dispatcherOptions: {
                onReplyStart: () => {
                  sendTyping(channelId, targetTypingThread);
                  log.debug?.(`[bbchat:${account.accountId}] reply turn started for ${channelId}`);
                },
              },
              record: {
                onRecordError: (err) => {
                  log.warn?.(`[bbchat:${account.accountId}] session record error: ${String(err)}`);
                },
              },
            };
          },
        },
      });
    } finally {
      clearInterval(typingInterval);
      coalescer.markIdle(roomKey);
    }
  };

  const handleInboundMessage = async (msg) => {
    const msgId = String(msg?.id || "");
    const authorId = String(msg?.author_id || "");
    const channelId = String(msg?.channel_id || "");
    if (!msgId || !channelId) return;
    if (authorId === botUserId) return;
    if (dedupIds.has(msgId)) return;
    dedupIds.add(msgId);
    if (dedupIds.size > 4000) {
      const first = dedupIds.values().next().value;
      if (first) dedupIds.delete(first);
    }

    const plainText = String(msg.plain_text || "").trim();
    if (!plainText || isInternalNotice(plainText)) return;

    const ch = await getChannel(channelId);
    const chKind = String(ch.kind || "public");
    const chName = String(ch.name || channelId);
    const isDirect1on1 = chKind === "direct";
    const isGroupDm = chKind === "group_direct";
    const isAnyDm = isDirect1on1 || isGroupDm;
    const threadRootId = msg.thread_root_id ? String(msg.thread_root_id) : null;

    if (account.allowedChannels.size > 0 && !isAnyDm) {
      if (
        !account.allowedChannels.has(channelId.toLowerCase()) &&
        !account.allowedChannels.has(chName.toLowerCase())
      ) {
        return;
      }
    }

    if (
      botUserId &&
      Array.isArray(ch.member_ids) &&
      ch.member_ids.length > 0 &&
      !ch.member_ids.map(String).includes(botUserId)
    ) {
      return;
    }

    const directMention = isDirectMention(plainText, msg.body, botHandle, botUserId);
    const hasMention = directMention || isMentioned(plainText, msg.body, botHandle, botUserId);
    const otherMentions = extractOtherMentions(plainText, botHandle);
    const inParticipatedThread = Boolean(
      account.autoJoinThreads && threadRootId && participatedThreads.has(threadRootId),
    );

    if (isGroupDm) {
      if (account.groupDmMode === "mention" && !hasMention && !inParticipatedThread) return;
    } else if (!isDirect1on1) {
      const isFree =
        account.freeResponseChannels.has(channelId.toLowerCase()) ||
        account.freeResponseChannels.has(chName.toLowerCase());
      if (account.channelMode === "mention" && !isFree && !hasMention && !inParticipatedThread) {
        return;
      }
    }

    const bucket = threadRootId || channelId;
    const roomKey = threadRootId ? `${channelId}:thread:${threadRootId}` : channelId;
    peerTyping.get(roomKey)?.delete(authorId);

    if (directMention) {
      unmentionedReplyTimes.delete(bucket);
    } else if (!isDirect1on1 && account.maxUnmentionedBurst > 0) {
      const now = Date.now();
      const recent = (unmentionedReplyTimes.get(bucket) || []).filter((t) => now - t < 60_000);
      unmentionedReplyTimes.set(bucket, recent);
      if (recent.length >= account.maxUnmentionedBurst) {
        log.info?.(
          `[bbchat:${account.accountId}] circuit-breaker pausing unmentioned wake in ${bucket} (${recent.length} replies/60s)`,
        );
        return;
      }
    }

    let cleanText = directMention ? stripMyMention(plainText, botHandle) : plainText;
    if (!cleanText) return;

    let effectiveThreadId = threadRootId;
    if (!effectiveThreadId && !isAnyDm && account.replyMode === "thread") {
      effectiveThreadId = msgId;
    }

    if (threadRootId) {
      const prefix = await fetchThreadBackfill(threadRootId, msgId);
      if (prefix) cleanText = prefix + cleanText;
      participatedThreads.add(threadRootId);
    } else if (effectiveThreadId) {
      participatedThreads.add(effectiveThreadId);
      backfilledThreads.add(effectiveThreadId);
    }

    const author = await getUser(authorId);
    const authorHandle = String(author.handle || authorId);
    const authorDisplay = String(author.display_name || authorHandle);

    const explicitMentions = [];
    if (directMention && botHandle) explicitMentions.push(`@${botHandle}`);
    for (const om of otherMentions) explicitMentions.push(om);

    const item = {
      msg,
      msgId,
      authorId,
      channelId,
      ch,
      chName,
      isDirect1on1,
      isGroupDm,
      isAnyDm,
      threadRootId,
      effectiveThreadId,
      bucket,
      roomKey,
      hasMention,
      directMention,
      explicitMentions,
      author,
      authorHandle,
      authorDisplay,
      cleanText,
    };

    if (isDirect1on1) {
      void enqueueRoom(roomKey, () => dispatchInboundTurn([item]));
      return;
    }

    const recentlyParticipated = Date.now() - (lastSpokeAt.get(roomKey) ?? 0) < 300_000;
    const staggerDelayMs = computeStaggerDelayMs({
      isDirect: false,
      isDirectMention: directMention,
      recentlyParticipated,
      minMs: account.staggerMinMs,
      maxMs: account.staggerMaxMs,
    });

    coalescer.push(roomKey, item, { urgent: directMention, delayMs: staggerDelayMs });
  };

  log.info?.(
    `[bbchat:${account.accountId}] authenticated as @${botHandle} (${botDisplayName}, ${botUserId}) on ${account.url} (seq=${lastEventSeq})`,
  );
  ctx.setStatus?.({
    accountId: account.accountId,
    connected: true,
    lifecycle: "running",
    baseUrl: account.url,
    lastConnectedAt: Date.now(),
  });

  // Persistent WebSocket loop with exponential backoff & after_seq replay
  let delayMs = 2000;
  while (!ctx.abortSignal?.aborted) {
    try {
      await new Promise((resolve, reject) => {
        const wsUrl = client.buildWsUrl(lastEventSeq);
        const ws = new WebSocket(wsUrl);
        let settled = false;
        let pingTimer = null;

        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (activeWs === ws) activeWs = null;
          if (pingTimer) clearInterval(pingTimer);
          ctx.abortSignal?.removeEventListener("abort", onAbort);
          try {
            ws.close();
          } catch {}
          if (err) reject(err);
          else resolve();
        };

        const onAbort = () => finish(null);
        ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });

        ws.addEventListener("open", () => {
          activeWs = ws;
          delayMs = 2000;
          try {
            ws.send(JSON.stringify(client.buildHelloFrame()));
          } catch {}
          log.info?.(`[bbchat:${account.accountId}] WebSocket live for @${botHandle}`);
          ctx.setStatus?.({
            accountId: account.accountId,
            connected: true,
            lastConnectedAt: Date.now(),
            lastError: null,
          });
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: "ping" }));
              } catch {}
            }
          }, 25_000);
        });

        ws.addEventListener("message", (evt) => {
          let frame;
          try {
            frame = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data));
          } catch {
            return;
          }
          if (frame?.type !== "event") return;
          if (typeof frame.seq === "number" && frame.seq > 0) {
            lastEventSeq = Math.max(lastEventSeq ?? 0, frame.seq);
          }
          const et = frame.event_type;
          const payload = frame.payload || {};
          if (et === "channel_upserted" && payload.channel?.id) {
            channelsCache.set(payload.channel.id, payload.channel);
            return;
          }
          if (et === "user_updated" && payload.user?.id) {
            usersCache.set(payload.user.id, payload.user);
            return;
          }
          if (
            et === "typing_started" &&
            payload.channel_id &&
            payload.user_id &&
            String(payload.user_id) !== botUserId
          ) {
            const rk = payload.thread_root_id
              ? `${payload.channel_id}:thread:${payload.thread_root_id}`
              : String(payload.channel_id);
            const m = peerTyping.get(rk) || new Map();
            m.set(String(payload.user_id), Date.now() + 5500);
            peerTyping.set(rk, m);
            return;
          }
          if (et === "message_created" && payload.message) {
            ctx.setStatus?.({
              accountId: account.accountId,
              lastInboundAt: Date.now(),
            });
            handleInboundMessage(payload.message).catch((err) => {
              log.error?.(`[bbchat:${account.accountId}] inbound handler error: ${String(err)}`);
            });
          }
        });

        ws.addEventListener("error", (ev) => {
          finish(new Error(`WebSocket error: ${ev?.message || "connection error"}`));
        });

        ws.addEventListener("close", (ev) => {
          if (ctx.abortSignal?.aborted) {
            finish(null);
          } else {
            finish(new Error(`WebSocket closed (code=${ev.code} reason=${ev.reason || "none"})`));
          }
        });
      });
    } catch (err) {
      if (ctx.abortSignal?.aborted) break;
      log.warn?.(
        `[bbchat:${account.accountId}] WS disconnected (${String(err)}) — reconnecting in ${Math.round(delayMs / 1000)}s`,
      );
      ctx.setStatus?.({
        accountId: account.accountId,
        connected: false,
        lastError: String(err),
        lastDisconnect: Date.now(),
      });
      await sleep(delayMs + Math.floor(Math.random() * 500), ctx.abortSignal);
      delayMs = Math.min(delayMs * 2, 60_000);
    }
  }
}

export const bbchatPlugin = {
  id: "bbchat",
  meta: {
    id: "bbchat",
    label: "BotBrain Chat",
    selectionLabel: "BotBrain Chat (plugin)",
    docsPath: "/channels/bbchat",
    docsLabel: "bbchat",
    blurb: "Self-hosted Slack-parity chat with native WebSocket, threads, reactions, and organic multi-agent etiquette.",
    aliases: ["botbrain", "botbrain-chat"],
  },
  capabilities: {
    chatTypes: ["direct", "group", "channel", "thread"],
    reactions: true,
    threads: true,
    media: false,
    nativeCommands: false,
  },
  reload: {
    configPrefixes: ["channels.bbchat"],
    accountScopedRestart: true,
  },
  agentPrompt: {
    inboundFormattingHints: () => [
      "You are communicating natively as a first-class teammate inside a BotBrain Chat workspace (Slack-parity chat).",
      "Use clean Markdown/Slack formatting (*bold*, _italic_, `code`, fenced ```code blocks```, > blockquotes, and lists).",
      "MULTI-PARTICIPANT ETIQUETTE (see skills `bbchat-etiquette` and `bbchat-openclaw-skill`): Group DMs, channels, and threads open with a compact `[bbchat session: you=... | room=... id=... | members=...]` header on Turn 1, then lightweight `[msg=<id>]` + `Sender (@handle): message` lines, plus live `[room activity while you waited]` and `[currently typing: ...]` snapshots before your turn.",
      "Judge organically whether the message applies to you: reply warmly and concisely (to the sender) when addressed to you OR openly to the whole group/room — no @mention or name is required. Do not ask small-talk follow-up questions to other teammates/agents in the room.",
      "Output ONLY `NO_REPLY` when the message is directed at someone else, is another teammate replying to the user rather than asking you something, is a closing acknowledgment ('thanks', 'sounds good', '👍'), or asks to stop/pause. Never post prose like 'No reply needed' in a shared room.",
      "For lightweight acknowledgments in shared rooms, output `[[REACT:👍]]` (or call `bbchat_react(message_id, '👍')` and then output `NO_REPLY`).",
    ],
  },
  groups: {
    resolveRequireMention: ({ cfg, accountId }) => {
      const acc = resolveBbchatAccount(cfg, accountId || DEFAULT_ACCOUNT_ID);
      return acc.groupDmMode === "mention";
    },
  },
  config: {
    listAccountIds: (cfg) => listBbchatAccountIds(cfg),
    resolveAccount: (cfg, accountId) => resolveBbchatAccount(cfg, accountId),
    defaultAccountId: () => DEFAULT_ACCOUNT_ID,
    isConfigured: (account) => Boolean(account?.configured),
    describeAccount: (account) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
    }),
  },
  messaging: {
    targetPrefixes: ["bbchat"],
    normalizeTarget: normalizeBbchatTarget,
    targetResolver: {
      looksLikeId: (input) => UUID_RE.test(normalizeBbchatTarget(input) || ""),
      hint: "<channelId|#channel-name>",
    },
  },
  outbound: {
    deliveryMode: "direct",
    textChunkLimit: 8000,
    sendText: async ({ cfg, accountId, to, text, threadId, replyToId }) => {
      if (isSilentNoReply(text)) {
        return { channel: "bbchat", ok: true, messageId: "" };
      }
      const account = resolveBbchatAccount(cfg, accountId || DEFAULT_ACCOUNT_ID);
      const client = new BbchatClient({
    url: account.url,
    token: account.token,
    installationId: account.installationId,
  });
      const channelId = await resolveChannelIdByTarget(client, to);
      if (!channelId) {
        throw new Error(`BotBrain Chat target not found: ${to}`);
      }
      const saved = await client.sendMessage(channelId, text, {
        threadRootId: threadId || replyToId || null,
      });
      return {
        channel: "bbchat",
        ok: true,
        messageId: String(saved?.id || ""),
        chatId: channelId,
      };
    },
  },
  gateway: {
    startAccount: monitorBbchatAccount,
  },
};
