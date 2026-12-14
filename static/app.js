"use strict";
const $app = document.getElementById("app");
let STATE = null;
let renderToken = 0; // discards results of a screen the learner has already left

// ---- helpers --------------------------------------------------------------------------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(method, path, body) {
  // Inside the Android app the engine runs on the device; otherwise the Python server answers.
  if (window.LL && LL.local) return LL.local.handle(method, path, body);
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON reply */ }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 3200);
}

function show(...nodes) {
  $app.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false));
  window.scrollTo(0, 0);
}
function loading(msg) {
  show(h("div", { class: "loading" }, h("div", { class: "spinner" }), h("p", {}, msg),
    h("p", { class: "muted small" }, "This can take up to a minute.")));
}
// retry: what "Try again" does; by default it reloads the current screen.
function failure(err, backHref, retry) {
  show(h("div", { class: "notice error" }, h("strong", {}, "That didn't work. "), err.message),
    h("div", { class: "row" },
      h("button", { class: "primary", onclick: retry || route }, "Try again"),
      h("a", { class: "btn", href: backHref || "#/" }, "Back")));
}
function minutes(s) { return s ? `${Math.round(s / 60)} min` : ""; }

async function refresh() {
  STATE = await api("GET", "/api/state");
  if (onDevice()) LL.local.syncStudy(STATE); // keeps the daily reminder's text current
  const s = STATE.stats;
  document.getElementById("stats").replaceChildren(
    // .long parts are hidden on phone-width screens to keep the header on one row.
    h("span", { class: "chip", title: "Days in a row" }, "🔥 ", h("b", {}, s.streak), h("span", { class: "long" }, " day streak")),
    h("span", { class: "chip", title: `Level ${s.level}, ${s.xp} XP in total` },
      h("span", { class: "long" }, "Level "), h("span", { class: "short" }, "Lv "), h("b", {}, s.level), ` · ${s.xp} XP`));
  const nav = document.getElementById("nav-review");
  nav.replaceChildren("Review", s.due_reviews ? h("span", { class: "badge" }, s.due_reviews) : "");
}

// ---- question widgets -----------------------------------------------------------------
// Each returns {el, value()}; value() is undefined until the learner has answered.
function widget(q, onChange, onAuto) {
  let value;
  const set = (v) => { value = v; onChange(); };
  let el;
  if (q.type === "mcq" || q.type === "tf") {
    const opts = q.type === "mcq" ? q.options.map((o, i) => [o, i]) : [["True", true], ["False", false]];
    el = h("div", { class: "options" + (q.type === "tf" ? " tf" : "") });
    for (const [label, v] of opts) {
      const b = h("button", { type: "button", onclick: () => {
        el.querySelectorAll("button").forEach((x) => x.classList.remove("sel"));
        b.classList.add("sel"); set(v);
      } }, label);
      el.append(b);
    }
  } else if (q.type === "fill") {
    const input = h("input", { type: "text", placeholder: "Type the missing word", autocomplete: "off",
      oninput: () => set(input.value.trim() ? input.value : undefined) });
    el = h("div", {}, input);
    setTimeout(() => input.focus(), 0);
  } else if (q.type === "order") {
    const items = q.items.slice();
    el = h("div", {});
    const draw = (moved) => {
      el.replaceChildren(...items.map((item, i) => h("div", { class: "order-item" },
        h("span", {}, `${i + 1}. ${item}`),
        h("button", { type: "button", disabled: i === 0, "aria-label": "Move up",
          onclick: () => { [items[i - 1], items[i]] = [items[i], items[i - 1]]; draw(true); } }, "↑"),
        h("button", { type: "button", disabled: i === items.length - 1, "aria-label": "Move down",
          onclick: () => { [items[i + 1], items[i]] = [items[i], items[i + 1]]; draw(true); } }, "↓"))));
      value = items.slice(); // the shown order is already an answer
      if (moved) onChange();
    };
    draw(false);
  } else if (q.type === "match") {
    const picks = {};
    el = h("div", {}, q.left.map((left) => {
      const sel = h("select", { "aria-label": `Match for ${left}`, onchange: () => {
        picks[left] = sel.value;
        set(q.left.every((l) => picks[l]) ? { ...picks } : undefined);
      } }, h("option", { value: "" }, "Choose…"), q.right.map((r) => h("option", { value: r }, r)));
      return h("div", { class: "match-row" }, h("b", {}, left), sel);
    }));
  } else { // flash: self-graded
    const reveal = h("button", { type: "button", class: "primary", onclick: () => {
      reveal.replaceWith(h("div", {}, h("div", { class: "flash-back" }, q.back),
        h("p", { class: "muted small" }, "Did you know it?"),
        h("div", { class: "row" },
          h("button", { type: "button", class: "primary", onclick: () => onAuto(true) }, "I knew it"),
          h("button", { type: "button", onclick: () => onAuto(false) }, "Not yet"))));
    } }, "Show answer");
    el = h("div", {}, reveal);
  }
  return { el, value: () => value };
}

// Runs questions one at a time. check(item, answer) -> {correct, answer, explanation}.
function runQuestions(items, { title, check, done, exitHref }) {
  const answers = [];
  let index = 0;
  const step = () => {
    if (index >= items.length) return done(answers);
    const item = items[index], q = item.question;
    const foot = h("div", { class: "row quiz-foot" });
    const box = h("div", {});
    const btn = h("button", { class: "primary", disabled: true }, "Check");
    const submit = async (answer) => {
      btn.disabled = true;
      box.querySelectorAll("button, input, select").forEach((x) => { x.disabled = true; });
      let fb;
      try { fb = await check(item, answer); } catch (e) { toast(e.message); btn.disabled = false; return; }
      answers.push({ item, answer, correct: fb.correct });
      const isFlash = q.type === "flash";
      box.append(h("div", { class: "feedback " + (fb.correct ? "ok" : "no") },
        h("strong", {}, fb.correct ? (isFlash ? "Nice." : "Correct!") : (isFlash ? "It will come back in review." : "Not quite.")),
        !fb.correct && !isFlash ? h("div", {}, "Answer: ", fb.answer) : null,
        fb.explanation ? h("div", { class: "small" }, fb.explanation) : null,
        fb.next_in_days ? h("div", { class: "small muted" }, `Next review in ${fb.next_in_days} day${fb.next_in_days === 1 ? "" : "s"}.`) : null));
      const next = h("button", { class: "primary", onclick: () => { index += 1; step(); } },
        index + 1 < items.length ? "Next" : "Finish");
      foot.replaceChildren(next);
      next.focus();
    };
    const w = widget(q, () => { btn.disabled = w.value() === undefined; }, submit);
    btn.disabled = w.value() === undefined;
    btn.onclick = () => submit(w.value());
    box.append(h("div", { class: "q-prompt" }, q.type === "flash" ? q.front : q.prompt), w.el);
    if (q.type !== "flash") foot.append(btn);
    show(
      h("div", { class: "row spread" }, h("span", { class: "muted small" }, `${title} · ${index + 1} of ${items.length}`),
        h("a", { class: "small", href: exitHref }, "Exit")),
      h("div", { class: "bar", style: "margin:8px 0 18px" }, h("i", { style: `width:${(index / items.length) * 100}%` })),
      h("div", { class: "card" }, item.context ? h("p", { class: "muted small" }, item.context) : null, box, foot));
  };
  step();
}

// ---- screens --------------------------------------------------------------------------
async function home() {
  await refresh();
  const { paths, stats, ai_enabled } = STATE;
  const topic = h("input", { id: "topic", placeholder: "e.g. SQL for data analysis, music theory, Kubernetes", required: true });
  const goal = h("input", { id: "goal", placeholder: "What do you want to be able to do? (optional)" });
  const level = h("select", { id: "level" }, ["beginner", "intermediate", "advanced"].map((l) =>
    h("option", { value: l }, l[0].toUpperCase() + l.slice(1))));
  const form = h("form", { class: "card", onsubmit: (e) => {
    e.preventDefault();
    startPath({ topic: topic.value, goal: goal.value, level: level.value });
  } },
    h("h2", {}, "Start a new path"),
    h("div", { class: "field-row" },
      h("div", {}, h("label", { for: "topic" }, "What do you want to learn?"), topic),
      h("div", {}, h("label", { for: "level" }, "Your level"), level)),
    h("label", { for: "goal" }, "Your goal"), goal,
    h("div", { class: "row", style: "margin-top:16px" }, h("button", { class: "primary" }, "Build my path")));
  show(
    !ai_enabled ? h("div", { class: "notice" }, h("strong", {}, "Demo mode. "),
      "No AI model is connected, so paths are generic and quizzes are simple fill-in-the-word checks. ",
      h("a", { href: "#/settings" }, "Connect an AI model"), " for real lesson plans and quizzes.") : null,
    stats.due_reviews ? h("div", { class: "card row spread" },
      h("div", {}, h("h3", {}, `${stats.due_reviews} question${stats.due_reviews === 1 ? "" : "s"} to review`),
        h("span", { class: "muted small" }, "Questions you missed come back here until they stick.")),
      h("a", { class: "btn primary", href: "#/review" }, "Review now")) : null,
    paths.length ? h("h2", {}, "Your paths") : null,
    paths.length ? h("div", { class: "grid", style: "margin-bottom:24px" }, paths.map((p) =>
      h("a", { class: "card path-card", href: `#/path/${p.id}` },
        h("span", { class: "tag" }, p.status === "completed" ? "Completed" : p.level),
        h("h3", { style: "margin-top:8px" }, p.topic),
        h("div", { class: "bar" }, h("i", { style: `width:${p.total ? (p.done / p.total) * 100 : 0}%` })),
        h("div", { class: "muted small", style: "margin-top:6px" }, `${p.done} of ${p.total} lessons done`)))) : null,
    form);
}

async function startPath(input) {
  const token = ++renderToken;
  try {
    let placement = { token: null, questions: [] };
    if (STATE.ai_enabled) {
      loading("Writing a quick level check…");
      placement = await api("POST", "/api/placement", input);
      if (token !== renderToken) return;
    }
    const build = async (extra) => {
      loading("Planning your path…");
      const path = await api("POST", "/api/paths", { ...input, ...extra });
      location.hash = `#/path/${path.id}`;
    };
    if (!placement.questions.length) return await build({});
    const picks = placement.questions.map(() => undefined);
    const go = h("button", { class: "primary", disabled: true,
      onclick: () => build({ placement_token: placement.token, answers: picks }).catch((e) => failure(e)) }, "Build my path");
    show(h("h1", {}, "Quick level check"),
      h("p", { class: "muted" }, "Three questions so the path starts at the right place. Guessing is fine."),
      placement.questions.map((q, i) => {
        const w = widget(q, () => { picks[i] = w.value(); go.disabled = picks.some((p) => p === undefined); });
        return h("div", { class: "card" }, h("div", { class: "q-prompt" }, `${i + 1}. ${q.prompt}`), w.el);
      }),
      h("div", { class: "row" }, go,
        h("button", { class: "ghost", onclick: () => build({}).catch((e) => failure(e)) }, "Skip the check")));
  } catch (e) { failure(e); }
}

let editingPath = null; // id of the path whose edit controls are showing

async function pathScreen(id) {
  await refresh();
  drawPath(await api("GET", `/api/paths/${id}`));
}

function drawPath(p) {
  const id = p.id, editing = editingPath === String(id);
  const done = p.lessons.filter((l) => l.status === "passed" || l.status === "skipped").length;
  const current = p.lessons.find((l) => l.status === "available");
  // Every edit returns the updated path, so the screen redraws without another request.
  const edit = (method, path, body) => async () => {
    try { drawPath(await api(method, path, body)); refresh(); } catch (e) { toast(e.message); }
  };
  const statusText = (l) => l.status === "locked" ? "Locked"
    : l.status === "skipped" ? "Skipped"
    : l.status === "passed" ? `Passed · best ${l.best_pct}%`
    : l.attempts ? `Best so far ${l.best_pct}% · needs 70%` : "Ready to start";
  const origin = (l) => l.origin === "user" ? h("span", { class: "tag soft" }, "Added by you")
    : l.origin === "catchup" ? h("span", { class: "tag soft" }, "Catch-up") : null;
  const controls = (l, i) => {
    const remove = l.origin !== "plan" ? h("button", { class: "danger", onclick: () => {
      if (confirm(`Remove "${l.title}" and its quiz progress?`)) edit("DELETE", `/api/lessons/${l.id}`)();
    } }, "Remove") : null;
    if (l.status === "passed") return remove ? h("div", { class: "row edit-row" }, remove) : null;
    const above = p.lessons[i - 1], below = p.lessons[i + 1];
    return h("div", { class: "row edit-row" },
      l.status === "skipped"
        ? h("button", { onclick: edit("POST", `/api/lessons/${l.id}/restore`, {}) }, "Restore")
        : h("button", { onclick: edit("POST", `/api/lessons/${l.id}/skip`, {}) }, "Skip"),
      h("button", { "aria-label": `Move ${l.title} up`, disabled: !above || above.status === "passed",
        onclick: edit("POST", `/api/lessons/${l.id}/move`, { direction: "up" }) }, "↑"),
      h("button", { "aria-label": `Move ${l.title} down`, disabled: !below || below.status === "passed",
        onclick: edit("POST", `/api/lessons/${l.id}/move`, { direction: "down" }) }, "↓"),
      remove);
  };
  let addForm = null;
  if (editing) {
    const title = h("input", { id: "new-title", maxLength: 120, required: true, placeholder: "e.g. Decorators" });
    // A new topic may only go after the lesson in progress, so it never locks that lesson.
    const spots = current ? p.lessons.filter((l) => l.position >= current.position) : [];
    const after = h("select", { id: "new-after" },
      spots.map((l) => h("option", { value: l.id }, `After ${l.position + 1}. ${l.title}`)),
      h("option", { value: "" }, "At the end"));
    after.value = "";
    addForm = h("form", { class: "card", style: "margin-top:8px", onsubmit: (e) => {
      e.preventDefault();
      edit("POST", `/api/paths/${id}/lessons`, { title: title.value, after: after.value ? Number(after.value) : null })();
    } },
      h("h3", {}, "Add a topic"),
      h("p", { class: "muted small" }, "Its video and quiz are made when you open it."),
      h("div", { class: "field-row" },
        h("div", {}, h("label", { for: "new-title" }, "Topic"), title),
        h("div", {}, h("label", { for: "new-after" }, "Where"), after)),
      h("div", { class: "row", style: "margin-top:14px" }, h("button", { class: "primary" }, "Add topic")));
  }
  show(
    h("a", { class: "small", href: "#/" }, "← All paths"),
    h("div", { class: "row spread", style: "margin-top:8px" },
      h("h1", { style: "margin:0" }, p.topic),
      h("div", { class: "row" },
        h("button", { class: editing ? "primary" : "", onclick: () => {
          editingPath = editing ? null : String(id); drawPath(p);
        } }, editing ? "Done editing" : "Edit path"),
        h("button", { class: "ghost danger", onclick: async () => {
          if (!confirm(`Delete the path "${p.topic}" and its progress?`)) return;
          await api("DELETE", `/api/paths/${id}`);
          location.hash = "#/";
        } }, "Delete path"))),
    p.goal ? h("p", { class: "muted" }, p.goal) : null,
    h("div", { class: "row" }, h("span", { class: "tag" }, p.level),
      h("span", { class: "muted small" }, `${done} of ${p.lessons.length} lessons done`)),
    p.status === "completed" ? h("div", { class: "notice", style: "margin-top:16px" },
      h("strong", {}, "Path complete. "), "Keep doing reviews so it sticks.") : null,
    editing ? h("p", { class: "muted small", style: "margin-top:16px" },
      "Skip what you don't need, reorder what's left, or add your own topics. Editing uses no AI.") : null,
    h("ol", { class: "trail" + (editing ? " editing" : "") }, p.lessons.map((l, i) => h("li", { class: `stop ${l.status}` },
      h("div", { class: "node", "aria-hidden": "true" }, l.status === "passed" ? "✓" : l.status === "skipped" ? "⤼" : l.position + 1),
      h("div", { class: "body" },
        l.status === "locked" ? h("div", { style: "font-weight:700" }, l.title)
          : h("a", { class: "title", href: `#/lesson/${l.id}` }, l.title),
        l.objective ? h("div", { class: "small muted" }, l.objective) : null,
        h("div", { class: "small row", style: "gap:8px" }, statusText(l), origin(l)),
        editing ? controls(l, i) : null)))),
    addForm);
}

async function lessonScreen(id) {
  const token = ++renderToken;
  let l = await api("GET", `/api/lessons/${id}`);
  if (l.needs_prepare) {
    loading(l.video ? "Writing your quiz…" : "Finding the best video and writing your quiz…");
    l = await api("POST", `/api/lessons/${id}/prepare`, {});
    if (token !== renderToken) return;
  }
  const act = (msg, path, body) => async () => {
    const t = ++renderToken;
    loading(msg);
    try { await api("POST", path, body || {}); if (t === renderToken) route(); }
    catch (e) { if (t === renderToken) failure(e, `#/path/${l.path_id}`); }
  };
  const link = h("input", { placeholder: "Paste a YouTube link", "aria-label": "YouTube link" });
  show(
    h("a", { class: "small", href: `#/path/${l.path_id}` }, "← Back to path"),
    h("h1", { style: "margin-top:8px" }, `${l.position + 1}. ${l.title}`),
    h("p", { class: "muted" }, l.objective),
    h("div", { class: "video" }, h("iframe", {
      src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(l.video.id)}?rel=0`,
      title: l.video.title, allowfullscreen: true,
      allow: "accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen" })),
    h("div", { class: "card" },
      h("h3", {}, l.video.title),
      h("p", { class: "muted small" }, [l.video.channel, minutes(l.video.duration_s)].filter(Boolean).join(" · "), " · ",
        h("a", { href: `https://www.youtube.com/watch?v=${encodeURIComponent(l.video.id)}`, target: "_blank", rel: "noopener" }, "Open on YouTube")),
      l.video.reason ? h("p", { class: "small" }, h("strong", {}, "Why this video: "), l.video.reason) : null,
      l.summary ? h("p", {}, l.summary) : null,
      l.key_points.length ? h("ul", { class: "points" }, l.key_points.map((p) => h("li", {}, p))) : null,
      h("div", { class: "row", style: "margin-top:12px" },
        h("a", { class: "btn primary", href: `#/quiz/${id}` }, `Take the quiz (${l.question_count} questions)`),
        l.status === "passed" ? h("span", { class: "muted small" }, `Passed · best ${l.best_pct}%`) : null)),
    l.note ? h("div", { class: "card note" }, h("h3", {}, "Lesson note"), renderNote(l.note)) : null,
    tutorCard(l),
    h("details", { class: "card" }, h("summary", {}, "Not the right video?"),
      h("div", { class: "row", style: "margin-top:12px" },
        h("button", { onclick: act("Finding a different video…", `/api/lessons/${id}/swap`) }, "Find a different video")),
      h("form", { class: "row", style: "margin-top:12px", onsubmit: (e) => {
        e.preventDefault();
        act("Reading that video and writing a quiz…", `/api/lessons/${id}/video`, { url: link.value })();
      } }, h("div", { style: "flex:1;min-width:200px" }, link), h("button", {}, "Use my video"))));
}

// A note is plain text: "## " starts a heading, "- " a bullet, anything else a paragraph.
function renderNote(text) {
  const out = [];
  let list = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    if (line.startsWith("- ")) {
      if (!list) { list = h("ul", { class: "points" }); out.push(list); }
      list.append(h("li", {}, line.slice(2)));
      continue;
    }
    list = null;
    out.push(/^#+\s/.test(line) ? h("h4", {}, line.replace(/^#+\s+/, "")) : h("p", {}, line));
  }
  return out;
}

function tutorCard(l) {
  const log = h("div", { class: "chat", "aria-live": "polite" });
  const draw = (messages) => {
    log.replaceChildren(...messages.map((m) => h("div", { class: `msg ${m.role}` }, m.content)));
    log.hidden = !messages.length;
    log.scrollTop = log.scrollHeight;
  };
  draw(l.chat);
  if (!l.ai_enabled) {
    return h("div", { class: "card" }, h("h3", {}, "Ask the tutor"),
      h("p", { class: "muted" }, "The tutor needs an AI model. ", h("a", { href: "#/settings" }, "Connect one in Settings.")));
  }
  const input = h("input", { maxLength: 2000, placeholder: "Ask about this lesson…", "aria-label": "Question for the tutor" });
  const send = h("button", { class: "primary" }, "Send");
  const clear = h("button", { type: "button", class: "ghost", onclick: async () => {
    try { draw((await api("DELETE", `/api/lessons/${l.id}/tutor`)).messages); l.chat = []; } catch (e) { toast(e.message); }
  } }, "Clear chat");
  return h("div", { class: "card" }, h("h3", {}, "Ask the tutor"),
    h("p", { class: "muted small" }, "It explains and gives hints from the lesson note. It won't hand you quiz answers."),
    log,
    h("form", { class: "row", onsubmit: async (e) => {
      e.preventDefault();
      const message = input.value.trim();
      if (!message) return;
      send.disabled = true; send.textContent = "Thinking…";
      try {
        l.chat = (await api("POST", `/api/lessons/${l.id}/tutor`, { message })).messages;
        draw(l.chat); input.value = "";
      } catch (err) { toast(err.message); }
      send.disabled = false; send.textContent = "Send"; input.focus();
    } }, h("div", { style: "flex:1;min-width:200px" }, input), send, clear));
}

async function quizScreen(id) {
  const [lesson, { questions }] = await Promise.all([
    api("GET", `/api/lessons/${id}`), api("GET", `/api/lessons/${id}/quiz`)]);
  if (!questions.length) { location.hash = `#/lesson/${id}`; return; }
  runQuestions(questions.map((q) => ({ question: q })), {
    title: lesson.title, exitHref: `#/lesson/${id}`,
    check: (item, answer) => api("POST", "/api/check", { question_id: item.question.id, answer }),
    done: async (answers) => {
      const body = { answers: Object.fromEntries(answers.map((a) => [a.item.question.id, a.answer])) };
      try { resultScreen(id, await api("POST", `/api/lessons/${id}/submit`, body)); }
      catch (e) { failure(e, `#/lesson/${id}`); }
    },
  });
}

function resultScreen(id, r) {
  refresh();
  const requiz = async () => {
    loading("Writing new questions…");
    try { await api("POST", `/api/lessons/${id}/requiz`, {}); location.hash = `#/quiz/${id}`; route(); }
    catch (e) { failure(e, `#/lesson/${id}`, requiz); }
  };
  const catchUp = async () => {
    loading("Planning a catch-up lesson…");
    try { location.hash = `#/lesson/${(await api("POST", `/api/lessons/${id}/catchup`, {})).lesson_id}`; }
    catch (e) { failure(e, `#/lesson/${id}`, catchUp); }
  };
  const missed = r.results.filter((x) => !x.correct);
  const plural = `${missed.length} missed question${missed.length === 1 ? "" : "s"}`;
  // Demo mode keeps only missed questions for review (reviews_all is false).
  const reviewNote = missed.length
    ? `${plural} will come back in Review from tomorrow${r.reviews_all ? "; the rest return later." : "."}`
    : r.reviews_all ? "These questions will come back in Review in a few days so they stick." : null;
  show(
    h("div", { class: "card", style: "text-align:center" },
      h("div", { class: "score " + (r.passed ? "pass" : "fail") }, `${r.pct}%`),
      h("h2", { style: "margin-top:10px" }, r.path_completed ? "Path complete!" : r.passed ? "Lesson passed" : "Not there yet"),
      h("p", { class: "muted" }, `${r.correct} of ${r.total} correct · +${r.xp} XP`,
        r.passed ? "" : ` · you need ${r.pass_pct}% to unlock the next lesson`),
      reviewNote ? h("p", { class: "small muted" }, reviewNote) : null,
      h("div", { class: "row", style: "justify-content:center;margin-top:8px" },
        r.passed && r.next_lesson_id ? h("a", { class: "btn primary", href: `#/lesson/${r.next_lesson_id}` }, "Next lesson") : null,
        !r.passed ? h("a", { class: "btn primary", href: `#/lesson/${id}` }, "Rewatch the video") : null,
        r.can_catch_up ? h("button", { onclick: catchUp }, "Add a catch-up lesson") : null,
        h("button", { onclick: requiz }, r.passed ? "Practise with new questions" : "Retry with new questions"),
        h("a", { class: "btn", href: `#/path/${r.path_id}` }, "Back to path"))),
    h("div", { class: "card" }, h("h3", {}, "Your answers"), r.results.map((x) =>
      h("div", { class: "result-item" },
        h("div", {}, h("span", { class: "mark " + (x.correct ? "ok" : "no") }, x.correct ? "✓" : "✗"), x.prompt),
        !x.correct ? h("div", { class: "small" }, "Answer: ", x.answer) : null,
        x.explanation ? h("div", { class: "small muted" }, x.explanation) : null))));
}

async function reviewScreen() {
  await refresh();
  const { cards } = await api("GET", "/api/review");
  if (!cards.length) {
    show(h("div", { class: "card", style: "text-align:center;padding:48px 20px" },
      h("h2", {}, "Nothing to review today"),
      h("p", { class: "muted" }, "Every quiz question comes back here: missed ones the next day, the rest after a few days, then at growing intervals."),
      h("a", { class: "btn primary", href: "#/" }, "Back to paths")));
    return;
  }
  runQuestions(cards.map((c) => ({ question: c.question, card_id: c.card_id, context: `${c.topic} · ${c.lesson}` })), {
    title: "Review", exitHref: "#/",
    check: (item, answer) => api("POST", `/api/review/${item.card_id}`, { answer }),
    done: async (answers) => {
      await refresh();
      const right = answers.filter((a) => a.correct).length;
      show(h("div", { class: "card", style: "text-align:center;padding:40px 20px" },
        h("div", { class: "score pass" }, `${right}/${answers.length}`),
        h("h2", { style: "margin-top:10px" }, "Review done"),
        h("p", { class: "muted" }, "Missed ones return tomorrow; the rest come back later."),
        h("a", { class: "btn primary", href: "#/" }, "Back to paths")));
    },
  });
}

async function settingsScreen() {
  await refresh();
  const s = STATE.settings, presets = STATE.presets;
  const provider = h("select", { id: "provider" }, h("option", { value: "" }, "None (demo mode)"),
    Object.entries(presets).map(([k, p]) => h("option", { value: k }, p.label)));
  provider.value = s.provider;
  const baseUrl = h("input", { id: "base_url", value: s.base_url, placeholder: "https://…/v1" });
  const apiKey = h("input", { id: "api_key", type: "password", autocomplete: "off" });
  const model = h("input", { id: "model", value: s.model, list: "models", autocomplete: "off" });
  const models = h("datalist", { id: "models" });
  const ytKey = h("input", { id: "youtube_key", type: "password", autocomplete: "off",
    placeholder: s.has_youtube_key ? "Saved. Leave blank to keep it." : "Optional" });
  const hint = h("p", { class: "muted small" });
  const urlRow = h("div", {}, h("label", { for: "base_url" }, "Base URL"), baseUrl);
  const sync = (fill) => {
    const p = provider.value;
    if (fill) baseUrl.value = (presets[p] || {}).base_url || "";
    urlRow.hidden = !p || p === "anthropic";
    apiKey.placeholder = s.has_api_key && p === s.provider ? "Saved. Leave blank to keep it."
      : p === "ollama" ? "Not needed for Ollama" : p === "anthropic" ? "Blank uses the key from your environment" : "Paste your API key";
    model.placeholder = p === "anthropic" ? "claude-opus-5-5 (default)" : "Load the list, then pick one";
    hint.textContent = {
      gemini: "Create a free key in Google AI Studio, paste it here, then load the model list.",
      ollama: "Install Ollama, pull a model, and keep it running. Free and private, but slow without a GPU.",
      anthropic: "Best quality. Every course and quiz is billed to your Anthropic account.",
      openrouter: "Pay per use, many models.", groq: "Fast hosted open models with a free tier.",
      custom: "Any server that speaks the OpenAI chat completions format.",
    }[p] || "Without an AI model the app runs in demo mode.";
  };
  provider.onchange = () => sync(true);
  sync(false);
  const body = () => ({ provider: provider.value, base_url: baseUrl.value, model: model.value,
    api_key: apiKey.value, youtube_key: ytKey.value });
  show(h("h1", {}, "Settings"),
    h("form", { class: "card", onsubmit: async (e) => {
      e.preventDefault();
      try { await api("POST", "/api/settings", body()); toast("Settings saved"); route(); }
      catch (err) { toast(err.message); }
    } },
      h("h2", {}, "AI model"),
      h("p", { class: "muted small" }, "Plans your path, picks videos and writes quizzes."),
      h("label", { for: "provider" }, "Provider"), provider, hint, urlRow,
      h("label", { for: "api_key" }, "API key"), apiKey,
      h("label", { for: "model" }, "Model"),
      h("div", { class: "row" }, h("div", { style: "flex:1;min-width:200px" }, model, models),
        h("button", { type: "button", onclick: async () => {
          try {
            const { models: list } = await api("POST", "/api/models", body());
            models.replaceChildren(...list.map((m) => h("option", { value: m })));
            toast(list.length ? `${list.length} models found. Pick one in the Model box.` : "The provider listed no models.");
            model.focus();
          } catch (err) { toast(err.message); }
        } }, "Load model list")),
      h("h2", { style: "margin-top:28px" }, "YouTube search"),
      h("p", { class: "muted small" }, "Optional. With a free YouTube Data API key (Google Cloud console) search is reliable. ",
        "Without one the app reads YouTube's public results page, which usually works but can break."),
      h("label", { for: "youtube_key" }, "YouTube Data API key"), ytKey,
      h("div", { class: "row", style: "margin-top:20px" }, h("button", { class: "primary" }, "Save settings"))),
    onDevice() ? reminderCard() : null,
    onDevice() ? deviceCard() : null,
    h("p", { class: "muted small" }, onDevice()
      ? "Keys and progress are stored only on this device. Keys are sent only to the provider you choose."
      : "Keys are stored only in this app's data folder on your computer and are sent only to the provider you choose."));
}

// True inside the Android app, where the engine runs on the device.
function onDevice() { return Boolean(window.LL && LL.local); }

// Daily study reminder, shown only in the Android app.
function reminderCard() {
  const on = h("input", { type: "checkbox", id: "remind-on", style: "width:auto" });
  const time = h("input", { type: "time", id: "remind-time", value: "19:00" });
  const note = h("p", { class: "muted small", style: "margin-top:10px" });
  const describe = (r) => {
    note.textContent = !r.enabled ? "No reminder is set."
      : !r.allowed ? "Notifications are turned off for LearnLoop. Allow them in Android's settings to get the reminder."
      : `You'll get a reminder every day at ${LL.device.formatTime(r.hour, r.minute)}, unless you've already studied that day.`;
  };
  LL.local.getReminder().then((r) => {
    on.checked = Boolean(r.enabled);
    if (Number.isInteger(r.hour)) time.value = LL.device.formatTime(r.hour, r.minute);
    describe(r);
  });
  return h("form", { class: "card", onsubmit: async (e) => {
    e.preventDefault();
    const t = LL.device.parseTime(time.value);
    if (!t) { toast("Choose a time for the reminder."); return; }
    await LL.local.setReminder(on.checked, t.hour, t.minute);
    toast(on.checked ? "Reminder saved" : "Reminder turned off");
    // Android may be showing its "allow notifications" prompt; read the result a moment later.
    describe(await LL.local.getReminder());
    setTimeout(async () => describe(await LL.local.getReminder()), 4000);
  } },
    h("h2", {}, "Study reminder"),
    h("p", { class: "muted small" }, "A daily notification that tells you what to continue."),
    h("div", { class: "row" },
      h("label", { for: "remind-on", class: "row", style: "margin:0;gap:8px;font-weight:600" }, on, "Remind me every day"),
      h("div", { style: "width:140px" }, h("label", { for: "remind-time", style: "margin:0 0 4px" }, "At"), time)),
    h("div", { class: "row", style: "margin-top:14px" }, h("button", { class: "primary" }, "Save reminder")),
    note);
}

// Updates, backup and version, shown only in the Android app.
function deviceCard() {
  const version = h("span", { class: "muted small" }, "");
  LL.local.info().then((i) => { version.textContent = i.version ? `LearnLoop ${i.version}` : ""; });
  const updateNote = h("p", { class: "muted small", style: "margin:10px 0 0" });
  const updateRow = h("div", { class: "row", style: "margin-top:14px" });
  const install = async (button) => {
    button.disabled = true; button.textContent = "Downloading…";
    try {
      const r = await LL.local.installUpdate();
      updateNote.textContent = r.needsPermission
        ? "Allow LearnLoop to install apps on the screen that opened, then come back and tap Update now again."
        : r.upToDate ? "You already have the latest version."
        : "Android's installer is opening. Tap Update there to finish.";
    } catch (e) { updateNote.textContent = e.message; }
    button.disabled = false; button.textContent = "Update now";
  };
  const check = async () => {
    updateNote.textContent = "Checking…";
    try {
      const u = await LL.local.checkUpdate();
      if (!u.available) {
        updateNote.textContent = "You have the latest version.";
        updateRow.replaceChildren(checkButton);
        return;
      }
      updateNote.textContent = `Build ${u.build} is available${u.notes ? `: ${u.notes}` : "."}`;
      const go = h("button", { class: "primary", onclick: () => install(go) }, "Update now");
      updateRow.replaceChildren(go, checkButton);
    } catch (e) { updateNote.textContent = e.message; }
  };
  const checkButton = h("button", { onclick: check }, "Check for updates");
  updateRow.append(checkButton);
  check();
  const run = (action, done) => async () => {
    try {
      const reply = await action();
      if (!reply.cancelled) { toast(done); route(); }
    } catch (e) { toast(e.message); }
  };
  return h("div", { class: "card" },
    h("h2", {}, "This device"),
    h("p", { class: "muted small" }, "Progress lives on this device only. Save a backup to move it to another phone or keep it safe. ",
      "Backups do not contain your API keys."),
    h("div", { class: "row" },
      h("button", { onclick: run(() => LL.local.exportFile(), "Backup saved") }, "Save a backup"),
      h("button", { onclick: () => {
        if (confirm("Load a backup? It replaces the paths and progress on this device.")) {
          run(() => LL.local.importFile(), "Backup loaded")();
        }
      } }, "Load a backup")),
    h("h3", { style: "margin-top:22px" }, "App version"),
    version, updateRow, updateNote);
}

// ---- router ---------------------------------------------------------------------------
async function route() {
  const token = ++renderToken;
  const [name, id] = location.hash.replace(/^#\/?/, "").split("/");
  document.querySelectorAll(".top nav a").forEach((a) =>
    a.classList.toggle("on", a.getAttribute("href") === `#/${["review", "settings"].includes(name) ? name : ""}`));
  const at = location.hash;
  try {
    if (!STATE) await refresh();
    if (token !== renderToken) return;
    if (name === "path" && id) await pathScreen(id);
    else if (name === "lesson" && id) await lessonScreen(id);
    else if (name === "quiz" && id) await quizScreen(id);
    else if (name === "review") await reviewScreen();
    else if (name === "settings") await settingsScreen();
    else await home();
  } catch (e) { if (location.hash === at) failure(e, "#/"); }
}
window.addEventListener("hashchange", route);
route();
