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
  "const connect = (...args) => { if (globalThis.__testConnect) return globalThis.__testConnect(...args); throw new Error('cloudflare:sockets stub'); };",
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

test("handleRpc serves initialize, ping, and all 9 tools", async () => {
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
    "send_draft",
    "move_message",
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
  assert.equal(body.result.tools.length, 9);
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

function concatBytes(chunks) {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function unDotStuff(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 46 && bytes[i + 1] === 46 && (i === 0 || bytes[i - 1] === 10)) continue;
    out.push(bytes[i]);
  }
  return new Uint8Array(out);
}

function createMockSocket(handler) {
  let controller;
  const readable = new ReadableStream({ start(c) { controller = c; } });
  const push = data => controller.enqueue(typeof data === "string" ? new TextEncoder().encode(data) : data);
  const finish = () => { try { controller.close(); } catch {} };
  const state = handler(push, finish);
  const writable = new WritableStream({
    write(chunk) { state.onData(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)); },
    close() { finish(); },
  });
  return {
    readable,
    writable,
    startTls() { return this; },
    async close() { finish(); },
  };
}

function makeImapMock({ drafts = new Map(), sent = new Map(), sentMessageIds = new Map() }) {
  const appended = [];
  const commands = [];
  return {
    appended,
    commands,
    socket() {
      return createMockSocket((push) => {
        push("* OK iCloud IMAP mock ready\r\n");
        let buf = new Uint8Array(0);
        let selected = null;
        let awaitingLiteral = null;

        const process = () => {
          while (true) {
            if (awaitingLiteral) {
              if (buf.length < awaitingLiteral.len) return;
              const lit = buf.subarray(0, awaitingLiteral.len);
              buf = buf.subarray(awaitingLiteral.len);
              awaitingLiteral.onLiteral(lit);
              awaitingLiteral = null;
              continue;
            }
            const idx = buf.indexOf(10);
            if (idx < 0) return;
            const end = idx > 0 && buf[idx - 1] === 13 ? idx - 1 : idx;
            const line = new TextDecoder().decode(buf.subarray(0, end));
            buf = buf.subarray(idx + 1);
            if (!line) continue;
            const sp = line.indexOf(" ");
            const tag = line.slice(0, sp);
            const cmd = line.slice(sp + 1);
            commands.push(cmd);

            if (/^LOGIN /i.test(cmd)) { push(tag + " OK LOGIN completed\r\n"); }
            else if (/^LOGOUT$/i.test(cmd)) { push("* BYE\r\n" + tag + " OK LOGOUT\r\n"); }
            else if (/^LIST /i.test(cmd)) {
              push('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
              push('* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"\r\n');
              push('* LIST (\\HasNoChildren \\Sent) "/" "Sent Messages"\r\n');
              push(tag + " OK LIST completed\r\n");
            } else if (/^(EXAMINE|SELECT) /i.test(cmd)) {
              const m = /"([^"]+)"/.exec(cmd);
              selected = m ? m[1] : null;
              push(tag + " OK " + cmd.split(" ")[0] + " completed\r\n");
            } else if (/^UID FETCH /i.test(cmd)) {
              const m = /^UID FETCH (\d+)/i.exec(cmd);
              const uid = m && m[1];
              const store = selected === "Drafts" ? drafts : sent;
              const entry = uid ? store.get(uid) : null;
              if (entry) {
                const bs = entry.bodystructure || '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 10 1 NIL NIL NIL)';
                push("* 1 FETCH (UID " + uid + " BODYSTRUCTURE " + bs + " BODY[] {" + entry.raw.length + "}\r\n");
                push(entry.raw);
                push(")\r\n");
              }
              push(tag + " OK UID FETCH completed\r\n");
            } else if (/^UID SEARCH UID /i.test(cmd)) {
              const uid = cmd.split(/\s+/).pop();
              const store = selected === "Drafts" ? drafts : sent;
              push("* SEARCH" + (store.has(uid) ? " " + uid : "") + "\r\n");
              push(tag + " OK UID SEARCH completed\r\n");
            } else if (/^UID SEARCH HEADER Message-ID /i.test(cmd)) {
              const m = /"([^"]+)"/.exec(cmd);
              const mid = m ? m[1] : "";
              const hits = selected === "Sent Messages" && sentMessageIds.has(mid) ? sentMessageIds.get(mid) : [];
              push("* SEARCH" + (hits.length ? " " + hits.join(" ") : "") + "\r\n");
              push(tag + " OK UID SEARCH completed\r\n");
            } else if (/^APPEND /i.test(cmd)) {
              const m = /\{(\d+)\}$/.exec(cmd);
              const fm = /^APPEND "([^"]+)"/.exec(cmd);
              const folder = fm ? fm[1] : "";
              const len = m ? parseInt(m[1], 10) : 0;
              push("+ Ready for literal data\r\n");
              awaitingLiteral = {
                len,
                onLiteral(lit) {
                  appended.push({ folder, raw: new Uint8Array(lit) });
                  // Consume trailing CRLF of APPEND command line
                  const nl = buf.indexOf(10);
                  if (nl >= 0) buf = buf.subarray(nl + 1);
                  const newUid = 900 + appended.length;
                  push(tag + " OK [APPENDUID 1 " + newUid + "] APPEND completed\r\n");
                },
              };
            } else {
              push(tag + " BAD Unknown command\r\n");
            }
          }
        };

        return {
          onData(chunk) {
            const nb = new Uint8Array(buf.length + chunk.length);
            nb.set(buf); nb.set(chunk, buf.length);
            buf = nb;
            process();
          },
        };
      });
    },
  };
}

function makeSmtpMock({ refuse = {}, dataError = null } = {}) {
  const seen = { connected: false, mailFrom: null, rcptTo: [], dataReceived: false, rawDataBytes: null, rset: false };
  return {
    seen,
    socket() {
      seen.connected = true;
      return createMockSocket((push) => {
        push("220 smtp.mail.me.com ESMTP mock\r\n");
        let buf = new Uint8Array(0);
        let inData = false;
        let dataChunks = [];

        const process = () => {
          while (true) {
            if (inData) {
              // Look for \r\n.\r\n terminator
              const text = new TextDecoder("latin1").decode(buf);
              const endIdx = text.indexOf("\r\n.\r\n");
              if (endIdx < 0) return;
              // Include the \r\n before the dot
              const wireBytes = buf.subarray(0, endIdx + 2);
              dataChunks.push(new Uint8Array(wireBytes));
              seen.rawDataBytes = concatBytes(dataChunks);
              seen.dataReceived = true;
              buf = buf.subarray(endIdx + 5);
              inData = false;
              if (dataError) push(dataError + "\r\n");
              else push("250 2.0.0 OK queued\r\n");
              continue;
            }
            const idx = buf.indexOf(10);
            if (idx < 0) return;
            const end = idx > 0 && buf[idx - 1] === 13 ? idx - 1 : idx;
            const line = new TextDecoder().decode(buf.subarray(0, end));
            buf = buf.subarray(idx + 1);
            if (/^EHLO /i.test(line)) push("250-smtp.mail.me.com\r\n250 AUTH PLAIN\r\n");
            else if (/^STARTTLS$/i.test(line)) push("220 Ready to start TLS\r\n");
            else if (/^AUTH PLAIN /i.test(line)) push("235 2.7.0 Authentication successful\r\n");
            else if (/^MAIL FROM:/i.test(line)) { seen.mailFrom = line.slice(10).trim(); push("250 2.1.0 OK\r\n"); }
            else if (/^RCPT TO:/i.test(line)) {
              const m = /<([^>]+)>/.exec(line);
              const addr = m ? m[1] : "";
              seen.rcptTo.push(addr);
              if (refuse[addr]) push(refuse[addr] + "\r\n");
              else push("250 2.1.5 OK\r\n");
            } else if (/^DATA$/i.test(line)) { inData = true; dataChunks = []; push("354 End data with <CR><LF>.<CR><LF>\r\n"); }
            else if (/^RSET$/i.test(line)) { seen.rset = true; push("250 OK\r\n"); }
            else if (/^QUIT$/i.test(line)) { push("221 Bye\r\n"); }
            else push("500 Unknown command\r\n");
          }
        };

        return {
          onData(chunk) {
            const nb = new Uint8Array(buf.length + chunk.length);
            nb.set(buf); nb.set(chunk, buf.length);
            buf = nb;
            process();
          },
        };
      });
    },
  };
}

test("smtpDotStuffChunks dot-stuffs leading dots and preserves clean bytes zero-copy", () => {
  const clean = new TextEncoder().encode("Subject: Test\r\n\r\nHello\r\n");
  const cleanChunks = mod.smtpDotStuffChunks(clean);
  assert.equal(cleanChunks.length, 1);
  assert.deepEqual(concatBytes(cleanChunks), clean);

  const dotted = new TextEncoder().encode(".start\r\nmiddle\r\n.\r\n.end\r\n");
  const stuffed = concatBytes(mod.smtpDotStuffChunks(dotted));
  assert.equal(new TextDecoder().decode(stuffed), "..start\r\nmiddle\r\n..\r\n..end\r\n");
  assert.deepEqual(unDotStuff(stuffed), dotted);

  const noCrlf = new TextEncoder().encode("Hello without newline");
  assert.equal(new TextDecoder().decode(concatBytes(mod.smtpDotStuffChunks(noCrlf))), "Hello without newline\r\n");
});

test("uniqueRecipients deduplicates across To, Cc, and Bcc", () => {
  const rcpts = mod.uniqueRecipients(
    "Alice <alice@example.com>, bob@example.com",
    "ALICE@example.com, carol@example.com",
    "dave@example.com, bob@example.com",
  );
  assert.deepEqual(rcpts, ["alice@example.com", "bob@example.com", "carol@example.com", "dave@example.com"]);
});

test("send_draft sends a multi-attachment draft unchanged byte-for-byte, preserves draft, and saves Sent copy", async () => {
  const cfg = mod.getConfig({ ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_FROM_NAME: "Sender", TIMEZONE: "UTC" });
  const built = mod.buildMessage(
    {
      to: "Primary <to@example.com>",
      cc: "cc1@example.com, cc2@example.com",
      subject: "Multi-attachment complaint",
      body: "Body line 1\n.leading dot line\nLine 3 with café",
      attachments: [
        { filename: "doc1.pdf", content_base64: Buffer.from("%PDF-1.4 fake pdf bytes\x00\xff").toString("base64") },
        { filename: "photo1.jpg", content_base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64") },
        { filename: "photo2.png", content_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]).toString("base64") },
        { filename: "notes.txt", content_base64: Buffer.from("attachment 4").toString("base64") },
        { filename: "evidence.zip", content_base64: Buffer.from("PK\x03\x04zip").toString("base64") },
      ],
    },
    null,
    cfg,
  );
  // Inject a Bcc header into the stored MIME message to verify To+Cc+Bcc envelope extraction
  const rawStr = new TextDecoder("latin1").decode(concatBytes(built.chunks)).replace(
    "MIME-Version: 1.0\r\n",
    "Bcc: hidden@example.com\r\nMIME-Version: 1.0\r\n",
  );
  const rawBytes = new Uint8Array(rawStr.length);
  for (let i = 0; i < rawStr.length; i++) rawBytes[i] = rawStr.charCodeAt(i);

  const bs = '(("text" "plain" ("charset" "utf-8") NIL NIL "quoted-printable" 50 3 NIL NIL NIL)' +
    '("application" "pdf" ("name" "doc1.pdf") NIL NIL "base64" 100 NIL ("attachment" ("filename" "doc1.pdf")) NIL)' +
    '("image" "jpeg" ("name" "photo1.jpg") NIL NIL "base64" 100 NIL ("attachment" ("filename" "photo1.jpg")) NIL)' +
    '("image" "png" ("name" "photo2.png") NIL NIL "base64" 100 NIL ("attachment" ("filename" "photo2.png")) NIL)' +
    '("text" "plain" ("name" "notes.txt") NIL NIL "base64" 100 1 NIL ("attachment" ("filename" "notes.txt")) NIL)' +
    '("application" "zip" ("name" "evidence.zip") NIL NIL "base64" 100 NIL ("attachment" ("filename" "evidence.zip")) NIL) "mixed" ("boundary" "x") NIL NIL)';

  const imap = makeImapMock({ drafts: new Map([["42", { raw: rawBytes, bodystructure: bs }]]) });
  const smtp = makeSmtpMock();
  globalThis.__testConnect = ({ hostname }) => hostname === "imap.mail.me.com" ? imap.socket() : smtp.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    const rpc = await mod.handleRpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "send_draft", arguments: { uid: 42 } } }, env);
    assert.equal(rpc.result.isError, false);
    const res = rpc.result.structuredContent;
    assert.equal(res.status, "sent");
    assert.equal(res.draft_folder, "Drafts");
    assert.equal(res.draft_uid, 42);
    assert.equal(res.draft_remains, true);
    assert.equal(res.attachments, 5);
    assert.equal(res.sent_copy_uid, 901);
    assert.equal(res.bytes_sent, rawBytes.length);
    assert.deepEqual(smtp.seen.rcptTo, ["to@example.com", "cc1@example.com", "cc2@example.com", "hidden@example.com"]);
    assert.deepEqual(unDotStuff(smtp.seen.rawDataBytes), rawBytes);
    assert.equal(imap.appended.length, 1);
    assert.equal(imap.appended[0].folder, "Sent Messages");
    assert.deepEqual(imap.appended[0].raw, rawBytes);
    assert.ok(!imap.commands.some(c => /STORE|EXPUNGE/i.test(c)), "send_draft must not delete or alter the draft");
  } finally {
    delete globalThis.__testConnect;
  }
});

test("send_draft refuses a UID that is not in Drafts and never opens SMTP", async () => {
  const imap = makeImapMock({ drafts: new Map([["10", { raw: new TextEncoder().encode("To: a@b.com\r\n\r\nhi\r\n") }]]) });
  const smtp = makeSmtpMock();
  globalThis.__testConnect = ({ hostname }) => hostname === "imap.mail.me.com" ? imap.socket() : smtp.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    const rpc = await mod.handleRpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "send_draft", arguments: { uid: 999 } } }, env);
    assert.equal(rpc.result.isError, true);
    assert.match(rpc.result.content[0].text, /UID 999 is not in 'Drafts'/);
    assert.equal(smtp.seen.connected, false);
    assert.equal(imap.appended.length, 0);
  } finally {
    delete globalThis.__testConnect;
  }
});

test("send_draft refuses to send the same draft twice when Message-ID is already in Sent Messages", async () => {
  const raw = new TextEncoder().encode("From: sender@icloud.com\r\nTo: to@example.com\r\nSubject: Dup\r\nMessage-ID: <DUP-123@icloud.com>\r\n\r\nHello\r\n");
  const imap = makeImapMock({
    drafts: new Map([["55", { raw }]]),
    sentMessageIds: new Map([["<DUP-123@icloud.com>", ["701"]]]),
  });
  const smtp = makeSmtpMock();
  globalThis.__testConnect = ({ hostname }) => hostname === "imap.mail.me.com" ? imap.socket() : smtp.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    const rpc = await mod.handleRpc({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "send_draft", arguments: { uid: 55 } } }, env);
    assert.equal(rpc.result.isError, true);
    assert.match(rpc.result.content[0].text, /already been sent/);
    assert.equal(smtp.seen.connected, false);
    assert.equal(imap.appended.length, 0);
  } finally {
    delete globalThis.__testConnect;
  }
});

test("send_draft aborts and reports failure when SMTP refuses any recipient", async () => {
  const raw = new TextEncoder().encode("From: sender@icloud.com\r\nTo: ok@example.com, bad@example.com\r\nSubject: Refusal test\r\nMessage-ID: <REF-1@icloud.com>\r\n\r\nHello\r\n");
  const imap = makeImapMock({ drafts: new Map([["60", { raw }]]) });
  const smtp = makeSmtpMock({ refuse: { "bad@example.com": "550 5.1.1 User unknown" } });
  globalThis.__testConnect = ({ hostname }) => hostname === "imap.mail.me.com" ? imap.socket() : smtp.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    const rpc = await mod.handleRpc({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "send_draft", arguments: { uid: 60 } } }, env);
    assert.equal(rpc.result.isError, true);
    assert.match(rpc.result.content[0].text, /recipient refused.*bad@example.com/);
    assert.equal(smtp.seen.dataReceived, false);
    assert.equal(smtp.seen.rset, true);
    assert.equal(imap.appended.length, 0);
  } finally {
    delete globalThis.__testConnect;
  }
});

test("send_draft reports failure when SMTP DATA fails and does not save Sent copy", async () => {
  const raw = new TextEncoder().encode("From: sender@icloud.com\r\nTo: ok@example.com\r\nSubject: Data fail\r\nMessage-ID: <FAIL-1@icloud.com>\r\n\r\nHello\r\n");
  const imap = makeImapMock({ drafts: new Map([["61", { raw }]]) });
  const smtp = makeSmtpMock({ dataError: "554 5.7.1 Message rejected" });
  globalThis.__testConnect = ({ hostname }) => hostname === "imap.mail.me.com" ? imap.socket() : smtp.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    const rpc = await mod.handleRpc({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "send_draft", arguments: { uid: 61 } } }, env);
    assert.equal(rpc.result.isError, true);
    assert.match(rpc.result.content[0].text, /SMTP message failed: 554/);
    assert.equal(imap.appended.length, 0);
  } finally {
    delete globalThis.__testConnect;
  }
});


function makeMoveMock({ caps = "MOVE UIDPLUS", folders = { INBOX: ["7", "8"], Archive: [], Junk: [] } } = {}) {
  const store = new Map(Object.entries(folders).map(([k, v]) => [k, new Map(v.map(u => [u, { deleted: false }]))]));
  const commands = [];
  let nextUid = 500;
  const socket = () => createMockSocket((push) => {
    push("* OK iCloud IMAP mock ready\r\n");
    let buf = "";
    let selected = null;
    return {
      onData(chunk) {
        buf += new TextDecoder().decode(chunk);
        let idx;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
          if (!line) continue;
          const sp = line.indexOf(" "); const tag = line.slice(0, sp); const cmd = line.slice(sp + 1);
          commands.push(cmd);
          const box = () => store.get(selected);
          if (/^LOGIN /i.test(cmd)) push(tag + " OK LOGIN completed\r\n");
          else if (/^LOGOUT$/i.test(cmd)) push("* BYE\r\n" + tag + " OK LOGOUT\r\n");
          else if (/^LIST /i.test(cmd)) {
            push('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
            push('* LIST (\\HasNoChildren \\Archive) "/" "Archive"\r\n');
            push('* LIST (\\HasNoChildren \\Junk) "/" "Junk"\r\n');
            push('* LIST (\\Noselect \\HasChildren) "/" "Projects"\r\n');
            push(tag + " OK LIST completed\r\n");
          } else if (/^(EXAMINE|SELECT) /i.test(cmd)) {
            selected = /"([^"]+)"/.exec(cmd)[1];
            push(tag + " OK [READ-WRITE] completed\r\n");
          } else if (/^CAPABILITY$/i.test(cmd)) {
            push("* CAPABILITY IMAP4rev1 " + caps + "\r\n" + tag + " OK CAPABILITY completed\r\n");
          } else if (/^UID SEARCH UID /i.test(cmd)) {
            const uid = cmd.split(/\s+/).pop();
            push("* SEARCH" + (box().has(uid) ? " " + uid : "") + "\r\n" + tag + " OK SEARCH completed\r\n");
          } else if (/^UID (MOVE|COPY) /i.test(cmd)) {
            const [, op, uid, dst] = /^UID (MOVE|COPY) (\d+) "([^"]+)"/i.exec(cmd);
            const newUid = String(++nextUid);
            store.get(dst).set(newUid, { deleted: false });
            if (op.toUpperCase() === "MOVE") {
              box().delete(uid);
              push("* OK [COPYUID 77 " + uid + " " + newUid + "] Moved\r\n* 1 EXPUNGE\r\n" + tag + " OK MOVE completed\r\n");
            } else {
              push(tag + " OK [COPYUID 77 " + uid + " " + newUid + "] COPY completed\r\n");
            }
          } else if (/^UID STORE (\d+) \+FLAGS\.SILENT \(\\Deleted\)$/i.test(cmd)) {
            box().get(cmd.split(" ")[2]).deleted = true;
            push(tag + " OK STORE completed\r\n");
          } else if (/^UID EXPUNGE /i.test(cmd)) {
            const uid = cmd.split(/\s+/).pop();
            if (box().get(uid)?.deleted) { box().delete(uid); push("* 1 EXPUNGE\r\n"); }
            push(tag + " OK EXPUNGE completed\r\n");
          } else push(tag + " BAD Unknown command\r\n");
        }
      },
    };
  });
  return { store, commands, socket };
}

async function callMove(mock, args) {
  globalThis.__testConnect = () => mock.socket();
  try {
    const env = { ICLOUD_EMAIL: "sender@icloud.com", ICLOUD_APP_PASSWORD: "pw" };
    return (await mod.handleRpc({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "move_message", arguments: args } }, env)).result;
  } finally {
    delete globalThis.__testConnect;
  }
}

test("move_message moves one message with UID MOVE and reports its new UID", async () => {
  const mock = makeMoveMock();
  const res = await callMove(mock, { folder: "INBOX", uid: 7, to_folder: "archive" });
  assert.equal(res.isError, false, res.content[0].text);
  assert.deepEqual(res.structuredContent, {
    status: "moved", from_folder: "INBOX", uid: 7, to_folder: "Archive", new_uid: 501, method: "UID MOVE",
  });
  assert.deepEqual([...mock.store.get("INBOX").keys()], ["8"]);
  assert.deepEqual([...mock.store.get("Archive").keys()], ["501"]);
  assert.ok(mock.commands.includes('UID MOVE 7 "Archive"'));
  assert.ok(!mock.commands.some(c => /^EXPUNGE$/i.test(c)), "never a folder-wide EXPUNGE");
});

test("move_message falls back to UID COPY + UID EXPUNGE of that UID only", async () => {
  const mock = makeMoveMock({ caps: "UIDPLUS", folders: { INBOX: ["7", "8"], Archive: [], Junk: [] } });
  mock.store.get("INBOX").get("8").deleted = true; // someone else's pending delete must survive
  const res = await callMove(mock, { folder: "INBOX", uid: 7, to_folder: "Junk" });
  assert.equal(res.isError, false, res.content[0].text);
  assert.equal(res.structuredContent.status, "moved");
  assert.equal(res.structuredContent.method, "UID COPY + UID EXPUNGE");
  assert.equal(res.structuredContent.new_uid, 501);
  assert.deepEqual([...mock.store.get("INBOX").keys()], ["8"]);
  assert.deepEqual([...mock.store.get("Junk").keys()], ["501"]);
  assert.ok(mock.commands.includes("UID EXPUNGE 7"));
});

test("move_message refuses unsafe or impossible moves without touching mail", async () => {
  const cases = [
    [{}, { folder: "INBOX", uid: 99, to_folder: "Archive" }, /not found in 'INBOX'/],
    [{}, { folder: "INBOX", uid: 7, to_folder: "inbox" }, /already in 'INBOX'/],
    [{}, { folder: "INBOX", uid: 7, to_folder: "Projects" }, /cannot hold messages/],
    [{}, { folder: "INBOX", uid: 7, to_folder: "Nowhere" }, /Folder not found/],
    [{}, { folder: "INBOX", uid: 0, to_folder: "Archive" }, /positive integer/],
    [{ caps: "" }, { folder: "INBOX", uid: 7, to_folder: "Archive" }, /neither MOVE nor UIDPLUS/],
  ];
  for (const [opts, args, msg] of cases) {
    const mock = makeMoveMock(opts);
    const res = await callMove(mock, args);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.match(res.content[0].text, msg);
    assert.deepEqual([...mock.store.get("INBOX").keys()], ["7", "8"], JSON.stringify(args));
    assert.ok(!mock.commands.some(c => /^UID (MOVE|COPY|STORE|EXPUNGE)/i.test(c)), JSON.stringify(args));
  }
  const missing = await mod.handleRpc({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "move_message", arguments: { folder: "INBOX", uid: 7 } } }, {});
  assert.match(missing.result.content[0].text, /missing required argument 'to_folder'/);
});
