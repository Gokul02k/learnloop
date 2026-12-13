"""SM-2 spaced repetition: decides when a missed question comes back."""
from __future__ import annotations

from datetime import date, timedelta


def review(ease: float, interval: int, reps: int, quality: int) -> tuple[float, int, int]:
    """Return the new (ease, interval_days, reps) after a review graded 0-5."""
    quality = max(0, min(5, quality))
    if quality < 3:
        reps, interval = 0, 1
    else:
        reps += 1
        interval = 1 if reps == 1 else 6 if reps == 2 else round(interval * ease)
    ease = max(1.3, ease + 0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))
    return round(ease, 2), interval, reps


def due_after(days: int, today: date | None = None) -> str:
    return ((today or date.today()) + timedelta(days=days)).isoformat()
