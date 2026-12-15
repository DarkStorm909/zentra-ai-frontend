"use strict";
// Integration tests: load index.html + config.js + lib.js + app.js in jsdom,
// stub fetch/localStorage side effects, and assert on the real DOM.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");

function createApp(opts) {
  const options = opts || {};
  const dom = new JSDOM(read("index.html"), {
    url: "https://zentra.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  const { window } = dom;

  // --- environment stubs ---
  window.Element.prototype.scrollIntoView = function () {};
  window.confirm = () => options.confirmResult !== false;
  window.URL.createObjectURL = () => "blob:fake-url";
  window.URL.revokeObjectURL = () => {};

  const fetchCalls = [];
  window.fetch = (url, init) => {
    const call = {
      url,
      body: init && init.body ? JSON.parse(init.body) : null,
      init
    };
    fetchCalls.push(call);
    if (options.fetch) return options.fetch(call, init);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ reply: "Default reply" })
    });
  };

  if (options.storage) {
    for (const [key, value] of Object.entries(options.storage)) {
      window.localStorage.setItem(key, value);
    }
  }

  // --- boot the app exactly like the browser would ---
  if (options.config) {
    window.eval("window.ZENTRA_CONFIG = " + JSON.stringify(options.config));
  }
  window.eval(read("config.js"));
  if (options.config) {
    window.eval("Object.assign(window.ZENTRA_CONFIG, " + JSON.stringify(options.config) + ")");
  }
  window.eval(read("lib.js"));
  window.eval(read("app.js"));

  return {
    window,
    doc: window.document,
    fetchCalls,
    el: (id) => window.document.getElementById(id),
    qsa: (sel) => Array.from(window.document.querySelectorAll(sel)),
    storage: (key) => window.localStorage.getItem(key)
  };
}

async function waitFor(fn, message, timeout) {
  const limit = timeout || 2500;
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = fn();
    } catch (_) {
      value = null;
    }
    if (value) return value;
    if (Date.now() - start > limit) {
      throw new Error("Timed out waiting for: " + (message || "condition"));
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Wait until a request has fully settled: the typing indicator is gone and at
// least `minRows` messages exist. This also guarantees `state.busy` is false
// (the indicator is removed in the same synchronous block as the final state
// update), so it is safe to interact with the app afterwards.
async function waitForTurn(app, minRows) {
  const min = minRows || 2;
  await waitFor(
    () =>
      app.qsa(".message").length >= min &&
      !app.el("messages").querySelector(".typing"),
    "assistant turn to finish"
  );
  return app.qsa(".message");
}

function submit(app, text) {
  if (text != null) {
    app.el("message").value = text;
    app.el("message").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  }
  app.el("form").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
}

const rowText = (row) => Array.from(row.querySelectorAll(".bubble")).map((b) => b.textContent).join("");

// ---------- tests ----------

test("fresh load shows the welcome screen and an empty history", () => {
  const app = createApp();
  assert.equal(app.el("welcome").style.display, "block");
  assert.equal(app.el("messages").style.display, "none");
  const items = app.qsa(".history-item");
  assert.equal(items.length, 1);
  assert.equal(items[0].textContent, "New chat");
  assert.equal(items[0].classList.contains("active"), true);
});

test("sending a message renders both bubbles, calls the API and persists", async () => {
  const app = createApp();
  submit(app, "Hello there");

  await waitForTurn(app, 2);
  const [userRow, botRow] = app.qsa(".message");
  assert.ok(userRow.classList.contains("user"));
  assert.ok(botRow.classList.contains("bot"));
  assert.equal(rowText(userRow), "Hello there");
  assert.equal(rowText(botRow), "Default reply");

  assert.equal(app.fetchCalls.length, 1);
  assert.equal(app.fetchCalls[0].url, "https://zentra-ai-backend-izto.vercel.app/chat");
  assert.equal(app.fetchCalls[0].body.message, "Hello there");
  assert.deepEqual(app.fetchCalls[0].body.history, []);

  const stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations[0].title, "Hello there");
  assert.equal(stored.conversations[0].messages.length, 2);
  assert.equal(app.el("message").value, "");
  assert.equal(app.el("welcome").style.display, "none");
});

test("assistant replies are rendered as markdown, user messages as plain text", async () => {
  const app = createApp({
    fetch: () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ reply: "**bold** and `code`\n\n- item one\n- item two" })
      })
  });
  submit(app, "format this");
  await waitForTurn(app, 2);

  const botBubble = app.qsa(".message")[1].querySelector(".bubble");
  assert.ok(botBubble.querySelector("strong"));
  assert.ok(botBubble.querySelector("code"));
  assert.ok(botBubble.querySelector("ul"));
});

test("hostile HTML in a reply never becomes real DOM (XSS)", async () => {
  const app = createApp({
    fetch: () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ reply: '<img src=x onerror="alert(1)"><script>alert("x")</script>' })
      })
  });
  submit(app, "attack");
  await waitForTurn(app, 2);

  const botBubble = app.qsa(".message")[1].querySelector(".bubble");
  assert.equal(botBubble.querySelector("img"), null);
  assert.equal(botBubble.querySelector("script"), null);
  assert.match(botBubble.textContent, /<img src=x/);
});

test("HTTP 429 shows a rate-limit message, keeps the user turn, and Retry resends it", async () => {
  let mode = "fail";
  const app = createApp({
    config: { RATE_LIMIT_AUTO_RETRIES: 0 }, // test the manual-retry path
    fetch: () => {
      if (mode === "fail") {
        return Promise.resolve({ ok: false, status: 429, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ reply: "Recovered" }) });
    }
  });

  submit(app, "quota please");
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "error bubble"
  );
  assert.match(errorBubble.textContent, /rate-limited/i);
  assert.ok(errorBubble.querySelector(".retry-btn"));

  // The failed user turn must be persisted so context is not lost.
  let stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations[0].messages.length, 1);
  assert.equal(stored.conversations[0].messages[0].content, "quota please");

  mode = "ok";
  errorBubble.querySelector(".retry-btn").click();
  await waitForTurn(app, 2);
  assert.equal(app.fetchCalls.length, 2);
  assert.equal(app.fetchCalls[1].body.message, "quota please");
  assert.deepEqual(app.fetchCalls[1].body.history, []);

  stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations[0].messages.length, 2);
});

test("later requests include prior turns as context without duplicating the current one", async () => {
  const app = createApp();
  submit(app, "first question");
  await waitForTurn(app, 2);
  submit(app, "second question");
  await waitForTurn(app, 4);

  assert.equal(app.fetchCalls.length, 2);
  assert.equal(app.fetchCalls[1].body.message, "second question");
  assert.deepEqual(app.fetchCalls[1].body.history, [
    { role: "user", content: "first question" },
    { role: "assistant", content: "Default reply" }
  ]);
});

test("a saved conversation is restored on reload", async () => {
  const first = createApp();
  submit(first, "remember me");
  await waitForTurn(first, 2);
  const seed = {
    zentra_conversations_v1: first.storage("zentra_conversations_v1")
  };

  const app = createApp({ storage: seed });
  assert.equal(app.el("welcome").style.display, "none");
  assert.equal(app.qsa(".message").length, 2);
  assert.equal(rowText(app.qsa(".message")[0]), "remember me");
  const active = app.qsa(".history-item").find((i) => i.classList.contains("active"));
  assert.equal(active.textContent, "remember me");
});

test("the pre-2.0 single-chat key is migrated automatically", () => {
  const app = createApp({
    storage: {
      zentra_current_chat_v1: JSON.stringify({
        history: [
          { role: "user", content: "legacy question" },
          { role: "assistant", content: "legacy answer" }
        ],
        updatedAt: 1700000000000
      })
    }
  });
  assert.equal(app.qsa(".message").length, 2);
  assert.equal(rowText(app.qsa(".message")[0]), "legacy question");
  assert.equal(app.storage("zentra_current_chat_v1"), null);
  const stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations[0].title, "legacy question");
});

test("New conversation switches back to the welcome screen and keeps both chats", async () => {
  const app = createApp();
  submit(app, "chat one");
  await waitForTurn(app, 2);

  app.el("newChat").click();
  assert.equal(app.el("welcome").style.display, "block");
  assert.equal(app.qsa(".message").length, 0);

  const titles = app.qsa(".history-item").map((i) => i.textContent);
  assert.equal(titles.length, 2);
  assert.ok(titles.includes("chat one"));
  assert.ok(titles.includes("New chat"));

  // The previous chat is still intact and switchable back to.
  const oldItem = app.qsa(".history-item").find((i) => i.textContent === "chat one");
  oldItem.click();
  assert.equal(app.qsa(".message").length, 2);
});

test("a conversation can be deleted", async () => {
  const app = createApp();
  submit(app, "doomed chat");
  await waitForTurn(app, 2);

  const del = app.qsa(".history-delete")[0];
  del.click();
  assert.equal(app.qsa(".history-item").length, 1);
  assert.equal(app.qsa(".history-item")[0].textContent, "New chat");
  assert.equal(app.qsa(".message").length, 0);
});

test("search filters the conversation list", async () => {
  const app = createApp();
  submit(app, "cats are great");
  await waitForTurn(app, 2);
  app.el("newChat").click();
  submit(app, "dogs are great");
  await waitForTurn(app, 2);

  assert.equal(app.qsa(".history-item").length, 2);
  app.el("historySearch").value = "cats";
  app.el("historySearch").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  const visible = app.qsa(".history-item").map((i) => i.textContent);
  assert.equal(visible.length, 1);
  assert.match(visible[0], /cats are great/);
});

test("a request that never answers times out with a friendly error", async () => {
  const app = createApp({
    config: { REQUEST_TIMEOUT_MS: 60 },
    fetch: (call) =>
      new Promise((resolve, reject) => {
        call.init.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      })
  });

  submit(app, "will time out");
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "timeout bubble",
    2500
  );
  assert.match(errorBubble.textContent, /took too long/i);
  assert.ok(errorBubble.querySelector(".retry-btn"));
  assert.equal(app.el("sendButton").classList.contains("stop"), false);
});

test("the stop button aborts an in-flight request", async () => {
  const app = createApp({
    fetch: (call) =>
      new Promise((resolve, reject) => {
        call.init.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      })
  });

  submit(app, "never ending");
  const stopButton = await waitFor(
    () => (app.el("sendButton").classList.contains("stop") ? app.el("sendButton") : null),
    "stop mode"
  );
  assert.equal(stopButton.getAttribute("aria-label"), "Stop generating");

  stopButton.click();
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "stopped bubble"
  );
  assert.match(errorBubble.textContent, /stopped/i);
  assert.equal(app.el("sendButton").classList.contains("stop"), false);
  assert.equal(app.el("sendButton").textContent, "↑");
});

test("an unfinished draft survives a reload", () => {
  const app = createApp();
  app.el("message").value = "half-written idea";
  app.el("message").dispatchEvent(new app.window.Event("input", { bubbles: true }));

  const app2 = createApp({
    storage: { zentra_draft_v1: app.storage("zentra_draft_v1") }
  });
  assert.equal(app2.el("message").value, "half-written idea");
});

test("the composer shows a character counter near the limit", () => {
  const app = createApp();
  app.el("message").value = "x".repeat(3000);
  app.el("message").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.ok(app.el("charCount").classList.contains("show"));
  assert.equal(app.el("charCount").classList.contains("warn"), false);

  app.el("message").value = "x".repeat(3900);
  app.el("message").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.ok(app.el("charCount").classList.contains("warn"));
  assert.equal(app.el("message").getAttribute("maxlength"), "4000");
});

test("Enter in the composer submits (unless composing IME text)", async (t) => {
  const app = createApp();
  if (typeof app.el("form").requestSubmit !== "function") {
    t.skip("jsdom does not implement requestSubmit");
    return;
  }
  app.el("message").value = "via enter key";
  app.el("message").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  const event = new app.window.KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true
  });
  app.el("message").dispatchEvent(event);
  await waitFor(() => app.fetchCalls.length === 1, "fetch from Enter");
  assert.equal(app.fetchCalls[0].body.message, "via enter key");
});

test("Regenerate replaces the last reply with a fresh request", async () => {
  const app = createApp();
  submit(app, "tell me a joke");
  await waitForTurn(app, 2);

  const regen = app
    .qsa(".message")[1]
    .querySelector('[data-action="regen"]');
  assert.ok(regen, "regenerate button on last reply");

  regen.click();
  await waitForTurn(app, 2);
  assert.equal(app.fetchCalls.length, 2);
  assert.equal(app.fetchCalls[1].body.message, "tell me a joke");
  assert.deepEqual(app.fetchCalls[1].body.history, []);

  const rows = app.qsa(".message");
  assert.equal(rows.length, 2); // user + one fresh reply, not three rows
  const stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations[0].messages.length, 2);
});

test("Copy puts the raw message text on the clipboard", async () => {
  const copied = [];
  const app = createApp();
  Object.defineProperty(app.window.navigator, "clipboard", {
    value: { writeText: async (text) => copied.push(text) },
    configurable: true
  });

  submit(app, "copy this please");
  await waitForTurn(app, 2);

  app.qsa(".message")[0].querySelector('[data-action="copy"]').click();
  await waitFor(
    () => copied.length === 1 && /copied/i.test(app.el("toast").textContent),
    "clipboard write and toast"
  );
  assert.equal(copied[0], "copy this please");
  assert.match(app.el("toast").textContent, /Copied/i);
});

test("Clear all wipes every conversation and returns to the welcome screen", async () => {
  const app = createApp();
  submit(app, "first chat");
  await waitForTurn(app, 2);
  app.el("newChat").click();
  submit(app, "second chat");
  await waitForTurn(app, 2);
  assert.equal(app.qsa(".history-item").length, 2);

  app.el("clearAll").click();
  assert.equal(app.qsa(".history-item").length, 1);
  assert.equal(app.qsa(".history-item")[0].textContent, "New chat");
  assert.equal(app.qsa(".message").length, 0);
  assert.equal(app.el("welcome").style.display, "block");

  const stored = JSON.parse(app.storage("zentra_conversations_v1"));
  assert.equal(stored.conversations.length, 1);
  assert.equal(stored.conversations[0].messages.length, 0);
});

test("Export downloads the current conversation as Markdown", async () => {
  const app = createApp();
  submit(app, "export me");
  await waitForTurn(app, 2);

  app.el("exportChat").click();
  assert.match(app.el("toast").textContent, /exported/i);

  // Nothing to export on a fresh chat.
  app.el("newChat").click();
  app.el("exportChat").click();
  assert.match(app.el("toast").textContent, /nothing to export/i);
});

test("the backend's own error detail is shown to the user", async () => {
  const app = createApp({
    fetch: () =>
      Promise.resolve({
        ok: false,
        status: 502,
        json: async () => ({ detail: "The AI returned an empty response. Quota exceeded." })
      })
  });
  submit(app, "hello");
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "error bubble"
  );
  assert.match(errorBubble.textContent, /Quota exceeded/);
  assert.ok(errorBubble.querySelector(".retry-btn"));
});

test("a non-JSON error body falls back to the status message", async () => {
  const app = createApp({
    fetch: () =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error("not json");
        }
      })
  });
  submit(app, "hello");
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "error bubble"
  );
  assert.match(errorBubble.textContent, /HTTP 500/);
  assert.ok(errorBubble.querySelector(".retry-btn"));
});

test("a rate-limited request auto-retries and succeeds without user action", async () => {
  let calls = 0;
  const app = createApp({
    config: { RATE_LIMIT_AUTO_RETRIES: 2, RATE_LIMIT_RETRY_DELAY_MS: 60 },
    fetch: () => {
      calls++;
      if (calls === 1) {
        return Promise.resolve({
          ok: false,
          status: 429,
          json: async () => ({ detail: "AI rate limit reached" })
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ reply: "Second try" }) });
    }
  });

  submit(app, "quota blip");
  await waitForTurn(app, 2);

  assert.equal(calls, 2); // initial attempt + one automatic retry
  const rows = app.qsa(".message");
  assert.equal(rows.length, 2); // user + reply, no error bubble
  assert.equal(app.el("messages").querySelector(".bubble.error"), null);
  assert.match(rows[1].textContent, /Second try/);
});

test("auto-retry gives up after the configured attempts and shows the error", async () => {
  let calls = 0;
  const app = createApp({
    config: { RATE_LIMIT_AUTO_RETRIES: 1, RATE_LIMIT_RETRY_DELAY_MS: 60 },
    fetch: () => {
      calls++;
      return Promise.resolve({
        ok: false,
        status: 429,
        json: async () => ({ detail: "AI rate limit reached (persistent)" })
      });
    }
  });

  submit(app, "hard quota");
  const errorBubble = await waitFor(
    () => app.el("messages").querySelector(".bubble.error"),
    "error bubble after retries"
  );

  assert.equal(calls, 2); // initial + 1 auto-retry, then give up
  assert.match(errorBubble.textContent, /rate limit/i);
  assert.match(errorBubble.textContent, /persistent/);
  assert.ok(errorBubble.querySelector(".retry-btn"));
  assert.equal(app.el("sendButton").classList.contains("stop"), false);
});
