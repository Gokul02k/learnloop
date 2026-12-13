// Starts the on-device engine when the page runs inside the LearnLoop Android app.
// The app injects window.LearnLoopNative (a message channel to native code). Without it,
// this file does nothing and the page talks to the Python server as usual.
(function () {
  "use strict";
  const native = window.LearnLoopNative;
  if (!native) return;
  const LL = window.LL;

  // ---- native bridge: JSON requests with an id, answered asynchronously ----------------
  const pending = new Map();
  let lastId = 0;
  native.onmessage = (event) => {
    let reply;
    try { reply = JSON.parse(event.data); } catch { return; }
    const resolve = pending.get(reply.id);
    if (resolve) { pending.delete(reply.id); resolve(reply); }
  };
  function call(op, args) {
    return new Promise((resolve) => {
      const id = String(++lastId);
      pending.set(id, resolve);
      native.postMessage(JSON.stringify({ id, op, ...args }));
    });
  }

  // Network requests go through native code: a web page may not read YouTube or call most
  // AI providers directly.
  LL.http = async (method, url, headers, body) => {
    const reply = await call("http", { method, url, headers: headers || {}, body: body || "" });
    if (reply.error) throw new Error(reply.error);
    return { status: reply.status, body: reply.body };
  };

  // ---- storage: one state document in IndexedDB --------------------------------------
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("learnloop", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function tx(db, mode, run) {
    return new Promise((resolve, reject) => {
      const t = db.transaction("kv", mode);
      const req = run(t.objectStore("kv"));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => reject(t.error);
    });
  }

  const ready = (async () => {
    let db = null, state = null;
    try {
      db = await openDb();
      state = await tx(db, "readonly", (s) => s.get("state"));
    } catch (e) {
      console.error("LearnLoop storage is unavailable; progress will not be kept.", e);
    }
    state = state || LL.newState();
    const engine = new LL.Engine({ state });
    const save = async () => { if (db) await tx(db, "readwrite", (s) => s.put(state, "state")); };
    return LL.makeRouter(engine, save);
  })();

  LL.local = {
    handle: async (method, path, body) => (await ready)(method, path, body),
    info: () => call("info", {}),
    openUrl: (url) => call("open", { url }),
    /** Let the learner choose where to save a backup. Resolves {ok} or {cancelled}. */
    exportFile: async () => {
      const { text } = await (await ready)("GET", "/api/export");
      const reply = await call("export", { name: `learnloop-backup-${LL.today()}.json`, text });
      if (reply.error) throw new Error(reply.error);
      return reply;
    },
    /** Let the learner choose a backup and load it. Resolves {ok} or {cancelled}. */
    importFile: async () => {
      const reply = await call("import", {});
      if (reply.error) throw new Error(reply.error);
      if (reply.cancelled) return reply;
      await (await ready)("POST", "/api/import", { text: reply.text });
      return { ok: true };
    },
  };
})();
