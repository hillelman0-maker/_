import { readFileSync } from "fs";

// ---------- DOM מדומה ----------
const rafQueue = [];
const handlers = new Map();
let fillRects = [];

const ctxProxy = new Proxy({}, {
  get(target, prop) {
    if (prop === "measureText") return () => ({ width: 40 });
    if (prop === "getImageData") {
      return (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w | 0) * Math.max(0, h | 0) * 4), width: w, height: h });
    }
    return target[prop] !== undefined ? target[prop] : () => {};
  },
  set(target, prop, value) {
    if (prop === "fillRect") return true;
    target[prop] = value;
    return true;
  }
});

function makeContext() {
  return new Proxy(ctxProxy, {
    get(target, prop) {
      if (prop === "fillRect") {
        return (x, y, w, h) => fillRects.push([x, y, w, h]);
      }
      return target[prop];
    }
  });
}

const context = makeContext();

function element(id) {
  const node = {
    id,
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    width: 720,
    height: 420,
    offsetWidth: 10,
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(type, fn) {
      const key = id + ":" + type;
      if (!handlers.has(key)) handlers.set(key, []);
      handlers.get(key).push(fn);
    },
    append() {},
    appendChild() {},
    insertBefore() {},
    remove() {},
    setAttribute() {},
    getContext: () => context,
    querySelectorAll: () => []
  };
  return node;
}

const nodes = new Map();
const getNode = id => {
  if (!nodes.has(id)) nodes.set(id, element(id));
  return nodes.get(id);
};

const documentStub = {
  getElementById: id => getNode(id),
  createElement: tag => element(tag + ":" + Math.random()),
  querySelectorAll: () => [],
  querySelector: () => element("query"),
  addEventListener(type, fn) {
    const key = "document:" + type;
    if (!handlers.has(key)) handlers.set(key, []);
    handlers.get(key).push(fn);
  },
  body: element("body")
};

globalThis.window = globalThis;
globalThis.document = documentStub;
const store = new Map();
globalThis.localStorage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key)
};
globalThis.Image = class {
  constructor() {
    this.complete = true;
    this.naturalWidth = 230;
    this.naturalHeight = 289;
  }
  addEventListener() {}
};
globalThis.addEventListener = (type, fn) => {
  const key = "window:" + type;
  if (!handlers.has(key)) handlers.set(key, []);
  handlers.get(key).push(fn);
};
globalThis.requestAnimationFrame = callback => {
  rafQueue.push(callback);
  return rafQueue.length;
};
globalThis.OnlineScores = {
  get: () => Promise.resolve(null),
  best: () => Promise.resolve(null),
  submit: () => Promise.resolve(null)
};

// ---------- טעינת הסקריפט מהעמוד ----------
const html = readFileSync("runner.html", "utf8");
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (!scripts.length) {
  console.error("inline script not found");
  process.exit(1);
}
const code = scripts[scripts.length - 1][1];

let clock = 0;
const tick = (count = 1) => {
  for (let i = 0; i < count; i++) {
    const queue = rafQueue.splice(0, rafQueue.length);
    clock += 1000 / 60;
    for (const callback of queue) callback(clock);
  }
};
const fire = (key, event) => {
  for (const fn of handlers.get(key) || []) fn(event);
};

const exportHook = "\n;globalThis.__dbgRunner = () => ({ alive, started, distance, money, player, obstacles, deadTimer, scoreBlink, hiScore, speed, DUCK_H, PH });";
(0, eval)(code + exportHook);

const dbg = () => globalThis.__dbgRunner();
const state = () => {
  const s = dbg();
  return {
    alive: s.alive,
    started: s.started,
    distance: Math.round(s.distance),
    money: Math.round(s.money),
    y: Math.round(s.player.y),
    vy: Math.round(s.player.vy),
    obstacles: s.obstacles.length,
    deadTimer: s.deadTimer
  };
};

console.log("init:", state());
tick(3);

fire("start:click", {});
tick(30);
console.log("running:", state());

// איסוף סימון GAME OVER: מסננים ריבועי פיקסל בשורת הכיתוב
fillRects = [];
tick(30);
const midRun = state();
console.log("after 60 frames:", midRun, "| draw calls in frame window:", fillRects.length);

// ממשיכים בלי לקפוץ עד לפסילה
let died = false;
for (let i = 0; i < 900; i++) {
  tick(1);
  if (!dbg().alive) {
    died = true;
    break;
  }
}
const deadState = state();
tick(32);
fillRects = [];
tick(1);
const textRects = fillRects.filter(r => r[1] >= 116 && r[1] <= 150);
const buttonRects = fillRects.filter(r => r[0] >= 337 && r[0] <= 383 && r[1] >= 185 && r[1] <= 235);
const frozenBefore = state().distance;
tick(10);
const frozenAfter = state().distance;
console.log("died:", died, "| state:", deadState);
console.log("GAME OVER pixel rects:", textRects.length, "| restart-button rects:", buttonRects.length, "| frozen:", frozenBefore === frozenAfter);

// אתחול ברווח
fire("document:keydown", { key: " ", preventDefault() {} });
tick(5);
const afterRestart = state();
console.log("after restart:", afterRestart);

// התכופפות מורידה את גובה הפגיעה
fire("document:keydown", { key: "ArrowDown", preventDefault() {} });
tick(5);
const duckState = dbg();
console.log("ducking:", {
  duck: duckState.player.duck,
  bodyH: duckState.player.duck && duckState.player.onGround ? duckState.DUCK_H : duckState.PH
});
fire("document:keyup", { key: "ArrowDown", preventDefault() {} });

console.log("STRANGE-COUNT", fillRects.length);
