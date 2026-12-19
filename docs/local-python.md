# Local and Linux VPS Python Guide

This guide covers running `python/server.py` locally or hosting it on a Linux VPS behind Caddy or Nginx.

## Prerequisites

* Python 3.11 or newer
* An Apple App-Specific Password from [account.apple.com](https://account.apple.com)

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ICLOUD_EMAIL` | Yes | - | Your full iCloud Mail address (for example `you@icloud.com`) |
| `ICLOUD_APP_PASSWORD` | Yes | - | Apple App-Specific Password (`xxxx-xxxx-xxxx-xxxx`) |
| `MCP_TOKEN` | Yes | - | Random Bearer token, at least 32 characters long |
| `ICLOUD_FROM_NAME` | No | empty | Display name used in the `From:` header |
| `ICLOUD_IMAP_USER` | No | local part of `ICLOUD_EMAIL` | Override only if your IMAP username differs from the part before `@` |
| `MCP_HOST` | No | `127.0.0.1` | Bind address |
| `MCP_PORT` | No | `8765` | Bind port |
| `LOG_FILE` | No | stderr | Optional path to a rotating log file |

## Quick local run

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

Test the endpoint:

```bash
curl -s -X POST http://127.0.0.1:8765/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Linux VPS deployment with `systemd`

1. Place the repository at `/opt/icloud-mail-mcp` and install dependencies into `/opt/icloud-mail-mcp/.venv`.
2. Create a locked-down environment file at `/etc/icloud-mail-mcp.env` (`chmod 600`):

```env
ICLOUD_EMAIL=you@icloud.com
ICLOUD_FROM_NAME=Your Name
ICLOUD_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
MCP_TOKEN=<64-char-random-hex-token>
MCP_HOST=127.0.0.1
MCP_PORT=8765
```

3. Create `/etc/systemd/system/icloud-mail-mcp.service`:

```ini
[Unit]
Description=iCloud Mail MCP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=/opt/icloud-mail-mcp
EnvironmentFile=/etc/icloud-mail-mcp.env
ExecStart=/opt/icloud-mail-mcp/.venv/bin/python /opt/icloud-mail-mcp/python/server.py
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

Make sure `/etc/icloud-mail-mcp.env` is readable only by `root` (systemd reads `EnvironmentFile` before dropping privileges, or set owner to `www-data` with `chmod 600`).

4. Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now icloud-mail-mcp
sudo systemctl status icloud-mail-mcp
```

## Reverse proxy with HTTPS

Keep `MCP_HOST=127.0.0.1` and terminate TLS in Caddy or Nginx.

### Caddy

```caddyfile
mail-mcp.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name mail-mcp.example.com;

    client_max_body_size 32m;

    location /mcp {
        proxy_pass http://127.0.0.1:8765/mcp;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```
