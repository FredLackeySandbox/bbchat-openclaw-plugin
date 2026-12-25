import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { markdownToRichtext } from "./richtext.js";

export const BBCHAT_CLIENT_ID = "bbchat-openclaw/0.1.0";
export const INSTALLATION_ID_FILENAME = ".bbchat-installation-id";
const INSTALLATION_ID_RE = /^[A-Za-z0-9]{6,16}$/;

export function normalizeInstallationId(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim().toUpperCase();
  return INSTALLATION_ID_RE.test(cleaned) ? cleaned : null;
}

export function resolveOpenClawStateDir(explicitDir = "") {
  const dir = String(explicitDir || process.env.OPENCLAW_STATE_DIR || "").trim();
  return dir || path.join(os.homedir(), ".openclaw");
}

export function loadInstallationId({ stateDir = "", envOverride = "" } = {}) {
  for (const candidate of [envOverride, process.env.BBCHAT_INSTALLATION_ID]) {
    const norm = normalizeInstallationId(candidate);
    if (norm) return norm;
  }
  try {
    const filePath = path.join(resolveOpenClawStateDir(stateDir), INSTALLATION_ID_FILENAME);
    if (fs.existsSync(filePath)) {
      return normalizeInstallationId(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // Ignore read errors
  }
  return null;
}

export function saveInstallationId(raw, { stateDir = "" } = {}) {
  const norm = normalizeInstallationId(raw);
  if (!norm) return null;
  try {
    const dir = resolveOpenClawStateDir(stateDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, INSTALLATION_ID_FILENAME), `${norm}\n`, "utf8");
  } catch {
    // Ignore write errors in read-only environments
  }
  return norm;
}

export function buildWsHelloFrame(clientId = BBCHAT_CLIENT_ID, installationId = null) {
  const frame = { type: "hello", client: clientId };
  const norm = normalizeInstallationId(installationId);
  if (norm) frame.installation_id = norm;
  return frame;
}

export const COMMON_EMOJI_SHORTCODES = {
  "👍": "+1",
  "👎": "-1",
  "👀": "eyes",
  "✅": "white_check_mark",
  "❤️": "heart",
  "❤": "heart",
  "🔥": "fire",
  "🎉": "tada",
  "🙌": "raised_hands",
  "🚀": "rocket",
  "😂": "joy",
  "💡": "bulb",
  "🙏": "pray",
  "👋": "wave",
  "✨": "sparkles",
};

export class BbchatClient {
  constructor({ url, token, installationId = "", stateDir = "" }) {
    this.baseUrl = String(url || "").trim().replace(/\/+$/, "");
    this.token = String(token || "").trim();
    this.stateDir = String(stateDir || "").trim();
    this.installationId = loadInstallationId({
      stateDir: this.stateDir,
      envOverride: installationId,
    });
  }

  captureInstallationId(raw) {
    if (this.installationId) return;
    const norm = saveInstallationId(raw, { stateDir: this.stateDir });
    if (norm) this.installationId = norm;
  }

  buildHelloFrame() {
    return buildWsHelloFrame(BBCHAT_CLIENT_ID, this.installationId);
  }

  headers() {
    const hdrs = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-BBChat-Client": BBCHAT_CLIENT_ID,
      "User-Agent": BBCHAT_CLIENT_ID,
    };
    if (this.installationId) {
      hdrs["X-BBChat-Installation-Id"] = this.installationId;
    }
    return hdrs;
  }

  async request(method, path, body = undefined) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25_000),
    });
    this.captureInstallationId(res.headers.get("x-bbchat-installation-id"));
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`BotBrain Chat ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    if (res.status === 204) return { ok: true };
    const raw = await res.text();
    return raw.trim() ? JSON.parse(raw) : { ok: true };
  }

  async whoami() {
    const data = await this.request("GET", "/v1/auth/whoami");
    this.captureInstallationId(data?.installation_id);
    return data;
  }

  async listChannels({ query = "", kind = "", limit = 100 } = {}) {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (kind) params.set("kind", kind);
    params.set("limit", String(Math.max(1, Math.min(200, limit))));
    const data = await this.request("GET", `/v1/channels?${params.toString()}`);
    return Array.isArray(data) ? data : data?.channels ?? [];
  }

  async listUsers({ query = "", limit = 100 } = {}) {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    params.set("limit", String(Math.max(1, Math.min(200, limit))));
    const data = await this.request("GET", `/v1/users?${params.toString()}`);
    return Array.isArray(data) ? data : data?.users ?? [];
  }

  async getMessage(messageId, { includeThread = true } = {}) {
    const suffix = includeThread ? "?include_thread=true" : "";
    return this.request("GET", `/v1/messages/${encodeURIComponent(messageId)}${suffix}`);
  }

  async readChannel(channelId, { limit = 25, before = "", after = "" } = {}) {
    const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, limit))) });
    if (before) params.set("before", before);
    if (after) params.set("after", after);
    return this.request("GET", `/v1/channels/${encodeURIComponent(channelId)}/messages?${params.toString()}`);
  }

  async searchMessages({ query = "", channel = "", fromUser = "", pinnedOnly = false, limit = 20 } = {}) {
    const params = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, limit))) });
    if (query) params.set("q", query);
    if (channel) params.set("channel", channel.replace(/^#/, ""));
    if (fromUser) params.set("from", fromUser.replace(/^@/, ""));
    if (pinnedOnly) params.set("pinned", "true");
    return this.request("GET", `/v1/search/messages?${params.toString()}`);
  }

  async sendMessage(channelId, text, { threadRootId = null, broadcastToChannel = false } = {}) {
    return this.request("POST", `/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      body: markdownToRichtext(text),
      thread_root_id: threadRootId || null,
      broadcast_to_channel: Boolean(broadcastToChannel),
      client_mutation_id: crypto.randomUUID(),
      attachments: [],
    });
  }

  async editMessage(messageId, text) {
    return this.request("PATCH", `/v1/messages/${encodeURIComponent(messageId)}`, {
      body: markdownToRichtext(text),
    });
  }

  async deleteMessage(messageId) {
    return this.request("DELETE", `/v1/messages/${encodeURIComponent(messageId)}`);
  }

  async toggleReaction(messageId, emoji, shortcode = "") {
    const cleanEmoji = String(emoji || "").trim();
    const cleanCode =
      String(shortcode || "").trim().replace(/^:|:$/g, "") ||
      COMMON_EMOJI_SHORTCODES[cleanEmoji] ||
      cleanEmoji.replace(/[^a-zA-Z0-9_+-]+/g, "_").replace(/^_+|_+$/g, "") ||
      "emoji";
    return this.request("POST", `/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
      emoji: cleanEmoji,
      shortcode: cleanCode,
    });
  }

  async getActiveTypers(channelId, { threadRootId = null } = {}) {
    const qs = threadRootId ? `?thread_root_id=${encodeURIComponent(threadRootId)}` : "";
    const data = await this.request(
      "GET",
      `/v1/channels/${encodeURIComponent(channelId)}/typing${qs}`,
    );
    return Array.isArray(data?.typers) ? data.typers : [];
  }

  async sendTyping(channelId, { threadRootId = null } = {}) {
    return this.request("POST", `/v1/channels/${encodeURIComponent(channelId)}/typing`, {
      thread_root_id: threadRootId || null,
    });
  }

  async bbchat_get_typing(channelId, threadRootId = null) {
    return this.getActiveTypers(channelId, { threadRootId });
  }

  async bbchat_send_typing(channelId, threadRootId = null) {
    return this.sendTyping(channelId, { threadRootId });
  }

  buildWsUrl(afterSeq = null) {
    const wsBase = this.baseUrl.replace(/^http/i, "ws");
    const params = new URLSearchParams({ token: this.token });
    if (typeof afterSeq === "number" && afterSeq > 0) {
      params.set("after_seq", String(afterSeq));
    }
    return `${wsBase}/ws?${params.toString()}`;
  }
}

export async function bbchat_get_typing(client, channelId, threadRootId = null) {
  return client.getActiveTypers(channelId, { threadRootId });
}

export async function bbchat_send_typing(client, channelId, threadRootId = null) {
  return client.sendTyping(channelId, { threadRootId });
}
