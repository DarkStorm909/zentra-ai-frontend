// ZENTRA AI — application wiring (DOM, state, storage, API).
// Pure logic lives in lib.js (window.ZentraLib); settings in config.js.
(function () {
  "use strict";

  const Lib = window.ZentraLib;
  const CFG = Object.assign(
    {
      API_URL: "https://zentra-ai-backend-izto.vercel.app/chat",
      REQUEST_TIMEOUT_MS: 30000,
      API_MAX_MESSAGES: 12,
      MAX_INPUT_CHARS: 4000,
      MAX_CONVERSATIONS: 50,
      RATE_LIMIT_AUTO_RETRIES: 2,
      RATE_LIMIT_RETRY_DELAY_MS: 15000
    },
    window.ZENTRA_CONFIG || {}
  );

  const STORAGE_KEY = "zentra_conversations_v1";
  const LEGACY_KEY = "zentra_current_chat_v1";
  const DRAFT_KEY = "zentra_draft_v1";
  const BREAKPOINT = 760; // keep in sync with styles.css media query
  const MAX_INPUT_HEIGHT = 160; // keep in sync with textarea max-height in styles.css

  // ---------- element references ----------
  const form = document.getElementById("form");
  const input = document.getElementById("message");
  const sendButton = document.getElementById("sendButton");
  const charCount = document.getElementById("charCount");
  const welcome = document.getElementById("welcome");
  const messagesEl = document.getElementById("messages");
  const sidebar = document.getElementById("sidebar");
  const menuButton = document.getElementById("menuButton");
  const historyList = document.getElementById("historyList");
  const historySearch = document.getElementById("historySearch");
  const toast = document.getElementById("toast");

  const state = {
    conversations: [],
    currentId: null,
    busy: false,
    controller: null,
    stopReason: null,
    filter: ""
  };
  let toastTimer = null;

  // ---------- small helpers ----------

  function currentConvo() {
    return state.conversations.find((c) => c.id === state.currentId) || null;
  }

  function freshConversation() {
    const ts = Date.now();
    return { id: Lib.createId(), title: "New chat", createdAt: ts, updatedAt: ts, messages: [] };
  }

  function showToast(text) {
    toast.textContent = text;
    toast.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.display = "none";
    }, 3500);
  }

  function closeSidebarMobile() {
    if (window.innerWidth <= BREAKPOINT && sidebar.classList.contains("open")) {
      sidebar.classList.remove("open");
      menuButton.setAttribute("aria-expanded", "false");
    }
  }

  function showChatView() {
    welcome.style.display = "none";
    messagesEl.style.display = "flex";
  }

  // ---------- persistence ----------

  function save() {
    // Never keep empty conversations except the one currently open.
    state.conversations = state.conversations.filter(
      (c) => c.messages.length > 0 || c.id === state.currentId
    );
    // Cap storage: always keep the current conversation, then most recent others.
    if (state.conversations.length > CFG.MAX_CONVERSATIONS) {
      const current = currentConvo();
      const others = state.conversations
        .filter((c) => c !== current)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, Math.max(0, CFG.MAX_CONVERSATIONS - 1));
      state.conversations = current ? [current, ...others] : others;
    }
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          version: 1,
          currentId: state.currentId,
          conversations: state.conversations
        })
      );
      return true;
    } catch (error) {
      console.error("ZENTRA storage error:", error);
      showToast("Couldn't save chat history in this browser.");
      return false;
    }
  }

  function loadState() {
    let restored = null;
    let migratedLegacy = false;
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      restored = parsed
        ? Lib.sanitizeStoredState(parsed, { maxConversations: CFG.MAX_CONVERSATIONS })
        : null;
    } catch (error) {
      console.error("ZENTRA restore error:", error);
    }

    if (!restored) {
      // Migrate the pre-2.0 single-chat key, if present.
      try {
        const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || "null");
        restored = Lib.migrateLegacyChat(legacy, { maxConversations: CFG.MAX_CONVERSATIONS });
        migratedLegacy = Boolean(restored);
      } catch (_) { /* ignore */ }
    }

    if (restored && restored.conversations.length) {
      state.conversations = restored.conversations;
      state.currentId = restored.currentId;
      // Only drop the legacy key after the new format is safely written.
      if (migratedLegacy && save()) {
        try {
          localStorage.removeItem(LEGACY_KEY);
        } catch (_) { /* ignore */ }
      }
    } else {
      const convo = freshConversation();
      state.conversations = [convo];
      state.currentId = convo.id;
    }
  }

  function saveDraft() {
    try {
      if (input.value) localStorage.setItem(DRAFT_KEY, input.value);
      else localStorage.removeItem(DRAFT_KEY);
    } catch (_) { /* ignore */ }
  }

  function restoreDraft() {
    try {
      const draft = localStorage.getItem(DRAFT_KEY);
      if (draft) input.value = draft;
    } catch (_) { /* ignore */ }
  }

  // ---------- sidebar rendering ----------

  function renderHistory() {
    const filter = state.filter.trim().toLowerCase();
    historyList.replaceChildren();

    const visible = state.conversations
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((c) => {
        if (c.messages.length === 0 && c.id !== state.currentId) return false;
        if (!filter) return true;
        if (c.title.toLowerCase().includes(filter)) return true;
        return c.messages.some((m) => m.content.toLowerCase().includes(filter));
      });

    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "history-empty";
      empty.textContent = filter ? "No matching chats." : "No conversations yet.";
      historyList.appendChild(empty);
      return;
    }

    for (const convo of visible) {
      const row = document.createElement("div");
      row.className = "history-row";

      const item = document.createElement("button");
      item.type = "button";
      item.className = "history-item" + (convo.id === state.currentId ? " active" : "");
      item.dataset.id = convo.id;
      item.textContent = convo.title;
      item.title = convo.title + " · updated " + Lib.formatRelative(convo.updatedAt);
      if (convo.id === state.currentId) item.setAttribute("aria-current", "true");

      const del = document.createElement("button");
      del.type = "button";
      del.className = "history-delete";
      del.dataset.delete = convo.id;
      del.textContent = "×";
      del.setAttribute("aria-label", 'Delete conversation "' + convo.title + '"');
      del.title = "Delete";

      row.appendChild(item);
      row.appendChild(del);
      historyList.appendChild(row);
    }
  }

  // ---------- message rendering ----------

  function buildMessageRow(msg, opts) {
    const options = opts || {};
    const row = document.createElement("div");
    row.className = "message " + (msg.role === "user" ? "user" : "bot");
    if (Number.isInteger(options.index)) row.dataset.index = String(options.index);

    if (msg.role !== "user") {
      const avatar = document.createElement("div");
      avatar.className = "avatar";
      avatar.textContent = "✧";
      row.appendChild(avatar);
    }

    const body = document.createElement("div");
    body.className = "message-body";

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (msg.role === "assistant") {
      bubble.innerHTML = Lib.renderMarkdown(msg.content);
    } else {
      bubble.textContent = msg.content;
    }
    body.appendChild(bubble);

    const meta = document.createElement("div");
    meta.className = "message-meta";

    if (msg.ts) {
      const time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = Lib.formatClock(msg.ts);
      time.title = new Date(msg.ts).toLocaleString();
      meta.appendChild(time);
    }

    if (options.speedMs != null) {
      const speed = document.createElement("span");
      speed.className = "msg-speed";
      speed.textContent = "⚡ " + Lib.formatSpeed(options.speedMs);
      meta.appendChild(speed);
    }

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "meta-btn";
    copy.dataset.action = "copy";
    copy.textContent = "Copy";
    meta.appendChild(copy);

    if (options.canRegenerate) {
      const regen = document.createElement("button");
      regen.type = "button";
      regen.className = "meta-btn";
      regen.dataset.action = "regen";
      regen.textContent = "Regenerate";
      meta.appendChild(regen);
    }

    body.appendChild(meta);
    row.appendChild(body);
    return row;
  }

  function appendDomMessage(msg, opts) {
    const row = buildMessageRow(msg, opts);
    messagesEl.appendChild(row);
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return row;
  }

  function appendTyping() {
    const row = document.createElement("div");
    row.className = "message bot";
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = "✧";
    const body = document.createElement("div");
    body.className = "message-body";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    const dots = document.createElement("div");
    dots.className = "typing";
    for (let i = 0; i < 3; i++) dots.appendChild(document.createElement("i"));
    bubble.appendChild(dots);
    body.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(body);
    messagesEl.appendChild(row);
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return row;
  }

  function appendErrorBubble(info) {
    const row = document.createElement("div");
    row.className = "message bot";
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = "✧";
    const body = document.createElement("div");
    body.className = "message-body";
    const bubble = document.createElement("div");
    bubble.className = "bubble error";
    bubble.textContent = info.message;

    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "retry-btn";
    retry.dataset.action = "retry";
    retry.textContent = "Retry";
    bubble.appendChild(document.createElement("br"));
    bubble.appendChild(retry);

    body.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(body);
    messagesEl.appendChild(row);
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return row;
  }

  function renderMessages() {
    const convo = currentConvo();
    const hasMessages = Boolean(convo && convo.messages.length);
    messagesEl.replaceChildren();
    welcome.style.display = hasMessages ? "none" : "block";
    messagesEl.style.display = hasMessages ? "flex" : "none";
    if (!hasMessages) return;
    convo.messages.forEach((msg, index) => {
      messagesEl.appendChild(
        buildMessageRow(msg, {
          index,
          canRegenerate: index === convo.messages.length - 1 && msg.role === "assistant"
        })
      );
    });
  }

  // ---------- API ----------

  function setSendMode(mode) {
    if (mode === "stop") {
      sendButton.classList.add("stop");
      sendButton.textContent = "■";
      sendButton.setAttribute("aria-label", "Stop generating");
      sendButton.title = "Stop";
    } else {
      sendButton.classList.remove("stop");
      sendButton.textContent = "↑";
      sendButton.setAttribute("aria-label", "Send message");
      sendButton.title = "Send (Enter)";
    }
  }

  async function requestReply() {
    if (state.busy) return;
    const convo = currentConvo();
    if (!convo) return;

    let lastUserIdx = -1;
    for (let i = convo.messages.length - 1; i >= 0; i--) {
      if (convo.messages[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return;

    const message = convo.messages[lastUserIdx].content;
    const priorMessages = convo.messages.filter((_, i) => i !== lastUserIdx);

    state.busy = true;
    setSendMode("stop");
    const typing = appendTyping();
    let attempt = 0;

    try {
      // One loop for the request plus transparent retries when the AI
      // provider rate-limits us (HTTP 429 — free-tier limits are per-minute,
      // so a short wait usually lands past the rolling window).
      while (true) {
        const startedAt = performance.now();
        state.stopReason = null;
        state.controller = new AbortController();
        const timer = setTimeout(() => {
          state.stopReason = "timeout";
          if (state.controller) state.controller.abort();
        }, CFG.REQUEST_TIMEOUT_MS);

        let response;
        try {
          response = await fetch(CFG.API_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              message,
              history: Lib.toApiHistory(priorMessages, CFG.API_MAX_MESSAGES)
            }),
            signal: state.controller.signal
          });

          if (!response.ok) {
            // Surface the backend's own explanation when it sends one
            // ({"detail": "..."}), instead of a blind status-code message.
            let detail = null;
            try {
              const body = await response.json();
              if (body && typeof body.detail === "string") detail = body.detail;
            } catch (_) { /* non-JSON error body — fall back to status copy */ }
            const info = Lib.describeHttpError(response.status, detail);
            throw Object.assign(new Error(info.message), info);
          }

          const data = await response.json();
          const reply =
            typeof data.reply === "string" && data.reply.trim() ? data.reply : null;
          if (!reply) {
            throw Object.assign(new Error("The server returned no reply."), { kind: "empty" });
          }

          // Success — commit the reply and leave.
          clearTimeout(timer);
          const speedMs = performance.now() - startedAt;
          typing.remove();
          const msg = { role: "assistant", content: reply, ts: Date.now() };
          convo.messages.push(msg);
          convo.updatedAt = Date.now();
          save();
          renderHistory();
          const isLast = convo.messages.indexOf(msg) === convo.messages.length - 1;
          appendDomMessage(msg, { index: convo.messages.length - 1, speedMs, canRegenerate: isLast });
          return;
        } catch (error) {
          clearTimeout(timer);
          const rateLimited = Boolean(error && error.kind === "rate_limit");
          const retriesLeft = attempt < (CFG.RATE_LIMIT_AUTO_RETRIES || 0);
          if (rateLimited && retriesLeft && state.stopReason !== "user") {
            attempt++;
            showToast("Rate limited — retrying automatically…");
            const proceed = await waitBeforeRetry(CFG.RATE_LIMIT_RETRY_DELAY_MS);
            if (!proceed) {
              throw Object.assign(new Error("stopped"), Lib.describeStopped());
            }
            continue; // back to the top of the loop for another attempt
          }
          throw error;
        }
      }
    } catch (error) {
      typing.remove();
      let info;
      if (error && error.kind) {
        info = error;
      } else if (state.stopReason === "timeout") {
        info = Lib.describeTimeout();
      } else if (error && error.name === "AbortError") {
        info = Lib.describeStopped();
      } else {
        info = Lib.describeNetworkError(typeof navigator !== "undefined" && navigator.onLine === false);
      }
      appendErrorBubble(info);
      console.error("ZENTRA API error:", error);
    } finally {
      state.busy = false;
      state.controller = null;
      state.stopReason = null;
      setSendMode("send");
      input.focus({ preventScroll: true });
    }
  }

  // Sleep between rate-limit retries; resolves false if the user pressed Stop.
  function waitBeforeRetry(ms) {
    return new Promise((resolve) => {
      const started = Date.now();
      const iv = setInterval(() => {
        if (state.stopReason === "user" || Date.now() - started >= ms) {
          clearInterval(iv);
          resolve(state.stopReason !== "user");
        }
      }, 100);
    });
  }

  async function handleUserSubmit(text) {
    const message = String(text || "").trim();
    if (!message) return;
    if (state.busy) {
      showToast("Wait for the current reply to finish first.");
      return;
    }
    const convo = currentConvo();
    if (!convo) return;

    showChatView();
    // Drop stale error bubbles; the conversation is moving on.
    messagesEl.querySelectorAll(".message .bubble.error").forEach((el) => {
      const row = el.closest(".message");
      if (row) row.remove();
    });

    const userMsg = { role: "user", content: message, ts: Date.now() };
    convo.messages.push(userMsg);
    convo.updatedAt = Date.now();
    if (convo.title === "New chat") convo.title = Lib.deriveTitle(convo.messages);
    save();
    renderHistory();

    input.value = "";
    updateComposerUI();
    saveDraft();

    appendDomMessage(userMsg, { index: convo.messages.length - 1 });
    await requestReply();
  }

  function stopRequest() {
    if (state.controller) {
      state.stopReason = "user";
      state.controller.abort();
    }
  }

  function regenerate() {
    if (state.busy) return;
    const convo = currentConvo();
    if (!convo || !convo.messages.length) return;
    const last = convo.messages[convo.messages.length - 1];
    if (last.role !== "assistant") return;
    convo.messages.pop();
    convo.updatedAt = Date.now();
    save();
    renderMessages();
    requestReply();
  }

  // ---------- conversation management ----------

  function newConversation() {
    if (state.busy) {
      showToast("Wait for the current reply to finish first.");
      return;
    }
    const current = currentConvo();
    if (current && current.messages.length === 0) {
      closeSidebarMobile();
      input.focus();
      return;
    }
    const convo = freshConversation();
    state.conversations.push(convo);
    state.currentId = convo.id;
    save();
    renderHistory();
    renderMessages();
    closeSidebarMobile();
    input.focus();
  }

  function switchConversation(id) {
    if (state.busy) {
      showToast("Wait for the current reply to finish first.");
      return;
    }
    if (id === state.currentId) {
      closeSidebarMobile();
      return;
    }
    if (!state.conversations.some((c) => c.id === id)) return;
    state.currentId = id;
    save();
    renderHistory();
    renderMessages();
    closeSidebarMobile();
  }

  function deleteConversation(id) {
    if (state.busy) return;
    const convo = state.conversations.find((c) => c.id === id);
    if (!convo) return;
    if (convo.messages.length && !window.confirm('Delete "' + convo.title + '"?')) return;

    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (!state.conversations.length) {
      const fresh = freshConversation();
      state.conversations = [fresh];
      state.currentId = fresh.id;
    } else if (state.currentId === id) {
      state.currentId = state.conversations[0].id;
    }
    save();
    renderHistory();
    renderMessages();
  }

  function clearAllConversations() {
    if (state.busy) return;
    const hasData = state.conversations.some((c) => c.messages.length > 0);
    if (hasData && !window.confirm("Delete ALL conversations? This cannot be undone.")) return;
    const fresh = freshConversation();
    state.conversations = [fresh];
    state.currentId = fresh.id;
    save();
    renderHistory();
    renderMessages();
    showToast("All conversations cleared.");
  }

  function exportConversation() {
    const convo = currentConvo();
    if (!convo || !convo.messages.length) {
      showToast("Nothing to export yet.");
      return;
    }
    const md = Lib.conversationToMarkdown(convo);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (convo.title.replace(/[^\w\- ]+/g, "").trim().slice(0, 40) || "chat");
    a.href = url;
    a.download = safeName + ".md";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Conversation exported.");
  }

  // ---------- clipboard ----------

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (!fallbackCopy(text)) {
        throw new Error("copy failed");
      }
      showToast("Copied to clipboard.");
    } catch (error) {
      console.error("ZENTRA copy error:", error);
      showToast("Couldn't copy to clipboard.");
    }
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  // ---------- composer ----------

  function updateComposerUI() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, MAX_INPUT_HEIGHT) + "px";

    const len = input.value.length;
    charCount.textContent = len + " / " + CFG.MAX_INPUT_CHARS;
    charCount.classList.toggle("show", len > CFG.MAX_INPUT_CHARS * 0.7);
    charCount.classList.toggle("warn", len > CFG.MAX_INPUT_CHARS * 0.9);
  }

  // ---------- events ----------

  function bindEvents() {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      handleUserSubmit(input.value);
    });

    sendButton.addEventListener("click", (event) => {
      if (state.busy) {
        event.preventDefault();
        stopRequest();
      }
    });

    input.addEventListener("input", () => {
      updateComposerUI();
      saveDraft();
    });

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    });

    document.querySelectorAll("[data-prompt]").forEach((button) => {
      button.addEventListener("click", () => handleUserSubmit(button.dataset.prompt));
    });

    document.getElementById("newChat").addEventListener("click", newConversation);
    document.getElementById("exportChat").addEventListener("click", exportConversation);
    document.getElementById("clearAll").addEventListener("click", clearAllConversations);

    menuButton.addEventListener("click", () => {
      const open = sidebar.classList.toggle("open");
      menuButton.setAttribute("aria-expanded", open ? "true" : "false");
    });

    historyList.addEventListener("click", (event) => {
      const del = event.target.closest("[data-delete]");
      if (del) {
        event.stopPropagation();
        deleteConversation(del.dataset.delete);
        return;
      }
      const item = event.target.closest("[data-id]");
      if (item) switchConversation(item.dataset.id);
    });

    historySearch.addEventListener("input", () => {
      state.filter = historySearch.value;
      renderHistory();
    });

    messagesEl.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === "retry") {
        const row = btn.closest(".message");
        if (row) row.remove();
        requestReply();
      } else if (action === "regen") {
        regenerate();
      } else if (action === "copy") {
        const row = btn.closest(".message");
        const index = row ? Number(row.dataset.index) : NaN;
        const convo = currentConvo();
        if (convo && Number.isInteger(index) && convo.messages[index]) {
          copyText(convo.messages[index].content);
        }
      }
    });

    document.addEventListener("click", (event) => {
      if (
        window.innerWidth <= BREAKPOINT &&
        sidebar.classList.contains("open") &&
        !sidebar.contains(event.target) &&
        !event.target.closest("#menuButton")
      ) {
        sidebar.classList.remove("open");
        menuButton.setAttribute("aria-expanded", "false");
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && sidebar.classList.contains("open")) {
        sidebar.classList.remove("open");
        menuButton.setAttribute("aria-expanded", "false");
        menuButton.focus();
      }
    });

    window.addEventListener("online", () => showToast("Back online."));
    window.addEventListener("offline", () => showToast("You appear to be offline."));
  }

  // ---------- init ----------

  function init() {
    input.setAttribute("maxlength", String(CFG.MAX_INPUT_CHARS));
    loadState();
    restoreDraft();
    renderHistory();
    renderMessages();
    updateComposerUI();
    bindEvents();
  }

  init();
})();
