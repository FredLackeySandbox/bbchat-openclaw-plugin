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

function mentionsHandle(plainText, body, handle, userId) {
  if (handle) {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_])@${escapeRegExp(handle)}(?:[^A-Za-z0-9_]|$)`, "i");
    if (re.test(plainText)) return true;
  }
  if (/(?:^|[^A-Za-z0-9_])@(?:channel|here|everyone)(?:[^A-Za-z0-9_]|$)/i.test(plainText)) {
    return true;
  }
  if (userId && body) {
    try {
      if (JSON.stringify(body).includes(`"user_id":"${userId}"`)) return true;
    } catch {}
  }
  return false;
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
  const initializedSessions = new Map();
  const unmentionedReplyTimes = new Map();
  const pendingGroupBatches = new Map();
  const lastRoomActivityAt = new Map();

  ctx.abortSignal?.addEventListener(
    "abort",
    () => {
      for (const entry of pendingGroupBatches.values()) {
        clearTimeout(entry.timer);
      }
      pendingGroupBatches.clear();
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
      hasMention,
      explicitMentions,
      author,
      authorHandle,
      authorDisplay,
    } = latest;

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
              ...(!isDirect1on1
                ? {
                    GroupSystemPrompt:
                      "BotBrain Chat Shared Room Policy (overrides default lurking guidance): " +
                      "You are an active, first-class teammate in a small BotBrain Chat room. " +
                      "Use natural human judgment from the conversation and room members: " +
                      "DO reply warmly and concisely (addressed to the sender) whenever a message is directed to you OR addressed openly to the group/room (e.g., 'Good morning, gentlemen', 'Good morning, ladies', 'What are each of your specialties?', or an open question to everyone — no @mention or name is required). " +
                      "SPEAK ONLY FOR YOURSELF: never summarize or speak on behalf of another teammate, never 'pass the mic' to another teammate (e.g. never end with 'Ada?' or 'Nikola, what about you?'), and do NOT toss small-talk follow-up questions to other teammates/agents in the room — they are already in the room and will answer for themselves. " +
                      "Stay silent by outputting ONLY `NO_REPLY` when a message (or coalesced batch of teammate replies) is directed to someone else, is other teammates answering the user rather than asking you something, is a closing acknowledgment ('thanks', 'sounds good', '👍'), or when asked to stop/pause.",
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
                const replyText = String(payload?.text || "");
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
                lastRoomActivityAt.set(bucket, Date.now());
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

    const explicitMentions = [];
    if (hasMention && botHandle) explicitMentions.push(`@${botHandle}`);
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
      hasMention,
      explicitMentions,
      author,
      authorHandle,
      authorDisplay,
      cleanText,
    };

    // Leading-edge + trailing-coalesce debounce for unmentioned Group DM / channel traffic:
    // - When a room has been quiet (> groupDebounceMs since last wake/reply), fire IMMEDIATELY
    //   so the agent answers the human with 0ms delay.
    // - Rapid follow-ups arriving within groupDebounceMs (e.g. parallel teammate replies) are
    //   coalesced into a single trailing batch so the agent sees them together instead of getting
    //   hammered by 3-4 separate user turns.
    const nowMs = Date.now();
    const lastAct = lastRoomActivityAt.get(bucket) || 0;
    const withinBurstWindow = nowMs - lastAct < account.groupDebounceMs;
    const shouldCoalesce =
      !isDirect1on1 &&
      !hasMention &&
      !cleanText.startsWith("/") &&
      account.groupDebounceMs > 0 &&
      (pendingGroupBatches.has(bucket) || withinBurstWindow);

    lastRoomActivityAt.set(bucket, nowMs);

    if (!shouldCoalesce) {
      const pending = pendingGroupBatches.get(bucket);
      if (pending) {
        clearTimeout(pending.timer);
        pendingGroupBatches.delete(bucket);
        await dispatchInboundTurn([...pending.items, item]);
      } else {
        await dispatchInboundTurn([item]);
      }
      return;
    }

    const existing = pendingGroupBatches.get(bucket);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      existing.timer = setTimeout(() => {
        pendingGroupBatches.delete(bucket);
        lastRoomActivityAt.set(bucket, Date.now());
        dispatchInboundTurn(existing.items).catch((err) => {
          log.error?.(`[bbchat:${account.accountId}] coalesced inbound dispatch error: ${String(err)}`);
        });
      }, account.groupDebounceMs);
    } else {
      const batch = { items: [item], timer: null };
      batch.timer = setTimeout(() => {
        pendingGroupBatches.delete(bucket);
        lastRoomActivityAt.set(bucket, Date.now());
        dispatchInboundTurn(batch.items).catch((err) => {
          log.error?.(`[bbchat:${account.accountId}] coalesced inbound dispatch error: ${String(err)}`);
        });
      }, account.groupDebounceMs);
      pendingGroupBatches.set(bucket, batch);
    }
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
      "MULTI-PARTICIPANT ETIQUETTE (see skill `bbchat-openclaw-skill`): Group DMs, channels, and threads open with a compact `[bbchat session: you=... | room=... id=... | members=...]` header on Turn 1, then lightweight `[msg=<id>]` + `Sender (@handle): message` lines.",
      "Judge organically whether the message applies to you: reply warmly and concisely (to the sender) when addressed to you OR openly to the whole group/room — no @mention or name is required. Do not ask small-talk follow-up questions to other teammates/agents in the room.",
      "Output ONLY `NO_REPLY` when the message is directed at someone else, is another teammate replying to the user rather than asking you something, is a closing acknowledgment ('thanks', 'sounds good', '👍'), or asks to stop/pause. Never post prose like 'No reply needed' in a shared room.",
      "For lightweight acknowledgments in shared rooms, you may call `bbchat_react(message_id, '👍')` and then output `NO_REPLY`.",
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
