"""YouTube access: search, video details, transcripts.

Search uses the official YouTube Data API when a key is configured. Without a key it falls
back to reading YouTube's public results page, which is best-effort and can break.
Transcripts come from the unofficial youtube-transcript-api library (there is no official
free transcript API); some videos have none.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request

API = "https://www.googleapis.com/youtube/v3"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9", "Cookie": "CONSENT=YES+1"}


class YouTubeError(Exception):
    pass


def parse_video_id(text: str) -> str | None:
    """Accept a bare id or any common YouTube URL form."""
    text = text.strip()
    if re.fullmatch(r"[\w-]{11}", text):
        return text
    m = re.search(r"(?:v=|youtu\.be/|/embed/|/shorts/|/live/)([\w-]{11})", text)
    return m.group(1) if m else None


def iso_duration(value: str) -> int:
    """PT1H2M3S -> seconds."""
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", value or "")
    if not m:
        return 0
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + s


def clock_duration(value: str) -> int:
    """1:02:03 -> seconds."""
    total = 0
    for part in (value or "").split(":"):
        if not part.strip().isdigit():
            return 0
        total = total * 60 + int(part)
    return total


def _get(url: str, timeout: int = 30) -> str:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
            return r.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        raise YouTubeError(f"YouTube request failed ({e.code}): {detail}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise YouTubeError(f"Could not reach YouTube: {e}") from e


def _walk(node, key):
    """Yield every value stored under `key` anywhere in nested JSON."""
    if isinstance(node, dict):
        for k, v in node.items():
            if k == key:
                yield v
            else:
                yield from _walk(v, key)
    elif isinstance(node, list):
        for v in node:
            yield from _walk(v, key)


def parse_results_page(html: str) -> list[dict]:
    m = re.search(r"ytInitialData\s*=\s*(?=\{)", html)  # seen both with and without "var"
    if not m:
        raise YouTubeError("YouTube's results page had an unexpected format. "
                           "Add a YouTube API key in Settings for reliable search.")
    try:
        data = json.JSONDecoder().raw_decode(html[m.end():])[0]
    except json.JSONDecodeError as e:
        raise YouTubeError("YouTube's results page could not be read. "
                           "Add a YouTube API key in Settings for reliable search.") from e
    out = []
    for v in _walk(data, "videoRenderer"):
        try:
            out.append({
                "id": v["videoId"],
                "title": "".join(r["text"] for r in v["title"]["runs"]),
                "channel": "".join(r["text"] for r in (v.get("ownerText") or {}).get("runs", [])),
                "duration_s": clock_duration((v.get("lengthText") or {}).get("simpleText", "")),
            })
        except (KeyError, TypeError):
            continue
    return out


class YouTube:
    def __init__(self, api_key: str = ""):
        self.api_key = api_key

    def _api(self, endpoint: str, **params) -> dict:
        url = f"{API}/{endpoint}?{urllib.parse.urlencode({**params, 'key': self.api_key})}"
        return json.loads(_get(url))

    def _details(self, ids: list[str]) -> list[dict]:
        data = self._api("videos", part="snippet,contentDetails", id=",".join(ids))
        by_id = {i["id"]: {"id": i["id"], "title": i["snippet"]["title"],
                           "channel": i["snippet"]["channelTitle"],
                           "duration_s": iso_duration(i["contentDetails"]["duration"])}
                 for i in data.get("items", [])}
        return [by_id[i] for i in ids if i in by_id]

    def search(self, query: str, limit: int = 10) -> list[dict]:
        """Videos for a query, most relevant first: [{id, title, channel, duration_s}]."""
        if self.api_key:
            data = self._api("search", part="id", q=query, type="video", maxResults=limit,
                             videoEmbeddable="true", relevanceLanguage="en", safeSearch="moderate")
            ids = [i["id"]["videoId"] for i in data.get("items", [])]
            return self._details(ids) if ids else []
        url = "https://www.youtube.com/results?" + urllib.parse.urlencode(
            {"search_query": query, "sp": "EgIQAQ==", "hl": "en"})  # sp = videos only
        return parse_results_page(_get(url))[:limit]

    def info(self, video_id: str) -> dict:
        if self.api_key:
            found = self._details([video_id])
            if not found:
                raise YouTubeError("That video was not found.")
            return found[0]
        url = "https://www.youtube.com/oembed?" + urllib.parse.urlencode(
            {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"})
        data = json.loads(_get(url))
        return {"id": video_id, "title": data.get("title", "Untitled video"),
                "channel": data.get("author_name", ""), "duration_s": 0}

    def transcript(self, video_id: str) -> str | None:
        """Full English transcript text, or None when the video has none."""
        from youtube_transcript_api import YouTubeTranscriptApi
        try:
            fetched = YouTubeTranscriptApi().fetch(video_id, languages=("en", "en-US", "en-GB", "en-IN"))
        except Exception:  # the library raises many unrelated classes for "no transcript"
            return None
        text = " ".join(s.text.replace("\n", " ") for s in fetched)
        return re.sub(r"\s+", " ", text).strip() or None
