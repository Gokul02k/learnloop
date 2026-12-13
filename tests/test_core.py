import json
import json as jsonlib
import os
import sqlite3
import tempfile
import unittest
from datetime import date, timedelta

from learnloop import quiz, sm2
from learnloop.db import DB
from learnloop.engine import Engine, UserError
from learnloop.llm import LLMError, extract_json
from learnloop.youtube import YouTubeError, clock_duration, iso_duration, parse_results_page, parse_video_id

TRANSCRIPT = ("Variables store values in memory so programs can reuse them later. "
              "Functions package instructions together under a single reusable name. ") * 12

NOTE = "## Variables\nA variable stores a value.\n- reuse it later"
TUTOR_REPLY = "Think about what stores a value."
QUIZ = {"summary": "About variables.", "note": NOTE, "key_points": ["Variables store values"], "questions": [
    {"type": "mcq", "prompt": "What stores values?", "options": ["Variables", "Loops", "Files", "Bugs"],
     "answer": 0, "explanation": "Said in the video."},
    {"type": "tf", "prompt": "Functions package instructions.", "answer": True, "explanation": "Yes."},
    {"type": "fill", "prompt": "A ___ stores a value.", "answer": "variable", "accept": ["variables"],
     "explanation": "Definition."},
    {"type": "order", "prompt": "Order the steps", "items": ["declare", "assign", "use"], "explanation": "x"},
    {"type": "match", "prompt": "Match", "pairs": [["a", "1"], ["b", "2"], ["c", "3"]], "explanation": "x"},
    {"type": "flash", "front": "What is a function?", "back": "Reusable instructions"},
    {"type": "mcq", "prompt": "broken", "options": ["only one"], "answer": 0},
]}
RIGHT = {"mcq": 0, "tf": True, "fill": "The Variable!", "order": ["declare", "assign", "use"],
         "match": {"a": "1", "b": "2", "c": "3"}, "flash": True}


class FakeLLM:
    def __init__(self):
        self.calls, self.json_flags = [], []

    def chat(self, system, user, json=True):
        self.calls.append(user)
        self.json_flags.append(json)
        if not json:
            return TUTOR_REPLY
        if "catch-up" in user:
            return jsonlib.dumps({"title": "Variables again", "objective": "Fix the gaps",
                                            "search_query": "variables basics", "concepts": []})
        if "Plan a learning path" in user:
            return jsonlib.dumps({"lessons": [
                {"title": "Variables", "objective": "Use variables", "search_query": "variables", "concepts": ["var"]},
                {"title": "Functions", "objective": "Write functions", "search_query": "functions", "concepts": []}]})
        if "level-check" in user or "check how much they already know" in user:
            return jsonlib.dumps({"questions": [{"prompt": f"q{i}", "options": ["a", "b", "c", "d"], "answer": 1}
                                             for i in range(3)]})
        if "Pick the one video" in user:
            return '```json\n{"video_id": "vid00000002", "reason": "Clearer."}\n```'
        return jsonlib.dumps(QUIZ)


class FakeYT:
    def search(self, query, limit=10):
        return [{"id": f"vid0000000{i}", "title": f"Video {i}", "channel": "Chan", "duration_s": 600}
                for i in range(1, 5)] + [{"id": "toolong0001", "title": "Long", "channel": "C", "duration_s": 9000}]

    def transcript(self, video_id):
        return None if video_id == "vid00000001" else TRANSCRIPT

    def info(self, video_id):
        return {"id": video_id, "title": "Mine", "channel": "Me", "duration_s": 0}


def make_engine(llm=True):
    fake = FakeLLM() if llm else None
    return Engine(DB(":memory:"), llm_factory=lambda: fake, youtube_factory=FakeYT), fake


class QuizTests(unittest.TestCase):
    def test_validate_and_grade_every_type(self):
        valid = [q for q in map(quiz.validate, QUIZ["questions"]) if q]
        self.assertEqual([q["type"] for q in valid], ["mcq", "tf", "fill", "order", "match", "flash"])
        for q in valid:
            self.assertTrue(quiz.grade(q, RIGHT[q["type"]]), q["type"])
        wrong = {"mcq": 1, "tf": False, "fill": "loop", "order": ["use", "assign", "declare"],
                 "match": {"a": "2", "b": "1", "c": "3"}, "flash": False}
        for q in valid:
            self.assertFalse(quiz.grade(q, wrong[q["type"]]), q["type"])
            self.assertFalse(quiz.grade(q, None), q["type"])

    def test_public_hides_answers_and_shuffles(self):
        q = quiz.validate(QUIZ["questions"][0])
        self.assertNotIn("answer", quiz.public(1, q))
        order = quiz.validate(QUIZ["questions"][3])
        shown = quiz.public(2, order)["items"]
        self.assertNotEqual(shown, order["items"])
        self.assertEqual(sorted(shown), sorted(order["items"]))

    def test_validate_coerces_string_answers(self):
        q = quiz.validate({"type": "mcq", "prompt": "p", "options": ["x", "y", "z"], "answer": "y"})
        self.assertEqual(q["answer"], 1)
        self.assertTrue(quiz.validate({"type": "tf", "prompt": "p", "answer": "False"})["answer"] is False)
        self.assertIsNone(quiz.validate({"type": "fill", "prompt": "no blank", "answer": "x"}))

    def test_offline_questions_are_valid(self):
        qs = quiz.offline_questions(TRANSCRIPT)
        self.assertGreaterEqual(len(qs), 3)
        for q in qs:
            self.assertIsNotNone(quiz.validate(q))


class SmallTests(unittest.TestCase):
    def test_sm2(self):
        ease, interval, reps = sm2.review(2.5, 0, 0, 4)
        self.assertEqual((interval, reps), (1, 1))
        ease, interval, reps = sm2.review(ease, interval, reps, 4)
        self.assertEqual((interval, reps), (6, 2))
        ease, interval, reps = sm2.review(ease, interval, reps, 4)
        self.assertEqual(interval, 15)
        ease, interval, reps = sm2.review(ease, interval, reps, 1)
        self.assertEqual((interval, reps), (1, 0))
        self.assertGreaterEqual(sm2.review(1.3, 1, 1, 0)[0], 1.3)

    def test_extract_json(self):
        self.assertEqual(extract_json('Sure!\n```json\n{"a": 1}\n```'), {"a": 1})
        self.assertEqual(extract_json('{"a": {"b": 2}} trailing'), {"a": {"b": 2}})
        with self.assertRaises(LLMError):
            extract_json("no json here")

    def test_youtube_helpers(self):
        self.assertEqual(parse_video_id("https://www.youtube.com/watch?v=rfscVS0vtbw&t=3s"), "rfscVS0vtbw")
        self.assertEqual(parse_video_id("https://youtu.be/rfscVS0vtbw"), "rfscVS0vtbw")
        self.assertIsNone(parse_video_id("https://example.com/x"))
        self.assertEqual(iso_duration("PT1H2M3S"), 3723)
        self.assertEqual(clock_duration("1:02:03"), 3723)
        html = 'x var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abcdefghijk", "title": {"runs": [{"text": "T"}]}, "ownerText": {"runs": [{"text": "C"}]}, "lengthText": {"simpleText": "10:00"}}}]};</script>'
        self.assertEqual(parse_results_page(html),
                         [{"id": "abcdefghijk", "title": "T", "channel": "C", "duration_s": 600}])

    def test_results_page_that_is_cut_off_is_a_youtube_error(self):
        with self.assertRaises(YouTubeError):
            parse_results_page('var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abc')

    def test_results_page_with_null_fields_still_lists_the_video(self):
        html = ('var ytInitialData = {"a": [{"videoRenderer": {"videoId": "abcdefghijk", '
                '"title": {"runs": [{"text": "T"}]}, "ownerText": null, "lengthText": null}}]};')
        self.assertEqual(parse_results_page(html),
                         [{"id": "abcdefghijk", "title": "T", "channel": "", "duration_s": 0}])

    def test_results_page_without_var_keyword(self):
        html = ('<script>window.x = 1; ytInitialData = {"a": [{"videoRenderer": {"videoId": "abcdefghijk", '
                '"title": {"runs": [{"text": "T"}]}}}]};a.ytInitialData,a.other</script>')
        self.assertEqual(parse_results_page(html),
                         [{"id": "abcdefghijk", "title": "T", "channel": "", "duration_s": 0}])


def answers(e, lesson_id, correct=True):
    return {str(qid): RIGHT[q["type"]] if correct else None for qid, q in e._questions(lesson_id)}


def statuses(view):
    return [l["status"] for l in view["lessons"]]


class EngineTests(unittest.TestCase):
    def answers(self, e, lesson_id, correct=True):
        return answers(e, lesson_id, correct)

    def test_full_loop_pass_unlocks_next_and_completes(self):
        e, llm = make_engine()
        path = e.create_path("Python", "basics", "beginner")
        first, second = path["lessons"]
        self.assertEqual((first["status"], second["status"]), ("available", "locked"))
        with self.assertRaises(UserError):
            e.prepare_lesson(second["id"])
        lesson = e.prepare_lesson(first["id"])
        self.assertEqual(lesson["video"]["id"], "vid00000002")  # the model's pick; vid1 has no transcript
        self.assertEqual(lesson["question_count"], 6)
        self.assertEqual(len(llm.calls), 3)
        e.prepare_lesson(first["id"])
        self.assertEqual(len(llm.calls), 3, "a prepared lesson is not regenerated")
        result = e.submit_quiz(first["id"], self.answers(e, first["id"]))
        self.assertTrue(result["passed"])
        self.assertEqual(result["pct"], 100)
        self.assertEqual(result["xp"], 6 * 10 + 20)
        self.assertEqual(result["next_lesson_id"], second["id"])
        e.prepare_lesson(second["id"])
        done = e.submit_quiz(second["id"], self.answers(e, second["id"]))
        self.assertTrue(done["path_completed"])
        self.assertEqual(e.state()["paths"][0]["done"], 2)
        self.assertEqual(e.stats()["streak"], 1)

    def test_fail_keeps_lesson_locked_and_schedules_reviews(self):
        e, _ = make_engine()
        path = e.create_path("Python")
        first, second = path["lessons"]
        e.prepare_lesson(first["id"])
        result = e.submit_quiz(first["id"], self.answers(e, first["id"], correct=False))
        self.assertFalse(result["passed"])
        self.assertEqual(e.path_view(path["id"])["lessons"][1]["status"], "locked")
        self.assertEqual(e.review_queue(), [], "missed questions are due tomorrow, not today")
        e.db.run("UPDATE cards SET due=?", ((date.today() - timedelta(days=1)).isoformat(),))
        queue = e.review_queue()
        self.assertEqual(len(queue), 6)
        card = next(c for c in queue if c["question"]["type"] == "mcq")
        out = e.review_answer(card["card_id"], 0)
        self.assertTrue(out["correct"])
        self.assertEqual(out["next_in_days"], 1)
        self.assertEqual(len(e.review_queue()), 5)

    def test_swap_and_requiz_and_manual_video(self):
        e, _ = make_engine()
        path = e.create_path("Python")
        lid = path["lessons"][0]["id"]
        e.prepare_lesson(lid)
        old_ids = [qid for qid, _ in e._questions(lid)]
        swapped = e.swap_video(lid)
        self.assertNotEqual(swapped["video"]["id"], "vid00000002")
        self.assertTrue(set(old_ids).isdisjoint(qid for qid, _ in e._questions(lid)))
        mine = e.set_video(lid, "https://youtu.be/abcdefghijk")
        self.assertEqual(mine["video"]["title"], "Mine")
        with self.assertRaises(UserError):
            e.set_video(lid, "not a link")
        with self.assertRaises(UserError):
            e.set_video(lid, "https://youtu.be/vid00000001")  # no transcript

    def test_placement_adjusts_level(self):
        e, _ = make_engine()
        p = e.placement("Python", "", "beginner")
        self.assertEqual(len(p["questions"]), 3)
        path = e.create_path("Python", "", "beginner", p["token"], [1, 1, 1])
        self.assertEqual(path["level"], "intermediate")
        p = e.placement("Python", "", "advanced")
        self.assertEqual(e.create_path("Python", "", "advanced", p["token"], [0, 0, 0])["level"], "intermediate")

    def test_demo_mode_without_ai(self):
        e, _ = make_engine(llm=False)
        path = e.create_path("Guitar")
        self.assertEqual(len(path["lessons"]), 5)
        lesson = e.prepare_lesson(path["lessons"][0]["id"])
        self.assertEqual(lesson["video"]["id"], "vid00000002")
        self.assertGreaterEqual(lesson["question_count"], 3)

    def test_settings_never_return_keys(self):
        e, _ = make_engine()
        view = e.save_settings({"provider": "gemini", "api_key": "secret", "model": "m"})
        self.assertNotIn("secret", json.dumps(view))
        self.assertTrue(view["has_api_key"])
        self.assertTrue(e.save_settings({"api_key": ""})["has_api_key"], "blank keeps the stored key")
        self.assertFalse(e.save_settings({"clear": ["api_key"]})["has_api_key"])


OLD_SCHEMA = """
CREATE TABLE paths (id INTEGER PRIMARY KEY, topic TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'beginner', status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE lessons (id INTEGER PRIMARY KEY, path_id INTEGER NOT NULL, position INTEGER NOT NULL,
  title TEXT NOT NULL, objective TEXT NOT NULL DEFAULT '', search_query TEXT NOT NULL DEFAULT '',
  concepts TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'locked', video_id TEXT,
  video_title TEXT, channel TEXT, duration_s INTEGER, pick_reason TEXT, transcript TEXT, summary TEXT,
  key_points TEXT NOT NULL DEFAULT '[]', tried_videos TEXT NOT NULL DEFAULT '[]',
  best_pct INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE attempts (id INTEGER PRIMARY KEY, lesson_id INTEGER NOT NULL, correct INTEGER NOT NULL,
  total INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
INSERT INTO paths(topic) VALUES('Old');
INSERT INTO lessons(path_id, position, title, status) VALUES(1, 0, 'Old lesson', 'available');
"""


class EditTests(unittest.TestCase):
    def setUp(self):
        self.e, self.llm = make_engine()
        self.path = self.e.create_path("Python")
        self.a, self.b = (l["id"] for l in self.path["lessons"])

    def pass_lesson(self, lesson_id):
        self.e.prepare_lesson(lesson_id)
        return self.e.submit_quiz(lesson_id, answers(self.e, lesson_id))

    def test_skip_restore_and_relock(self):
        e = self.e
        self.assertEqual(statuses(e.skip_lesson(self.a)), ["skipped", "available"])
        view = e.skip_lesson(self.b)
        self.assertEqual(view["status"], "completed")
        self.assertEqual(e.state()["paths"][0]["done"], 2)
        view = e.restore_lesson(self.a)
        self.assertEqual((view["status"], statuses(view)), ("active", ["available", "skipped"]))
        self.assertEqual(e.stats()["xp"], 0)

    def test_skipping_a_locked_lesson_keeps_the_current_one(self):
        self.assertEqual(statuses(self.e.skip_lesson(self.b)), ["available", "skipped"])

    def test_skip_passed_lesson_is_refused(self):
        self.pass_lesson(self.a)
        with self.assertRaises(UserError):
            self.e.skip_lesson(self.a)

    def test_skipped_lesson_can_still_be_passed(self):
        self.e.skip_lesson(self.a)
        self.assertTrue(self.pass_lesson(self.a)["passed"])
        self.assertEqual(statuses(self.e.path_view(self.path["id"])), ["passed", "available"])

    def test_move(self):
        e = self.e
        view = e.move_lesson(self.b, "up")
        self.assertEqual([l["id"] for l in view["lessons"]], [self.b, self.a])
        self.assertEqual(statuses(view), ["available", "locked"])
        with self.assertRaises(UserError):
            e.move_lesson(self.b, "up")
        with self.assertRaises(UserError):
            e.move_lesson(self.b, "sideways")
        self.pass_lesson(self.b)
        with self.assertRaises(UserError):
            e.move_lesson(self.a, "up")

    def test_old_database_is_upgraded(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "old.db")
            conn = sqlite3.connect(path)
            conn.executescript(OLD_SCHEMA)
            conn.close()
            e = Engine(DB(path), llm_factory=lambda: None, youtube_factory=FakeYT)
            lesson = e.path_view(1)["lessons"][0]
            self.assertEqual((lesson["title"], lesson["origin"]), ("Old lesson", "plan"))
            self.assertIsNone(e.lesson_view(lesson["id"])["note"])

    def test_add_and_remove(self):
        e, calls = self.e, len(self.llm.calls)
        view = e.add_lesson(self.path["id"], "  Decorators ", self.a)
        self.assertEqual([l["title"] for l in view["lessons"]], ["Variables", "Decorators", "Functions"])
        self.assertEqual(view["lessons"][1]["origin"], "user")
        self.assertEqual(statuses(view), ["available", "locked", "locked"])
        view = e.add_lesson(self.path["id"], "Closures")
        self.assertEqual(view["lessons"][-1]["title"], "Closures")
        self.assertEqual(len(self.llm.calls), calls, "adding makes no AI call")
        for bad in ("", "   ", "x" * 121):
            with self.assertRaises(UserError):
                e.add_lesson(self.path["id"], bad)
        with self.assertRaises(UserError):
            e.remove_lesson(self.a)  # planned lessons are never deleted
        view = e.remove_lesson(view["lessons"][1]["id"])
        self.assertEqual([l["position"] for l in view["lessons"]], [0, 1, 2])
        self.assertEqual([l["title"] for l in view["lessons"]], ["Variables", "Functions", "Closures"])

    def test_add_with_a_bad_position_or_title_is_a_user_error(self):
        for after in ("abc", [1], -5, 99999):
            with self.assertRaises(UserError):
                self.e.add_lesson(self.path["id"], "Topic", after)
        with self.assertRaises(UserError):
            self.e.add_lesson(self.path["id"], None)
        view = self.e.add_lesson(self.path["id"], "Topic", str(self.a))  # a numeric string is accepted
        self.assertEqual(view["lessons"][1]["title"], "Topic")

    def test_added_topic_cannot_go_before_the_current_lesson(self):
        self.pass_lesson(self.a)
        with self.assertRaises(UserError):
            self.e.add_lesson(self.path["id"], "Early", self.a)
        self.assertEqual(statuses(self.e.add_lesson(self.path["id"], "Late", self.b)),
                         ["passed", "available", "locked"])

    def test_add_to_completed_path_reopens_it(self):
        e = self.e
        e.skip_lesson(self.a)
        self.assertEqual(e.skip_lesson(self.b)["status"], "completed")
        view = e.add_lesson(self.path["id"], "More")
        self.assertEqual((view["status"], view["lessons"][-1]["status"]), ("active", "available"))

    def test_added_lesson_searches_with_the_path_topic(self):
        view = self.e.add_lesson(self.path["id"], "Decorators")
        row = self.e.db.one("SELECT search_query FROM lessons WHERE id=?", (view["lessons"][-1]["id"],))
        self.assertEqual(row["search_query"], "Python Decorators")

    def test_remove_lesson_with_due_cards(self):
        e = self.e
        extra = e.add_lesson(self.path["id"], "Extra", self.a)["lessons"][1]["id"]
        e.skip_lesson(self.a)
        e.prepare_lesson(extra)
        e.submit_quiz(extra, answers(e, extra, correct=False))
        e.db.run("UPDATE cards SET due=?", ((date.today() - timedelta(days=1)).isoformat(),))
        self.assertEqual(len(e.review_queue()), 6)
        e.remove_lesson(extra)
        self.assertEqual(e.review_queue(), [])


class LearnTests(unittest.TestCase):
    def setUp(self):
        self.e, self.llm = make_engine()
        self.path = self.e.create_path("Python")
        self.a, self.b = (l["id"] for l in self.path["lessons"])
        self.e.prepare_lesson(self.a)

    def cards(self):
        return self.e.db.all("SELECT due, reps, interval FROM cards ORDER BY id")

    def submit(self, correct):
        return self.e.submit_quiz(self.a, answers(self.e, self.a, correct))

    def test_every_question_gets_a_card(self):
        from learnloop import sm2
        self.submit(True)
        self.assertEqual(self.cards(), [{"due": sm2.due_after(4), "reps": 1, "interval": 4}] * 6)
        self.submit(False)
        self.assertEqual(self.cards(), [{"due": sm2.due_after(1), "reps": 0, "interval": 0}] * 6)
        self.submit(True)
        self.assertEqual(self.cards(), [{"due": sm2.due_after(1), "reps": 0, "interval": 0}] * 6)
        missed = [json.loads(r["missed"]) for r in self.e.db.all("SELECT missed FROM attempts ORDER BY id")]
        self.assertEqual([len(m) for m in missed], [0, 6, 0])
        self.assertIn("What stores values?", missed[1])

    def test_new_questions_drop_learned_cards_but_keep_missed_ones(self):
        self.submit(True)
        self.e.new_quiz(self.a)
        self.assertEqual(self.cards(), [])
        self.submit(False)
        self.e.new_quiz(self.a)
        self.assertEqual(len(self.cards()), 6)

    def test_changing_the_video_drops_all_its_cards(self):
        self.submit(False)
        self.e.swap_video(self.a)
        self.assertEqual(self.cards(), [])

    def test_demo_mode_makes_cards_for_misses_only(self):
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        e.prepare_lesson(lid)
        right = {str(qid): (q["answer"] if q["type"] == "mcq" else q["answer"]) for qid, q in e._questions(lid)}
        self.assertEqual(e.submit_quiz(lid, right)["pct"], 100)
        self.assertEqual(e.db.all("SELECT id FROM cards"), [])

    def test_note_is_stored_and_cleared_with_the_video(self):
        self.assertEqual(self.e.lesson_view(self.a)["note"], NOTE)
        self.e.db.run("UPDATE lessons SET tried_videos='[]'")
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        self.assertIsNone(e.prepare_lesson(lid)["note"])

    def test_catchup(self):
        e = self.e
        self.submit(False)
        out = e.add_catchup(self.a)
        view = out["path"]
        self.assertEqual([l["title"] for l in view["lessons"]], ["Variables again", "Variables", "Functions"])
        self.assertEqual(statuses(view), ["available", "locked", "locked"])
        self.assertEqual(view["lessons"][0]["id"], out["lesson_id"])
        self.assertEqual(view["lessons"][0]["origin"], "catchup")
        self.assertIn("What stores values?", self.llm.calls[-1])
        with self.assertRaises(UserError):
            e.add_catchup(self.a)  # one unfinished catch-up at a time
        with self.assertRaises(UserError):
            e.add_catchup(out["lesson_id"])  # no catch-up of a catch-up
        self.assertEqual(statuses(e.skip_lesson(out["lesson_id"])), ["skipped", "available", "locked"])

    def test_catchup_refused_for_a_passed_lesson(self):
        self.submit(True)
        self.submit(False)  # a failed practice attempt on a passed lesson
        with self.assertRaises(UserError):
            self.e.add_catchup(self.a)

    def test_catchup_in_demo_mode_is_generic(self):
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        e.prepare_lesson(lid)
        e.submit_quiz(lid, {})
        view = e.add_catchup(lid)["path"]
        self.assertEqual(view["lessons"][0]["title"], "Guitar: Introduction: the basics again")

    def test_tutor(self):
        e = self.e
        out = e.tutor_ask(self.a, "  what is a variable? ")
        self.assertEqual(out["reply"], TUTOR_REPLY)
        self.assertEqual(out["messages"], [{"role": "user", "content": "what is a variable?"},
                                           {"role": "tutor", "content": TUTOR_REPLY}])
        self.assertFalse(self.llm.json_flags[-1])
        prompt = self.llm.calls[-1]
        self.assertIn("A variable stores a value.", prompt)
        self.assertNotIn(TRANSCRIPT[:60], prompt, "the tutor never gets the transcript")
        self.assertEqual(len(e.lesson_view(self.a)["chat"]), 2)
        for i in range(12):
            e.tutor_ask(self.a, f"question number {i}")
        prompt = self.llm.calls[-1]
        self.assertNotIn("question number 5", prompt)
        self.assertIn("question number 7", prompt)  # the last 10 messages: questions 7-11 and their replies
        for bad in ("", "   ", "x" * 2001):
            with self.assertRaises(UserError):
                e.tutor_ask(self.a, bad)
        self.assertEqual(e.tutor_clear(self.a), {"messages": []})
        self.assertEqual(e.lesson_view(self.a)["chat"], [])

    def test_tutor_without_note_uses_summary(self):
        self.e.db.run("UPDATE lessons SET note=NULL")
        self.e.tutor_ask(self.a, "explain")
        self.assertIn("About variables.", self.llm.calls[-1])
        self.assertIn("Variables store values", self.llm.calls[-1])

    def test_broken_ai_settings_do_not_block_lessons_or_quizzes(self):
        def broken():
            raise LLMError("No base URL is set for the AI provider.")
        self.e._llm_factory = broken
        self.assertFalse(self.e.lesson_view(self.a)["ai_enabled"])
        self.assertTrue(self.submit(True)["passed"])

    def test_result_says_whether_correct_answers_join_review(self):
        self.assertTrue(self.submit(True)["reviews_all"])
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        e.prepare_lesson(lid)
        self.assertFalse(e.submit_quiz(lid, {})["reviews_all"])

    def test_demo_lesson_is_rebuilt_once_ai_is_connected(self):
        self.assertFalse(self.e.lesson_view(self.a)["needs_prepare"])
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        self.assertTrue(e.lesson_view(lid)["needs_prepare"])  # nothing prepared yet
        self.assertFalse(e.prepare_lesson(lid)["needs_prepare"])  # demo content is fine in demo mode
        fake = FakeLLM()
        e._llm_factory = lambda: fake
        self.assertTrue(e.lesson_view(lid)["needs_prepare"])
        rebuilt = e.prepare_lesson(lid)
        self.assertEqual((rebuilt["note"], rebuilt["question_count"], rebuilt["needs_prepare"]), (NOTE, 6, False))

    def test_tutor_needs_an_ai_model(self):
        e, _ = make_engine(llm=False)
        lid = e.create_path("Guitar")["lessons"][0]["id"]
        e.prepare_lesson(lid)
        with self.assertRaisesRegex(UserError, "Settings"):
            e.tutor_ask(lid, "hello")
        self.assertFalse(e.lesson_view(lid)["ai_enabled"])
        self.assertEqual(e.lesson_view(lid)["chat"], [])


if __name__ == "__main__":
    unittest.main()
