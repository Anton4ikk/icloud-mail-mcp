import { connect } from "cloudflare:sockets";

const IMAP_HOST = "imap.mail.me.com", IMAP_PORT = 993;
const SMTP_HOST = "smtp.mail.me.com", SMTP_PORT = 587;
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 30000;
const enc = new TextEncoder();
const dec = new TextDecoder();

class MailError extends Error {}

function getConfig(env) {
  const email = String((env && env.ICLOUD_EMAIL) || "").trim();
  if (!email || !email.includes("@")) throw new MailError("ICLOUD_EMAIL is not configured");
  const imapUser = String((env && env.ICLOUD_IMAP_USER) || "").trim() || email.split("@")[0];
  const fromName = String((env && env.ICLOUD_FROM_NAME) || "").trim();
  const timeZone = String((env && env.TIMEZONE) || "UTC").trim() || "UTC";
  const fromHeader = fromName ? fromName + " <" + email + ">" : email;
  return { email, imapUser, fromName, timeZone, fromHeader };
}

// ---------------- small helpers ----------------
function latin1(b) {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return s;
}
function binToBytes(s) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; }
function decodeCharset(bytes, cs) {
  cs = String(cs || "utf-8").trim().toLowerCase().replace(/^"|"$/g, "");
  if (cs === "us-ascii" || cs === "ascii") cs = "utf-8";
  if (cs === "iso-8859-1" || cs === "latin1") return latin1(bytes);
  try { return new TextDecoder(cs).decode(bytes); } catch { return dec.decode(bytes); }
}
function isAscii(s) { return !/[^\x00-\x7f]/.test(s); }
function strOf(v) { return v == null ? "" : (v instanceof Uint8Array ? dec.decode(v) : String(v)); }
function toBytes(v) { return v instanceof Uint8Array ? v : (v == null ? new Uint8Array(0) : binToBytes(String(v))); }
function withTimeout(p, ms = TIMEOUT_MS) {
  let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new MailError("network timeout")), ms); })]).finally(() => clearTimeout(t));
}
function q(s) { return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'; }

function mutf7Decode(s) {
  return s.replace(/&([^-]*)-/g, (m, c) => {
    if (c === "") return "&";
    try {
      let b = c.replace(/,/g, "/"); while (b.length % 4) b += "=";
      const bin = atob(b); let out = "";
      for (let i = 0; i + 1 < bin.length; i += 2) out += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
      return out;
    } catch { return m; }
  });
}
function mutf7Encode(s) {
  let out = "", buf = [];
  const flush = () => { if (buf.length) { let bin = ""; for (const u of buf) bin += String.fromCharCode(u >> 8, u & 255); out += "&" + btoa(bin).replace(/=+$/, "").replace(/\//g, ",") + "-"; buf = []; } };
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c >= 0x20 && c <= 0x7e) { flush(); out += c === 38 ? "&-" : s[i]; } else buf.push(c); }
  flush(); return out;
}

// ---------------- line/byte connection ----------------
class Conn {
  constructor(sock) { this.sock = sock; this.reader = sock.readable.getReader(); this.writer = sock.writable.getWriter(); this.buf = new Uint8Array(0); this.pos = 0; this.tagN = 0; }
  async fill() {
    const r = await withTimeout(this.reader.read());
    if (r.done) throw new MailError("connection closed by server");
    const rest = this.buf.length - this.pos;
    if (rest === 0) { this.buf = r.value; this.pos = 0; }
    else { const nb = new Uint8Array(rest + r.value.length); nb.set(this.buf.subarray(this.pos)); nb.set(r.value, rest); this.buf = nb; this.pos = 0; }
  }
  async readLine() {
    let from = this.pos;
    for (;;) {
      const idx = this.buf.indexOf(10, from);
      if (idx >= 0) { const end = idx > this.pos && this.buf[idx - 1] === 13 ? idx - 1 : idx; const line = dec.decode(this.buf.subarray(this.pos, end)); this.pos = idx + 1; return line; }
      const consumed = this.buf.length - this.pos; await this.fill(); from = this.pos + consumed;
    }
  }
  async readN(n) {
    const out = new Uint8Array(n); let got = 0;
    while (got < n) {
      if (this.pos >= this.buf.length) { await this.fill(); continue; }
      const take = Math.min(n - got, this.buf.length - this.pos);
      out.set(this.buf.subarray(this.pos, this.pos + take), got); got += take; this.pos += take;
    }
    return out;
  }
  async write(b) {
    const bytes = typeof b === "string" ? enc.encode(b) : b;
    const STEP = 65536;
    if (bytes.length <= STEP) { await withTimeout(this.writer.write(bytes)); return; }
    for (let off = 0; off < bytes.length; off += STEP) {
      await withTimeout(this.writer.write(bytes.subarray(off, Math.min(off + STEP, bytes.length))));
    }
  }
  async readResponse() {
    const segs = [];
    for (;;) { const line = await this.readLine(); const m = /\{(\d+)\+?\}$/.exec(line); segs.push(line); if (!m) return segs; segs.push(await this.readN(+m[1])); }
  }
  async cmd(pieces) {
    const tag = "A" + (++this.tagN); const untagged = []; let cur = tag + " ";
    for (const p of pieces) {
      if (typeof p === "string") { cur += p; continue; }
      const len = p instanceof Uint8Array ? p.length : p.total;
      cur += "{" + len + "}\r\n"; await this.write(cur); cur = "";
      for (;;) {
        const segs = await this.readResponse(); const l = segs[0];
        if (l.startsWith("+")) break;
        if (l.startsWith(tag + " ")) throw new MailError("Server rejected command: " + l.slice(tag.length + 1));
        untagged.push(segs);
      }
      if (p instanceof Uint8Array) await this.write(p); else for (const c of p.chunks) await this.write(c);
    }
    await this.write(cur + "\r\n");
    for (;;) {
      const segs = await this.readResponse(); const l = segs[0];
      if (l.startsWith(tag + " ")) { const st = l.slice(tag.length + 1); return { ok: st.startsWith("OK"), status: st, untagged }; }
      if (!l.startsWith("+")) untagged.push(segs);
    }
  }
  async close() { try { this.reader.releaseLock(); this.writer.releaseLock(); } catch {} try { await this.sock.close(); } catch {} }
}

// IMAP response parser (segments = text lines and literals)
function parseSegs(segs) {
  let si = 0, s = segs[0], p = 0;
  const skip = () => { while (p < s.length && s[p] === " ") p++; };
  function val() {
    const c = s[p];
    if (c === "(") { p++; const arr = []; for (;;) { skip(); if (p >= s.length) return arr; if (s[p] === ")") { p++; return arr; } const st = p; const v = val(); if (p === st) p++; else arr.push(v); } }
    if (c === '"') { p++; let o = ""; while (p < s.length) { const ch = s[p++]; if (ch === "\\") { o += s[p++]; continue; } if (ch === '"') break; o += ch; } return o; }
    if (c === "{") { const m = /^\{(\d+)\+?\}$/.exec(s.slice(p)); if (m) { const lit = segs[si + 1]; si += 2; s = segs[si] ?? ""; p = 0; return lit; } }
    const st = p; let depth = 0;
    while (p < s.length) { const ch = s[p]; if (ch === "[") depth++; else if (ch === "]") depth--; else if (depth <= 0 && (ch === " " || ch === ")" || ch === "(")) break; p++; }
    const a = s.slice(st, p); return a === "NIL" ? null : a;
  }
  const out = [];
  for (;;) { skip(); if (p >= s.length) break; const st = p, ssi = si; const v = val(); if (p === st && si === ssi) p++; else out.push(v); }
  return out;
}


// The app password is stored as an AES-GCM ciphertext secret (ICLOUD_PW_ENC), keyed from the MCP token secret.
let pwCache = null;
async function getPw(env) {
  if (env.ICLOUD_APP_PASSWORD) return env.ICLOUD_APP_PASSWORD;
  if (pwCache && pwCache.src === env.ICLOUD_PW_ENC) return pwCache.pw;
  if (!env.ICLOUD_PW_ENC || !env.MCP_TOKEN) throw new MailError("Mail password secret is not configured");
  const base = await crypto.subtle.importKey("raw", enc.encode(env.MCP_TOKEN), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("mail-mcp"), info: enc.encode("icloud-pw") }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const raw = binToBytes(atob(env.ICLOUD_PW_ENC));
  const pw = dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12)));
  pwCache = { src: env.ICLOUD_PW_ENC, pw };
  return pw;
}

// ---------------- IMAP ----------------
async function imapOpen(env) {
  const cfg = getConfig(env);
  const pw = await getPw(env);
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    let conn;
    try {
      const sock = connect({ hostname: IMAP_HOST, port: IMAP_PORT }, { secureTransport: "on", allowHalfOpen: false });
      conn = new Conn(sock);
      await conn.readResponse();
      let r = await conn.cmd(["LOGIN " + q(cfg.imapUser) + " " + q(pw)]);
      if (!r.ok) r = await conn.cmd(["LOGIN " + q(cfg.email) + " " + q(pw)]);
      if (!r.ok) { await conn.close(); throw new MailError("IMAP login failed: " + r.status); }
      return conn;
    } catch (e) {
      if (e instanceof MailError && /login failed/.test(e.message)) throw e;
      last = e; if (conn) await conn.close();
      await new Promise(r => setTimeout(r, 500 + attempt * 1000));
    }
  }
  throw new MailError("Cannot connect to " + IMAP_HOST + ":" + IMAP_PORT + ": " + (last && last.message));
}
async function withImap(env, fn) {
  const conn = await imapOpen(env);
  try { return await fn(conn); }
  finally { try { await withTimeout(conn.cmd(["LOGOUT"]), 3000); } catch {} await conn.close(); }
}
async function listFolders(conn) {
  const r = await conn.cmd(['LIST "" "*"']);
  if (!r.ok) throw new MailError("LIST failed");
  const res = [];
  for (const segs of r.untagged) {
    const v = parseSegs(segs);
    if (String(v[1]).toUpperCase() !== "LIST" || !Array.isArray(v[2])) continue;
    const raw = strOf(v[4]); const flags = v[2].map(String);
    res.push({ name: mutf7Decode(raw), raw, flags, selectable: !flags.some(f => f.toLowerCase() === "\\noselect") });
  }
  return res;
}
function special(folders, flag, fallback) {
  for (const f of folders) if (f.flags.some(x => x.toLowerCase() === flag.toLowerCase())) return f.raw;
  for (const f of folders) if (f.name.toLowerCase() === fallback.toLowerCase()) return f.raw;
  return mutf7Encode(fallback);
}
async function resolveFolder(conn, name, folders) {
  folders = folders || await listFolders(conn);
  for (const f of folders) if (name === f.raw || name === f.name) return f.raw;
  const l = String(name).toLowerCase();
  for (const f of folders) if (l === f.raw.toLowerCase() || l === f.name.toLowerCase()) return f.raw;
  const aliases = { sent: ["\\Sent", "Sent Messages"], drafts: ["\\Drafts", "Drafts"], junk: ["\\Junk", "Junk"], trash: ["\\Trash", "Deleted Messages"], archive: ["\\Archive", "Archive"], inbox: [null, "INBOX"] };
  if (aliases[l]) { const [fl, fb] = aliases[l]; return fl === null ? "INBOX" : special(folders, fl, fb); }
  throw new MailError("Folder not found: '" + name + "'. Use list_folders to see names.");
}
async function selectFolder(conn, raw, readonly = true) {
  const r = await conn.cmd([(readonly ? "EXAMINE " : "SELECT ") + q(raw)]);
  if (!r.ok) throw new MailError("Cannot open folder '" + mutf7Decode(raw) + "': " + r.status);
}
async function uidFetch(conn, uids, spec) {
  const m = new Map();
  if (!uids.length) return m;
  const r = await conn.cmd(["UID FETCH " + uids.join(",") + " " + spec]);
  if (!r.ok) throw new MailError("FETCH failed: " + r.status);
  for (const segs of r.untagged) {
    const v = parseSegs(segs);
    if (String(v[2]).toUpperCase() !== "FETCH" || !Array.isArray(v[3])) continue;
    const o = {}; const kv = v[3];
    for (let i = 0; i + 1 < kv.length; i += 2) o[String(kv[i]).toUpperCase()] = kv[i + 1];
    if (o.UID) { const prev = m.get(String(o.UID)); m.set(String(o.UID), prev ? Object.assign(prev, o) : o); }
  }
  return m;
}
function getKey(o, prefix, exactPart) {
  for (const k of Object.keys(o)) {
    if (exactPart ? (k === prefix || k.startsWith(prefix + "<")) : k.startsWith(prefix)) return o[k];
  }
  return undefined;
}
async function uidSearch(conn, criteria, extra = "") {
  const asciiParts = []; let literal = null;
  for (const [k, v] of criteria) { if (isAscii(v)) asciiParts.push(k + " " + q(v)); else if (!literal) literal = [k, v]; }
  if (extra) asciiParts.push(extra);
  let r;
  if (literal) r = await conn.cmd(["UID SEARCH CHARSET UTF-8 " + [...asciiParts, literal[0]].join(" ") + " ", enc.encode(literal[1])]);
  else r = await conn.cmd(["UID SEARCH " + (asciiParts.join(" ") || "ALL")]);
  if (!r.ok) throw new MailError("SEARCH failed: " + r.status);
  const out = [];
  for (const segs of r.untagged) { const l = segs[0]; if (/^\* SEARCH\b/i.test(l)) out.push(...l.slice(8).trim().split(/\s+/).filter(Boolean)); }
  return out;
}

// ---------------- parsing ----------------
function decodeWords(v) {
  if (/[\x80-\xff]/.test(v)) { try { v = new TextDecoder("utf-8", { fatal: true }).decode(binToBytes(v)); } catch {} }
  v = v.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, "$1");
  v = v.replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bBqQ])\?([^?]*)\?=/g, (m, cs, e, t) => {
    try {
      let bin;
      if (e === "b" || e === "B") { let b = t.replace(/[^A-Za-z0-9+/]/g, ""); while (b.length % 4) b += "="; bin = atob(b); }
      else bin = t.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      return decodeCharset(binToBytes(bin), cs);
    } catch { return m; }
  });
  return v.replace(/\s+/g, " ").trim();
}
function parseHeaderBlock(bin) {
  const end = bin.search(/\r?\n\r?\n/); const head = end >= 0 ? bin.slice(0, end) : bin;
  const H = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":"); if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(); (H[k] = H[k] || []).push(line.slice(i + 1).trim());
  }
  return H;
}
function hv(H, k) { const v = H[k.toLowerCase()]; return v ? decodeWords(v[0]) : ""; }
function parseCT(v) {
  const t = (v || "text/plain").split(";")[0].trim().toLowerCase(); const params = {};
  const re = /;\s*([^=\s;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g; let m;
  while ((m = re.exec(v || ""))) { let x = m[2].trim(); if (x.startsWith('"')) x = x.slice(1, -1).replace(/\\(.)/g, "$1"); params[m[1].toLowerCase()] = x; }
  return { type: t, params };
}
function qpDecodeBin(s) { return s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))); }
function decodeBodyBin(bin, cte, cs) {
  cte = String(cte || "").toLowerCase();
  if (cte === "base64") { let b = bin.replace(/[^A-Za-z0-9+/]/g, ""); b = b.slice(0, b.length - (b.length % 4)); try { bin = atob(b); } catch { bin = ""; } }
  else if (cte === "quoted-printable") bin = qpDecodeBin(bin);
  return decodeCharset(binToBytes(bin), cs).replace(/\r\n?/g, "\n");
}
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "\u00a9", reg: "\u00ae", hellip: "\u2026", laquo: "\u00ab", raquo: "\u00bb", euro: "\u20ac", rsquo: "\u2019", lsquo: "\u2018", ldquo: "\u201c", rdquo: "\u201d", mdash: "\u2014", ndash: "\u2013", ordm: "\u00ba", ordf: "\u00aa", eacute: "\u00e9", aacute: "\u00e1", ccedil: "\u00e7", atilde: "\u00e3", otilde: "\u00f5" };
function unescapeHtml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return m; } }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function htmlToText(h) {
  const links = [];
  h = h.replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  h = h.replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi, (m, a, b, c) => { const href = unescapeHtml((a ?? b ?? c ?? "").trim()); if (/^https?:\/\//i.test(href)) links.push(href); return ""; });
  h = h.replace(/<\/?(p|div|br|tr|li|h[1-6]|table|blockquote|hr)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, "");
  let t = unescapeHtml(h).replace(/[ \t\r\f\v\u00a0]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n");
  return { text: t.trim(), links };
}
const URL_RE = /https?:\/\/[^\s<>"'\)\]]+/g;
function finishAnalysis(plain, htmls, links) {
  const text = (plain.filter(x => x.trim()).join("\n\n") || htmls.join("\n\n")).trim();
  const all = links.concat(text.match(URL_RE) || []); const seen = new Set(), uniq = [];
  for (let l of all) { l = unescapeHtml(l).replace(/[.,;]+$/, ""); if (!seen.has(l)) { seen.add(l); uniq.push(l); } }
  return { text, links: uniq };
}
// MIME walk on (possibly truncated) raw text, used for search snippets
function mimeWalk(bin, acc, depth = 0) {
  if (depth > 6) return;
  const H = parseHeaderBlock(bin); const sep = bin.search(/\r?\n\r?\n/);
  const body = sep >= 0 ? bin.slice(sep).replace(/^\r?\n\r?\n/, "") : "";
  const ct = parseCT(H["content-type"] && H["content-type"][0]);
  if (ct.type.startsWith("multipart/") && ct.params.boundary) {
    const parts = body.split("--" + ct.params.boundary);
    for (let i = 1; i < parts.length; i++) { if (parts[i].startsWith("--")) break; mimeWalk(parts[i].replace(/^\r?\n/, ""), acc, depth + 1); if (acc.plain.length) return; }
    return;
  }
  const disp = ((H["content-disposition"] || [""])[0].split(";")[0] || "").trim().toLowerCase();
  if (disp === "attachment") return;
  const cte = (H["content-transfer-encoding"] || [""])[0];
  if (ct.type === "text/plain") acc.plain.push(decodeBodyBin(body, cte, ct.params.charset));
  else if (ct.type === "text/html" && !acc.html.length) acc.html.push(htmlToText(decodeBodyBin(body, cte, ct.params.charset)).text);
}
function bsParams(x) { const o = {}; if (Array.isArray(x)) for (let i = 0; i + 1 < x.length; i += 2) o[strOf(x[i]).toLowerCase()] = strOf(x[i + 1]); return o; }
function filenameFrom(p, key) {
  if (p[key + "*"] !== undefined) return rfc2231(p[key + "*"]);
  const segs = Object.keys(p).filter(k => k.startsWith(key + "*")).sort((a, b) => parseInt(a.slice(key.length + 1)) - parseInt(b.slice(key.length + 1)));
  if (segs.length) { const starred = segs.some(k => k.endsWith("*") && k !== key + "*"); const joined = segs.map(k => p[k]).join(""); return starred ? rfc2231(joined) : decodeWords(joined); }
  return p[key] ? decodeWords(p[key]) : "";
}
function rfc2231(v) {
  const m = /^([^']*)'[^']*'(.*)$/.exec(v); const cs = m ? m[1] : "utf-8"; const t = m ? m[2] : v;
  try { return decodeCharset(binToBytes(t.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))), cs || "utf-8"); } catch { return v; }
}
function walkBS(bs, num, out) {
  if (!Array.isArray(bs)) return;
  if (Array.isArray(bs[0])) { let i = 0; while (i < bs.length && Array.isArray(bs[i])) { walkBS(bs[i], num ? num + "." + (i + 1) : String(i + 1), out); i++; } return; }
  const type = (strOf(bs[0]) + "/" + strOf(bs[1])).toLowerCase(); const params = bsParams(bs[2]);
  const cte = strOf(bs[5] || "7bit").toLowerCase(); const size = +strOf(bs[6]) || 0; const part = num || "1";
  if (type === "message/rfc822" && Array.isArray(bs[8])) { if (Array.isArray(bs[8][0])) walkBS(bs[8], part, out); else walkBS(bs[8], part + ".1", out); return; }
  const di = type.startsWith("text/") ? 9 : 8; const disp = Array.isArray(bs[di]) ? bs[di] : null;
  const dtype = disp ? strOf(disp[0]).toLowerCase() : ""; const dparams = disp ? bsParams(disp[1]) : {};
  const fname = filenameFrom(dparams, "filename") || filenameFrom(params, "name");
  if (dtype === "attachment" || (fname && type !== "text/plain" && type !== "text/html")) {
    out.attachments.push({ filename: fname || "(unnamed)", content_type: type, size_bytes: cte === "base64" ? Math.floor(size * 76 / 78 * 3 / 4) : size });
    return;
  }
  if (type === "text/plain" || type === "text/html") out.texts.push({ part, type, cte, charset: params.charset || "utf-8" });
}
function parseDate(H, internal) {
  let t = Date.parse(hv(H, "Date").replace(/\s*\([^)]*\)\s*$/, ""));
  if (isNaN(t) && internal) t = Date.parse(String(internal).replace(/^(\d+)-(\w+)-(\d+)/, "$1 $2 $3"));
  return isNaN(t) ? null : t;
}
function iso(t) { return t == null ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, "+00:00"); }

async function fetchViews(conn, raw, uids, maxChars) {
  await selectFolder(conn, raw);
  const meta = await uidFetch(conn, uids, "(UID INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])");
  const views = [];
  for (const [uid, o] of meta) {
    const H = parseHeaderBlock(latin1(toBytes(getKey(o, "BODY[HEADER"))));
    const out = { texts: [], attachments: [] }; walkBS(o.BODYSTRUCTURE, "", out);
    const want = out.texts.slice(0, 8); const plain = [], htmls = [], links = [];
    if (want.length) {
      const capPlain = Math.min(400000, maxChars * 6 + 4096);
      const spec = "(UID " + want.map(t => "BODY.PEEK[" + t.part + "]<0." + (t.type === "text/plain" ? capPlain : 400000) + ">").join(" ") + ")";
      const got = (await uidFetch(conn, [uid], spec)).get(uid) || {};
      for (const t of want) {
        const v = getKey(got, "BODY[" + t.part + "]", true); if (v == null) continue;
        const txt = decodeBodyBin(latin1(toBytes(v)), t.cte, t.charset);
        if (t.type === "text/plain") plain.push(txt); else { const h = htmlToText(txt); htmls.push(h.text); links.push(...h.links); }
      }
    }
    const a = finishAnalysis(plain, htmls, links);
    views.push({ uid: +uid, folder: mutf7Decode(raw), date: iso(parseDate(H, o.INTERNALDATE)),
      from: hv(H, "From"), to: hv(H, "To"), cc: hv(H, "Cc"), reply_to: hv(H, "Reply-To"), subject: hv(H, "Subject"),
      message_id: hv(H, "Message-ID"), in_reply_to: hv(H, "In-Reply-To"), references: hv(H, "References"),
      text: a.text.slice(0, maxChars), text_truncated: a.text.length > maxChars, links: a.links, attachments: out.attachments });
  }
  return views;
}

// ---------------- tools ----------------
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function imapDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s)); if (!m) throw new MailError("Bad date '" + s + "'; use YYYY-MM-DD");
  return (+m[3]) + "-" + MONTHS[+m[2] - 1] + "-" + m[1];
}
async function toolListFolders(env) {
  return withImap(env, async c => (await listFolders(c)).map(f => ({ name: f.name, raw: f.raw, flags: f.flags })));
}
async function toolSearch(env, a) {
  const limit = Math.max(1, Math.min(parseInt(a.limit ?? 50) || 50, 200));
  return withImap(env, async conn => {
    const all = await listFolders(conn); let targets = [];
    if (a.folders && a.folders.length) { for (const f of a.folders) targets.push(await resolveFolder(conn, f, all)); }
    else for (const f of all) {
      if (!f.selectable) continue;
      const low = f.flags.map(x => x.toLowerCase());
      if (!a.include_junk_and_deleted && (low.includes("\\junk") || low.includes("\\trash") || f.name === "Junk" || f.name === "Deleted Messages")) continue;
      targets.push(f.raw);
    }
    const crit = [];
    if (a.query) crit.push(["TEXT", a.query]); if (a.from_addr) crit.push(["FROM", a.from_addr]);
    if (a.to_addr) crit.push(["TO", a.to_addr]); if (a.subject) crit.push(["SUBJECT", a.subject]);
    const extra = []; if (a.since) extra.push("SINCE " + imapDate(a.since)); if (a.before) extra.push("BEFORE " + imapDate(a.before));
    const nonascii = crit.filter(([k, v]) => !isAscii(v)).slice(1);
    const results = [], errors = [];
    for (const raw of targets) {
      try {
        await selectFolder(conn, raw);
        let uids = await uidSearch(conn, crit, extra.join(" ")); uids = uids.slice(-limit);
        if (!uids.length) continue;
        const got = await uidFetch(conn, uids, "(UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE FROM TO SUBJECT CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.8192>)");
        for (const [uid, o] of got) {
          const hb = latin1(toBytes(getKey(o, "BODY[HEADER"))); const H = parseHeaderBlock(hb);
          const acc = { plain: [], html: [] };
          try { mimeWalk(hb.replace(/(\r?\n)*$/, "") + "\r\n\r\n" + latin1(toBytes(getKey(o, "BODY[TEXT]"))), acc); } catch {}
          const t = parseDate(H, o.INTERNALDATE);
          const s = { uid: +uid, folder: mutf7Decode(raw), date: iso(t), from: hv(H, "From"), to: hv(H, "To"), subject: hv(H, "Subject"),
            snippet: (acc.plain.join(" ") || acc.html.join(" ")).replace(/\s+/g, " ").trim().slice(0, 240), _ts: t || 0 };
          let ok = true;
          for (const [k, v] of nonascii) { const hay = { FROM: s.from, TO: s.to, SUBJECT: s.subject }[k] ?? (s.subject + " " + s.snippet); if (!hay.toLowerCase().includes(v.toLowerCase())) ok = false; }
          if (ok) results.push(s);
        }
      } catch (e) {
        if (!(e instanceof MailError) || /connection|timeout/i.test(e.message)) throw e;
        errors.push(mutf7Decode(raw) + ": " + e.message);
      }
    }
    results.sort((x, y) => y._ts - x._ts); const top = results.slice(0, limit); for (const r of top) delete r._ts;
    const out = { count: top.length, folders_searched: targets.length, messages: top }; if (errors.length) out.errors = errors;
    return out;
  });
}
async function toolGetMessage(env, a) {
  return withImap(env, async conn => {
    const raw = await resolveFolder(conn, a.folder);
    const v = await fetchViews(conn, raw, [String(parseInt(a.uid))], parseInt(a.max_chars ?? 20000) || 20000);
    if (!v.length) throw new MailError("Message UID " + a.uid + " not found in '" + mutf7Decode(raw) + "'");
    return v[0];
  });
}
const MSGID_RE = /<[^<>\s]+>/g;
const SUBJ_PREFIX = /^\s*((re|fw|fwd|aw|wg|res|rv|tr|sv|vs|отв|пересл|ответ)\s*(\[\d+\])?\s*:\s*)+/i;
function normSubject(s) { return (s || "").replace(SUBJ_PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase(); }
const ID_SPEC = "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES SUBJECT)])";
function idsOf(H) { return (hv(H, "Message-ID") + " " + hv(H, "In-Reply-To") + " " + hv(H, "References")).match(MSGID_RE) || []; }
async function toolGetThread(env, a) {
  const maxc = parseInt(a.max_chars_per_message ?? 4000) || 4000; const uid0 = String(parseInt(a.uid));
  return withImap(env, async conn => {
    const all = await listFolders(conn); const raw0 = await resolveFolder(conn, a.folder, all);
    await selectFolder(conn, raw0);
    const r0 = (await uidFetch(conn, [uid0], ID_SPEC)).get(uid0);
    if (!r0) throw new MailError("Message UID " + a.uid + " not found in '" + mutf7Decode(raw0) + "'");
    const H0 = parseHeaderBlock(latin1(toBytes(getKey(r0, "BODY[HEADER"))));
    const ids = new Set(idsOf(H0));
    const targets = []; for (const r of ["INBOX", special(all, "\\Sent", "Sent Messages"), raw0]) if (!targets.includes(r)) targets.push(r);
    const found = new Set([raw0 + "\u0000" + uid0]); const searched = new Set();
    for (let round = 0; round < 3; round++) {
      const newIds = [...ids].filter(i => !searched.has(i)); if (!newIds.length) break;
      for (const raw of targets) {
        await selectFolder(conn, raw); const uids = new Set();
        for (const mid of newIds.slice(0, 40)) {
          if (!isAscii(mid)) continue;
          const r = await conn.cmd(["UID SEARCH OR HEADER Message-ID " + q(mid) + " OR HEADER References " + q(mid) + " HEADER In-Reply-To " + q(mid)]);
          if (r.ok) for (const segs of r.untagged) if (/^\* SEARCH\b/i.test(segs[0])) segs[0].slice(8).trim().split(/\s+/).filter(Boolean).forEach(u => uids.add(u));
        }
        const fresh = [...uids].filter(u => !found.has(raw + "\u0000" + u));
        if (fresh.length) for (const [u, o] of await uidFetch(conn, fresh, ID_SPEC)) { found.add(raw + "\u0000" + u); idsOf(parseHeaderBlock(latin1(toBytes(getKey(o, "BODY[HEADER"))))).forEach(i => ids.add(i)); }
      }
      newIds.forEach(i => searched.add(i));
    }
    let used = false; const ns = normSubject(hv(H0, "Subject"));
    if ((found.size <= 1 || a.include_subject_matches) && ns.length >= 4) {
      used = true;
      for (const raw of targets) {
        await selectFolder(conn, raw);
        const uids = (await uidSearch(conn, [["SUBJECT", ns]])).filter(u => !found.has(raw + "\u0000" + u)).slice(-100);
        if (uids.length) for (const [u, o] of await uidFetch(conn, uids, ID_SPEC)) if (normSubject(hv(parseHeaderBlock(latin1(toBytes(getKey(o, "BODY[HEADER")))), "Subject")) === ns) found.add(raw + "\u0000" + u);
      }
    }
    const byFolder = new Map();
    for (const k of found) { const [raw, u] = k.split("\u0000"); if (!byFolder.has(raw)) byFolder.set(raw, []); byFolder.get(raw).push(u); }
    const msgs = [], seen = new Set();
    for (const [raw, uids] of byFolder) for (const v of await fetchViews(conn, raw, uids, maxc)) {
      const key = v.message_id || raw + ":" + v.uid; if (seen.has(key)) continue; seen.add(key); msgs.push(v);
    }
    msgs.sort((x, y) => (x.date || "").localeCompare(y.date || ""));
    return { count: msgs.length, subject_fallback_used: used, messages: msgs };
  });
}

// ---------------- message building ----------------
const MIME = { txt: "text/plain", csv: "text/csv", html: "text/html", htm: "text/html", pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", heic: "image/heic", webp: "image/webp", mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/x-wav", zip: "application/zip", json: "application/json", xml: "application/xml", rtf: "application/rtf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", odt: "application/vnd.oasis.opendocument.text", ics: "text/calendar" };
function prepareAttachments(list) {
  const out = []; let total = 0;
  (list || []).forEach((a, idx) => {
    const name = String(a && a.filename || "").replace(/\\/g, "/").split("/").pop().trim();
    if (!name) throw new MailError("Attachment " + (idx + 1) + ": filename is required");
    let b64 = String(a.content_base64 || "");
    if (/\s/.test(b64)) b64 = b64.replace(/\s+/g, "");
    if (/^data:/i.test(b64) && b64.includes(",")) b64 = b64.slice(b64.indexOf(",") + 1);
    if (!b64) throw new MailError("Attachment '" + name + "': content_base64 is empty");
    if (Math.floor(b64.length * 3 / 4) > MAX_ATTACH_BYTES + 3072) throw new MailError("Attachments are too large: limit is 20 MB in total after decoding");
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new MailError("Attachment '" + name + "': content_base64 is not valid base64");
    const size = b64.length / 4 * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
    total += size;
    if (total > MAX_ATTACH_BYTES) throw new MailError("Attachments are too large: " + (total / 1048576).toFixed(1) + " MB decoded so far, limit is 20 MB in total");
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    const ctype = String(a.content_type || "").trim() || MIME[ext] || "application/octet-stream";
    const sp = ctype.split("/"); if (sp.length !== 2 || !sp[0] || !sp[1]) throw new MailError("Attachment '" + name + "': bad content_type '" + ctype + "'");
    out.push({ name, ctype: ctype.toLowerCase(), b64 });
  });
  return out;
}
function hex2(c) { return (c < 16 ? "0" : "") + c.toString(16).toUpperCase(); }
function qpEncode(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const b = enc.encode(line); let cur = "";
    for (let i = 0; i < b.length; i++) {
      const c = b[i]; let t;
      if (c >= 33 && c <= 126 && c !== 61) t = String.fromCharCode(c);
      else if ((c === 32 || c === 9) && i < b.length - 1) t = String.fromCharCode(c);
      else t = "=" + hex2(c);
      if (cur.length + t.length > 75) { out.push(cur + "="); cur = ""; }
      if (cur === "" && t === ".") t = "=2E";
      cur += t;
    }
    out.push(cur);
  }
  return out.join("\r\n");
}
function encWords(text) {
  const nonAscii = (text.match(/[^\x00-\x7f]/g) || []).length; const useB = nonAscii * 3 > text.length;
  const words = []; let cur = "", curLen = 0;
  const pre = useB ? "=?utf-8?B?" : "=?utf-8?Q?";
  const emit = () => { if (!cur) return; words.push(pre + (useB ? btoa(latin1(enc.encode(cur))) : cur) + "?="); cur = ""; curLen = 0; };
  for (const ch of text) {
    if (useB) { const n = enc.encode(ch).length; if (curLen + n > 45) emit(); cur += ch; curLen += n; }
    else {
      let t = ""; if (ch === " ") t = "_"; else if (/^[A-Za-z0-9!*+\-\/]$/.test(ch)) t = ch; else for (const c of enc.encode(ch)) t += "=" + hex2(c);
      if (cur.length + t.length > 62) { words.push(pre + cur + "?="); cur = ""; } cur += t;
    }
  }
  if (useB) emit(); else if (cur) words.push(pre + cur + "?=");
  return words;
}
function foldTokens(name, tokens) {
  let line = name + ":", lines = [];
  for (const t of tokens) { if (line.length + 1 + t.length > 78 && line.length > name.length + 1) { lines.push(line); line = " " + t; } else line += " " + t; }
  lines.push(line); return lines.join("\r\n");
}
function encodeText(name, value) {
  value = String(value || "").replace(/[\r\n]+/g, " ");
  const words = value.split(" "); const tokens = []; let run = [];
  const flush = () => { if (run.length) { tokens.push(...encWords(run.join(" "))); run = []; } };
  for (const w of words) { if (isAscii(w)) { flush(); if (w !== "") tokens.push(w); } else run.push(w); }
  flush();
  return foldTokens(name, tokens.length ? tokens : [""]);
}
function splitAddrs(v) {
  const out = []; let cur = "", inQ = false, inA = false;
  for (const ch of v) { if (ch === '"') inQ = !inQ; else if (ch === "<" && !inQ) inA = true; else if (ch === ">" && !inQ) inA = false; if (ch === "," && !inQ && !inA) { out.push(cur.trim()); cur = ""; } else cur += ch; }
  if (cur.trim()) out.push(cur.trim()); return out.filter(Boolean);
}
function encodeAddrs(name, value) {
  value = String(value || "").replace(/[\r\n]+/g, " ");
  const addrs = splitAddrs(value).map(a => {
    if (isAscii(a)) return a;
    const m = /^(.*?)\s*<([^>]+)>$/.exec(a); if (!m) return a;
    const disp = m[1].trim().replace(/^"|"$/g, "");
    return encWords(disp).join(" ") + " <" + m[2].trim() + ">";
  });
  return foldTokens(name, addrs.map((a, i) => i < addrs.length - 1 ? a + "," : a));
}
function recipients(...fields) {
  const out = [];
  for (const f of fields) if (f) for (const a of splitAddrs(f)) { const m = /<([^>]+)>/.exec(a); const e = (m ? m[1] : a).trim().replace(/^"|"$/g, ""); if (/^[^\s@]+@[^\s@]+$/.test(e)) out.push(e); }
  return out;
}
function uniqueRecipients(...fields) {
  const seen = new Set(), out = [];
  for (const r of recipients(...fields)) {
    const k = r.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  return out;
}
function extractHeaderSection(rawBytes) {
  for (let i = 0; i < rawBytes.length; i++) {
    if (rawBytes[i] === 13 && i + 3 < rawBytes.length && rawBytes[i + 1] === 10 && rawBytes[i + 2] === 13 && rawBytes[i + 3] === 10)
      return latin1(rawBytes.subarray(0, i));
    if (rawBytes[i] === 10 && i + 1 < rawBytes.length && rawBytes[i + 1] === 10)
      return latin1(rawBytes.subarray(0, i));
  }
  return latin1(rawBytes.subarray(0, Math.min(rawBytes.length, 65536)));
}
const DOT_BYTE = new Uint8Array([46]);
const CRLF_BYTES = new Uint8Array([13, 10]);
function smtpDotStuffChunks(rawBytes) {
  const chunks = [];
  let start = 0;
  for (let i = 0; i < rawBytes.length; i++) {
    if (rawBytes[i] === 46 && (i === 0 || rawBytes[i - 1] === 10)) {
      if (i > start) chunks.push(rawBytes.subarray(start, i));
      chunks.push(DOT_BYTE);
      start = i;
    }
  }
  if (start < rawBytes.length) chunks.push(rawBytes.subarray(start));
  if (rawBytes.length === 0 || rawBytes[rawBytes.length - 1] !== 10) chunks.push(CRLF_BYTES);
  else if (rawBytes.length === 1 || rawBytes[rawBytes.length - 2] !== 13) chunks.push(CRLF_BYTES);
  return chunks;
}
function formatRfc2822Date(d = new Date(), timeZone = "UTC") {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" });
  } catch {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" });
  }
  const parts = Object.fromEntries(fmt.formatToParts(d).map(p => [p.type, p.value]));
  let off = (parts.timeZoneName || "GMT").replace("GMT", "") || "+00:00"; off = off.replace(":", "");
  return parts.weekday + ", " + parts.day + " " + parts.month + " " + parts.year + " " + parts.hour + ":" + parts.minute + ":" + parts.second + " " + off;
}
function attHeaderName(key, name) {
  if (isAscii(name)) return key + '="' + name.replace(/(["\\])/g, "\\$1") + '"';
  return key + "*=utf-8''" + Array.from(enc.encode(name), c => (/[A-Za-z0-9.\-_~]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : "%" + hex2(c))).join("");
}
function buildMessage(a, reply, cfg = { email: "you@icloud.com", fromName: "", fromHeader: "you@icloud.com", timeZone: "UTC" }) {
  const atts = prepareAttachments(a.attachments);
  let subject = a.subject || "";
  const h = [];
  h.push("From: " + (cfg.fromHeader || cfg.email));
  h.push(encodeAddrs("To", a.to));
  if (a.cc) h.push(encodeAddrs("Cc", a.cc));
  if (reply) {
    const os = reply.subject || "";
    if (!subject) subject = normSubject(os) !== os.trim().toLowerCase() ? os : "Re: " + os;
    if (reply.message_id) { h.push("In-Reply-To: " + reply.message_id); h.push(foldTokens("References", [...(reply.references || "").split(/\s+/).filter(Boolean), reply.message_id])); }
  }
  h.push(encodeText("Subject", subject));
  h.push("Date: " + formatRfc2822Date(new Date(), cfg.timeZone));
  const messageId = "<" + crypto.randomUUID().toUpperCase() + "@icloud.com>";
  h.push("Message-ID: " + messageId);
  h.push("MIME-Version: 1.0");
  const body = String(a.body || "").replace(/\r\n?/g, "\n").replace(/\n?$/, "\n");
  const lines = body.slice(0, -1).split("\n");
  const sevenBit = isAscii(body) && !lines.some(l => l.length > 998 || l.startsWith("."));
  const textCte = sevenBit ? "7bit" : "quoted-printable";
  const textBody = sevenBit ? lines.join("\r\n") : qpEncode(body.slice(0, -1));
  const chunks = []; let total = 0;
  const push = s => { const b = typeof s === "string" ? enc.encode(s) : s; chunks.push(b); total += b.length; };
  if (!atts.length) {
    h.push('Content-Type: text/plain; charset="utf-8"'); h.push("Content-Transfer-Encoding: " + textCte);
    push(h.join("\r\n") + "\r\n\r\n" + textBody + "\r\n");
  } else {
    const boundary = "Apple-Mail=_" + crypto.randomUUID().toUpperCase();
    h.push('Content-Type: multipart/mixed; boundary="' + boundary + '"');
    push(h.join("\r\n") + "\r\n\r\n--" + boundary + '\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: ' + textCte + "\r\n\r\n" + textBody + "\r\n");
    for (const at of atts) {
      push("--" + boundary + "\r\nContent-Type: " + at.ctype + "; " + attHeaderName("name", at.name) + "\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; " + attHeaderName("filename", at.name) + "\r\n\r\n");
      const L = 76, per = 76 * 4096;
      for (let off = 0; off < at.b64.length; off += per) {
        const seg = at.b64.slice(off, off + per); const arr = [];
        for (let i = 0; i < seg.length; i += L) arr.push(seg.slice(i, i + L));
        push(arr.join("\r\n") + "\r\n");
      }
      at.b64 = null;
    }
    push("--" + boundary + "--\r\n");
  }
  return { chunks, total, messageId, subject, n_att: atts.length };
}
async function replyMeta(conn, folder, uid) {
  if (!folder || uid == null) return null;
  const raw = await resolveFolder(conn, folder); await selectFolder(conn, raw);
  const u = String(parseInt(uid));
  const o = (await uidFetch(conn, [u], "(UID BODY.PEEK[HEADER.FIELDS (SUBJECT MESSAGE-ID REFERENCES)])")).get(u);
  if (!o) throw new MailError("Reply target UID " + uid + " not found in '" + folder + "'");
  const H = parseHeaderBlock(latin1(toBytes(getKey(o, "BODY[HEADER"))));
  return { subject: hv(H, "Subject"), message_id: hv(H, "Message-ID"), references: hv(H, "References") };
}
async function append(conn, raw, msg, flags) {
  const r = await conn.cmd(["APPEND " + q(raw) + " " + flags + " ", msg]);
  if (!r.ok) throw new MailError("APPEND to '" + mutf7Decode(raw) + "' failed: " + r.status);
  const m = /APPENDUID \d+ (\d+)/i.exec(r.status); return m ? +m[1] : null;
}
async function toolCreateDraft(env, a) {
  if (!recipients(a.to).length) throw new MailError("No valid recipient in 'to'");
  const cfg = getConfig(env);
  return withImap(env, async conn => {
    const msg = buildMessage(a, await replyMeta(conn, a.in_reply_to_folder, a.in_reply_to_uid), cfg);
    const raw = special(await listFolders(conn), "\\Drafts", "Drafts");
    const uid = await append(conn, raw, msg, "(\\Draft \\Seen)");
    return { status: "draft_saved", folder: mutf7Decode(raw), uid, message_id: msg.messageId, subject: msg.subject, to: a.to, cc: a.cc ?? null, attachments: msg.n_att };
  });
}
async function smtpReply(c) {
  let code = 0, text = [];
  for (;;) { const l = await c.readLine(); code = parseInt(l.slice(0, 3)); text.push(l.slice(4)); if (l[3] !== "-") break; }
  return { code, text: text.join(" ") };
}
async function smtpExpect(c, codes, what) { const r = await smtpReply(c); if (!codes.includes(r.code)) throw new MailError("SMTP " + what + " failed: " + r.code + " " + r.text.slice(0, 200)); return r; }
async function smtpSend(env, rcpts, msg, opts = {}) {
  const cfg = getConfig(env);
  const pw = await getPw(env);
  let sock = connect({ hostname: SMTP_HOST, port: SMTP_PORT }, { secureTransport: "starttls", allowHalfOpen: false });
  let c = new Conn(sock);
  try {
    await smtpExpect(c, [220], "greeting");
    await c.write("EHLO [127.0.0.1]\r\n"); await smtpExpect(c, [250], "EHLO");
    await c.write("STARTTLS\r\n"); await smtpExpect(c, [220], "STARTTLS");
    c.reader.releaseLock(); c.writer.releaseLock();
    sock = sock.startTls(); c = new Conn(sock);
    await c.write("EHLO [127.0.0.1]\r\n"); await smtpExpect(c, [250], "EHLO");
    await c.write("AUTH PLAIN " + btoa("\u0000" + cfg.email + "\u0000" + pw) + "\r\n");
    const ar = await smtpReply(c); if (ar.code !== 235) throw new MailError("SMTP authentication failed: " + ar.code);
    await c.write("MAIL FROM:<" + cfg.email + ">\r\n"); await smtpExpect(c, [250], "MAIL FROM");
    const refused = {}; let okCount = 0;
    for (const r of rcpts) { await c.write("RCPT TO:<" + r + ">\r\n"); const rr = await smtpReply(c); if (rr.code === 250 || rr.code === 251) okCount++; else refused[r] = rr.code + " " + rr.text.slice(0, 200); }
    if (opts.strictRecipients && Object.keys(refused).length) {
      try { await c.write("RSET\r\n"); await withTimeout(smtpReply(c), 3000); } catch {}
      try { await c.write("QUIT\r\n"); await withTimeout(smtpReply(c), 3000); } catch {}
      throw new MailError("SMTP send failed: recipient refused " + JSON.stringify(refused));
    }
    if (!okCount) throw new MailError("SMTP send failed: all recipients refused " + JSON.stringify(refused));
    await c.write("DATA\r\n"); await smtpExpect(c, [354], "DATA");
    for (const ch of msg.chunks) await c.write(ch);
    await c.write(".\r\n"); await smtpExpect(c, [250], "message");
    try { await c.write("QUIT\r\n"); await withTimeout(smtpReply(c), 3000); } catch {}
    return refused;
  } finally { await c.close(); }
}
async function toolSend(env, a) {
  const rcpts = recipients(a.to, a.cc);
  if (!rcpts.length) throw new MailError("No valid recipient in 'to'/'cc'");
  const cfg = getConfig(env);
  return withImap(env, async conn => {
    const msg = buildMessage(a, await replyMeta(conn, a.in_reply_to_folder, a.in_reply_to_uid), cfg);
    const refused = await smtpSend(env, rcpts, msg);
    let sentUid = null, sentErr = null;
    try { sentUid = await append(conn, special(await listFolders(conn), "\\Sent", "Sent Messages"), msg, "(\\Seen)"); } catch (e) { sentErr = e.message; }
    const out = { status: "sent", message_id: msg.messageId, subject: msg.subject, to: a.to, cc: a.cc ?? null, refused, sent_copy_uid: sentUid, attachments: msg.n_att };
    if (sentErr) out.sent_copy_error = sentErr;
    return out;
  });
}
async function toolSendDraft(env, a) {
  const uidStr = String(a.uid ?? "").trim();
  if (!/^\d+$/.test(uidStr) || parseInt(uidStr, 10) <= 0) throw new MailError("uid must be a positive integer");
  const uid = String(parseInt(uidStr, 10));
  return withImap(env, async conn => {
    const folders = await listFolders(conn);
    const draftsRaw = special(folders, "\\Drafts", "Drafts");
    const draftsName = mutf7Decode(draftsRaw);
    await selectFolder(conn, draftsRaw, true);
    const o = (await uidFetch(conn, [uid], "(UID BODYSTRUCTURE BODY.PEEK[])")).get(uid);
    if (!o) throw new MailError("UID " + uid + " is not in '" + draftsName + "'; nothing sent (send_draft only works on Drafts)");
    const rawVal = getKey(o, "BODY[]", true);
    const rawBytes = rawVal instanceof Uint8Array ? rawVal : (rawVal != null ? toBytes(rawVal) : new Uint8Array(0));
    if (!rawBytes.length) throw new MailError("Draft UID " + uid + " in '" + draftsName + "' is empty; nothing sent");

    const H = parseHeaderBlock(extractHeaderSection(rawBytes));
    const toHeader = (H.to || []).map(decodeWords).join(", ");
    const ccHeader = (H.cc || []).map(decodeWords).join(", ");
    const bccHeader = (H.bcc || []).map(decodeWords).join(", ");
    const rcpts = uniqueRecipients(toHeader, ccHeader, bccHeader);
    if (!rcpts.length) throw new MailError("Draft UID " + uid + " has no valid recipients in To/Cc/Bcc; nothing sent");

    const messageId = hv(H, "Message-ID") || null;
    const subject = hv(H, "Subject");
    let attCount = 0;
    if (Array.isArray(o.BODYSTRUCTURE)) {
      const parsed = { texts: [], attachments: [] };
      walkBS(o.BODYSTRUCTURE, "", parsed);
      attCount = parsed.attachments.length;
    }

    const sentRaw = special(folders, "\\Sent", "Sent Messages");
    if (messageId && isAscii(messageId)) {
      try {
        await selectFolder(conn, sentRaw, true);
        const dupUids = await uidSearch(conn, [["HEADER Message-ID", messageId]]);
        if (dupUids.length) {
          throw new MailError("Draft UID " + uid + " appears to have already been sent: '" + mutf7Decode(sentRaw) + "' already contains Message-ID " + messageId + " (UID " + dupUids.join(", ") + "); refusing to send twice");
        }
      } catch (e) {
        if (e instanceof MailError && /already been sent/.test(e.message)) throw e;
      }
    }

    const smtpChunks = smtpDotStuffChunks(rawBytes);
    const refused = await smtpSend(env, rcpts, { chunks: smtpChunks, total: rawBytes.length }, { strictRecipients: true });

    let sentUid = null, sentErr = null;
    try {
      sentUid = await append(conn, sentRaw, rawBytes, "(\\Seen)");
    } catch (e) {
      sentErr = e.message;
    }

    let draftRemains = true;
    try {
      await selectFolder(conn, draftsRaw, true);
      const chk = await conn.cmd(["UID SEARCH UID " + uid]);
      draftRemains = chk.untagged.some(s => /^\* SEARCH\b/i.test(s[0]) && s[0].slice(8).trim().split(/\s+/).includes(uid));
    } catch {}

    const out = {
      status: "sent",
      draft_folder: draftsName,
      draft_uid: +uid,
      draft_remains: draftRemains,
      message_id: messageId,
      subject,
      to: toHeader || null,
      cc: ccHeader || null,
      bcc: bccHeader || null,
      recipients: rcpts,
      refused,
      sent_copy_uid: sentUid,
      attachments: attCount,
      bytes_sent: rawBytes.length,
    };
    if (sentErr) out.sent_copy_error = sentErr;
    return out;
  });
}
async function toolDeleteDraft(env, a) {
  const uid = String(parseInt(a.uid)); if (uid === "NaN") throw new MailError("uid must be an integer");
  return withImap(env, async conn => {
    const raw = special(await listFolders(conn), "\\Drafts", "Drafts");
    await selectFolder(conn, raw, false);
    if (!(await conn.cmd(["UID SEARCH UID " + uid])).untagged.some(s => /^\* SEARCH\b/i.test(s[0]) && s[0].slice(8).trim().split(/\s+/).includes(uid)))
      throw new MailError("UID " + uid + " is not in '" + mutf7Decode(raw) + "'; nothing deleted (delete_draft only works on Drafts)");
    let r = await conn.cmd(["UID STORE " + uid + " +FLAGS.SILENT (\\Deleted)"]);
    if (!r.ok) throw new MailError("Could not flag UID " + uid + ": " + r.status);
    const cap = await conn.cmd(["CAPABILITY"]); const caps = cap.untagged.map(s => s[0]).join(" ").toUpperCase().split(/\s+/);
    let method;
    if (caps.includes("UIDPLUS")) { r = await conn.cmd(["UID EXPUNGE " + uid]); if (!r.ok) throw new MailError("UID EXPUNGE failed: " + r.status); method = "UID EXPUNGE"; }
    else {
      const d = await conn.cmd(["UID SEARCH DELETED"]); const others = d.untagged.filter(s => /^\* SEARCH\b/i.test(s[0])).flatMap(s => s[0].slice(8).trim().split(/\s+/)).filter(u => u && u !== uid);
      if (others.length) { await conn.cmd(["UID STORE " + uid + " -FLAGS.SILENT (\\Deleted)"]); throw new MailError("Server has no UIDPLUS and other messages in Drafts are flagged deleted; refusing to expunge"); }
      r = await conn.cmd(["EXPUNGE"]); if (!r.ok) throw new MailError("EXPUNGE failed: " + r.status); method = "EXPUNGE";
    }
    const chk = await conn.cmd(["UID SEARCH UID " + uid]);
    const gone = !chk.untagged.some(s => /^\* SEARCH\b/i.test(s[0]) && s[0].slice(8).trim().split(/\s+/).includes(uid));
    return { status: gone ? "deleted" : "flagged_deleted", folder: mutf7Decode(raw), uid: +uid, method };
  });
}

// ---------------- move ----------------
function searchHasUid(r, uid) {
  return r.untagged.some(s => /^\* SEARCH\b/i.test(s[0]) && s[0].slice(8).trim().split(/\s+/).includes(uid));
}
function copyUidFrom(lines, uid) {
  for (const l of lines) {
    const m = /\[COPYUID \d+ ([0-9:,]+) ([0-9:,]+)\]/i.exec(l);
    if (!m) continue;
    const src = m[1].split(","), dst = m[2].split(",");
    const i = src.indexOf(uid);
    if (i >= 0 && dst[i] && /^\d+$/.test(dst[i])) return +dst[i];
    if (src.length === 1 && /^\d+$/.test(dst[0])) return +dst[0];
  }
  return null;
}
async function toolMoveMessage(env, a) {
  const uid = String(parseInt(a.uid));
  if (uid === "NaN" || +uid < 1) throw new MailError("uid must be a positive integer");
  return withImap(env, async conn => {
    const folders = await listFolders(conn);
    const srcRaw = await resolveFolder(conn, a.folder, folders);
    const dstRaw = await resolveFolder(conn, a.to_folder, folders);
    const srcName = mutf7Decode(srcRaw), dstName = mutf7Decode(dstRaw);
    if (srcRaw === dstRaw) throw new MailError("Message is already in '" + dstName + "'; nothing moved");
    const dst = folders.find(f => f.raw === dstRaw);
    if (!dst) throw new MailError("Folder not found: '" + a.to_folder + "'. Use list_folders to see names.");
    if (!dst.selectable) throw new MailError("'" + dstName + "' cannot hold messages; nothing moved");

    await selectFolder(conn, srcRaw, false);
    if (!searchHasUid(await conn.cmd(["UID SEARCH UID " + uid]), uid))
      throw new MailError("Message UID " + uid + " not found in '" + srcName + "'; nothing moved");

    const caps = (await conn.cmd(["CAPABILITY"])).untagged.map(s => s[0]).join(" ").toUpperCase().split(/\s+/);
    let method, r;
    if (caps.includes("MOVE")) {
      r = await conn.cmd(["UID MOVE " + uid + " " + q(dstRaw)]);
      if (!r.ok) throw new MailError("UID MOVE to '" + dstName + "' failed: " + r.status);
      method = "UID MOVE";
    } else if (caps.includes("UIDPLUS")) {
      r = await conn.cmd(["UID COPY " + uid + " " + q(dstRaw)]);
      if (!r.ok) throw new MailError("UID COPY to '" + dstName + "' failed: " + r.status);
      const st = await conn.cmd(["UID STORE " + uid + " +FLAGS.SILENT (\\Deleted)"]);
      if (!st.ok) throw new MailError("Copied to '" + dstName + "' but could not flag UID " + uid + " in '" + srcName + "': " + st.status + "; the message is now in both folders");
      const ex = await conn.cmd(["UID EXPUNGE " + uid]);
      if (!ex.ok) throw new MailError("Copied to '" + dstName + "' but UID EXPUNGE failed: " + ex.status + "; the message is flagged deleted in '" + srcName + "'");
      method = "UID COPY + UID EXPUNGE";
    } else {
      throw new MailError("Server supports neither MOVE nor UIDPLUS; refusing to move without a way to remove only this message");
    }

    const newUid = copyUidFrom([...r.untagged.map(s => String(s[0])), r.status], uid);
    const left = searchHasUid(await conn.cmd(["UID SEARCH UID " + uid]), uid);
    return { status: left ? "copied" : "moved", from_folder: srcName, uid: +uid, to_folder: dstName, new_uid: newUid, method };
  });
}

// ---------------- MCP ----------------
const S = (type, description, extra = {}) => ({ type, ...(description ? { description } : {}), ...extra });
const optStr = d => ({ anyOf: [{ type: "string" }, { type: "null" }], default: null, ...(d ? { description: d } : {}) });
const optInt = d => ({ anyOf: [{ type: "integer" }, { type: "null" }], default: null, ...(d ? { description: d } : {}) });
const ATT = { type: "object", properties: { filename: S("string", "File name shown to the recipient, e.g. 'clip.mp4'"), content_base64: S("string", "File content, base64-encoded (standard alphabet)"), content_type: optStr("MIME type; guessed from the filename when omitted") }, required: ["filename", "content_base64"] };
const MAIL_PROPS = { to: S("string"), subject: S("string"), body: S("string"), cc: optStr(), in_reply_to_folder: optStr(), in_reply_to_uid: optInt(), attachments: { anyOf: [{ type: "array", items: ATT }, { type: "null" }], default: null } };
const TOOLS = [
  { name: "list_folders", description: "List all mail folders. 'name' is readable UTF-8; 'raw' is the IMAP (modified UTF-7) name. Either works as input.", inputSchema: { type: "object", properties: {} }, run: toolListFolders },
  { name: "search_messages", description: "Search messages (read-only, does not mark read). query = full-text (headers+body); from_addr/to_addr/subject are substring matches; since/before = YYYY-MM-DD (before is exclusive). folders defaults to all folders except Junk and Deleted Messages. Returns newest first: uid, folder, date, from, to, subject, snippet.", inputSchema: { type: "object", properties: { query: optStr(), from_addr: optStr(), to_addr: optStr(), subject: optStr(), since: optStr(), before: optStr(), folders: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }], default: null }, limit: { type: "integer", default: 50 }, include_junk_and_deleted: { type: "boolean", default: false } } }, run: toolSearch },
  { name: "get_message", description: "Read one message by folder + IMAP UID (read-only). Returns headers, plain text (HTML converted), http(s) links, and attachment names/sizes.", inputSchema: { type: "object", properties: { folder: S("string"), uid: S("integer"), max_chars: { type: "integer", default: 20000 } }, required: ["folder", "uid"] }, run: toolGetMessage },
  { name: "get_thread", description: "Return the conversation containing this message across INBOX, Sent Messages and the given folder, oldest first. Matches via Message-ID/In-Reply-To/References; falls back to normalized subject when nothing links (or always, if include_subject_matches).", inputSchema: { type: "object", properties: { folder: S("string"), uid: S("integer"), max_chars_per_message: { type: "integer", default: 4000 }, include_subject_matches: { type: "boolean", default: false } }, required: ["folder", "uid"] }, run: toolGetThread },
  { name: "create_draft", description: "Save a draft (plain text) into Drafts; nothing is sent. For a reply pass in_reply_to_folder + in_reply_to_uid to set In-Reply-To/References (empty subject => 'Re: <original>'). attachments = optional list of {filename, content_base64, content_type?}; up to 20 MB decoded in total.", inputSchema: { type: "object", properties: MAIL_PROPS, required: ["to", "subject", "body"] }, run: toolCreateDraft },
  { name: "send_message", description: "Send an email from the configured iCloud Mail account via iCloud SMTP, then save a copy to Sent Messages (returns sent_copy_uid). Only call this after the user has explicitly approved the exact recipients, subject, body text, and attachments. If not explicitly approved, use create_draft instead. For replies pass in_reply_to_folder + in_reply_to_uid. attachments = optional list of {filename, content_base64, content_type?}; up to 20 MB decoded in total.", inputSchema: { type: "object", properties: MAIL_PROPS, required: ["to", "subject", "body"] }, run: toolSend },
  { name: "send_draft", description: "Send an existing draft from the Drafts folder by IMAP UID exactly as stored (preserving subject, body, headers, and all attachments byte-for-byte) via iCloud SMTP to the recipients in its To, Cc, and Bcc headers, then save a copy to Sent Messages (returns sent_copy_uid). Only call this after the user has explicitly approved sending that exact draft. Refuses any UID not in Drafts, refuses duplicate sends when the draft's Message-ID is already in Sent Messages, fails if SMTP refuses any recipient, and does not automatically delete the draft (reports draft_remains).", inputSchema: { type: "object", properties: { uid: S("integer", "IMAP UID of the saved draft in the Drafts folder") }, required: ["uid"] }, run: toolSendDraft },
  { name: "move_message", description: "Move ONE message by folder + IMAP UID into another folder, e.g. to file it in Archive or a custom folder, or to put it in Junk or Deleted Messages. Folder names may be readable names, raw names, or the aliases inbox, archive, junk, trash, sent, drafts. Uses IMAP MOVE (or COPY + expunge of that UID only), keeps the read/unread state, never deletes permanently. Returns the new UID in the destination when the server reports it.", inputSchema: { type: "object", properties: { folder: S("string", "Folder the message is in now"), uid: S("integer", "IMAP UID of the message in that folder"), to_folder: S("string", "Destination folder") }, required: ["folder", "uid", "to_folder"] }, run: toolMoveMessage },
  { name: "delete_draft", description: "Permanently delete ONE message from the Drafts folder by UID (flag \\Deleted + UID EXPUNGE of that UID only). Refuses if the UID is not in Drafts. Cannot touch any other folder.", inputSchema: { type: "object", properties: { uid: S("integer") }, required: ["uid"] }, run: toolDeleteDraft },
];
const INSTRUCTIONS = "iCloud Mail MCP server. Reads never mark messages as read. Never call send_message or send_draft unless the user explicitly approved the exact final text, attachments, and recipients.";
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

async function handleRpc(m, env) {
  const id = m.id; const isNote = id === undefined || id === null;
  const ok = result => isNote ? null : { jsonrpc: "2.0", id, result };
  const err = (code, message) => isNote ? null : { jsonrpc: "2.0", id, error: { code, message } };
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return m && m.method === undefined && m.result !== undefined ? null : err(-32600, "Invalid Request");
  switch (m.method) {
    case "initialize": {
      const pv = m.params && m.params.protocolVersion;
      return ok({ protocolVersion: VERSIONS.includes(pv) ? pv : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "icloud-mail", version: "1.1.0" }, instructions: INSTRUCTIONS });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const name = m.params && m.params.name; const args = (m.params && m.params.arguments) || {};
      const tool = TOOLS.find(t => t.name === name);
      if (!tool) return err(-32602, "Unknown tool: " + name);
      for (const r of tool.inputSchema.required || []) if (args[r] === undefined || args[r] === null) return ok({ content: [{ type: "text", text: "Error executing tool " + name + ": missing required argument '" + r + "'" }], isError: true });
      try {
        const res = await tool.run(env, args);
        return ok({ content: [{ type: "text", text: JSON.stringify(res, null, 2) }], structuredContent: Array.isArray(res) ? { result: res } : res, isError: false });
      } catch (e) {
        const msg = e instanceof MailError ? e.message : (e && e.name || "Error") + ": " + (e && e.message);
        return ok({ content: [{ type: "text", text: "Error executing tool " + name + ": " + msg }], isError: true });
      }
    }
    default:
      if (m.method.startsWith("notifications/")) return null;
      return err(-32601, "Method not found: " + m.method);
  }
}
async function authorized(request, env) {
  const tok = env.MCP_TOKEN; if (!tok || tok.length < 32) return false;
  const got = enc.encode(request.headers.get("authorization") || ""); const want = enc.encode("Bearer " + tok);
  if (got.length !== want.length) { crypto.subtle.timingSafeEqual(want, want); return false; }
  return crypto.subtle.timingSafeEqual(got, want);
}
const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...extra } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401, { "www-authenticate": 'Bearer realm="icloud-mail-mcp"' });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    let body;
    try { body = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(m => handleRpc(m, env)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const r = await handleRpc(body, env);
    return r ? json(r) : new Response(null, { status: 202 });
  },
};

export { buildMessage, parseSegs, walkBS, mimeWalk, decodeWords, mutf7Decode, mutf7Encode, encodeText, qpEncode, handleRpc, formatRfc2822Date, getConfig, getPw, uniqueRecipients, extractHeaderSection, smtpDotStuffChunks };
