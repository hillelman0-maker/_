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
 * ה־bucket בסנייק הוא המהירות ("160" וכו'), כדי שלכל מהירות שיא נפרד.
 *
 * API:
 *   GET  /api/scores?game=snake&board=160&buckets=230,160,110,70&player=p1
 *   POST /api/scores  {game, board, name?, score, player}
 * התשובה: {ok, week, day, top:[{name, score}], rank, bests:{bucket: score}}
 *
 * חלוקת האחריות בקובץ:
 *   חיטוי קלט  → cleanName / cleanBucket / cleanPlayer / cleanScore
 *   תשתית      → redisConfig / redis
 *   בנייה      → buildPipeline / buildResponse
 *   טיפול בבקשה → readScores / writeScore / handler (מנתב בלבד)
 */

const GAMES = ["snake", "tetris", "doodle", "runner", "maze"];
const MAX_SCORE = 10000000;
const MAX_NAME = 14;
const MAX_IP = 64;
const BOARD_TTL = 60 * 60 * 24 * 10;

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
 * מנטרל תווי בקרה ומגביל אורך.
 * @param {unknown} value
 * @returns {string}
 */
function cleanName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME);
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
 * הבקשה, אחרת אפשר לזייף אותו מהדפדפן.
 * @param {any} req
 * @returns {string}
 */
function ipOf(req) {
  const headers = req.headers || {};
  const forwarded = String(headers["x-forwarded-for"] || headers["x-real-ip"] || "");
  const first = forwarded.split(",")[0].trim();
  const raw = first || String((req.socket && req.socket.remoteAddress) || "");
  const clean = raw.replace(/[^0-9a-fA-F:.]/g, "").slice(0, MAX_IP);
  return clean || "unknown";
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
 * ממיר ניקוד למספר שלם חיובי, או 0 כשהערך פסול.
 * @param {unknown} value
 * @returns {number}
 */
function cleanScore(value) {
  const score = Math.round(Number(value));
  if (!Number.isFinite(score) || score <= 0 || score > MAX_SCORE) return 0;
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
 * @returns {{commands: RedisCommand[], bestReads: BestRead[], topAt: number, rankAt: number}}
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

  return { commands: commands, bestReads: bestReads, topAt: topAt, rankAt: rankAt };
}

/**
 * WITHSCORES מגיע כמערך שטוח: [שם, ניקוד, שם, ניקוד...].
 * @param {unknown} result
 * @returns {Array<{name: string, score: number}>}
 */
function toTop(result) {
  if (!Array.isArray(result)) return [];
  const list = [];
  for (let i = 0; i + 1 < result.length; i += 2) {
    const score = Number(result[i + 1]);
    if (!Number.isFinite(score)) continue;
    list.push({ name: String(result[i]), score: score });
  }
  return list.slice(0, 3);
}

/**
 * הופך את תוצאות ה־pipeline ל־DTO שהלקוח מקבל.
 * @param {string} week
 * @param {Array<unknown>} results
 * @param {BestRead[]} bestReads
 * @param {number} topAt
 * @param {number} rankAt
 * @returns {Record<string, unknown>}
 */
function buildResponse(week, results, bestReads, topAt, rankAt) {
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
  return send(res, 200, buildResponse(week, results, pipeline.bestReads, pipeline.topAt, pipeline.rankAt));
}

/**
 * רושם ניקוד חדש (אם יש) ומחזיר את התשובה. ניקוד של רמאי לא נכתב לטבלה
 * השבועית (השם נשאר ריק) — רק השיא האישי שלו מתעדכן.
 * @param {RedisConfig} config
 * @param {ParsedRequest} request
 * @param {any} req
 * @param {any} res
 */
async function writeScore(config, request, req, res) {
  const score = cleanScore(request.source.score);
  if (!score) return send(res, 400, { ok: false, error: "score" });

  const cheater = await isCheater(config, req);
  const week = weekKey();
  const pipeline = buildPipeline({
    game: request.game, board: request.board, week: week, player: request.player,
    name: cheater ? "" : cleanName(request.source.name), score: score, wanted: [request.board]
  });
  const results = await redis(config, pipeline.commands);
  return send(res, 200, buildResponse(week, results, pipeline.bestReads, pipeline.topAt, pipeline.rankAt));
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

    if (method === "POST") return await writeScore(config, request, req, res);
    return await readScores(config, request, res);
  } catch (error) {
    logFailure("handler", error);
    return send(res, 500, { ok: false, error: "server" });
  }
};
