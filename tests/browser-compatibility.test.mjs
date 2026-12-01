import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";

// Exercise the real App, React DOM commits and game simulation. Only the GPU,
// audio output and network are stubbed; this is not a Chromebook GPU test.
const directory = fileURLToPath(new URL("../", import.meta.url));
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const bundle = await build({
  stdin: {
    contents: `
      import "./src/main.tsx";
      import { LEVELS, newGame } from "./src/game";
      import { guideFor, newGuideTracker } from "./src/guide";
      import { GuideCard } from "./src/guide-ui";
      import { createRoot } from "react-dom/client";
      import { useState } from "react";
      import { AppErrorBoundary } from "./src/app-error-boundary";
      window.testLevels = LEVELS;
      window.testGuideWarning = (container, language, topic, text) => {
        const game = newGame(1);
        if (topic === "save") game.players[0].foldsLeft = 1;
        else game.players[0].heat = 70;
        const guide = guideFor(game, 0, newGuideTracker());
        guide.warning.text = text;
        createRoot(container).render(<GuideCard g={game} guide={guide} language={language}
          onLearn={(lesson) => { window.testWarningLesson = lesson; }} />);
      };
      window.testInterfaceFailure = (container) => {
        function TranslatedText() {
          const [shown, setShown] = useState(true);
          return <div>{shown && "钥匙"}<button onClick={() => setShown(false)}>拾取</button></div>;
        }
        createRoot(container).render(<AppErrorBoundary><TranslatedText /></AppErrorBoundary>);
      };
    `,
    loader: "tsx",
    resolveDir: directory,
  },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "test-renderer",
      setup(build) {
        build.onResolve({ filter: /^\.\/scene-loader$/ }, () => ({
          path: "scene",
          namespace: "test",
        }));
        build.onLoad({ filter: /.*/, namespace: "test" }, () => ({
          contents: `
        export const warmScene = () => {};
        export const loadScene = async () => ({ PaperScene: class {
          constructor(canvas, options) { window.testSceneContext = options.onContextStatus; window.testQuality = options.quality; }
          setQuality(value) { window.testQuality = value; }
          setWeatherRanges(enabled) { window.testWeatherRanges = enabled; }
          async prepare(game, slot, preview, language, guide, compact, textSize) {
            window.testPreparedTextSize = textSize;
            window.testPreparingGame = game;
            window.testPreparationCount = (window.testPreparationCount || 0) + 1;
            if (window.testDelayPreparation) {
              const permitted = await new Promise((resolve) => { window.testFinishPreparation = resolve; });
              if (permitted === false) return false;
            }
            return !window.testDisposed;
          }
          observeFrame() {}
          render(game, slot, dt, preview, language, guide, compact, textSize) { window.testRenderedTextSize = textSize; window.testGame = game; window.testFrames = (window.testFrames || 0) + 1; }
          dispose() { window.testDisposed = true; }
        }});
      `,
        }));
      },
    },
  ],
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function page({
  language = "zh",
  compact = false,
  touchEvents = true,
  delayPreparation = false,
  weatherRanges,
} = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("error", (...args) =>
    errors.push(args.map(String).join(" ")),
  );
  virtualConsole.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM(html, {
    url: "http://localhost/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole,
  });
  const w = dom.window;
  w.testDelayPreparation = delayPreparation;
  if (!touchEvents) {
    delete w.ontouchstart;
    assert.equal("ontouchstart" in w, false);
  }
  w.addEventListener("error", (e) => errors.push(e.error?.stack || e.message));
  w.structuredClone = structuredClone;
  w.matchMedia = () => ({
    matches: compact,
    addEventListener() {},
    removeEventListener() {},
  });
  w.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  w.scrollTo = () => {};
  w.fetch = async () => ({ ok: false, status: 503 });
  w.testAudioPlays = [];
  w.HTMLMediaElement.prototype.play = async function () {
    w.testAudioPlays.push(this);
  };
  w.HTMLMediaElement.prototype.pause = () => {};
  w.localStorage.setItem("rain-language", JSON.stringify(language));
  if (weatherRanges !== undefined)
    w.localStorage.setItem(
      "rain-weather-ranges",
      JSON.stringify(weatherRanges),
    );
  let now = 0,
    next = 0;
  const frames = new Map();
  w.performance.now = () => now;
  w.requestAnimationFrame = (callback) => {
    frames.set(++next, callback);
    return next;
  };
  w.cancelAnimationFrame = (id) => frames.delete(id);
  const tick = async (count = 10) => {
    for (let i = 0; i < count; i++) {
      now += 1000 / 60;
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(now);
      await settle();
    }
  };
  w.eval(bundle.outputFiles[0].text);
  const mountedBy = Date.now() + 2000;
  while (!w.document.querySelector(".menu button.primary")) {
    if (Date.now() > mountedBy) {
      dom.window.close();
      assert.fail(`Initial menu did not mount: ${errors.join("; ")}`);
    }
    await settle();
  }
  const openSettings = async () => {
    const tools = w.document.querySelector(
      'button[aria-controls="game-tools"]',
    );
    if (compact && tools && tools.getAttribute("aria-expanded") !== "true") {
      tools.click();
      await settle();
    }
    w.document.querySelector(".settings-button").click();
    await settle();
    assert.equal(w.document.querySelector(".settings-scrim").hidden, false);
    return w.document.querySelector(".settings-panel");
  };
  const closeSettings = async () => {
    w.document.querySelector(".settings-close").click();
    await settle();
    assert.equal(w.document.querySelector(".settings-scrim").hidden, true);
  };
  return {
    w,
    errors,
    tick,
    openSettings,
    closeSettings,
    close: () => dom.window.close(),
  };
}

test("warning help uses its declared topic regardless of language or warning wording", async () => {
  const p = await page();
  try {
    for (const language of ["zh", "en"]) {
      for (const [topic, text] of [
        ["save", ["纸张需要修补", "Time to mend your paper"]],
        [
          "rain",
          [
            "耐折不足之前，先离开火边",
            "Leave the fire before the paper becomes brittle",
          ],
        ],
      ]) {
        const container = p.w.document.createElement("div");
        p.w.document.body.append(container);
        p.w.testWarningLesson = undefined;
        p.w.testGuideWarning(container, language, topic, text);
        await settle();
        assert.match(
          container.querySelector(".guide-warning").textContent,
          new RegExp(text[language === "en" ? 1 : 0]),
        );
        container.querySelector(".guide-warning button").click();
        assert.equal(p.w.testWarningLesson, topic);
      }
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile text-size changes reach the live scene and context restoration without starting a new run", async () => {
  const p = await page({ compact: true });
  try {
    const { w, tick } = p;
    const d = w.document;
    d.querySelector(".menu button.primary").click();
    await tick();
    assert.equal(w.testPreparedTextSize, "large");
    assert.equal(w.testRenderedTextSize, "large");
    await p.openSettings();
    await tick(3);
    const game = w.testGame;
    const time = game.time;
    const preparations = w.testPreparationCount;
    for (const [label, size] of [
      ["特大", "largest"],
      ["标准", "standard"],
    ]) {
      d.querySelector('.text-size-control [role="combobox"]').click();
      await settle();
      [...d.querySelectorAll('.text-size-control [role="option"]')]
        .find((option) => option.textContent.includes(label))
        .click();
      await tick(3);
      assert.equal(w.testRenderedTextSize, size);
      assert.equal(w.testPreparationCount, preparations);
      assert.equal(w.testGame, game);
      assert.equal(game.time, time);
    }
    w.testSceneContext("lost");
    w.testSceneContext("restored");
    await tick();
    assert.equal(w.testPreparedTextSize, "standard");
    assert.equal(w.testRenderedTextSize, "standard");
    assert.equal(w.testGame, game);
    assert.equal(game.time, time);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("settings retain music and preferences while pausing only the current solo journey", async () => {
  const p = await page();
  const { w, tick } = p;
  const d = w.document;
  const key = (target, type, key, code = key) => {
    const event = new w.KeyboardEvent(type, {
      key,
      code,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
  };
  try {
    const audio = d.querySelector(".music-control audio");
    assert.ok(audio, "music stays mounted while settings are closed");
    assert.equal(d.querySelector(".settings-scrim").hidden, true);
    assert.equal(d.querySelector("nav .music-control"), null);
    assert.equal(d.querySelector("nav .quality-control"), null);
    const panel = await p.openSettings();
    assert.equal(panel.getAttribute("role"), "dialog");
    const music = panel.querySelector(".music-toggle");
    const effects = panel.querySelector(".effects-control");
    assert.equal(music.textContent, "音乐关");
    assert.equal(panel.querySelector(".music-options"), null);
    assert.equal(panel.querySelector(".music-panel"), null);
    assert.ok(effects.querySelector('input[type="range"]'));
    assert.notEqual(
      effects.closest(".settings-row"),
      music.closest(".settings-row"),
    );
    effects.querySelector(".effects-toggle").click();
    await settle();
    assert.equal(
      effects.querySelector(".effects-toggle").getAttribute("aria-pressed"),
      "false",
    );
    assert.equal(effects.querySelector("label"), null);
    assert.equal(effects.querySelector('input[type="range"]'), null);
    assert.equal(music.textContent, "音乐关");
    assert.equal(w.testAudioPlays.length, 0);
    music.click();
    await settle();
    assert.equal(music.textContent, "音乐开");
    assert.equal(w.testAudioPlays.at(-1), audio);
    assert.equal(
      panel
        .querySelector('[aria-label="暂停背景音乐"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    const ranges = panel.querySelector(
      '[role="switch"][aria-label="雨风范围提示"]',
    );
    assert.equal(ranges.getAttribute("aria-checked"), "false");
    ranges.click();
    await settle();
    assert.equal(ranges.getAttribute("aria-checked"), "true");
    assert.equal(
      JSON.parse(w.localStorage.getItem("rain-weather-ranges")),
      true,
    );
    panel.querySelector('.rain-control [role="combobox"]').click();
    await settle();
    [...panel.querySelectorAll('.rain-control [role="option"]')]
      .find((option) => option.textContent.includes("简单"))
      .click();
    panel.querySelector('[aria-label="切换玩法引导"]').click();
    await settle();
    assert.equal(JSON.parse(w.localStorage.getItem("rain-difficulty")), "easy");
    assert.equal(JSON.parse(w.localStorage.getItem("rain-guide")), false);
    await p.closeSettings();
    assert.equal(d.querySelector(".music-control audio"), audio);

    d.querySelector(".menu button.primary").click();
    await tick();
    const game = w.testGame;
    const preparations = w.testPreparationCount;
    assert.equal(game.rainDifficulty, "easy");
    assert.equal(
      w.testWeatherRanges,
      true,
      "saved choice reaches the new scene",
    );
    assert.equal(d.querySelector(".music-control audio"), audio);
    const canvas = d.querySelector("canvas");
    canvas.focus();
    key(canvas, "keydown", "d", "KeyD");
    await tick(3);
    assert.ok(game.players[0].vx > 0);
    await p.openSettings();
    const time = game.time;
    await tick();
    assert.equal(game.time, time, "settings pause the solo simulation");
    assert.equal(panel.querySelector(".rain-control-field").disabled, true);
    ranges.click();
    await settle();
    assert.equal(w.testWeatherRanges, false, "live scene follows the switch");
    ranges.click();
    await settle();
    assert.equal(w.testWeatherRanges, true);
    const quality = panel.querySelector('.quality-control [role="combobox"]');
    quality.focus();
    key(quality, "keydown", "Enter");
    await settle();
    key(quality, "keydown", "End");
    await settle();
    key(quality, "keydown", "Enter");
    await settle();
    assert.equal(w.testQuality, "economy");
    assert.equal(
      JSON.parse(w.localStorage.getItem("rain-render-quality")),
      "economy",
    );
    key(quality, "keydown", "Enter");
    await settle();
    key(quality, "keydown", "Escape");
    await settle();
    assert.equal(quality.getAttribute("aria-expanded"), "false");
    assert.equal(d.querySelector(".settings-scrim").hidden, false);
    assert.equal(game.time, time);
    assert.equal(w.testGame, game);
    assert.equal(w.testPreparationCount, preparations);
    const close = panel.querySelector(".settings-close");
    close.focus();
    key(close, "keydown", "Escape");
    await settle();
    assert.equal(d.querySelector(".settings-scrim").hidden, true);
    assert.equal(
      d.querySelector(".panel.help"),
      null,
      "Escape does not open help",
    );
    await tick(3);
    assert.ok(game.time > time, "closing settings resumes the same journey");
    assert.equal(game.players[0].vx, 0, "the old keyboard hold stays released");
    canvas.focus();
    key(canvas, "keydown", "ArrowLeft");
    await tick(3);
    assert.ok(game.players[0].vx < 0, "a fresh game key works after closing");
    key(canvas, "keyup", "ArrowLeft");
    await tick(3);
    assert.ok(
      Math.abs(game.players[0].vx) < 1e-9,
      "releasing left stops movement",
    );
    assert.equal(d.querySelector(".music-control audio"), audio);
    assert.equal(w.testPreparationCount, preparations);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("a saved weather-range choice is restored before the first scene is prepared", async () => {
  const p = await page({ weatherRanges: true });
  try {
    const panel = await p.openSettings();
    assert.equal(
      panel
        .querySelector('[aria-label="雨风范围提示"]')
        .getAttribute("aria-checked"),
      "true",
    );
    await p.closeSettings();
    p.w.document.querySelector(".menu button.primary").click();
    await p.tick();
    assert.equal(p.w.testWeatherRanges, true);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

// Translation engines replace text nodes with <font> elements. Respect the
// site's opt-out, and report whether any live application text was eligible.
function translateEligibleText(w) {
  const walker = w.document.createTreeWalker(
    w.document.getElementById("root"),
    w.NodeFilter.SHOW_TEXT,
  );
  const nodes = [];
  while (walker.nextNode()) {
    const text = walker.currentNode;
    if (
      text.textContent.trim() &&
      !text.parentElement.closest('[translate="no"],.notranslate')
    )
      nodes.push(text);
  }
  for (const text of nodes) {
    const replacement = w.document.createElement("font");
    replacement.textContent = `Translated: ${text.textContent}`;
    text.replaceWith(replacement);
  }
  return nodes.length;
}

test("context restoration replaces pending preparation without letting old completion resume play", async () => {
  const p = await page({ delayPreparation: true });
  const { w, tick } = p;
  try {
    w.document.querySelector(".menu button.primary").click();
    await settle();
    const stale = w.testFinishPreparation,
      game = w.testPreparingGame;
    w.testSceneContext("lost");
    w.testSceneContext("restored");
    await settle();
    const fresh = w.testFinishPreparation;
    assert.equal(w.testPreparationCount, 2);
    assert.notEqual(fresh, stale);
    stale(false);
    await settle();
    await tick(120);
    assert.equal(game.time, 0);
    assert.ok(w.document.querySelector(".scene-loading"));
    fresh(true);
    await settle();
    await tick();
    assert.ok(game.time > 0 && game.time < 0.2);
    assert.equal(w.document.querySelector(".scene-loading"), null);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("leaving during preparation disposes the scene and ignores late recovery callbacks", async () => {
  const p = await page({ delayPreparation: true });
  const { w, tick } = p;
  try {
    w.document.querySelector(".menu button.primary").click();
    await settle();
    const finish = w.testFinishPreparation,
      status = w.testSceneContext;
    [...w.document.querySelectorAll("nav button")]
      .find((button) => button.textContent.includes("返回大厅"))
      .click();
    await settle();
    status("lost");
    status("restored");
    finish(true);
    await settle();
    await tick();
    assert.ok(w.document.querySelector(".menu button.primary"));
    assert.equal(w.testDisposed, true);
    assert.equal(w.testFrames, undefined);
    assert.equal(w.document.querySelector(".scene-loading"), null);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("scene preparation finishes before the solo clock starts, including the next chapter", async () => {
  const p = await page({ delayPreparation: true });
  const { w, tick } = p;
  try {
    w.document.querySelector(".menu button.primary").click();
    await settle();
    const first = w.testPreparingGame;
    assert.ok(first);
    await tick(120);
    assert.equal(first.time, 0);
    assert.equal(w.testFrames, undefined);
    assert.ok(w.document.querySelector(".scene-loading"));
    w.testFinishPreparation();
    await settle();
    await tick(10);
    assert.ok(
      first.time < 0.2,
      "preparation wait is not added to the game clock",
    );
    assert.equal(w.document.querySelector(".scene-loading"), null);
    first.status = "won";
    first.players[0].arrived = true;
    await tick();
    const next = [...w.document.querySelectorAll(".scrim button.primary")].find(
      (button) => button.textContent.includes("下一关"),
    );
    assert.ok(next);
    next.click();
    await tick(3);
    const second = w.testPreparingGame;
    assert.equal(second.level, first.level + 1);
    assert.equal(second.time, 0);
    assert.equal(w.testPreparationCount, 2);
    await tick(120);
    assert.equal(second.time, 0);
    w.testFinishPreparation();
    await settle();
    await tick();
    assert.ok(second.time > 0 && second.time < 0.2);
    assert.equal(w.testGame.id, second.id);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

for (const language of ["zh", "en"])
  for (const compact of [false, true])
    test(`${language}, compact=${compact}: protected HUD survives pickup, banking, language switch and restart`, async () => {
      const p = await page({ language, compact }),
        { w, tick } = p;
      try {
        assert.equal(
          w.document.querySelector('meta[name="google"]').content,
          "notranslate",
        );
        assert.equal(translateEligibleText(w), 0);
        w.document.querySelector(".menu button.primary").click();
        await settle();
        await tick();
        assert.ok(w.testGame);
        const runId = w.testGame.id;
        const key = w.testLevels[0].keys[0];
        Object.assign(w.testGame.players[0], { ...key, y: key.y - 0.7 });
        await tick();
        assert.deepEqual([...w.testGame.keys], [0]);
        assert.deepEqual(
          [...w.testGame.savedKeys],
          [0],
          "key at the next rack banks in the same tick",
        );
        assert.match(
          w.document.querySelector(".stats").textContent,
          /⚿\s*1\/1/,
        );
        assert.equal(translateEligibleText(w), 0);
        const frames = w.testFrames;
        const tools = w.document.querySelector(
          'button[aria-controls="game-tools"]',
        );
        if (compact) {
          tools.click();
          await settle();
          assert.equal(tools.getAttribute("aria-expanded"), "true");
          assert.ok(
            w.document.querySelector("main").classList.contains("tools-open"),
          );
        }
        assert.equal(w.document.querySelector(".settings-scrim").hidden, true);
        assert.equal(
          w.document.querySelector(".settings-panel button.language"),
          null,
        );
        w.document.querySelector(".tools button.language").click();
        await settle();
        if (compact) {
          tools.click();
          await settle();
          assert.equal(tools.getAttribute("aria-expanded"), "false");
        }
        await tick();
        assert.equal(
          w.testGame.id,
          runId,
          "built-in language switch keeps the run",
        );
        assert.equal(
          w.document.documentElement.lang,
          language === "zh" ? "en" : "zh-CN",
        );
        assert.equal(
          w.document.querySelector("main").getAttribute("translate"),
          "no",
        );
        assert.ok(w.document.querySelector("canvas"));
        assert.ok(w.testFrames > frames);
        assert.equal(w.testDisposed, undefined);
        w.dispatchEvent(
          new w.KeyboardEvent("keydown", { key: "t", code: "KeyT" }),
        );
        w.dispatchEvent(
          new w.KeyboardEvent("keyup", { key: "t", code: "KeyT" }),
        );
        await tick();
        assert.notEqual(w.testGame.id, runId);
        assert.equal(w.testGame.keys.length, 0);
        assert.match(
          w.document.querySelector(".stats").textContent,
          /⚿\s*0\/1/,
        );
        assert.deepEqual(p.errors, []);
      } finally {
        p.close();
      }
    });

test("a translator replacing a React text node produces a recovery UI instead of an empty root", async () => {
  const p = await page();
  try {
    const container = p.w.document.createElement("div");
    p.w.document.body.append(container);
    p.w.testInterfaceFailure(container);
    await settle();
    const text = container.querySelector("div").firstChild;
    assert.equal(text.nodeType, p.w.Node.TEXT_NODE);
    const translation = p.w.document.createElement("font");
    translation.textContent = "Key";
    text.replaceWith(translation);
    container.querySelector("button").click();
    await settle();
    assert.match(
      container.querySelector('[role="alert"]').textContent,
      /游戏界面遇到问题/,
    );
    assert.match(container.querySelector("button").textContent, /Reload/);
    assert.ok(p.errors.some((e) => /NotFoundError|not a child/.test(e)));
  } finally {
    p.close();
  }
});

for (const language of ["zh", "en"])
  test(`${language}: help restart keeps progress until a deliberate second click`, async () => {
    const p = await page({ language });
    const { w, tick } = p;
    try {
      w.document.querySelector(".menu button.primary").click();
      await settle();
      await tick();
      w.testGame.time = 10;
      await tick();
      const runId = w.testGame.id;
      const openHelp = async () => {
        const settings = await p.openSettings();
        const label = language === "zh" ? "操作说明" : "How to play";
        const button = [...settings.querySelectorAll("button")].find((button) =>
          button.textContent.includes(label),
        );
        assert.ok(button, "help remains reachable from the live App");
        button.click();
      };
      await openHelp();
      await settle();
      let restart = w.document.querySelector(".panel.help button.primary");
      assert.ok(restart);
      restart.click();
      await settle();
      assert.equal(restart.dataset.restartConfirm, "true");
      assert.equal(w.testGame.id, runId);
      restart.click();
      await tick(3);
      assert.equal(w.testGame.id, runId, "a rapid double tap cannot restart");
      w.document.querySelector(".panel.help button.close").click();
      await settle();
      await openHelp();
      await settle();
      restart = w.document.querySelector(".panel.help button.primary");
      restart.click();
      await settle();
      assert.equal(w.testGame.id, runId, "reopening help clears old consent");
      await tick(24);
      restart.click();
      await tick();
      assert.notEqual(w.testGame.id, runId);
      assert.equal(w.document.querySelector(".panel.help"), null);
      assert.deepEqual(p.errors, []);
    } finally {
      p.close();
    }
  });

async function touchPage(options = {}) {
  const p = await page({ compact: true, ...options });
  const { w } = p;
  w.HTMLElement.prototype.setPointerCapture = () => {};
  w.document.querySelector(".menu button.primary").click();
  await settle();
  await p.tick();
  const left = w.document.querySelector('[aria-label="向左移动"]');
  const right = w.document.querySelector('[aria-label="向右移动"]');
  const jump = w.document.querySelector(".touch-jump");
  for (const [button, x] of [
    [left, 0],
    [right, 70],
    [jump, 200],
  ])
    button.getBoundingClientRect = () => ({
      left: x,
      right: x + 60,
      top: 0,
      bottom: 60,
      width: 60,
      height: 60,
    });
  const pointer = (type, target, extra = {}) => {
    const event = new w.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, {
      pointerId: 101,
      pointerType: "touch",
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 30,
      ...extra,
    });
    target.dispatchEvent(event);
  };
  const touch = (type, target, touches, changedTouches) => {
    const event = new w.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches, changedTouches });
    target.dispatchEvent(event);
    return event;
  };
  // Native Touch.identifier and PointerEvent.pointerId deliberately differ.
  const finger = (target, identifier = 7, clientX = 100) => ({
    identifier,
    target,
    clientX,
    clientY: 30,
  });
  return { ...p, left, right, jump, pointer, touch, finger };
}

test("mobile: control long-press gestures stay local and do not interrupt held movement", async () => {
  const p = await touchPage();
  const { w, right, left, touch, finger, tick } = p;
  try {
    const label = right.querySelector("span");
    const gestures = ["contextmenu", "selectstart", "dragstart"];
    for (const type of gestures)
      label.addEventListener(type, (event) => event.stopPropagation());
    const gesture = (type, target) => {
      const event = new w.Event(type, { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const r = finger(label);
    touch("touchstart", label, [r], [r]);
    await tick();
    assert.ok(w.testGame.players[0].vx > 0);
    const menuButton = w.document.querySelector(
      'button[aria-controls="game-tools"]',
    );
    for (const type of gestures) {
      assert.equal(gesture(type, label), true, `${type} on nested button text`);
      assert.equal(
        gesture(type, menuButton),
        false,
        `${type} outside controls`,
      );
      await tick(1);
      assert.ok(
        w.testGame.players[0].vx > 0,
        `${type} preserves held movement`,
      );
    }
    touch("touchcancel", w.document.body, [], [r]);
    await tick();
    assert.equal(
      w.testGame.players[0].vx,
      0,
      "real cancellation releases right",
    );
    const l = finger(left, 8, 30);
    touch("touchstart", left, [l], [l]);
    await tick();
    assert.ok(w.testGame.players[0].vx < 0, "left works after cancellation");
    touch("touchend", left, [], [l]);
    await tick();
    assert.equal(w.testGame.players[0].vx, 0);

    [...w.document.querySelectorAll("nav button")]
      .find((button) => button.textContent === "返回大厅")
      .click();
    await settle();
    const menu = w.document.querySelector(".menu button.primary");
    const name = w.document.querySelector(".menu input");
    assert.ok(menu);
    assert.ok(name);
    for (const type of gestures) {
      assert.equal(
        gesture(type, menu),
        false,
        `${type} remains available in menu`,
      );
      assert.equal(
        gesture(type, name),
        false,
        `${type} remains available in input`,
      );
      assert.equal(
        gesture(type, label),
        false,
        `${type} removed from old controls`,
      );
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: lifting outside the button stops movement even without pointerup", async () => {
  const p = await touchPage();
  const { w, right, left, pointer, touch, finger, tick } = p;
  try {
    const r = finger(right);
    pointer("pointerdown", right);
    touch("touchstart", right, [r], [r]);
    await tick();
    assert.ok(w.testGame.players[0].vx > 0);
    touch("touchend", w.document.body, [], [r]);
    await tick();
    assert.equal(w.testGame.players[0].vx, 0, "lifting must release right");
    const l = finger(left, 8, 30);
    pointer("pointerdown", left, { pointerId: 202, clientX: 30 });
    touch("touchstart", left, [l], [l]);
    await tick();
    assert.ok(
      w.testGame.players[0].vx < 0,
      "left remains usable after release",
    );
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: sliding one finger from right to left reverses and leaving the arrows stops", async () => {
  const p = await touchPage();
  const { w, right, pointer, touch, finger, tick } = p;
  try {
    const r = finger(right);
    pointer("pointerdown", right);
    touch("touchstart", right, [r], [r]);
    await tick();
    assert.ok(w.testGame.players[0].vx > 0);
    const l = { ...r, clientX: 30 };
    pointer("pointermove", right, { clientX: 30 });
    touch("touchmove", right, [l], [l]);
    await tick(16);
    assert.ok(
      w.testGame.players[0].vx < 0,
      "captured finger can reverse direction",
    );
    const outside = { ...r, clientX: 160 };
    pointer("pointermove", right, { clientX: 160 });
    touch("touchmove", right, [outside], [outside]);
    await tick();
    assert.equal(w.testGame.players[0].vx, 0);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: the next live TouchList removes a lost right finger while another finger jumps", async () => {
  const p = await touchPage();
  const { w, right, left, jump, pointer, touch, finger, tick } = p;
  try {
    const r = finger(right),
      j = finger(jump, 8, 230);
    pointer("pointerdown", right);
    touch("touchstart", right, [r], [r]);
    pointer("pointerdown", jump, { pointerId: 202, clientX: 230 });
    touch("touchstart", jump, [r, j], [j]);
    await tick();
    assert.ok(w.testGame.players[0].vx > 0);
    // The browser dropped both right-finger end events. Its live list on the
    // next contact must reconcile the missing finger without releasing jump.
    const l = finger(left, 9, 30);
    pointer("pointerdown", left, { pointerId: 303, clientX: 30 });
    touch("touchstart", left, [j, l], [l]);
    await tick(16);
    assert.ok(w.testGame.players[0].vx < 0);
    assert.equal(jump.getAttribute("aria-pressed"), "true");
    touch("touchcancel", w.document.body, [], [j, l]);
    await tick();
    assert.equal(w.testGame.players[0].vx, 0);
    assert.equal(jump.getAttribute("aria-pressed"), "false");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("pointer fallback: window release clears movement after capture failure", async () => {
  const p = await touchPage();
  const { w, right, pointer, tick } = p;
  try {
    right.setPointerCapture = () => {
      throw new Error("capture unavailable");
    };
    pointer("pointerdown", right, { pointerType: "mouse" });
    await tick();
    assert.ok(w.testGame.players[0].vx > 0);
    pointer("pointerup", w.document.body, { pointerType: "mouse", buttons: 0 });
    await tick();
    assert.equal(w.testGame.players[0].vx, 0);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: reused touch IDs and interrupted gestures cannot leave a direction held", async () => {
  const p = await touchPage();
  const { w, right, left, pointer, touch, finger, tick } = p;
  try {
    for (const interruption of [
      "blur",
      "pagehide",
      "orientationchange",
      "resize",
    ]) {
      const r = finger(right);
      pointer("pointerdown", right);
      touch("touchstart", right, [r], [r]);
      await tick();
      assert.ok(w.testGame.players[0].vx > 0);
      const l = finger(left, r.identifier, 30);
      // The old end was lost and the browser reuses the identifier.
      touch("touchstart", left, [l], [l]);
      await tick(16);
      assert.ok(w.testGame.players[0].vx < 0);
      w.dispatchEvent(new w.Event(interruption));
      await tick();
      assert.equal(w.testGame.players[0].vx, 0, interruption);
      // A delayed old move must not revive an interrupted gesture.
      touch("touchmove", left, [l], [l]);
      await tick();
      assert.equal(w.testGame.players[0].vx, 0);
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: native touch takes over a fallback pointer without duplicating the held direction", async () => {
  const p = await touchPage({ touchEvents: false });
  const { w, right, left, pointer, touch, finger, tick } = p;
  try {
    const r = finger(right);
    pointer("pointerdown", right);
    touch("touchstart", right, [r], [r]);
    await tick();
    touch("touchend", w.document.body, [], [r]);
    const l = finger(left, 8, 30);
    touch("touchstart", left, [l], [l]);
    await tick(16);
    assert.ok(w.testGame.players[0].vx < 0);
    touch("touchend", w.document.body, [], [l]);
    await tick();
    assert.equal(w.testGame.players[0].vx, 0);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: fast action taps survive a frame and releasing a bridge finger preserves movement", async () => {
  const p = await touchPage();
  const { w, right, touch, finger, tick } = p;
  try {
    const turn = w.document.querySelector(".touch-turn");
    const fold = w.document.querySelector(".touch-fold");
    for (const button of [turn, fold])
      button.getBoundingClientRect = () => ({
        left: 300,
        right: 360,
        top: 0,
        bottom: 60,
      });
    const t = finger(turn, 8, 330);
    touch("touchstart", turn, [t], [t]);
    touch("touchend", turn, [], [t]);
    await tick();
    assert.equal(w.testGame.flips, 1);
    const r = finger(right),
      f = finger(fold, 9, 330);
    touch("touchstart", right, [r], [r]);
    touch("touchstart", fold, [r, f], [f]);
    await tick(20);
    assert.equal(fold.getAttribute("aria-pressed"), "true");
    touch("touchend", w.document.body, [r], [f]);
    await tick();
    assert.equal(fold.getAttribute("aria-pressed"), "false");
    assert.equal(right.getAttribute("aria-pressed"), "true");
    touch("touchend", w.document.body, [], [r]);
    await tick();
    assert.equal(right.getAttribute("aria-pressed"), "false");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("mobile: holding a direction does not swallow a second finger's menu tap", async () => {
  const p = await touchPage();
  const { w, right, touch, finger } = p;
  try {
    const r = finger(right);
    assert.equal(touch("touchstart", right, [r], [r]).defaultPrevented, true);
    const restart = w.document.querySelector(".touch-restart");
    const other = finger(restart, 8, 30);
    assert.equal(
      touch("touchstart", restart, [r, other], [other]).defaultPrevented,
      false,
    );
    assert.equal(
      touch("touchend", restart, [r], [other]).defaultPrevented,
      false,
    );
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});
