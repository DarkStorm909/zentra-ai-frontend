// ZENTRA AI — runtime configuration.
// Override any value here without touching app code.
// NOTE: if you change API_URL, also update the `connect-src` entry of the
// Content-Security-Policy header in vercel.json, or the browser will block
// the request. See README.md → "Configuration".
window.ZENTRA_CONFIG = {
  // Backend chat endpoint (POST { message, history } → { reply }).
  API_URL: "https://zentra-ai-backend-izto.vercel.app/chat",

  // Abort a request that takes longer than this (milliseconds).
  REQUEST_TIMEOUT_MS: 30000,

  // Most recent messages included in each request payload (quota friendly).
  API_MAX_MESSAGES: 12,

  // Maximum characters the composer accepts.
  MAX_INPUT_CHARS: 4000,

  // Maximum number of conversations kept in browser storage.
  MAX_CONVERSATIONS: 50,

  // Automatic retries when the AI provider rate-limits the request (HTTP 429).
  // Free-tier Gemini limits are per-minute, so a short wait usually lands
  // past the rolling window — the user just sees the typing indicator.
  RATE_LIMIT_AUTO_RETRIES: 2,
  RATE_LIMIT_RETRY_DELAY_MS: 15000
};
