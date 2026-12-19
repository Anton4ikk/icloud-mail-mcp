import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Cloudflare Workers provides crypto.subtle.timingSafeEqual; polyfill it in Node for testing.
if (typeof crypto.subtle.timingSafeEqual !== "function") {
  crypto.subtle.timingSafeEqual = (a, b) => {
    const ba = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const bb = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return timingSafeEqual(ba, bb);
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const src = readFileSync(join(root, "src/worker.js"), "utf8").replace(
  'import { connect } from "cloudflare:sockets";',
  "const connect = () => { throw new Error('cloudflare:sockets stub'); };",
);
const mod = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
const worker = mod.default;

test("mutf7Encode and mutf7Decode round-trip ASCII, ampersands, and Unicode", () => {
  const cases = ["INBOX", "Sent Messages", "Work & Personal", "Отправленные & co", "Ação / Notas"];
  for (const name of cases) {
    const encoded = mod.mutf7Encode(name);
    assert.equal(mod.mutf7Decode(encoded), name);
  }
  assert.equal(mod.mutf7Encode("A&B"), "A&-B");
});

test("decodeWords decodes RFC 2047 Base64 and Q-encoded headers", () => {
  assert.equal(
    mod.decodeWords("=?utf-8?B?0J/RgNC40LLQtdGC?= =?utf-8?Q?_mundo?="),
    "Привет mundo",
  );
  assert.equal(mod.decodeWords("Plain ASCII Subject"), "Plain ASCII Subject");
});

test("getConfig validates ICLOUD_EMAIL and computes defaults", () => {
  assert.throws(() => mod.getConfig({}), /ICLOUD_EMAIL/);
  const c1 = mod.getConfig({ ICLOUD_EMAIL: "alice@icloud.com" });
  assert.equal(c1.email, "alice@icloud.com");
  assert.equal(c1.imapUser, "alice");
  assert.equal(c1.fromHeader, "alice@icloud.com");
  assert.equal(c1.timeZone, "UTC");

  const c2 = mod.getConfig({
    ICLOUD_EMAIL: "alice@icloud.com",
    ICLOUD_IMAP_USER: "alice.custom",
    ICLOUD_FROM_NAME: "Alice Example",
    TIMEZONE: "America/New_York",
  });
  assert.equal(c2.imapUser, "alice.custom");
  assert.equal(c2.fromHeader, "Alice Example <alice@icloud.com>");
  assert.equal(c2.timeZone, "America/New_York");
});

test("formatRfc2822Date produces a valid RFC 2822 timestamp", () => {
  const d = new Date("2026-06-15T12:30:45Z");
  const utc = mod.formatRfc2822Date(d, "UTC");
  assert.match(utc, /^Mon, 15 Jun 2026 12:30:45 \+0000$/);
  const fallback = mod.formatRfc2822Date(d, "Invalid/Timezone");
  assert.match(fallback, /^Mon, 15 Jun 2026 12:30:45 \+0000$/);
});

test("buildMessage formats headers, reply threading, quoted-printable body, and attachments", () => {
  const cfg = mod.getConfig({ ICLOUD_EMAIL: "you@icloud.com", ICLOUD_FROM_NAME: "Jane Doe", TIMEZONE: "UTC" });
  const m = mod.buildMessage(
    {
      to: 'Alice Smith <alice@example.com>, "Иван" <ivan@example.org>',
      subject: "Re: Project update - Q3 notes",
      body: "Hello,\n.leading dot\nLine with unicode: café and привет\nDone",
      attachments: [{ filename: "note.txt", content_base64: Buffer.from("hello world\n").toString("base64") }],
    },
    { subject: "Project update - Q3 notes", message_id: "<orig@example.com>", references: "<root@example.com>" },
    cfg,
  );
  const raw = m.chunks.map(c => new TextDecoder().decode(c)).join("");
  assert.match(raw, /^From: Jane Doe <you@icloud\.com>\r\n/);
  assert.match(raw, /In-Reply-To: <orig@example\.com>\r\n/);
  assert.match(raw, /References: <root@example\.com> <orig@example\.com>\r\n/);
  assert.match(raw, /Content-Type: multipart\/mixed; boundary="Apple-Mail=_/);
  assert.match(raw, /filename="note\.txt"/);
  assert.equal(m.n_att, 1);
  assert.ok(m.total > 0);
});

test("parseSegs and walkBS parse IMAP FETCH BODYSTRUCTURE", () => {
  const segs = [
    '* 3 FETCH (UID 55 INTERNALDATE "14-Dec-2026 01:00:00 +0000" BODYSTRUCTURE (("text" "plain" ("charset" "utf-8") NIL NIL "quoted-printable" 120 4 NIL NIL NIL)("application" "pdf" ("name" "doc.pdf") NIL NIL "base64" 7800 NIL ("attachment" ("filename" "doc.pdf")) NIL) "mixed" ("boundary" "x") NIL NIL) BODY[HEADER.FIELDS (DATE FROM)] {10}',
    new TextEncoder().encode("Date: x\r\n\r\n"),
    ")",
  ];
  const parsed = mod.parseSegs(segs);
  const out = { texts: [], attachments: [] };
  mod.walkBS(parsed[3][5], "", out);
  assert.equal(out.texts.length, 1);
  assert.equal(out.texts[0].type, "text/plain");
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].filename, "doc.pdf");
});

test("handleRpc serves initialize, ping, and all 7 tools", async () => {
  const init = await mod.handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, {});
  assert.equal(init.result.serverInfo.name, "icloud-mail");
  assert.equal(init.result.protocolVersion, "2025-06-18");

  const ping = await mod.handleRpc({ jsonrpc: "2.0", id: 2, method: "ping" }, {});
  assert.deepEqual(ping.result, {});

  const list = await mod.handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }, {});
  const names = list.result.tools.map(t => t.name);
  assert.deepEqual(names, [
    "list_folders",
    "search_messages",
    "get_message",
    "get_thread",
    "create_draft",
    "send_message",
    "delete_draft",
  ]);

  const missing = await mod.handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_message", arguments: { folder: "INBOX" } } }, {});
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /missing required argument 'uid'/);
});

test("fetch enforces fail-closed Bearer auth and HTTP routing", async () => {
  const tok = "a".repeat(48);
  const env = { MCP_TOKEN: tok, ICLOUD_EMAIL: "you@icloud.com" };

  const r404 = await worker.fetch(new Request("https://example.workers.dev/other", { method: "POST" }), env);
  assert.equal(r404.status, 404);

  const rNoAuth = await worker.fetch(new Request("https://example.workers.dev/mcp", { method: "POST" }), env);
  assert.equal(rNoAuth.status, 401);

  const rBadAuth = await worker.fetch(
    new Request("https://example.workers.dev/mcp", { method: "POST", headers: { authorization: "Bearer wrong" } }),
    env,
  );
  assert.equal(rBadAuth.status, 401);

  const rShortSecret = await worker.fetch(
    new Request("https://example.workers.dev/mcp", { method: "POST", headers: { authorization: "Bearer short" } }),
    { MCP_TOKEN: "short" },
  );
  assert.equal(rShortSecret.status, 401);

  const r405 = await worker.fetch(
    new Request("https://example.workers.dev/mcp", { method: "GET", headers: { authorization: "Bearer " + tok } }),
    env,
  );
  assert.equal(r405.status, 405);

  const rOk = await worker.fetch(
    new Request("https://example.workers.dev/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + tok, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );
  assert.equal(rOk.status, 200);
  const body = await rOk.json();
  assert.equal(body.result.tools.length, 7);
});

test("encrypt-password.mjs output decrypts with Worker getPw", async () => {
  const token = "0123456789abcdef0123456789abcdef0123456789abcdef";
  const secretPw = "abcd-efgh-ijkl-mnop";
  const encOut = execFileSync(process.execPath, [join(root, "scripts/encrypt-password.mjs")], {
    env: { ...process.env, MCP_TOKEN: token, ICLOUD_APP_PASSWORD: secretPw },
    encoding: "utf8",
  });
  assert.ok(encOut.length > 20);
  const decrypted = await mod.getPw({ MCP_TOKEN: token, ICLOUD_PW_ENC: encOut.trim() });
  assert.equal(decrypted, secretPw);
});
