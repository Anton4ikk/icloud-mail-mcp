# Installing iCloud Mail MCP

This guide walks through creating an Apple App-Specific Password, deploying iCloud Mail MCP on Cloudflare Workers or a Local / Linux VPS Python server, and connecting it to your MCP client.

---

## 1. Create an Apple App-Specific Password

iCloud Mail IMAP and SMTP require an **App-Specific Password** instead of your main Apple Account password.

1. Make sure **Two-Factor Authentication (2FA)** is enabled on your Apple Account. Apple only allows App-Specific Passwords when 2FA is active.
2. Open [https://account.apple.com](https://account.apple.com) and sign in with your Apple Account.
3. In the sidebar, open **Sign-In and Security**, then select **App-Specific Passwords**.
4. Click **Generate an app-specific password** (or the **+** button).
5. Enter a descriptive label such as `iCloud Mail MCP` and confirm with your Apple Account password if prompted.
6. Copy the generated 16-character password (format: `xxxx-xxxx-xxxx-xxxx`) into a password manager or temporary shell variable. Apple will not display it again.

You can revoke this password at any time from the same **App-Specific Passwords** screen.

---

## 2. Option A: Deploy to Cloudflare Workers (recommended)

Requirements: Node.js 18.17 or newer and a Cloudflare account (the free Workers plan works).

### Step 1: Clone and configure `wrangler.toml`

```bash
git clone https://github.com/Anton4ikk/icloud-mail-mcp.git
cd icloud-mail-mcp
```

Edit `wrangler.toml` and set your account details under `[vars]`:

```toml
name = "icloud-mail-mcp"
main = "src/worker.js"
compatibility_date = "2025-12-01"
workers_dev = true

[vars]
ICLOUD_EMAIL = "you@icloud.com"
ICLOUD_FROM_NAME = "Your Name"
TIMEZONE = "UTC"
```

If you prefer a non-obvious public URL, change `name` to a neutral worker name of your choice (keep your custom name local if you fork the repo).

### Step 2: Generate `MCP_TOKEN` and encrypt your App-Specific Password

```bash
export MCP_TOKEN=$(openssl rand -hex 32)
export ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"
```

Save `MCP_TOKEN` in your password manager. You will need it when configuring your MCP client.

### Step 3: Deploy and upload secrets

```bash
npx wrangler login
npx wrangler deploy
printf '%s' "$MCP_TOKEN" | npx wrangler secret put MCP_TOKEN
node scripts/encrypt-password.mjs | npx wrangler secret put ICLOUD_PW_ENC
```

Clear the temporary shell variables when finished:

```bash
unset ICLOUD_APP_PASSWORD
```

### Step 4: Verify the endpoint

Check that unauthenticated requests return `401` and authenticated `tools/list` returns all 7 tools:

```bash
# Should return HTTP 401
curl -i -X POST https://icloud-mail-mcp.<subdomain>.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Should return HTTP 200 with 7 tools
curl -s -X POST https://icloud-mail-mcp.<subdomain>.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

For custom domains, secret rotation, and troubleshooting, see [docs/cloudflare-workers.md](docs/cloudflare-workers.md).

---

## 3. Option B: Run locally or on a Linux VPS (Python)

Requirements: Python 3.11 or newer.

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

The server binds to `127.0.0.1:8765` and serves Streamable HTTP at `http://127.0.0.1:8765/mcp`.

For production `systemd`, `chmod 600` environment files, and Caddy or Nginx HTTPS configs, see [docs/local-python.md](docs/local-python.md).

---

## 4. Connect your MCP client

Both deployment modes speak standard **MCP Streamable HTTP** at `/mcp` with Bearer token authentication.

### Cursor (`~/.cursor/mcp.json` or project `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "iCloud Mail": {
      "url": "https://icloud-mail-mcp.<subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <your-mcp-token>"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport http icloud-mail \
  https://icloud-mail-mcp.<subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your-mcp-token>"
```

### Generic Streamable HTTP MCP client

* **URL:** `https://icloud-mail-mcp.<subdomain>.workers.dev/mcp` (or `http://127.0.0.1:8765/mcp` for local Python)
* **Transport:** Streamable HTTP (`POST`, JSON responses)
* **Header:** `Authorization: Bearer <your-mcp-token>`

Once connected, call `list_folders` to confirm IMAP login works and returns your iCloud Mail folders.
