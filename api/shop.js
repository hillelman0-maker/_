/*
 * api/shop.js — קטלוג המוצרים של משחק ההוצאות (spend.html).
 *
 * רץ כ־Serverless Function בפרויקט Vercel (הכתובת: /api/shop), בלי תלויות
 * חיצוניות — רק fetch, כמו api/scores.js ו־api/cheats.js. האחסון הוא אותו
 * Upstash Redis (UPSTASH_REDIS_REST_URL/TOKEN או KV_REST_API_URL/TOKEN);
 * בלי חיבור מחזירים 503 והדפדפן ממשיך לעבוד עם הקטלוג המקומי שלו.
 *
 * מבנה הנתונים ב־Redis:
 *   shop:catalog  string — JSON של מערך מוצרים [{id, name, price, image}]
 *
 * ה־GET פתוח לכל קורא (הקטלוג מוצג לכולם), וה־POST למנהל בלבד לפי הטוקן.
 *
 * API:
 *   GET  /api/shop                  → {ok, products:[...]}
 *   POST /api/shop {token, products} → {ok, products:[...]}
 */

const ADMIN_TOKEN = "hifridma";
const CATALOG_KEY = "shop:catalog";
const MAX_PRODUCTS = 40;
const MAX_NAME = 40;
const MAX_ID = 40;
const MAX_PRICE = 1000000000;
const MAX_IMAGE = 400000;
const MAX_PAYLOAD = 900000;

/**
 * @typedef {{url: string, token: string}} RedisConfig
 * @typedef {Array<string|number>} RedisCommand
 * @typedef {{id: string, name: string, price: number, image: string}} Product
 */

/**
 * מדפיס שגיאה ללוג השרת — תקלה בתשתית לא נראית כמו "אין מוצרים".
 * @param {string} where
 * @param {unknown} error
 */
function logFailure(where, error) {
  console.error("[api/shop] " + where + " failed:", error);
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
  res.end(payload === null ? "" : JSON.stringify(payload));
}

/**
 * מאחד query ו־body לאובייקט אחד.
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
 * האם הבקשה נושאת את טוקן המנהל.
 * @param {Record<string, unknown>} source
 * @returns {boolean}
 */
function isAdmin(source) {
  return String(source.token || "") === ADMIN_TOKEN;
}

/**
 * מזהה מוצר קבוע: אותיות, ספרות, מקף וקו תחתון.
 * @param {unknown} value
 * @returns {string}
 */
function cleanId(value) {
  const id = cleanText(value, MAX_ID);
  return /^[a-zA-Z0-9_-]{1,40}$/.test(id) ? id : "";
}

/**
 * מחיר בשקלים שלמים, בין 1 למיליארד.
 * @param {unknown} value
 * @returns {number} 0 כשהמחיר אינו חוקי
 */
function cleanPrice(value) {
  const price = Math.floor(Number(value));
  if (!isFinite(price) || price < 1 || price > MAX_PRICE) return 0;
  return price;
}

/**
 * תמונת מוצר מוטמעת (data URL) או תמונת ברירת מחדל של האתר.
 * ה־src מוצג בתוך <img>, ולכן המותר הוא רק תווי data URL בטוחים.
 * @param {unknown} value
 * @returns {string}
 */
function cleanImage(value) {
  if (typeof value !== "string") return "";
  const image = value.slice(0, MAX_IMAGE);
  if (!/^data:image\/[a-z0-9.+-]{2,20}(;base64)?,[A-Za-z0-9+/=%._~!*'()\-]+$/i.test(image)) return "";
  return image;
}

/**
 * ממיר מוצר מהבקשה למוצר נקי, או null כשהוא חסר שדות חובה.
 * @param {unknown} raw
 * @returns {Product|null}
 */
function cleanProduct(raw) {
  if (!raw || typeof raw !== "object") return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const id = cleanId(source.id);
  const name = cleanText(source.name, MAX_NAME);
  const price = cleanPrice(source.price);
  if (!id || !name || !price) return null;
  return { id: id, name: name, price: price, image: cleanImage(source.image) };
}

/**
 * ממיר את רשימת המוצרים מהבקשה לרשימה נקייה, בלי מזהים כפולים.
 * @param {unknown} value
 * @returns {Product[]}
 */
function cleanCatalog(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const products = [];
  value.slice(0, MAX_PRODUCTS).forEach(raw => {
    const product = cleanProduct(raw);
    if (!product || seen.has(product.id)) return;
    seen.add(product.id);
    products.push(product);
  });
  return products;
}

/**
 * קורא את הקטלוג השמור. ערך חסר או פגום נקרא כמו קטלוג ריק.
 * @param {RedisConfig} config
 * @returns {Promise<Product[]>}
 */
async function readCatalog(config) {
  const results = await redis(config, [["GET", CATALOG_KEY]]);
  if (typeof results[0] !== "string" || !results[0]) return [];
  try {
    return cleanCatalog(JSON.parse(results[0]));
  } catch (error) {
    logFailure("JSON.parse(catalog)", error);
    return [];
  }
}

/**
 * שומר את הקטלוג אחרי בדיקת גודל, כדי לא לחרוג ממגבלת הערך של Redis.
 * @param {RedisConfig} config
 * @param {Product[]} products
 * @returns {Promise<boolean>} false כשהקטלוג גדול מדי ולא נשמר
 */
async function writeCatalog(config, products) {
  const payload = JSON.stringify(products);
  if (payload.length > MAX_PAYLOAD) return false;
  await redis(config, [["SET", CATALOG_KEY, payload]]);
  return true;
}

/**
 * מטפל ב־POST: שמירת הקטלוג למנהל בלבד.
 * @param {RedisConfig} config
 * @param {any} res
 * @param {Record<string, unknown>} source
 */
async function handlePost(config, res, source) {
  if (!isAdmin(source)) return send(res, 403, { ok: false, error: "auth" });
  const products = cleanCatalog(source.products);
  const saved = await writeCatalog(config, products);
  if (!saved) return send(res, 413, { ok: false, error: "too-large" });
  return send(res, 200, { ok: true, products: products });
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

    const source = sourceOf(req);
    if (method === "POST") return await handlePost(config, res, source);
    const products = await readCatalog(config);
    return send(res, 200, { ok: true, products: products });
  } catch (error) {
    logFailure("handler", error);
    return send(res, 500, { ok: false, error: "server" });
  }
};
