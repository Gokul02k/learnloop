// Question formats: validation of AI output, the answer-free form shown to the learner, grading.
// Types: mcq, tf, fill, order, match, flash.
(function (root) {
  "use strict";
  const LL = root.LL;
  const TYPES = ["mcq", "tf", "fill", "order", "match", "flash"];
  const STOPWORDS = new Set(("about above after again against because before being below between could " +
    "does doing during each from further have having here into itself just more most other " +
    "ourselves should some such than that their theirs them themselves then there these they " +
    "this those through under until very what when where which while will with would your " +
    "yours really going actually basically something anything everything little right think " +
    "thing things know want like okay yeah gonna video today people").split(" "));

  const s = (v) => (typeof v === "string" ? v.trim() : "");
  const unique = (list) => new Set(list).size === list.length;

  function normalize(text) {
    return String(text).toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, " ").replace(/\s+/g, " ").trim()
      .replace(/^(a|an|the) /, "");
  }

  /** A clean question, or null when the AI's output is unusable. */
  function validate(q) {
    if (!q || typeof q !== "object" || Array.isArray(q) || !TYPES.includes(q.type)) return null;
    const t = q.type, explanation = s(q.explanation);
    const prompt = s(q.prompt) || s(q.statement) || s(q.question);
    if (t === "flash") {
      const front = s(q.front) || prompt, back = s(q.back) || s(q.answer);
      return front && back ? { type: t, front, back } : null;
    }
    if (!prompt) return null;
    if (t === "mcq") {
      const options = (Array.isArray(q.options) ? q.options : []).map(s).filter(Boolean);
      let answer = q.answer;
      if (typeof answer === "string") {
        const a = answer.trim();
        answer = options.includes(a) ? options.indexOf(a) : /^\d+$/.test(a) ? Number(a) : null;
      }
      if (!(options.length >= 3 && options.length <= 6 && unique(options) && Number.isInteger(answer)
            && answer >= 0 && answer < options.length)) return null;
      return { type: t, prompt, options, answer, explanation };
    }
    if (t === "tf") {
      let answer = q.answer;
      if (typeof answer === "string" && ["true", "false"].includes(answer.trim().toLowerCase())) {
        answer = answer.trim().toLowerCase() === "true";
      }
      return typeof answer === "boolean" ? { type: t, prompt, answer, explanation } : null;
    }
    if (t === "fill") {
      const answer = s(q.answer);
      if (!prompt.includes("___") || !answer) return null;
      const accept = (Array.isArray(q.accept) ? q.accept : []).map(s).filter(Boolean);
      return { type: t, prompt, answer, accept, explanation };
    }
    if (t === "order") {
      const items = (Array.isArray(q.items) ? q.items : []).map(s).filter(Boolean);
      return items.length >= 3 && items.length <= 7 && unique(items) ? { type: t, prompt, items, explanation } : null;
    }
    const pairs = []; // match
    for (let p of Array.isArray(q.pairs) ? q.pairs : []) {
      if (p && typeof p === "object" && !Array.isArray(p)) p = [p.left, p.right];
      if (Array.isArray(p) && p.length === 2 && s(p[0]) && s(p[1])) pairs.push([s(p[0]), s(p[1])]);
    }
    if (!(pairs.length >= 3 && pairs.length <= 6 && unique(pairs.map((p) => p[0])) && unique(pairs.map((p) => p[1])))) return null;
    return { type: t, prompt, pairs, explanation };
  }

  function shuffled(items, random) {
    let out = items.slice();
    for (let tries = 0; tries < 10; tries++) {
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      if (out.some((v, i) => v !== items[i])) break;
    }
    return out;
  }

  /** The question as the learner sees it: no answers, orderable parts shuffled. */
  function pub(id, q, random) {
    random = random || Math.random;
    const out = { id, type: q.type };
    if (q.type === "flash") return { ...out, front: q.front, back: q.back }; // self-graded
    out.prompt = q.prompt;
    if (q.type === "mcq") out.options = q.options;
    else if (q.type === "order") out.items = shuffled(q.items, random);
    else if (q.type === "match") {
      out.left = q.pairs.map((p) => p[0]);
      out.right = shuffled(q.pairs.map((p) => p[1]), random);
    }
    return out;
  }

  function grade(q, answer) {
    const t = q.type;
    if (t === "mcq") return Number.isInteger(answer) && answer === q.answer;
    if (t === "tf") return typeof answer === "boolean" && answer === q.answer;
    if (t === "fill") {
      if (typeof answer !== "string" || !normalize(answer)) return false;
      return [q.answer, ...(q.accept || [])].map(normalize).includes(normalize(answer));
    }
    if (t === "order") {
      return Array.isArray(answer) && answer.length === q.items.length && answer.every((v, i) => v === q.items[i]);
    }
    if (t === "match") {
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
      return Object.keys(answer).length === q.pairs.length && q.pairs.every(([l, r]) => answer[l] === r);
    }
    return answer === true; // flash: the learner says whether they knew it
  }

  function answerText(q) {
    const t = q.type;
    if (t === "mcq") return q.options[q.answer];
    if (t === "tf") return q.answer ? "True" : "False";
    if (t === "fill") return q.answer;
    if (t === "order") return q.items.join(" → ");
    if (t === "match") return q.pairs.map(([l, r]) => `${l} = ${r}`).join("; ");
    return q.back;
  }

  const promptText = (q) => (q.type === "flash" ? q.front : q.prompt);

  function seededRandom(seed) { // mulberry32
    let a = (seed >>> 0) + 0x6d2b79f5;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Demo-mode quiz with no AI: blank out a distinctive word from transcript passages. */
  function offlineQuestions(transcript, count = 6, seed = 0) {
    const random = seededRandom(seed);
    const words = transcript.split(/\s+/).filter(Boolean);
    const chunks = [];
    for (let i = 0; i + 21 < words.length; i += 22) chunks.push(words.slice(i, i + 22).join(" "));
    const keywords = (chunk) => (chunk.match(/[A-Za-z]{6,}/g) || []).filter((w) => !STOPWORDS.has(w.toLowerCase()));
    const pool = [...new Set(chunks.flatMap(keywords).map((w) => w.toLowerCase()))].sort();
    const usable = shuffled(chunks.filter((c) => keywords(c).length), random);
    const out = [], used = new Set();
    for (const chunk of usable) {
      if (out.length >= count) break;
      const fresh = keywords(chunk).filter((w) => !used.has(w.toLowerCase()));
      if (!fresh.length) continue;
      const word = fresh.reduce((best, w) => (w.length > best.length ? w : best));
      used.add(word.toLowerCase());
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const prompt = "From the video: “" + chunk.replace(new RegExp(`\\b${escaped}\\b`), "___") + "”";
      const distractors = pool.filter((w) => w !== word.toLowerCase());
      if (out.length % 2 === 0 && distractors.length >= 3) {
        const options = shuffled(shuffled(distractors, random).slice(0, 3).concat(word.toLowerCase()), random);
        out.push({ type: "mcq", prompt: prompt + " Which word fills the blank?", options,
          answer: options.indexOf(word.toLowerCase()), explanation: "This is the word the speaker used." });
      } else {
        out.push({ type: "fill", prompt, answer: word, accept: [], explanation: "This is the word the speaker used." });
      }
    }
    return out;
  }

  LL.quiz = { TYPES, normalize, validate, pub, grade, answerText, promptText, offlineQuestions };
})(typeof self !== "undefined" ? self : globalThis);
