#!/usr/bin/env python3
"""iCloud Mail MCP server (FastMCP, Streamable HTTP, Bearer auth).

Reads configuration from environment variables and never logs secrets or message bodies.
"""
from __future__ import annotations

import base64
import email
import email.header
import email.policy
import functools
import hmac
import html
import imaplib
import json
import logging
import logging.handlers
import mimetypes
import os
import re
import smtplib
import socket
import ssl
import time
import uuid
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, format_datetime, getaddresses, parsedate_to_datetime
from html.parser import HTMLParser
from typing import Any, Optional

import anyio
import uvicorn
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel, Field

ACCOUNT = os.environ.get("ICLOUD_EMAIL", "").strip()
IMAP_USER = os.environ.get("ICLOUD_IMAP_USER", "").strip() or (ACCOUNT.split("@")[0] if "@" in ACCOUNT else "")
IMAP_HOST, IMAP_PORT = "imap.mail.me.com", 993
SMTP_HOST, SMTP_PORT = "smtp.mail.me.com", 587
FROM_NAME = os.environ.get("ICLOUD_FROM_NAME", "").strip()
BIND_HOST = os.environ.get("MCP_HOST", "127.0.0.1").strip() or "127.0.0.1"
BIND_PORT = int(os.environ.get("MCP_PORT", "8765"))
TIMEOUT = 30
MAX_ATTACH_BYTES = 20 * 1024 * 1024  # decoded, all attachments together
MAX_REQUEST_BODY = 32 * 1024 * 1024  # HTTP body cap (base64 of 20 MB is ~27 MB); mcp default is only 4 MB
LOG_PATH = os.environ.get("LOG_FILE", "").strip()

log = logging.getLogger("icloud-mail-mcp")
log.setLevel(logging.INFO)
if LOG_PATH:
    _h: logging.Handler = logging.handlers.RotatingFileHandler(LOG_PATH, maxBytes=1_000_000, backupCount=2)
else:
    _h = logging.StreamHandler()
_h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
log.addHandler(_h)
log.propagate = False
for _n in ("mcp", "mcp.server", "mcp.server.lowlevel", "uvicorn"):
    logging.getLogger(_n).setLevel(logging.WARNING)


def get_app_password() -> str:
    pw = os.environ.get("ICLOUD_APP_PASSWORD", "").strip()
    if not pw:
        raise MailError("ICLOUD_APP_PASSWORD environment variable is not set")
    return pw


# ---------------- modified UTF-7 (IMAP folder names) ----------------
def mutf7_decode(s: str) -> str:
    out, i = [], 0
    while i < len(s):
        c = s[i]
        if c == "&":
            j = s.find("-", i)
            if j == -1:
                out.append(s[i:]); break
            chunk = s[i + 1:j]
            if chunk == "":
                out.append("&")
            else:
                b = chunk.replace(",", "/")
                b += "=" * (-len(b) % 4)
                try:
                    out.append(base64.b64decode(b).decode("utf-16-be"))
                except Exception:
                    out.append(s[i:j + 1])
            i = j + 1
        else:
            out.append(c); i += 1
    return "".join(out)


def mutf7_encode(s: str) -> str:
    out, buf = [], []

    def flush():
        if buf:
            b = base64.b64encode("".join(buf).encode("utf-16-be")).decode().rstrip("=").replace("/", ",")
            out.append("&" + b + "-"); buf.clear()

    for c in s:
        if 0x20 <= ord(c) <= 0x7E:
            flush()
            out.append("&-" if c == "&" else c)
        else:
            buf.append(c)
    flush()
    return "".join(out)


def q(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


# ---------------- IMAP helpers ----------------
class MailError(Exception):
    pass


def imap_connect() -> imaplib.IMAP4_SSL:
    if not ACCOUNT or "@" not in ACCOUNT:
        raise MailError("ICLOUD_EMAIL environment variable is not configured")
    pw = get_app_password()
    last = None
    for attempt in range(3):
        try:
            conn = imaplib.IMAP4_SSL(IMAP_HOST, IMAP_PORT, timeout=TIMEOUT, ssl_context=ssl.create_default_context())
            try:
                conn.login(IMAP_USER, pw)
            except imaplib.IMAP4.error:
                conn.login(ACCOUNT, pw)
            return conn
        except imaplib.IMAP4.error as e:
            raise MailError(f"IMAP login failed: {e}") from None
        except (OSError, socket.timeout, imaplib.IMAP4.abort) as e:
            last = e
            time.sleep(1 + attempt * 2)
    raise MailError(f"Cannot connect to {IMAP_HOST}:{IMAP_PORT}: {last}")


def with_imap(fn):
    """Fresh IMAP connection per call; one retry on connection drop."""
    @functools.wraps(fn)
    def wrapper(*a, **kw):
        for attempt in range(2):
            conn = imap_connect()
            try:
                return fn(conn, *a, **kw)
            except (imaplib.IMAP4.abort, OSError, socket.timeout) as e:
                if attempt == 1:
                    raise MailError(f"IMAP connection error: {e}") from None
                time.sleep(1)
            finally:
                try:
                    conn.logout()
                except Exception:
                    pass
    return wrapper


_LIST_RE = re.compile(rb'\((?P<flags>[^)]*)\) (?P<delim>"(?:[^"\\]|\\.)*"|NIL) (?P<name>.*)$')


def _list(conn) -> list[dict]:
    typ, data = conn.list()
    if typ != "OK":
        raise MailError("LIST failed")
    res = []
    for item in data:
        if item is None:
            continue
        if isinstance(item, tuple):
            line, name = item[0], item[1]
            m = _LIST_RE.match(line.rstrip() + b' ""')
            if not m:
                continue
            raw = name.decode("utf-8", "replace")
        else:
            m = _LIST_RE.match(item)
            if not m:
                continue
            raw = m.group("name").decode("utf-8", "replace")
            if raw.startswith('"') and raw.endswith('"'):
                raw = raw[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        flags = m.group("flags").decode().split()
        res.append({"name": mutf7_decode(raw), "raw": raw, "flags": flags,
                    "selectable": not any(f.lower() == "\\noselect" for f in flags)})
    return res


def _special(folders, flag: str, fallback: str) -> str:
    for f in folders:
        if any(x.lower() == flag.lower() for x in f["flags"]):
            return f["raw"]
    for f in folders:
        if f["name"].lower() == fallback.lower():
            return f["raw"]
    return mutf7_encode(fallback)


def resolve_folder(conn, name: str, folders=None) -> str:
    folders = folders or _list(conn)
    for f in folders:
        if name == f["raw"] or name == f["name"]:
            return f["raw"]
    for f in folders:
        if name.lower() in (f["raw"].lower(), f["name"].lower()):
            return f["raw"]
    aliases = {"sent": ("\\Sent", "Sent Messages"), "drafts": ("\\Drafts", "Drafts"),
               "junk": ("\\Junk", "Junk"), "trash": ("\\Trash", "Deleted Messages"),
               "archive": ("\\Archive", "Archive"), "inbox": (None, "INBOX")}
    if name.lower() in aliases:
        fl, fb = aliases[name.lower()]
        return "INBOX" if fl is None else _special(folders, fl, fb)
    raise MailError(f"Folder not found: {name!r}. Use list_folders to see names.")


def select_ro(conn, raw: str):
    typ, data = conn.select(q(raw), readonly=True)
    if typ != "OK":
        raise MailError(f"Cannot open folder {mutf7_decode(raw)!r}: {data}")


def fetch(conn, uids: list[str], spec: str) -> dict[str, tuple[bytes, bytes]]:
    if not uids:
        return {}
    typ, data = conn.uid("FETCH", ",".join(uids), spec)
    if typ != "OK":
        raise MailError(f"FETCH failed: {data}")
    items, cur = [], None
    for el in data:
        if isinstance(el, tuple):
            cur = [el[0], el[1]]
            items.append(cur)
        elif isinstance(el, bytes) and cur is not None:
            cur[0] += b" " + el
    out = {}
    for meta, lit in items:
        m = re.search(rb"UID (\d+)", meta)
        if m:
            out[m.group(1).decode()] = (meta, lit)
    return out


def internaldate(meta: bytes) -> Optional[datetime]:
    m = re.search(rb'INTERNALDATE "([^"]+)"', meta)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1).decode(), "%d-%b-%Y %H:%M:%S %z")
    except Exception:
        return None


# ---------------- message parsing ----------------
class _HTML2Text(HTMLParser):
    BLOCK = {"p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "blockquote", "hr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.links, self.skip = [], [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head"):
            self.skip += 1
        if tag in self.BLOCK:
            self.parts.append("\n")
        if tag == "a":
            href = dict(attrs).get("href") or ""
            if href.lower().startswith(("http://", "https://")):
                self.links.append(href)

    def handle_endtag(self, tag):
        if tag in ("script", "style", "head") and self.skip:
            self.skip -= 1
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, d):
        if not self.skip:
            self.parts.append(d)

    def text(self):
        t = "".join(self.parts)
        t = re.sub(r"[ \t\r\f\v\u00a0]+", " ", t)
        t = re.sub(r"\n\s*\n\s*\n+", "\n\n", t)
        return t.strip()


def html_to_text(h: str) -> tuple[str, list[str]]:
    p = _HTML2Text()
    try:
        p.feed(h); p.close()
    except Exception:
        pass
    return p.text(), p.links


def part_text(part) -> str:
    try:
        return part.get_content()
    except Exception:
        try:
            payload = part.get_payload(decode=True) or b""
            return payload.decode(part.get_content_charset() or "utf-8", "replace")
        except Exception:
            return ""


def hdr(msg, name: str) -> str:
    try:
        v = msg.get(name)
        return "" if v is None else re.sub(r"\s+", " ", str(v)).strip()
    except Exception:
        try:
            raw = msg.get_all(name) or [""]
            return str(email.header.make_header(email.header.decode_header(str(raw[0]))))
        except Exception:
            return ""


URL_RE = re.compile(r"https?://[^\s<>\"'\)\]]+")


def analyze(msg) -> dict:
    plain, htmls, attachments, links = [], [], [], []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = part.get_content_type()
        disp = (part.get_content_disposition() or "")
        fname = None
        try:
            fname = part.get_filename()
        except Exception:
            pass
        if disp == "attachment" or (fname and ctype not in ("text/plain", "text/html")):
            try:
                size = len(part.get_payload(decode=True) or b"")
            except Exception:
                size = None
            attachments.append({"filename": fname or "(unnamed)", "content_type": ctype, "size_bytes": size})
            continue
        if ctype == "text/plain":
            plain.append(part_text(part))
        elif ctype == "text/html":
            t, l = html_to_text(part_text(part))
            htmls.append(t); links.extend(l)
    text = "\n\n".join(x for x in plain if x.strip()) or "\n\n".join(htmls)
    links.extend(URL_RE.findall(text))
    seen, uniq = set(), []
    for l in links:
        l = html.unescape(l).rstrip(".,;")
        if l not in seen:
            seen.add(l); uniq.append(l)
    return {"text": text.strip(), "links": uniq, "attachments": attachments}


def msg_date(msg, meta: bytes = b"") -> Optional[datetime]:
    try:
        d = parsedate_to_datetime(hdr(msg, "Date"))
        if d.tzinfo is None:
            d = d.replace(tzinfo=timezone.utc)
        return d
    except Exception:
        return internaldate(meta)


def iso(d: Optional[datetime]) -> Optional[str]:
    return d.isoformat() if d else None


def parse(b: bytes):
    return email.message_from_bytes(b, policy=email.policy.default)


MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def imap_date(s: str) -> str:
    try:
        d = datetime.strptime(s[:10], "%Y-%m-%d")
    except ValueError:
        raise MailError(f"Bad date {s!r}; use YYYY-MM-DD") from None
    return f"{d.day}-{MONTHS[d.month - 1]}-{d.year}"


def uid_search(conn, criteria: list[tuple[str, str]], extra: str = "") -> list[str]:
    """criteria: (KEY, value). Non-ASCII: first one sent as UTF-8 literal, others filtered by caller."""
    ascii_parts, literal = [], None
    for key, val in criteria:
        if val.isascii():
            ascii_parts.append(f"{key} {q(val)}")
        elif literal is None:
            literal = (key, val)
    if extra:
        ascii_parts.append(extra)
    if literal:
        crit = " ".join(ascii_parts + [literal[0]])
        conn.literal = literal[1].encode("utf-8")
        typ, data = conn.uid("SEARCH", "CHARSET", "UTF-8", crit)
    else:
        typ, data = conn.uid("SEARCH", " ".join(ascii_parts) or "ALL")
    if typ != "OK":
        raise MailError(f"SEARCH failed: {data}")
    return [u.decode() for u in (data[0] or b"").split()]


def summarize(raw_folder: str, uid: str, meta: bytes, body: bytes) -> dict:
    msg = parse(body)
    d = msg_date(msg, meta)
    snippet = ""
    try:
        snippet = re.sub(r"\s+", " ", analyze(msg)["text"])[:240]
    except Exception:
        pass
    return {"uid": int(uid), "folder": mutf7_decode(raw_folder), "date": iso(d),
            "from": hdr(msg, "From"), "to": hdr(msg, "To"), "subject": hdr(msg, "Subject"),
            "snippet": snippet, "_ts": d.timestamp() if d else 0}


# ---------------- tool implementations (sync) ----------------
@with_imap
def _list_folders(conn):
    return [{"name": f["name"], "raw": f["raw"], "flags": f["flags"]} for f in _list(conn)]


EXCLUDED_DEFAULT = ("\\junk", "\\trash")


@with_imap
def _search(conn, query, from_addr, to_addr, subject, since, before, folders, limit, include_junk_and_deleted):
    limit = max(1, min(int(limit or 50), 200))
    all_f = _list(conn)
    if folders:
        targets = [resolve_folder(conn, f, all_f) for f in folders]
    else:
        targets = []
        for f in all_f:
            if not f["selectable"]:
                continue
            low = [x.lower() for x in f["flags"]]
            if not include_junk_and_deleted and (any(x in EXCLUDED_DEFAULT for x in low)
                                                 or f["name"] in ("Junk", "Deleted Messages")):
                continue
            targets.append(f["raw"])
    crit = []
    if query: crit.append(("TEXT", query))
    if from_addr: crit.append(("FROM", from_addr))
    if to_addr: crit.append(("TO", to_addr))
    if subject: crit.append(("SUBJECT", subject))
    extra = []
    if since: extra.append("SINCE " + imap_date(since))
    if before: extra.append("BEFORE " + imap_date(before))
    nonascii = [(k, v) for k, v in crit if not v.isascii()][1:]
    results, errors = [], []
    for raw in targets:
        try:
            select_ro(conn, raw)
            uids = uid_search(conn, crit, " ".join(extra))
            uids = uids[-limit:]
            if not uids:
                continue
            got = fetch(conn, uids, "(UID INTERNALDATE BODY.PEEK[]<0.24576>)")
            for uid, (meta, body) in got.items():
                s = summarize(raw, uid, meta, body)
                ok = True
                for k, v in nonascii:
                    hay = {"FROM": s["from"], "TO": s["to"], "SUBJECT": s["subject"]}.get(k, s["subject"] + " " + s["snippet"])
                    if v.lower() not in hay.lower():
                        ok = False
                if ok:
                    results.append(s)
        except (imaplib.IMAP4.abort, OSError):
            raise
        except Exception as e:
            errors.append(f"{mutf7_decode(raw)}: {e}")
    results.sort(key=lambda r: r["_ts"], reverse=True)
    results = results[:limit]
    for r in results:
        r.pop("_ts", None)
    log.info("search_messages folders=%d results=%d errors=%d", len(targets), len(results), len(errors))
    return {"count": len(results), "folders_searched": len(targets), "messages": results,
            **({"errors": errors} if errors else {})}


def _fetch_full(conn, raw, uid):
    select_ro(conn, raw)
    got = fetch(conn, [str(int(uid))], "(UID INTERNALDATE RFC822.SIZE BODY.PEEK[])")
    if str(int(uid)) not in got:
        raise MailError(f"Message UID {uid} not found in {mutf7_decode(raw)!r}")
    return got[str(int(uid))]


def full_view(raw, uid, meta, body, max_chars):
    msg = parse(body)
    a = analyze(msg)
    text = a["text"]
    truncated = len(text) > max_chars
    return {"uid": int(uid), "folder": mutf7_decode(raw), "date": iso(msg_date(msg, meta)),
            "from": hdr(msg, "From"), "to": hdr(msg, "To"), "cc": hdr(msg, "Cc"),
            "reply_to": hdr(msg, "Reply-To"), "subject": hdr(msg, "Subject"),
            "message_id": hdr(msg, "Message-ID"), "in_reply_to": hdr(msg, "In-Reply-To"),
            "references": hdr(msg, "References"),
            "text": text[:max_chars], "text_truncated": truncated,
            "links": a["links"], "attachments": a["attachments"]}


@with_imap
def _get_message(conn, folder, uid, max_chars):
    raw = resolve_folder(conn, folder)
    meta, body = _fetch_full(conn, raw, uid)
    log.info("get_message ok")
    return full_view(raw, uid, meta, body, max_chars)


MSGID_RE = re.compile(r"<[^<>\s]+>")
SUBJ_PREFIX = re.compile(r"^\s*((re|fw|fwd|aw|wg|res|rv|tr|sv|vs|отв|пересл|ответ)\s*(\[\d+\])?\s*:\s*)+", re.I)


def norm_subject(s: str) -> str:
    return re.sub(r"\s+", " ", SUBJ_PREFIX.sub("", s or "")).strip().lower()


@with_imap
def _get_thread(conn, folder, uid, max_chars_per_message, include_subject_matches):
    all_f = _list(conn)
    raw0 = resolve_folder(conn, folder, all_f)
    meta, body = _fetch_full(conn, raw0, uid)
    root = parse(body)
    ids = set(MSGID_RE.findall(" ".join([hdr(root, "Message-ID"), hdr(root, "In-Reply-To"), hdr(root, "References")])))
    targets = []
    for r in ["INBOX", _special(all_f, "\\Sent", "Sent Messages"), raw0]:
        if r not in targets:
            targets.append(r)
    found: dict[tuple[str, str], tuple[bytes, bytes]] = {(raw0, str(int(uid))): (meta, body)}
    searched = set()
    for _round in range(3):
        new_ids = [i for i in ids if i not in searched]
        if not new_ids:
            break
        for raw in targets:
            select_ro(conn, raw)
            uids = set()
            for mid in new_ids[:40]:
                if not mid.isascii():
                    continue
                crit = f'OR HEADER Message-ID {q(mid)} OR HEADER References {q(mid)} HEADER In-Reply-To {q(mid)}'
                typ, data = conn.uid("SEARCH", crit)
                if typ == "OK":
                    uids.update(u.decode() for u in (data[0] or b"").split())
            uids = [u for u in uids if (raw, u) not in found]
            if uids:
                for u, mb in fetch(conn, uids, "(UID INTERNALDATE BODY.PEEK[])").items():
                    found[(raw, u)] = mb
                    m = parse(mb[1])
                    ids.update(MSGID_RE.findall(" ".join([hdr(m, "Message-ID"), hdr(m, "In-Reply-To"), hdr(m, "References")])))
        searched.update(new_ids)
    used_subject = False
    ns = norm_subject(hdr(root, "Subject"))
    if (len(found) <= 1 or include_subject_matches) and len(ns) >= 4:
        used_subject = True
        for raw in targets:
            select_ro(conn, raw)
            uids = [u for u in uid_search(conn, [("SUBJECT", ns)]) if (raw, u) not in found][-100:]
            if uids:
                for u, mb in fetch(conn, uids, "(UID INTERNALDATE BODY.PEEK[])").items():
                    if norm_subject(hdr(parse(mb[1]), "Subject")) == ns:
                        found[(raw, u)] = mb
    msgs, seen_mid = [], set()
    for (raw, u), (m_meta, m_body) in found.items():
        v = full_view(raw, u, m_meta, m_body, max_chars_per_message)
        key = v["message_id"] or f"{raw}:{u}"
        if key in seen_mid:
            continue
        seen_mid.add(key)
        msgs.append(v)
    msgs.sort(key=lambda v: v["date"] or "")
    log.info("get_thread messages=%d subject_fallback=%s", len(msgs), used_subject)
    return {"count": len(msgs), "subject_fallback_used": used_subject, "messages": msgs}


def _prepare_attachments(attachments) -> list[tuple[str, str, str, bytes]]:
    """Validate and decode attachments -> [(filename, maintype, subtype, data)]."""
    out, total = [], 0
    for i, a in enumerate(attachments or [], 1):
        a = a if isinstance(a, dict) else dict(a)
        name = os.path.basename(str(a.get("filename") or "").replace("\\", "/")).strip()
        if not name:
            raise MailError(f"Attachment {i}: filename is required")
        b64 = re.sub(r"\s+", "", str(a.get("content_base64") or ""))
        if b64.lower().startswith("data:") and "," in b64:
            b64 = b64.split(",", 1)[1]
        if not b64:
            raise MailError(f"Attachment {name!r}: content_base64 is empty")
        if len(b64) * 3 // 4 > MAX_ATTACH_BYTES + 3 * 1024:
            raise MailError(f"Attachments are too large: limit is {MAX_ATTACH_BYTES // (1024 * 1024)} MB in total after decoding")
        try:
            data = base64.b64decode(b64, validate=True)
        except Exception:
            raise MailError(f"Attachment {name!r}: content_base64 is not valid base64") from None
        total += len(data)
        if total > MAX_ATTACH_BYTES:
            raise MailError(f"Attachments are too large: {total / 1048576:.1f} MB decoded so far, "
                            f"limit is {MAX_ATTACH_BYTES // (1024 * 1024)} MB in total")
        ctype = (a.get("content_type") or "").strip() or (mimetypes.guess_type(name)[0] or "application/octet-stream")
        if ctype.count("/") != 1 or not all(ctype.split("/")):
            raise MailError(f"Attachment {name!r}: bad content_type {ctype!r}")
        maintype, subtype = ctype.split("/")
        out.append((name, maintype, subtype, data))
    return out


def _build(to, subject, body, cc, reply_meta, attachments=None):
    prepared = _prepare_attachments(attachments)
    msg = EmailMessage()
    msg["From"] = formataddr((FROM_NAME, ACCOUNT)) if FROM_NAME else ACCOUNT
    msg["To"] = to
    if cc:
        msg["Cc"] = cc
    if reply_meta:
        orig_subj = reply_meta.get("subject") or ""
        if not subject:
            subject = orig_subj if norm_subject(orig_subj) != orig_subj.strip().lower() else "Re: " + orig_subj
        mid = reply_meta.get("message_id")
        if mid:
            msg["In-Reply-To"] = mid
            refs = (reply_meta.get("references") or "").split()
            msg["References"] = " ".join(refs + [mid])
    msg["Subject"] = subject or ""
    msg["Date"] = format_datetime(datetime.now(timezone.utc).astimezone())
    msg["Message-ID"] = "<" + str(uuid.uuid4()).upper() + "@icloud.com>"
    body = body or ""
    msg.set_content(body, cte="7bit" if body.isascii() else "quoted-printable")
    for name, maintype, subtype, data in prepared:
        msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=name)
    if msg.is_multipart():
        msg.set_boundary("Apple-Mail=_" + str(uuid.uuid4()).upper())
    return msg


def _reply_meta(conn, folder, uid):
    if not folder or uid is None:
        return None
    raw = resolve_folder(conn, folder)
    select_ro(conn, raw)
    got = fetch(conn, [str(int(uid))], "(UID BODY.PEEK[HEADER])")
    if str(int(uid)) not in got:
        raise MailError(f"Reply target UID {uid} not found in {folder!r}")
    m = parse(got[str(int(uid))][1])
    return {"subject": hdr(m, "Subject"), "message_id": hdr(m, "Message-ID"), "references": hdr(m, "References")}


def _append_bytes(conn, raw, raw_bytes: bytes, flags: str):
    typ, data = conn.append(q(raw), flags, imaplib.Time2Internaldate(time.time()), raw_bytes)
    if typ != "OK":
        raise MailError(f"APPEND to {mutf7_decode(raw)!r} failed: {data}")
    m = re.search(rb"APPENDUID \d+ (\d+)", b" ".join(x for x in data if isinstance(x, bytes)))
    return int(m.group(1)) if m else None


def _append(conn, raw, msg, flags):
    return _append_bytes(conn, raw, msg.as_bytes(policy=email.policy.SMTP), flags)


def _recipients(*fields):
    return [a for _, a in getaddresses([f for f in fields if f]) if a]


def _unique_recipients(*fields):
    seen, out = set(), []
    for addr in _recipients(*fields):
        key = addr.lower()
        if key not in seen:
            seen.add(key)
            out.append(addr)
    return out


@with_imap
def _create_draft(conn, to, subject, body, cc, rf, ru, attachments=None):
    if not _recipients(to):
        raise MailError("No valid recipient in 'to'")
    msg = _build(to, subject, body, cc, _reply_meta(conn, rf, ru), attachments)
    raw = _special(_list(conn), "\\Drafts", "Drafts")
    uid = _append(conn, raw, msg, r"(\Draft \Seen)")
    n_att = len(attachments or [])
    log.info("create_draft ok attachments=%d", n_att)
    return {"status": "draft_saved", "folder": mutf7_decode(raw), "uid": uid,
            "message_id": msg["Message-ID"], "subject": msg["Subject"], "to": to, "cc": cc,
            "attachments": n_att}


@with_imap
def _send(conn, to, subject, body, cc, rf, ru, attachments=None):
    rcpts = _recipients(to, cc)
    if not rcpts:
        raise MailError("No valid recipient in 'to'/'cc'")
    msg = _build(to, subject, body, cc, _reply_meta(conn, rf, ru), attachments)
    wire = msg.as_bytes(policy=email.policy.SMTP)
    pw = get_app_password()
    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT) as s:
            s.ehlo(); s.starttls(context=ssl.create_default_context()); s.ehlo()
            s.login(ACCOUNT, pw)
            refused = s.sendmail(ACCOUNT, rcpts, wire)
    except smtplib.SMTPAuthenticationError as e:
        raise MailError(f"SMTP authentication failed: {e.smtp_code}") from None
    except (smtplib.SMTPException, OSError) as e:
        raise MailError(f"SMTP send failed: {e}") from None
    sent_uid, sent_err = None, None
    try:
        sent_uid = _append(conn, _special(_list(conn), "\\Sent", "Sent Messages"), msg, r"(\Seen)")
    except Exception as e:
        sent_err = str(e)
    log.info("send_message ok recipients=%d attachments=%d", len(rcpts), len(attachments or []))
    out = {"status": "sent", "message_id": msg["Message-ID"], "subject": msg["Subject"],
           "to": to, "cc": cc, "refused": {k: str(v) for k, v in (refused or {}).items()},
           "sent_copy_uid": sent_uid, "attachments": len(attachments or [])}
    if sent_err:
        out["sent_copy_error"] = sent_err
    return out


@with_imap
def _send_draft(conn, uid):
    try:
        uid_int = int(uid)
    except (TypeError, ValueError):
        raise MailError("uid must be a positive integer") from None
    if uid_int <= 0:
        raise MailError("uid must be a positive integer")
    uid_s = str(uid_int)
    folders = _list(conn)
    drafts_raw = _special(folders, "\\Drafts", "Drafts")
    drafts_name = mutf7_decode(drafts_raw)
    select_ro(conn, drafts_raw)
    got = fetch(conn, [uid_s], "(UID BODY.PEEK[])")
    if uid_s not in got:
        raise MailError(f"UID {uid_s} is not in {drafts_name!r}; nothing sent (send_draft only works on Drafts)")
    raw_bytes = got[uid_s][1]
    if not raw_bytes:
        raise MailError(f"Draft UID {uid_s} in {drafts_name!r} is empty; nothing sent")

    parsed = email.message_from_bytes(raw_bytes, policy=email.policy.default)
    to_hdr = ", ".join(str(v) for v in (parsed.get_all("To") or []) if v).strip()
    cc_hdr = ", ".join(str(v) for v in (parsed.get_all("Cc") or []) if v).strip()
    bcc_hdr = ", ".join(str(v) for v in (parsed.get_all("Bcc") or []) if v).strip()
    rcpts = _unique_recipients(to_hdr, cc_hdr, bcc_hdr)
    if not rcpts:
        raise MailError(f"Draft UID {uid_s} has no valid recipients in To/Cc/Bcc; nothing sent")

    message_id = (parsed.get("Message-ID") or "").strip() or None
    subject = hdr(parsed, "Subject")
    att_count = sum(
        1 for part in parsed.walk()
        if not part.is_multipart() and (
            part.get_content_disposition() == "attachment"
            or (part.get_filename() and part.get_content_type() not in ("text/plain", "text/html"))
        )
    )

    sent_raw = _special(folders, "\\Sent", "Sent Messages")
    if message_id and message_id.isascii():
        try:
            select_ro(conn, sent_raw)
            typ, data = conn.uid("SEARCH", f'HEADER Message-ID {q(message_id)}')
            if typ == "OK":
                dup_uids = (data[0] or b"").decode().split()
                if dup_uids:
                    raise MailError(
                        f"Draft UID {uid_s} appears to have already been sent: "
                        f"{mutf7_decode(sent_raw)!r} already contains Message-ID {message_id} "
                        f"(UID {', '.join(dup_uids)}); refusing to send twice"
                    )
        except MailError:
            raise
        except Exception:
            pass

    pw = get_app_password()
    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT) as s:
            s.ehlo(); s.starttls(context=ssl.create_default_context()); s.ehlo()
            s.login(ACCOUNT, pw)
            code, resp = s.mail(ACCOUNT)
            if code != 250:
                raise MailError(f"SMTP MAIL FROM failed: {code} {resp.decode('utf-8', 'replace')[:200]}")
            refused = {}
            for r in rcpts:
                code, resp = s.rcpt(r)
                if code not in (250, 251):
                    refused[r] = f"{code} {resp.decode('utf-8', 'replace')[:200]}"
            if refused:
                try:
                    s.rset()
                except Exception:
                    pass
                raise MailError(f"SMTP send failed: recipient refused {json.dumps(refused)}")
            code, resp = s.data(raw_bytes)
            if code != 250:
                raise MailError(f"SMTP message failed: {code} {resp.decode('utf-8', 'replace')[:200]}")
    except MailError:
        raise
    except smtplib.SMTPAuthenticationError as e:
        raise MailError(f"SMTP authentication failed: {e.smtp_code}") from None
    except (smtplib.SMTPException, OSError) as e:
        raise MailError(f"SMTP send failed: {e}") from None

    sent_uid, sent_err = None, None
    try:
        sent_uid = _append_bytes(conn, sent_raw, raw_bytes, r"(\Seen)")
    except Exception as e:
        sent_err = str(e)

    draft_remains = True
    try:
        select_ro(conn, drafts_raw)
        typ, data = conn.uid("SEARCH", "UID " + uid_s)
        if typ == "OK":
            draft_remains = uid_s in (data[0] or b"").decode().split()
    except Exception:
        pass

    log.info("send_draft ok uid=%s recipients=%d attachments=%d bytes=%d", uid_s, len(rcpts), att_count, len(raw_bytes))
    out = {
        "status": "sent",
        "draft_folder": drafts_name,
        "draft_uid": uid_int,
        "draft_remains": draft_remains,
        "message_id": message_id,
        "subject": subject,
        "to": to_hdr or None,
        "cc": cc_hdr or None,
        "bcc": bcc_hdr or None,
        "recipients": rcpts,
        "refused": {},
        "sent_copy_uid": sent_uid,
        "attachments": att_count,
        "bytes_sent": len(raw_bytes),
    }
    if sent_err:
        out["sent_copy_error"] = sent_err
    return out


@with_imap
def _delete_draft(conn, uid):
    uid = str(int(uid))
    raw = _special(_list(conn), "\\Drafts", "Drafts")
    typ, data = conn.select(q(raw))  # read-write
    if typ != "OK":
        raise MailError(f"Cannot open folder {mutf7_decode(raw)!r}: {data}")
    typ, data = conn.uid("SEARCH", "UID " + uid)
    if typ != "OK" or uid not in (data[0] or b"").decode().split():
        raise MailError(f"UID {uid} is not in {mutf7_decode(raw)!r}; nothing deleted (delete_draft only works on Drafts)")
    typ, data = conn.uid("STORE", uid, "+FLAGS.SILENT", r"(\Deleted)")
    if typ != "OK":
        raise MailError(f"Could not flag UID {uid}: {data}")
    try:
        typ, cdata = conn.capability()
        caps = " ".join(x.decode() if isinstance(x, bytes) else str(x) for x in (cdata or []))
    except Exception:
        caps = " ".join(getattr(conn, "capabilities", ()) or ())
    if "UIDPLUS" in caps.upper().split():
        typ, data = conn.uid("EXPUNGE", uid)
        if typ != "OK":
            raise MailError(f"UID EXPUNGE failed: {data}")
        method = "UID EXPUNGE"
    else:
        typ, data = conn.uid("SEARCH", "DELETED")
        others = [u for u in (data[0] or b"").decode().split() if u != uid]
        if others:
            conn.uid("STORE", uid, "-FLAGS.SILENT", r"(\Deleted)")
            raise MailError("Server has no UIDPLUS and other messages in Drafts are flagged deleted; refusing to expunge")
        typ, data = conn.expunge()
        if typ != "OK":
            raise MailError(f"EXPUNGE failed: {data}")
        method = "EXPUNGE"
    typ, data = conn.uid("SEARCH", "UID " + uid)
    gone = uid not in (data[0] or b"").decode().split()
    log.info("delete_draft ok method=%s gone=%s", method, gone)
    return {"status": "deleted" if gone else "flagged_deleted", "folder": mutf7_decode(raw), "uid": int(uid), "method": method}


def _move_message(conn, folder, uid, to_folder):
    uid = str(int(uid))
    if int(uid) < 1:
        raise MailError("uid must be a positive integer")
    folders = _list(conn)
    src = resolve_folder(conn, folder, folders)
    dst = resolve_folder(conn, to_folder, folders)
    src_name, dst_name = mutf7_decode(src), mutf7_decode(dst)
    if src == dst:
        raise MailError(f"Message is already in {dst_name!r}; nothing moved")
    dst_info = next((f for f in folders if f["raw"] == dst), None)
    if dst_info is None:
        raise MailError(f"Folder not found: {to_folder!r}. Use list_folders to see names.")
    if not dst_info["selectable"]:
        raise MailError(f"{dst_name!r} cannot hold messages; nothing moved")

    typ, data = conn.select(q(src))  # read-write
    if typ != "OK":
        raise MailError(f"Cannot open folder {src_name!r}: {data}")
    typ, data = conn.uid("SEARCH", "UID " + uid)
    if typ != "OK" or uid not in (data[0] or b"").decode().split():
        raise MailError(f"Message UID {uid} not found in {src_name!r}; nothing moved")

    try:
        typ, cdata = conn.capability()
        caps = " ".join(x.decode() if isinstance(x, bytes) else str(x) for x in (cdata or []))
    except Exception:
        caps = " ".join(getattr(conn, "capabilities", ()) or ())
    caps = caps.upper().split()
    if "MOVE" in caps:
        typ, data = conn.uid("MOVE", uid, q(dst))
        if typ != "OK":
            raise MailError(f"UID MOVE to {dst_name!r} failed: {data}")
        method = "UID MOVE"
    elif "UIDPLUS" in caps:
        typ, data = conn.uid("COPY", uid, q(dst))
        if typ != "OK":
            raise MailError(f"UID COPY to {dst_name!r} failed: {data}")
        typ, sdata = conn.uid("STORE", uid, "+FLAGS.SILENT", r"(\Deleted)")
        if typ != "OK":
            raise MailError(f"Copied to {dst_name!r} but could not flag UID {uid} in {src_name!r}: {sdata}; the message is now in both folders")
        typ, edata = conn.uid("EXPUNGE", uid)
        if typ != "OK":
            raise MailError(f"Copied to {dst_name!r} but UID EXPUNGE failed: {edata}; the message is flagged deleted in {src_name!r}")
        method = "UID COPY + UID EXPUNGE"
    else:
        raise MailError("Server supports neither MOVE nor UIDPLUS; refusing to move without a way to remove only this message")

    new_uid = None
    texts = [x.decode("utf-8", "replace") if isinstance(x, bytes) else str(x) for x in (data or []) if x is not None]
    for resp in ("COPYUID", "OK"):
        try:
            texts += [x.decode("utf-8", "replace") if isinstance(x, bytes) else str(x)
                      for x in (conn.untagged_responses.get(resp) or []) if x is not None]
        except Exception:
            pass
    for t in texts:
        m = re.search(r"(?:\[)?COPYUID \d+ ([0-9:,]+) ([0-9:,]+)", t, re.I)
        if m:
            s, d = m.group(1).split(","), m.group(2).split(",")
            if uid in s and s.index(uid) < len(d) and d[s.index(uid)].isdigit():
                new_uid = int(d[s.index(uid)])
            elif len(s) == 1 and d[0].isdigit():
                new_uid = int(d[0])
            break

    typ, data = conn.uid("SEARCH", "UID " + uid)
    left = typ == "OK" and uid in (data[0] or b"").decode().split()
    log.info("move_message ok method=%s left=%s", method, left)
    return {"status": "copied" if left else "moved", "from_folder": src_name, "uid": int(uid),
            "to_folder": dst_name, "new_uid": new_uid, "method": method}


# ---------------- MCP ----------------
class Attachment(BaseModel):
    filename: str = Field(description="File name shown to the recipient, e.g. 'clip.mp4'")
    content_base64: str = Field(description="File content, base64-encoded (standard alphabet)")
    content_type: Optional[str] = Field(default=None, description="MIME type; guessed from the filename when omitted")


mcp = FastMCP(
    "icloud-mail",
    instructions="iCloud Mail MCP server. Reads never mark messages as read. "
                 "Never call send_message or send_draft unless the user explicitly approved the exact final text, attachments, and recipients.",
    host=BIND_HOST, port=BIND_PORT, streamable_http_path="/mcp",
    max_request_body_size=MAX_REQUEST_BODY,
    stateless_http=True, json_response=True,
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
)


async def run(fn, *a):
    t0 = time.monotonic()
    try:
        return await anyio.to_thread.run_sync(functools.partial(fn, *a))
    except MailError:
        raise
    except Exception as e:
        log.warning("%s failed: %s", fn.__name__, type(e).__name__)
        raise MailError(f"{type(e).__name__}: {e}") from None
    finally:
        log.info("%s took %.1fs", fn.__name__, time.monotonic() - t0)


@mcp.tool()
async def list_folders() -> list[dict]:
    """List all mail folders. 'name' is readable UTF-8; 'raw' is the IMAP (modified UTF-7) name. Either works as input."""
    return await run(_list_folders)


@mcp.tool()
async def search_messages(query: Optional[str] = None, from_addr: Optional[str] = None, to_addr: Optional[str] = None,
                          subject: Optional[str] = None, since: Optional[str] = None, before: Optional[str] = None,
                          folders: Optional[list[str]] = None, limit: int = 50,
                          include_junk_and_deleted: bool = False) -> dict:
    """Search messages (read-only, does not mark read). query = full-text (headers+body); from_addr/to_addr/subject
    are substring matches; since/before = YYYY-MM-DD (before is exclusive). folders defaults to all folders except
    Junk and Deleted Messages. Returns newest first: uid, folder, date, from, to, subject, snippet."""
    return await run(_search, query, from_addr, to_addr, subject, since, before, folders, limit, include_junk_and_deleted)


@mcp.tool()
async def get_message(folder: str, uid: int, max_chars: int = 20000) -> dict:
    """Read one message by folder + IMAP UID (read-only). Returns headers, plain text (HTML converted),
    http(s) links, and attachment names/sizes."""
    return await run(_get_message, folder, uid, max_chars)


@mcp.tool()
async def get_thread(folder: str, uid: int, max_chars_per_message: int = 4000,
                     include_subject_matches: bool = False) -> dict:
    """Return the conversation containing this message across INBOX, Sent Messages and the given folder, oldest first.
    Matches via Message-ID/In-Reply-To/References; falls back to normalized subject when nothing links
    (or always, if include_subject_matches)."""
    return await run(_get_thread, folder, uid, max_chars_per_message, include_subject_matches)


@mcp.tool()
async def create_draft(to: str, subject: str, body: str, cc: Optional[str] = None,
                       in_reply_to_folder: Optional[str] = None, in_reply_to_uid: Optional[int] = None,
                       attachments: Optional[list[Attachment]] = None) -> dict:
    """Save a draft (plain text) into Drafts; nothing is sent. For a reply pass in_reply_to_folder + in_reply_to_uid
    to set In-Reply-To/References (empty subject => 'Re: <original>'). attachments = optional list of
    {filename, content_base64, content_type?}; up to 20 MB decoded in total."""
    return await run(_create_draft, to, subject, body, cc, in_reply_to_folder, in_reply_to_uid,
                     [a.model_dump() for a in attachments or []])


@mcp.tool()
async def send_message(to: str, subject: str, body: str, cc: Optional[str] = None,
                       in_reply_to_folder: Optional[str] = None, in_reply_to_uid: Optional[int] = None,
                       attachments: Optional[list[Attachment]] = None) -> dict:
    """Send an email from the configured iCloud Mail account via iCloud SMTP, then save a copy to Sent Messages
    (returns sent_copy_uid). ONLY call this after the user has explicitly approved the exact recipients, subject, body
    text and attachments. If not explicitly approved, use create_draft instead. For replies pass in_reply_to_folder +
    in_reply_to_uid. attachments = optional list of {filename, content_base64, content_type?}; up to 20 MB decoded
    in total."""
    return await run(_send, to, subject, body, cc, in_reply_to_folder, in_reply_to_uid,
                     [a.model_dump() for a in attachments or []])


@mcp.tool()
async def send_draft(uid: int) -> dict:
    """Send an existing draft from the Drafts folder by IMAP UID exactly as stored (preserving subject, body, headers,
    and all attachments byte-for-byte) via iCloud SMTP to the recipients in its To, Cc, and Bcc headers, then save a
    copy to Sent Messages (returns sent_copy_uid). ONLY call this after the user has explicitly approved sending that
    exact draft. Refuses any UID not in Drafts, refuses duplicate sends when the draft's Message-ID is already in Sent
    Messages, fails if SMTP refuses any recipient, and does not automatically delete the draft (reports draft_remains)."""
    return await run(_send_draft, uid)


@mcp.tool()
async def move_message(folder: str, uid: int, to_folder: str) -> dict:
    """Move ONE message by folder + IMAP UID into another folder, e.g. to file it in Archive or a custom folder, or to
    put it in Junk or Deleted Messages. Folder names may be readable names, raw names, or the aliases inbox, archive,
    junk, trash, sent, drafts. Uses IMAP MOVE (or COPY + expunge of that UID only), keeps the read/unread state, never
    deletes permanently. Returns the new UID in the destination when the server reports it."""
    return await run(_move_message, folder, uid, to_folder)


@mcp.tool()
async def delete_draft(uid: int) -> dict:
    """Permanently delete ONE message from the Drafts folder by UID (flag \\Deleted + UID EXPUNGE of that UID only).
    Refuses if the UID is not in Drafts. Cannot touch any other folder."""
    return await run(_delete_draft, uid)


class BearerAuth:
    def __init__(self, app, token: str):
        self.app = app
        self.expected = ("Bearer " + token).encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            got = dict(scope.get("headers") or []).get(b"authorization", b"")
            if not hmac.compare_digest(got, self.expected):
                body = json.dumps({"error": "unauthorized"}).encode()
                await send({"type": "http.response.start", "status": 401,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"www-authenticate", b'Bearer realm="icloud-mail-mcp"'),
                                        (b"content-length", str(len(body)).encode())]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


def main():
    if not ACCOUNT or "@" not in ACCOUNT:
        log.error("ICLOUD_EMAIL environment variable must be set (e.g. you@icloud.com)")
        raise SystemExit(1)
    if not os.environ.get("ICLOUD_APP_PASSWORD", "").strip():
        log.error("ICLOUD_APP_PASSWORD environment variable must be set")
        raise SystemExit(1)
    token = os.environ.get("MCP_TOKEN", "").strip()
    if len(token) < 32:
        log.error("MCP_TOKEN environment variable must be set and at least 32 characters long")
        raise SystemExit(1)
    app = BearerAuth(mcp.streamable_http_app(), token)
    log.info("starting on http://%s:%d/mcp", BIND_HOST, BIND_PORT)
    uvicorn.run(app, host=BIND_HOST, port=BIND_PORT, log_level="warning", access_log=False,
                proxy_headers=False, timeout_graceful_shutdown=5)


if __name__ == "__main__":
    main()
