"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const Lib = require("../lib.js");

// ---------- escapeHtml / sanitizeUrl ----------

test("escapeHtml neutralizes HTML metacharacters", () => {
  assert.equal(
    Lib.escapeHtml(`<script>alert("x")</script> & 'y'`),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"
  );
  assert.equal(Lib.escapeHtml(null), "");
});

test("sanitizeUrl allows only http(s)", () => {
  assert.equal(Lib.sanitizeUrl("https://example.com/a?b=1&c=2"), "https://example.com/a?b=1&c=2");
  assert.equal(Lib.sanitizeUrl("javascript:alert(1)"), null);
  assert.equal(Lib.sanitizeUrl("data:text/html,<script>"), null);
  assert.equal(Lib.sanitizeUrl("  http://ok.example  "), "http://ok.example");
});

// ---------- renderMarkdown ----------

test("renderMarkdown formats bold, italic and code", () => {
  const html = Lib.renderMarkdown("Hello **world** and *you* with `code`.");
  assert.match(html, /<strong>world<\/strong>/);
  assert.match(html, /<em>you<\/em>/);
  assert.match(html, /<code>code<\/code>/);
});

test("renderMarkdown escapes raw HTML (XSS safe)", () => {
  const evil = `<img src=x onerror="alert(1)"><script>alert("hi")</script>`;
  const html = Lib.renderMarkdown(evil);
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script"));
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;script/);
});

test("renderMarkdown escapes attribute-injection attempts inside link text", () => {
  const html = Lib.renderMarkdown('[x" onmouseover="alert(1)](https://ok.example)');
  // The payload must end up as escaped text, never as a real attribute.
  assert.ok(!html.includes('onmouseover="'));
  assert.match(html, /onmouseover=&quot;/);
  assert.match(html, /href="https:\/\/ok\.example"/);
});

test("renderMarkdown refuses unsafe link protocols", () => {
  const html = Lib.renderMarkdown("[click](javascript:alert(1))");
  // No anchor may be produced at all — the payload stays plain escaped text.
  assert.ok(!html.includes("<a "));
  assert.ok(!html.includes("href="));
  assert.match(html, /javascript:alert\(1\)/); // visible as text only
});

test("renderMarkdown renders code fences without interpreting markup inside", () => {
  const html = Lib.renderMarkdown("```js\nconst a = '<b>';\n```");
  assert.match(html, /<pre><code>/);
  assert.ok(!html.includes("<b>"));
  assert.match(html, /&lt;b&gt;/);
});

test("renderMarkdown handles lists, headings and line breaks", () => {
  const html = Lib.renderMarkdown("# Title\n- one\n- two\n\n1. first\n2. second\nline1\nline2");
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /line1<br>line2/);
});

test("renderMarkdown output never contains an unescaped angle bracket from input", () => {
  const html = Lib.renderMarkdown("a < b > c & d");
  assert.ok(!html.includes("< b"));
  assert.ok(!html.includes("> c"));
  assert.match(html, /a &lt; b &gt; c &amp; d/);
});

// ---------- trimHistory / toApiHistory ----------

test("trimHistory keeps only the last N messages", () => {
  const msgs = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "m" + i
  }));
  const trimmed = Lib.trimHistory(msgs, 12);
  assert.equal(trimmed.length, 12);
  assert.equal(trimmed[0].content, "m8");
});

test("trimHistory never starts context with an assistant turn", () => {
  const msgs = [
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" }
  ];
  const trimmed = Lib.trimHistory(msgs, 3);
  assert.equal(trimmed[0].role, "user");
  assert.equal(trimmed[0].content, "u2");
});

test("trimHistory handles bad input", () => {
  assert.deepEqual(Lib.trimHistory(null, 5), []);
  assert.deepEqual(Lib.trimHistory("nope", 5), []);
});

test("toApiHistory strips everything but role and content", () => {
  const out = Lib.toApiHistory(
    [
      { role: "user", content: "hi", ts: 123 },
      { role: "assistant", content: "hello", ts: 456 }
    ],
    12
  );
  assert.deepEqual(out, [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" }
  ]);
});

// ---------- deriveTitle ----------

test("deriveTitle uses the first user message", () => {
  assert.equal(
    Lib.deriveTitle([
      { role: "assistant", content: "ignored" },
      { role: "user", content: "  Teach me   Rust  " }
    ]),
    "Teach me Rust"
  );
});

test("deriveTitle truncates long titles with an ellipsis", () => {
  const long = "x".repeat(100);
  const title = Lib.deriveTitle([{ role: "user", content: long }], 34);
  assert.equal(title.length, 34);
  assert.ok(title.endsWith("…"));
});

test("deriveTitle falls back to New chat", () => {
  assert.equal(Lib.deriveTitle([]), "New chat");
  assert.equal(Lib.deriveTitle(null), "New chat");
});

// ---------- storage sanitization ----------

test("sanitizeMessages drops invalid entries and caps length", () => {
  const out = Lib.sanitizeMessages(
    [
      { role: "user", content: "ok" },
      { role: "system", content: "evil" },
      { role: "assistant", content: "" },
      { role: "assistant", content: 42 },
      null,
      { role: "user", content: "y".repeat(50), ts: "not-a-number" }
    ],
    400,
    10
  );
  assert.equal(out.length, 2);
  assert.equal(out[0].content, "ok");
  assert.equal(out[1].content, "yyyyyyyyyy");
  assert.equal(out[1].ts, undefined);
});

test("sanitizeStoredState accepts a valid payload and fixes a bad currentId", () => {
  const state = Lib.sanitizeStoredState({
    currentId: "missing",
    conversations: [
      {
        id: "a",
        title: "Chat A",
        createdAt: 1,
        updatedAt: 2,
        messages: [{ role: "user", content: "hi", ts: 3 }]
      },
      {
        id: "b",
        title: "Chat B",
        createdAt: 1,
        updatedAt: 10,
        messages: [{ role: "user", content: "yo", ts: 11 }]
      }
    ]
  });
  assert.ok(state);
  assert.equal(state.currentId, "b"); // most recently updated
  assert.equal(state.conversations.length, 2);
});

test("sanitizeStoredState rejects garbage", () => {
  assert.equal(Lib.sanitizeStoredState(null), null);
  assert.equal(Lib.sanitizeStoredState({}), null);
  assert.equal(Lib.sanitizeStoredState({ conversations: [] }), null);
  assert.equal(Lib.sanitizeStoredState({ conversations: [{ nope: true }] }), null);
  assert.equal(Lib.sanitizeStoredState("[]"), null);
});

test("sanitizeStoredState caps the number of conversations", () => {
  const conversations = Array.from({ length: 10 }, (_, i) => ({
    id: "c" + i,
    title: "t" + i,
    createdAt: i,
    updatedAt: i,
    messages: [{ role: "user", content: "m" + i }]
  }));
  const state = Lib.sanitizeStoredState({ currentId: "c9", conversations }, { maxConversations: 3 });
  assert.equal(state.conversations.length, 3);
  assert.ok(state.conversations.some((c) => c.id === "c9"));
});

test("migrateLegacyChat converts the v1 single-chat shape", () => {
  const migrated = Lib.migrateLegacyChat({
    history: [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" }
    ],
    updatedAt: 1700000000000
  });
  assert.ok(migrated);
  assert.equal(migrated.conversations.length, 1);
  assert.equal(migrated.currentId, migrated.conversations[0].id);
  assert.equal(migrated.conversations[0].title, "old question");
  assert.equal(migrated.conversations[0].messages.length, 2);
});

test("migrateLegacyChat returns null for invalid input", () => {
  assert.equal(Lib.migrateLegacyChat(null), null);
  assert.equal(Lib.migrateLegacyChat({ history: [] }), null);
  assert.equal(Lib.migrateLegacyChat({ history: "bad" }), null);
});

// ---------- error descriptions ----------

test("describeHttpError maps statuses to friendly messages", () => {
  assert.equal(Lib.describeHttpError(429).kind, "rate_limit");
  assert.match(Lib.describeHttpError(429).message, /rate-limited/i);
  assert.equal(Lib.describeHttpError(500).kind, "server");
  assert.equal(Lib.describeHttpError(404).kind, "endpoint");
  assert.match(Lib.describeHttpError(404).message, /config\.js/);
  assert.equal(Lib.describeHttpError(401).kind, "auth");
  assert.equal(Lib.describeHttpError(418).kind, "request");
});

test("describeNetworkError distinguishes offline", () => {
  assert.equal(Lib.describeNetworkError(true).kind, "offline");
  assert.equal(Lib.describeNetworkError(false).kind, "network");
  assert.equal(Lib.describeTimeout().kind, "timeout");
  assert.equal(Lib.describeStopped().kind, "stopped");
});

// ---------- formatting ----------

test("formatRelative produces sensible buckets", () => {
  const now = 1_700_000_000_000;
  assert.equal(Lib.formatRelative(now - 10_000, now), "now");
  assert.equal(Lib.formatRelative(now - 5 * 60_000, now), "5m");
  assert.equal(Lib.formatRelative(now - 3 * 3_600_000, now), "3h");
  assert.equal(Lib.formatRelative(now - 2 * 86_400_000, now), "2d");
  const old = Lib.formatRelative(now - 30 * 86_400_000, now);
  assert.match(old, /Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec/);
});

test("formatSpeed formats milliseconds and seconds", () => {
  assert.equal(Lib.formatSpeed(340), "340ms");
  assert.equal(Lib.formatSpeed(1500), "1.5s");
  assert.equal(Lib.formatSpeed(NaN), "");
});

test("conversationToMarkdown exports a readable transcript", () => {
  const md = Lib.conversationToMarkdown({
    title: "My Chat",
    messages: [
      { role: "user", content: "Q1" },
      { role: "assistant", content: "A1" }
    ]
  });
  assert.match(md, /^# My Chat/);
  assert.match(md, /\*\*You:\*\* Q1/);
  assert.match(md, /\*\*ZENTRA:\*\* A1/);
});

test("describeHttpError prefers the backend's detail message", () => {
  assert.equal(Lib.describeHttpError(502, "Gemini quota exceeded").message, "Gemini quota exceeded");
  assert.equal(Lib.describeHttpError(429, "  Slow down  ").message, "Slow down");
  assert.equal(Lib.describeHttpError(503, "AI service is not configured yet.").kind, "unavailable");
  // FastAPI validation errors use an array detail — fall back to generated copy.
  assert.match(Lib.describeHttpError(422, ["field too long"]).message, /HTTP 422/);
  // Empty or non-string detail is ignored.
  assert.match(Lib.describeHttpError(502, "   ").message, /HTTP 502/);
  // Long detail is capped.
  const long = Lib.describeHttpError(502, "x".repeat(1000)).message;
  assert.equal(long.length, 300);
});

test("502 fallback copy points at overload or quota", () => {
  assert.match(Lib.describeHttpError(502).message, /overloaded or out of quota/);
  assert.match(Lib.describeHttpError(500).message, /HTTP 500/);
  assert.equal(Lib.describeHttpError(502).kind, "server");
});
