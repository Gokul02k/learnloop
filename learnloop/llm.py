"""AI model access. Every provider exposes chat(system, user, json=True) -> text.

Two kinds of provider:
  - "anthropic": Claude through the official SDK.
  - anything else: an OpenAI-compatible endpoint (Gemini, Ollama, OpenRouter, Groq, ...).
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.request

PRESETS = {
    "gemini": {"label": "Google Gemini (free tier)", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai"},
    "ollama": {"label": "Ollama (local, free)", "base_url": "http://localhost:11434/v1"},
    "openrouter": {"label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1"},
    "groq": {"label": "Groq", "base_url": "https://api.groq.com/openai/v1"},
    "anthropic": {"label": "Claude (Anthropic)", "base_url": ""},
    "custom": {"label": "Other OpenAI-compatible", "base_url": ""},
}
ANTHROPIC_DEFAULT_MODEL = "claude-opus-5-5"
# Models that accept the server-side refusal fallback parameter.
ANTHROPIC_FALLBACK_MODELS = {"claude-opus-5-5", "claude-opus-5", "claude-fable-5-2",
                             "claude-fable-5-1", "claude-sonnet-5-5"}


class LLMError(Exception):
    pass


def extract_json(text: str):
    """Parse the first JSON object or array in a model reply (tolerates code fences and chatter)."""
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.S)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    starts = [i for i in (text.find("{"), text.find("[")) if i >= 0]
    if not starts:
        raise LLMError("The AI model did not return JSON.")
    try:
        return json.JSONDecoder().raw_decode(text[min(starts):])[0]
    except json.JSONDecodeError as e:
        raise LLMError(f"The AI model returned malformed JSON ({e.msg}).") from e


def _http(method: str, url: str, headers: dict, body: dict | None = None, timeout: int = 240):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:400]
        if e.code == 429:
            raise LLMError(f"The AI provider's rate limit was hit; wait a minute and retry. {detail}") from e
        if e.code in (401, 403):
            raise LLMError(f"The AI provider rejected the API key. {detail}") from e
        raise LLMError(f"AI provider error {e.code}: {detail}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise LLMError(f"Could not reach the AI provider at {url}: {e}") from e


class OpenAICompatLLM:
    def __init__(self, base_url: str, api_key: str, model: str):
        self.base_url, self.api_key, self.model = base_url.rstrip("/"), api_key, model

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}

    def list_models(self) -> list[str]:
        data = _http("GET", f"{self.base_url}/models", self._headers(), timeout=30)
        return sorted(m["id"].removeprefix("models/") for m in data.get("data", []) if m.get("id"))

    def chat(self, system: str, user: str, json: bool = True) -> str:
        if not self.model:
            raise LLMError("No AI model is selected. Choose one in Settings.")
        body = {"model": self.model, "messages": [{"role": "system", "content": system},
                                                   {"role": "user", "content": user}]}
        url = f"{self.base_url}/chat/completions"
        if not json:
            data = _http("POST", url, self._headers(), body)
        else:
            try:
                data = _http("POST", url, self._headers(), {**body, "response_format": {"type": "json_object"}})
            except LLMError as e:  # some servers reject response_format
                if "error 400" not in str(e):
                    raise
                data = _http("POST", url, self._headers(), body)
        try:
            return data["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError) as e:
            raise LLMError(f"Unexpected reply from the AI provider: {str(data)[:300]}") from e


class AnthropicLLM:
    def __init__(self, api_key: str, model: str):
        import anthropic
        self._anthropic = anthropic
        # With no key given, the SDK resolves credentials from the environment.
        self.client = anthropic.Anthropic(api_key=api_key) if api_key else anthropic.Anthropic()
        self.model = model or ANTHROPIC_DEFAULT_MODEL

    def list_models(self) -> list[str]:
        try:
            return [m.id for m in self.client.models.list()]
        except self._anthropic.APIError as e:
            raise LLMError(f"Could not list Claude models: {e}") from e

    def chat(self, system: str, user: str, json: bool = True) -> str:
        a = self._anthropic
        kwargs = dict(model=self.model, max_tokens=16000, system=system,
                      messages=[{"role": "user", "content": user}])
        try:
            if self.model in ANTHROPIC_FALLBACK_MODELS:
                # If a safety classifier declines, the API retries on a fallback model.
                resp = self.client.beta.messages.create(
                    betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kwargs)
            else:
                resp = self.client.messages.create(**kwargs)
        except a.AuthenticationError as e:
            raise LLMError("Anthropic rejected the API key.") from e
        except a.NotFoundError as e:
            raise LLMError(f"Claude model '{self.model}' was not found.") from e
        except a.RateLimitError as e:
            raise LLMError("Anthropic rate limit hit; wait a minute and retry.") from e
        except a.APIStatusError as e:
            raise LLMError(f"Anthropic API error {e.status_code}: {e.message}") from e
        except a.APIConnectionError as e:
            raise LLMError(f"Could not reach Anthropic: {e}") from e
        if resp.stop_reason == "refusal":
            raise LLMError("Claude declined this request.")
        if resp.stop_reason == "max_tokens":
            raise LLMError("Claude's reply was cut off before it finished.")
        return "".join(b.text for b in resp.content if b.type == "text")


def make_llm(provider: str, base_url: str, api_key: str, model: str):
    """Return a provider client, or None when no AI is configured (demo mode)."""
    if not provider:
        return None
    if provider == "anthropic":
        return AnthropicLLM(api_key, model)
    base_url = base_url or PRESETS.get(provider, {}).get("base_url", "")
    if not base_url:
        raise LLMError("No base URL is set for the AI provider.")
    return OpenAICompatLLM(base_url, api_key, model)
