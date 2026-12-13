"""The learning loop: plan a path, pick a video per lesson, quiz on it, adapt, schedule reviews."""
from __future__ import annotations

import json
import secrets
from datetime import date, timedelta

from . import quiz, sm2
from .db import DB
from .llm import LLMError, extract_json, make_llm
from .youtube import YouTube, YouTubeError, parse_video_id

PASS_PCT = 70
LEVELS = ("beginner", "intermediate", "advanced")
MIN_SECONDS, MAX_SECONDS = 3 * 60, 50 * 60
MAX_TRANSCRIPT_CHARS = 60_000
XP_CORRECT, XP_PASS, XP_REVIEW = 10, 20, 5
DONE = ("passed", "skipped")
DEMO_SUMMARY = "Demo mode: add an AI model in Settings for summaries and real quizzes."
MAX_TITLE_CHARS, MAX_TUTOR_CHARS, TUTOR_HISTORY = 120, 2000, 10
LEARNED_CARD_DAYS = 4  # a question answered correctly first comes back after this many days

SYSTEM = ("You design learning paths and quizzes for a self-study app that teaches with YouTube "
          "videos. Reply with a single JSON object and nothing else: no prose, no code fences.")


TUTOR_SYSTEM = (
    "You are a patient tutor inside a self-study app. The learner is working through the lesson "
    "described in the message. Explain at their level with short, concrete examples. Guide rather "
    "than hand over answers: if they ask for the answer to a quiz question, give a hint and the "
    "reasoning that leads to it, not the answer itself. If they ask about something the lesson "
    "note does not cover, answer from general knowledge and say that it goes beyond the video. "
    "Keep replies to about 150 words unless they ask for more. Reply in plain text without "
    "markdown headings.")


class UserError(Exception):
    """A problem the learner can act on; its message is shown in the app."""


def _demo_outline(topic: str) -> list[dict]:
    stages = [("Introduction", "for beginners introduction"), ("Core concepts", "core concepts explained"),
              ("Hands-on tutorial", "tutorial step by step"), ("Worked examples", "practice examples"),
              ("Common mistakes and next steps", "common mistakes tips")]
    return [{"title": f"{topic}: {name}", "objective": f"Understand {name.lower()} of {topic}.",
             "search_query": f"{topic} {query}", "concepts": []} for name, query in stages]


class Engine:
    def __init__(self, db: DB, llm_factory=None, youtube_factory=None):
        self.db = db
        self._llm_factory = llm_factory or self._llm_from_settings
        self._yt_factory = youtube_factory or (lambda: YouTube(self.db.get_setting("youtube_key")))
        self._placements: dict[str, list[dict]] = {}

    # ---- providers -------------------------------------------------------------------
    def _llm_from_settings(self):
        g = self.db.get_setting
        return make_llm(g("provider"), g("base_url"), g("api_key"), g("model"))

    def _ai_ready(self) -> bool:
        """Whether an AI model is usable. Broken settings count as "no", not as an error."""
        try:
            return self._llm_factory() is not None
        except LLMError:
            return False

    def _ask(self, llm, prompt: str) -> dict:
        """One JSON round trip to the model, with a single retry on unparseable output."""
        last = None
        for _ in range(2):
            try:
                data = extract_json(llm.chat(SYSTEM, prompt))
                if isinstance(data, dict):
                    return data
                last = LLMError("The AI model returned a list where an object was expected.")
            except LLMError as e:
                last = e
                if "JSON" not in str(e):
                    break
        raise UserError(str(last))

    # ---- overview --------------------------------------------------------------------
    def settings_view(self) -> dict:
        g = self.db.get_setting
        return {"provider": g("provider"), "base_url": g("base_url"), "model": g("model"),
                "has_api_key": bool(g("api_key")), "has_youtube_key": bool(g("youtube_key"))}

    def save_settings(self, data: dict) -> dict:
        for key in ("provider", "base_url", "model"):
            if key in data:
                self.db.set_setting(key, str(data[key] or "").strip())
        for key in ("api_key", "youtube_key"):  # blank means "keep what is stored"
            if data.get(key):
                self.db.set_setting(key, str(data[key]).strip())
        for key in data.get("clear") or []:
            if key in ("api_key", "youtube_key"):
                self.db.set_setting(key, "")
        return self.settings_view()

    def list_models(self, data: dict) -> list[str]:
        g = self.db.get_setting
        try:
            llm = make_llm(data.get("provider") or g("provider"), data.get("base_url") or "",
                           data.get("api_key") or g("api_key"), "")
            if llm is None:
                raise UserError("Choose an AI provider first.")
            return llm.list_models()
        except LLMError as e:
            raise UserError(str(e)) from e

    def stats(self) -> dict:
        days = {r["day"]: r["xp"] for r in self.db.all("SELECT day, xp FROM activity")}
        xp = sum(days.values())
        day, streak = date.today(), 0
        if day.isoformat() not in days:  # today not done yet does not break the streak
            day -= timedelta(days=1)
        while day.isoformat() in days:
            streak, day = streak + 1, day - timedelta(days=1)
        due = self.db.one("SELECT COUNT(*) n FROM cards WHERE due <= ?", (date.today().isoformat(),))["n"]
        return {"xp": xp, "level": xp // 200 + 1, "level_progress": xp % 200 / 200,
                "streak": streak, "due_reviews": due, "xp_today": days.get(date.today().isoformat(), 0)}

    def _add_xp(self, amount: int) -> None:
        self.db.run("INSERT INTO activity(day, xp) VALUES(?, ?) "
                    "ON CONFLICT(day) DO UPDATE SET xp = xp + excluded.xp",
                    (date.today().isoformat(), amount))

    def state(self) -> dict:
        paths = self.db.all(
            "SELECT p.*, COUNT(l.id) total, SUM(l.status IN ('passed','skipped')) done FROM paths p "
            "LEFT JOIN lessons l ON l.path_id = p.id GROUP BY p.id ORDER BY p.id DESC")
        for p in paths:
            p["done"] = p["done"] or 0
        return {"settings": self.settings_view(), "stats": self.stats(), "paths": paths,
                "ai_enabled": bool(self.db.get_setting("provider"))}

    # ---- creating a path -------------------------------------------------------------
    def placement(self, topic: str, goal: str, level: str) -> dict:
        """Three questions that check the learner's stated level. Needs an AI model."""
        llm = self._llm_factory()
        if llm is None:
            return {"token": None, "questions": []}
        data = self._ask(llm, (
            f"A learner wants to study: {topic}\nTheir goal: {goal or 'not stated'}\n"
            f"They describe themselves as: {level}\n\n"
            "Write exactly 3 multiple-choice questions that check how much they already know: "
            "the first basic, the second intermediate, the third advanced. Four options each, "
            "one clearly correct.\n"
            'JSON shape: {"questions": [{"prompt": str, "options": [str, str, str, str], '
            '"answer": <index of the correct option, 0-3>, "explanation": str}]}'))
        questions = [q for q in (quiz.validate({**q, "type": "mcq"}) for q in data.get("questions") or []
                                 if isinstance(q, dict)) if q][:3]
        if not questions:
            return {"token": None, "questions": []}
        token = secrets.token_hex(8)
        self._placements[token] = questions
        return {"token": token, "questions": [quiz.public(i, q) for i, q in enumerate(questions)]}

    def create_path(self, topic: str, goal: str = "", level: str = "beginner",
                    placement_token: str | None = None, answers: list | None = None) -> dict:
        topic, goal = topic.strip(), goal.strip()
        if not topic:
            raise UserError("Enter a topic to learn.")
        level = level if level in LEVELS else "beginner"
        placement_note = ""
        questions = self._placements.pop(placement_token, None) if placement_token else None
        if questions and answers is not None:
            correct = sum(quiz.grade(q, a) for q, a in zip(questions, answers))
            index = LEVELS.index(level)
            if correct == len(questions):
                index = min(index + 1, len(LEVELS) - 1)
            elif correct <= 1:
                index = max(index - 1, 0)
            level = LEVELS[index]
            placement_note = f"They got {correct} of {len(questions)} level-check questions right. "
        llm = self._llm_factory()
        if llm is None:
            lessons = _demo_outline(topic)
        else:
            data = self._ask(llm, (
                f"Topic: {topic}\nGoal: {goal or 'a solid working understanding'}\nLevel: {level}\n"
                f"{placement_note}\n"
                "Plan a learning path of 6 to 10 lessons that takes this learner from their level "
                "to the goal. Each lesson is taught by one YouTube video of roughly 5 to 30 minutes, "
                "so each must be one focused subject that tutorial videos commonly cover. Order them "
                "so each builds on the ones before; skip what this level already knows.\n"
                'JSON shape: {"lessons": [{"title": str, "objective": one sentence saying what the '
                'learner can do afterwards, "search_query": a YouTube search likely to find a good '
                'tutorial for exactly this lesson, "concepts": [3 to 6 key terms]}]}'))
            lessons = [l for l in data.get("lessons") or []
                       if isinstance(l, dict) and str(l.get("title", "")).strip()][:12]
            if not lessons:
                raise UserError("The AI model did not return a usable lesson plan. Try again.")
        path_id = self.db.run("INSERT INTO paths(topic, goal, level) VALUES(?,?,?)", (topic, goal, level))
        for i, l in enumerate(lessons):
            title = str(l["title"]).strip()
            concepts = [str(c) for c in l.get("concepts") or [] if isinstance(c, (str, int, float))]
            self.db.run(
                "INSERT INTO lessons(path_id, position, title, objective, search_query, concepts, status) "
                "VALUES(?,?,?,?,?,?,?)",
                (path_id, i, title, str(l.get("objective") or "").strip(),
                 str(l.get("search_query") or "").strip() or f"{topic} {title}",
                 json.dumps(concepts), "locked"))
        self._relock(path_id)
        return self.path_view(path_id)

    def path_view(self, path_id: int) -> dict:
        path = self.db.one("SELECT * FROM paths WHERE id=?", (path_id,))
        if not path:
            raise UserError("That path no longer exists.")
        path["lessons"] = self.db.all(
            "SELECT id, position, title, objective, status, best_pct, attempts, video_id, origin "
            "FROM lessons WHERE path_id=? ORDER BY position", (path_id,))
        return path

    def delete_path(self, path_id: int) -> None:
        self.db.run("DELETE FROM paths WHERE id=?", (path_id,))

    # ---- editing a path --------------------------------------------------------------
    def _relock(self, path_id: int) -> None:
        """Renumber the lessons and recompute which one is open.

        Passed and skipped lessons stay as they are; the first other lesson is available and
        every later one is locked. The path is completed when nothing is left to do.
        """
        rows = self.db.all("SELECT id, status FROM lessons WHERE path_id=? ORDER BY position, id", (path_id,))
        found_current = False
        for position, row in enumerate(rows):
            status = row["status"]
            if status not in DONE:
                status = "locked" if found_current else "available"
                found_current = True
            self.db.run("UPDATE lessons SET position=?, status=? WHERE id=?", (position, status, row["id"]))
        self.db.run("UPDATE paths SET status=? WHERE id=?",
                    ("active" if found_current or not rows else "completed", path_id))

    def _any_lesson(self, lesson_id: int) -> dict:
        lesson = self.db.one(
            "SELECT l.*, p.topic, p.level, p.goal FROM lessons l JOIN paths p ON p.id = l.path_id "
            "WHERE l.id=?", (lesson_id,))
        if not lesson:
            raise UserError("That lesson no longer exists.")
        return lesson

    def _insert_lesson(self, path_id: int, position: int, title: str, objective: str,
                       search_query: str, concepts: list, origin: str) -> int:
        self.db.run("UPDATE lessons SET position = position + 1 WHERE path_id=? AND position>=?",
                    (path_id, position))
        lesson_id = self.db.run(
            "INSERT INTO lessons(path_id, position, title, objective, search_query, concepts, status, origin) "
            "VALUES(?,?,?,?,?,?,'locked',?)",
            (path_id, position, title, objective, search_query, json.dumps(concepts), origin))
        self._relock(path_id)
        return lesson_id

    def skip_lesson(self, lesson_id: int) -> dict:
        lesson = self._any_lesson(lesson_id)
        if lesson["status"] == "passed":
            raise UserError("A passed lesson cannot be skipped.")
        self.db.run("UPDATE lessons SET status='skipped' WHERE id=?", (lesson_id,))
        self._relock(lesson["path_id"])
        return self.path_view(lesson["path_id"])

    def restore_lesson(self, lesson_id: int) -> dict:
        lesson = self._any_lesson(lesson_id)
        if lesson["status"] == "skipped":
            self.db.run("UPDATE lessons SET status='locked' WHERE id=?", (lesson_id,))
            self._relock(lesson["path_id"])
        return self.path_view(lesson["path_id"])

    def move_lesson(self, lesson_id: int, direction: str) -> dict:
        lesson = self._any_lesson(lesson_id)
        if direction not in ("up", "down"):
            raise UserError("A lesson can only move up or down.")
        other = self.db.one("SELECT id, status, position FROM lessons WHERE path_id=? AND position=?",
                            (lesson["path_id"], lesson["position"] + (-1 if direction == "up" else 1)))
        if not other:
            raise UserError(f"This lesson is already at the {'top' if direction == 'up' else 'bottom'}.")
        if "passed" in (lesson["status"], other["status"]):
            raise UserError("Passed lessons stay where they are.")
        self.db.run("UPDATE lessons SET position=? WHERE id=?", (other["position"], lesson_id))
        self.db.run("UPDATE lessons SET position=? WHERE id=?", (lesson["position"], other["id"]))
        self._relock(lesson["path_id"])
        return self.path_view(lesson["path_id"])

    def add_lesson(self, path_id: int, title: str, after_lesson_id: int | None = None) -> dict:
        """Add the learner's own topic. No AI call: the video and quiz are made when it is opened."""
        path = self.path_view(path_id)
        title = str(title or "").strip()
        if not title:
            raise UserError("Enter a title for the topic.")
        if len(title) > MAX_TITLE_CHARS:
            raise UserError(f"Keep the title to {MAX_TITLE_CHARS} characters or fewer.")
        lessons = path["lessons"]
        position = len(lessons)
        if after_lesson_id:
            try:
                after_lesson_id = int(after_lesson_id)
            except (TypeError, ValueError):
                raise UserError("Choose where the new topic goes.") from None
            after = next((l for l in lessons if l["id"] == after_lesson_id), None)
            if not after:
                raise UserError("The lesson to place it after no longer exists.")
            current = next((l for l in lessons if l["status"] == "available"), None)
            # A new topic must not jump ahead of, and so lock, the lesson in progress.
            if current is None or after["position"] < current["position"]:
                raise UserError("Add new topics after the lesson you are on.")
            position = after["position"] + 1
        self._insert_lesson(path_id, position, title, "", f"{path['topic']} {title}", [], "user")
        return self.path_view(path_id)

    def remove_lesson(self, lesson_id: int) -> dict:
        lesson = self._any_lesson(lesson_id)
        if lesson["origin"] not in ("user", "catchup"):
            raise UserError("Planned lessons cannot be removed. Skip it instead.")
        self.db.run("DELETE FROM lessons WHERE id=?", (lesson_id,))
        self._relock(lesson["path_id"])
        return self.path_view(lesson["path_id"])

    def add_catchup(self, lesson_id: int) -> dict:
        """Insert one short lesson on what the learner just missed, right before this lesson."""
        lesson = self._any_lesson(lesson_id)
        if lesson["status"] in DONE or lesson["origin"] == "catchup":
            raise UserError("Catch-up lessons are for the lesson you are working on.")
        before = self.db.one("SELECT origin, status FROM lessons WHERE path_id=? AND position=?",
                             (lesson["path_id"], lesson["position"] - 1))
        if before and before["origin"] == "catchup" and before["status"] not in DONE:
            raise UserError("This lesson already has a catch-up lesson.")
        last = self.db.one("SELECT missed FROM attempts WHERE lesson_id=? ORDER BY id DESC LIMIT 1", (lesson_id,))
        missed = json.loads(last["missed"]) if last else []
        plan = {"title": f"{lesson['title']}: the basics again", "objective": "",
                "search_query": f"{lesson['title']} explained simply", "concepts": []}
        llm = self._llm_factory()
        if llm is not None:
            data = self._ask(llm, (
                f"Lesson: {lesson['title']}\nObjective: {lesson['objective']}\n"
                f"Learner level: {lesson['level']} (overall topic: {lesson['topic']})\n"
                f"The learner failed this lesson's quiz. Questions they missed:\n"
                f"{json.dumps(missed, ensure_ascii=False)}\n\n"
                "Plan one short catch-up lesson, taught by a single YouTube video, that fills the "
                "gaps these misses show before the learner retries. Make it more basic than the "
                "lesson itself.\n"
                'JSON shape: {"title": str, "objective": one sentence, "search_query": a YouTube '
                'search likely to find a clear beginner explanation, "concepts": [2 to 5 key terms]}'))
            title = str(data.get("title") or "").strip()
            if title:
                plan = {"title": title[:MAX_TITLE_CHARS], "objective": str(data.get("objective") or "").strip(),
                        "search_query": str(data.get("search_query") or "").strip() or plan["search_query"],
                        "concepts": [str(c) for c in data.get("concepts") or [] if isinstance(c, (str, int, float))]}
        new_id = self._insert_lesson(lesson["path_id"], lesson["position"], plan["title"], plan["objective"],
                                     plan["search_query"], plan["concepts"], "catchup")
        return {"lesson_id": new_id, "path": self.path_view(lesson["path_id"])}

    # ---- lessons ---------------------------------------------------------------------
    def _lesson(self, lesson_id: int) -> dict:
        lesson = self._any_lesson(lesson_id)
        if lesson["status"] == "locked":
            raise UserError("Pass the earlier lessons to unlock this one.")
        return lesson

    def _questions(self, lesson_id: int) -> list[tuple[int, dict]]:
        rows = self.db.all("SELECT id, payload FROM questions WHERE lesson_id=? AND active=1 ORDER BY id",
                           (lesson_id,))
        return [(r["id"], json.loads(r["payload"])) for r in rows]

    def lesson_view(self, lesson_id: int) -> dict:
        l = self._lesson(lesson_id)
        return {"id": l["id"], "path_id": l["path_id"], "position": l["position"], "title": l["title"],
                "objective": l["objective"], "status": l["status"], "best_pct": l["best_pct"],
                "attempts": l["attempts"], "concepts": json.loads(l["concepts"]),
                "video": ({"id": l["video_id"], "title": l["video_title"], "channel": l["channel"],
                           "duration_s": l["duration_s"], "reason": l["pick_reason"]}
                          if l["video_id"] else None),
                "summary": l["summary"], "key_points": json.loads(l["key_points"]),
                "note": l["note"], "origin": l["origin"], "chat": self._chat(lesson_id),
                "question_count": len(self._questions(lesson_id)),
                "needs_prepare": self._needs_prepare(l),
                "ai_enabled": self._ai_ready(),
                "demo": not self.db.get_setting("provider")}

    def _retire_questions(self, lesson_id: int, video_changed: bool) -> None:
        """Deactivate a lesson's questions and prune their review cards.

        A new video makes every old card irrelevant. New questions on the same video keep the
        cards still being relearned (reps = 0) and drop the ones last answered correctly.
        """
        keep = "" if video_changed else " AND reps > 0"
        self.db.run(f"DELETE FROM cards WHERE question_id IN (SELECT id FROM questions WHERE lesson_id=?){keep}",
                    (lesson_id,))
        self.db.run("UPDATE questions SET active=0 WHERE lesson_id=?", (lesson_id,))

    def _store_video(self, lesson_id: int, video: dict, transcript: str, reason: str) -> None:
        self._retire_questions(lesson_id, video_changed=True)
        self.db.run(
            "UPDATE lessons SET video_id=?, video_title=?, channel=?, duration_s=?, pick_reason=?, "
            "transcript=?, summary=NULL, note=NULL, key_points='[]' WHERE id=?",
            (video["id"], video["title"], video.get("channel", ""), video.get("duration_s") or 0,
             reason, transcript, lesson_id))

    def _choose_video(self, lesson: dict) -> None:
        yt, tried = self._yt_factory(), set(json.loads(lesson["tried_videos"]))
        try:
            found = yt.search(lesson["search_query"], 12)
        except YouTubeError as e:
            raise UserError(str(e)) from e
        fits = [v for v in found if v["id"] not in tried
                and (not v["duration_s"] or MIN_SECONDS <= v["duration_s"] <= MAX_SECONDS)]
        candidates = []
        for v in fits:  # keep the first few that actually have a transcript
            text = yt.transcript(v["id"])
            if text:
                candidates.append({**v, "transcript": text})
            if len(candidates) == 4:
                break
        if not candidates:
            raise UserError("No suitable video with a transcript was found for this lesson. "
                            "Paste a YouTube link of your own to continue.")
        choice, reason = candidates[0], "Top search result with a transcript."
        llm = self._llm_factory()
        if llm is not None and len(candidates) > 1:
            listing = [{"video_id": c["id"], "title": c["title"], "channel": c["channel"],
                        "minutes": round(c["duration_s"] / 60) or None,
                        "transcript_start": c["transcript"][:1500]} for c in candidates]
            data = self._ask(llm, (
                f"Lesson: {lesson['title']}\nObjective: {lesson['objective']}\n"
                f"Learner level: {lesson['level']} (overall topic: {lesson['topic']})\n\n"
                "Pick the one video that will teach this lesson best. Judge whether it covers the "
                "objective, suits the level, explains clearly and accurately, and gets to the point. "
                f"Candidates:\n{json.dumps(listing, ensure_ascii=False)}\n\n"
                'JSON shape: {"video_id": str, "reason": one sentence for the learner}'))
            picked = next((c for c in candidates if c["id"] == data.get("video_id")), None)
            if picked:
                choice, reason = picked, str(data.get("reason") or "").strip() or "Best fit for this lesson."
        self._store_video(lesson["id"], choice, choice["transcript"], reason)

    def _generate_quiz(self, lesson_id: int) -> None:
        lesson = self._lesson(lesson_id)
        transcript = lesson["transcript"] or ""
        llm = self._llm_factory()
        if llm is None:
            questions = quiz.offline_questions(transcript, seed=lesson["attempts"])
            summary, points = DEMO_SUMMARY, []
            note = None
        else:
            if len(transcript) > MAX_TRANSCRIPT_CHARS:
                raise UserError("This video's transcript is too long to quiz on in one go. "
                                "Choose a shorter video for this lesson.")
            earlier = [quiz.prompt_text(json.loads(r["payload"])) for r in self.db.all(
                "SELECT payload FROM questions WHERE lesson_id=? AND active=0 ORDER BY id DESC LIMIT 20",
                (lesson_id,))]
            avoid = (f"\nThe learner has already seen these questions; write different ones:\n"
                     f"{json.dumps(earlier, ensure_ascii=False)}\n" if earlier else "")
            data = self._ask(llm, (
                f"Lesson: {lesson['title']}\nObjective: {lesson['objective']}\n"
                f"Learner level: {lesson['level']}\n\nTranscript of the video the learner just watched:\n"
                f"<transcript>\n{transcript}\n</transcript>\n{avoid}\n"
                "Write a 2 to 3 sentence summary of what the video teaches, 3 to 5 key points, a lesson "
                "note, and 8 quiz questions. The note is a 300 to 500 word explanation of what the "
                "video teaches, written for this learner's level so they can study from it without "
                "rewatching; plain text, with a line starting '## ' for each heading and lines "
                "starting '- ' for bullets. Every question must be answerable from this transcript and must "
                "test understanding of the ideas taught, never trivia such as the speaker's name, "
                "sponsors or jokes. Mix the types: about 3 mcq, 1 or 2 tf, 1 or 2 fill, 1 match if "
                "the video defines several terms, 1 order only if it teaches a real sequence of "
                "steps, and 1 flash. Give each graded question a one-sentence explanation.\n"
                "Question shapes:\n"
                '{"type": "mcq", "prompt": str, "options": [4 strings], "answer": <index 0-3>, "explanation": str}\n'
                '{"type": "tf", "prompt": a statement, "answer": true or false, "explanation": str}\n'
                '{"type": "fill", "prompt": a sentence with ___ for one missing word or short term, '
                '"answer": str, "accept": [other spellings that are also right], "explanation": str}\n'
                '{"type": "order", "prompt": str, "items": [3 to 6 steps in the correct order], "explanation": str}\n'
                '{"type": "match", "prompt": str, "pairs": [[term, meaning], ... 3 to 5 pairs], "explanation": str}\n'
                '{"type": "flash", "front": a question, "back": the answer}\n'
                'JSON shape: {"summary": str, "key_points": [str], "note": str, "questions": [...]}'))
            questions = [q for q in map(quiz.validate, data.get("questions") or []) if q]
            summary = str(data.get("summary") or "").strip()
            points = [str(p).strip() for p in data.get("key_points") or [] if str(p).strip()]
            note = str(data.get("note") or "").strip() or None
        if len(questions) < 3:
            raise UserError("A usable quiz could not be made from this video. Try a different video.")
        self._retire_questions(lesson_id, video_changed=False)
        for q in questions:
            self.db.run("INSERT INTO questions(lesson_id, type, payload) VALUES(?,?,?)",
                        (lesson_id, q["type"], json.dumps(q, ensure_ascii=False)))
        self.db.run("UPDATE lessons SET summary=?, key_points=?, note=? WHERE id=?",
                    (summary, json.dumps(points, ensure_ascii=False), note, lesson_id))

    def _needs_prepare(self, lesson: dict) -> bool:
        """No video, no quiz, or demo-mode content that a now-connected AI model should replace."""
        if not lesson["video_id"] or not self._questions(lesson["id"]):
            return True
        return lesson["summary"] == DEMO_SUMMARY and self._ai_ready()

    def prepare_lesson(self, lesson_id: int) -> dict:
        """Make sure the lesson has a video and an up-to-date quiz, then return it."""
        lesson = self._lesson(lesson_id)
        if not lesson["video_id"]:
            self._choose_video(lesson)
            lesson = self._lesson(lesson_id)
        if self._needs_prepare(lesson):
            self._generate_quiz(lesson_id)
        return self.lesson_view(lesson_id)

    def swap_video(self, lesson_id: int) -> dict:
        lesson = self._lesson(lesson_id)
        tried = json.loads(lesson["tried_videos"])
        if lesson["video_id"] and lesson["video_id"] not in tried:
            tried.append(lesson["video_id"])
        self.db.run("UPDATE lessons SET tried_videos=? WHERE id=?", (json.dumps(tried), lesson_id))
        self._choose_video({**lesson, "tried_videos": json.dumps(tried)})
        self._generate_quiz(lesson_id)
        return self.lesson_view(lesson_id)

    def set_video(self, lesson_id: int, url: str) -> dict:
        self._lesson(lesson_id)
        video_id = parse_video_id(url or "")
        if not video_id:
            raise UserError("That does not look like a YouTube link.")
        yt = self._yt_factory()
        transcript = yt.transcript(video_id)
        if not transcript:
            raise UserError("That video has no English transcript, so a quiz cannot be made from it.")
        try:
            info = yt.info(video_id)
        except YouTubeError as e:
            raise UserError(str(e)) from e
        self._store_video(lesson_id, info, transcript, "You chose this video.")
        self._generate_quiz(lesson_id)
        return self.lesson_view(lesson_id)

    def new_quiz(self, lesson_id: int) -> dict:
        self._lesson(lesson_id)
        self._generate_quiz(lesson_id)
        return self.lesson_view(lesson_id)

    # ---- quizzes ---------------------------------------------------------------------
    def quiz_view(self, lesson_id: int) -> list[dict]:
        self._lesson(lesson_id)
        return [quiz.public(qid, q) for qid, q in self._questions(lesson_id)]

    def _question(self, question_id: int) -> dict:
        row = self.db.one("SELECT payload FROM questions WHERE id=?", (question_id,))
        if not row:
            raise UserError("That question no longer exists.")
        return json.loads(row["payload"])

    def check(self, question_id: int, answer) -> dict:
        q = self._question(question_id)
        return {"correct": quiz.grade(q, answer), "answer": quiz.answer_text(q),
                "explanation": q.get("explanation", "")}

    def submit_quiz(self, lesson_id: int, answers: dict) -> dict:
        lesson = self._lesson(lesson_id)
        questions = self._questions(lesson_id)
        if not questions:
            raise UserError("This lesson has no quiz yet.")
        results, tomorrow = [], sm2.due_after(1)
        keep_learned = self._ai_ready()  # demo-mode word blanks are not worth reviewing
        for qid, q in questions:
            ok = quiz.grade(q, answers.get(str(qid)))
            results.append({"id": qid, "correct": ok, "prompt": quiz.prompt_text(q),
                            "answer": quiz.answer_text(q), "explanation": q.get("explanation", "")})
            if not ok:  # missed questions come back as spaced reviews
                self.db.run(
                    "INSERT INTO cards(question_id, due) VALUES(?, ?) ON CONFLICT(question_id) "
                    "DO UPDATE SET due=excluded.due, reps=0, interval=0", (qid, tomorrow))
            elif keep_learned:  # everything learned joins review, later than the misses
                self.db.run(
                    "INSERT INTO cards(question_id, due, interval, reps) VALUES(?, ?, ?, 1) "
                    "ON CONFLICT(question_id) DO NOTHING",
                    (qid, sm2.due_after(LEARNED_CARD_DAYS), LEARNED_CARD_DAYS))
        correct, total = sum(r["correct"] for r in results), len(results)
        pct = round(100 * correct / total)
        passed = pct >= PASS_PCT
        first_pass = passed and lesson["status"] != "passed"
        xp = correct * XP_CORRECT + (XP_PASS if first_pass else 0)
        self._add_xp(xp)
        missed = [r["prompt"] for r in results if not r["correct"]]
        self.db.run("INSERT INTO attempts(lesson_id, correct, total, missed) VALUES(?,?,?,?)",
                    (lesson_id, correct, total, json.dumps(missed, ensure_ascii=False)))
        self.db.run("UPDATE lessons SET attempts = attempts + 1, best_pct = MAX(best_pct, ?) WHERE id=?",
                    (pct, lesson_id))
        next_id, completed = None, False
        if passed:
            self.db.run("UPDATE lessons SET status='passed' WHERE id=?", (lesson_id,))
            self._relock(lesson["path_id"])
            nxt = self.db.one("SELECT id FROM lessons WHERE path_id=? AND status='available'", (lesson["path_id"],))
            next_id, completed = (nxt["id"], False) if nxt else (None, True)
        return {"correct": correct, "total": total, "pct": pct, "passed": passed, "pass_pct": PASS_PCT,
                "xp": xp, "results": results, "next_lesson_id": next_id, "path_completed": completed,
                "reviews_all": keep_learned,
                "can_catch_up": not passed and lesson["status"] not in DONE and lesson["origin"] != "catchup",
                "path_id": lesson["path_id"], "stats": self.stats()}

    # ---- tutor -----------------------------------------------------------------------
    def _chat(self, lesson_id: int) -> list[dict]:
        return self.db.all("SELECT role, content FROM tutor_messages WHERE lesson_id=? ORDER BY id", (lesson_id,))

    def tutor_ask(self, lesson_id: int, message: str) -> dict:
        lesson = self._lesson(lesson_id)
        message = str(message or "").strip()
        if not message:
            raise UserError("Type a question for the tutor.")
        if len(message) > MAX_TUTOR_CHARS:
            raise UserError(f"Keep your message to {MAX_TUTOR_CHARS} characters or fewer.")
        llm = self._llm_factory()
        if llm is None:
            raise UserError("The tutor needs an AI model. Connect one in Settings.")
        # Context is the lesson note, never the transcript, to keep each message cheap.
        material = lesson["note"] or "\n".join(
            [lesson["summary"] or "", *("- " + p for p in json.loads(lesson["key_points"]))]).strip()
        history = "\n".join(f"{'Learner' if m['role'] == 'user' else 'Tutor'}: {m['content']}"
                            for m in self._chat(lesson_id)[-TUTOR_HISTORY:])
        prompt = (f"Lesson: {lesson['title']}\nObjective: {lesson['objective']}\n"
                  f"Learner level: {lesson['level']} (overall topic: {lesson['topic']})\n\n"
                  f"<lesson_note>\n{material or 'No note is available for this lesson.'}\n</lesson_note>\n\n"
                  + (f"Conversation so far:\n{history}\n\n" if history else "")
                  + f"Learner: {message}")
        try:
            reply = llm.chat(TUTOR_SYSTEM, prompt, json=False).strip()
        except LLMError as e:
            raise UserError(str(e)) from e
        if not reply:
            raise UserError("The tutor did not answer. Try again.")
        for role, content in (("user", message), ("tutor", reply)):
            self.db.run("INSERT INTO tutor_messages(lesson_id, role, content) VALUES(?,?,?)",
                        (lesson_id, role, content))
        return {"reply": reply, "messages": self._chat(lesson_id)}

    def tutor_clear(self, lesson_id: int) -> dict:
        self.db.run("DELETE FROM tutor_messages WHERE lesson_id=?", (lesson_id,))
        return {"messages": []}

    # ---- spaced review ---------------------------------------------------------------
    def review_queue(self) -> list[dict]:
        rows = self.db.all(
            "SELECT c.id card_id, q.id qid, q.payload, l.title lesson, p.topic FROM cards c "
            "JOIN questions q ON q.id = c.question_id JOIN lessons l ON l.id = q.lesson_id "
            "JOIN paths p ON p.id = l.path_id WHERE c.due <= ? ORDER BY c.due, c.id LIMIT 30",
            (date.today().isoformat(),))
        return [{"card_id": r["card_id"], "lesson": r["lesson"], "topic": r["topic"],
                 "question": quiz.public(r["qid"], json.loads(r["payload"]))} for r in rows]

    def review_answer(self, card_id: int, answer) -> dict:
        card = self.db.one("SELECT * FROM cards WHERE id=?", (card_id,))
        if not card:
            raise UserError("That review card no longer exists.")
        q = self._question(card["question_id"])
        ok = quiz.grade(q, answer)
        ease, interval, reps = sm2.review(card["ease"], card["interval"], card["reps"], 4 if ok else 1)
        due = sm2.due_after(interval)
        self.db.run("UPDATE cards SET ease=?, interval=?, reps=?, due=? WHERE id=?",
                    (ease, interval, reps, due, card_id))
        if ok:
            self._add_xp(XP_REVIEW)
        return {"correct": ok, "answer": quiz.answer_text(q), "explanation": q.get("explanation", ""),
                "next_in_days": interval, "xp": XP_REVIEW if ok else 0}
