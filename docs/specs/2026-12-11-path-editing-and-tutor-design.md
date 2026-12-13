# LearnLoop: path editing, lesson notes, tutor, catch-up lessons, full review

Date: 2026-12-11. Status: awaiting approval.

## Intent

LearnLoop is a single-user, local learning app (see `README.md`). The learner compared it
with Yuo and wants five things added, while keeping AI cost low:

1. Edit a path after it is created ("steer"): skip a lesson that is not needed, add a
   topic, reorder, restore.
2. A written lesson note beside each video.
3. A tutor chat on the lesson screen.
4. A catch-up lesson when a quiz is failed.
5. Review cards for everything learned, not only missed questions.

Why: the learner wants control over what they study and help when a video is not enough,
without paying for more AI calls than necessary.

## Goals

- Every path edit works with zero AI calls.
- The lesson note costs no extra AI call (same call as the quiz).
- The tutor's per-message cost stays small (lesson note as context, never the transcript).
- Existing data in `data/learnloop.db` keeps working; nothing is lost on upgrade.

## Non-goals

- AI re-planning of a path from a typed instruction. The learner said steering is manual
  editing only.
- Generated or narrated videos. Rejected for cost.
- Skill tree or branching paths, multi-device sync, export, sign-in.
- Tutor access to the full video transcript.

## Anti-goals

- An AI call the learner did not trigger. Catch-up lessons and tutor replies happen only on
  a button press or a sent message.
- Losing a planned lesson by accident: planned lessons can be skipped, never deleted.
- Leaking quiz answers through the tutor.

## Constraints

- Python standard-library server, SQLite, vanilla JS front end. No new dependencies.
- Providers expose `chat(system, user)`; the OpenAI-compatible provider forces JSON output
  today, so the tutor needs a plain-text mode.
- Demo mode (no AI model) must keep working. Features that need AI say so plainly.
- All text from AI or YouTube is rendered as text nodes, never as HTML.

## Approaches

**Path editing.** Considered: (a) plain edit controls; (b) the learner types an instruction
and the AI rewrites the rest of the path. The learner chose (a): steering "will act as an
edit option only". (b) is dropped; it also costs an AI call per edit.

**Tutor context.** Considered: (a) send the lesson note and key points with each message;
(b) send the full transcript with each message. The learner chose (a), "lesson note only",
because (b) sends 10 to 20 times more text per message. Trade-off accepted: the tutor
cannot quote details the note left out.

**Catch-up lessons.** Considered: (a) automatic insertion on every failed quiz; (b) a button
on the result screen. Chosen (b), shown to the learner and accepted, so AI spend stays
under their control.

## Design

### 1. Path editing

The path screen gets an "Edit path" toggle. In edit mode each lesson row shows controls:

```
 ✓  1. What Python is                    passed
 ○  2. Variables and types               [Skip] [↑] [↓]
 ⤼  3. String formatting    (skipped)    [Restore] [↑] [↓]
 🔒 4. Lists and loops                   [Skip] [↑] [↓]
 ★  5. Decorators   (added by you)       [Skip] [↑] [↓] [Remove]
 Add a topic: [ title            ]  after: [ 4. Lists and loops ▾ ]  [Add]
```

- **Skip**: any lesson that is not passed, locked ones included. Status becomes `skipped`.
  A skipped lesson counts as done for progress and for unlocking. It earns no XP.
- **Restore**: a skipped lesson returns to the normal flow.
- **Move up / down**: swaps with its neighbour. Allowed only when neither lesson is passed.
- **Add a topic**: a title (required, up to 120 characters) and a "place after" choice
  (default: the end). No AI call. The video and quiz are made when the lesson is first
  opened, using `"<path topic> <title>"` as the YouTube search. The lesson is marked as
  added by the learner.
- **Remove**: only lessons the learner added and catch-up lessons. Deletes the lesson with
  its questions and review cards, after a confirmation.

**Unlock rule (replaces the current one).** After every edit or quiz result, the lessons
of a path are walked in order: passed and skipped stay as they are; the first lesson that
is neither becomes `available`; every later one becomes `locked`. A path is `completed`
when no lesson is left to do, and returns to `active` if an edit adds work.

A skipped lesson can still be opened and its quiz taken; passing it turns it into `passed`.

### 2. Lesson note

The quiz-writing AI call also returns `note`: a 300 to 500 word plain-text explanation of
what the video teaches, written for the learner's level. Lines starting with `## ` are
headings and lines starting with `- ` are bullets; everything else is a paragraph. Shown in
its own card under the video.

Lessons prepared before this change have no note. They get one the next time their quiz is
regenerated; until then the note card is absent. Demo mode has no note.

### 3. Tutor chat

A chat card on the lesson screen. Messages are stored per lesson and shown when the lesson
is reopened. A "Clear chat" button deletes them.

Each message is one AI call containing: lesson title, objective, level, the lesson note
(or the summary and key points when there is no note), the last 10 messages, and the new
question. The reply is plain text.

Tutor behaviour: explains at the learner's level with short examples; when asked for a
quiz answer gives a hint and the reasoning, not the answer; when the question goes beyond
the note, answers from general knowledge and says it goes beyond the video; about 150
words unless asked for more.

Limits: a message is at most 2000 characters. Without an AI model the card shows that the
tutor needs one, with a link to Settings.

### 4. Catch-up lesson

After a failed quiz the result screen shows "Add a catch-up lesson". Pressing it makes one
AI call with the lesson's title and objective and the questions just missed; the AI
returns a title, objective, YouTube search and key terms for one short lesson on the
gaps. It is inserted immediately before the failed lesson and marked as a catch-up.

By the unlock rule the catch-up becomes the available lesson and the failed lesson locks
until the catch-up is passed or skipped. Only one unfinished catch-up may sit directly
before a lesson; a second press says so. In demo mode the catch-up is generic
("<lesson title>: the basics again") with no AI call.

The questions missed in each attempt are stored with the attempt so the catch-up can use
the latest ones.

### 5. Review cards for everything

Every question in a submitted quiz gets a review card:

- missed: due tomorrow (as today);
- answered correctly, no card yet: due in 4 days, counted as one successful review;
- answered correctly, card exists: unchanged.

Scheduling stays SM-2. The result and review screens say that all questions join review.

### Cost summary shown to the learner

Path edits and review cards: no AI. Lesson note: no extra call. Catch-up: one call per
press. Tutor: one small call per message.

## Calls made by the builder (not decided by the learner)

- A catch-up lesson locks the failed lesson until the catch-up is done or skipped.
- Skipped lessons stay openable and can still be passed.
- Moving is blocked when either lesson is passed.
- "Add a topic" uses one form with a "place after" selector instead of an input between
  every pair of rows.
- Correctly answered questions first come back after 4 days.
- Tutor history sent to the AI is capped at the last 10 messages.

## Left to the builder

- Database migration details (new columns for note, lesson origin, missed questions; a
  tutor message table), applied to existing databases on start.
- API route names and the exact wording of prompts and screen text.
- Layout and styling of the edit controls, note card and chat card, in the existing look.
- Tests: unit tests for the unlock rule, each edit operation, card creation, catch-up
  insertion and tutor storage; a browser run of edit mode, the note and the chat.

## Already in the working tree

Before this document was approved, two backend files were patched: `learnloop/db.py`
(the new columns and tutor table, added on start) and `learnloop/llm.py` (a plain-text
option on `chat`). Both match this design. The running app has not been restarted, so it
is still the earlier version.
