import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GroupCoalescer,
  computeStaggerDelayMs,
  extractReactionDirective,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
} from "../src/channel.js";
import {
  BBCHAT_CLIENT_ID,
  BbchatClient,
  bbchat_get_typing,
  bbchat_send_typing,
  buildWsHelloFrame,
  loadInstallationId,
  normalizeInstallationId,
  saveInstallationId,
} from "../src/client.js";
import { markdownToRichtext } from "../src/richtext.js";

test("markdownToRichtext parses inline styles, quotes, lists, and code blocks", () => {
  const md = [
    "Hello **Grace** and _Nikola_, check `bbchat`!",
    "",
    "> Quoted note",
    "",
    "```ts",
    "export const ok = true;",
    "```",
    "- one",
    "- two",
  ].join("\n");

  const doc = markdownToRichtext(md);
  const types = doc.blocks.map((b) => b.type);
  assert.deepEqual(types, ["paragraph", "quote", "code_block", "bullet_list"]);
  assert.equal(doc.blocks[2].language, "ts");
  assert.ok(doc.blocks[2].code.includes("export const ok = true;"));
});

test("isSilentNoReply matches NO_REPLY and [[NO_REPLY]] sentinels cleanly", () => {
  for (const s of ["NO_REPLY", "[[NO_REPLY]]", "  `NO_REPLY` ", "<no_reply/>", ""]) {
    assert.equal(isSilentNoReply(s), true, `Expected silent: ${s}`);
  }
  for (const s of ["Hello!", "No reply needed.", "I think NO_REPLY is handy"]) {
    assert.equal(isSilentNoReply(s), false, `Expected spoken: ${s}`);
  }
});

test("isInternalNotice filters busy/interrupt banners", () => {
  assert.equal(isInternalNotice("⚡ Interrupting current task (iteration 1)."), true);
  assert.equal(isInternalNotice("↪ Redirected current run (iteration 1)."), true);
  assert.equal(isInternalNotice("Good morning!"), false);
});

test("bundled bbchat-openclaw-skill and canonical bbchat-etiquette skill exist", () => {
  const baseDir = path.dirname(new URL(import.meta.url).pathname);
  const skillPath = path.resolve(baseDir, "../skills/bbchat-openclaw-skill/SKILL.md");
  const text = fs.readFileSync(skillPath, "utf8");
  assert.ok(text.includes("name: bbchat-openclaw-skill"));
  assert.ok(text.includes("NO_REPLY"));
  assert.ok(text.includes("bbchat_react"));

  const etiquettePath = path.resolve(baseDir, "../skills/bbchat-etiquette/SKILL.md");
  const etiquette = fs.readFileSync(etiquettePath, "utf8");
  assert.ok(etiquette.includes("name: bbchat-etiquette"));
  assert.ok(etiquette.includes("Read the Room"));
});

test("isDirectMention distinguishes direct handle/AST mentions from broadcast mentions", () => {
  assert.equal(isDirectMention("Hey @grace can you help?", null, "grace", "u1"), true);
  assert.equal(
    isDirectMention("Hey there", { blocks: [{ type: "mention", user_id: "u1" }] }, "grace", "u1"),
    true,
  );
  assert.equal(isDirectMention("Hey @here everyone check this", null, "grace", "u1"), false);
  assert.equal(isDirectMention("Hey @channel update", null, "grace", "u1"), false);
  assert.equal(isDirectMention("Hey @everyone!", null, "grace", "u1"), false);

  assert.equal(isMentioned("Hey @here everyone check this", null, "grace", "u1"), true);
  assert.equal(isMentioned("Hey @channel update", null, "grace", "u1"), true);
  assert.equal(isMentioned("Hey @nikola only", null, "grace", "u1"), false);
});

test("computeStaggerDelayMs returns 0ms for DM/direct mention and randomized stagger otherwise", () => {
  assert.equal(computeStaggerDelayMs({ isDirect: true, isDirectMention: false }), 0);
  assert.equal(computeStaggerDelayMs({ isDirect: false, isDirectMention: true }), 0);
  assert.equal(
    computeStaggerDelayMs({
      isDirect: false,
      isDirectMention: false,
      recentlyParticipated: true,
      random: () => 0.5,
    }),
    2350,
  );
  assert.equal(
    computeStaggerDelayMs({
      isDirect: false,
      isDirectMention: false,
      recentlyParticipated: false,
      minMs: 2000,
      maxMs: 10000,
      random: () => 0,
    }),
    2000,
  );
  assert.equal(
    computeStaggerDelayMs({
      isDirect: false,
      isDirectMention: false,
      recentlyParticipated: false,
      minMs: 2000,
      maxMs: 10000,
      random: () => 1,
    }),
    10000,
  );
});

test("extractReactionDirective parses emoji and shortcode directives", () => {
  const r1 = extractReactionDirective("[[REACT:👍]]");
  assert.deepEqual(r1.reaction, { emoji: "👍", shortcode: "thumbsup" });
  assert.equal(r1.remainingText, "");

  const r2 = extractReactionDirective("[[REACT:white_check_mark]] Done!");
  assert.deepEqual(r2.reaction, { emoji: "✅", shortcode: "white_check_mark" });
  assert.equal(r2.remainingText, "Done!");
});

test("GroupCoalescer staggers non-direct messages and defers while a peer is typing", async () => {
  const batches = [];
  let peerTyping = true;
  let checks = 0;
  const coalescer = new GroupCoalescer(
    40,
    (_key, items) => {
      batches.push(items);
    },
    {
      typingHoldMaxMs: 300,
      typingStepMinMs: 30,
      typingStepMaxMs: 35,
      isPeerTyping: async () => {
        checks += 1;
        if (checks >= 2) peerTyping = false;
        return peerTyping;
      },
    },
  );

  // Non-direct broadcast / ambient message must NOT fire immediately at 0ms
  coalescer.push("room1", "msg-1", { urgent: false, delayMs: 40 });
  assert.equal(batches.length, 0);

  // Still held while peer is typing
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(batches.length, 0);

  // Once peer stops typing, flushes coalesced batch
  coalescer.push("room1", "msg-2", { urgent: false, delayMs: 40 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], ["msg-1", "msg-2"]);

  // Direct mention fires immediately (urgent=true)
  coalescer.push("room2", "msg-direct", { urgent: true, delayMs: 0 });
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[1], ["msg-direct"]);
  coalescer.clear();
});

test("BbchatClient exposes typing helpers", () => {
  const client = new BbchatClient({ url: "http://localhost:8080", token: "bbpat_test" });
  assert.equal(typeof client.getActiveTypers, "function");
  assert.equal(typeof client.sendTyping, "function");
  assert.equal(typeof client.bbchat_get_typing, "function");
  assert.equal(typeof client.bbchat_send_typing, "function");
  assert.equal(typeof bbchat_get_typing, "function");
  assert.equal(typeof bbchat_send_typing, "function");
});

test("Client identification, installation ID persistence, and WS hello frame", () => {
  assert.equal(BBCHAT_CLIENT_ID, "bbchat-openclaw/0.1.0");
  assert.equal(normalizeInstallationId("  k7m9p2x4qr\n"), "K7M9P2X4QR");
  assert.equal(normalizeInstallationId("short"), null);
  assert.equal(normalizeInstallationId("bad-id!"), null);
  assert.equal(normalizeInstallationId("A".repeat(17)), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bbchat-openclaw-test-"));
  try {
    assert.equal(loadInstallationId({ stateDir: tmpDir }), null);
    assert.equal(saveInstallationId("k7m9p2x4qr", { stateDir: tmpDir }), "K7M9P2X4QR");
    assert.equal(
      fs.readFileSync(path.join(tmpDir, ".bbchat-installation-id"), "utf8").trim(),
      "K7M9P2X4QR",
    );
    assert.equal(loadInstallationId({ stateDir: tmpDir }), "K7M9P2X4QR");
    assert.equal(
      loadInstallationId({ stateDir: tmpDir, envOverride: "abc12345" }),
      "ABC12345",
    );

    const client = new BbchatClient({
      url: "http://localhost:8080",
      token: "bbpat_test",
      stateDir: tmpDir,
    });
    const hdrs = client.headers();
    assert.equal(hdrs["X-BBChat-Client"], "bbchat-openclaw/0.1.0");
    assert.equal(hdrs["User-Agent"], "bbchat-openclaw/0.1.0");
    assert.equal(hdrs["X-BBChat-Installation-Id"], "K7M9P2X4QR");
    assert.deepEqual(client.buildHelloFrame(), {
      type: "hello",
      client: "bbchat-openclaw/0.1.0",
      installation_id: "K7M9P2X4QR",
    });

    assert.deepEqual(buildWsHelloFrame(BBCHAT_CLIENT_ID, null), {
      type: "hello",
      client: "bbchat-openclaw/0.1.0",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
