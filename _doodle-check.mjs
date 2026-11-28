import { readFileSync } from "fs";

// ---- שעון בשליטה ----
let now = 5000;
globalThis.performance = { now: () => now };

// ---- רשומות ציור ----
const records = [];
let currentFill = null;
let currentAlpha = 1;

const gradientStub = () => ({ addColorStop() {} });

const ctxTarget = {
  fillStyle: null,
  strokeStyle: null,
  lineWidth: 1,
  globalAlpha: 1,
  lineCap: "butt",
  font: "",
  save() { records.push({ op: "save" }); },
  restore() { records.push({ op: "restore" }); },
  translate(x, y) { records.push({ op: "translate", x, y }); },
  scale(x, y) { records.push({ op: "scale", x, y }); },
  rotate(a) { records.push({ op: "rotate", a }); },
  beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, ellipse() {},
  fill() { records.push({ op: "fill", fill: currentFill, alpha: currentAlpha }); },
  stroke() { records.push({ op: "stroke", stroke: ctxTarget.strokeStyle, lineWidth: ctxTarget.lineWidth }); },
  fillRect(x, y, w, h) { records.push({ op: "fillRect", x, y, w, h, fill: currentFill, alpha: currentAlpha }); },
  strokeRect() { records.push({ op: "strokeRect", stroke: ctxTarget.strokeStyle }); },
  fillText() {},
  measureText: () => ({ width: 40 }),
  drawImage(img, x, y, w, h) { records.push({ op: "drawImage", x, y, w, h }); },
  createLinearGradient: gradientStub,
  createRadialGradient: gradientStub,
  clearRect() {}
};

const ctx = new Proxy(ctxTarget, {
  set(target, prop, value) {
    if (prop === "fillStyle") currentFill = value;
    if (prop === "globalAlpha") currentAlpha = value;
    target[prop] = value;
    return true;
  },
  get(target, prop) {
    if (prop in target) return target[prop];
    return () => {};
  }
});

// ---- DOM מדומה ----
const handlers = {};
const makeEl = () => ({
  textContent: "", innerHTML: "", hidden: false, value: "", colSpan: 0, className: "",
  style: {}, dataset: {}, width: 400, height: 600,
  append() {}, appendChild() {}, addEventListener() {}, focus() {}, remove() {},
  setAttribute() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 600 })
});

const canvas = makeEl();
canvas.getContext = () => ctx;

const els = {};
globalThis.window = globalThis;
globalThis.document = {
  getElementById: id => {
    if (id === "game") return canvas;
    if (!els[id]) els[id] = makeEl();
    return els[id];
  },
  createElement: () => makeEl(),
  querySelector: () => makeEl(),
  querySelectorAll: () => [],
  addEventListener: (type, fn) => { (handlers[type] ||= []).push(fn); },
  body: makeEl()
};

globalThis.addEventListener = (type, fn) => { (handlers[type] ||= []).push(fn); };
const store = new Map();
globalThis.localStorage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key)
};
globalThis.Image = class {
  constructor() { this.src = ""; this.complete = true; this.naturalWidth = 230; this.naturalHeight = 289; }
  addEventListener() {}
};
globalThis.OnlineScores = {
  get: () => Promise.resolve(null),
  best: () => Promise.resolve(null),
  submit: () => Promise.resolve(null)
};
const rafQueue = [];
globalThis.requestAnimationFrame = callback => { rafQueue.push(callback); return rafQueue.length; };

// ---- טעינת סקריפט המשחק מתוך doodle.html ----
const html = readFileSync("doodle.html", "utf8");
const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (!matches.length) throw new Error("inline script not found");
let script = matches[matches.length - 1][1];
script = script.replace(
  '    face.addEventListener("load", draw);',
  "    globalThis.__dbg = () => ({ player, platforms, score, started, alive, cameraY, P_H, JUMP, SPRING_JUMP });\n" +
    "    globalThis.__set = options => { if (options.started !== undefined) started = options.started; if (options.alive !== undefined) alive = options.alive; };\n" +
    "    globalThis.__tick = dt => update(dt || 1);\n" +
    "    globalThis.__draw = () => draw();\n" +
    "    face.addEventListener(\"load\", draw);"
);
(0, eval)(script);

const dbg = globalThis.__dbg;
const before = records.length;

const onlyPlatform = platform => {
  const list = dbg().platforms;
  list.length = 0;
  const entry = {
    x: platform.x, y: platform.y, w: platform.w || 76, dir: platform.dir || 0, speed: platform.speed || 0,
    fragile: !!platform.fragile, spring: !!platform.spring, bounceAt: 0, hitAt: 0
  };
  list.push(entry);
  window.__set({ started: true, alive: true });
  return entry;
};

const dropOnto = (platform, frames = 8) => {
  const state = dbg();
  state.player.x = platform.x + platform.w / 2;
  state.player.y = platform.y - state.P_H / 2 - 4;
  state.player.vy = 4;
  state.player.landAt = 0;
  state.player.face = 1;
  state.player.rocket = 0;
  for (let i = 0; i < frames; i++) {
    window.__tick(1);
    if (platform.hitAt || platform.bounceAt || dbg().player.vy < 0) break;
  }
  return dbg().player;
};

// 1) רקע דף מחברת
console.log("notebook bg fill:", records.find(r => r.op === "fillRect" && r.w === 400 && r.h === 600).fill);
console.log("grid strokes in #dfdcd0:", records.some(r => r.op === "stroke" && r.stroke === "#dfdcd0"));

// 2) ירוקה מקפיצה + מעיכה בנחיתה
let plat = onlyPlatform({ x: 150, y: 400 });
let player = dropOnto(plat);
console.log("green bounce vy:", player.vy.toFixed(2), "| landAt:", player.landAt > 0);
records.length = 0;
window.__draw();
const drawn = records.filter(r => r.op === "drawImage")[0];
const baseH = 50 * 1.06;
const baseW = baseH * (230 / 289);
console.log("squash: h " + drawn.h.toFixed(1) + " (base " + baseH.toFixed(1) + "), w " + drawn.w.toFixed(1) + " (base " + baseW.toFixed(1) + ")");


now += 200;
records.length = 0;
window.__draw();
const rising = records.filter(r => r.op === "drawImage")[0];
console.log("stretch while rising: h " + rising.h.toFixed(1) + ", w " + rising.w.toFixed(1));

// 3) כחולה נעה
plat = onlyPlatform({ x: 160, y: 400, dir: 1, speed: 2 });
const startX = plat.x;
window.__tick(1);
console.log("moving platform dx:", (dbg().platforms[0].x - startX).toFixed(2));

// 4) חומה שבירה: מקפיצה פעם אחת ואז מתפרקת
plat = onlyPlatform({ x: 150, y: 400, fragile: true });
player = dropOnto(plat);
console.log("fragile bounce vy:", player.vy.toFixed(2), "| hitAt:", plat.hitAt > 0, "| landAt:", player.landAt > 0);

// 4ב) אחרי השבירה אין קפיצה שנייה — נופלים דרכה
const state2 = dbg();
state2.player.x = plat.x + plat.w / 2;
state2.player.y = plat.y - state2.P_H / 2 - 4;
state2.player.vy = 4;
for (let i = 0; i < 8; i++) window.__tick(1);
console.log("second landing vy:", dbg().player.vy.toFixed(2), "| fell through:", dbg().player.y > plat.y);

// 5) שני חצאים עם כבידה
records.length = 0;
window.__draw();
const halves = records.filter(r => r.op === "fill" && r.fill === "#b5764a").length;
const outlines = records.filter(r => r.op === "stroke" && r.stroke === "#1a1a1a").length;
console.log("broken halves filled:", halves, "| black outlines:", outlines);

// 6) קפיץ משגר גבוה
plat = onlyPlatform({ x: 150, y: 400, spring: true });
player = dropOnto(plat);
console.log("spring launch vy:", player.vy.toFixed(2), "(SPRING_JUMP =", dbg().SPRING_JUMP, ") | bounceAt:", plat.bounceAt > 0);

// 7) היפוך לפי כיוון
const key = (type, code) => handlers[type].forEach(fn => fn({ key: code, preventDefault() {}, target: null }));
key("keydown", "ArrowLeft");
window.__tick(1);
const leftFace = dbg().player.face;
key("keyup", "ArrowLeft");
key("keydown", "ArrowRight");
window.__tick(1);
console.log("face left:", leftFace, "| face right:", dbg().player.face);
key("keyup", "ArrowRight");
