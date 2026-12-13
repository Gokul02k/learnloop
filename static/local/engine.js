// The learning loop on the device: plan a path, pick a video per lesson, quiz on it, adapt,
// schedule reviews. A port of learnloop/engine.py; all progress lives in one state object.
(function (root) {
  "use strict";
  const LL = root.LL;
  const { UserError, LLMError, quiz, sm2 } = LL;

  const PASS_PCT = 70;
  const LEVELS = ["beginner", "intermediate", "advanced"];
  const MIN_SECONDS = 3 * 60, MAX_SECONDS = 50 * 60;
  const MAX_TRANSCRIPT_CHARS = 60000;
  const XP_CORRECT = 10, XP_PASS = 20, XP_REVIEW = 5;
  const DONE = ["passed", "skipped"];
  const DEMO_SUMMARY = "Demo mode: add an AI model in Settings for summaries and real quizzes.";
  const MAX_TITLE_CHARS = 120, MAX_TUTOR_CHARS = 2000, TUTOR_HISTORY = 10;
  const LEARNED_CARD_DAYS = 4; // a question answered correctly first comes back after this many days
  const STATE_VERSION = 1;

  const SYSTEM = "You design learning paths and quizzes for a self-study app that teaches with YouTube " +
    "videos. Reply with a single JSON object and nothing else: no prose, no code fences.";
  const TUTOR_SYSTEM = "You are a patient tutor inside a self-study app. The learner is working through the lesson " +
    "described in the message. Explain at their level with short, concrete examples. Guide rather " +
    "than hand over answers: if they ask for the answer to a quiz question, give a hint and the " +
    "reasoning that leads to it, not the answer itself. If they ask about something the lesson " +
    "note does not cover, answer from general knowledge and say that it goes beyond the video. " +
    "Keep replies to about 150 words unless they ask for more. Reply in plain text without " +
    "markdown headings.";

  const text = (v) => String(v == null ? "" : v).trim();

  function newState() {
    return { version: STATE_VERSION, seq: 0, settings: {}, paths: [], lessons: [], questions: [],
      cards: [], attempts: [], activity: {}, tutor: [] };
  }

  function demoOutline(topic) {
    const stages = [["Introduction", "for beginners introduction"], ["Core concepts", "core concepts explained"],
      ["Hands-on tutorial", "tutorial step by step"], ["Worked examples", "practice examples"],
      ["Common mistakes and next steps", "common mistakes tips"]];
    return stages.map(([name, query]) => ({ title: `${topic}: ${name}`,
      objective: `Understand ${name.toLowerCase()} of ${topic}.`, search_query: `${topic} ${query}`, concepts: [] }));
  }

  class Engine {
    /** state: the progress object; llmFactory / youtubeFactory: optional overrides for tests. */
    constructor({ state, llmFactory, youtubeFactory }) {
      this.s = state;
      this.llmFactory = llmFactory || (() => {
        const g = this.s.settings;
        return LL.makeLLM(g.provider || "", g.base_url || "", g.api_key || "", g.model || "");
      });
      this.youtubeFactory = youtubeFactory || (() => new LL.youtube.YouTube(this.s.settings.youtube_key || ""));
      this.placements = new Map();
    }

    nextId() { this.s.seq += 1; return this.s.seq; }

    // ---- providers ------------------------------------------------------------------
    /** Whether an AI model is usable. Broken settings count as "no", not as an error. */
    aiReady() {
      try { return this.llmFactory() !== null; } catch (e) {
        if (e instanceof LLMError) return false;
        throw e;
      }
    }

    getLLM() {
      try { return this.llmFactory(); } catch (e) {
        if (e instanceof LLMError) throw new UserError(e.message);
        throw e;
      }
    }

    /** One JSON round trip to the model, with a single retry on unparseable output. */
    async ask(llm, prompt) {
      let last = null;
      for (let i = 0; i < 2; i++) {
        try {
          const data = LL.extractJson(await llm.chat(SYSTEM, prompt));
          if (data && typeof data === "object" && !Array.isArray(data)) return data;
          last = new LLMError("The AI model returned a list where an object was expected.");
        } catch (e) {
          if (!(e instanceof LLMError)) throw e;
          last = e;
          if (!e.message.includes("JSON")) break;
        }
      }
      throw new UserError(last.message);
    }

    // ---- overview -------------------------------------------------------------------
    settingsView() {
      const g = this.s.settings;
      return { provider: g.provider || "", base_url: g.base_url || "", model: g.model || "",
        has_api_key: Boolean(g.api_key), has_youtube_key: Boolean(g.youtube_key) };
    }

    saveSettings(data) {
      const g = this.s.settings;
      for (const key of ["provider", "base_url", "model"]) if (key in data) g[key] = text(data[key]);
      for (const key of ["api_key", "youtube_key"]) if (data[key]) g[key] = text(data[key]); // blank keeps what is stored
      for (const key of data.clear || []) if (["api_key", "youtube_key"].includes(key)) g[key] = "";
      return this.settingsView();
    }

    async listModels(data) {
      const g = this.s.settings;
      try {
        const llm = LL.makeLLM(data.provider || g.provider || "", data.base_url || "", data.api_key || g.api_key || "", "");
        if (llm === null) throw new UserError("Choose an AI provider first.");
        return await llm.listModels();
      } catch (e) {
        if (e instanceof LLMError) throw new UserError(e.message);
        throw e;
      }
    }

    stats() {
      const days = this.s.activity, today = LL.today();
      const xp = Object.values(days).reduce((a, b) => a + b, 0);
      let day = today, streak = 0;
      if (!(day in days)) day = sm2.dueAfter(-1, day); // today not done yet does not break the streak
      while (day in days) { streak += 1; day = sm2.dueAfter(-1, day); }
      return { xp, level: Math.floor(xp / 200) + 1, level_progress: (xp % 200) / 200, streak,
        due_reviews: this.s.cards.filter((c) => c.due <= today).length, xp_today: days[today] || 0 };
    }

    addXp(amount) {
      const today = LL.today();
      this.s.activity[today] = (this.s.activity[today] || 0) + amount;
    }

    state() {
      const paths = this.s.paths.slice().sort((a, b) => b.id - a.id).map((p) => {
        const lessons = this.s.lessons.filter((l) => l.path_id === p.id);
        return { ...p, total: lessons.length, done: lessons.filter((l) => DONE.includes(l.status)).length };
      });
      return { settings: this.settingsView(), stats: this.stats(), paths,
        ai_enabled: Boolean(this.s.settings.provider) };
    }

    // ---- creating a path ------------------------------------------------------------
    /** Three questions that check the learner's stated level. Needs an AI model. */
    async placement(topic, goal, level) {
      const llm = this.getLLM();
      if (llm === null) return { token: null, questions: [] };
      const data = await this.ask(llm,
        `A learner wants to study: ${topic}\nTheir goal: ${goal || "not stated"}\n` +
        `They describe themselves as: ${level}\n\n` +
        "Write exactly 3 multiple-choice questions that check how much they already know: " +
        "the first basic, the second intermediate, the third advanced. Four options each, " +
        "one clearly correct.\n" +
        'JSON shape: {"questions": [{"prompt": str, "options": [str, str, str, str], ' +
        '"answer": <index of the correct option, 0-3>, "explanation": str}]}');
      const questions = (Array.isArray(data.questions) ? data.questions : [])
        .filter((q) => q && typeof q === "object").map((q) => quiz.validate({ ...q, type: "mcq" }))
        .filter(Boolean).slice(0, 3);
      if (!questions.length) return { token: null, questions: [] };
      const token = `p${this.nextId()}-${Math.random().toString(36).slice(2, 10)}`;
      this.placements.set(token, questions);
      return { token, questions: questions.map((q, i) => quiz.pub(i, q)) };
    }

    async createPath(topic, goal = "", level = "beginner", placementToken = null, answers = null) {
      topic = text(topic); goal = text(goal);
      if (!topic) throw new UserError("Enter a topic to learn.");
      level = LEVELS.includes(level) ? level : "beginner";
      let placementNote = "";
      const questions = placementToken ? this.placements.get(placementToken) : null;
      if (placementToken) this.placements.delete(placementToken);
      if (questions && Array.isArray(answers)) {
        const correct = questions.filter((q, i) => quiz.grade(q, answers[i])).length;
        let index = LEVELS.indexOf(level);
        if (correct === questions.length) index = Math.min(index + 1, LEVELS.length - 1);
        else if (correct <= 1) index = Math.max(index - 1, 0);
        level = LEVELS[index];
        placementNote = `They got ${correct} of ${questions.length} level-check questions right. `;
      }
      const llm = this.getLLM();
      let lessons;
      if (llm === null) lessons = demoOutline(topic);
      else {
        const data = await this.ask(llm,
          `Topic: ${topic}\nGoal: ${goal || "a solid working understanding"}\nLevel: ${level}\n${placementNote}\n` +
          "Plan a learning path of 6 to 10 lessons that takes this learner from their level " +
          "to the goal. Each lesson is taught by one YouTube video of roughly 5 to 30 minutes, " +
          "so each must be one focused subject that tutorial videos commonly cover. Order them " +
          "so each builds on the ones before; skip what this level already knows.\n" +
          'JSON shape: {"lessons": [{"title": str, "objective": one sentence saying what the ' +
          'learner can do afterwards, "search_query": a YouTube search likely to find a good ' +
          'tutorial for exactly this lesson, "concepts": [3 to 6 key terms]}]}');
        lessons = (Array.isArray(data.lessons) ? data.lessons : [])
          .filter((l) => l && typeof l === "object" && text(l.title)).slice(0, 12);
        if (!lessons.length) throw new UserError("The AI model did not return a usable lesson plan. Try again.");
      }
      const path = { id: this.nextId(), topic, goal, level, status: "active", created_at: new Date().toISOString() };
      this.s.paths.push(path);
      lessons.forEach((l, i) => {
        const title = text(l.title);
        this.s.lessons.push(this.blankLesson(path.id, i, title, text(l.objective),
          text(l.search_query) || `${topic} ${title}`, this.concepts(l.concepts), "plan"));
      });
      this.relock(path.id);
      return this.pathView(path.id);
    }

    concepts(list) {
      return (Array.isArray(list) ? list : []).filter((c) => ["string", "number"].includes(typeof c)).map(String);
    }

    blankLesson(pathId, position, title, objective, searchQuery, concepts, origin) {
      return { id: this.nextId(), path_id: pathId, position, title, objective, search_query: searchQuery,
        concepts, status: "locked", origin, video_id: null, video_title: null, channel: null, duration_s: 0,
        pick_reason: null, transcript: null, summary: null, note: null, key_points: [], tried_videos: [],
        best_pct: 0, attempts: 0 };
    }

    pathLessons(pathId) {
      return this.s.lessons.filter((l) => l.path_id === pathId).sort((a, b) => a.position - b.position || a.id - b.id);
    }

    pathView(pathId) {
      const path = this.s.paths.find((p) => p.id === pathId);
      if (!path) throw new UserError("That path no longer exists.");
      return { ...path, lessons: this.pathLessons(pathId).map((l) => ({ id: l.id, position: l.position,
        title: l.title, objective: l.objective, status: l.status, best_pct: l.best_pct, attempts: l.attempts,
        video_id: l.video_id, origin: l.origin })) };
    }

    dropLessons(ids) {
      const gone = new Set(ids);
      const questions = new Set(this.s.questions.filter((q) => gone.has(q.lesson_id)).map((q) => q.id));
      this.s.lessons = this.s.lessons.filter((l) => !gone.has(l.id));
      this.s.questions = this.s.questions.filter((q) => !gone.has(q.lesson_id));
      this.s.cards = this.s.cards.filter((c) => !questions.has(c.question_id));
      this.s.attempts = this.s.attempts.filter((a) => !gone.has(a.lesson_id));
      this.s.tutor = this.s.tutor.filter((m) => !gone.has(m.lesson_id));
    }

    deletePath(pathId) {
      this.dropLessons(this.pathLessons(pathId).map((l) => l.id));
      this.s.paths = this.s.paths.filter((p) => p.id !== pathId);
    }

    // ---- editing a path -------------------------------------------------------------
    /** Renumber the lessons and recompute which one is open: passed and skipped stay; the
     *  first other lesson is available, later ones locked; nothing left to do = completed. */
    relock(pathId) {
      const rows = this.pathLessons(pathId);
      let foundCurrent = false;
      rows.forEach((lesson, position) => {
        lesson.position = position;
        if (!DONE.includes(lesson.status)) {
          lesson.status = foundCurrent ? "locked" : "available";
          foundCurrent = true;
        }
      });
      const path = this.s.paths.find((p) => p.id === pathId);
      if (path) path.status = foundCurrent || !rows.length ? "active" : "completed";
    }

    anyLesson(lessonId) {
      const lesson = this.s.lessons.find((l) => l.id === lessonId);
      if (!lesson) throw new UserError("That lesson no longer exists.");
      return lesson;
    }

    pathOf(lesson) { return this.s.paths.find((p) => p.id === lesson.path_id); }

    insertLesson(pathId, position, title, objective, searchQuery, concepts, origin) {
      for (const l of this.pathLessons(pathId)) if (l.position >= position) l.position += 1;
      const lesson = this.blankLesson(pathId, position, title, objective, searchQuery, concepts, origin);
      this.s.lessons.push(lesson);
      this.relock(pathId);
      return lesson.id;
    }

    skipLesson(lessonId) {
      const lesson = this.anyLesson(lessonId);
      if (lesson.status === "passed") throw new UserError("A passed lesson cannot be skipped.");
      lesson.status = "skipped";
      this.relock(lesson.path_id);
      return this.pathView(lesson.path_id);
    }

    restoreLesson(lessonId) {
      const lesson = this.anyLesson(lessonId);
      if (lesson.status === "skipped") { lesson.status = "locked"; this.relock(lesson.path_id); }
      return this.pathView(lesson.path_id);
    }

    moveLesson(lessonId, direction) {
      const lesson = this.anyLesson(lessonId);
      if (!["up", "down"].includes(direction)) throw new UserError("A lesson can only move up or down.");
      const target = lesson.position + (direction === "up" ? -1 : 1);
      const other = this.pathLessons(lesson.path_id).find((l) => l.position === target);
      if (!other) throw new UserError(`This lesson is already at the ${direction === "up" ? "top" : "bottom"}.`);
      if (lesson.status === "passed" || other.status === "passed") throw new UserError("Passed lessons stay where they are.");
      [lesson.position, other.position] = [other.position, lesson.position];
      this.relock(lesson.path_id);
      return this.pathView(lesson.path_id);
    }

    /** Add the learner's own topic. No AI call: the video and quiz are made when it is opened. */
    addLesson(pathId, title, afterLessonId = null) {
      const path = this.pathView(pathId);
      title = text(title);
      if (!title) throw new UserError("Enter a title for the topic.");
      if (title.length > MAX_TITLE_CHARS) throw new UserError(`Keep the title to ${MAX_TITLE_CHARS} characters or fewer.`);
      let position = path.lessons.length;
      if (afterLessonId) {
        const id = typeof afterLessonId === "number" ? afterLessonId
          : typeof afterLessonId === "string" && /^-?\d+$/.test(afterLessonId.trim()) ? Number(afterLessonId) : NaN;
        if (!Number.isInteger(id)) throw new UserError("Choose where the new topic goes.");
        const after = path.lessons.find((l) => l.id === id);
        if (!after) throw new UserError("The lesson to place it after no longer exists.");
        const current = path.lessons.find((l) => l.status === "available");
        // A new topic must not jump ahead of, and so lock, the lesson in progress.
        if (!current || after.position < current.position) throw new UserError("Add new topics after the lesson you are on.");
        position = after.position + 1;
      }
      this.insertLesson(pathId, position, title, "", `${path.topic} ${title}`, [], "user");
      return this.pathView(pathId);
    }

    removeLesson(lessonId) {
      const lesson = this.anyLesson(lessonId);
      if (!["user", "catchup"].includes(lesson.origin)) throw new UserError("Planned lessons cannot be removed. Skip it instead.");
      this.dropLessons([lessonId]);
      this.relock(lesson.path_id);
      return this.pathView(lesson.path_id);
    }

    /** Insert one short lesson on what the learner just missed, right before this lesson. */
    async addCatchup(lessonId) {
      const lesson = this.anyLesson(lessonId), path = this.pathOf(lesson);
      if (DONE.includes(lesson.status) || lesson.origin === "catchup") {
        throw new UserError("Catch-up lessons are for the lesson you are working on.");
      }
      const before = this.pathLessons(lesson.path_id).find((l) => l.position === lesson.position - 1);
      if (before && before.origin === "catchup" && !DONE.includes(before.status)) {
        throw new UserError("This lesson already has a catch-up lesson.");
      }
      const last = this.s.attempts.filter((a) => a.lesson_id === lessonId).at(-1);
      const missed = last ? last.missed : [];
      let plan = { title: `${lesson.title}: the basics again`, objective: "",
        search_query: `${lesson.title} explained simply`, concepts: [] };
      const llm = this.getLLM();
      if (llm !== null) {
        const data = await this.ask(llm,
          `Lesson: ${lesson.title}\nObjective: ${lesson.objective}\n` +
          `Learner level: ${path.level} (overall topic: ${path.topic})\n` +
          `The learner failed this lesson's quiz. Questions they missed:\n${JSON.stringify(missed)}\n\n` +
          "Plan one short catch-up lesson, taught by a single YouTube video, that fills the " +
          "gaps these misses show before the learner retries. Make it more basic than the " +
          "lesson itself.\n" +
          'JSON shape: {"title": str, "objective": one sentence, "search_query": a YouTube ' +
          'search likely to find a clear beginner explanation, "concepts": [2 to 5 key terms]}');
        const title = text(data.title);
        if (title) {
          plan = { title: title.slice(0, MAX_TITLE_CHARS), objective: text(data.objective),
            search_query: text(data.search_query) || plan.search_query, concepts: this.concepts(data.concepts) };
        }
      }
      const current = this.anyLesson(lessonId); // position may have changed while the AI was working
      const newId = this.insertLesson(current.path_id, current.position, plan.title, plan.objective,
        plan.search_query, plan.concepts, "catchup");
      return { lesson_id: newId, path: this.pathView(current.path_id) };
    }

    // ---- lessons --------------------------------------------------------------------
    lesson(lessonId) {
      const lesson = this.anyLesson(lessonId);
      if (lesson.status === "locked") throw new UserError("Pass the earlier lessons to unlock this one.");
      return lesson;
    }

    _questions(lessonId) {
      return this.s.questions.filter((q) => q.lesson_id === lessonId && q.active);
    }

    /** No video, no quiz, or demo-mode content that a now-connected AI model should replace. */
    needsPrepare(lesson) {
      if (!lesson.video_id || !this._questions(lesson.id).length) return true;
      return lesson.summary === DEMO_SUMMARY && this.aiReady();
    }

    lessonView(lessonId) {
      const l = this.lesson(lessonId);
      return { id: l.id, path_id: l.path_id, position: l.position, title: l.title, objective: l.objective,
        status: l.status, best_pct: l.best_pct, attempts: l.attempts, concepts: l.concepts,
        video: l.video_id ? { id: l.video_id, title: l.video_title, channel: l.channel,
          duration_s: l.duration_s, reason: l.pick_reason } : null,
        summary: l.summary, key_points: l.key_points, note: l.note, origin: l.origin, chat: this.chat(lessonId),
        question_count: this._questions(lessonId).length, needs_prepare: this.needsPrepare(l),
        ai_enabled: this.aiReady(), demo: !this.s.settings.provider };
    }

    /** Deactivate a lesson's questions and prune their review cards. A new video makes every
     *  old card irrelevant; new questions on the same video keep the cards still being
     *  relearned (reps = 0) and drop the ones last answered correctly. */
    retireQuestions(lessonId, videoChanged) {
      const ids = new Set(this.s.questions.filter((q) => q.lesson_id === lessonId).map((q) => q.id));
      this.s.cards = this.s.cards.filter((c) => !ids.has(c.question_id) || (!videoChanged && c.reps === 0));
      for (const q of this.s.questions) if (q.lesson_id === lessonId) q.active = false;
    }

    storeVideo(lesson, video, transcript, reason) {
      this.retireQuestions(lesson.id, true);
      Object.assign(lesson, { video_id: video.id, video_title: video.title, channel: video.channel || "",
        duration_s: video.duration_s || 0, pick_reason: reason, transcript, summary: null, note: null, key_points: [] });
    }

    async chooseVideo(lesson) {
      const yt = this.youtubeFactory(), path = this.pathOf(lesson);
      let found;
      try { found = await yt.search(lesson.search_query, 12); }
      catch (e) { throw new UserError(e.message); }
      const fits = found.filter((v) => !lesson.tried_videos.includes(v.id)
        && (!v.duration_s || (v.duration_s >= MIN_SECONDS && v.duration_s <= MAX_SECONDS)));
      const candidates = [];
      for (const v of fits) { // keep the first few that actually have a transcript
        const transcript = await yt.transcript(v.id);
        if (transcript) candidates.push({ ...v, transcript });
        if (candidates.length === 4) break;
      }
      if (!candidates.length) {
        throw new UserError("No suitable video with a transcript was found for this lesson. Paste a YouTube link of your own to continue.");
      }
      let choice = candidates[0], reason = "Top search result with a transcript.";
      const llm = this.getLLM();
      if (llm !== null && candidates.length > 1) {
        const listing = candidates.map((c) => ({ video_id: c.id, title: c.title, channel: c.channel,
          minutes: Math.round(c.duration_s / 60) || null, transcript_start: c.transcript.slice(0, 1500) }));
        const data = await this.ask(llm,
          `Lesson: ${lesson.title}\nObjective: ${lesson.objective}\n` +
          `Learner level: ${path.level} (overall topic: ${path.topic})\n\n` +
          "Pick the one video that will teach this lesson best. Judge whether it covers the " +
          "objective, suits the level, explains clearly and accurately, and gets to the point. " +
          `Candidates:\n${JSON.stringify(listing)}\n\n` +
          'JSON shape: {"video_id": str, "reason": one sentence for the learner}');
        const picked = candidates.find((c) => c.id === data.video_id);
        if (picked) { choice = picked; reason = text(data.reason) || "Best fit for this lesson."; }
      }
      this.storeVideo(lesson, choice, choice.transcript, reason);
    }

    async generateQuiz(lessonId) {
      const lesson = this.lesson(lessonId), path = this.pathOf(lesson);
      const transcript = lesson.transcript || "";
      const llm = this.getLLM();
      let questions, summary, points, note;
      if (llm === null) {
        questions = quiz.offlineQuestions(transcript, 6, lesson.attempts);
        summary = DEMO_SUMMARY; points = []; note = null;
      } else {
        if (transcript.length > MAX_TRANSCRIPT_CHARS) {
          throw new UserError("This video's transcript is too long to quiz on in one go. Choose a shorter video for this lesson.");
        }
        const earlier = this.s.questions.filter((q) => q.lesson_id === lessonId && !q.active)
          .slice(-20).reverse().map((q) => quiz.promptText(q.payload));
        const avoid = earlier.length
          ? `\nThe learner has already seen these questions; write different ones:\n${JSON.stringify(earlier)}\n` : "";
        const data = await this.ask(llm,
          `Lesson: ${lesson.title}\nObjective: ${lesson.objective}\nLearner level: ${path.level}\n\n` +
          `Transcript of the video the learner just watched:\n<transcript>\n${transcript}\n</transcript>\n${avoid}\n` +
          "Write a 2 to 3 sentence summary of what the video teaches, 3 to 5 key points, a lesson " +
          "note, and 8 quiz questions. The note is a 300 to 500 word explanation of what the " +
          "video teaches, written for this learner's level so they can study from it without " +
          "rewatching; plain text, with a line starting '## ' for each heading and lines " +
          "starting '- ' for bullets. Every question must be answerable from this transcript and must " +
          "test understanding of the ideas taught, never trivia such as the speaker's name, " +
          "sponsors or jokes. Mix the types: about 3 mcq, 1 or 2 tf, 1 or 2 fill, 1 match if " +
          "the video defines several terms, 1 order only if it teaches a real sequence of " +
          "steps, and 1 flash. Give each graded question a one-sentence explanation.\n" +
          "Question shapes:\n" +
          '{"type": "mcq", "prompt": str, "options": [4 strings], "answer": <index 0-3>, "explanation": str}\n' +
          '{"type": "tf", "prompt": a statement, "answer": true or false, "explanation": str}\n' +
          '{"type": "fill", "prompt": a sentence with ___ for one missing word or short term, ' +
          '"answer": str, "accept": [other spellings that are also right], "explanation": str}\n' +
          '{"type": "order", "prompt": str, "items": [3 to 6 steps in the correct order], "explanation": str}\n' +
          '{"type": "match", "prompt": str, "pairs": [[term, meaning], ... 3 to 5 pairs], "explanation": str}\n' +
          '{"type": "flash", "front": a question, "back": the answer}\n' +
          'JSON shape: {"summary": str, "key_points": [str], "note": str, "questions": [...]}');
        questions = (Array.isArray(data.questions) ? data.questions : []).map(quiz.validate).filter(Boolean);
        summary = text(data.summary);
        points = (Array.isArray(data.key_points) ? data.key_points : []).map(text).filter(Boolean);
        note = text(data.note) || null;
      }
      if (questions.length < 3) throw new UserError("A usable quiz could not be made from this video. Try a different video.");
      this.retireQuestions(lessonId, false);
      for (const q of questions) this.s.questions.push({ id: this.nextId(), lesson_id: lessonId, payload: q, active: true });
      Object.assign(lesson, { summary, key_points: points, note });
    }

    /** Make sure the lesson has a video and an up-to-date quiz, then return it. */
    async prepareLesson(lessonId) {
      const lesson = this.lesson(lessonId);
      if (!lesson.video_id) await this.chooseVideo(lesson);
      if (this.needsPrepare(lesson)) await this.generateQuiz(lessonId);
      return this.lessonView(lessonId);
    }

    async swapVideo(lessonId) {
      const lesson = this.lesson(lessonId);
      if (lesson.video_id && !lesson.tried_videos.includes(lesson.video_id)) lesson.tried_videos.push(lesson.video_id);
      await this.chooseVideo(lesson);
      await this.generateQuiz(lessonId);
      return this.lessonView(lessonId);
    }

    async setVideo(lessonId, url) {
      const lesson = this.lesson(lessonId);
      const videoId = LL.youtube.parseVideoId(url);
      if (!videoId) throw new UserError("That does not look like a YouTube link.");
      const yt = this.youtubeFactory();
      const transcript = await yt.transcript(videoId);
      if (!transcript) throw new UserError("That video has no English transcript, so a quiz cannot be made from it.");
      let info;
      try { info = await yt.info(videoId); }
      catch (e) { throw new UserError(e.message); }
      this.storeVideo(lesson, info, transcript, "You chose this video.");
      await this.generateQuiz(lessonId);
      return this.lessonView(lessonId);
    }

    async newQuiz(lessonId) {
      this.lesson(lessonId);
      await this.generateQuiz(lessonId);
      return this.lessonView(lessonId);
    }

    // ---- quizzes --------------------------------------------------------------------
    quizView(lessonId) {
      this.lesson(lessonId);
      return this._questions(lessonId).map((q) => quiz.pub(q.id, q.payload));
    }

    question(questionId) {
      const row = this.s.questions.find((q) => q.id === questionId);
      if (!row) throw new UserError("That question no longer exists.");
      return row.payload;
    }

    check(questionId, answer) {
      const q = this.question(questionId);
      return { correct: quiz.grade(q, answer), answer: quiz.answerText(q), explanation: q.explanation || "" };
    }

    submitQuiz(lessonId, answers) {
      const lesson = this.lesson(lessonId);
      const questions = this._questions(lessonId);
      if (!questions.length) throw new UserError("This lesson has no quiz yet.");
      answers = answers && typeof answers === "object" ? answers : {};
      const tomorrow = sm2.dueAfter(1);
      const keepLearned = this.aiReady(); // demo-mode word blanks are not worth reviewing
      const results = [];
      for (const { id, payload: q } of questions) {
        const ok = quiz.grade(q, answers[String(id)]);
        results.push({ id, correct: ok, prompt: quiz.promptText(q), answer: quiz.answerText(q), explanation: q.explanation || "" });
        const card = this.s.cards.find((c) => c.question_id === id);
        if (!ok) { // missed questions come back as spaced reviews
          if (card) Object.assign(card, { due: tomorrow, reps: 0, interval: 0 });
          else this.s.cards.push({ id: this.nextId(), question_id: id, ease: 2.5, interval: 0, reps: 0, due: tomorrow });
        } else if (keepLearned && !card) { // everything learned joins review, later than the misses
          this.s.cards.push({ id: this.nextId(), question_id: id, ease: 2.5, interval: LEARNED_CARD_DAYS,
            reps: 1, due: sm2.dueAfter(LEARNED_CARD_DAYS) });
        }
      }
      const correct = results.filter((r) => r.correct).length, total = results.length;
      const pct = Math.round((100 * correct) / total);
      const passed = pct >= PASS_PCT;
      const wasDone = DONE.includes(lesson.status), wasCatchup = lesson.origin === "catchup";
      const firstPass = passed && lesson.status !== "passed";
      const xp = correct * XP_CORRECT + (firstPass ? XP_PASS : 0);
      this.addXp(xp);
      this.s.attempts.push({ id: this.nextId(), lesson_id: lessonId, correct, total,
        missed: results.filter((r) => !r.correct).map((r) => r.prompt), created_at: new Date().toISOString() });
      lesson.attempts += 1;
      lesson.best_pct = Math.max(lesson.best_pct, pct);
      let nextId = null, completed = false;
      if (passed) {
        lesson.status = "passed";
        this.relock(lesson.path_id);
        const next = this.pathLessons(lesson.path_id).find((l) => l.status === "available");
        nextId = next ? next.id : null;
        completed = !next;
      }
      return { correct, total, pct, passed, pass_pct: PASS_PCT, xp, results, next_lesson_id: nextId,
        path_completed: completed, reviews_all: keepLearned, can_catch_up: !passed && !wasDone && !wasCatchup,
        path_id: lesson.path_id, stats: this.stats() };
    }

    // ---- tutor ----------------------------------------------------------------------
    chat(lessonId) {
      return this.s.tutor.filter((m) => m.lesson_id === lessonId).map((m) => ({ role: m.role, content: m.content }));
    }

    async tutorAsk(lessonId, message) {
      const lesson = this.lesson(lessonId), path = this.pathOf(lesson);
      message = text(message);
      if (!message) throw new UserError("Type a question for the tutor.");
      if (message.length > MAX_TUTOR_CHARS) throw new UserError(`Keep your message to ${MAX_TUTOR_CHARS} characters or fewer.`);
      const llm = this.getLLM();
      if (llm === null) throw new UserError("The tutor needs an AI model. Connect one in Settings.");
      // Context is the lesson note, never the transcript, to keep each message cheap.
      const material = lesson.note || [lesson.summary || "", ...lesson.key_points.map((p) => "- " + p)].join("\n").trim();
      const history = this.chat(lessonId).slice(-TUTOR_HISTORY)
        .map((m) => `${m.role === "user" ? "Learner" : "Tutor"}: ${m.content}`).join("\n");
      const prompt = `Lesson: ${lesson.title}\nObjective: ${lesson.objective}\n` +
        `Learner level: ${path.level} (overall topic: ${path.topic})\n\n` +
        `<lesson_note>\n${material || "No note is available for this lesson."}\n</lesson_note>\n\n` +
        (history ? `Conversation so far:\n${history}\n\n` : "") + `Learner: ${message}`;
      let reply;
      try { reply = text(await llm.chat(TUTOR_SYSTEM, prompt, false)); }
      catch (e) {
        if (e instanceof LLMError) throw new UserError(e.message);
        throw e;
      }
      if (!reply) throw new UserError("The tutor did not answer. Try again.");
      this.s.tutor.push({ lesson_id: lessonId, role: "user", content: message },
        { lesson_id: lessonId, role: "tutor", content: reply });
      return { reply, messages: this.chat(lessonId) };
    }

    tutorClear(lessonId) {
      this.s.tutor = this.s.tutor.filter((m) => m.lesson_id !== lessonId);
      return { messages: [] };
    }

    // ---- spaced review --------------------------------------------------------------
    reviewQueue() {
      const today = LL.today();
      return this.s.cards.filter((c) => c.due <= today)
        .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.id - b.id)).slice(0, 30)
        .map((c) => {
          const q = this.s.questions.find((x) => x.id === c.question_id);
          const lesson = this.s.lessons.find((l) => l.id === q.lesson_id);
          return { card_id: c.id, lesson: lesson.title, topic: this.pathOf(lesson).topic, question: quiz.pub(q.id, q.payload) };
        });
    }

    reviewAnswer(cardId, answer) {
      const card = this.s.cards.find((c) => c.id === cardId);
      if (!card) throw new UserError("That review card no longer exists.");
      const q = this.question(card.question_id);
      const ok = quiz.grade(q, answer);
      const [ease, interval, reps] = sm2.review(card.ease, card.interval, card.reps, ok ? 4 : 1);
      Object.assign(card, { ease, interval, reps, due: sm2.dueAfter(interval) });
      if (ok) this.addXp(XP_REVIEW);
      return { correct: ok, answer: quiz.answerText(q), explanation: q.explanation || "",
        next_in_days: interval, xp: ok ? XP_REVIEW : 0 };
    }

    // ---- backup ---------------------------------------------------------------------
    /** Everything except API keys, as text the learner can save and load on another device. */
    exportData() {
      const { api_key, youtube_key, ...settings } = this.s.settings;
      return JSON.stringify({ app: "learnloop", exported_at: new Date().toISOString(), state: { ...this.s, settings } });
    }

    /** Replace this device's progress with a backup. This device's own keys are kept. */
    importData(textData) {
      let data;
      try { data = JSON.parse(textData); } catch { throw new UserError("That file is not a LearnLoop backup."); }
      const incoming = data && data.app === "learnloop" && data.state;
      if (!incoming || !Array.isArray(incoming.paths) || !Array.isArray(incoming.lessons) || !Array.isArray(incoming.questions)) {
        throw new UserError("That file is not a LearnLoop backup.");
      }
      if (incoming.version > STATE_VERSION) throw new UserError("That backup comes from a newer version of LearnLoop. Update the app first.");
      const { api_key = "", youtube_key = "" } = this.s.settings;
      const fresh = { ...newState(), ...incoming, settings: { ...incoming.settings, api_key, youtube_key } };
      for (const key of Object.keys(this.s)) delete this.s[key];
      Object.assign(this.s, fresh);
      return this.state();
    }
  }

  Object.assign(LL, { Engine, newState, STATE_VERSION });
})(typeof self !== "undefined" ? self : globalThis);
