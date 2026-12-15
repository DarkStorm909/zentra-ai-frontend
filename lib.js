// ZENTRA AI — pure logic library.
// No DOM access: every function here is unit-testable under Node (see tests/).
// Loaded as a classic script in the browser (window.ZentraLib) and as CommonJS
// in tests (require("../lib.js")).
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ZentraLib = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VALID_ROLES = ["user", "assistant"];

  // ---------- text / markdown ----------

  function escapeHtml(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeUrl(url) {
    const trimmed = String(url || "").trim();
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
  }

  // Inline formatting for one line/segment of RAW text.
  // Everything is escaped as it is emitted, so the result is safe to innerHTML.
  function renderInline(raw) {
    const tokenRe = /(`([^`\n]+)`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(_([^_\n]+)_)/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = tokenRe.exec(raw)) !== null) {
      out += escapeHtml(raw.slice(last, m.index));
      if (m[1] !== undefined) {
        out += "<code>" + escapeHtml(m[2]) + "</code>";
      } else if (m[3] !== undefined) {
        const safe = sanitizeUrl(m[5]);
        if (safe) {
          out +=
            '<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer">' +
            escapeHtml(m[4]) + "</a>";
        } else {
          out += escapeHtml(m[0]);
        }
      } else if (m[6] !== undefined) {
        out += "<strong>" + renderInline(m[7]) + "</strong>";
      } else if (m[8] !== undefined) {
        out += "<em>" + renderInline(m[9]) + "</em>";
      } else if (m[10] !== undefined) {
        out += "<em>" + renderInline(m[11]) + "</em>";
      }
      last = m.index + m[0].length;
    }
    out += escapeHtml(raw.slice(last));
    return out;
  }

  // Block-level markdown → safe HTML string (no raw HTML is ever passed through).
  function renderMarkdown(raw) {
    raw = String(raw == null ? "" : raw).replace(/\r\n?/g, "\n");
    const lines = raw.split("\n");
    let html = "";
    let para = [];
    let i = 0;

    function flushPara() {
      if (para.length) {
        html += "<p>" + para.map(renderInline).join("<br>") + "</p>";
        para = [];
      }
    }

    while (i < lines.length) {
      const line = lines[i];

      if (/^```/.test(line)) {
        flushPara();
        const buf = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          buf.push(lines[i]);
          i++;
        }
        i++; // closing fence (or end of input)
        html += "<pre><code>" + escapeHtml(buf.join("\n")) + "</code></pre>";
        continue;
      }

      const heading = line.match(/^(#{1,3})\s+(.*)$/);
      if (heading) {
        flushPara();
        const level = heading[1].length;
        html += "<h" + level + ">" + renderInline(heading[2]) + "</h" + level + ">";
        i++;
        continue;
      }

      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushPara();
        html += "<hr>";
        i++;
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
          i++;
        }
        html += "<ul>" + items.map((it) => "<li>" + renderInline(it) + "</li>").join("") + "</ul>";
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i++;
        }
        html += "<ol>" + items.map((it) => "<li>" + renderInline(it) + "</li>").join("") + "</ol>";
        continue;
      }

      if (line.trim() === "") {
        flushPara();
        i++;
        continue;
      }

      para.push(line);
      i++;
    }

    flushPara();
    return html;
  }

  // ---------- conversation helpers ----------

  // Window of messages to send as context: last `max` entries, never starting
  // with a dangling assistant reply (it belongs to a user turn we dropped).
  function trimHistory(messages, max) {
    if (!Array.isArray(messages)) return [];
    const limit = Math.max(1, Number(max) || 1);
    let out = messages.slice(-limit);
    while (out.length && out[0] && out[0].role !== "user") out.shift();
    return out;
  }

  // Payload for the backend: plain { role, content } pairs only.
  function toApiHistory(messages, max) {
    return trimHistory(messages, max).map((m) => ({ role: m.role, content: m.content }));
  }

  function deriveTitle(messages, maxLen) {
    const limit = maxLen || 34;
    const list = Array.isArray(messages) ? messages : [];
    const first = list.find(
      (m) => m && m.role === "user" && typeof m.content === "string" && m.content.trim()
    );
    if (!first) return "New chat";
    const text = first.content.replace(/\s+/g, " ").trim();
    return text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
  }

  function createId() {
    try {
      if (typeof crypto === "object" && crypto && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch (_) { /* fall through */ }
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  // ---------- storage sanitization ----------

  function sanitizeMessages(list, maxMessages, maxContentChars) {
    if (!Array.isArray(list)) return [];
    const maxMsgs = maxMessages || 400;
    const maxChars = maxContentChars || 20000;
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (!VALID_ROLES.includes(item.role)) continue;
      if (typeof item.content !== "string" || !item.content) continue;
      const msg = {
        role: item.role,
        content: item.content.slice(0, maxChars)
      };
      if (typeof item.ts === "number" && Number.isFinite(item.ts)) msg.ts = item.ts;
      out.push(msg);
    }
    return out.slice(-maxMsgs);
  }

  function sanitizeStoredState(raw, opts) {
    const options = opts || {};
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.conversations)) return null;
    const maxConvos = options.maxConversations || 50;
    const maxMessages = options.maxMessagesPerConversation || 400;
    const maxContent = options.maxMessageChars || 20000;

    const convos = [];
    for (const c of raw.conversations) {
      if (!c || typeof c !== "object") continue;
      const id = typeof c.id === "string" && c.id ? c.id : null;
      if (!id) continue;
      const messages = sanitizeMessages(c.messages, maxMessages, maxContent);
      convos.push({
        id,
        title:
          typeof c.title === "string" && c.title.trim()
            ? c.title.trim().slice(0, 80)
            : deriveTitle(messages),
        createdAt: Number.isFinite(c.createdAt) ? c.createdAt : Date.now(),
        updatedAt: Number.isFinite(c.updatedAt) ? c.updatedAt : Date.now(),
        messages
      });
    }
    if (!convos.length) return null;

    convos.sort((a, b) => b.updatedAt - a.updatedAt);
    const kept = convos.slice(0, maxConvos);
    let currentId = typeof raw.currentId === "string" ? raw.currentId : null;
    if (!kept.some((c) => c.id === currentId)) currentId = kept[0].id;
    return { conversations: kept, currentId };
  }

  // v1 single-chat key ({ history: [...] }) → multi-conversation state.
  function migrateLegacyChat(parsed, opts) {
    const options = opts || {};
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.history)) return null;
    const messages = sanitizeMessages(
      parsed.history,
      options.maxMessagesPerConversation || 400,
      options.maxMessageChars || 20000
    );
    if (!messages.length) return null;
    const ts = Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now();
    const id = "legacy-" + ts.toString(36);
    return {
      conversations: [
        {
          id,
          title: deriveTitle(messages),
          createdAt: ts,
          updatedAt: ts,
          messages
        }
      ],
      currentId: id
    };
  }

  // ---------- error messages ----------

  // The backend may return a human-readable `detail` string alongside an error
  // status — prefer it over our generic copy so users see the real cause
  // (quota, configuration, upstream failure, …). FastAPI validation errors use
  // an array `detail`, which we ignore in favor of the generated message.
  function describeHttpError(status, detail) {
    const provided =
      typeof detail === "string" && detail.trim() ? detail.trim().slice(0, 300) : null;

    if (status === 429) {
      return {
        kind: "rate_limit",
        message:
          provided ||
          "The AI service is rate-limited right now. Wait a moment before trying again."
      };
    }
    if (status === 401 || status === 403) {
      return {
        kind: "auth",
        message:
          provided ||
          "The server refused the request (unauthorized). Check the backend configuration."
      };
    }
    if (status === 404) {
      return {
        kind: "endpoint",
        message: provided || "Chat endpoint not found. Check API_URL in config.js."
      };
    }
    if (status === 503) {
      return {
        kind: "unavailable",
        message: provided || "The AI service is temporarily unavailable. Please try again later."
      };
    }
    if (status >= 500) {
      return {
        kind: "server",
        message:
          provided ||
          "The AI service had a problem (HTTP " +
            status +
            "). It may be overloaded or out of quota — try again in a moment."
      };
    }
    return {
      kind: "request",
      message: provided || "The request was rejected (HTTP " + status + "). Please try again."
    };
  }

  function describeNetworkError(offline) {
    if (offline) {
      return { kind: "offline", message: "You appear to be offline. Check your connection and try again." };
    }
    return { kind: "network", message: "Couldn't reach the server. Check your connection and try again." };
  }

  function describeTimeout() {
    return {
      kind: "timeout",
      message: "The server took too long to respond. Try again in a moment."
    };
  }

  function describeStopped() {
    return { kind: "stopped", message: "Response stopped." };
  }

  // ---------- formatting ----------

  function formatClock(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (_) {
      return "";
    }
  }

  function formatRelative(ts, now) {
    const reference = typeof now === "number" ? now : Date.now();
    const diff = Math.max(0, reference - ts);
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return "now";
    if (minutes < 60) return minutes + "m";
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + "h";
    const days = Math.floor(hours / 24);
    if (days < 7) return days + "d";
    try {
      return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
    } catch (_) {
      return "";
    }
  }

  function formatSpeed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    return ms < 1000 ? Math.round(ms) + "ms" : (ms / 1000).toFixed(1) + "s";
  }

  function conversationToMarkdown(convo) {
    const title = (convo && convo.title) || "Chat";
    const lines = ["# " + title, ""];
    const list = (convo && convo.messages) || [];
    for (const m of list) {
      lines.push(m.role === "user" ? "**You:** " + m.content : "**ZENTRA:** " + m.content, "");
    }
    return lines.join("\n");
  }

  return {
    escapeHtml,
    sanitizeUrl,
    renderInline,
    renderMarkdown,
    trimHistory,
    toApiHistory,
    deriveTitle,
    createId,
    sanitizeMessages,
    sanitizeStoredState,
    migrateLegacyChat,
    describeHttpError,
    describeNetworkError,
    describeTimeout,
    describeStopped,
    formatClock,
    formatRelative,
    formatSpeed,
    conversationToMarkdown
  };
});
