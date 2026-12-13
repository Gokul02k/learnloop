# Path Editing, Lesson Notes, Tutor, Catch-up, Full Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the learner edit a path (skip, restore, move, add, remove), read a lesson note, chat with a tutor, add a catch-up lesson after a failed quiz, and review every question learned.

**Architecture:** All behaviour lives in `learnloop/engine.py` as methods on `Engine`, exposed one-to-one as JSON routes in `learnloop/server.py`, and drawn by `static/app.js`. Lesson status is recomputed by one function, `_relock`, after every edit or quiz result.

**Tech Stack:** Python 3.13 standard library, SQLite, vanilla JS. Tests: `unittest` with the fakes in `tests/test_core.py`.

**Spec:** `docs/specs/2026-12-11-path-editing-and-tutor-design.md`

## Global Constraints

- No new dependencies.
- Path edits make zero AI calls. The lesson note comes from the quiz call. Catch-up and tutor call the AI only on the learner's action.
- The tutor never receives the transcript: only title, objective, level, note (or summary and key points), last 10 messages, new question.
- Planned lessons (`origin = 'plan'`) can be skipped, never deleted.
- AI and YouTube text is rendered as text nodes only.
- Demo mode (no AI) keeps working.
- This folder is not a git repository: where a task would commit, run the full test suite instead (`.venv/bin/python -W ignore -m unittest discover -s tests`, expected `OK`).
- `learnloop/db.py` and `learnloop/llm.py` already carry the storage columns (`lessons.note`, `lessons.origin`, `attempts.missed`, table `tutor_messages(lesson_id, role, content)`) and `chat(system, user, json=True)`.

## Review Focus

1. Skipping the only lesson left to do: the path becomes `completed`; restoring it makes the path `active` again. (Task 1)
2. Adding a topic to a completed path: the path becomes `active` and the new lesson is `available`. (Task 2)
3. Removing a lesson that has review cards due: the cards disappear and the review queue still loads. (Task 2)
4. Opening a database created by the first release: it gains the new columns and its lessons still load. (Task 1)
5. Tutor with no AI model, and tutor on a lesson that has no note: a clear error in the first case, summary and key points used as context in the second. (Task 5)

---

### Task 1: Unlock rule, skip, restore, move

**Files:** Modify `learnloop/engine.py`, `learnloop/server.py`; Test `tests/test_core.py`.

**Interfaces — produces:**
- `Engine._relock(path_id: int) -> None`: renumbers positions 0..n-1 in order; `passed` and `skipped` stay; the first other lesson becomes `available`, later ones `locked`; sets path status `completed` when none is left to do, else `active`.
- `Engine.skip_lesson(lesson_id: int) -> dict`, `restore_lesson(lesson_id: int) -> dict`, `move_lesson(lesson_id: int, direction: str) -> dict` (`direction` is `"up"` or `"down"`). Each returns `path_view(path_id)`.
- `path_view` lessons gain `origin`. `state()` paths gain `done` (passed + skipped) and drop `passed`.
- Routes: `POST /api/lessons/{id}/skip`, `/restore`, `/move` with body `{"direction": ...}`.

- [ ] **Step 1: Write failing tests** in a new class `EditTests`:

```python
def test_skip_restore_and_relock(self):
    e, _ = make_engine()
    path = e.create_path("Python")                    # two lessons from FakeLLM
    a, b = (l["id"] for l in path["lessons"])
    view = e.skip_lesson(a)
    self.assertEqual([l["status"] for l in view["lessons"]], ["skipped", "available"])
    view = e.skip_lesson(b)
    self.assertEqual(view["status"], "completed")
    self.assertEqual(e.state()["paths"][0]["done"], 2)
    view = e.restore_lesson(a)
    self.assertEqual((view["status"], view["lessons"][0]["status"]), ("active", "available"))
    self.assertEqual(e.stats()["xp"], 0)

def test_skip_passed_lesson_is_refused(self):   # pass lesson a, then skip_lesson(a) raises UserError

def test_move(self):
    # move_lesson(b, "up") -> order [b, a], statuses ["available", "locked"]
    # move_lesson(b, "up") again raises UserError (already first)
    # after passing the first lesson, moving the second "up" raises UserError

def test_old_database_is_upgraded(self):
    # create a temp-file DB with the first release's lessons/attempts tables (no note, origin, missed),
    # insert one path and lesson, open it with DB(path): Engine(...).path_view(1)["lessons"][0]["origin"] == "plan"
```

- [ ] **Step 2:** Run the suite; the new tests fail with `AttributeError`.
- [ ] **Step 3:** Implement. `create_path` inserts every lesson as `locked` then calls `_relock`. `submit_quiz` on a pass sets `passed`, calls `_relock`, and takes `next_lesson_id` from the path's `available` lesson and `path_completed` from the path status. `skip_lesson` refuses a passed lesson with `UserError("A passed lesson cannot be skipped.")`; `restore_lesson` acts only on `skipped`; `move_lesson` raises `UserError` when there is no neighbour or either lesson is `passed`. Add the three routes.
- [ ] **Step 4:** Run the suite: `OK`.

### Task 2: Add and remove lessons

**Files:** Modify `learnloop/engine.py`, `learnloop/server.py`; Test `tests/test_core.py`.

**Interfaces — produces:**
- `Engine.add_lesson(path_id: int, title: str, after_lesson_id: int | None = None) -> dict`: `None` appends; `0` inserts first; otherwise inserts after that lesson. `origin='user'`, `objective=''`, `search_query=f"{topic} {title}"`. Returns `path_view`.
- `Engine.remove_lesson(lesson_id: int) -> dict`: only `origin in ('user', 'catchup')`. Returns `path_view`.
- Routes: `POST /api/paths/{id}/lessons` with `{"title", "after"}`; `DELETE /api/lessons/{id}`.

- [ ] **Step 1: Write failing tests:**

```python
def test_add_and_remove(self):
    e, llm = make_engine()
    path = e.create_path("Python"); a, b = (l["id"] for l in path["lessons"])
    calls = len(llm.calls)
    view = e.add_lesson(path["id"], "  Decorators ", a)
    self.assertEqual([l["title"] for l in view["lessons"]], ["Variables", "Decorators", "Functions"])
    self.assertEqual(view["lessons"][1]["origin"], "user")
    self.assertEqual(len(llm.calls), calls, "adding makes no AI call")
    for bad in ("", "   ", "x" * 121):
        with self.assertRaises(UserError): e.add_lesson(path["id"], bad)
    with self.assertRaises(UserError): e.remove_lesson(a)            # planned lesson
    view = e.remove_lesson(view["lessons"][1]["id"])
    self.assertEqual([l["position"] for l in view["lessons"]], [0, 1])

def test_add_to_completed_path_reopens_it(self):
    # skip both lessons -> completed; add_lesson(...) -> path status "active", new lesson "available"

def test_remove_lesson_with_due_cards(self):
    # add a user lesson first in the path, prepare it, fail its quiz, set cards due yesterday,
    # remove_lesson -> e.review_queue() == []
```

- [ ] **Step 2:** Run; fail.
- [ ] **Step 3:** Implement. Title is stripped; empty or longer than 120 characters raises `UserError`. Insert by shifting positions, then `_relock`.
- [ ] **Step 4:** Run the suite: `OK`.

### Task 3: Review cards for every question; store missed questions

**Files:** Modify `learnloop/engine.py`; Test `tests/test_core.py`.

**Interfaces — produces:** `attempts.missed` holds a JSON list of the missed questions' prompt text for that attempt (consumed by Task 4).

- [ ] **Step 1: Write failing test:**

```python
def test_every_question_gets_a_card(self):
    # pass lesson with all answers right: 6 cards, all due == sm2.due_after(4), reps == 1, interval == 4
    # submit again with all wrong: the same 6 cards now due == sm2.due_after(1), reps == 0
    # submit again all right: cards unchanged (still due tomorrow)
    # latest attempt row: json.loads(missed) == [] ; the all-wrong attempt has 6 prompts
```

Update `test_fail_keeps_lesson_locked_and_schedules_reviews` only if its counts change (they should not).
- [ ] **Step 2:** Run; fail.
- [ ] **Step 3:** In `submit_quiz`, a correct answer inserts a card with `due=sm2.due_after(4), interval=4, reps=1` using `ON CONFLICT(question_id) DO NOTHING`; the attempt insert stores `missed`.
- [ ] **Step 4:** Run the suite: `OK`.

### Task 4: Lesson note and catch-up lesson

**Files:** Modify `learnloop/engine.py`, `learnloop/server.py`; Test `tests/test_core.py` (extend `QUIZ` with `"note"`, extend `FakeLLM`).

**Interfaces — produces:**
- `lesson_view` gains `note: str | None`, `origin: str`.
- `Engine.add_catchup(lesson_id: int) -> dict` returning `{"lesson_id": int, "path": path_view}`.
- Route: `POST /api/lessons/{id}/catchup`.

- [ ] **Step 1: Write failing tests:**

```python
def test_note_is_stored(self):
    # QUIZ["note"] = "## Variables\nA variable stores a value.\n- reuse it later"
    # prepare_lesson(...)["note"] == QUIZ["note"]; demo mode lesson note is None

def test_catchup(self):
    e, llm = make_engine()
    # FakeLLM returns {"title": "Variables again", "objective": "...", "search_query": "variables basics", "concepts": []}
    # when the prompt contains "catch-up"
    # fail lesson a; out = e.add_catchup(a)
    # titles == ["Variables again", "Variables", "Functions"]; statuses == ["available", "locked", "locked"]
    # new lesson origin == "catchup"; the prompt sent to the AI contains a missed question's prompt text
    # second add_catchup(a) raises UserError
    # skip the catch-up -> lesson a is "available" again
    # demo mode: title == "Variables: the basics again" (for a lesson titled "Variables"), no AI call
```

- [ ] **Step 2:** Run; fail.
- [ ] **Step 3:** Implement. The quiz prompt asks for `"note"`: 300 to 500 words of plain text for the learner's level, `## ` for headings, `- ` for bullets; store it in `lessons.note`. `_store_video` clears the note. `add_catchup` reads the latest attempt's `missed`, asks the AI for one lesson `{title, objective, search_query, concepts}`, inserts it at the failed lesson's position with `origin='catchup'`, and calls `_relock`. It raises `UserError("This lesson already has a catch-up lesson.")` when the lesson directly before is an unfinished catch-up.
- [ ] **Step 4:** Run the suite: `OK`.

### Task 5: Tutor

**Files:** Modify `learnloop/engine.py`, `learnloop/server.py`; Test `tests/test_core.py`.

**Interfaces — produces:**
- `Engine.tutor_ask(lesson_id: int, message: str) -> dict` returning `{"reply": str, "messages": [{"role": "user" | "tutor", "content": str}]}`; `Engine.tutor_clear(lesson_id: int) -> dict` returning `{"messages": []}`.
- `lesson_view` gains `chat` (the same message list) and `ai_enabled: bool`.
- Routes: `POST /api/lessons/{id}/tutor` with `{"message"}`; `DELETE /api/lessons/{id}/tutor`.

- [ ] **Step 1: Write failing tests** (`FakeLLM.chat(system, user, json=True)` returns `"Think about what stores a value."` when `json` is false and records the `json` flag):

```python
def test_tutor(self):
    # prepare lesson; out = e.tutor_ask(id, " what is a variable? ")
    # out["reply"] == "Think about what stores a value."; roles == ["user", "tutor"]
    # the AI call used json=False; its prompt contains the note text and not TRANSCRIPT[:60]
    # lesson_view(id)["chat"] has 2 messages; after 12 more asks the prompt holds at most 10 earlier messages
    # tutor_ask(id, "") and tutor_ask(id, "x" * 2001) raise UserError
    # tutor_clear(id) -> lesson_view(id)["chat"] == []

def test_tutor_without_note_or_ai(self):
    # lesson with note NULL: the prompt contains the summary "About variables."
    # demo mode: tutor_ask raises UserError mentioning Settings
```

- [ ] **Step 2:** Run; fail.
- [ ] **Step 3:** Implement with a `TUTOR_SYSTEM` prompt carrying the spec's behaviour (level-appropriate explanations with short examples; hints, not quiz answers; say when an answer goes beyond the video; about 150 words; plain text). `LLMError` becomes `UserError`. The learner's message is saved only when the AI replied.
- [ ] **Step 4:** Run the suite: `OK`.

### Task 6: Front end

**Files:** Modify `static/app.js`, `static/style.css`.

**Interfaces — consumes:** every route and view field from Tasks 1 to 5.

- [ ] **Step 1: Path screen.** "Edit path" / "Done editing" toggle. In edit mode each row shows Skip or Restore, ↑, ↓ (disabled where the server would refuse), and Remove for `origin` `user` or `catchup` (with `confirm`). Below the list: "Add a topic" form with a title input (`maxlength=120`) and a "place after" select listing "At the start", each lesson, default the last. Skipped rows show "Skipped"; added rows show "Added by you"; catch-up rows show "Catch-up". Home cards use `done`.
- [ ] **Step 2: Lesson screen.** A "Lesson note" card rendering `note` (`## ` heading, `- ` bullet, else paragraph) when present. A "Ask the tutor" card: message list, a text input, Send, Clear chat; when `ai_enabled` is false it shows "The tutor needs an AI model." with a link to Settings.
- [ ] **Step 3: Result and review screens.** On a failed result: "Add a catch-up lesson" button that posts and opens the new lesson. Result text: "All N questions join your reviews; missed ones return tomorrow." Empty review text updated to match.
- [ ] **Step 4: Verify in a browser.** Restart a test server on port 8421 with a temp database and a stand-in AI provider; with Playwright: create a path, enter edit mode, skip, restore, move, add a topic, remove it; open a lesson and see the note; send a tutor message and see the reply; fail a quiz and add a catch-up lesson. Expected: no page errors, no horizontal overflow at 390 px.

### Task 7: Ship

- [ ] **Step 1:** Update `README.md` ("How it works" and a short "Editing a path" section).
- [ ] **Step 2:** Run the full suite: `OK`.
- [ ] **Step 3:** Restart the real app on port 8420 and confirm `GET /api/state` answers and the existing database still loads.
