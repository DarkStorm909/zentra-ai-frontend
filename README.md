# ZENTRA AI — Frontend

**Think Beyond the Ordinary.** ZENTRA AI is a polished, dependency-free chat frontend for an AI
backend. It is a static site (plain HTML/CSS/JS — no build step) that stores conversations in the
browser and talks to a single chat endpoint.

**Live demo:** https://zentra-ai-frontend.vercel.app

---

## Features

**Chat**
- Multi-conversation history in the sidebar — auto-titled from your first message, with relative
  timestamps, per-chat delete, and full-text search across chats
- Markdown rendering in assistant replies (bold, italic, code, code fences, lists, headings,
  links) — all HTML is escaped first, so model output can never inject markup or scripts
- **Copy** any message, **Regenerate** the last reply, and **Retry** a failed request
- **Stop** a response while it is in flight; requests time out automatically (30 s default)
  instead of hanging forever
- Export the current conversation as a Markdown file
- Unsent drafts survive a page reload

**Reliability & quota-friendliness**
- Requests carry only the last N messages (default 12) as context — payloads stay small
- Distinct, actionable error messages for rate limits (HTTP 429), server errors, offline state,
  timeouts, and bad endpoints — no more "check your connection" for every failure
- A failed user turn is kept in the conversation, so the next request still has the context of
  what you said (nothing silently disappears)
- **Automatic retry on rate limits** — free-tier AI quotas are per-minute; a 429 is retried
  automatically (typing indicator stays up, Stop still works) instead of surfacing an error
- Conversations persist in `localStorage`, with automatic migration from the pre-2.0 single-chat
  format, payload validation, and storage-quota error handling

**Polish**
- Responsive layout with an accessible mobile sidebar (`aria-expanded`, Escape to close,
  hidden when closed so keyboard users can't tab into it)
- Character counter as you approach the input limit, response-time badge on each reply
- Offline/online detection, favicon, Open Graph tags, and a strict Content-Security-Policy

---

## Project structure

```
index.html            Markup (no inline styles or scripts — required by the CSP)
styles.css            All styling
config.js             Runtime settings (API URL, timeouts, limits)
lib.js                Pure logic: markdown, sanitization, history trimming, errors
app.js                DOM wiring, state, storage, API calls
vercel.json           Security headers (incl. Content-Security-Policy)
tests/                Unit tests (lib.js) + jsdom integration tests (full app)
```

## Quick start

No build step and no install are needed to run the site:

```bash
# option 1 — any static file server
python3 -m http.server 8080
# option 2
npx serve .
```

Then open http://localhost:8080. (Opening `index.html` directly via `file://` also works.)

To run the tests (Node 18+; `jsdom` is the only dev dependency):

```bash
npm install
npm test
```

---

## Configuration

All runtime settings live in [`config.js`](config.js):

| Key | Default | Purpose |
| --- | --- | --- |
| `API_URL` | `https://zentra-ai-backend-izto.vercel.app/chat` | Backend chat endpoint |
| `REQUEST_TIMEOUT_MS` | `30000` | Abort a request that takes longer than this |
| `API_MAX_MESSAGES` | `12` | Most recent messages sent as context per request |
| `MAX_INPUT_CHARS` | `4000` | Composer input limit (also enforced by `maxlength`) |
| `MAX_CONVERSATIONS` | `50` | Conversations kept in browser storage |
| `RATE_LIMIT_AUTO_RETRIES` | `2` | Automatic retries after HTTP 429 before showing an error |
| `RATE_LIMIT_RETRY_DELAY_MS` | `15000` | Pause between rate-limit retries (per-minute quotas usually roll over by then) |

> ⚠️ **If you change `API_URL`**, also update the `connect-src` entry of the
> `Content-Security-Policy` header in [`vercel.json`](vercel.json) — the browser will otherwise
> block requests to the new origin. The backend must also allow the frontend origin in its CORS
> configuration.

## Backend API contract

The frontend sends `POST` with `Content-Type: application/json`:

```json
{
  "message": "your latest message",
  "history": [
    { "role": "user", "content": "an earlier message" },
    { "role": "assistant", "content": "an earlier reply" }
  ]
}
```

- `history` contains only prior turns (never the current `message`), trimmed to the last
  `API_MAX_MESSAGES` messages, and always starts with a `user` turn when non-empty.
- The response must be JSON with a non-empty string in `reply`:

```json
{ "reply": "the model's answer (markdown allowed)" }
```

Any other status code maps to a friendly error message in the UI (429 → rate-limit hint,
5xx → server problem, 404 → "check API_URL", …). When the error body contains a human-readable
`{"detail": "…"}` string, the frontend shows that message directly — so the backend can explain
the real cause (quota, configuration, upstream failure) instead of a bare status code.

## Chat storage & privacy

Everything stays in your browser — nothing is stored server-side by the frontend.

| Key | Contents |
| --- | --- |
| `zentra_conversations_v1` | All conversations, current chat id, timestamps |
| `zentra_draft_v1` | Unsent composer draft |
| `zentra_current_chat_v1` | *(legacy)* pre-2.0 single chat — migrated automatically on first load, then removed |

Stored messages are validated on load: unknown roles, non-string content, oversized payloads and
bogus conversation objects are dropped, and each message's raw text is rendered with `textContent`
or escaped markdown — stored data can never execute code.

## Keyboard & UI tips

- **Enter** sends · **Shift+Enter** inserts a newline (IME composition is respected)
- **Esc** closes the mobile sidebar
- Hover a message for Copy / Regenerate actions; hover a sidebar row for delete
- Use **Export** in the sidebar to download the current chat as Markdown

## Testing

```bash
npm test
```

- `tests/lib.test.js` — unit tests for the pure logic (markdown/XSS safety, history trimming,
  storage sanitization, error mapping).
- `tests/app.integration.test.js` — boots the real `index.html` + scripts in jsdom with a stubbed
  `fetch`, and asserts on the DOM: send/reply flow, 429 + retry, timeout, stop button, restore,
  legacy migration, search, new/delete conversation, drafts, and more.

## Deployment

The repo deploys as a static site on [Vercel](https://vercel.com) (no build command, output =
repository root). [`vercel.json`](vercel.json) adds security headers:

- `Content-Security-Policy` — scripts/styles only from this site, fonts from Google Fonts,
  `connect-src` limited to the backend origin, no framing, no plugins
- `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS

To deploy your own copy: fork the repo, import it in Vercel, set the backend URL in `config.js`
**and** `vercel.json` (`connect-src`), and make sure the backend allows your domain in CORS.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| "rate-limited right now" toast | Backend quota (429) | Wait before retrying; raise your backend quota |
| "The AI service had a problem" (502) | Backend couldn't get a reply from the AI provider (quota, key, or upstream error) | Check backend logs, `GEMINI_API_KEY`, and provider quota; backend should return the real status + `detail` |
| "took too long to respond" | Slow backend (> `REQUEST_TIMEOUT_MS`) | Check backend health; raise the timeout in `config.js` |
| "Chat endpoint not found" (404) | Wrong `API_URL` | Fix `config.js` (+ `connect-src` in `vercel.json`) |
| "refused the request (unauthorized)" | Backend rejecting requests | Check backend auth/CORS config |
| Request blocked in console mentioning CSP | `API_URL` changed without updating `vercel.json` | Add the new origin to `connect-src` |
| "Couldn't save chat history" | Browser storage full/quota | Clear old chats (sidebar → Clear all) |

## Roadmap ideas

- Optional light/dark theme toggle
- Sync conversations across devices (needs a backend)
- Folder/pin organization for long chat lists
- Streaming (SSE) responses for faster first-token feedback

## License

No license has been chosen yet — all rights reserved by default. Add a `LICENSE` file if you
want to publish this for reuse.
