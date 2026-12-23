# Tool Reference

iCloud Mail MCP exposes 9 tools over Streamable HTTP (`POST /mcp`). Both the Cloudflare Worker and the Python server implement the same tool names, parameters, and response shapes.

---

## Read-only tools

All read tools use IMAP `BODY.PEEK` and never mark messages as read.

### `list_folders`

List all mail folders in the iCloud Mail account.

* **Parameters:** none
* **Returns:** array of folder objects:
  * `name` (string): decoded UTF-8 folder name
  * `raw` (string): raw IMAP modified UTF-7 name
  * `flags` (string[]): IMAP folder flags (for example `\Inbox`, `\Sent`, `\Drafts`, `\Junk`, `\Trash`)

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "list_folders",
    "arguments": {}
  }
}
```

---

### `search_messages`

Search messages across one or more folders. Returns matches newest first.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | string | `null` | Full-text search across headers and body |
| `from_addr` | string | `null` | Substring match on the `From` header |
| `to_addr` | string | `null` | Substring match on the `To` header |
| `subject` | string | `null` | Substring match on the `Subject` header |
| `since` | string | `null` | Inclusive start date in `YYYY-MM-DD` format |
| `before` | string | `null` | Exclusive end date in `YYYY-MM-DD` format |
| `folders` | string[] | `null` | Specific folder names to search; defaults to all folders except Junk and Deleted Messages |
| `limit` | integer | `50` | Maximum number of messages to return |
| `include_junk_and_deleted` | boolean | `false` | Include Junk and Deleted Messages when `folders` is omitted |

* **Returns:** `{ count, messages, errors? }` where each message includes `uid`, `folder`, `date`, `from`, `to`, `subject`, and `snippet`.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "search_messages",
    "arguments": {
      "query": "invoice",
      "since": "2026-01-01",
      "limit": 20
    }
  }
}
```

---

### `get_message`

Fetch a single message by folder and IMAP UID.

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `folder` | string | Yes | - | Folder name (`name` or `raw` from `list_folders`) |
| `uid` | integer | Yes | - | IMAP UID of the message |
| `max_chars` | integer | No | `20000` | Maximum character length of the returned plain text body |

* **Returns:** headers (`from`, `to`, `cc`, `subject`, `date`, `message_id`, `in_reply_to`, `references`), plain-text body (HTML converted to readable text when needed), extracted `http(s)` `links`, and `attachments` metadata (`filename`, `content_type`, `size`).

---

### `get_thread`

Reconstruct the conversation containing a message across `INBOX`, `Sent Messages`, and the given folder, sorted oldest first.

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `folder` | string | Yes | - | Folder containing the seed message |
| `uid` | integer | Yes | - | IMAP UID of the seed message |
| `max_chars_per_message` | integer | No | `4000` | Maximum body characters per message in the thread |
| `include_subject_matches` | boolean | No | `false` | Always include normalized-subject matches in addition to header-linked messages |

* **Returns:** `{ count, subject_fallback_used, messages }`. Links via `Message-ID`, `In-Reply-To`, and `References`, and falls back to normalized subject matching when no headers link.

---

## Write tools

### `create_draft`

Save a plain-text draft to the iCloud `Drafts` folder. Sends nothing.

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `to` | string | Yes | - | Comma-separated recipient list |
| `subject` | string | Yes | - | Subject line (may be empty for a reply to auto-prefix `Re:`) |
| `body` | string | Yes | - | Plain-text body |
| `cc` | string | No | `null` | Optional CC recipient list |
| `in_reply_to_folder` | string | No | `null` | Folder of the message being replied to (sets `In-Reply-To` and `References`) |
| `in_reply_to_uid` | integer | No | `null` | UID of the message being replied to |
| `attachments` | Attachment[] | No | `null` | Optional list of `{ filename, content_base64, content_type? }`, up to 20 MB decoded total |

* **Returns:** `{ status: "draft_saved", folder, uid, message_id, subject, to, cc, attachments }`.

---

### `move_message`

Move one message by folder and IMAP UID into another folder. Uses `UID MOVE` when the server supports it, otherwise `UID COPY` followed by `\Deleted` + `UID EXPUNGE` of that UID only.

* Folder names may be readable names, raw IMAP names, or the aliases `inbox`, `archive`, `junk`, `trash`, `sent`, `drafts`.
* Keeps the message's flags, including read/unread state. Moving to `Deleted Messages` is not a permanent delete.
* Refuses without changing anything if the UID is not in `folder`, if both folders are the same, if `to_folder` cannot hold messages, or if the server supports neither `MOVE` nor `UIDPLUS`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `folder` | string | Yes | Folder the message is in now |
| `uid` | integer | Yes | IMAP UID of the message in that folder |
| `to_folder` | string | Yes | Destination folder |

* **Returns:** `{ status: "moved", from_folder, uid, to_folder, new_uid, method }`. `new_uid` is the message's UID in `to_folder`, or `null` if the server did not report it. Use it with `get_message` to read the moved message.

---

### `delete_draft`

Permanently delete one message from the `Drafts` folder by UID (`\Deleted` flag + `UID EXPUNGE` of that UID only). Refuses any UID that is not in `Drafts` and cannot modify any other folder.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `uid` | integer | Yes | IMAP UID of the draft inside `Drafts` |

* **Returns:** `{ status, folder, uid, method }`.

---

### `send_message`

Send an email via `smtp.mail.me.com:587` (STARTTLS) and append a copy to `Sent Messages`. Only call this after the user has explicitly approved the exact recipients, subject, body, and attachments; otherwise use `create_draft`.

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `to` | string | Yes | - | Comma-separated recipient list |
| `subject` | string | Yes | - | Subject line |
| `body` | string | Yes | - | Plain-text body |
| `cc` | string | No | `null` | Optional CC recipient list |
| `in_reply_to_folder` | string | No | `null` | Folder of the message being replied to |
| `in_reply_to_uid` | integer | No | `null` | UID of the message being replied to |
| `attachments` | Attachment[] | No | `null` | Optional list of `{ filename, content_base64, content_type? }`, up to 20 MB decoded total |

* **Returns:** `{ status: "sent", message_id, subject, to, cc, refused, sent_copy_uid, attachments }`.

---

### `send_draft`

Send an existing draft from the `Drafts` folder by IMAP UID exactly as stored (preserving subject, body, headers, and every attachment byte-for-byte) via `smtp.mail.me.com:587` (STARTTLS) to the recipients in its `To`, `Cc`, and `Bcc` headers, then append a copy to `Sent Messages`.

* Only call this after the user has explicitly approved sending that exact draft.
* Refuses any UID that is not in `Drafts` and cannot read or send messages from any other folder.
* Refuses to send twice if `Sent Messages` already contains a message with the same `Message-ID`.
* Fails without sending if SMTP refuses any recipient.
* Does not automatically delete the draft; reports `draft_remains`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `uid` | integer | Yes | IMAP UID of the saved draft inside `Drafts` |

* **Returns:** `{ status: "sent", draft_folder, draft_uid, draft_remains, message_id, subject, to, cc, bcc, recipients, refused, sent_copy_uid, attachments, bytes_sent }`.
