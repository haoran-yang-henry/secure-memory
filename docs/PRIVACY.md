# Privacy Policy

**Secure Memory — ChatGPT Memory Export**

Last updated: 2026-07-07

**Everything stays local.** This extension has no server of its own, collects no telemetry, and sends no analytics. Your memory data flows in exactly two places:

1. **chatgpt.com** — the extension uses your existing logged-in ChatGPT session to call ChatGPT's own APIs for your memories and conversations. These requests are identical in origin to your normal actions on the ChatGPT page; no third party is involved.
2. **Your computer** — fetched content is previewed in the popup's memory only, and saved as a local download after your confirmation (optionally encrypted with your password: AES-256-GCM, key derived via PBKDF2-SHA256). Previews are never written to disk or browser storage; extension storage (`chrome.storage.local`) holds only generation-task state (a conversation ID and a running/done flag), never memory content.

## Permissions

| Permission | Why it is needed |
|---|---|
| Host access to `chatgpt.com` | Reading your own memories and conversations |
| `downloads` | Saving export files to your Downloads folder |
| `scripting` | Injecting the content script into ChatGPT tabs that were already open before the extension was installed |
| `storage` | Persisting generation-task state (never memory content) |

## Encryption & recovery

Encryption happens locally via the WebCrypto API; your password is never stored or transmitted. A lost password means the encrypted file cannot be recovered — there is no backdoor.

## Contact

Open an issue on the project repository for any privacy question.
