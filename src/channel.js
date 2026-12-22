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

const INTERNAL_NOTICE_PREFIXES = [
  "⚡ Interrupting current task",
  "↪ Redirected current run",
  "[interrupt:",
  "Stopped before this turn started.",
  "Operation interrupted: retrying empty response",
  "💾 Self-improvement review",
];

export function isSilentNoReply(text) {
  if (!text || !String(text).trim()) return true;
  return NO_REPLY_RE.test(String(text).trim());
}

export function isInternalNotice(text) {
  const s = String(text || "").trim();
  return INTERNAL_NOTICE_PREFIXES.some((p) => s.startsWith(p));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsHandle(plainText, body, handle, userId) {
  if (handle) {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_])@${escapeRegExp(handle)}(?:[^A-Za-z0-9_]|$)`, "i");
    if (re.test(plainText)) return true;
  }
  if (userId && body) {
    try {
      if (JSON.stringify(body).includes(`"user_id":"${userId}"`)) return true;
    } catch {}
  }
  return false;
}

function mentionsMemberByName(plainText, user) {
  if (!plainText || !user) return false;
  const candidates = [];
  const display = String(user.display_name || "").trim();
  if (display.length >= 3) candidates.push(display);
  const first = display.split(/\s+/)[0] || "";
  if (first.length >= 3 && first.toLowerCase() !== display.toLowerCase()) {
    candidates.push(first);
  }
  const handle = String(user.handle || "").trim();
  if (handle.length >= 3 && !candidates.some((c) => c.toLowerCase() === handle.toLowerCase())) {
    candidates.push(handle);
  }
  return candidates.some((name) => {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(name)}(?:[^A-Za-z0-9_]|$)`, "i");
    return re.test(plainText);
  });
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

  const client = new BbchatClient({ url: account.url, token: account.token });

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
  const unmentionedReplyTimes = new Map();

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

  const buildRoomContextHeader = async (ch, author, plainText, msgId, hasMention, otherMentions, threadRootId) => {
    const kind = String(ch.kind || "public");
    const name = String(ch.name || "");
    const roomLabel =
      kind === "group_direct"
        ? `group_dm ("${name}")`
        : kind === "private"
          ? `private_channel (#${name})`
          : kind === "direct"
            ? "dm"
            : `channel (#${name})`;

    const memberHandles = [];
    const addressedOthers = new Set(otherMentions);
    const authorIdStr = String(author.id || "");
    let namedMe = hasMention;

    for (const uid of (ch.member_ids || []).slice(0, 12)) {
      const uidStr = String(uid);
      const u = await getUser(uidStr);
      if (u?.handle) memberHandles.push(`@${u.handle}`);
      if (!u || uidStr === authorIdStr) continue;
      if (uidStr === botUserId) {
        if (!namedMe && mentionsMemberByName(plainText, u)) namedMe = true;
      } else if (mentionsMemberByName(plainText, u)) {
        const tag = u.handle ? `${u.display_name || u.handle} (@${u.handle})` : (u.display_name || uidStr);
        addressedOthers.add(tag);
      }
    }
    const membersStr = memberHandles.length > 0 ? memberHandles.join(", ") : "unknown";
    const senderName = author.display_name || author.handle || "Member";
    const senderStr = author.handle ? `${senderName} (@${author.handle})` : senderName;
    const othersStr = addressedOthers.size > 0 ? [...addressedOthers].join(", ") : "none";
    const scopeStr = threadRootId ? `thread (root=${threadRootId})` : "top-level";
    const myTag = botHandle ? `@${botHandle}` : "me";

    return (
      `[bbchat context: you=${myTag} | room=${roomLabel} | members=${membersStr} | ` +
      `sender=${senderStr} | message_id=${msgId} | mentioned_me=${hasMention ? "yes" : "no"} | ` +
      `named_me=${namedMe ? "yes" : "no"} | addressed_others=${othersStr} | scope=${scopeStr}]\n`
    );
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

  const recordBurst = (bucket) => {
    const now = Date.now();
    const recent = (unmentionedReplyTimes.get(bucket) || []).filter((t) => now - t < 60_000);
    recent.push(now);
    unmentionedReplyTimes.set(bucket, recent);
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

    const hasMention = mentionsHandle(plainText, msg.body, botHandle, botUserId);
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
    if (hasMention) {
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

    let cleanText = hasMention ? stripMyMention(plainText, botHandle) : plainText;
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

    let textForAgent = cleanText;
    if (!cleanText.startsWith("/") && !isDirect1on1) {
      const header = await buildRoomContextHeader(
        ch,
        author,
        plainText,
        msgId,
        hasMention,
        otherMentions,
        threadRootId,
      );
      textForAgent = header + cleanText;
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
                const replyText = String(payload?.text || "");
                if (isSilentNoReply(replyText)) {
                  log.debug?.(`[bbchat:${account.accountId}] suppressed silent NO_REPLY in ${channelId}`);
                  return { visibleReplySent: false };
                }
                if (!isDirect1on1 && isInternalNotice(replyText)) {
                  return { visibleReplySent: false };
                }
                const targetThread = isAnyDm ? threadRootId : effectiveThreadId;
                const saved = await client.sendMessage(channelId, replyText, {
                  threadRootId: targetThread,
                });
                recordBurst(bucket);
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
          delayMs = 2000;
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
      "MULTI-PARTICIPANT ETIQUETTE (see skill `bbchat-openclaw-skill`): Group DMs, channels, and threads include a `[bbchat context: ...]` header showing your handle, room, members, sender, message_id, `mentioned_me`, `named_me`, and `addressed_others`.",
      "WHEN TO REPLY: Reply concisely when `mentioned_me=yes` OR `named_me=yes` OR when a message is addressed openly to the whole group (e.g. 'Good morning everyone/ladies', 'How are we doing?') with `addressed_others=none`.",
      "HOW TO REPLY IN SHARED ROOMS: Address ONLY the sender who spoke to you (e.g. 'Good morning, Alice! Doing well—how is your morning going?'). NEVER greet or ask follow-up questions to other teammates/agents in the room (never say 'Good morning Alice and Ada! How about you two?' or 'What is on your agenda, Ada?'), because that wakes other agents into a loop.",
      "WHEN TO STAY SILENT — output ONLY `NO_REPLY`: (1) `mentioned_me=no` and `named_me=no` and `addressed_others` is NOT `none` (the message is directed at someone else, e.g. another teammate answering the user), (2) another teammate is replying to the user's greeting/prompt rather than asking you a concrete task, (3) closing acknowledgments ('thanks', 'sounds good', '👍'), or (4) the user asks to stop/pause. Never post prose like 'No reply needed' in a shared room.",
      "For lightweight acknowledgments in shared rooms, you may call `bbchat_react(message_id, '👍')` and then output `NO_REPLY`.",
    ],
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
      const client = new BbchatClient({ url: account.url, token: account.token });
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
