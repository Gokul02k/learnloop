// Tests for the on-device engine (static/local). Run: node --test tests/js/
const test = require("node:test");
const assert = require("node:assert/strict");
const LL = require("../../static/local/index.cjs");

const TRANSCRIPT = ("Variables store values in memory so programs can reuse them later. " +
  "Functions package instructions together under a single reusable name. ").repeat(12);
const NOTE = "## Variables\nA variable stores a value.\n- reuse it later";
const TUTOR_REPLY = "Think about what stores a value.";
const QUIZ = { summary: "About variables.", note: NOTE, key_points: ["Variables store values"], questions: [
  { type: "mcq", prompt: "What stores values?", options: ["Variables", "Loops", "Files", "Bugs"], answer: 0, explanation: "Said in the video." },
  { type: "tf", prompt: "Functions package instructions.", answer: true, explanation: "Yes." },
  { type: "fill", prompt: "A ___ stores a value.", answer: "variable", accept: ["variables"], explanation: "Definition." },
  { type: "order", prompt: "Order the steps", items: ["declare", "assign", "use"], explanation: "x" },
  { type: "match", prompt: "Match", pairs: [["a", "1"], ["b", "2"], ["c", "3"]], explanation: "x" },
  { type: "flash", front: "What is a function?", back: "Reusable instructions" },
  { type: "mcq", prompt: "broken", options: ["only one"], answer: 0 },
] };
const RIGHT = { mcq: 0, tf: true, fill: "The Variable!", order: ["declare", "assign", "use"],
  match: { a: "1", b: "2", c: "3" }, flash: true };

class FakeLLM {
  constructor() { this.calls = []; this.jsonFlags = []; }
  async chat(system, user, json = true) {
    this.calls.push(user); this.jsonFlags.push(json);
    if (!json) return TUTOR_REPLY;
    if (user.includes("catch-up")) return JSON.stringify({ title: "Variables again", objective: "Fix the gaps", search_query: "variables basics", concepts: [] });
    if (user.includes("Plan a learning path")) return JSON.stringify({ lessons: [
      { title: "Variables", objective: "Use variables", search_query: "variables", concepts: ["var"] },
      { title: "Functions", objective: "Write functions", search_query: "functions", concepts: [] }] });
    if (user.includes("check how much they already know")) return JSON.stringify({ questions: [0, 1, 2].map((i) => ({ prompt: `q${i}`, options: ["a", "b", "c", "d"], answer: 1 })) });
    if (user.includes("Pick the one video")) return '```json\n{"video_id": "vid00000002", "reason": "Clearer."}\n```';
    return JSON.stringify(QUIZ);
  }
}
const fakeYT = {
  async search() {
    return [1, 2, 3, 4].map((i) => ({ id: `vid0000000${i}`, title: `Video ${i}`, channel: "Chan", duration_s: 600 }))
      .concat([{ id: "toolong0001", title: "Long", channel: "C", duration_s: 9000 }]);
  },
  async transcript(id) { return id === "vid00000001" ? null : TRANSCRIPT; },
  async info(id) { return { id, title: "Mine", channel: "Me", duration_s: 0 }; },
};

function makeEngine(withLLM = true) {
  const llm = withLLM ? new FakeLLM() : null;
  const e = new LL.Engine({ state: LL.newState(), llmFactory: () => llm, youtubeFactory: () => fakeYT });
  return { e, llm };
}
const answers = (e, id, correct = true) =>
  Object.fromEntries(e._questions(id).map((q) => [String(q.id), correct ? RIGHT[q.payload.type] : null]));
const statuses = (view) => view.lessons.map((l) => l.status);
const rejects = (fn) => assert.rejects(fn, LL.UserError);

test("quiz: validate, grade and public form for every type", () => {
  const valid = QUIZ.questions.map(LL.quiz.validate).filter(Boolean);
  assert.deepEqual(valid.map((q) => q.type), ["mcq", "tf", "fill", "order", "match", "flash"]);
  const wrong = { mcq: 1, tf: false, fill: "loop", order: ["use", "assign", "declare"], match: { a: "2", b: "1", c: "3" }, flash: false };
  for (const q of valid) {
    assert.equal(LL.quiz.grade(q, RIGHT[q.type]), true, q.type);
    assert.equal(LL.quiz.grade(q, wrong[q.type]), false, q.type);
    assert.equal(LL.quiz.grade(q, null), false, q.type);
  }
  assert.equal("answer" in LL.quiz.pub(1, valid[0]), false);
  const shown = LL.quiz.pub(2, valid[3]).items;
  assert.notDeepEqual(shown, valid[3].items);
  assert.deepEqual([...shown].sort(), [...valid[3].items].sort());
  assert.equal(LL.quiz.validate({ type: "mcq", prompt: "p", options: ["x", "y", "z"], answer: "y" }).answer, 1);
  assert.equal(LL.quiz.validate({ type: "tf", prompt: "p", answer: "False" }).answer, false);
  assert.equal(LL.quiz.validate({ type: "fill", prompt: "no blank", answer: "x" }), null);
  const offline = LL.quiz.offlineQuestions(TRANSCRIPT);
  assert.ok(offline.length >= 3);
  for (const q of offline) assert.ok(LL.quiz.validate(q));
});

test("sm2 schedule", () => {
  let [ease, interval, reps] = LL.sm2.review(2.5, 0, 0, 4);
  assert.deepEqual([interval, reps], [1, 1]);
  [ease, interval, reps] = LL.sm2.review(ease, interval, reps, 4);
  assert.deepEqual([interval, reps], [6, 2]);
  [ease, interval, reps] = LL.sm2.review(ease, interval, reps, 4);
  assert.equal(interval, 15);
  [ease, interval, reps] = LL.sm2.review(ease, interval, reps, 1);
  assert.deepEqual([interval, reps], [1, 0]);
  assert.ok(LL.sm2.review(1.3, 1, 1, 0)[0] >= 1.3);
  assert.equal(LL.sm2.dueAfter(4, "2026-12-29"), "2027-01-02");
});

test("extractJson tolerates fences and chatter", () => {
  assert.deepEqual(LL.extractJson('Sure!\n```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(LL.extractJson('{"a": {"b": "}"}} trailing'), { a: { b: "}" } });
  assert.throws(() => LL.extractJson("no json here"), LL.LLMError);
});

test("youtube helpers and parsers", () => {
  const y = LL.youtube;
  assert.equal(y.parseVideoId("https://www.youtube.com/watch?v=rfscVS0vtbw&t=3s"), "rfscVS0vtbw");
  assert.equal(y.parseVideoId("https://youtu.be/rfscVS0vtbw"), "rfscVS0vtbw");
  assert.equal(y.parseVideoId("https://example.com/x"), null);
  assert.equal(y.isoDuration("PT1H2M3S"), 3723);
  assert.equal(y.clockDuration("1:02:03"), 3723);
  const html = 'x var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abcdefghijk", "title": {"runs": [{"text": "T"}]}, "ownerText": null, "lengthText": {"simpleText": "10:00"}}}]};</script>';
  assert.deepEqual(y.parseResultsPage(html), [{ id: "abcdefghijk", title: "T", channel: "", duration_s: 600 }]);
  assert.deepEqual(y.parseResultsPage(html.replace("var ", "")).length, 1);
  assert.throws(() => y.parseResultsPage('var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abc'), y.YouTubeError);
  assert.throws(() => y.parseResultsPage("<html>nothing</html>"), y.YouTubeError);
  const xml = '<?xml version="1.0"?><transcript><text start="0" dur="1">Hello &amp;amp; welcome</text><text start="1" dur="2">it&amp;#39;s <i>fun</i>\nhere</text></transcript>';
  assert.equal(y.parseTranscriptXml(xml), "Hello & welcome it's fun here");
});

test("youtube transcript picks the English track through the injected http", async () => {
  const seen = [];
  const http = async (method, url, headers, body) => {
    seen.push([method, url.split("?")[0]]);
    if (url.includes("/watch")) return { status: 200, body: '..."INNERTUBE_API_KEY": "KEY123"...' };
    if (url.includes("/youtubei/v1/player")) {
      assert.equal(JSON.parse(body).videoId, "abcdefghijk");
      return { status: 200, body: JSON.stringify({ playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { languageCode: "de", baseUrl: "https://t/de&fmt=srv3" },
        { languageCode: "en", kind: "asr", baseUrl: "https://t/en-auto&fmt=srv3" },
        { languageCode: "en", baseUrl: "https://t/en-manual&fmt=srv3" }] } } }) };
    }
    assert.equal(url, "https://t/en-manual");
    return { status: 200, body: "<transcript><text>one</text><text>two</text></transcript>" };
  };
  const yt = new LL.youtube.YouTube("", http);
  assert.equal(await yt.transcript("abcdefghijk"), "one two");
  assert.deepEqual(seen.map((s) => s[0]), ["GET", "POST", "GET"]);
  const broken = new LL.youtube.YouTube("", async () => ({ status: 429, body: "" }));
  assert.equal(await broken.transcript("abcdefghijk"), null);
});

test("youtube keyless search retries once when YouTube returns a page with no results", async () => {
  const page = 'var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abcdefghijk", "title": {"runs": [{"text": "T"}]}}}]};';
  let calls = 0;
  const yt = new LL.youtube.YouTube("", async () => ({ status: 200, body: ++calls === 1 ? "var ytInitialData = {};" : page }));
  assert.equal((await yt.search("x")).length, 1);
  assert.equal(calls, 2);
});

test("llm: OpenAI-compatible requests, retry without response_format, plain text for the tutor", async () => {
  const sent = [];
  const http = async (method, url, headers, body) => {
    sent.push({ method, url, headers, body: body ? JSON.parse(body) : null });
    if (method === "GET") return { status: 200, body: JSON.stringify({ data: [{ id: "models/b" }, { id: "a" }] }) };
    if (sent.filter((s) => s.method === "POST").length === 1) return { status: 400, body: "response_format unsupported" };
    return { status: 200, body: JSON.stringify({ choices: [{ message: { content: "hi" } }] }) };
  };
  const llm = LL.makeLLM("gemini", "", "k1", "m1", http);
  assert.deepEqual(await llm.listModels(), ["a", "b"]);
  assert.equal(await llm.chat("s", "u"), "hi");
  const posts = sent.filter((s) => s.method === "POST");
  assert.equal(posts[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(posts[0].headers.Authorization, "Bearer k1");
  assert.ok(posts[0].body.response_format && !posts[1].body.response_format);
  await llm.chat("s", "u", false);
  assert.equal(sent.at(-1).body.response_format, undefined);
  assert.equal(LL.makeLLM("", "", "", ""), null);
  await assert.rejects(() => LL.makeLLM("gemini", "", "k", "m", async () => ({ status: 401, body: "bad key" })).chat("s", "u"), /rejected the API key/);
  await assert.rejects(() => LL.makeLLM("gemini", "", "k", "m", async () => { throw new Error("offline"); }).chat("s", "u"), LL.LLMError);
});

test("llm: Claude request shape", async () => {
  let req;
  const http = async (method, url, headers, body) => {
    req = { url, headers, body: JSON.parse(body) };
    return { status: 200, body: JSON.stringify({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "ok" }] }) };
  };
  const llm = LL.makeLLM("anthropic", "", "sk", "", http);
  assert.equal(await llm.chat("sys", "usr"), "ok");
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.headers["x-api-key"], "sk");
  assert.equal(req.body.model, "claude-opus-5-5");
  assert.equal(req.body.system, "sys");
  assert.equal(req.body.fallbacks, "default");
  const refuse = LL.makeLLM("anthropic", "", "sk", "", async () => ({ status: 200, body: JSON.stringify({ stop_reason: "refusal", content: [] }) }));
  await assert.rejects(() => refuse.chat("s", "u"), /declined/);
});

test("full loop: plan, pick, quiz, pass, unlock, complete", async () => {
  const { e, llm } = makeEngine();
  const path = await e.createPath("Python", "basics", "beginner");
  const [first, second] = path.lessons;
  assert.deepEqual(statuses(path), ["available", "locked"]);
  await rejects(() => e.prepareLesson(second.id));
  const lesson = await e.prepareLesson(first.id);
  assert.equal(lesson.video.id, "vid00000002");
  assert.equal(lesson.question_count, 6);
  assert.equal(lesson.note, NOTE);
  assert.equal(llm.calls.length, 3);
  await e.prepareLesson(first.id);
  assert.equal(llm.calls.length, 3);
  const result = e.submitQuiz(first.id, answers(e, first.id));
  assert.deepEqual([result.passed, result.pct, result.xp, result.next_lesson_id, result.reviews_all], [true, 100, 80, second.id, true]);
  await e.prepareLesson(second.id);
  const done = e.submitQuiz(second.id, answers(e, second.id));
  assert.equal(done.path_completed, true);
  assert.equal(e.state().paths[0].done, 2);
  assert.equal(e.stats().streak, 1);
});

test("failing keeps the next lesson locked and schedules reviews", async () => {
  const { e } = makeEngine();
  const path = await e.createPath("Python");
  const [first] = path.lessons;
  await e.prepareLesson(first.id);
  const result = e.submitQuiz(first.id, answers(e, first.id, false));
  assert.equal(result.passed, false);
  assert.equal(result.can_catch_up, true);
  assert.equal(e.pathView(path.id).lessons[1].status, "locked");
  assert.deepEqual(e.reviewQueue(), []);
  for (const c of e.s.cards) c.due = "2000-01-01";
  const queue = e.reviewQueue();
  assert.equal(queue.length, 6);
  const card = queue.find((c) => c.question.type === "mcq");
  const out = e.reviewAnswer(card.card_id, 0);
  assert.deepEqual([out.correct, out.next_in_days], [true, 1]);
  assert.equal(e.reviewQueue().length, 5);
});

test("cards: every question joins review; pruned when questions are replaced", async () => {
  const { e } = makeEngine();
  const a = (await e.createPath("Python")).lessons[0].id;
  await e.prepareLesson(a);
  e.submitQuiz(a, answers(e, a));
  assert.deepEqual(e.s.cards.map((c) => [c.due, c.reps, c.interval]), Array(6).fill([LL.sm2.dueAfter(4), 1, 4]));
  e.submitQuiz(a, answers(e, a, false));
  assert.deepEqual(e.s.cards.map((c) => [c.due, c.reps]), Array(6).fill([LL.sm2.dueAfter(1), 0]));
  assert.deepEqual(e.s.attempts.map((t) => t.missed.length), [0, 6]);
  await e.newQuiz(a);
  assert.equal(e.s.cards.length, 6, "missed cards survive new questions");
  e.submitQuiz(a, answers(e, a));
  await e.newQuiz(a);
  assert.equal(e.s.cards.length, 6, "learned cards of the replaced set are dropped");
  await e.swapVideo(a);
  assert.equal(e.s.cards.length, 0);
});

test("path editing: skip, restore, move, add, remove", async () => {
  const { e, llm } = makeEngine();
  const path = await e.createPath("Python");
  const [a, b] = path.lessons.map((l) => l.id);
  assert.deepEqual(statuses(e.skipLesson(a)), ["skipped", "available"]);
  assert.equal(e.skipLesson(b).status, "completed");
  let view = e.restoreLesson(a);
  assert.deepEqual([view.status, statuses(view)], ["active", ["available", "skipped"]]);
  e.restoreLesson(b);
  view = e.moveLesson(b, "up");
  assert.deepEqual(view.lessons.map((l) => l.id), [b, a]);
  assert.throws(() => e.moveLesson(b, "up"), LL.UserError);
  assert.throws(() => e.moveLesson(b, "sideways"), LL.UserError);
  e.moveLesson(b, "down");
  const calls = llm.calls.length;
  view = e.addLesson(path.id, "  Decorators ", a);
  assert.deepEqual(view.lessons.map((l) => l.title), ["Variables", "Decorators", "Functions"]);
  assert.equal(view.lessons[1].origin, "user");
  assert.equal(e.s.lessons.find((l) => l.title === "Decorators").search_query, "Python Decorators");
  assert.equal(llm.calls.length, calls);
  for (const bad of ["", "   ", "x".repeat(121), null]) assert.throws(() => e.addLesson(path.id, bad), LL.UserError);
  for (const after of ["abc", [1], -5, 99999]) assert.throws(() => e.addLesson(path.id, "T", after), LL.UserError);
  assert.throws(() => e.removeLesson(a), LL.UserError);
  view = e.removeLesson(view.lessons[1].id);
  assert.deepEqual(view.lessons.map((l) => l.position), [0, 1]);
  await e.prepareLesson(a);
  e.submitQuiz(a, answers(e, a));
  assert.throws(() => e.skipLesson(a), LL.UserError);
  assert.throws(() => e.addLesson(path.id, "Early", a), LL.UserError);
  assert.throws(() => e.moveLesson(b, "up"), LL.UserError);
});

test("removing a lesson removes its questions, cards and chat", async () => {
  const { e } = makeEngine();
  const path = await e.createPath("Python");
  const a = path.lessons[0].id;
  const extra = e.addLesson(path.id, "Extra", a).lessons[1].id;
  e.skipLesson(a);
  await e.prepareLesson(extra);
  e.submitQuiz(extra, answers(e, extra, false));
  await e.tutorAsk(extra, "hi");
  e.removeLesson(extra);
  assert.deepEqual([e.s.cards.length, e.s.questions.length, e.s.tutor.length, e.s.attempts.length], [0, 0, 0, 0]);
  e.deletePath(path.id);
  assert.deepEqual([e.s.paths.length, e.s.lessons.length], [0, 0]);
});

test("catch-up lesson", async () => {
  const { e, llm } = makeEngine();
  const path = await e.createPath("Python");
  const a = path.lessons[0].id;
  await e.prepareLesson(a);
  e.submitQuiz(a, answers(e, a, false));
  const out = await e.addCatchup(a);
  assert.deepEqual(out.path.lessons.map((l) => l.title), ["Variables again", "Variables", "Functions"]);
  assert.deepEqual(statuses(out.path), ["available", "locked", "locked"]);
  assert.equal(out.path.lessons[0].origin, "catchup");
  assert.ok(llm.calls.at(-1).includes("What stores values?"));
  await rejects(() => e.addCatchup(a));
  await rejects(() => e.addCatchup(out.lesson_id));
  assert.deepEqual(statuses(e.skipLesson(out.lesson_id)), ["skipped", "available", "locked"]);
});

test("tutor uses the note, keeps history short, and needs an AI model", async () => {
  const { e, llm } = makeEngine();
  const a = (await e.createPath("Python")).lessons[0].id;
  await e.prepareLesson(a);
  const out = await e.tutorAsk(a, "  what is a variable? ");
  assert.deepEqual(out.messages, [{ role: "user", content: "what is a variable?" }, { role: "tutor", content: TUTOR_REPLY }]);
  assert.equal(llm.jsonFlags.at(-1), false);
  assert.ok(llm.calls.at(-1).includes("A variable stores a value."));
  assert.ok(!llm.calls.at(-1).includes(TRANSCRIPT.slice(0, 60)));
  for (let i = 0; i < 12; i++) await e.tutorAsk(a, `question number ${i}`);
  assert.ok(!llm.calls.at(-1).includes("question number 5"));
  assert.ok(llm.calls.at(-1).includes("question number 7"));
  for (const bad of ["", "   ", "x".repeat(2001)]) await rejects(() => e.tutorAsk(a, bad));
  assert.deepEqual(e.tutorClear(a), { messages: [] });
  const demo = makeEngine(false).e;
  const lid = (await demo.createPath("Guitar")).lessons[0].id;
  await demo.prepareLesson(lid);
  await assert.rejects(() => demo.tutorAsk(lid, "hello"), /Settings/);
});

test("demo mode, and rebuilding demo lessons once AI is connected", async () => {
  const { e } = makeEngine(false);
  const path = await e.createPath("Guitar");
  assert.equal(path.lessons.length, 5);
  const lid = path.lessons[0].id;
  assert.equal(e.lessonView(lid).needs_prepare, true);
  const lesson = await e.prepareLesson(lid);
  assert.deepEqual([lesson.video.id, lesson.note, lesson.needs_prepare, lesson.ai_enabled], ["vid00000002", null, false, false]);
  assert.ok(lesson.question_count >= 3);
  const right = Object.fromEntries(e._questions(lid).map((q) => [String(q.id), q.payload.answer]));
  const result = e.submitQuiz(lid, right);
  assert.deepEqual([result.pct, result.reviews_all, e.s.cards.length], [100, false, 0]);
  assert.equal((await e.addCatchup(path.lessons[1].id).catch((x) => x)) instanceof LL.UserError, false);
  const fake = new FakeLLM();
  e.llmFactory = () => fake;
  assert.equal(e.lessonView(lid).needs_prepare, true);
  const rebuilt = await e.prepareLesson(lid);
  assert.deepEqual([rebuilt.note, rebuilt.question_count, rebuilt.needs_prepare], [NOTE, 6, false]);
});

test("placement adjusts the level", async () => {
  const { e } = makeEngine();
  let p = await e.placement("Python", "", "beginner");
  assert.equal(p.questions.length, 3);
  assert.equal((await e.createPath("Python", "", "beginner", p.token, [1, 1, 1])).level, "intermediate");
  p = await e.placement("Python", "", "advanced");
  assert.equal((await e.createPath("Python", "", "advanced", p.token, [0, 0, 0])).level, "intermediate");
});

test("settings never return keys; broken settings do not block lessons", async () => {
  const { e } = makeEngine();
  let view = e.saveSettings({ provider: "gemini", api_key: "secret", model: "m" });
  assert.ok(!JSON.stringify(view).includes("secret"));
  assert.equal(view.has_api_key, true);
  assert.equal(e.saveSettings({ api_key: "" }).has_api_key, true);
  assert.equal(e.saveSettings({ clear: ["api_key"] }).has_api_key, false);
  const a = (await e.createPath("Python")).lessons[0].id;
  await e.prepareLesson(a);
  e.llmFactory = () => { throw new LL.LLMError("No base URL is set for the AI provider."); };
  assert.equal(e.lessonView(a).ai_enabled, false);
  assert.equal(e.submitQuiz(a, answers(e, a)).passed, true);
});

test("router maps the same routes as the Python server and reports errors", async () => {
  const { e } = makeEngine();
  let saves = 0;
  const handle = LL.makeRouter(e, async () => { saves += 1; });
  const path = await handle("POST", "/api/paths", { topic: "Python" });
  assert.equal(saves, 1);
  assert.equal((await handle("GET", `/api/paths/${path.id}`)).topic, "Python");
  assert.equal(saves, 1, "reads do not save");
  const lid = path.lessons[0].id;
  assert.equal((await handle("POST", `/api/lessons/${lid}/prepare`, {})).question_count, 6);
  const { questions } = await handle("GET", `/api/lessons/${lid}/quiz`);
  assert.equal((await handle("POST", "/api/check", { question_id: questions[0].id, answer: 0 })).correct, true);
  assert.equal((await handle("POST", `/api/lessons/${lid}/submit`, { answers: {} })).passed, false);
  assert.equal((await handle("POST", `/api/lessons/${lid}/tutor`, { message: "hi" })).reply, TUTOR_REPLY);
  assert.deepEqual(await handle("DELETE", `/api/lessons/${lid}/tutor`), { messages: [] });
  assert.equal((await handle("POST", `/api/lessons/${lid}/catchup`, {})).path.lessons.length, 3);
  await assert.rejects(() => handle("GET", `/api/lessons/${lid}`), /unlock/); // the catch-up now comes first
  assert.equal((await handle("POST", `/api/paths/${path.id}/lessons`, { title: "Mine", after: null })).lessons.length, 4);
  assert.ok("presets" in (await handle("GET", "/api/state")));
  assert.deepEqual((await handle("GET", "/api/review")).cards, []);
  await assert.rejects(() => handle("POST", "/api/paths", { topic: "" }), /Enter a topic/);
  await assert.rejects(() => handle("GET", "/api/nope"), /Not found/);
  assert.deepEqual(await handle("DELETE", `/api/paths/${path.id}`), { ok: true });
});

test("export leaves out keys; import restores progress and keeps this device's keys", async () => {
  const { e } = makeEngine();
  e.saveSettings({ provider: "gemini", api_key: "secret", youtube_key: "yt", model: "m" });
  const path = await e.createPath("Python");
  await e.prepareLesson(path.lessons[0].id);
  const text = e.exportData();
  assert.ok(!text.includes("secret") && !text.includes('"yt"'));
  const other = makeEngine().e;
  other.saveSettings({ api_key: "mine" });
  other.importData(text);
  assert.equal(other.state().paths[0].topic, "Python");
  assert.equal(other.lessonView(path.lessons[0].id).question_count, 6);
  assert.equal(other.s.settings.api_key, "mine");
  assert.equal(other.s.settings.model, "m");
  assert.throws(() => other.importData("not json"), LL.UserError);
  assert.throws(() => other.importData('{"hello": 1}'), LL.UserError);
});

test("update check compares the installed build with the published one", () => {
  const manifest = JSON.stringify({ versionCode: 105, build: 5, sha: "abc1234", notes: "Fix the tabs\n\nMore detail", date: "2026-12-14T00:00:00Z", size: 1700000 });
  assert.deepEqual(LL.device.updateStatus(103, manifest), { available: true, build: 5, notes: "Fix the tabs", versionCode: 105 });
  assert.equal(LL.device.updateStatus(105, manifest).available, false);
  assert.equal(LL.device.updateStatus(106, manifest).available, false);
  for (const bad of ["Not Found", "{}", '{"versionCode": "x"}', ""]) {
    assert.throws(() => LL.device.updateStatus(103, bad), /update information/);
  }
});

test("reminder text names the path in progress and the reviews waiting", () => {
  const base = { stats: { due_reviews: 0, xp_today: 0 }, paths: [] };
  assert.equal(LL.device.reminderText(base), "Pick a topic and start a learning path.");
  const paths = [{ topic: "Done one", done: 3, total: 3 }, { topic: "Rust basics", done: 1, total: 8 }];
  assert.equal(LL.device.reminderText({ ...base, paths }), "Continue “Rust basics”: lesson 2 of 8.");
  assert.equal(LL.device.reminderText({ stats: { due_reviews: 1, xp_today: 0 }, paths }),
    "Continue “Rust basics”: lesson 2 of 8. 1 review question is waiting.");
  assert.equal(LL.device.reminderText({ stats: { due_reviews: 4, xp_today: 0 }, paths: [paths[0]] }),
    "4 review questions are waiting.");
});

test("reminder time is validated", () => {
  assert.deepEqual(LL.device.parseTime("07:05"), { hour: 7, minute: 5 });
  assert.deepEqual(LL.device.parseTime("23:59"), { hour: 23, minute: 59 });
  for (const bad of ["", "24:00", "7:5", "12:60", "noon", null]) assert.equal(LL.device.parseTime(bad), null);
  assert.equal(LL.device.formatTime(7, 5), "07:05");
});
