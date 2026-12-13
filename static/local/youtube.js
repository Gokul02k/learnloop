// YouTube access: search, video details, transcripts. Requests go through LL.http.
//
// Search uses the official YouTube Data API when a key is configured; without one it reads
// YouTube's public results page, which is best-effort. Transcripts use the same unofficial
// route as the Python app's youtube-transcript-api library: there is no official free API.
(function (root) {
  "use strict";
  const LL = root.LL;
  const API = "https://www.googleapis.com/youtube/v3";
  const HEADERS = { "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1",
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36" };
  const PLAYER_CONTEXT = { client: { clientName: "ANDROID", clientVersion: "20.10.38" } };
  const LANGUAGES = ["en", "en-US", "en-GB", "en-IN"];

  class YouTubeError extends Error {}

  /** Accept a bare id or any common YouTube URL form. */
  function parseVideoId(text) {
    text = String(text || "").trim();
    if (/^[\w-]{11}$/.test(text)) return text;
    const m = text.match(/(?:v=|youtu\.be\/|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/);
    return m ? m[1] : null;
  }

  /** PT1H2M3S -> seconds. */
  function isoDuration(value) {
    const m = String(value || "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
    if (!m) return 0;
    const [d, h, mi, s] = m.slice(1).map((x) => Number(x || 0));
    return ((d * 24 + h) * 60 + mi) * 60 + s;
  }

  /** 1:02:03 -> seconds. */
  function clockDuration(value) {
    let total = 0;
    for (const part of String(value || "").split(":")) {
      if (!/^\d+$/.test(part.trim())) return 0;
      total = total * 60 + Number(part);
    }
    return total;
  }

  function* walk(node, key) {
    if (Array.isArray(node)) for (const v of node) yield* walk(v, key);
    else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === key) yield v; else yield* walk(v, key);
      }
    }
  }

  const runsText = (node) => ((node && node.runs) || []).map((r) => r.text || "").join("");

  function parseResultsPage(html) {
    const m = /ytInitialData\s*=\s*(?=\{)/.exec(html); // seen both with and without "var"
    if (!m) throw new YouTubeError("YouTube's results page had an unexpected format. Add a YouTube API key in Settings for reliable search.");
    let data;
    try { data = LL.firstJson(html, m.index + m[0].length); }
    catch { throw new YouTubeError("YouTube's results page could not be read. Add a YouTube API key in Settings for reliable search."); }
    const out = [];
    for (const v of walk(data, "videoRenderer")) {
      if (!v || !v.videoId || !v.title) continue;
      out.push({ id: v.videoId, title: runsText(v.title), channel: runsText(v.ownerText),
        duration_s: clockDuration((v.lengthText || {}).simpleText) });
    }
    return out;
  }

  function decodeEntities(text) {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
      if (code[0] !== "#") return named[code.toLowerCase()] ?? whole;
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    });
  }

  /** Caption XML -> one line of plain text. Captions are entity-encoded twice. */
  function parseTranscriptXml(xml) {
    const parts = [];
    for (const m of xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)) {
      parts.push(decodeEntities(decodeEntities(m[1])).replace(/<[^>]*>/g, ""));
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  class YouTube {
    constructor(apiKey, http) { this.apiKey = apiKey || ""; this.http = http || ((...a) => LL.http(...a)); }

    async get(url, headers) {
      let res;
      try { res = await this.http("GET", url, headers || HEADERS, ""); }
      catch (e) { throw new YouTubeError(`Could not reach YouTube: ${e.message}`); }
      if (res.status >= 400) throw new YouTubeError(`YouTube request failed (${res.status}): ${String(res.body).slice(0, 300)}`);
      return res.body;
    }

    async api(endpoint, params) {
      const query = new URLSearchParams({ ...params, key: this.apiKey }).toString();
      return JSON.parse(await this.get(`${API}/${endpoint}?${query}`, {}));
    }

    async details(ids) {
      const data = await this.api("videos", { part: "snippet,contentDetails", id: ids.join(",") });
      const byId = new Map((data.items || []).map((i) => [i.id, { id: i.id, title: i.snippet.title,
        channel: i.snippet.channelTitle, duration_s: isoDuration(i.contentDetails.duration) }]));
      return ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
    }

    /** Videos for a query, most relevant first: [{id, title, channel, duration_s}]. */
    async search(query, limit = 10) {
      if (this.apiKey) {
        const data = await this.api("search", { part: "id", q: query, type: "video", maxResults: limit,
          videoEmbeddable: "true", relevanceLanguage: "en", safeSearch: "moderate" });
        const ids = (data.items || []).map((i) => i.id.videoId);
        return ids.length ? this.details(ids) : [];
      }
      const params = new URLSearchParams({ search_query: query, sp: "EgIQAQ==", hl: "en" }); // sp = videos only
      const url = `https://www.youtube.com/results?${params}`;
      let found = parseResultsPage(await this.get(url));
      if (!found.length) found = parseResultsPage(await this.get(url)); // YouTube sometimes serves an empty variant
      return found.slice(0, limit);
    }

    async info(videoId) {
      if (this.apiKey) {
        const found = await this.details([videoId]);
        if (!found.length) throw new YouTubeError("That video was not found.");
        return found[0];
      }
      const params = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${videoId}`, format: "json" });
      const data = JSON.parse(await this.get(`https://www.youtube.com/oembed?${params}`));
      return { id: videoId, title: data.title || "Untitled video", channel: data.author_name || "", duration_s: 0 };
    }

    /** Full English transcript text, or null when the video has none or YouTube refuses. */
    async transcript(videoId) {
      try {
        const html = await this.get(`https://www.youtube.com/watch?v=${videoId}`);
        const key = /"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/.exec(html);
        if (!key) return null;
        const res = await this.http("POST", `https://www.youtube.com/youtubei/v1/player?key=${key[1]}`,
          { "Content-Type": "application/json", "Accept-Language": HEADERS["Accept-Language"] },
          JSON.stringify({ context: PLAYER_CONTEXT, videoId }));
        if (res.status >= 400) return null;
        const data = JSON.parse(res.body);
        const tracks = ((data.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks || [];
        let track = null; // prefer human-written captions, then auto-generated
        for (const generated of [false, true]) {
          for (const lang of LANGUAGES) {
            track = track || tracks.find((t) => t.languageCode === lang && (t.kind === "asr") === generated);
          }
        }
        if (!track || !track.baseUrl) return null;
        return parseTranscriptXml(await this.get(track.baseUrl.replace("&fmt=srv3", ""))) || null;
      } catch {
        return null;
      }
    }
  }

  LL.youtube = { YouTube, YouTubeError, parseVideoId, isoDuration, clockDuration, parseResultsPage, parseTranscriptXml };
})(typeof self !== "undefined" ? self : globalThis);
