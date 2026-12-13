// SM-2 spaced repetition: decides when a question comes back.
(function (root) {
  "use strict";
  const LL = root.LL;

  /** New [ease, intervalDays, reps] after a review graded 0-5. */
  function review(ease, interval, reps, quality) {
    quality = Math.max(0, Math.min(5, quality));
    if (quality < 3) { reps = 0; interval = 1; }
    else {
      reps += 1;
      interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ease);
    }
    ease = Math.max(1.3, ease + 0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
    return [Math.round(ease * 100) / 100, interval, reps];
  }

  function dueAfter(days, today) {
    const [y, m, d] = (today || LL.today()).split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d + days));
    return date.toISOString().slice(0, 10);
  }

  LL.sm2 = { review, dueAfter };
})(typeof self !== "undefined" ? self : globalThis);
