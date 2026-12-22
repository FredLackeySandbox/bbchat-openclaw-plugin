import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isInternalNotice, isSilentNoReply } from "../src/channel.js";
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

test("bundled bbchat-openclaw-skill exists", () => {
  const skillPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../skills/bbchat-openclaw-skill/SKILL.md",
  );
  const text = fs.readFileSync(skillPath, "utf8");
  assert.ok(text.includes("name: bbchat-openclaw-skill"));
  assert.ok(text.includes("NO_REPLY"));
  assert.ok(text.includes("bbchat_react"));
});
