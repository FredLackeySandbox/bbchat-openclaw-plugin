import { BbchatClient } from "./client.js";
import { resolveBbchatAccount } from "./config.js";

function makeClient(cfg) {
  const account = resolveBbchatAccount(cfg);
  if (!account.configured) {
    throw new Error("BotBrain Chat credentials not configured (set channels.bbchat or BBCHAT_URL + BBCHAT_TOKEN)");
  }
  return new BbchatClient({
    url: account.url,
    token: account.token,
    installationId: account.installationId,
  });
}

function compactMsg(m) {
  return {
    id: m.id,
    channel_id: m.channel_id,
    author_id: m.author_id,
    text: m.plain_text,
    created_at: m.created_at,
    ...(m.thread_root_id ? { thread_root_id: m.thread_root_id } : {}),
    ...(m.is_pinned ? { is_pinned: true } : {}),
    ...(Array.isArray(m.reactions) && m.reactions.length > 0 ? { reactions: m.reactions } : {}),
  };
}

function okJson(obj) {
  return {
    content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
    details: obj,
  };
}

export function registerBbchatTools(api) {
  if (typeof api.registerTool !== "function") return;

  const getCfg = () => api.runtime?.config?.current?.() ?? api.config ?? {};

  const tools = [
    {
      name: "bbchat_react",
      description:
        "Add or toggle an emoji reaction (e.g. 👍, 👋, 👀, ✅) on a BotBrain Chat message without posting a chat reply. Pair with NO_REPLY for lightweight acknowledgments.",
      parameters: {
        type: "object",
        properties: {
          message_id: { type: "string", description: "Target BotBrain Chat message UUID" },
          emoji: { type: "string", description: "Unicode emoji (e.g. 👍, 👋, ✅)" },
          shortcode: { type: "string", description: "Optional shortcode without colons (e.g. +1, wave)" },
        },
        required: ["message_id", "emoji"],
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        const res = await client.toggleReaction(params.message_id, params.emoji, params.shortcode || "");
        return okJson({ ok: true, message_id: params.message_id, emoji: params.emoji, result: res });
      },
    },
    {
      name: "bbchat_search_messages",
      description: "Search messages across permitted BotBrain Chat channels and DMs.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query text" },
          channel: { type: "string", description: "Optional channel name (without #)" },
          from_user: { type: "string", description: "Optional author handle (without @)" },
          pinned_only: { type: "boolean", description: "Only return pinned messages" },
          limit: { type: "integer", description: "Max results (default 20)" },
        },
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        const data = await client.searchMessages({
          query: params.query || "",
          channel: params.channel || "",
          fromUser: params.from_user || "",
          pinnedOnly: Boolean(params.pinned_only),
          limit: params.limit || 20,
        });
        const items = Array.isArray(data) ? data : data?.messages ?? [];
        return okJson({ count: items.length, messages: items.map(compactMsg) });
      },
    },
    {
      name: "bbchat_get_thread",
      description: "Fetch a BotBrain Chat message and all replies in its thread.",
      parameters: {
        type: "object",
        properties: {
          message_id: { type: "string", description: "Root or reply message UUID" },
        },
        required: ["message_id"],
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        const data = await client.getMessage(params.message_id, { includeThread: true });
        return okJson({
          message: data?.message ? compactMsg(data.message) : null,
          replies: (data?.replies || []).map(compactMsg),
        });
      },
    },
    {
      name: "bbchat_read_channel",
      description: "Read recent messages from a BotBrain Chat channel by name or UUID.",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel name (e.g. general) or UUID" },
          limit: { type: "integer", description: "Number of messages (default 25)" },
        },
        required: ["channel"],
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        let cid = String(params.channel || "").trim().replace(/^#/, "");
        if (!/^[0-9a-f-]{36}$/i.test(cid)) {
          const chans = await client.listChannels({ query: cid, limit: 50 });
          const exact = chans.find((c) => String(c.name || "").toLowerCase() === cid.toLowerCase());
          cid = exact?.id || chans[0]?.id || cid;
        }
        const data = await client.readChannel(cid, { limit: params.limit || 25 });
        const items = Array.isArray(data) ? data : data?.messages ?? [];
        return okJson({ channel_id: cid, count: items.length, messages: items.map(compactMsg) });
      },
    },
    {
      name: "bbchat_list_channels",
      description: "List permitted BotBrain Chat channels and Group DMs.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional search filter" },
          kind: { type: "string", description: "Optional kind: public, private, direct, group_direct" },
        },
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        const chans = await client.listChannels({ query: params.query || "", kind: params.kind || "" });
        return okJson({
          count: chans.length,
          channels: chans.map((c) => ({
            id: c.id,
            name: c.name,
            kind: c.kind,
            topic: c.topic,
            member_count: Array.isArray(c.member_ids) ? c.member_ids.length : c.member_count,
          })),
        });
      },
    },
    {
      name: "bbchat_list_users",
      description: "List or search workspace teammates in BotBrain Chat.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional name/handle/email search filter" },
        },
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        const users = await client.listUsers({ query: params.query || "" });
        return okJson({
          count: users.length,
          users: users.map((u) => ({
            id: u.id,
            handle: u.handle,
            display_name: u.display_name,
            title: u.title,
            department: u.department,
            email: u.email,
          })),
        });
      },
    },
    {
      name: "bbchat_get_typing",
      description:
        "Check who is currently typing in a BotBrain Chat channel or thread before deciding whether to speak.",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel name (e.g. general) or UUID" },
          thread_root_id: { type: "string", description: "Optional thread root message UUID" },
        },
        required: ["channel"],
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        let cid = String(params.channel || "").trim().replace(/^#/, "");
        if (!/^[0-9a-f-]{36}$/i.test(cid)) {
          const chans = await client.listChannels({ query: cid, limit: 50 });
          const exact = chans.find((c) => String(c.name || "").toLowerCase() === cid.toLowerCase());
          cid = exact?.id || chans[0]?.id || cid;
        }
        const threadRootId = params.thread_root_id ? String(params.thread_root_id) : null;
        const typers = await client.getActiveTypers(cid, { threadRootId });
        return okJson({
          channel_id: cid,
          thread_root_id: threadRootId,
          count: typers.length,
          typers,
        });
      },
    },
    {
      name: "bbchat_send_typing",
      description:
        "Emit a typing indicator in a BotBrain Chat channel or thread when actively composing a reply.",
      parameters: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel name (e.g. general) or UUID" },
          thread_root_id: { type: "string", description: "Optional thread root message UUID" },
        },
        required: ["channel"],
      },
      async execute(_toolCallId, params) {
        const client = makeClient(getCfg());
        let cid = String(params.channel || "").trim().replace(/^#/, "");
        if (!/^[0-9a-f-]{36}$/i.test(cid)) {
          const chans = await client.listChannels({ query: cid, limit: 50 });
          const exact = chans.find((c) => String(c.name || "").toLowerCase() === cid.toLowerCase());
          cid = exact?.id || chans[0]?.id || cid;
        }
        const threadRootId = params.thread_root_id ? String(params.thread_root_id) : null;
        await client.sendTyping(cid, { threadRootId });
        return okJson({ ok: true, channel_id: cid, thread_root_id: threadRootId });
      },
    },
  ];

  for (const tool of tools) {
    try {
      api.registerTool(tool);
    } catch (err) {
      api.logger?.warn?.(`[bbchat] could not register tool ${tool.name}: ${String(err)}`);
    }
  }
}
