#!/usr/bin/env node
/**
 * Encrypt an Apple App-Specific Password into ICLOUD_PW_ENC for Cloudflare Workers.
 *
 * The ciphertext is AES-256-GCM using a key derived from MCP_TOKEN via HKDF-SHA256
 * (salt: "mail-mcp", info: "icloud-pw"). If you rotate MCP_TOKEN, re-run this script
 * and update ICLOUD_PW_ENC as well.
 *
 * Usage:
 *   MCP_TOKEN="<your-token>" ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx" \
 *     node scripts/encrypt-password.mjs
 *
 * Pipe directly to Wrangler:
 *   MCP_TOKEN="<your-token>" ICLOUD_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx" \
 *     node scripts/encrypt-password.mjs | npx wrangler secret put ICLOUD_PW_ENC
 */

const token = process.env.MCP_TOKEN || "";
const appPassword = process.env.ICLOUD_APP_PASSWORD || "";

if (token.length < 32) {
  console.error("Error: MCP_TOKEN must be set and at least 32 characters long.");
  process.exit(1);
}

if (!appPassword) {
  console.error("Error: ICLOUD_APP_PASSWORD must be set.");
  process.exit(1);
}

const enc = new TextEncoder();
const baseKey = await crypto.subtle.importKey("raw", enc.encode(token), "HKDF", false, ["deriveKey"]);
const aesKey = await crypto.subtle.deriveKey(
  { name: "HKDF", hash: "SHA-256", salt: enc.encode("mail-mcp"), info: enc.encode("icloud-pw") },
  baseKey,
  { name: "AES-GCM", length: 256 },
  false,
  ["encrypt"],
);

const iv = crypto.getRandomValues(new Uint8Array(12));
const ciphertext = new Uint8Array(
  await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(appPassword)),
);

const out = new Uint8Array(iv.length + ciphertext.length);
out.set(iv, 0);
out.set(ciphertext, iv.length);

process.stdout.write(Buffer.from(out).toString("base64"));
