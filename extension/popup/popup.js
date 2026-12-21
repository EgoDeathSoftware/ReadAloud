"use strict";

const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const voiceSelect = document.getElementById("voice-select");
const highlightToggle = document.getElementById("highlight-toggle");
const speedRange = document.getElementById("speed-range");
const speedValue = document.getElementById("speed-value");
const btnSelection = document.getElementById("btn-selection");
const btnFromHere = document.getElementById("btn-from-here");
const btnPage = document.getElementById("btn-page");
const btnPause = document.getElementById("btn-pause");
const btnStop = document.getElementById("btn-stop");
const btnRewind = document.getElementById("btn-rewind");
const btnForward = document.getElementById("btn-forward");
const transportSection = document.getElementById("transport-section");
const readingSection = document.getElementById("reading-section");
const readingTitle = document.getElementById("reading-title");
const btnShowTab = document.getElementById("btn-show-tab");
const SKIP_SECONDS = 15;
const progressSection = document.getElementById("progress-section");
const progressFill = document.getElementById("progress-fill");
const progressText = document.getElementById("progress-text");
const errorSection = document.getElementById("error-section");
const errorText = document.getElementById("error-text");
const serverDot = document.getElementById("server-dot");
const serverText = document.getElementById("server-text");
const btnSettings = document.getElementById("btn-settings");

let currentState = null;

function getVoice() {
  return voiceSelect.value || undefined;
}

function getSpeed() {
  return parseFloat(speedRange.value) || 1.0;
}

function renderState(s) {
  const phaseLabels = {
    idle: "Idle",
    extracting: "Extracting text...",
    generating: "Generating audio...",
    polling: "Processing...",
    playing: "Playing",
    paused: "Paused",
    error: "Error",
  };

  renderServer(s);
  currentState = s;
  statusText.textContent = phaseLabels[s.phase] || s.phase;

  const dot = ["idle", "playing", "error"].includes(s.phase) ? s.phase : "active";
  statusDot.className = `dot dot-${dot}`;

  const isActive = !["idle", "error"].includes(s.phase);
  btnSelection.disabled = isActive;
  btnFromHere.disabled = isActive;
  btnPage.disabled = isActive;
  readingSection.classList.toggle("hidden", !s.tab);
  readingTitle.textContent = s.tab ? s.tab.title || "Untitled tab" : "";
  readingTitle.title = readingTitle.textContent;
  renderTransport(s.phase);
  renderProgress(s);

  if (s.phase === "error" && s.error) {
    errorSection.classList.remove("hidden");
    errorText.textContent = s.error;
  } else {
    errorSection.classList.add("hidden");
  }
}

function renderTransport(phase) {
  const generating = phase === "generating";
  transportSection.classList.toggle("hidden", !["generating", "playing", "paused"].includes(phase));
  btnPause.disabled = generating;
  btnRewind.disabled = generating;
  btnForward.disabled = generating;
  btnPause.textContent = phase === "paused" ? "▶" : "❚❚";
  btnPause.title = phase === "paused" ? "Resume" : "Pause";
  btnPause.setAttribute("aria-label", btnPause.title);
}

function renderProgress(s) {
  const showProgress = s.chunksTotal > 1 &&
    ["generating", "polling", "playing", "paused"].includes(s.phase);
  if (showProgress) {
    progressSection.classList.remove("hidden");
    const pct = Math.round(s.progress * 100);
    progressFill.style.width = pct + "%";
    progressText.textContent = s.chunksCompleted === 0
      ? `Preparing chunk 1 of ${s.chunksTotal}`
      : `${s.chunksCompleted} of ${s.chunksTotal} chunks ready (${pct}%)`;
  } else {
    progressSection.classList.add("hidden");
  }
}

async function loadVoices() {
  try {
    const voices = await browser.runtime.sendMessage({ type: "getVoices" });
    if (voices && !voices.error && Array.isArray(voices)) {
      voiceSelect.innerHTML = "";
      const defaultOpt = document.createElement("option");
      defaultOpt.value = "";
      defaultOpt.textContent = "Default";
      voiceSelect.appendChild(defaultOpt);
      for (const v of voices) {
        const opt = document.createElement("option");
        opt.value = v.id;
        opt.textContent = v.name || v.id;
        voiceSelect.appendChild(opt);
      }
      const saved = await browser.storage.local.get("defaultVoice");
      if (voices.some((v) => v.id === saved.defaultVoice)) {
        voiceSelect.value = saved.defaultVoice;
      }
    }
  } catch (_) {
    // Voices will be empty; user can configure in options
  }
}

async function loadSpeed() {
  const saved = await browser.storage.local.get("defaultSpeed");
  if (saved.defaultSpeed) {
    speedRange.value = saved.defaultSpeed;
    speedValue.textContent = parseFloat(saved.defaultSpeed).toFixed(1);
  }
}

async function loadHighlight() {
  const saved = await browser.storage.local.get(["highlightEnabled", "ttsTarget"]);
  highlightToggle.checked = saved.highlightEnabled !== false;

  const direct = saved.ttsTarget === "direct";
  document.getElementById("highlight-note").classList.toggle("hidden", !direct);
}

function showServer(dot, text) {
  serverDot.className = `dot dot-${dot}`;
  serverText.textContent = text;
}

// A busy Kokoro can defer health requests until synthesis finishes. Use
// the read itself as evidence and ignore any earlier probe still in flight.
let probeId = 0;
function renderServer(s) {
  if (s.phase === "idle") {
    if (currentState?.phase !== "idle" && !currentState?.serverResponded) checkServer();
    return;
  }
  if (s.phase === "error") return checkServer();
  probeId++;
  if (s.serverResponded) showServer("connected", "Server connected");
  else if (s.chunksCompleted > 0) showServer("unknown", "Using cached audio");
  else showServer("active", "Waiting for audio…");
}

async function checkServer() {
  const id = ++probeId;
  showServer("unknown", "Checking server…");
  try {
    const { ttsTarget } = await browser.storage.local.get("ttsTarget");
    if (id !== probeId) return;
    const name = ttsTarget === "direct" ? "OpenAI-compatible endpoint" : "ReadAloud backend";
    const result = await browser.runtime.sendMessage({ type: "healthCheck" });
    if (id !== probeId) return;
    if (result?.status === "healthy") showServer("connected", `${name} connected`);
    else showServer("disconnected", result?.detail || `${name} unreachable`);
  } catch (err) {
    if (id === probeId) showServer("unknown", `Health check failed. ${err.message}`);
  }
}

speedRange.addEventListener("input", () => {
  const speed = parseFloat(speedRange.value);
  speedValue.textContent = speed.toFixed(1);
  browser.runtime.sendMessage({ type: "setSpeed", speed });
});

speedRange.addEventListener("change", () => {
  browser.storage.local.set({ defaultSpeed: parseFloat(speedRange.value) });
});

highlightToggle.addEventListener("change", () => {
  browser.storage.local.set({ highlightEnabled: highlightToggle.checked });
});

voiceSelect.addEventListener("change", () => {
  browser.storage.local.set({ defaultVoice: voiceSelect.value });
});

btnSelection.addEventListener("click", () => {
  browser.runtime.sendMessage({
    type: "readSelection",
    voice: getVoice(),
    speed: getSpeed(),
  });
});

btnFromHere.addEventListener("click", () => {
  browser.runtime.sendMessage({
    type: "readFromHere",
    voice: getVoice(),
    speed: getSpeed(),
  });
});

btnPage.addEventListener("click", () => {
  browser.runtime.sendMessage({
    type: "readPage",
    voice: getVoice(),
    speed: getSpeed(),
  });
});

btnPause.addEventListener("click", () => {
  browser.runtime.sendMessage({ type: currentState?.phase === "paused" ? "resume" : "pause" });
});

btnShowTab.addEventListener("click", () => {
  browser.runtime.sendMessage({ type: "showReadingTab" });
});

btnStop.addEventListener("click", () => {
  browser.runtime.sendMessage({ type: "stop" });
});

btnRewind.addEventListener("click", () => {
  browser.runtime.sendMessage({ type: "skip", seconds: -SKIP_SECONDS });
});

btnForward.addEventListener("click", () => {
  browser.runtime.sendMessage({ type: "skip", seconds: SKIP_SECONDS });
});

btnSettings.addEventListener("click", () => {
  browser.runtime.openOptionsPage();
});

browser.runtime.onMessage.addListener((message) => {
  if (message.type === "stateUpdate") {
    renderState(message.state);
  }
});

// Playback state first: the voice list and server check go over the network
// and must not hold back the transport controls for a read already playing.
browser.runtime.sendMessage({ type: "getState" }).then((state) => {
  if (!currentState) renderState(state);
});
loadVoices();
loadSpeed();
loadHighlight();
