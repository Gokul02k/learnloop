// Small pieces of logic for the Android app's own features: in-app updates and the daily
// study reminder. Kept free of browser and native calls so they can be tested in Node.
(function (root) {
  "use strict";
  const LL = root.LL;

  /** Compare the installed build with the published version.json. */
  function updateStatus(installedCode, manifestText) {
    let m;
    try { m = JSON.parse(manifestText); } catch { m = null; }
    if (!m || !Number.isInteger(m.versionCode)) throw new Error("Could not read the update information. Try again later.");
    return { available: m.versionCode > installedCode, build: m.build ?? null,
      notes: String(m.notes || "").split("\n")[0].trim(), versionCode: m.versionCode };
  }

  /** The line shown in the daily reminder, from the app's /api/state. */
  function reminderText(state) {
    const parts = [];
    const path = (state.paths || []).find((p) => p.done < p.total);
    if (path) parts.push(`Continue “${path.topic}”: lesson ${path.done + 1} of ${path.total}.`);
    const due = (state.stats || {}).due_reviews || 0;
    if (due) parts.push(`${due} review question${due === 1 ? " is" : "s are"} waiting.`);
    return parts.join(" ") || "Pick a topic and start a learning path.";
  }

  /** "07:05" -> {hour, minute}, or null when it is not a 24-hour time. */
  function parseTime(value) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value == null ? "" : value));
    return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
  }

  const formatTime = (hour, minute) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  LL.device = { updateStatus, reminderText, parseTime, formatTime };
})(typeof self !== "undefined" ? self : globalThis);
