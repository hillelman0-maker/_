/*
 * api/scores.js — השיאים והטבלה השבועית של המשחקים, אונליין.
 *
 * רץ כ־Serverless Function בפרויקט Vercel (התיקייה api/ מזוהה אוטומטית,
 * הכתובת: /api/scores) ואין בו תלויות חיצוניות — רק fetch.
 *
 * אחסון: Upstash Redis דרך ה־REST API, אחרי חיבור Redis מתוך ה־Marketplace
 * של Vercel. משתני הסביבה (אחד מהזוגות, לפי איך שהחיבור מייצר אותם):
 *   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 *   KV_REST_API_URL + KV_REST_API_TOKEN
 * בלי משתנים אלה ה־API מחזיר 503, והמשחקים ממשיכים לעבוד מהאחסון המקומי.
 *
 * מבנה הנתונים ב־Redis:
 *   lb:<game>:<bucket>:<week> sorted set — שלושת השיאים של השבוע (member=שם, score=ניקוד)
 *   best:<game>:<bucket>      sorted set — השיא האישי (member=מזהה שחקן, score=ניקוד)
 *   all:<game>:<bucket>       sorted set — עשרת השיאים בכל הזמנים (member=שם, score=ניקוד)
 * ה־bucket בסנייק הוא המהירות ("160" וכו'), כדי שלכל מהירות שיא נפרד.
 *
 * API:
 *   GET  /api/scores?game=snake&board=160&buckets=230,160,110,70&player=p1
 *   POST /api/scores  {game, board, name?, score, player, token}
 * התשובה: {ok, week, day, top:[{name, score}], alltime:[{name, score}], rank,
 *           bests:{bucket: score}, token}
 *
 * הגנות על הכתיבה (POST):
 *   - כל תשובת GET נושאת `token` חתום ב־HMAC (SECRET בצד השרת) עם זמן
 *     ההתחלה `t` שנקבע בשרת. בלי טוקן תקין הכתיבה נדחית (403), ולכן בקשה
 *     עצמאית ב־curl/Postman בלי טעינת משחק אמיתית לא נכתבת.
 *   - השרת משווה את זמן המשחק שחלף מאז `t` לניקוד: כל משחק מגדיר כמה
 *     מילישניות מינימום נדרשות לכל נקודה מעל בונוס פתיחה (PLAY_RATE), ולכן
 *     ניקוד גבוה בשנייה נדחה (400 `time`) — אבל אירוע גדול ובודד, כמו שטר
 *     זהב בסנייק, לא נחשב רמאות. במבוך נבדק שהזמן שנשלח אינו עולה על הזמן
 *     שחלף.
 *   - הבקשה חייבת לבוא מאותו Host של האתר (Origin/Referer), עם
 *     Content-Type: application/json — דפדפן באתר אחר לא יכול לכתוב.
 *   - כל ניסיון כתיבה שנפסל (טוקן פסול, כותרת חיצונית, גוף לא־JSON, ניקוד או
 *     זמן שנדחו) נספר לפי IP ולפי סיבה. אחרי מספר ניסיונות חוזר
 *     (REJECT_LIMITS) הכתובת נרשמת אוטומטית כרמאית — בלי שום דיווח מהדפדפן.
 *     זה מה שהופך את הזיהוי מהרתעה מרצון לאכיפה של השרת: מי שמנקה
 *     localStorage, לא טוען את guard.js או מריץ סקריפט לא יכול למחוק רשומה
 *     שנכתבה מניסיונותיו שלו. הרשומה מופיעה בחלונית הניהול (api/cheats.js)
 *     עם סיבה "api-<סוג>", ואפשר להסיר אותה משם.
 *   - תקרת ניקוד לכל משחק, מכסת כתיבות לכל IP ותקרת שם.
 *   - הלוח (`board`) חייב להיות לוח אמיתי של המשחק, אחרת הכתיבה נדחית (400
 *     `board`): בסנייק "160" בלבד — הרי הניקוד נספר רק במהירות הרגילה —
 *     ובמבוך "default" או "sr25"/"sr50". בלי הבדיקה הזו אפשר ליצור מפתח Redis
 *     חדש (`all:<game>:<מפתח>`) לכל בקשה ולמלא את האחסון, ולכתוב ניקוד ללוח
 *     שלא קיים במשחק.
 *   - ניקוד שאינו אפשרי בחוקי המשחק נדחה (400 `score`): בסנייק כל שטר שווה
 *     10/20/50/100/200 ושטר זהב הוא כפולה של 150, ולכן ניקוד לגיטימי תמיד
 *     מתחלק ב־10. מספר שהומצא בקונסולה כמעט תמיד לא יתחלק ב־10.
 *
 * חלוקת האחריות בקובץ:
 *   חיטוי קלט  → cleanName / cleanBucket / cleanPlayer / cleanScore
 *   סשן        → issueToken / readToken / checkPlayTime / isTrustedRequest
 *   תשתית      → redisConfig / redis
 *   בנייה      → buildPipeline / buildResponse
 *   טיפול בבקשה → readScores / writeScore / handler (מנתב בלבד)
 */

const GAMES = ["snake", "tetris", "doodle", "runner", "maze"];
const MAX_SCORE = 10000000;
/**
 * תקרת ניקוד לכל משחק — הגנה מפני שליחת ניקוד מומצא ישירות ל־API. השרת לא
 * מריץ את המשחק, ולכן הדרך היחידה לבדוק ניקוד היא טווח סביר: כל ערך מעל
 * התקרה נדחה (400) ולא נכתב לשום לוח. התקרות נדיבות בכוונה, כדי שמשחק
 * אמיתי ארוך לא ייחסם.
 */
const MAX_SCORE_BY_GAME = {
  snake: 500000,
  tetris: 2000000,
  doodle: 300000,
  runner: 500000,
  maze: 9999500 // הניקוד הוא 10,000,000 פחות זמן הריצה במילישניות
};
const MAX_NAME = 14;
const MAX_IP = 64;
const BOARD_TTL = 60 * 60 * 24 * 10;
const ALL_BOARD_SIZE = 10;
const WRITE_LIMIT = 40;
const WRITE_TTL = 60 * 5;
const SESSION_TTL = 60 * 60 * 6;
const MIN_PLAYTIME = 3000;
const MAZE_SPEEDRUN_LIMITS = [25, 50];
const MAZE_INVERT = 10000000;
const MAZE_MIN_MS = 60000;
const MAX_STAGE = 50;
const CHEAT_TTL = 60 * 60 * 24 * 180;
/**
 * כמה ניסיונות כתיבה פסולים מאותו IP נדרשים כדי לסמן אותו כרמאי אוטומטית.
 * ניסיון עם טוקן פסול, מכותרת חיצונית או מגוף לא־JSON לא אמור לקרות לגולש
 * אמיתי בכלל, ולכן הסף נמוך; ניקוד או זמן שנדחו יכולים לקרות לשחקן טוב מאוד,
 * ולכן הסף שלהם גבוה יותר — וזה ההבדל בין "רמאי" ל"משחק מהיר".
 */
const REJECT_LIMITS = { session: 3, origin: 3, type: 3, board: 3, score: 6, time: 6 };
const REJECT_TTL = 60 * 60 * 24;
/**
 * קצב הזמן המינימלי לכל נקודה (msPerPoint), וכמה נקודות מותר לצבור מיד
 * בהתחלה בלי "לשלם" עליהן בזמן (burst). הבדיקה היא:
 *   elapsed >= max(0, score - burst) * msPerPoint
 *
 * ה־burst נדרש מפני שסנייק מחלק ניקוד בקפיצות ולא ברצף: שטר זהב של 200 שווה
 * 200 * 18 = 3,600 נקודות בפעימת משחק אחת (160 מ״ש), ובקצב המקסימלי של
 * 6.25 פעימות בשנייה זה עד 22,500 נקודות בשנייה — בלי שום רמאות. בדיקת זמן
 * לינארית בלי burst הייתה פוסלת משחק לגיטימי כזה (3,600 נקודות ב־5 שניות
 * דורשות 28.8 שניות לפי 8 מ״ש לנקודה). גם בטטריס ארבעה קווים ברמה גבוהה
 * שווים אלפי נקודות בבת אחת.
 *
 * כלומר: הערכים כאן לא נועדו לתפוס שחקן טוב, אלא ניקוד שנשלח בלי משחק בכלל.
 */
const PLAY_RATE = {
  snake: { msPerPoint: 2, burst: 5000 },
  tetris: { msPerPoint: 2, burst: 2000 },
  doodle: { msPerPoint: 5, burst: 0 },
  runner: { msPerPoint: 8, burst: 0 }
};
const SCORE_SECRET = (() => {
  const env = process.env || {};
  return String(env.SCORE_SECRET || env.ADMIN_PASSWORD || "boblil-games-score-2024");
})();

/**
 * @typedef {{url: string, token: string}} RedisConfig
 * @typedef {Array<string|number>} RedisCommand
 * @typedef {{bucket: string, index: number}} BestRead
 * @typedef {{game: string, board: string, player: string, source: Record<string, unknown>}} ParsedRequest
 */

/**
 * מדפיס שגיאה ללוג השרת — אסור לבלוע אותה בשקט, אחרת תקלה בתשתית
 * נראית כמו "אין נתונים".
 * @param {string} where
 * @param {unknown} error
 */
function logFailure(where, error) {
  console.error("[api/scores] " + where + " failed:", error);
}

/**
 * השבוע לפי שעון ישראל — מתחלף ביום ראשון בחצות אצל השחקנים, לא לפי UTC.
 * @returns {string} תאריך בפורמט YYYY-MM-DD
 */
function weekKey() {
  let stamp;
  try {
    stamp = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date());
  } catch (error) {
    logFailure("Intl.DateTimeFormat", error);
    stamp = new Date().toISOString().slice(0, 10);
  }
  const parts = stamp.split("-").map(Number);
  const start = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  return start.toISOString().slice(0, 10);
}

/**
 * מנטרל תווי בקרה ותווי HTML ומגביל אורך. השם מוצג בטבלה, ולכן גם אם שכבת
 * התצוגה תשתנה בעתיד ל־innerHTML, אין בו תגית שאפשר להריץ.
 * @param {unknown} value
 * @returns {string}
 */
function cleanName(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>"'`&]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
}

/**
 * ה־bucket הוא מהירות בסנייק ("160") או שם שחקן בראנר, ולכן אותיות עבריות
 * מותרות; אסורים רווח ונקודתיים (המפרידים במפתח של Redis) ואורך מעל 24 תווים.
 * @param {unknown} value
 * @returns {string} ה־bucket הנקי, או מחרוזת ריקה אם הוא פסול
 */
function cleanBucket(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 24) return "";
  return /^[\p{L}\p{N}_-]+$/u.test(trimmed) ? trimmed : "";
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
 * כתובת ה־IP של הפונה, מכותרות הפרוקסי של Vercel בלבד — אין שדה IP בגוף
 * הבקשה, אחרת אפשר לזייף אותו מהדפדפן. אותה כותרת בדיוק כמו ב־api/cheats.js,
 * אחרת רמאי שזוהה שם לא היה מזוהה כאן.
 * @param {any} req
 * @returns {string}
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
 * האם הפונה מיצה את מכסת הכתיבות שלו לחלון הזמן הקרוב. מונע הצפה של
 * כתיבות ניקוד אוטומטיות (כל כתיבה היא ניסיון לקבוע שיא).
 * @param {RedisConfig} config
 * @param {any} req
 * @returns {Promise<boolean>}
 */
async function tooManyWrites(config, req) {
  const key = "sub:" + ipOf(req);
  const results = await redis(config, [
    ["INCR", key],
    ["EXPIRE", key, String(WRITE_TTL)]
  ]);
  return Number(results[0] || 0) > WRITE_LIMIT;
}

/**
 * רושם ניסיון כתיבה שנפסל, ומסמן את הכתובת כרמאית כשהיא חוזרת על עצמה.
 * הרשומה נכתבת לאותם מפתחות של api/cheats.js (cheaters + cheat:<ip>), ולכן
 * היא מופיעה בחלונית הניהול בלי שום דיווח מהדפדפן. כשאין IP אמיתי אין מה
 * לרשום. שגיאת Redis לא מפילה את דחיית הבקשה — היא נרשמת ללוג.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {string} game
 * @param {string} reason
 * @returns {Promise<void>}
 */
async function noteRejection(config, req, game, reason) {
  const ip = ipOf(req);
  if (!ip || ip === "unknown") return;
  try {
    const counter = "reject:" + ip + ":" + reason;
    const results = await redis(config, [
      ["INCR", counter],
      ["EXPIRE", counter, String(REJECT_TTL)]
    ]);
    const hits = Number(results[0] || 0);
    if (hits !== (REJECT_LIMITS[reason] || 5)) return;
    const now = new Date().toISOString();
    const key = "cheat:" + ip;
    await redis(config, [
      ["SADD", "cheaters", ip],
      ["HINCRBY", key, "count", "1"],
      ["HSETNX", key, "reason", "api-" + reason],
      ["HSETNX", key, "game", game],
      ["HSETNX", key, "first", now],
      ["HSET", key, "last", now],
      ["EXPIRE", key, String(CHEAT_TTL)]
    ]);
    // בלי כתובת IP בלוג — הסימון עצמו מספיק כדי לדעת שקרה.
    console.warn("[api/scores] automatic cheat flag: " + reason + " x" + hits);
  } catch (error) {
    logFailure("noteRejection", error);
  }
}

/**
 * דוחה כתיבת ניקוד, ורושם את הניסיון לפני התשובה.
 * @param {RedisConfig} config
 * @param {any} req
 * @param {string} game
 * @param {any} res
 * @param {number} status
 * @param {string} reason
 * @returns {Promise<void>}
 */
async function rejectWrite(config, req, game, res, status, reason) {
  await noteRejection(config, req, game, reason);
  return send(res, status, { ok: false, error: reason });
}

/**
 * האם הפונה רשום כרמאי — api/cheats.js כותב את הסט הזה לפי IP.
 * @param {RedisConfig} config
 * @param {any} req
 * @returns {Promise<boolean>}
 */
async function isCheater(config, req) {
  const results = await redis(config, [["SISMEMBER", "cheaters", ipOf(req)]]);
  return Number(results[0]) === 1;
}

/**
 * האם הלוח הזה הוא לוח אמיתי של המשחק. הלקוח לא קובע אילו לוחות קיימים:
 * בסנייק ניקוד נספר רק במהירות הרגילה (160), בשאר המשחקים הלוח הוא "default",
 * ובמבוך יש גם "sr<מספר שלבים>" לפי הרשימה שבמשחק. לוח לא מוכר לא נכתב לשום
 * מקום, אחרת כל בקשה הייתה יוצרת מפתח חדש ב־Redis.
 * @param {string} game
 * @param {string} board
 * @returns {boolean}
 */
function isKnownBoard(game, board) {
  if (game === "maze") {
    if (board === "default") return true;
    const match = /^sr(\d{1,3})$/.exec(board);
    return match !== null && MAZE_SPEEDRUN_LIMITS.indexOf(Number(match[1])) >= 0;
  }
  if (game === "snake") return board === "160";
  return board === "default";
}

/**
 * האם הניקוד אפשרי בכלל לפי חוקי המשחק. בסנייק כל שטר שווה 10/20/50/100/200
 * ושטר זהב הוא כפולה של 150 לפחות (200 × 18 ואז ירידה של שישית בכל שנייה),
 * ולכן כל ניקוד לגיטימי מתחלק ב־10; ניקוד שאינו מתחלק ב־10 הומצא בקונסולה.
 * בשאר המשחקים הניקוד יכול להיות כל מספר שלם.
 * @param {string} game
 * @param {number} score
 * @returns {boolean}
 */
function fitsGameShape(game, score) {
  if (game === "snake") return score % 10 === 0;
  return true;
}

/**
 * תקרת הניקוד של משחק, או התקרה הכללית כשהמשחק לא מוכר.
 * @param {string} game
 * @returns {number}
 */
function cleanScoreCap(game) {
  return MAX_SCORE_BY_GAME[game] || MAX_SCORE;
}

/**
 * חותם טוקן סשן: גוף base64url + חתימת HMAC-SHA256. הגוף מכיל את המשחק,
 * מזהה השחקן, זמן ההתחלה (שנקבע בשרת) ומזהה אקראי לכל סשן.
 * @param {string} data
 * @returns {string}
 */
function signToken(data) {
  return require("node:crypto").createHmac("sha256", SCORE_SECRET).update(data).digest("hex");
}

/**
 * מנפיק טוקן סשן לשחקן במשחק. הטוקן לא ניתן לזיוף בלי SECRET, ולכן הלקוח לא
 * יכול לקבוע זמן התחלה מוקדם מדי כדי "להרוויח" זמן משחק.
 * @param {string} game
 * @param {string} player
 * @returns {string}
 */
function issueToken(game, player) {
  const payload = {
    g: game,
    p: player,
    t: Date.now(),
    n: Math.random().toString(36).slice(2, 10)
  };
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return data + "." + signToken(data);
}

/**
 * קורא טוקן סשן ומחזיר כמה מילישניות של משחק עברו מאז שהונפק, או -1 כשהטוקן
 * פסול, מזויף, שייך למשחק/שחקן אחרים או ישן מדי.
 * @param {unknown} value
 * @param {string} game
 * @param {string} player
 * @returns {number}
 */
function readToken(value, game, player) {
  if (typeof value !== "string" || value.length > 400) return -1;
  const parts = value.split(".");
  if (parts.length !== 2) return -1;
  let expected;
  try {
    expected = signToken(parts[0]);
  } catch (error) {
    logFailure("signToken", error);
    return -1;
  }
  if (expected.length !== parts[1].length) return -1;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ parts[1].charCodeAt(i);
  if (diff !== 0) return -1;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch (error) {
    logFailure("token payload", error);
    return -1;
  }
  if (!payload || payload.g !== game || payload.p !== player) return -1;
  const started = Number(payload.t);
  if (!Number.isFinite(started)) return -1;
  const elapsed = Date.now() - started;
  if (elapsed < 0 || elapsed > SESSION_TTL * 1000) return -1;
  return elapsed;
}

/**
 * האם זמן המשחק שחלף מאז הנפקת הטוקן מאפשר את הניקוד שנשלח. זו הבדיקה
 * שמונעת שליחת שיא גבוה מיד עם טעינת העמוד, ומבוססת על חוקי הניקוד של
 * המשחקים עצמם (במבוך הניקוד הוא זמן הפוך, ובספיד־ראן הזמן חייב להיות קטן
 * מהזמן שחלף).
 * @param {string} game
 * @param {string} board
 * @param {number} score
 * @param {number} elapsed
 * @returns {boolean}
 */
function checkPlayTime(game, board, score, elapsed) {
  if (elapsed < MIN_PLAYTIME) return false;
  if (game === "maze") {
    if (/^sr\d{1,3}$/.test(board)) {
      const ms = MAZE_INVERT - score;
      return ms >= MAZE_MIN_MS && ms <= elapsed;
    }
    return score <= MAX_STAGE;
  }
  const rule = PLAY_RATE[game] || { msPerPoint: 10, burst: 0 };
  return elapsed >= Math.max(0, score - rule.burst) * rule.msPerPoint;
}

/**
 * האם הבקשה מגיעה מהאתר עצמו. Origin (או Referer כשאין Origin) חייב להתאים
 * ל־Host של הבקשה. זו הגנת CSRF — דפדפן באתר אחר לא יכול לשלוח את הכתיבה —
 * ולא הגנה מפני סקריפט: כל סקריפט יכול לשים Origin, Host ו־Content-Type
 * בעצמו. מה שמונע ממנו לכתוב ניקוד הוא הטוקן החתום ובדיקת הזמן.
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
 * הזו, ולכן לא יכול לכתוב ניקוד בשם השחקן.
 * @param {any} req
 * @returns {boolean}
 */
function isJsonRequest(req) {
  const headers = req.headers || {};
  return String(headers["content-type"] || "").toLowerCase().indexOf("application/json") === 0;
}

/**
 * ממיר ניקוד למספר שלם חיובי, או 0 כשהערך פסול או מעל התקרה של אותו משחק.
 * @param {unknown} value
 * @param {string} game
 * @returns {number}
 */
function cleanScore(value, game) {
  const score = Math.round(Number(value));
  const cap = cleanScoreCap(game);
  if (!Number.isFinite(score) || score <= 0 || score > cap) return 0;
  return score;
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
 * מאחד query ו־body לאובייקט שטוח אחד.
 * @param {Record<string, unknown>} source
 * @returns {Record<string, unknown>}
 */
function flattenQuery(source) {
  const out = {};
  if (source && typeof source === "object") {
    Object.keys(source).forEach(key => {
      const value = source[key];
      out[key] = Array.isArray(value) ? value[0] : value;
    });
    return out;
  }
  return out;
}

/**
 * מחלץ את פרמטרי הבקשה מה־URL (וגם מ־req.query אם קיים).
 * @param {any} req
 * @returns {Record<string, unknown>}
 */
function queryOf(req) {
  if (req.query && typeof req.query === "object" && Object.keys(req.query).length > 0) {
    return flattenQuery(req.query);
  }
  const out = {};
  const url = new URL(req.url || "/", "http://localhost");
  url.searchParams.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * מפרש את גוף הבקשה ל־JSON, ומחזיר אובייקט ריק כשהוא פסול.
 * @param {any} req
 * @returns {Record<string, unknown>}
 */
function bodyOf(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body !== "string") return {};
  try {
    return JSON.parse(req.body);
  } catch (error) {
    logFailure("JSON.parse(body)", error);
    return {};
  }
}

/**
 * מפרש ומנטרל את כל שדות הבקשה במקום אחד.
 * @param {any} req
 * @param {string} method
 * @returns {ParsedRequest}
 */
function parseRequest(req, method) {
  const query = queryOf(req);
  const source = method === "POST" ? Object.assign(query, bodyOf(req)) : query;
  const game = String(source.game || "").trim();
  const isKnownGame = GAMES.indexOf(game) >= 0;
  return {
    game: isKnownGame ? game : "",
    board: cleanBucket(source.board || "default"),
    player: cleanPlayer(source.player || ""),
    source: source
  };
}

/**
 * "a,b,c" → מערך bucket-ים נקיים, כשהלוח של הבקשה עצמה תמיד נכלל.
 * @param {Record<string, unknown>} source
 * @param {string} board
 * @returns {string[]}
 */
function bucketsOf(source, board) {
  const raw = typeof source.buckets === "string" ? source.buckets : "";
  const list = [];
  raw.split(",").forEach(part => {
    const bucket = cleanBucket(part);
    if (bucket && list.indexOf(bucket) < 0) list.push(bucket);
  });
  if (list.indexOf(board) < 0) list.unshift(board);
  return list.slice(0, 6);
}

/**
 * בונה את כל פקודות ה־Redis של הבקשה ב־pipeline אחד: כתיבה (אם יש ניקוד),
 * קריאת השיאים האישיים, וקריאת שלושת המקומות בטבלה.
 * @param {{game: string, board: string, week: string, player: string, name: string, score: number, wanted: string[]}} input
 * @returns {{commands: RedisCommand[], bestReads: BestRead[], topAt: number, allAt: number, rankAt: number}}
 */
function buildPipeline(input) {
  const commands = [];
  const bestReads = [];
  let rankAt = -1;

  // GT = רק שיא גבוה יותר מחליף את הקודם, כך אותו שם לא תופס שני מקומות
  if (input.score) {
    if (input.player) {
      commands.push(["ZADD", bestKey(input.game, input.board), "GT", "CH", String(input.score), input.player]);
    }
    if (input.name) {
      const boardKeyName = boardKey(input.game, input.board, input.week);
      commands.push(["ZADD", boardKeyName, "GT", "CH", String(input.score), input.name]);
      rankAt = commands.length;
      commands.push(["ZREVRANK", boardKeyName, input.name]);
      // נשארים רק שלושת הראשונים
      commands.push(["ZREMRANGEBYRANK", boardKeyName, "0", "-4"]);
      commands.push(["EXPIRE", boardKeyName, String(BOARD_TTL)]);

      // לוח כל הזמנים אינו פג לעולם, ולכן נשמרות בו רק עשר הרשומות הראשונות
      const allKeyName = allTimeKey(input.game, input.board);
      commands.push(["ZADD", allKeyName, "GT", "CH", String(input.score), input.name]);
      commands.push(["ZREMRANGEBYRANK", allKeyName, "0", String(-(ALL_BOARD_SIZE + 1))]);
    }
  }

  if (input.player) {
    input.wanted.forEach(bucket => {
      bestReads.push({ bucket: bucket, index: commands.length });
      commands.push(["ZSCORE", bestKey(input.game, bucket), input.player]);
    });
  }

  const topAt = commands.length;
  commands.push(["ZREVRANGE", boardKey(input.game, input.board, input.week), "0", "2", "WITHSCORES"]);

  const allAt = commands.length;
  commands.push([
    "ZREVRANGE", allTimeKey(input.game, input.board),
    "0", String(ALL_BOARD_SIZE - 1), "WITHSCORES"
  ]);

  return { commands: commands, bestReads: bestReads, topAt: topAt, allAt: allAt, rankAt: rankAt };
}

/**
 * WITHSCORES מגיע כמערך שטוח: [שם, ניקוד, שם, ניקוד...].
 * @param {unknown} result
 * @param {number} [limit] מספר השורות המקסימלי (ברירת מחדל: שלושת השבוע)
 * @returns {Array<{name: string, score: number}>}
 */
function toTop(result, limit) {
  if (!Array.isArray(result)) return [];
  const list = [];
  for (let i = 0; i + 1 < result.length; i += 2) {
    const score = Number(result[i + 1]);
    if (!Number.isFinite(score)) continue;
    list.push({ name: String(result[i]), score: score });
  }
  return list.slice(0, limit || 3);
}

/**
 * הופך את תוצאות ה־pipeline ל־DTO שהלקוח מקבל.
 * @param {string} week
 * @param {Array<unknown>} results
 * @param {BestRead[]} bestReads
 * @param {number} topAt
 * @param {number} allAt
 * @param {number} rankAt
 * @returns {Record<string, unknown>}
 */
function buildResponse(week, results, bestReads, topAt, allAt, rankAt) {
  const bests = {};
  bestReads.forEach(entry => {
    const value = Number(results[entry.index]);
    if (Number.isFinite(value) && value > 0) bests[entry.bucket] = value;
  });
  const rankValue = rankAt >= 0 ? Number(results[rankAt]) : NaN;
  return {
    ok: true,
    week: week,
    day: week,
    top: toTop(results[topAt]),
    alltime: toTop(results[allAt], ALL_BOARD_SIZE),
    rank: Number.isFinite(rankValue) ? rankValue + 1 : null,
    bests: bests
  };
}

/**
 * כותב את הרשומה ומחזיר את התשובה: שלושת הראשונים, הדירוג והשיאים האישיים.
 * @param {RedisConfig} config
 * @param {ParsedRequest} request
 * @param {any} res
 */
async function readScores(config, request, res) {
  const week = weekKey();
  const wanted = bucketsOf(request.source, request.board);
  const pipeline = buildPipeline({
    game: request.game, board: request.board, week: week, player: request.player,
    name: "", score: 0, wanted: wanted
  });
  const results = await redis(config, pipeline.commands);
  const payload = buildResponse(
    week, results, pipeline.bestReads, pipeline.topAt, pipeline.allAt, pipeline.rankAt
  );
  // הטוקן מונפק כאן, בזמן טעינת המשחק, וזה מה שמאפשר לשרת לדעת כמה זמן
  // באמת שוחקו לפני שהניקוד נשלח.
  if (request.player) payload.token = issueToken(request.game, request.player);
  return send(res, 200, payload);
}

/**
 * רושם ניקוד חדש (אם יש) ומחזיר את התשובה. ניקוד של רמאי לא נכתב בכלל —
 * לא לטבלה השבועית ולא לשיא האישי. בקשה בלי מזהה שחקן, עם ניקוד מחוץ לטווח
 * הסביר של המשחק, או מעל מכסת הכתיבות של ה־IP נדחית ולא נכתבת.
 * @param {RedisConfig} config
 * @param {ParsedRequest} request
 * @param {any} req
 * @param {any} res
 */
async function writeScore(config, request, req, res) {
  const game = request.game;
  if (!request.player) return await rejectWrite(config, req, game, res, 400, "player");
  const score = cleanScore(request.source.score, game);
  if (!score || !fitsGameShape(game, score)) {
    return await rejectWrite(config, req, game, res, 400, "score");
  }
  // שם בטבלה נכתב רק על לוח אמיתי. שיא אישי (בלי שם) יכול להישמר גם על
  // "לוח" אישי, כמו זה של הראנר, שאינו מופיע בשום טבלה ציבורית.
  if (cleanName(request.source.name) && !isKnownBoard(game, request.board)) {
    return await rejectWrite(config, req, game, res, 400, "board");
  }
  const elapsed = readToken(request.source.token, game, request.player);
  if (elapsed < 0) return await rejectWrite(config, req, game, res, 403, "session");
  if (!checkPlayTime(game, request.board, score, elapsed)) {
    return await rejectWrite(config, req, game, res, 400, "time");
  }
  if (await tooManyWrites(config, req)) return send(res, 429, { ok: false, error: "rate" });

  // רמאי לא נכתב לשום לוח וגם לא לשיא האישי שלו: הדיווח עליו לא אמור לעזור לו.
  const cheater = await isCheater(config, req);
  const week = weekKey();
  const pipeline = buildPipeline({
    game: request.game, board: request.board, week: week, player: request.player,
    name: cheater ? "" : cleanName(request.source.name),
    score: cheater ? 0 : score,
    wanted: cheater ? [] : [request.board]
  });
  const results = await redis(config, pipeline.commands);
  return send(res, 200, buildResponse(
    week, results, pipeline.bestReads, pipeline.topAt, pipeline.allAt, pipeline.rankAt
  ));
}

/**
 * מחזיר את הלוח של השבוע.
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
 * מפתח הלוח השבועי של אותו bucket.
 * @param {string} game
 * @param {string} bucket
 * @param {string} day
 * @returns {string}
 */
function boardKey(game, bucket, day) {
  return "lb:" + game + ":" + bucket + ":" + day;
}

/**
 * מפתח השיאים האישיים של אותו bucket.
 * @param {string} game
 * @param {string} bucket
 * @returns {string}
 */
function bestKey(game, bucket) {
  return "best:" + game + ":" + bucket;
}

/**
 * מפתח לוח כל הזמנים של אותו bucket — בלי TTL, נשמר עד מחיקה יזומה.
 * @param {string} game
 * @param {string} bucket
 * @returns {string}
 */
function allTimeKey(game, bucket) {
  return "all:" + game + ":" + bucket;
}

/**
 * נקודת הכניסה: מאמתת את הבקשה ומנתבת לקריאה או לכתיבה.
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

    // ה־player תמיד מגיע ב־query, גם ב־POST, ולכן parseRequest מאחד את שניהם
    const request = parseRequest(req, method);
    if (!request.game) return send(res, 400, { ok: false, error: "game" });
    if (!request.board) return send(res, 400, { ok: false, error: "board" });

    if (method === "POST") {
      if (!isJsonRequest(req)) return await rejectWrite(config, req, request.game, res, 415, "type");
      if (!isTrustedRequest(req)) return await rejectWrite(config, req, request.game, res, 403, "origin");
      return await writeScore(config, request, req, res);
    }
    return await readScores(config, request, res);
  } catch (error) {
    logFailure("handler", error);
    return send(res, 500, { ok: false, error: "server" });
  }
};
