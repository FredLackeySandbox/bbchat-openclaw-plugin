import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_ACCOUNT_ID = "default";

function readBbchatCliProfile(profileAlias, customPath) {
  const cfgPath = customPath || path.join(os.homedir(), ".config", "bbchat", "config.json");
  try {
    if (!fs.existsSync(cfgPath)) return { url: "", token: "" };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const profiles = Array.isArray(parsed.profiles) ? parsed.profiles : [];
    const target = (profileAlias || parsed.default_profile || "").trim().toLowerCase();
    let match = profiles.find((p) => target && String(p.alias || "").toLowerCase() === target);
    if (!match && profiles.length === 1) match = profiles[0];
    if (match && typeof match === "object") {
      return {
        url: String(match.server_url || match.url || "").trim().replace(/\/+$/, ""),
        token: String(match.token || "").trim(),
      };
    }
  } catch {
    // Ignore malformed optional CLI config
  }
  return { url: "", token: "" };
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function parseCsvSet(value) {
  if (!value) return new Set();
  const list = Array.isArray(value) ? value : String(value).split(",");
  return new Set(
    list
      .map((item) => String(item).trim().replace(/^#/, "").toLowerCase())
      .filter(Boolean),
  );
}

export function listBbchatAccountIds(cfg) {
  const section = cfg?.channels?.bbchat;
  const accounts = section?.accounts && typeof section.accounts === "object"
    ? Object.keys(section.accounts)
    : [];
  if (accounts.length > 0) return accounts;
  return [DEFAULT_ACCOUNT_ID];
}

export function resolveBbchatAccount(cfg, accountId = DEFAULT_ACCOUNT_ID) {
  const section = cfg?.channels?.bbchat ?? {};
  const perAccount =
    accountId !== DEFAULT_ACCOUNT_ID && section?.accounts?.[accountId]
      ? section.accounts[accountId]
      : section?.accounts?.[accountId] ?? {};
  const merged = { ...section, ...perAccount };

  let url = String(merged.url || merged.baseUrl || process.env.BBCHAT_URL || "").trim().replace(/\/+$/, "");
  let token = String(merged.token || merged.pat || process.env.BBCHAT_TOKEN || "").trim();

  if (!url || !token) {
    const cli = readBbchatCliProfile(
      merged.profile || process.env.BBCHAT_PROFILE || "",
      merged.configPath || process.env.BBCHAT_CONFIG_PATH || "",
    );
    url = url || cli.url;
    token = token || cli.token;
  }

  const requireMentionLegacy = parseBool(
    merged.requireMention ?? process.env.BBCHAT_REQUIRE_MENTION,
    true,
  );
  const channelMode = String(
    merged.channelMode ||
      process.env.BBCHAT_CHANNEL_MODE ||
      (requireMentionLegacy ? "mention" : "organic"),
  )
    .trim()
    .toLowerCase();

  const groupDmMode = String(
    merged.groupDmMode || process.env.BBCHAT_GROUP_DM_MODE || "organic",
  )
    .trim()
    .toLowerCase();

  const replyMode = String(
    merged.replyMode || process.env.BBCHAT_REPLY_MODE || "thread",
  )
    .trim()
    .toLowerCase();

  const maxUnmentionedBurst = Number.parseInt(
    String(merged.maxUnmentionedBurst ?? process.env.BBCHAT_MAX_UNMENTIONED_BURST ?? "6"),
    10,
  );

  const threadBackfillLimit = Number.parseInt(
    String(merged.threadBackfillLimit ?? process.env.BBCHAT_THREAD_BACKFILL_LIMIT ?? "20"),
    10,
  );

  const groupDebounceMs = Number.parseInt(
    String(merged.groupDebounceMs ?? process.env.BBCHAT_GROUP_DEBOUNCE_MS ?? "2500"),
    10,
  );

  const staggerMinMs = Number.parseInt(
    String(merged.staggerMinMs ?? process.env.BBCHAT_STAGGER_MIN_MS ?? "2000"),
    10,
  );

  const staggerMaxMs = Number.parseInt(
    String(merged.staggerMaxMs ?? process.env.BBCHAT_STAGGER_MAX_MS ?? "10000"),
    10,
  );

  const typingHoldMaxMs = Number.parseInt(
    String(merged.typingHoldMaxMs ?? process.env.BBCHAT_TYPING_HOLD_MAX_MS ?? "20000"),
    10,
  );

  return {
    accountId,
    name: merged.name || "BotBrain Chat",
    enabled: merged.enabled !== false,
    configured: Boolean(url && token),
    url,
    token,
    dmPolicy: merged.dmPolicy || "open",
    allowFrom: Array.isArray(merged.allowFrom) && merged.allowFrom.length > 0 ? merged.allowFrom : ["*"],
    groupPolicy: merged.groupPolicy || "open",
    groupAllowFrom:
      Array.isArray(merged.groupAllowFrom) && merged.groupAllowFrom.length > 0
        ? merged.groupAllowFrom
        : ["*"],
    groupDmMode,
    channelMode,
    replyMode,
    autoJoinThreads: parseBool(merged.autoJoinThreads ?? process.env.BBCHAT_AUTO_JOIN_THREADS, true),
    freeResponseChannels: parseCsvSet(
      merged.freeResponseChannels ?? process.env.BBCHAT_FREE_RESPONSE_CHANNELS ?? "",
    ),
    allowedChannels: parseCsvSet(merged.allowedChannels ?? process.env.BBCHAT_ALLOWED_CHANNELS ?? ""),
    maxUnmentionedBurst: Number.isFinite(maxUnmentionedBurst) ? maxUnmentionedBurst : 6,
    threadBackfillLimit: Number.isFinite(threadBackfillLimit) ? threadBackfillLimit : 20,
    groupDebounceMs: Number.isFinite(groupDebounceMs) && groupDebounceMs >= 0 ? groupDebounceMs : 2500,
    staggerMinMs: Number.isFinite(staggerMinMs) && staggerMinMs >= 0 ? staggerMinMs : 2000,
    staggerMaxMs: Number.isFinite(staggerMaxMs) && staggerMaxMs >= 0 ? staggerMaxMs : 10000,
    typingHoldMaxMs: Number.isFinite(typingHoldMaxMs) && typingHoldMaxMs >= 0 ? typingHoldMaxMs : 20000,
    homeChannel: String(merged.homeChannel || process.env.BBCHAT_HOME_CHANNEL || "").trim(),
    installationId: String(merged.installationId || process.env.BBCHAT_INSTALLATION_ID || "").trim(),
    config: merged,
  };
}
