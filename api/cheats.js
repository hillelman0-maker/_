/*
 * api/cheats.js — רישום רמאים לפי IP, ניקוי שיאים והגדרת ההפנייה לאליאקספרס.
 *
 * רץ כ־Serverless Function בפרויקט Vercel (הכתובת: /api/cheats), בלי תלויות
 * חיצוניות — רק fetch, כמו api/scores.js. האחסון הוא אותו Upstash Redis
 * (UPSTASH_REDIS_REST_URL/TOKEN או KV_REST_API_URL/TOKEN); בלי חיבור מחזירים
 * 503 והדפדפן ממשיך לעבוד ולשמור רישומים מקומיים בלבד.
 *
 * מבנה הנתונים ב־Redis:
 *   cheat:<ip>      hash — count, first, last, game, reason, player, name
 *   cheaters        set  — כל כתובות ה־IP שדווחו
 *   config:redirect string — "on" (ברירת מחדל) או "off"
 *
 * ה־IP נלקח מכותרות הפרוקסי של Vercel (x-forwarded-for / x-real-ip); אין
 * שדה IP בגוף הבקשה, אחרת היה אפשר לזייף אותו מהדפדפן.
 *
 * API:
 *   POST /api/cheats {action:"report", game, reason, name?, player?}
 *   POST /api/cheats {action:"login", password}                   → {ok}
 *   POST /api/cheats {action:"list", password}                    → {ok, redirect, cheaters:[{id,...}]}
 *   POST /api/cheats {action:"delete-name", name, player?, password}
 *   POST /api/cheats {action:"forget-cheater", id, password}
 *   POST /api/cheats {action:"clear-scores", game, password}
 *   POST /api/cheats {action:"redirect", enabled, password}
 *   GET  /api/cheats?settings=1                     → {ok, redirect, cheater}
 *
 * הסיסמה של המנהל נבדקת רק כאן, בצד השרת (ADMIN_PASSWORD במשתני הסביבה). אין
 * סיסמת ברירת מחדל בקוד: סיסמה שמפורסמת יחד עם הקוד היא סיסמה ציבורית, וכל
 * מי שקרא אותה יכול היה להיכנס ולקרוא את רשימת כתובות ה־IP. בלי המשתנה הזה
 * כל פעולות הניהול מושבתות (503 `disabled`) והדיווח על רמאים ממשיך לעבוד.
 * ניסיונות כניסה כושלים נספרים לפי IP ונחסמים אחרי LOGIN_LIMIT לשעה, ודיווחים
 * נספרים לפי IP ונחתכים אחרי REPORT_LIMIT לרבע שעה — כדי שדפדפן אחד לא ימלא
 * את האחסון בדיווחים.
 *
 * פרטיות הפונים: רשימת הרמאים מוחזרת למנהל עם מזהה אטום (HMAC של כתובת ה־IP
 * עם סוד השרת) ולא עם הכתובת עצמה, ופעולת ההסרה מקבלת את המזהה בלבד. כך
 * כתובות של גולשים לא מופיעות בתשובת ה־API, בכלי הפיתוח או בלוג.
 *
 * סיבת "f12" היא פתיחת כלי מפתחים במהלך משחק — רמאות לפי חוקי האתר, ולכן היא
 * מסומנת, נשמרת ומונעת כתיבת ניקוד בהמשך (api/scores.js). סיבת "devtools"
 * הישנה נוצרה בבדיקה שהוסרה ולא קיימת יותר בצד הלקוח: רשומה כזו נמחקת כשמופיע
 * ?settings=1, כדי שמי שסומן בטעות לפני השינוי לא יופנה לאליאקספרס.
 *
 * הגנות מפני הסרה עצמית מהרשימה:
 *   - סיבת הדיווח נכתבת פעם אחת בלבד (HSETNX) ולכן אי אפשר לשכתב אותה;
 *   - סיבת הדיווח מוגבלת לרשימת סיבות סגורה, ולכן דפדפן לא יכול להזדהות
 *     כ־"devtools" כדי שרשומתו תימחק אוטומטית;
 *   - אין שדה IP בגוף הבקשה, והכתובת נלקחת מכותרות שנקבעות ב־Vercel;
 *   - בקשה בלי IP אמיתי לא נרשמת ולא מסמנת אף אחד כרמאי;
 *   - הרשומה עצמה נשמרת בשרת בלבד, ולכן ניקוי האחסון בדפדפן רק מוחק את
 *     המטמון המקומי: guard.js שואל את ?settings=1 שוב כל דקה, והסימון חוזר.
 *
 * כל POST (דיווח או פעולת מנהל) חייב לבוא מהאתר עצמו (Origin/Referer מול
 * Host) ועם Content-Type: application/json, כדי שסקריפט חיצוני לא יוכל
 * להציף את רשימת הרמאים או לנסות סיסמאות מהשרת שלו.
 */

const GAMES = ["snake", "tetris", "doodle", "runner", "maze"];
const REPORT_REASONS = ["scores-hook", "engine-hook", "guard-hook", "f12", "other"];
// אין סיסמת ברירת מחדל — בלעדיה הניהול כבוי, כדי שסיסמה לא תיחשף עם הקוד.
const ADMIN_PASSWORD = process.env && process.env.ADMIN_PASSWORD
  ? String(process.env.ADMIN_PASSWORD)
  : "";
const LOGIN_LIMIT = 10;
const LOGIN_TTL = 60 * 60;
// תקרת דיווחים לכל IP — הדיווח פתוח לכולם, ובלי תקופה אפשר למלא את האחסון
// בדיווחים חוזרים של אותו דפדפן (כל דיווח הוא HINCRBY + HSETNX + SADD).
const REPORT_LIMIT = 30;
const REPORT_TTL = 60 * 15;
const MAX_IP = 64;
const MAX_TEXT = 32;
const MAX_NAME = 14;
const MAX_REASONS = 500; // תקרת קריאה של הרשימה, לא של האחסון
const CHEAT_TTL = 60 * 60 * 24 * 180;
const SCAN_PAGES = 20;
const STALE_REASON = "devtools";
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * @typedef {{url: string, token: string}} RedisConfig
 * @typedef {Array<string|number>} RedisCommand
 * @typedef {{ip: string, count: number, first: string, last: string, game: string, reason: string, player: string, name: string}} CheatEntry
 * @typedef {{id: string, count: number, first: string, last: string, game: string, reason: string, player: string, name: string}} PublicCheatEntry
 */

/**
 * מדפיס שגיאה ללוג השרת — תקלה בתשתית לא נראית כמו "אין רמאים".
 * @param {string} where
 * @param {unknown} error
 */
function logFailure(where, error) {
  console.error("[api/cheats] " + where + " failed:", error);
}

/**
 * קורא את פרטי החיבור ל־Redis ממשתני הסביבה.
 * @returns {RedisConfig|null} null כשאין חיבור מחובר לפרויקט
 */
function redisConfig() {
  const env = process.env || {};
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "";
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "";
  if (!url || !token) return null;
  return { url: String(url).replace(/\/+$/, ""), token: String(token) };
}

/**
 * מריץ מספר פקודות ב־pipeline אחד ומחזיר את התוצאות לפי הסדר.
 * @param {RedisConfig} config
 * @param {RedisCommand[]} commands
 * @returns {Promise<Array<unknown>>}
 */
async function redis(config, commands) {
  const response = await fetch(config.url + "/pipeline", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + config.token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commands)
  });
  if (!response.ok) throw new Error("redis " + response.status);
  const data = await response.json();
  return data.map(item => (item && item.error ? null : item ? item.result : null));
}

/**
 * @param {any} res
 * @param {number} status
 * @param {unknown} payload
 */
function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(payload === null ? "" : JSON.stringify(payload));
}

/**
 * מאחד query ו־body לאובייקט שטוח אחד.
 * @param {any} req
 * @returns {Record<string, unknown>}
 */
function sourceOf(req) {
  const out = {};
  const url = new URL(req.url || "/", "http://localhost");
  url.searchParams.forEach((value, key) => {
    out[key] = value;
  });
  if (req.query && typeof req.query === "object") {
    Object.keys(req.query).forEach(key => {
      const value = req.query[key];
      out[key] = Array.isArray(value) ? value[0] : value;
    });
  }
  if (req.body && typeof req.body === "object") {
    Object.assign(out, req.body);
  } else if (typeof req.body === "string") {
    try {
      Object.assign(out, JSON.parse(req.body));
    } catch (error) {
      logFailure("JSON.parse(body)", error);
    }
  }
  return out;
}

/**
 * כתובת ה־IP של הפונה. הכותרת המועדפת היא `x-vercel-forwarded-for`, שאותה
 * Vercel כותב בעצמו; אחריה `x-real-ip` ואז האיבר השמאלי של `x-forwarded-for`.
 * אין שדה IP בגוף הבקשה, כדי שאי אפשר יהיה לזייף אותו מהדפדפן.
 * @param {any} req
 * @returns {string} הכתובת הנקייה, או "unknown" כשאין
 */
function ipOf(req) {
  const headers = req.headers || {};
  const forwarded = String(
    headers["x-vercel-forwarded-for"] || headers["x-real-ip"] || headers["x-forwarded-for"] || ""
  );
  const first = forwarded.split(",")[0].trim();
  const raw = first || String((req.socket && req.socket.remoteAddress) || "");
  const clean = raw.replace(/[^0-9a-fA-F:.]/g, "").slice(0, MAX_IP);
  return clean || "unknown";
}

/**
 * האם מדובר בכתובת IP שאפשר לייחס לה דיווח. בלי בדיקה זו בקשה בלי כותרת IP
 * הייתה נרשמת תחת "unknown" ומסמנת את כל השחקנים באותו מפתח.
 * @param {string} ip
 * @returns {boolean}
 */
function isUsableIp(ip) {
  if (!ip || ip === "unknown") return false;
  if (IPV4.test(ip)) return true;
  return ip.indexOf(":") >= 0;
}

/**
 * מנטרל תווי בקרה ומגביל אורך.
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

/**
 * מזהה המשחק מגיע מהדפדפן ולכן נבדק מול רשימה סגורה.
 * @param {unknown} value
 * @returns {string} שם המשחק, או מחרוזת ריקה אם הוא לא מוכר
 */
function cleanGame(value) {
  const game = cleanText(value, MAX_TEXT).toLowerCase();
  return GAMES.indexOf(game) >= 0 ? game : "";
}

/**
 * מזהה השחקן נוצר בדפדפן ולכן נבדק בתבנית קבועה.
 * @param {unknown} value
 * @returns {string}
 */
function cleanPlayer(value) {
  if (typeof value !== "string") return "";
  return /^[a-zA-Z0-9_-]{6,40}$/.test(value) ? value : "";
}

/**
 * מגביל את סיבת הדיווח לרשימה סגורה. סיבה לא מוכרת נרשמת כ־"other", ולכן
 * דפדפן לא יכול לרשום סיבה שלא הוגדרה (למשל "devtools" הישנה, שנמחקת).
 * @param {unknown} value
 * @returns {string}
 */
function cleanReason(value) {
  const reason = cleanText(value, MAX_TEXT).toLowerCase();
  return REPORT_REASONS.indexOf(reason) >= 0 ? reason : "other";
}

/**
 * האם הבקשה מגיעה מהאתר עצמו. Origin (או Referer כשאין Origin) חייב להתאים
 * ל־Host של הבקשה. זו הגנת CSRF — דף באתר אחר לא יכול לשלוח את הבקשה — ולא
 * הגנה מפני סקריפט, שיכול לשים את הכותרות בעצמו; שם ההגנה היא סיסמת המנהל.
 * @param {any} req
 * @returns {boolean}
 */
function isTrustedRequest(req) {
  const headers = req.headers || {};
  const host = String(headers["x-forwarded-host"] || headers.host || "").toLowerCase();
  if (!host) return false;
  const raw = String(headers.origin || headers.referer || "");
  if (!raw) return false;
  try {
    return new URL(raw).host.toLowerCase() === host;
  } catch (error) {
    logFailure("origin", error);
    return false;
  }
}

/**
 * גוף הבקשה חייב להיות JSON — טופס HTML מהאתר אחר לא יכול לשלוח את הכותרת
 * הזו, ולכן לא יכול לדווח או לנסות סיסמה בשם האתר.
 * @param {any} req
 * @returns {boolean}
 */
function isJsonRequest(req) {
  const headers = req.headers || {};
  return String(headers["content-type"] || "").toLowerCase().indexOf("application/json") === 0;
}

/**
 * האם הבקשה נושאת את סיסמת המנהל הנכונה.
 * @param {Record<string, unknown>} source
 * @returns {boolean}
 */
function isAdmin(source) {
  if (!ADMIN_PASSWORD) return false;
  const password = typeof source.password === "string" ? source.password : "";
  return password.length > 0 && password === ADMIN_PASSWORD;
}

/**
 * האם כתובת ה־IP מיצתה את ניסיונות הכניסה שלה בשעה האחרונה.
 * @param {RedisConfig} config
 * @param {string} ip
 * @returns {Promise<boolean>}
 */
async function tooManyAttempts(config, ip) {
  const results = await redis(config, [["GET", "login:" + ip]]);
  return Number(results[0] || 0) >= LOGIN_LIMIT;
}

/**
 * רושם ניסיון כניסה כושל, עם תפוגה של שעה.
 * @param {RedisConfig} config
 * @param {string} ip
 * @returns {Promise<void>}
 */
async function recordFailedLogin(config, ip) {
  await redis(config, [
    ["INCR", "login:" + ip],
    ["EXPIRE", "login:" + ip, String(LOGIN_TTL)]
  ]);
}

/**
 * כניסת מנהל: הסיסמה נבדקת כאן בלבד, וניסיונות כושלים נספרים לפי IP.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {any} res
 * @param {Record<string, unknown>} source
 * @returns {Promise<void>}
 */
async function handleLogin(config, req, res, source) {
  if (!ADMIN_PASSWORD) return send(res, 503, { ok: false, error: "disabled" });
  const ip = ipOf(req);
  if (await tooManyAttempts(config, ip)) {
    return send(res, 429, { ok: false, error: "attempts" });
  }
  if (!isAdmin(source)) {
    await recordFailedLogin(config, ip);
    return send(res, 403, { ok: false, error: "auth" });
  }
  await redis(config, [["DEL", "login:" + ip]]);
  return send(res, 200, { ok: true });
}

/**
 * האם כתובת ה־IP שלחה יותר דיווחים מהמותר בחלון הזמן הקרוב.
 * @param {RedisConfig} config
 * @param {string} ip
 * @returns {Promise<boolean>}
 */
async function tooManyReports(config, ip) {
  const results = await redis(config, [["GET", "rep:" + ip]]);
  return Number(results[0] || 0) >= REPORT_LIMIT;
}

/**
 * רושם דיווח רמאות אחד על כתובת ה־IP של הפונה.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {Record<string, unknown>} source
 * @returns {Promise<void>}
 */
async function reportCheat(config, req, source) {
  const ip = ipOf(req);
  if (!isUsableIp(ip)) return;
  if (await tooManyReports(config, ip)) return;
  const key = "cheat:" + ip;
  const now = new Date().toISOString();
  // HSETNX ולא HSET: הדיווח הראשון של אותה כתובת הוא הקובע, ולכן רמאי לא
  // יכול לשכתב את הסיבה (או את השם) של עצמו בדיווח הבא.
  await redis(config, [
    ["INCR", "rep:" + ip],
    ["EXPIRE", "rep:" + ip, String(REPORT_TTL)],
    ["HINCRBY", key, "count", "1"],
    ["HSETNX", key, "game", cleanGame(source.game)],
    ["HSETNX", key, "reason", cleanReason(source.reason)],
    ["HSETNX", key, "name", cleanText(source.name, MAX_NAME)],
    ["HSETNX", key, "player", cleanPlayer(source.player)],
    ["HSETNX", key, "first", now],
    ["HSET", key, "last", now],
    ["SADD", "cheaters", ip],
    ["EXPIRE", key, CHEAT_TTL]
  ]);
}

/**
 * הופך את התשובה השטוחה של HGETALL לרשומת רמאי.
 * @param {string} ip
 * @param {unknown} flat
 * @returns {CheatEntry|null}
 */
function toEntry(ip, flat) {
  if (!Array.isArray(flat)) return null;
  /** @type {CheatEntry} */
  const entry = { ip: ip, count: 0, first: "", last: "", game: "", reason: "", player: "", name: "" };
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const field = String(flat[i]);
    if (!(field in entry) || field === "ip") continue;
    entry[field] = String(flat[i + 1]);
  }
  entry.count = Number(entry.count) || 0;
  return entry;
}

/**
 * האם הרשומה נוצרה בבדיקה שהוסרה ולכן אינה ראיה לרמאות.
 * @param {CheatEntry|null} entry
 * @returns {boolean}
 */
function isStaleEntry(entry) {
  return entry !== null && entry.reason === STALE_REASON;
}

/**
 * מזהה אטום לרשומת רמאי: HMAC של כתובת ה־IP עם סוד השרת. המנהל מקבל מזהה
 * בלבד, ולכן כתובות של גולשים לא נחשפות בתשובת ה־API, בכלי הפיתוח או בלוג.
 * @param {string} ip
 * @returns {string} מזהה באורך 16 תווי hex, או מחרוזת ריקה כשאין IP
 */
function cheatId(ip) {
  if (!ip) return "";
  return require("node:crypto")
    .createHmac("sha256", "cheats:" + ADMIN_PASSWORD)
    .update(String(ip))
    .digest("hex")
    .slice(0, 16);
}

/**
 * הרשומה כפי שהיא יוצאת למנהל — בלי כתובת ה־IP.
 * @param {CheatEntry} entry
 * @returns {PublicCheatEntry}
 */
function publicEntry(entry) {
  return {
    id: cheatId(entry.ip),
    count: entry.count,
    first: entry.first,
    last: entry.last,
    game: entry.game,
    reason: entry.reason,
    player: entry.player,
    name: entry.name
  };
}

/**
 * מתרגם מזהה אטום בחזרה לכתובת ה־IP, כדי שאפשר יהיה להסיר רמאי בלי לחשוף
 * את הכתובת לדפדפן. המזהה מושווה מול הכתובות הרשומות, לא מפוענח חזרה.
 * @param {RedisConfig} config
 * @param {unknown} value
 * @returns {Promise<string>} כתובת ה־IP, או מחרוזת ריקה כשאין התאמה
 */
async function resolveCheatId(config, value) {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{16}$/.test(id)) return "";
  const members = await redis(config, [["SMEMBERS", "cheaters"]]);
  const ips = Array.isArray(members[0]) ? members[0].slice(0, MAX_REASONS) : [];
  for (const ip of ips) {
    if (cheatId(String(ip)) === id) return String(ip);
  }
  return "";
}

/**
 * האם כתובת ה־IP של הפונה רשומה כרמאי. רשומה שנוצרה בבדיקה שהוסרה נמחקת
 * כאן, כדי שמי שסומן בטעות לא יופנה לאליאקספרס.
 * @param {RedisConfig} config
 * @param {any} req
 * @returns {Promise<boolean>}
 */
async function isCheaterIp(config, req) {
  const ip = ipOf(req);
  if (!isUsableIp(ip)) return false;
  const results = await redis(config, [
    ["SISMEMBER", "cheaters", ip],
    ["HGETALL", "cheat:" + ip]
  ]);
  if (Number(results[0]) !== 1) return false;
  if (!isStaleEntry(toEntry(ip, results[1]))) return true;
  await forgetCheater(config, ip);
  return false;
}

/**
 * רשימת הרמאים, החדשים והחוזרים ביותר קודם.
 * @param {RedisConfig} config
 * @returns {Promise<CheatEntry[]>}
 */
async function listCheaters(config) {
  const members = await redis(config, [["SMEMBERS", "cheaters"]]);
  const ips = Array.isArray(members[0]) ? members[0].slice(0, MAX_REASONS) : [];
  if (!ips.length) return [];
  const rows = await redis(config, ips.map(ip => ["HGETALL", "cheat:" + ip]));
  return ips
    .map((ip, index) => toEntry(String(ip), rows[index]))
    .filter(entry => entry !== null)
    .sort((a, b) => b.count - a.count || String(b.last).localeCompare(String(a.last)));
}

/**
 * אוסף מפתחות לפי תבנית, בעמודים, כדי לא לחסום את Redis.
 * @param {RedisConfig} config
 * @param {string} pattern
 * @returns {Promise<string[]>}
 */
async function scanKeys(config, pattern) {
  const keys = [];
  let cursor = "0";
  for (let page = 0; page < SCAN_PAGES; page++) {
    const results = await redis(config, [["SCAN", cursor, "MATCH", pattern, "COUNT", "200"]]);
    const reply = results[0];
    if (!Array.isArray(reply)) break;
    cursor = String(reply[0]);
    if (Array.isArray(reply[1])) {
      reply[1].forEach(key => keys.push(String(key)));
    }
    if (cursor === "0") break;
  }
  return keys;
}

/**
 * מסיר שם מכל לוחות השבוע וכל הזמנים, או מזהה שחקן מכל השיאים האישיים.
 * @param {RedisConfig} config
 * @param {string} pattern
 * @param {string} member
 * @returns {Promise<number>} מספר הרשומות שנמחקו
 */
async function removeMember(config, pattern, member) {
  if (!member) return 0;
  const keys = await scanKeys(config, pattern);
  if (!keys.length) return 0;
  const results = await redis(config, keys.map(key => ["ZREM", key, member]));
  return results.reduce((total, value) => total + (Number(value) || 0), 0);
}

/**
 * מוחק שיאים של שם מסוים (ומהשיאים האישיים של אותו שחקן).
 * @param {RedisConfig} config
 * @param {Record<string, unknown>} source
 * @returns {Promise<number>}
 */
async function deleteEntry(config, source) {
  const name = cleanText(source.name, MAX_NAME);
  const player = cleanPlayer(source.player);
  if (!name && !player) return 0;
  const fromBoards = await removeMember(config, "lb:*", name);
  const fromAllTime = await removeMember(config, "all:*", name);
  const fromBests = await removeMember(config, "best:*", player);
  return fromBoards + fromAllTime + fromBests;
}

/**
 * מנטרל כתובת IP שהגיעה מהדפדפן ומגביל לאורך הקבוע.
 * @param {unknown} value
 * @returns {string}
 */
function cleanIp(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[^0-9a-fA-F:.]/g, "").slice(0, MAX_IP);
}

/**
 * מסיר רמאי מרשימת הרמאים ומוחק את רשומת הדיווחים שלו.
 * @param {RedisConfig} config
 * @param {unknown} value
 * @returns {Promise<number>} מספר הרשומות שנמחקו
 */
async function forgetCheater(config, value) {
  const ip = cleanIp(value);
  if (!ip || ip === "unknown") return 0;
  const results = await redis(config, [
    ["SREM", "cheaters", ip],
    ["DEL", "cheat:" + ip]
  ]);
  return results.reduce((total, result) => total + (Number(result) || 0), 0);
}

/**
 * מוחק את כל לוחות השבוע, לוחות כל הזמנים והשיאים האישיים של משחק אחד.
 * @param {RedisConfig} config
 * @param {unknown} gameValue
 * @returns {Promise<number>} מספר המפתחות שנמחקו
 */
async function clearGame(config, gameValue) {
  const game = cleanGame(gameValue);
  if (!game) return 0;
  const boards = await scanKeys(config, "lb:" + game + ":*");
  const allTime = await scanKeys(config, "all:" + game + ":*");
  const bests = await scanKeys(config, "best:" + game + ":*");
  const keys = boards.concat(allTime, bests);
  if (!keys.length) return 0;
  const results = await redis(config, keys.map(key => ["DEL", key]));
  return results.reduce((total, value) => total + (Number(value) || 0), 0);
}

/**
 * האם ההפנייה לאליאקספרס פעילה (ברירת המחדל היא פעילה).
 * @param {RedisConfig} config
 * @returns {Promise<boolean>}
 */
async function redirectEnabled(config) {
  const results = await redis(config, [["GET", "config:redirect"]]);
  return results[0] !== "off";
}

/**
 * משנה את הגדרת ההפנייה.
 * @param {RedisConfig} config
 * @param {unknown} value
 * @returns {Promise<boolean>} המצב אחרי השינוי
 */
async function setRedirect(config, value) {
  const enabled = value !== false && value !== "false" && value !== 0 && value !== "0";
  await redis(config, [["SET", "config:redirect", enabled ? "on" : "off"]]);
  return enabled;
}

/**
 * מטפל ב־POST: דיווח רמאות פתוח לכולם, שאר הפעולות למנהל בלבד.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {any} res
 * @param {Record<string, unknown>} source
 */
async function handlePost(config, req, res, source) {
  const action = cleanText(source.action, MAX_TEXT) || "report";
  if (action === "report") {
    await reportCheat(config, req, source);
    return send(res, 200, { ok: true });
  }
  if (action === "login") return await handleLogin(config, req, res, source);
  if (!isAdmin(source)) {
    if (!ADMIN_PASSWORD) return send(res, 503, { ok: false, error: "disabled" });
    return send(res, 403, { ok: false, error: "auth" });
  }
  if (action === "list") {
    const cheaters = (await listCheaters(config)).map(publicEntry);
    return send(res, 200, { ok: true, redirect: await redirectEnabled(config), cheaters: cheaters });
  }
  if (action === "delete-name") {
    const removed = await deleteEntry(config, source);
    return send(res, 200, { ok: true, removed: removed });
  }
  if (action === "forget-cheater") {
    const ip = await resolveCheatId(config, source.id);
    if (!ip) return send(res, 404, { ok: false, error: "entry" });
    await forgetCheater(config, ip);
    return send(res, 200, { ok: true });
  }
  if (action === "clear-scores") {
    const removed = await clearGame(config, source.game);
    return send(res, 200, { ok: true, removed: removed });
  }
  if (action === "redirect") {
    const redirect = await setRedirect(config, source.enabled);
    return send(res, 200, { ok: true, redirect: redirect });
  }
  return send(res, 400, { ok: false, error: "action" });
}

/**
 * מטפל ב־GET: רק ההגדרה הציבורית (וגם אם הפונה עצמו רשום כרמאי). רשימת
 * הרמאים אינה נגישה ב־GET, כדי שהיא לא תופיע בכתובות ובלוגים — היא מוחזרת
 * רק בפעולת "list" שמאחורי סיסמת המנהל.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {any} res
 * @param {Record<string, unknown>} source
 */
async function handleGet(config, req, res, source) {
  if (String(source.settings || "") !== "1") {
    return send(res, 403, { ok: false, error: "auth" });
  }
  const redirect = await redirectEnabled(config);
  const cheater = await isCheaterIp(config, req);
  return send(res, 200, { ok: true, redirect: redirect, cheater: cheater });
}

/**
 * נקודת הכניסה: מאמתת את הבקשה ומנתבת ל־GET או POST.
 * @param {any} req
 * @param {any} res
 */
module.exports = async function handler(req, res) {
  try {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return send(res, 405, { ok: false, error: "method" });
    }

    const config = redisConfig();
    if (!config) return send(res, 503, { ok: false, error: "storage" });

    if (method === "POST" && !isJsonRequest(req)) {
      return send(res, 415, { ok: false, error: "type" });
    }
    if (method === "POST" && !isTrustedRequest(req)) {
      return send(res, 403, { ok: false, error: "origin" });
    }

    const source = sourceOf(req);
    if (method === "POST") return await handlePost(config, req, res, source);
    return await handleGet(config, req, res, source);
  } catch (error) {
    logFailure("handler", error);
    return send(res, 500, { ok: false, error: "server" });
  }
};
