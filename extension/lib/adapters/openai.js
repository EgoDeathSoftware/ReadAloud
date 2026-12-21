import { chunkCache } from "/lib/chunk-cache.js";
import { chunkText } from "/lib/chunker.js";
import { sha256Hex } from "/lib/hash.js";
import { measureDuration } from "/lib/audio-duration.js";
import { cuesForChunk } from "/lib/reading-cues.js";

/**
 * OpenAI's hard `input` cap is 4096 characters. 4000 leaves headroom and
 * matches the backend's READALOUD_MAX_CHUNK_CHARS default. Self-hosted
 * servers such as Kokoro have no cap, but chunking still lets playback
 * start before the whole article is synthesised.
 */
const MAX_INPUT_CHARS = 4000;
const MAX_ATTEMPTS = 3;

// Captioned audio arrives all at once. Grow the first requests gradually so
// the player's one-chunk lookahead can keep up on a CPU.
function kokoroChunks(text) {
  let remaining = text.trim();
  const chunks = [];
  for (const limit of [320, 480, 680]) {
    if (remaining.length <= limit) break;
    const end = introBoundary(remaining, limit);
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  return chunks.concat(chunkText(remaining, 900));
}

// Prefer a sentence or paragraph ending, but avoid a tiny opening chunk
// when the article starts with a short heading. Keep single words intact.
function introBoundary(text, limit) {
  let wordEnd = 0;
  let sentenceEnd = 0;
  for (const match of text.matchAll(/\s+/g)) {
    const index = match.index;
    if (index > limit) break;
    wordEnd = index;
    if (/[.!?]/.test(text[index - 1]) || match[0].includes("\n\n")) sentenceEnd = index;
  }
  if (sentenceEnd >= limit / 2) return sentenceEnd;
  return wordEnd || text.match(/^\S+/)[0].length;
}

/**
 * Whether this server implements Kokoro-FastAPI's non-OpenAI
 * /dev/captioned_speech. A 404 flips it off for the rest of the session, so
 * later chunks skip a request that will only fail again. Mirrors
 * TtsClient._captions_supported in the backend.
 */
let captionsSupported = true;

/**
 * OpenAI publishes no endpoint for enumerating voices, so this is the
 * documented built-in set from docs/openai-tts-spec.md. Used when the server
 * does not implement Kokoro's non-standard GET /v1/audio/voices.
 */
const FALLBACK_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "onyx",
  "nova",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) }));

function headers(settings, extra = {}) {
  const result = { ...extra };
  if (settings.directApiKey) {
    result.Authorization = `Bearer ${settings.directApiKey}`;
  }
  return result;
}

function toVoice(entry) {
  if (typeof entry === "string") return { id: entry, name: entry };
  const id = entry?.id ?? "";
  return { id, name: entry?.name || id };
}

async function describeError(response) {
  let detail = `HTTP ${response.status}`;
  try {
    const body = await response.json();
    if (body?.error?.message) detail = body.error.message;
    else if (body?.detail) detail = String(body.detail);
  } catch {
    // Body was not JSON; the status code is the best we have.
  }
  return detail;
}

/** Cap on voice-list and health probes so the popup never waits on a stalled server. */
const PROBE_TIMEOUT_MS = 5000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

export const openaiAdapter = {
  id: "openai",
  maxInputChars: MAX_INPUT_CHARS,

  /**
   * List voices via Kokoro's GET /v1/audio/voices, falling back to the
   * documented OpenAI voice set. /v1/models is deliberately not consulted:
   * on real OpenAI it returns model names, not voices.
   */
  async listVoices(settings) {
    try {
      const response = await fetch(`${settings.directUrl}/v1/audio/voices`, {
        headers: headers(settings),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (response.ok) {
        const data = await response.json();
        const raw = Array.isArray(data) ? data : data?.voices || [];
        const voices = raw.map(toVoice).filter((v) => v.id);
        if (voices.length) return voices;
      }
    } catch {
      // Server does not implement the endpoint, or is unreachable.
    }
    return FALLBACK_VOICES;
  },

  async checkHealth(settings) {
    let timedOut = false;
    for (const path of ["/health", "/v1/models"]) {
      try {
        const response = await fetch(`${settings.directUrl}${path}`, {
          headers: headers(settings),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (response.status === 401 || response.status === 403) {
          return { ok: false, detail: "Invalid or missing API key" };
        }
        if (response.ok) return { ok: true, detail: `Reachable (${path})` };
      } catch (err) {
        if (err.name === "TimeoutError") timedOut = true;
      }
    }
    if (/\/v1$/.test(settings.directUrl)) {
      return { ok: false, detail: "Endpoint URL should not end in /v1" };
    }
    if (timedOut) return { ok: false, detail: "Health check timed out. The server may be busy." };
    return { ok: false, detail: "TTS server unreachable or not responding on /health or /v1/models" };
  },

  async testVoice(voice, settings, signal) {
    const url = `${settings.directUrl}/v1/audio/speech`;
    const body = JSON.stringify({
      model: settings.directModel || "kokoro",
      input: "Hello, this is a test of your voice.",
      voice,
      response_format: "mp3",
    });

    const response = await fetch(url, {
      method: "POST",
      headers: headers(settings, { "Content-Type": "application/json" }),
      body,
      signal,
    });

    if (!response.ok) {
      throw new Error(await describeError(response));
    }

    return response.blob();
  },

  async *synthesize({ text, voice: requestedVoice, settings, signal, onProgress }) {
    const voice = requestedVoice || (await this.listVoices(settings))[0].id;
    const model = settings.directModel || "kokoro";
    const chunks = model === "kokoro" ? kokoroChunks(text) : chunkText(text, MAX_INPUT_CHARS);
    const total = chunks.length;
    onProgress({ chunksCompleted: 0, chunksTotal: total, progress: 0 });

    for (let index = 0; index < total; index++) {
      const hash = await sha256Hex(chunks[index]);
      const cached = chunkCache.get(voice, hash);
      let audio;
      let cues;
      if (cached) {
        ({ blob: audio, cues } = cached);
      } else {
        const result = await requestChunk(chunks[index], voice, settings, signal);
        audio = result.audio;
        cues = cuesForChunk(
          chunks[index],
          result.timestamps ? result.duration : await measureDuration(audio),
          result.timestamps,
        );
        chunkCache.set(voice, hash, audio, cues);
      }
      onProgress({
        chunksCompleted: index + 1,
        chunksTotal: total,
        progress: (index + 1) / total,
        fromCache: Boolean(cached),
      });
      yield { audio, index, total, cues };
    }
  },
};

/**
 * Synthesize one chunk, preferring Kokoro's /dev/captioned_speech so the cues
 * get real per-word timings. Returns the audio plus timestamps and a duration
 * derived from them, or timestamps: null when the server has no such endpoint.
 */
async function requestChunk(input, voice, settings, signal) {
  if (captionsSupported) {
    try {
      const captioned = await requestCaptioned(input, voice, settings, signal);
      if (captioned) return captioned;
    } catch (err) {
      if (err.name === "AbortError") throw err;
      // Any other captions failure (network error, 5xx, ...) falls through to
      // the plain speech endpoint rather than failing the whole read.
    }
  }
  const audio = await requestSpeech(input, voice, settings, signal);
  return { audio, timestamps: null, duration: 0 };
}

async function requestCaptioned(input, voice, settings, signal) {
  const response = await fetch(`${settings.directUrl}/dev/captioned_speech`, {
    method: "POST",
    headers: headers(settings, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      model: settings.directModel || "kokoro",
      input,
      voice,
      response_format: "mp3",
      stream: false,
      return_timestamps: true,
    }),
    signal,
  });

  if (response.status === 404) {
    captionsSupported = false;
    return null;
  }
  if (!response.ok) throw new Error(await describeError(response));

  const data = await response.json();
  const timestamps = (data.timestamps || []).map((item) => ({
    word: item.word,
    start: item.start_time,
    end: item.end_time,
  }));
  const audio = base64ToBlob(data.audio);
  if (!timestamps.length) return { audio, timestamps: null, duration: 0 };

  return {
    audio,
    timestamps,
    duration: timestamps[timestamps.length - 1].end,
  };
}

function base64ToBlob(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: "audio/mpeg" });
}

async function requestSpeech(input, voice, settings, signal) {
  const url = `${settings.directUrl}/v1/audio/speech`;
  const body = JSON.stringify({
    model: settings.directModel || "kokoro",
    input,
    voice,
    response_format: "mp3",
  });

  let lastError = "unknown error";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: headers(settings, { "Content-Type": "application/json" }),
        body,
        signal,
      });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      lastError = err.message;
      if (attempt < MAX_ATTEMPTS - 1) await sleep(2 ** attempt * 1000, signal);
      continue;
    }

    if (response.ok) return await response.blob();

    lastError = await describeError(response);
    if (!RETRYABLE_STATUSES.has(response.status)) {
      throw new Error(lastError);
    }
    if (attempt < MAX_ATTEMPTS - 1) {
      await sleep(retryDelayMs(response, attempt), signal);
    }
  }
  throw new Error(`TTS request failed after ${MAX_ATTEMPTS} attempts: ${lastError}`);
}

/** 4xx other than 429 is a permanent failure (bad model/voice/request) — retrying wastes time. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function retryDelayMs(response, attempt) {
  const retryAfter = response.headers?.get?.("Retry-After");
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds)) return seconds * 1000;
  }
  return 2 ** attempt * 1000;
}
