# Cloudflare Workers Deployment Guide

This guide covers deploying and maintaining `src/worker.js` on Cloudflare Workers.

## Prerequisites

* Node.js 18.17 or newer
* A Cloudflare account (Workers Free or Paid)
* An Apple App-Specific Password from [account.apple.com](https://account.apple.com)

## Environment variables and secrets

### Plain variables (`[vars]` in `wrangler.toml`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ICLOUD_EMAIL` | Yes | - | Your full iCloud Mail address (for example `you@icloud.com`) |
| `ICLOUD_FROM_NAME` | No | empty | Display name used in the `From:` header (for example `Your Name`) |
| `ICLOUD_IMAP_USER` | No | local part of `ICLOUD_EMAIL` | Override only if your IMAP username differs from the part before `@` |
| `TIMEZONE` | No | `UTC` | IANA timezone name used for the RFC 2822 `Date:` header (for example `America/New_York` or `Europe/London`) |

### Encrypted secrets (`wrangler secret put`)

| Secret | Required | Description |
| --- | --- | --- |
| `MCP_TOKEN` | Yes | Random Bearer token, at least 32 characters long |
| `ICLOUD_PW_ENC` | Yes (recommended) | Apple App-Specific Password encrypted with `scripts/encrypt-password.mjs` |
| `ICLOUD_APP_PASSWORD` | Alternative | Optional plaintext fallback if you choose not to use `ICLOUD_PW_ENC` |

## Deploy step by step

1. Edit `wrangler.toml` with your `ICLOUD_EMAIL`, optional `ICLOUD_FROM_NAME`, and `TIMEZONE`.
2. Authenticate Wrangler:

```bash
npx wrangler login
```

3. Deploy the Worker script:

```bash
npx wrangler deploy
```

4. Generate a 64-character hex bearer token and upload both secrets:

```bash
export MCP_TOKEN=$(openssl rand -hex 32)
export ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"

printf '%s' "$MCP_TOKEN" | npx wrangler secret put MCP_TOKEN
node scripts/encrypt-password.mjs | npx wrangler secret put ICLOUD_PW_ENC

unset ICLOUD_APP_PASSWORD
```

5. Verify the live endpoint:

```bash
curl -s -X POST https://icloud-mail-mcp.<subdomain>.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_folders","arguments":{}}}'
```

## Rotating `MCP_TOKEN` or your App-Specific Password

Because `ICLOUD_PW_ENC` is encrypted using a key derived from `MCP_TOKEN`:

* If you rotate **`MCP_TOKEN`**, you must re-run `scripts/encrypt-password.mjs` with the new `MCP_TOKEN` and upload both `MCP_TOKEN` and `ICLOUD_PW_ENC`.
* If you rotate **`ICLOUD_APP_PASSWORD`** at Apple Account, re-run `scripts/encrypt-password.mjs` with your existing `MCP_TOKEN` and upload the new `ICLOUD_PW_ENC`.

## Custom domain (optional)

If you prefer a custom domain instead of `*.workers.dev`, set `workers_dev = false` in `wrangler.toml` and attach a Custom Domain or Route in the Cloudflare dashboard or `wrangler.toml`.

## Troubleshooting

* **HTTP 401 Unauthorized:** Confirm `MCP_TOKEN` is at least 32 characters and the client sends `Authorization: Bearer <token>` with no extra whitespace.
* **IMAP login failed:** Verify your Apple App-Specific Password is valid (not revoked) and `ICLOUD_EMAIL` matches your Apple Account mail address. If you use a custom domain or alias with iCloud+, set `ICLOUD_IMAP_USER` to your primary iCloud username.
* **Decryption error:** Re-generate `ICLOUD_PW_ENC` with the exact same `MCP_TOKEN` currently stored in the Worker.
