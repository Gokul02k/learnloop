<div align="center">

# 🔁 LearnLoop

### Pick a topic. Watch. Quiz. Remember.

**LearnLoop turns YouTube into a course built for you.**
Type what you want to learn and it plans the path, finds the best video for every lesson,
quizzes you on what you just watched, and brings it all back before you forget.

![Android](https://img.shields.io/badge/Android-app-3DDC84?style=for-the-badge&logo=android&logoColor=white)
![Runs on your device](https://img.shields.io/badge/runs-on%20your%20device-1f7a5c?style=for-the-badge)
![No server](https://img.shields.io/badge/server-none-c98a12?style=for-the-badge)
![Bring your own AI](https://img.shields.io/badge/AI-bring%20your%20own-4285F4?style=for-the-badge)

**[⬇️ Download the Android app](../../releases/tag/latest)** · [Run it on a computer](#-run-it-on-a-computer) · [How it works](#-how-it-works)

</div>

---

## ✨ Why you'll like it

| | |
|---|---|
| 🧭 **A path, not a playlist** | Three quick questions check your level, then the AI plans 6 to 10 lessons that build on each other |
| 🎬 **The right video, every time** | LearnLoop searches YouTube, keeps videos with a transcript, and the AI picks the one that teaches the lesson best |
| 📝 **A note you can study from** | Every lesson gets a short written explanation under the video |
| 🎯 **Quizzes on what you watched** | Questions come from that video's transcript, in six types: multiple choice, true/false, fill in the blank, ordering, matching, flashcards |
| 🔓 **Earn the next lesson** | Score 70% and it unlocks. Miss it and you can rewatch, get new questions, swap the video, or add a catch-up lesson on your gaps |
| 💬 **A tutor on every lesson** | Ask anything. It explains and gives hints; it won't hand you the quiz answers |
| 🧠 **Reviews that make it stick** | Every question comes back in Review: missed ones tomorrow, the rest in a few days, then further apart |
| ✂️ **Your path, your rules** | Skip what you know, reorder lessons, add your own topics. Editing never costs an AI call |
| 🔥 **Streaks and XP** | A daily streak, XP and levels to keep you coming back |
| 🔔 **A nudge when you need it** | A daily reminder at the time you choose tells you what to continue, and stays quiet if you already studied |
| 🔄 **Updates itself** | Settings → App version → **Update now** installs the newest build from GitHub |
| 🔐 **Private by design** | No account, no server. Progress and keys stay on your device and go only to the AI provider you choose |
| 🆓 **Free to run** | Works with free AI tiers such as Gemini, and has a demo mode that needs no AI at all |

## 📲 Install on Android

1. On your phone, download **`LearnLoop.apk`** from the [latest release](../../releases/tag/latest).
   GitHub Actions builds it on every push.
2. Open the file and allow **Install unknown apps** when Android asks.
3. Open LearnLoop, go to **Settings**, and connect an AI model (below).

Everything runs on the phone: there is nothing to host and it works wherever you are.

**Stay current.** Settings checks for a newer build each time you open it. Tap **Update now**;
the first time, Android asks you to allow LearnLoop to install apps. Your progress is kept.

**Get reminded.** In Settings, turn on **Remind me every day** and pick a time. Android 13
and later asks you to allow notifications. The reminder can arrive a few minutes late while
the phone is asleep.

> **One device, one copy of your progress.** Use **Settings → Save a backup** to move it to a
> new phone or keep it safe, and **Load a backup** to bring it back. Backups never contain
> your API keys.

## 🤖 Connect an AI model

Open **Settings** in the app.

| Provider | Good to know |
|---|---|
| **Google Gemini** | Has a free tier. Create a key in Google AI Studio |
| **Groq**, **OpenRouter** | Hosted models; free tier or pay per use |
| **Claude (Anthropic)** | Paid per use |
| **Ollama** | Runs on your own computer: free and private, slow without a GPU |
| **Other** | Any server that speaks the OpenAI chat completions format |

Paste your key, tap **Load model list**, pick a model, save. That's it.

**Optional:** add a free **YouTube Data API key** for dependable video search. Without one,
LearnLoop reads YouTube's public results page, which usually works but breaks when YouTube
changes that page.

No key yet? LearnLoop still runs in **demo mode** with generic paths and fill-in-the-word
quizzes, so you can look around first.

## 💻 Run it on a computer

Needs Python 3.10 or newer.

```
./run.sh
```

Open http://localhost:8420. The first run creates a Python environment and installs two
libraries. Progress is stored in `data/learnloop.db`, which is not part of this repository.

```
LEARNLOOP_PORT=9000 LEARNLOOP_DB=/path/to/file.db ./run.sh   # other port or data file
```

## 🔬 How it works

```
topic ──▶ level check ──▶ AI plans the lessons
                               │
         ┌─────────────────────┘
         ▼
   open a lesson ──▶ search YouTube ──▶ keep videos with transcripts ──▶ AI picks one
         │
         ▼
   one AI call on the transcript ──▶ summary · key points · lesson note · quiz
         │
         ▼
   watch ──▶ quiz ──▶ 70%+ : the next lesson unlocks
                  └──▶ below : rewatch · new questions · another video · catch-up lesson
         │
         ▼
   every question becomes a review card ──▶ back in Review on its due day
```

**Unlocking.** Passed and skipped lessons count as done. The first lesson that is neither
is the open one; the rest wait their turn.

**What the AI costs you.** It is only called when you do something:

| You do this | AI calls |
|---|---|
| Create a path | 2 (level check, lesson plan) |
| Open a lesson for the first time | 2 (pick the video, write the note and quiz) |
| New questions, or a different video | 1 to 2 |
| Add a catch-up lesson | 1 |
| Send the tutor a message | 1 small call: the lesson note is sent, never the full transcript |
| Edit a path, take a quiz, do reviews | 0 |

## 🏗️ Under the hood

The same screens run in two places:

```
Android app                                   Computer
┌──────────────────────────────┐              ┌──────────────────────────────┐
│ WebView: static/             │              │ Browser: static/             │
│   app.js      screens        │              │   app.js      screens        │
│   local/*.js  learning engine│              │        │  JSON over localhost│
│        │                     │              │        ▼                     │
│ native bridge: network, files│              │ learnloop/*.py  engine+SQLite│
└──────────────────────────────┘              └──────────────────────────────┘
```

| Path | What it is |
|---|---|
| `static/` | The screens: plain HTML, CSS and JavaScript, no build step |
| `static/local/` | The learning engine that runs on the phone: paths, quizzes, grading, tutor, reviews, AI and YouTube access |
| `android/` | The Android app: one WebView plus a small native bridge for network requests and backup files |
| `learnloop/` | The same engine in Python, with SQLite storage and a localhost server |
| `tests/` | Tests for both engines; they use stand-ins for the AI and YouTube, so no keys or network are needed |
| `docs/` | Design notes |

```
node --test tests/js/engine.test.cjs               # the phone engine
.venv/bin/python -m unittest discover -s tests     # the Python engine
gradle -p android assembleRelease                  # the APK (needs the Android SDK)
```

## ⚠️ Good to know

- **Android only for the app.** On iPhone or a laptop, use the computer version.
- **Transcripts are unofficial.** YouTube has no free transcript API, so LearnLoop uses the
  same route as popular open-source tools. Videos without English captions are skipped, and a
  YouTube change can break this until the app is updated.
- **Quiz quality follows your AI model.** A stronger model writes better notes and questions.
- **The tutor's no-answers rule is an instruction to the model,** not a hard block.
- **The APK is signed with a public sideload key** so updates install over each other. A
  store release would need a private key.
