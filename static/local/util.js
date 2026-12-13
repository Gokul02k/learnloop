// LearnLoop on-device engine: shared namespace, errors and small helpers.
// Every file in this folder attaches to one global object, LL, and runs in the app's
// WebView and in Node (tests).
(function (root) {
  "use strict";
  const LL = (root.LL = root.LL || {});

  /** A problem the learner can act on; its message is shown in the app. */
  class UserError extends Error {}
  class LLMError extends Error {}
  LL.UserError = UserError;
  LL.LLMError = LLMError;

  /** Parse the JSON value that starts at `start` and ignore whatever follows it. */
  LL.firstJson = function (text, start) {
    const open = text[start], close = open === "{" ? "}" : "]";
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
    throw new SyntaxError("Unterminated JSON");
  };

  /** Local calendar day as YYYY-MM-DD. */
  LL.today = function () {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  /** HTTP used by the AI and YouTube clients: (method, url, headers, body) -> {status, body}.
   *  The Android app replaces this with its native bridge, which has no cross-origin limits. */
  LL.http = async function (method, url, headers, body) {
    const res = await fetch(url, { method, headers, body: body || undefined });
    return { status: res.status, body: await res.text() };
  };
})(typeof self !== "undefined" ? self : globalThis);
