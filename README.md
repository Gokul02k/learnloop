# LearnLoop

A personal learning app that runs on your own computer. Type a topic and LearnLoop plans a
path of lessons, teaches each one with a YouTube video, quizzes you on that video, and
brings back what you learned as spaced reviews.

It is built for one learner, stores everything locally, and works with a free AI model.

## Features

- **Level check.** Three questions adjust your starting level before the path is planned.
- **Lesson path.** The AI plans 6 to 10 lessons, shown as a trail that unlocks as you go.
- **A video per lesson.** LearnLoop searches YouTube, keeps videos that have a transcript,
  and the AI picks the best fit. You can ask for a different video or paste your own link.
- **Lesson note.** A 300 to 500 word written explanation under the video.
- **Quiz from the video.** Questions are written from the transcript of the video you
  watched, in six types: multiple choice, true/false, fill in the blank, ordering,
  matching and flashcards.
- **Adaptive steps.** 70% or more unlocks the next lesson. Below that you can rewatch, get
  new questions, change the video, or add a catch-up lesson on what you missed.
- **Tutor chat.** Ask questions on any lesson. The tutor explains and gives hints; it does
  not hand over quiz answers.
- **Spaced review.** Every quiz question comes back in the Review tab: missed ones the next
  day, the rest after four days, then at growing intervals (SM-2 schedule).
- **Path editing.** Skip a lesson, restore it, reorder lessons, add your own topics, and
  remove topics you added. Editing uses no AI.
- **Progress.** XP, levels and a daily streak.
- **Demo mode.** Runs with no AI model at all, with generic paths and fill-in-the-word
  quizzes, so you can try it before connecting anything.

## Requirements

- Python 3.10 or newer
- An internet connection (YouTube, and your AI provider unless it is local)

## Run

```
./run.sh
```

Then open http://localhost:8420. The first run creates a Python environment in `.venv`
and installs two libraries. Stop the app with Ctrl+C.

To use a different port or database file:

```
LEARNLOOP_PORT=9000 LEARNLOOP_DB=/path/to/file.db ./run.sh
```

## Setup inside the app

Open **Settings**.

**AI model.** It plans paths, picks videos, writes notes and quizzes, and powers the tutor.

| Provider | Notes |
|---|---|
| Google Gemini | Has a free tier. Create a key in Google AI Studio. |
| Ollama | Runs on your machine. Free and private; slow without a GPU. |
| Groq, OpenRouter | Hosted models; pay per use or free tier. |
| Claude (Anthropic) | Paid per use. |
| Other | Any server that speaks the OpenAI chat completions format. |

Paste your key, press **Load model list**, pick a model, and save.

**YouTube Data API key (optional, free).** With a key, video search uses the official
API. Without one, LearnLoop reads YouTube's public results page, which usually works but
breaks when YouTube changes that page.

Keys are stored only in `data/learnloop.db` on your computer and are sent only to the
provider you chose. The `data/` folder is not part of this repository.

## How it works

```
topic ──▶ level check ──▶ AI plans lessons
                              │
        ┌─────────────────────┘
        ▼
   open a lesson ──▶ search YouTube ──▶ keep videos with transcripts ──▶ AI picks one
        │
        ▼
   one AI call on the transcript ──▶ summary, key points, lesson note, quiz
        │
        ▼
   watch ──▶ quiz ──▶ 70%+ : next lesson unlocks
                 └──▶ below : rewatch · new questions · other video · catch-up lesson
        │
        ▼
   every question becomes a review card ──▶ Review tab on its due day
```

**Unlocking.** Passed and skipped lessons count as done. The first lesson that is neither
is the open one; the rest stay locked until you reach them. The same rule runs after
every quiz and every edit.

**AI cost.** The app only calls the AI when you do something:

| Action | AI calls |
|---|---|
| Create a path | 2 (level check, lesson plan) |
| Open a lesson for the first time | 2 (pick the video, write note and quiz) |
| New questions, change video | 1 to 2 |
| Catch-up lesson | 1 |
| Tutor message | 1 small call (the lesson note is sent, never the transcript) |
| Edit a path, do reviews, take a quiz | 0 |

**Transcripts.** They come from the `youtube-transcript-api` library, which is unofficial.
Videos without English captions are skipped.

## Project layout

```
learnloop/
  engine.py    the learning loop: paths, lessons, quizzes, editing, tutor, review
  quiz.py      question types, validation of AI output, grading
  llm.py       AI providers (OpenAI-compatible endpoints and Claude)
  youtube.py   video search and transcripts
  sm2.py       review scheduling
  db.py        SQLite storage and upgrades
  server.py    local web server and JSON API
static/        browser front end (plain HTML, CSS and JavaScript)
tests/         unit tests
docs/          design notes
```

The server is the Python standard library's HTTP server and listens on localhost only.
The front end has no build step.

## Tests

```
.venv/bin/python -m unittest discover -s tests
```

The tests use stand-ins for the AI model and YouTube, so they need no keys or network.

## Known limits

- One learner, one computer. There is no sign-in or sync.
- Quiz and note quality depend on the AI model you connect.
- Search without a YouTube API key can break when YouTube changes its pages.
- The tutor's rule against giving quiz answers is an instruction to the model, not a
  hard block.
