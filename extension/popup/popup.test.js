// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadScript } from "/tests/load-script.js";

const POPUP_HTML = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "popup.html"),
  "utf8",
);

const IDLE = { phase: "idle", progress: 0, chunksCompleted: 0, chunksTotal: 0, error: null };

/**
 * Open the popup against a fake background page. `replies` maps a message
 * type to its response; types without one resolve to undefined.
 */
function openPopup(replies = {}) {
  document.documentElement.innerHTML = POPUP_HTML.replace(/<script[^>]*><\/script>/, "");
  globalThis.browser = {
    runtime: {
      sendMessage: vi.fn(async (message) => {
        const reply = replies[message.type];
        return typeof reply === "function" ? reply(message) : reply;
      }),
      onMessage: { addListener: vi.fn() },
      openOptionsPage: vi.fn(),
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  loadScript("popup/popup.js");
}

const byId = (id) => document.getElementById(id);
const never = () => new Promise(() => {});
const update = (state) => {
  const listener = browser.runtime.onMessage.addListener.mock.calls[0][0];
  listener({ type: "stateUpdate", state });
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("popup", () => {
  it("shows first-chunk progress and allows stop without probing a busy server", async () => {
    const pending = { ...IDLE, phase: "generating", chunksTotal: 4 };
    openPopup({ getState: pending });
    await vi.waitFor(() => expect(byId("progress-text").textContent).toContain("1 of 4"));
    expect(byId("progress-section").classList.contains("hidden")).toBe(false);
    expect(byId("transport-section").classList.contains("hidden")).toBe(false);
    expect(byId("btn-pause").disabled).toBe(true);
    expect(byId("server-text").textContent).toMatch(/waiting/i);
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith({ type: "healthCheck" });
    byId("btn-stop").click();
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: "stop" });
  });

  it("ignores an older failed health check once synthesis succeeds", async () => {
    const probe = Promise.withResolvers();
    openPopup({ getState: IDLE, healthCheck: probe.promise });
    await vi.waitFor(() =>
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: "healthCheck" }),
    );
    update({ ...IDLE, phase: "generating", chunksTotal: 4 });
    update({ ...IDLE, phase: "playing", chunksCompleted: 1, serverResponded: true });
    probe.resolve({ status: "unhealthy" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(byId("server-text").textContent).toMatch(/connected/i);
    expect(byId("btn-pause").disabled).toBe(false);
  });

  it("checks connectivity after cached playback without claiming a live response", async () => {
    openPopup({
      getState: { ...IDLE, phase: "playing", chunksCompleted: 1, serverResponded: false },
      healthCheck: { status: "unhealthy", detail: "Health check timed out" },
    });
    await vi.waitFor(() => expect(byId("server-text").textContent).toMatch(/cached/i));
    update(IDLE);
    await vi.waitFor(() => expect(byId("server-text").textContent).toMatch(/timed out/i));
  });

  it("reports failed checks while idle", async () => {
    openPopup({ getState: IDLE, healthCheck: { status: "unreachable" } });
    await vi.waitFor(() => expect(byId("server-text").textContent).toMatch(/unreachable/i));
  });

  it("sends resume when the read is paused", async () => {
    openPopup({ getState: { ...IDLE, phase: "paused" } });
    await vi.waitFor(() => expect(byId("status-text").textContent).toBe("Paused"));

    byId("btn-pause").click();

    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: "resume" });
  });

  it("sends pause when the read is playing", async () => {
    openPopup({ getState: { ...IDLE, phase: "playing" } });
    await vi.waitFor(() => expect(byId("status-text").textContent).toBe("Playing"));

    byId("btn-pause").click();

    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: "pause" });
  });

  it("shows which tab is being read and switches to it on request", async () => {
    const tab = { id: 7, windowId: 3, title: "An Article" };
    openPopup({ getState: { ...IDLE, phase: "playing", tab } });
    await vi.waitFor(() => expect(byId("reading-title").textContent).toBe("An Article"));
    expect(byId("reading-section").classList.contains("hidden")).toBe(false);

    byId("btn-show-tab").click();

    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: "showReadingTab" });
  });

  it("hides the reading tab line when nothing is being read", async () => {
    openPopup({ getState: { ...IDLE, tab: null } });
    await vi.waitFor(() => expect(byId("status-text").textContent).toBe("Idle"));

    expect(byId("reading-section").classList.contains("hidden")).toBe(true);
  });

  it("shows playback controls while the server check is still pending", async () => {
    openPopup({ getState: { ...IDLE, phase: "playing" }, getVoices: never, healthCheck: never });

    await vi.waitFor(() => expect(byId("status-text").textContent).toBe("Playing"));
    expect(byId("transport-section").classList.contains("hidden")).toBe(false);
  });
});
