// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadScript } from "/tests/load-script.js";

// Readability needs ~500 characters of article text before it will parse.
const PARAGRAPH =
  "Local text to speech has become practical on ordinary hardware in the last " +
  "year, and the models are now small enough to run beside a browser without " +
  "a dedicated graphics card or a paid API subscription of any kind at all.";

function pageWith(bodyHtml) {
  document.body.innerHTML = bodyHtml;
}

function article(extra = "") {
  return `
    <nav><a href="/">Home</a><a href="/about">About</a></nav>
    <article>
      <p id="p1">${PARAGRAPH}</p>
      <p id="p2">${PARAGRAPH}</p>
      ${extra}
    </article>
    <footer><p>Copyright notice that is not part of the article body.</p></footer>
  `;
}

beforeEach(() => {
  globalThis.browser = { runtime: { onMessage: { addListener: vi.fn() } } };
  delete window.__readaloud;
  loadScript("Readability.js", ["Readability"]);
  loadScript("content-reader.js");
});

it("marks the reading title and restores the latest page title", async () => {
  const receive = browser.runtime.onMessage.addListener.mock.calls[0][0];
  document.title = "Article";
  receive({ type: "readaloudTitle", playing: true });
  receive({ type: "readaloudTitle", playing: true });
  expect(document.title).toBe("🔊 Article");

  document.title = "Updated article";
  await Promise.resolve();
  expect(document.title).toBe("🔊 Updated article");

  receive({ type: "readaloudTitle", playing: false });
  expect(document.title).toBe("Updated article");
});

describe("buildIndex", () => {
  it("returns the article text and a word per index entry", () => {
    pageWith(article());

    const result = window.__readaloud.buildIndex();

    expect(result.text).toContain("Local text to speech");
    expect(result.wordCount).toBe(result.text.split(/\s+/).filter(Boolean).length);
  });

  it("separates paragraphs with a blank line", () => {
    pageWith(article());

    const { text } = window.__readaloud.buildIndex();

    expect(text).toContain("at all.\n\nLocal text");
  });

  it("reads plain text around inline formatting in div paragraphs", () => {
    pageWith(`
      <article>
        <div>Start with <strong>bold words</strong> then follow <a href="/story">this link</a>
          to the end.</div>
        <div>${PARAGRAPH}</div>
        <div><p>Closing paragraph.</p></div>
      </article>
      <footer>Outside the article.</footer>
    `);

    const { text } = window.__readaloud.buildIndex();

    expect(text.split("\n\n")).toEqual([
      "Start with bold words then follow this link to the end.",
      PARAGRAPH,
      "Closing paragraph.",
    ]);
    const firstTextNode = document.querySelector("article div").firstChild;
    expect(window.__readaloud.words[0].node).toBe(firstTextNode);
  });

  it("excludes navigation and footer text Readability dropped", () => {
    pageWith(article());

    const { text } = window.__readaloud.buildIndex();

    expect(text).not.toContain("Copyright notice");
    expect(text).not.toContain("Home");
  });

  it("leaves no stamp attributes on the page", () => {
    pageWith(article());

    window.__readaloud.buildIndex();

    expect(document.querySelectorAll("[data-ra-id]")).toHaveLength(0);
  });

  it("maps each word to a range over the live text node", () => {
    pageWith(article());

    window.__readaloud.buildIndex();
    const first = window.__readaloud.words[0];

    expect(first.text).toBe("Local");
    expect(first.node.parentElement.id).toBe("p1");
    expect(first.node.data.slice(first.start, first.end)).toBe("Local");
  });

  it("is idempotent under repeated injection", () => {
    pageWith(article());
    window.__readaloud.buildIndex();
    const before = window.__readaloud.words.length;

    loadScript("content-reader.js");

    expect(window.__readaloud.words.length).toBe(before);
  });

  it("returns a no-article error when nothing can be extracted", () => {
    // A short paragraph still yields content (Readability only returns null
    // when extraction finds no text at all, not merely under its char
    // threshold), so this fixture must have no extractable text.
    pageWith("");

    expect(window.__readaloud.buildIndex()).toEqual({ error: "no-article" });
  });

  it("truncates at a word boundary when the article exceeds 50,000 characters", () => {
    const word = "abcdefghij";
    const bigParagraph = Array.from({ length: 6000 }, () => word).join(" ");
    pageWith(article(`<p id="p3">${bigParagraph}</p>`));

    const { text } = window.__readaloud.buildIndex();

    expect(text.length).toBeLessThanOrEqual(50_000);
    const lastToken = text.trim().split(/\s+/).pop();
    expect(lastToken).toBe(word);
  });
});

describe("buildIndex with content split by an ad interlude", () => {
  // Mirrors real-world layouts (e.g. Ars Technica) where the article body is
  // split across two ".post-content" containers separated by an ad block and
  // a layout wrapper -- not direct DOM siblings, so Readability's own
  // sibling-merge never considers the second one and drops it outright.
  function splitArticle() {
    return `
      <nav><a href="/">Home</a><a href="/about">About</a></nav>
      <div class="post-content">
        <p id="p1">${PARAGRAPH}</p>
        <p id="p2">${PARAGRAPH}</p>
      </div>
      <div class="ad-interlude">Advertisement</div>
      <div class="grid-wrapper">
        <div class="grid-col-main">
          <div class="post-content">
            <p id="p3">${PARAGRAPH}</p>
          </div>
        </div>
      </div>
      <footer><p>Copyright notice that is not part of the article body.</p></footer>
    `;
  }

  it("recovers the second container's text", () => {
    pageWith(splitArticle());

    const { text } = window.__readaloud.buildIndex();

    expect(text).toContain("Local text to speech");
    const occurrences = text.split("Local text to speech").length - 1;
    expect(occurrences).toBe(3);
  });

  it("indexes the recovered container's words against the live DOM", () => {
    pageWith(splitArticle());

    window.__readaloud.buildIndex();
    const recovered = window.__readaloud.words.find((word) => word.node.parentElement.id === "p3");

    expect(recovered).toBeDefined();
  });

  it("does not recover a short, link-heavy block sharing the same class", () => {
    pageWith(`
      <div class="post-content">
        <p id="p1">${PARAGRAPH}</p>
        <p id="p2">${PARAGRAPH}</p>
      </div>
      <div class="ad-interlude">Advertisement</div>
      <div class="grid-wrapper">
        <div class="grid-col-main">
          <div class="post-content"><a href="/1">Related</a> <a href="/2">Stories</a></div>
        </div>
      </div>
    `);

    const { text } = window.__readaloud.buildIndex();

    expect(text).not.toContain("Related");
  });
});

describe("buildIndex from a selection", () => {
  it("starts at the first word the selection touches", () => {
    pageWith(article());
    window.__readaloud.buildIndex();
    const target = window.__readaloud.words.find((word) => word.node.parentElement.id === "p2");

    const range = document.createRange();
    range.setStart(target.node, target.start);
    range.setEnd(target.node, target.end);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    const result = window.__readaloud.buildIndex({ scope: "fromSelection" });

    expect(result.text.startsWith("Local text to speech")).toBe(true);
    expect(result.startWordIndex).toBeGreaterThan(0);
    expect(result.wordCount).toBe(window.__readaloud.words.length - result.startWordIndex);
  });

  it("limits the text and word count to the selected words for scope selection", () => {
    pageWith(article());
    window.__readaloud.buildIndex();
    const words = window.__readaloud.words;
    const first = words.findIndex((word) => word.node.parentElement.id === "p2");
    const last = first + 2;

    const range = document.createRange();
    range.setStart(words[first].node, words[first].start);
    range.setEnd(words[last].node, words[last].end);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    const result = window.__readaloud.buildIndex({ scope: "selection" });

    expect(result.startWordIndex).toBe(first);
    expect(result.wordCount).toBe(3);
    expect(result.text.split(/\s+/)).toEqual(words.slice(first, last + 1).map((w) => w.text));
  });

  it("returns an outside-article error when the selection sits in content Readability dropped", () => {
    pageWith(article());
    window.__readaloud.buildIndex();

    const footerText = document.querySelector("footer p").firstChild;
    const range = document.createRange();
    range.setStart(footerText, 0);
    range.setEnd(footerText, "Copyright".length);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    expect(window.__readaloud.buildIndex({ scope: "fromSelection" })).toEqual({
      error: "outside-article",
    });
  });
});

function stubHighlightApi() {
  const registry = new Map();
  globalThis.Highlight = class {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  };
  globalThis.CSS = { highlights: registry };
  // jsdom implements neither Range#getBoundingClientRect nor
  // Element#scrollIntoView; report the word as already on-screen so
  // scrollIfNeeded never reaches the unimplemented scrollIntoView call.
  Range.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  return registry;
}

describe("highlighting", () => {
  it("registers a range around the requested word", () => {
    const registry = stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();

    window.__readaloud.highlight(1);

    const highlight = registry.get("readaloud-word");
    expect(highlight.ranges[0].toString()).toBe(window.__readaloud.words[1].text);
  });

  it("injects the highlight stylesheet once", () => {
    stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();

    window.__readaloud.highlight(0);
    window.__readaloud.highlight(1);

    expect(document.querySelectorAll("#readaloud-highlight-style")).toHaveLength(1);
  });

  it("ignores a word whose node has been removed from the page", () => {
    const registry = stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();
    document.getElementById("p1").remove();

    expect(() => window.__readaloud.highlight(0)).not.toThrow();
    expect(registry.has("readaloud-word")).toBe(false);
  });

  it("ignores an out-of-range index", () => {
    const registry = stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();

    expect(() => window.__readaloud.highlight(99999)).not.toThrow();
    expect(registry.has("readaloud-word")).toBe(false);
  });

  it("clear removes the highlight and the stylesheet", () => {
    const registry = stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();
    window.__readaloud.highlight(0);

    window.__readaloud.clear();

    expect(registry.has("readaloud-word")).toBe(false);
    expect(document.querySelector("#readaloud-highlight-style")).toBeNull();
  });
});

describe("message API", () => {
  it("registers a runtime message listener on injection", () => {
    expect(globalThis.browser.runtime.onMessage.addListener).toHaveBeenCalled();
  });

  it("highlights on a readaloudHighlight message", () => {
    const registry = stubHighlightApi();
    pageWith(article());
    window.__readaloud.buildIndex();
    const listener = globalThis.browser.runtime.onMessage.addListener.mock.calls[0][0];

    listener({ type: "readaloudHighlight", index: 2 });

    expect(registry.get("readaloud-word").ranges[0].toString()).toBe(
      window.__readaloud.words[2].text,
    );
  });
});
