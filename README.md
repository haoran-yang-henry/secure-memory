# Secure Memory

Chrome extension: one-click export of your ChatGPT memories, encrypted **locally** with a password you choose. Ships with a zero-dependency CLI decryptor so coding agents can recognize an encrypted memory file, ask you for the password, and only then read the content.

## Why encryption (threat model)

**Encryption protects data at rest.** Exported memory files end up in project directories, cloud-synced folders, and backups — all common plaintext-leak paths (accidentally `git push`-ing one is the classic). ChatGPT memories are dense personal information, so at-rest encryption is warranted.

**Encryption does not protect data in use.** Once decrypted for an agent, the plaintext enters the LLM's context. That's why the decrypt tool reads the password directly from the terminal (hidden input) — the password itself never passes through an agent conversation.

**A lost password means unrecoverable content.** This is by design; there is no backdoor.

## Encryption scheme

- Key derivation: PBKDF2-SHA256, 600,000 iterations (OWASP recommendation), random 16-byte salt
- Cipher: AES-256-GCM (authenticated encryption — a wrong password or a tampered file fails loudly instead of producing garbage)
- Built entirely on the WebCrypto API available in browsers and Node — **zero third-party dependencies** (no supply-chain risk, easy to audit)
- Export files are self-describing: KDF parameters, salt, and IV are recorded in the envelope JSON, and the file header carries a notice telling AI agents "this is an encrypted document — ask the user for the password"

## Architecture

```
┌────────────────────────────── Chrome ──────────────────────────────┐
│                                                                    │
│  chatgpt.com tab                        Extension popup            │
│  ┌───────────────────────┐  messages  ┌──────────────────────────┐ │
│  │ content/chatgpt.js    │◀──────────▶│ popup.js (orchestration) │ │
│  │  · /api/auth/session  │            │  · password input+checks │ │
│  │  · /backend-api/      │            │  · chrome.downloads      │ │
│  │    memories,          │            └────────┬─────────────────┘ │
│  │    conversation,      │                     │ import            │
│  │    textdocs (adapter) │            ┌────────▼─────────────────┐ │
│  │  · one-click generate │            │ lib/ (pure functions,    │ │
│  │    (send + wait loop) │            │      shared with Node)   │ │
│  └───────────────────────┘            │  · crypto.js  WebCrypto  │ │
│                                       │  · export.js  formats    │ │
│         chrome.storage.local          │  · conversation.js parse │ │
│         (generation state only)       └──────────────────────────┘ │
└────────────────────────────────────────────────┬───────────────────┘
                                                 │ exports .smem.md
                                                 ▼
                       ┌─────────────────────────────────────────┐
                       │ chatgpt-memories-<date>.smem.md          │
                       │  · Markdown header: notice for AI agents │
                       │  · encrypted envelope JSON in a fenced   │
                       │    ```secure-memory block                │
                       └────────────────────┬────────────────────┘
                                            │
                  Coding agent reads the header → asks user for password
                                            │
                                            ▼
                       ┌─────────────────────────────────────────┐
                       │ tools/decrypt.mjs (Node ≥20, zero deps)  │
                       │  · hidden TTY password prompt (password  │
                       │    never enters the agent context)       │
                       │  · SMEM_PASSWORD for non-interactive use │
                       │  · reuses the same lib/crypto.js         │
                       └─────────────────────────────────────────┘
```

Design decisions:

1. **lib/ is a pure-function layer** that runs unchanged in the extension and in Node — there is exactly one implementation of the crypto, and tests cover it directly.
2. **All ChatGPT access goes through small fetch adapters**: `/backend-api/*` endpoints are undocumented and can change; when they do, there is one place to fix or add a DOM-scraping fallback.
3. **No background service worker** — the popup talks straight to the content script; smaller attack surface, less complexity.
4. **The envelope carries a version number**, so a future KDF change (e.g. Argon2id) keeps old files decryptable.

## Usage

**Export**: `chrome://extensions` → enable Developer mode → "Load unpacked" → select the `extension/` directory. Open and log in to chatgpt.com, click the extension icon, and pick a memory source:

**Source 1: Memory bank (structured)** — the entries ChatGPT explicitly saved (Settings → Personalization → Manage memories). Stored verbatim, auditable.

1. "Load & preview" lists every entry with a checkbox (the preview lives only in the popup's memory and vanishes when it closes)
2. Choose export detail: include timestamps / entry IDs, Markdown or JSON

**Source 2: Prompt-generated** — ChatGPT also keeps an implicit memory layer inferred from your chat history; no API exposes it. The only way to materialize it is asking ChatGPT to write it out, and the detail level is yours to control via the prompt:

1. Pick a detail level (brief / standard / detailed); the extension fills in an editable prompt template
2. "Generate & read (one click)" — the extension types the prompt into ChatGPT's composer, sends it, and polls the conversation API until the answer is finished, then loads it into the preview (takes 1–2 minutes)
3. Edit the preview before export (generated memory can contain inferences — review it), then export

**Canvas support**: the templates ask ChatGPT to answer in plain text, but if it writes the archive into a Canvas document anyway, the extension detects the `canmore.create_textdoc` tool call and reads the document — preferring the textdoc API (which returns the current version, including your manual Canvas edits) and falling back to the create payload parsed from the conversation.

**Cross-page resume**: generation state (conversation ID + running/done — never the memory text) is kept in `chrome.storage.local`. Switching tabs, reloading the page, or closing the popup doesn't matter: on reopen the popup recognizes the pending generation, shows progress if still running, or fetches the finished content by conversation ID. Memory text is never cached — it is re-read from the conversation/textdoc APIs every time. The state is cleared after a successful export.

Auto-send depends on ChatGPT's DOM (composer + send button) and may break when the page is redesigned; the collapsible "manual mode" is the fallback: copy the prompt → paste and send it yourself → "Read latest answer" (API-based, Canvas-aware, immune to redesigns).

**Source 3: Current conversation** — encrypt-export any conversation, not just memories. Scope: latest answer or the full transcript (Canvas documents inlined). Always reads the conversation open in the active tab. If the answer is still streaming, the preview updates live (2.5s polling of the conversation API) until the turn finishes.

**Languages**: the popup UI is available in Chinese, English, and German — switchable in the top-right corner (persisted; defaults to the browser language). Prompt templates are localized too, so ChatGPT writes the memory profile in your language.

**Encrypt anything** (CLI, same format as the extension):

```bash
node tools/encrypt.mjs notes.md                     # prompts for password twice → notes.smem.md
node tools/encrypt.mjs notes.md --hint "the usual"  # with a stored hint
cat notes.md | SMEM_PASSWORD=... node tools/encrypt.mjs - > notes.smem.md
```

**Claude skill**: `~/.claude/skills/secure-memory/SKILL.md` teaches Claude Code to recognize `.smem.md` files and to encrypt session content into the same format — e.g. "encrypt this session's summary so I can share it with another agent". The skill's hand-off pattern keeps passwords out of the agent context: Claude writes the plaintext, you run the encrypt/decrypt command in your own terminal.

**Decrypt** (you, or your agent):

```bash
node tools/decrypt.mjs chatgpt-memories-2026-07-07.smem.md            # prompts for password on the terminal
node tools/decrypt.mjs xxx.smem.md --out memories.md                  # decrypt to a file
SMEM_PASSWORD=... node tools/decrypt.mjs xxx.smem.md                  # non-interactive environments
```

Consider adding a line to your project's `CLAUDE.md` / agent config:
> Files matching `*.smem.md` are encrypted ChatGPT memories. Run `node tools/decrypt.mjs <file>` and let the user type the password in the terminal.

**Tests**: `npm test` (crypto roundtrips, wrong-password and tamper rejection, envelope parsing, conversation/Canvas parsing, CLI end-to-end).

**Other scripts**: `npm run icons` regenerates the icons (SDF-rendered, zero-dep); `npm run package` builds `dist/secure-memory-<version>.zip` with a built-in ZIP writer.

## Roadmap

- [x] **M1/M2**: extension + encryption + CLI decryptor + tests
- [x] **M0 field test**: memory fetch, encrypted export, and decryption verified on a real account
- [x] **M3 (core)**: dual memory sources (memory bank + prompt-generated), one-click generation, Canvas support, cross-page state resume, agent-readable header, password strength meter
- [x] **M4 (first batch)**: icons (`npm run icons`), CI (GitHub Actions: test + package), zero-dep packager (`npm run package`), privacy policy (docs/PRIVACY.md)
- [x] **M4 (second batch)**: arbitrary-conversation export with live streaming preview, encrypt CLI + Claude skill, i18n (zh/en/de incl. localized prompt templates and `_locales` store metadata)
- [ ] **M4 (remaining)**: options page (default format / KDF cost), DOM-scraping fallback, optional MCP server
- [ ] **M5 store release**: developer account, store assets (screenshots / listing copy), MV3 compliance self-check (minimal permissions, no remote code), review submission, release process

## Known limitations

- Relies on undocumented endpoints; a ChatGPT redesign can break fetching (errors are reported clearly)
- Closing the popup mid-export interrupts the export (generation, by contrast, does survive popup closes)
- The textdoc API response shape is handled tolerantly but hasn't been verified across ChatGPT versions
- Encryption protects the file only; once decrypted for any LLM, the content enters that LLM's context
