import { beforeEach, describe, expect, it, vi } from "vitest";

import { chunkCache } from "/lib/chunk-cache.js";

vi.mock("/lib/audio-duration.js", () => ({ measureDuration: async () => 2 }));

const settings = {
  directUrl: "http://localhost:9880",
  directApiKey: "",
  directModel: "kokoro",
};

const directSettings = { directUrl: "http://localhost:9880", directModel: "kokoro" };

function captionedResponse(timestamps) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ audio: btoa("audio"), timestamps }),
  };
}

function notFoundResponse() {
  return { ok: false, status: 404, json: async () => ({}) };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function blobResponse(bytes) {
  return { ok: true, status: 200, blob: async () => new Blob([bytes], { type: "audio/mpeg" }) };
}

function errorResponse(body, status, headers = {}) {
  return {
    ok: false,
    status,
    headers: { get: (name) => headers[name] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Routes `/dev/captioned_speech` to a 404 so tests can focus on the `/v1/audio/speech` path. */
function speechOnlyFetch(handler) {
  return vi.fn(async (url, options) => {
    if (url.includes("/dev/captioned_speech")) return notFoundResponse();
    return handler(url, options);
  });
}

async function collect(generator) {
  const out = [];
  for await (const item of generator) out.push(item);
  return out;
}

function synth(openaiAdapter, overrides = {}) {
  return openaiAdapter.synthesize({
    text: "Hello.",
    voice: "af_heart",
    settings,
    signal: new AbortController().signal,
    onProgress: () => {},
    ...overrides,
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  chunkCache.clear();
});

describe("listVoices", () => {
  it("reads Kokoro's {voices: [{id}]} shape", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ voices: [{ id: "af_heart", name: "Heart" }, { id: "am_adam" }] }),
    );
    await expect(openaiAdapter.listVoices(settings)).resolves.toEqual([
      { id: "af_heart", name: "Heart" },
      { id: "am_adam", name: "am_adam" },
    ]);
  });

  it("reads a bare array of voice id strings", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async () => jsonResponse(["af_heart", "am_adam"]));
    await expect(openaiAdapter.listVoices(settings)).resolves.toEqual([
      { id: "af_heart", name: "af_heart" },
      { id: "am_adam", name: "am_adam" },
    ]);
  });

  it("falls back to the built-in OpenAI voices when the endpoint 404s", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async () => jsonResponse({ detail: "Not Found" }, 404));
    const voices = await openaiAdapter.listVoices(settings);
    expect(voices.map((v) => v.id)).toContain("alloy");
    expect(voices.map((v) => v.id)).toContain("nova");
  });

  it("falls back when the network throws", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("NetworkError");
    });
    await expect(openaiAdapter.listVoices(settings)).resolves.not.toHaveLength(0);
  });
});

describe("synthesize", () => {
  it("starts Kokoro with a short request and preserves every word and cue", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const text = Array.from({ length: 100 }, (_, i) =>
      `Sentence ${i} has a few words to read aloud.`,
    ).join("  \n");
    const inputs = [];
    globalThis.fetch = vi.fn(async (_, options) => {
      inputs.push(JSON.parse(options.body).input);
      return captionedResponse([]);
    });

    const stream = synth(openaiAdapter, { text });
    const first = (await stream.next()).value;
    expect(inputs).toHaveLength(1);
    expect(inputs[0].length).toBeLessThanOrEqual(350);
    expect(inputs[0].endsWith(".")).toBe(true);

    const items = [first, ...(await collect(stream))];
    expect(inputs[1].length).toBeLessThanOrEqual(500);
    expect(inputs.some((input) => input.length > 700)).toBe(true);
    expect(inputs.every((input) => input.length <= 900)).toBe(true);
    expect(first.total).toBe(items.length);
    expect(inputs.join(" ").split(/\s+/)).toEqual(text.split(/\s+/));
    expect(items.flatMap((item) => item.cues.map((cue) => cue.text))).toEqual(text.split(/\s+/));
  });

  it("keeps the existing request size for other direct models", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = speechOnlyFetch(async () => blobResponse("audio"));
    const stream = synth(openaiAdapter, {
      text: "Words to read. ".repeat(200),
      settings: { ...settings, directModel: "tts-1" },
    });
    expect(await collect(stream)).toHaveLength(1);
  });

  it("keeps words intact after a short heading and across long sentences", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const text = "Title\n\n" + Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const inputs = [];
    globalThis.fetch = speechOnlyFetch(async (_, options) => {
      inputs.push(JSON.parse(options.body).input);
      return blobResponse("audio");
    });
    await collect(synth(openaiAdapter, { text }));
    expect(inputs[0].length).toBeGreaterThan(300);
    expect(inputs[0].length).toBeLessThanOrEqual(320);
    expect(inputs.join(" ")).toBe(text);
  });

  it("does not re-request a chunk already in the cache", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let calls = 0;
    globalThis.fetch = speechOnlyFetch(async () => {
      calls += 1;
      return blobResponse("audio");
    });

    const progress = [];
    const onProgress = (update) => progress.push(update);
    await collect(synth(openaiAdapter, { onProgress }));
    expect(calls).toBe(1);
    expect(progress.at(-1).fromCache).toBe(false);

    await collect(synth(openaiAdapter, { onProgress }));
    expect(calls).toBe(1);
    expect(progress.at(-1).fromCache).toBe(true);
  });

  it("caches per voice, so a different voice still requests", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let calls = 0;
    globalThis.fetch = speechOnlyFetch(async () => {
      calls += 1;
      return blobResponse("audio");
    });

    await collect(synth(openaiAdapter, { voice: "af_heart" }));
    await collect(synth(openaiAdapter, { voice: "am_adam" }));
    expect(calls).toBe(2);
  });

  it("posts one request per chunk and yields a blob each", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const calls = [];
    globalThis.fetch = speechOnlyFetch(async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return blobResponse("audio");
    });

    const progress = [];
    const results = await collect(
      synth(openaiAdapter, {
        text: "A".repeat(5000) + "\n\n" + "B".repeat(100),
        onProgress: (p) => progress.push(p),
      }),
    );

    expect(results.length).toBeGreaterThan(1);
    expect(results[0].audio).toBeInstanceOf(Blob);
    expect(results[0].total).toBe(results.length);
    expect(calls[0].url).toBe("http://localhost:9880/v1/audio/speech");
    expect(calls[0].body).toMatchObject({
      model: "kokoro",
      voice: "af_heart",
      response_format: "mp3",
    });
    expect(progress.at(-1)).toMatchObject({ progress: 1 });
  });

  describe("checkHealth", () => {
    it("distinguishes timed out probes from connection failures", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = vi.fn().mockRejectedValue(new DOMException("Slow", "TimeoutError"));
      const result = await openaiAdapter.checkHealth(settings);
      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(/timed out/i);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    function healthFetch(statuses) {
      return vi.fn(async (url) => {
        const path = url.replace(settings.directUrl, "");
        return { ok: statuses[path] < 400, status: statuses[path] };
      });
    }

    it("rejects a bad key even though /health is a 404", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = healthFetch({ "/health": 404, "/v1/models": 401 });

      const result = await openaiAdapter.checkHealth(settings);

      expect(result).toEqual({ ok: false, detail: "Invalid or missing API key" });
    });

    it("accepts a valid key via /v1/models", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = healthFetch({ "/health": 404, "/v1/models": 200 });

      const result = await openaiAdapter.checkHealth(settings);

      expect(result).toEqual({ ok: true, detail: "Reachable (/v1/models)" });
    });

    it("fails when both probes 404", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = healthFetch({ "/health": 404, "/v1/models": 404 });

      const result = await openaiAdapter.checkHealth(settings);

      expect(result.ok).toBe(false);
    });

    it("flags an endpoint URL that ends in /v1", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = vi.fn(async () => ({ ok: false, status: 404 }));

      const result = await openaiAdapter.checkHealth({
        ...settings,
        directUrl: "https://api.openai.com/v1",
      });

      expect(result).toEqual({ ok: false, detail: "Endpoint URL should not end in /v1" });
    });

    it("fails on 5xx from both probes", async () => {
      const { openaiAdapter } = await import("./openai.js");
      globalThis.fetch = healthFetch({ "/health": 500, "/v1/models": 502 });

      const result = await openaiAdapter.checkHealth(settings);

      expect(result.ok).toBe(false);
    });
  });

  it("falls back to the first listed voice when none is chosen", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const bodies = [];
    globalThis.fetch = speechOnlyFetch(async (url, options) => {
      if (url.endsWith("/v1/audio/voices")) return notFoundResponse();
      bodies.push(JSON.parse(options.body));
      return blobResponse("audio");
    });

    await collect(synth(openaiAdapter, { voice: "" }));

    expect(bodies[0].voice).toBe("alloy");
  });

  it("omits the Authorization header when no key is set", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let seen = null;
    globalThis.fetch = speechOnlyFetch(async (_url, options) => {
      seen = options.headers;
      return blobResponse("audio");
    });
    await collect(synth(openaiAdapter));
    expect(seen.Authorization).toBeUndefined();
  });

  it("sends a bearer token when a key is set", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let seen = null;
    globalThis.fetch = speechOnlyFetch(async (_url, options) => {
      seen = options.headers;
      return blobResponse("audio");
    });
    await collect(
      synth(openaiAdapter, { settings: { ...settings, directApiKey: "sk-abc" }, voice: "alloy" }),
    );
    expect(seen.Authorization).toBe("Bearer sk-abc");
  });

  it("retries a failed chunk then succeeds", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let attempts = 0;
    globalThis.fetch = speechOnlyFetch(async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("NetworkError");
      return blobResponse("audio");
    });
    const results = await collect(synth(openaiAdapter));
    expect(attempts).toBe(2);
    expect(results).toHaveLength(1);
  });

  it("surfaces the OpenAI error message after exhausting retries", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ error: { message: "Invalid voice: bogus" } }, 400),
    );
    await expect(collect(synth(openaiAdapter, { voice: "bogus" }))).rejects.toThrow(
      /Invalid voice: bogus/,
    );
  });

  it("does not retry a 400 (permanent failure)", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let attempts = 0;
    globalThis.fetch = speechOnlyFetch(async () => {
      attempts += 1;
      return errorResponse({ error: { message: "Invalid voice: bogus" } }, 400);
    });
    await expect(collect(synth(openaiAdapter, { voice: "bogus" }))).rejects.toThrow(
      /Invalid voice: bogus/,
    );
    expect(attempts).toBe(1);
  });

  it("retries a 429 honoring the Retry-After header", async () => {
    const { openaiAdapter } = await import("./openai.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let attempts = 0;
      globalThis.fetch = speechOnlyFetch(async () => {
        attempts += 1;
        if (attempts === 1) {
          return errorResponse(
            { error: { message: "rate limited" } },
            429,
            { "Retry-After": "7" },
          );
        }
        return blobResponse("audio");
      });
      const sleepSpy = vi.spyOn(globalThis, "setTimeout");
      const resultsPromise = collect(synth(openaiAdapter));
      // synthesize() now hashes the chunk (a real, setImmediate-backed async
      // op) before its first fetch attempt. Let that settle on the real event
      // loop before advancing fake time, or the retry's setTimeout call never
      // gets scheduled in time for advanceTimersByTimeAsync to see it.
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(7000);
      const results = await resultsPromise;
      expect(attempts).toBe(2);
      expect(results).toHaveLength(1);
      expect(sleepSpy).toHaveBeenCalledWith(expect.any(Function), 7000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts without retrying when the signal fires", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async () => {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    });
    await expect(collect(synth(openaiAdapter, { signal: controller.signal }))).rejects.toThrow(
      /Aborted/,
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("uses captioned speech timestamps for cues", async () => {
    const { openaiAdapter } = await import("./openai.js");
    globalThis.fetch = vi.fn(async (url) => {
      expect(url).toContain("/dev/captioned_speech");
      return captionedResponse([
        { word: "Hello", start_time: 0, end_time: 0.5 },
        { word: "there", start_time: 0.5, end_time: 1 },
      ]);
    });

    const items = await collect(
      openaiAdapter.synthesize({
        text: "Hello there",
        voice: "af_heart",
        settings: directSettings,
        signal: new AbortController().signal,
        onProgress: () => {},
      }),
    );

    expect(items[0].cues.map((c) => c.text)).toEqual(["Hello", "there"]);
    expect(items[0].cues[0].start).toBe(0);
  });

  it("falls back to /v1/audio/speech when captioned speech is not implemented", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const seen = [];
    globalThis.fetch = vi.fn(async (url) => {
      seen.push(url);
      if (url.includes("/dev/captioned_speech")) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, blob: async () => new Blob(["audio"], { type: "audio/mpeg" }) };
    });

    const items = await collect(
      openaiAdapter.synthesize({
        text: "Hello there",
        voice: "af_heart",
        settings: directSettings,
        signal: new AbortController().signal,
        onProgress: () => {},
      }),
    );

    expect(seen.some((url) => url.includes("/dev/captioned_speech"))).toBe(true);
    expect(seen.some((url) => url.includes("/v1/audio/speech"))).toBe(true);
    expect(items[0].cues.map((c) => c.text)).toEqual(["Hello", "there"]);
  });

  it("falls back to /v1/audio/speech when captioned speech errors with a 500", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const seen = [];
    globalThis.fetch = vi.fn(async (url) => {
      seen.push(url);
      if (url.includes("/dev/captioned_speech")) {
        return errorResponse({ error: { message: "boom" } }, 500);
      }
      return blobResponse("audio");
    });

    const items = await collect(synth(openaiAdapter, { settings: directSettings }));

    expect(seen.some((url) => url.includes("/dev/captioned_speech"))).toBe(true);
    expect(seen.some((url) => url.includes("/v1/audio/speech"))).toBe(true);
    expect(items).toHaveLength(1);
  });

  it("falls back to /v1/audio/speech when captioned speech throws a network error", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const seen = [];
    globalThis.fetch = vi.fn(async (url) => {
      seen.push(url);
      if (url.includes("/dev/captioned_speech")) throw new TypeError("NetworkError");
      return blobResponse("audio");
    });

    const items = await collect(synth(openaiAdapter, { settings: directSettings }));

    expect(seen.some((url) => url.includes("/dev/captioned_speech"))).toBe(true);
    expect(seen.some((url) => url.includes("/v1/audio/speech"))).toBe(true);
    expect(items).toHaveLength(1);
  });

  it("still aborts when the captioned speech request is aborted mid-flight", async () => {
    const { openaiAdapter } = await import("./openai.js");
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async (url) => {
      if (url.includes("/dev/captioned_speech")) {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      }
      return blobResponse("audio");
    });

    await expect(
      collect(
        synth(openaiAdapter, { settings: directSettings, signal: controller.signal }),
      ),
    ).rejects.toThrow(/Aborted/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the fetched audio when captioned speech returns empty timestamps, without a second request", async () => {
    const { openaiAdapter } = await import("./openai.js");
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      return captionedResponse([]);
    });

    const items = await collect(synth(openaiAdapter, { settings: directSettings }));

    expect(calls).toBe(1);
    const buffer = await items[0].audio.arrayBuffer();
    expect(new TextDecoder().decode(buffer)).toBe("audio");
  });
});
