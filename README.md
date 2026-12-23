# iCloud Mail MCP

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Tools: 8](https://img.shields.io/badge/tools-8-informational.svg)](docs/tools.md)
[![Worker Dependencies: 0](https://img.shields.io/badge/worker%20dependencies-0-success.svg)](#why-icloud-mail-mcp)
[![Transport: Streamable HTTP](https://img.shields.io/badge/transport-Streamable%20HTTP-lightgrey.svg)](INSTALL.md)

**Connect AI assistants directly to iCloud Mail over MCP using standard IMAP and SMTP. No third-party mail relay, no OAuth headaches, and zero runtime dependencies on Cloudflare Workers.**

iCloud Mail MCP is a self-hosted [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that gives AI assistants clean, controlled access to your iCloud Mail account using an Apple App-Specific Password. Run it as a zero-dependency Cloudflare Worker over raw TLS sockets, or self-host the companion Python server locally or on a Linux VPS.

---

## Why iCloud Mail MCP

* **Direct IMAP and SMTP, nothing in between.** Connects straight to `imap.mail.me.com:993` (TLS) and `smtp.mail.me.com:587` (STARTTLS) with an Apple App-Specific Password you can revoke at any time.
* **Zero dependencies on Cloudflare Workers.** The entire Worker implementation lives in a single auditable file (`src/worker.js`) using `cloudflare:sockets` and Web Crypto APIs.
* **Read operations never touch unread state.** Every folder read, search, message fetch, and thread reconstruction uses IMAP `BODY.PEEK` so messages stay unread.
* **Draft-first workflow with explicit guardrails.** Drafts save straight to your iCloud `Drafts` folder with full reply threading and attachments up to 20 MB. `delete_draft` refuses any UID outside `Drafts`. `send_message` saves a copy to `Sent Messages` after SMTP delivery.
* **Encrypted password storage and fail-closed auth.** In Cloudflare Workers, your App-Specific Password is encrypted at rest as `ICLOUD_PW_ENC` using AES-256-GCM keyed from `MCP_TOKEN` via HKDF-SHA256. Every HTTP request requires `Authorization: Bearer <MCP_TOKEN>` checked in constant time.

---

## Choose how to run it

Both deployment modes expose the same 9 tools over MCP Streamable HTTP (`POST /mcp`).

| Mode | Entry point | Runtime | Best for | Setup guide |
| --- | --- | --- | --- | --- |
| **Cloudflare Workers** | `src/worker.js` | Cloudflare Workers (0 dependencies) | Always-on serverless HTTPS endpoint with no server to maintain | [Cloudflare Workers guide](docs/cloudflare-workers.md) |
| **Local / Linux VPS (Python)** | `python/server.py` | Python 3.11+ (FastMCP + Uvicorn) | Local machine or self-hosted Linux server behind Caddy or Nginx | [Local / Linux VPS guide](docs/local-python.md) |

---

## Quick start

First, create an Apple App-Specific Password at [account.apple.com](https://account.apple.com) under **Sign-In and Security -> App-Specific Passwords** (requires Two-Factor Authentication). See [INSTALL.md](INSTALL.md#1-create-an-apple-app-specific-password) for step-by-step instructions.

### Cloudflare Workers

```bash
git clone https://github.com/Anton4ikk/icloud-mail-mcp.git
cd icloud-mail-mcp

# 1. Edit wrangler.toml and set ICLOUD_EMAIL, ICLOUD_FROM_NAME, and TIMEZONE
# 2. Generate a random bearer token (>= 32 chars)
export MCP_TOKEN=$(openssl rand -hex 32)
export ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"

# 3. Deploy and store secrets
npx wrangler login
npx wrangler deploy
printf '%s' "$MCP_TOKEN" | npx wrangler secret put MCP_TOKEN
node scripts/encrypt-password.mjs | npx wrangler secret put ICLOUD_PW_ENC
```

Connect your MCP client to `https://icloud-mail-mcp.<subdomain>.workers.dev/mcp` with header `Authorization: Bearer <your-mcp-token>`.

### Local / Linux VPS (Python)

```bash
git clone https://github.com/Anton4ikk/icloud-mail-mcp.git
cd icloud-mail-mcp
python3 -m venv .venv
source .venv/bin/activate
pip install -r python/requirements.txt

export ICLOUD_EMAIL="you@icloud.com"
export ICLOUD_FROM_NAME="Your Name"
export ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export MCP_TOKEN=$(openssl rand -hex 32)
python3 python/server.py
```

The Python server listens on `http://127.0.0.1:8765/mcp` by default. Put it behind Caddy or Nginx for HTTPS on a VPS.

---

## What your assistant can do (9 tools)

| Tool | Access | Description |
| --- | --- | --- |
| `list_folders` | Read-only | List all iCloud Mail folders with decoded UTF-8 names, raw modified UTF-7 IMAP names, and flags |
| `search_messages` | Read-only | Search across folders by full text, sender, recipient, subject, and date range (newest first) |
| `get_message` | Read-only | Read a single message by folder and UID, returning headers, plain text (HTML converted), links, and attachment metadata |
| `get_thread` | Read-only | Reconstruct a full conversation across `INBOX`, `Sent Messages`, and the target folder using Message-ID, In-Reply-To, and References |
| `create_draft` | Write (Drafts) | Save a plain-text draft (with optional reply headers and attachments up to 20 MB) to `Drafts` without sending |
| `move_message` | Write (folders) | Move one message by folder and UID into another folder such as `Archive`, `Junk`, or `Deleted Messages`; keeps read state and never deletes permanently |
| `delete_draft` | Write (Drafts) | Permanently delete a single message by UID from `Drafts` only; refuses any UID outside `Drafts` |
| `send_message` | Write (SMTP + Sent) | Send an email via `smtp.mail.me.com:587` (STARTTLS) and append a copy to `Sent Messages` |
| `send_draft` | Write (SMTP + Sent) | Send an existing draft from `Drafts` by UID unchanged byte-for-byte (with all attachments) and append a copy to `Sent Messages` |

See [docs/tools.md](docs/tools.md) for full parameter schemas, defaults, and examples.

---

## Security model

* **No plaintext mail password in Cloudflare Worker config:** `scripts/encrypt-password.mjs` encrypts your Apple App-Specific Password with AES-256-GCM using a 256-bit key derived from `MCP_TOKEN` via HKDF-SHA256 (salt `mail-mcp`, info `icloud-pw`). Even if someone inspects `ICLOUD_PW_ENC` alone, it cannot be decrypted without `MCP_TOKEN`. Rotating `MCP_TOKEN` requires re-encrypting `ICLOUD_PW_ENC`.
* **Timing-safe, fail-closed Bearer authentication:** Both the Cloudflare Worker and the Python server require `MCP_TOKEN` to be at least 32 characters and compare the `Authorization: Bearer ...` header in constant time (`crypto.subtle.timingSafeEqual` / `hmac.compare_digest`). Missing or short tokens reject every request with HTTP 401.
* **Least-privilege Apple credentials:** Uses an Apple App-Specific Password scoped to mail access, not your main Apple Account password. Revoke it anytime at [account.apple.com](https://account.apple.com).
* **No secret or body logging:** Neither server logs credentials or message contents.

---

## Documentation

* [Installation guide](INSTALL.md): Apple App-Specific Password setup, deployment walkthroughs, and MCP client config
* [Cloudflare Workers guide](docs/cloudflare-workers.md): Wrangler deployment, secret encryption, rotation, and verification
* [Local / Linux VPS Python guide](docs/local-python.md): Virtualenv setup, `systemd` service, and Caddy or Nginx reverse proxy
* [Tool reference](docs/tools.md): Parameters, return shapes, and JSON-RPC examples for all 9 tools

---

## Testing

```bash
# Run Cloudflare Worker unit tests (Node.js >= 18.17, zero dependencies)
npm test

# Run Python syntax and AST tool checks
python3 python/test_server.py
```

---

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE), copyright (c) 2026 Anton Bazhenov.
