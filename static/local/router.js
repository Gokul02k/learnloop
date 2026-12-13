// Maps the app's API calls (method + path, same as the Python server) onto the engine.
(function (root) {
  "use strict";
  const LL = root.LL;

  /** Returns handle(method, path, body) -> result. `save` runs after every call that can change state. */
  LL.makeRouter = function (e, save) {
    const str = (v) => String(v == null ? "" : v);
    const routes = [
      ["GET", /^\/api\/state$/, () => ({ ...e.state(), presets: LL.PRESETS })],
      ["POST", /^\/api\/settings$/, (m, b) => e.saveSettings(b)],
      ["POST", /^\/api\/models$/, async (m, b) => ({ models: await e.listModels(b) })],
      ["POST", /^\/api\/placement$/, (m, b) => e.placement(str(b.topic), str(b.goal), str(b.level || "beginner"))],
      ["POST", /^\/api\/paths$/, (m, b) => e.createPath(str(b.topic), str(b.goal), str(b.level || "beginner"), b.placement_token, b.answers)],
      ["GET", /^\/api\/paths\/(\d+)$/, (m) => e.pathView(m)],
      ["DELETE", /^\/api\/paths\/(\d+)$/, (m) => { e.deletePath(m); return { ok: true }; }],
      ["POST", /^\/api\/paths\/(\d+)\/lessons$/, (m, b) => e.addLesson(m, b.title, b.after)],
      ["GET", /^\/api\/lessons\/(\d+)$/, (m) => e.lessonView(m)],
      ["DELETE", /^\/api\/lessons\/(\d+)$/, (m) => e.removeLesson(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/skip$/, (m) => e.skipLesson(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/restore$/, (m) => e.restoreLesson(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/move$/, (m, b) => e.moveLesson(m, str(b.direction))],
      ["POST", /^\/api\/lessons\/(\d+)\/catchup$/, (m) => e.addCatchup(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/tutor$/, (m, b) => e.tutorAsk(m, str(b.message))],
      ["DELETE", /^\/api\/lessons\/(\d+)\/tutor$/, (m) => e.tutorClear(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/prepare$/, (m) => e.prepareLesson(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/swap$/, (m) => e.swapVideo(m)],
      ["POST", /^\/api\/lessons\/(\d+)\/video$/, (m, b) => e.setVideo(m, str(b.url))],
      ["POST", /^\/api\/lessons\/(\d+)\/requiz$/, (m) => e.newQuiz(m)],
      ["GET", /^\/api\/lessons\/(\d+)\/quiz$/, (m) => ({ questions: e.quizView(m) })],
      ["POST", /^\/api\/lessons\/(\d+)\/submit$/, (m, b) => e.submitQuiz(m, b.answers)],
      ["POST", /^\/api\/check$/, (m, b) => e.check(Number(b.question_id) || 0, b.answer)],
      ["GET", /^\/api\/review$/, () => ({ cards: e.reviewQueue() })],
      ["POST", /^\/api\/review\/(\d+)$/, (m, b) => e.reviewAnswer(m, b.answer)],
      ["GET", /^\/api\/export$/, () => ({ text: e.exportData() })],
      ["POST", /^\/api\/import$/, (m, b) => e.importData(str(b.text))],
    ];
    return async function handle(method, path, body) {
      path = path.split("?")[0].replace(/\/$/, "");
      for (const [routeMethod, pattern, fn] of routes) {
        const match = pattern.exec(path);
        if (!match || routeMethod !== method) continue;
        try {
          return await fn(match[1] ? Number(match[1]) : null, body && typeof body === "object" ? body : {});
        } catch (err) {
          if (err instanceof LL.UserError) throw err;
          throw new Error(`Unexpected error: ${err.message}`);
        } finally {
          // A failed call can still have changed state (for example a video was chosen before
          // quiz writing failed), so save either way. Reads have nothing to save.
          if (method !== "GET") await save();
        }
      }
      throw new Error("Not found.");
    };
  };
})(typeof self !== "undefined" ? self : globalThis);
