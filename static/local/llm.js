// AI model access. Every provider exposes chat(system, user, json = true) -> text.
// "anthropic" talks to Claude's Messages API; everything else is an OpenAI-compatible
// endpoint (Gemini, Ollama, OpenRouter, Groq, ...). Requests go through LL.http.
(function (root) {
  "use strict";
  const LL = root.LL;
  const { LLMError } = LL;

  const PRESETS = {
    gemini: { label: "Google Gemini (free tier)", base_url: "https://generativelanguage.googleapis.com/v1beta/openai" },
    ollama: { label: "Ollama (local, free)", base_url: "http://localhost:11434/v1" },
    openrouter: { label: "OpenRouter", base_url: "https://openrouter.ai/api/v1" },
    groq: { label: "Groq", base_url: "https://api.groq.com/openai/v1" },
    anthropic: { label: "Claude (Anthropic)", base_url: "" },
    custom: { label: "Other OpenAI-compatible", base_url: "" },
  };
  const ANTHROPIC_URL = "https://api.anthropic.com/v1";
  const ANTHROPIC_DEFAULT_MODEL = "claude-opus-5-5";
  // Models that accept the server-side refusal fallback parameter.
  const ANTHROPIC_FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2",
    "claude-fable-5-1", "claude-sonnet-5-5"]);

  /** Parse the first JSON object or array in a model reply (tolerates code fences and chatter). */
  function extractJson(text) {
    text = String(text).trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    try { return JSON.parse(text); } catch { /* look for JSON inside the reply */ }
    const starts = [text.indexOf("{"), text.indexOf("[")].filter((i) => i >= 0);
    if (!starts.length) throw new LLMError("The AI model did not return JSON.");
    try { return LL.firstJson(text, Math.min(...starts)); }
    catch { throw new LLMError("The AI model returned malformed JSON."); }
  }

  async function request(http, method, url, headers, body) {
    let res;
    try {
      res = await http(method, url, { "Content-Type": "application/json", ...headers },
        body === undefined ? "" : JSON.stringify(body));
    } catch (e) {
      throw new LLMError(`Could not reach the AI provider: ${e.message}`);
    }
    const detail = String(res.body || "").slice(0, 400);
    if (res.status === 429) throw new LLMError(`The AI provider's rate limit was hit; wait a minute and retry. ${detail}`);
    if (res.status === 401 || res.status === 403) throw new LLMError(`The AI provider rejected the API key. ${detail}`);
    if (res.status >= 400) throw new LLMError(`AI provider error ${res.status}: ${detail}`);
    try { return JSON.parse(res.body); }
    catch { throw new LLMError(`Unexpected reply from the AI provider: ${detail}`); }
  }

  class OpenAICompatLLM {
    constructor(baseUrl, apiKey, model, http) {
      this.baseUrl = baseUrl.replace(/\/+$/, ""); this.apiKey = apiKey; this.model = model; this.http = http;
    }
    headers() { return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}; }
    async listModels() {
      const data = await request(this.http, "GET", `${this.baseUrl}/models`, this.headers());
      return (data.data || []).filter((m) => m && m.id).map((m) => String(m.id).replace(/^models\//, "")).sort();
    }
    async chat(system, user, json = true) {
      if (!this.model) throw new LLMError("No AI model is selected. Choose one in Settings.");
      const url = `${this.baseUrl}/chat/completions`;
      const body = { model: this.model, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
      let data;
      if (!json) data = await request(this.http, "POST", url, this.headers(), body);
      else {
        try {
          data = await request(this.http, "POST", url, this.headers(), { ...body, response_format: { type: "json_object" } });
        } catch (e) { // some servers reject response_format
          if (!String(e.message).includes("error 400")) throw e;
          data = await request(this.http, "POST", url, this.headers(), body);
        }
      }
      const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (typeof text !== "string") throw new LLMError(`Unexpected reply from the AI provider: ${JSON.stringify(data).slice(0, 300)}`);
      return text;
    }
  }

  class AnthropicLLM {
    constructor(apiKey, model, http) { this.apiKey = apiKey; this.model = model || ANTHROPIC_DEFAULT_MODEL; this.http = http; }
    headers(extra) { return { "x-api-key": this.apiKey, "anthropic-version": "2023-06-01", ...extra }; }
    async listModels() {
      const data = await request(this.http, "GET", `${ANTHROPIC_URL}/models?limit=100`, this.headers());
      return (data.data || []).map((m) => m.id).filter(Boolean);
    }
    async chat(system, user) {
      if (!this.apiKey) throw new LLMError("Enter your Anthropic API key in Settings.");
      const body = { model: this.model, max_tokens: 16000, system, messages: [{ role: "user", content: user }] };
      let extra = {};
      if (ANTHROPIC_FALLBACK_MODELS.has(this.model)) {
        // If a safety classifier declines, the API retries on a fallback model.
        body.fallbacks = "default";
        extra = { "anthropic-beta": "server-side-fallback-2026-07-01" };
      }
      const data = await request(this.http, "POST", `${ANTHROPIC_URL}/messages`, this.headers(extra), body);
      if (data.stop_reason === "refusal") throw new LLMError("Claude declined this request.");
      if (data.stop_reason === "max_tokens") throw new LLMError("Claude's reply was cut off before it finished.");
      return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    }
  }

  /** A provider client, or null when no AI is configured (demo mode). */
  function makeLLM(provider, baseUrl, apiKey, model, http) {
    http = http || ((...args) => LL.http(...args));
    if (!provider) return null;
    if (provider === "anthropic") return new AnthropicLLM(apiKey, model, http);
    baseUrl = baseUrl || (PRESETS[provider] || {}).base_url || "";
    if (!baseUrl) throw new LLMError("No base URL is set for the AI provider.");
    return new OpenAICompatLLM(baseUrl, apiKey, model, http);
  }

  Object.assign(LL, { PRESETS, extractJson, makeLLM });
})(typeof self !== "undefined" ? self : globalThis);
