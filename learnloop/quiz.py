"""Question formats: validation of AI output, the answer-free form sent to the browser, grading.

Types: mcq, tf, fill, order, match, flash.
"""
from __future__ import annotations

import random
import re

TYPES = ("mcq", "tf", "fill", "order", "match", "flash")
STOPWORDS = set("""about above after again against because before being below between could
does doing during each from further have having here into itself just more most other
ourselves should some such than that their theirs them themselves then there these they
this those through under until very what when where which while will with would your
yours really going actually basically something anything everything little right think
thing things know want like okay yeah gonna video today people""".split())


def _s(v) -> str:
    return v.strip() if isinstance(v, str) else ""


def normalize(text: str) -> str:
    text = re.sub(r"[^\w\s]", " ", str(text).lower())
    text = re.sub(r"\s+", " ", text).strip()
    return re.sub(r"^(a|an|the) ", "", text)


def validate(q) -> dict | None:
    """Return a clean question, or None when the AI's output is unusable."""
    if not isinstance(q, dict) or q.get("type") not in TYPES:
        return None
    t, expl = q["type"], _s(q.get("explanation"))
    prompt = _s(q.get("prompt")) or _s(q.get("statement")) or _s(q.get("question"))
    if t == "flash":
        front, back = _s(q.get("front")) or prompt, _s(q.get("back")) or _s(q.get("answer"))
        return {"type": t, "front": front, "back": back} if front and back else None
    if not prompt:
        return None
    if t == "mcq":
        options = [_s(o) for o in q.get("options") or [] if _s(o)]
        answer = q.get("answer")
        if isinstance(answer, str):
            answer = options.index(answer.strip()) if answer.strip() in options else (
                int(answer) if answer.strip().isdigit() else None)
        if not (3 <= len(options) <= 6 and len(set(options)) == len(options)
                and isinstance(answer, int) and not isinstance(answer, bool)
                and 0 <= answer < len(options)):
            return None
        return {"type": t, "prompt": prompt, "options": options, "answer": answer, "explanation": expl}
    if t == "tf":
        answer = q.get("answer")
        if isinstance(answer, str) and answer.strip().lower() in ("true", "false"):
            answer = answer.strip().lower() == "true"
        if not isinstance(answer, bool):
            return None
        return {"type": t, "prompt": prompt, "answer": answer, "explanation": expl}
    if t == "fill":
        answer = _s(q.get("answer"))
        if "___" not in prompt or not answer:
            return None
        accept = [_s(a) for a in q.get("accept") or [] if _s(a)]
        return {"type": t, "prompt": prompt, "answer": answer, "accept": accept, "explanation": expl}
    if t == "order":
        items = [_s(i) for i in q.get("items") or [] if _s(i)]
        if not (3 <= len(items) <= 7 and len(set(items)) == len(items)):
            return None
        return {"type": t, "prompt": prompt, "items": items, "explanation": expl}
    pairs = []  # match
    for p in q.get("pairs") or []:
        if isinstance(p, dict):
            p = [p.get("left"), p.get("right")]
        if isinstance(p, (list, tuple)) and len(p) == 2 and _s(p[0]) and _s(p[1]):
            pairs.append([_s(p[0]), _s(p[1])])
    if not (3 <= len(pairs) <= 6 and len({p[0] for p in pairs}) == len(pairs)
            and len({p[1] for p in pairs}) == len(pairs)):
        return None
    return {"type": t, "prompt": prompt, "pairs": pairs, "explanation": expl}


def _shuffled(items: list, rng: random.Random) -> list:
    out = items[:]
    for _ in range(10):
        rng.shuffle(out)
        if out != items:
            break
    return out


def public(qid: int, q: dict, rng: random.Random | None = None) -> dict:
    """The question as the learner sees it: no answers, orderable parts shuffled."""
    rng = rng or random.Random()
    t = q["type"]
    out = {"id": qid, "type": t}
    if t == "flash":
        return {**out, "front": q["front"], "back": q["back"]}  # self-graded, so the back is sent
    out["prompt"] = q["prompt"]
    if t == "mcq":
        out["options"] = q["options"]
    elif t == "order":
        out["items"] = _shuffled(q["items"], rng)
    elif t == "match":
        out["left"] = [p[0] for p in q["pairs"]]
        out["right"] = _shuffled([p[1] for p in q["pairs"]], rng)
    return out


def grade(q: dict, answer) -> bool:
    t = q["type"]
    if t == "mcq":
        return isinstance(answer, int) and not isinstance(answer, bool) and answer == q["answer"]
    if t == "tf":
        return isinstance(answer, bool) and answer == q["answer"]
    if t == "fill":
        if not isinstance(answer, str) or not normalize(answer):
            return False
        return normalize(answer) in {normalize(a) for a in [q["answer"], *q.get("accept", [])]}
    if t == "order":
        return answer == q["items"]
    if t == "match":
        return isinstance(answer, dict) and answer == {l: r for l, r in q["pairs"]}
    return answer is True  # flash: the learner says whether they knew it


def answer_text(q: dict) -> str:
    t = q["type"]
    if t == "mcq":
        return q["options"][q["answer"]]
    if t == "tf":
        return "True" if q["answer"] else "False"
    if t == "fill":
        return q["answer"]
    if t == "order":
        return " → ".join(q["items"])
    if t == "match":
        return "; ".join(f"{l} = {r}" for l, r in q["pairs"])
    return q["back"]


def prompt_text(q: dict) -> str:
    return q["front"] if q["type"] == "flash" else q["prompt"]


def offline_questions(transcript: str, count: int = 6, seed: int = 0) -> list[dict]:
    """Demo-mode quiz with no AI: blank out a distinctive word from transcript passages."""
    rng = random.Random(seed)
    words = transcript.split()
    chunks = [" ".join(words[i:i + 22]) for i in range(0, len(words) - 21, 22)]

    def keywords(chunk: str) -> list[str]:
        found = re.findall(r"[A-Za-z]{6,}", chunk)
        return [w for w in found if w.lower() not in STOPWORDS]

    pool = sorted({w.lower() for c in chunks for w in keywords(c)})
    usable = [c for c in chunks if keywords(c)]
    rng.shuffle(usable)
    out, used = [], set()
    for chunk in usable:
        if len(out) >= count:
            break
        fresh = [w for w in keywords(chunk) if w.lower() not in used]
        if not fresh:
            continue
        word = max(fresh, key=len)
        used.add(word.lower())
        prompt = "From the video: “" + re.sub(rf"\b{re.escape(word)}\b", "___", chunk, count=1) + "”"
        distractors = [w for w in pool if w != word.lower()]
        if len(out) % 2 == 0 and len(distractors) >= 3:
            options = rng.sample(distractors, 3) + [word.lower()]
            rng.shuffle(options)
            out.append({"type": "mcq", "prompt": prompt + " Which word fills the blank?",
                        "options": options, "answer": options.index(word.lower()),
                        "explanation": "This is the word the speaker used."})
        else:
            out.append({"type": "fill", "prompt": prompt, "answer": word, "accept": [],
                        "explanation": "This is the word the speaker used."})
    return out
