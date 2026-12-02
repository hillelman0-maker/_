/*
 * scores.js — שכבת השיאים המשותפת לכל המשחקים (צד הלקוח בלבד).
 *
 * תפקיד הקובץ: לשלוח בקשות HTTP לשרת (api/scores.js) ולהחזיר את התשובה.
 * אין כאן שום חוק משחק, שום חישוב ניקוד ושום גישה ל־DOM — רק חוזה ה־API.
 *
 * כל משחק קורא ל־OnlineScores.get(...) בטעינה, ל־OnlineScores.submit(...)
 * כששחקן נרשם לטבלה, ול־OnlineScores.best(...) בסוף סיבוב. השרת הוא מקור
 * האמת, והתשובה נכתבת חזרה לאחסון המקומי של אותו משחק.
 *
 * אם השרת לא זמין (הרצה מקומית, רשת חסומה, אין Redis מחובר) הפונקציות
 * מחזירות null — והמשחק ממשיך לעבוד מהאחסון בדפדפן בלבד.
 */

(function () {
  "use strict";

  /**
   * @typedef {"snake"|"tetris"|"doodle"|"runner"|"maze"} GameName
   */

  /**
   * שאילתת קריאה (GET).
   * @typedef {Object} ScoreQuery
   * @property {GameName} game  מזהה המשחק
   * @property {string}   board הלוח (בסנייק: המהירות)
   * @property {string[]} [buckets] לוחות נוספים לקריאת שיאים אישיים
   */

  /**
   * שורה בודדת בטבלת השיאים — ה־DTO שהשרת מחזיר.
   * @typedef {Object} ScoreEntry
   * @property {string} name
   * @property {number} score
   */

  /**
   * תשובת השרת.
   * @typedef {Object} ScoreResponse
   * @property {boolean} ok
   * @property {string} [week]
   * @property {string} [day]
   * @property {ScoreEntry[]} [top] שלושת השיאים של השבוע
   * @property {ScoreEntry[]} [alltime] עשרת השיאים בכל הזמנים
   * @property {number|null} [rank]
   * @property {Object<string, number>} [bests]
   * @property {string} [token] טוקן סשן חתום — נדרש בכל כתיבת ניקוד
   */

  /**
   * גוף הבקשה שנשלח ב־POST — רק השדות שהשרת צריך.
   * @typedef {Object} ScoreSubmission
   * @property {GameName} game
   * @property {string} board
   * @property {string} [name]
   * @property {number} score
   * @property {string} [token]
   */

  const ENDPOINT = "api/scores";
  const PLAYER_KEY = "scores:player";

  /** @type {string} */
  let cachedPlayerId = "";

  /**
   * טוקן הסשן שהונפק על ידי השרת لكل משחק. הוא נשלח עם כל כתיבת ניקוד,
   * והשרת מסיק ממנו כמה זמן המשחק רץ — בלי טוקן הכתיבה נדחית.
   * @type {Object<string, string>}
   */
  const sessionTokens = Object.create(null);

  /**
   * מדווח על כשל שלא מפיל את המשחק. לא בולעים שגיאה בשקט — היא נרשמת
   * ל־console כדי שאפשר יהיה לאבחן אותה, והמשחק ממשיך מהאחסון המקומי.
   * @param {string} where
   * @param {unknown} error
   */
  function reportFailure(where, error) {
    if (typeof console !== "undefined" && console.warn) {
      console.warn("[scores] " + where + " failed:", error);
    }
  }

  /**
   * קורא את המזהה השמור בדפדפן.
   * @returns {string} המזהה, או מחרוזת ריקה כשאין אחסון זמין
   */
  function readStoredPlayerId() {
    try {
      return localStorage.getItem(PLAYER_KEY) || "";
    } catch (error) {
      reportFailure("localStorage.getItem", error);
      return "";
    }
  }

  /**
   * יוצר מזהה חדש וקבוע לדפדפן הזה.
   * @returns {string}
   */
  function createPlayerId() {
    return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  /**
   * שומר את המזהה so שישוב בביקור הבא.
   * @param {string} id
   */
  function savePlayerId(id) {
    try {
      localStorage.setItem(PLAYER_KEY, id);
    } catch (error) {
      reportFailure("localStorage.setItem", error);
    }
  }

  /**
   * מזהה קבוע לדפדפן הזה — מזהה את השיא האישי, לא את השם שמוצג בטבלה.
   * @returns {string}
   */
  function playerId() {
    if (!cachedPlayerId) {
      cachedPlayerId = readStoredPlayerId() || createPlayerId();
      savePlayerId(cachedPlayerId);
    }
    return cachedPlayerId;
  }

  /**
   * מוסיף את הפרמטרים הרלוונטיים ל־URL, כולל מזהה השחקן.
   * @param {Record<string, unknown>} params
   * @returns {string|null} כתובת מלאה, או null כשאין דפדפן תקין
   */
  function buildRequestUrl(params) {
    let url;
    try {
      url = new URL(ENDPOINT, document.baseURI);
    } catch (error) {
      reportFailure("URL", error);
      return null;
    }
    Object.keys(params).forEach(function (key) {
      const value = params[key];
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    });
    url.searchParams.set("player", playerId());
    return url.toString();
  }

  /**
   * בונה את אפשרויות ה־fetch לפי סוג הבקשה.
   * @param {ScoreSubmission|null} body
   * @returns {RequestInit}
   */
  function buildRequestOptions(body) {
    if (!body) return { method: "GET", cache: "no-store" };
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    };
  }

  /**
   * ממיר ניקוד למספר שלם חיובי, או null כשהערך פסול (NaN, שלילי, אינסוף).
   * השרת בודק שוב ומגביל לתקרה של המשחק — זו רק הגנה כפולה בדפדפן.
   * @param {unknown} value
   * @returns {number|null}
   */
  function validScore(value) {
    const score = Math.round(Number(value));
    if (!Number.isFinite(score) || score <= 0) return null;
    return score;
  }

  /**
   * זוכר את הטוקן שהשרת החזיר, לפי שם המשחק.
   * @param {unknown} game
   * @param {unknown} token
   */
  function rememberToken(game, token) {
    if (typeof game === "string" && typeof token === "string" && token) {
      sessionTokens[game] = token;
    }
  }

  /**
   * הטוקן של המשחק, או מחרוזת ריקה כשלא הונפק (למשל אין שרת).
   * @param {string} game
   * @returns {string}
   */
  function tokenFor(game) {
    return sessionTokens[game] || "";
  }

  /**
   * שולח בקשה לשרת ומנרמל את התשובה.
   * @param {Record<string, unknown>} params
   * @param {ScoreSubmission|null} [body]
   * @returns {Promise<ScoreResponse|null>} התשובה, או null כשהשרת לא זמין
   */
  async function ask(params, body) {
    if (typeof fetch !== "function") return null;

    const url = buildRequestUrl(params);
    if (!url) return null;

    try {
      const response = await fetch(url, buildRequestOptions(body || null));
      if (!response.ok) {
        reportFailure("http " + response.status, url);
        return null;
      }
      const data = await response.json();
      if (data && data.ok) rememberToken(data.game || params.game, data.token);
      return data && data.ok ? data : null;
    } catch (error) {
      reportFailure("fetch", error);
      return null;
    }
  }

  window.OnlineScores = {
    playerId,

    /**
     * טבלת השיאים + השיאים האישיים ללוחות המבוקשים.
     * @param {GameName} game
     * @param {string} board
     * @param {string[]} [buckets] רשימת מפתחות השיא (בסנייק: המהירויות)
     * @returns {Promise<ScoreResponse|null>}
     */
    get: function (game, board, buckets) {
      return ask({
        game: game,
        board: board,
        buckets: (buckets || []).join(",")
      }, null);
    },

    /**
     * רישום שם בטבלה (וגם עדכון השיא האישי).
     * @param {GameName} game
     * @param {string} board
     * @param {string} name
     * @param {number} score
     * @returns {Promise<ScoreResponse|null>}
     */
    submit: function (game, board, name, score) {
      const value = validScore(score);
      if (value === null) return Promise.resolve(null);
      /** @type {ScoreSubmission} */
      const submission = {
        game: game, board: board, name: name, score: value, token: tokenFor(game)
      };
      return ask({ game: game, board: board }, submission);
    },

    /**
     * עדכון השיא האישי בלבד, בלי להיכנס לטבלה.
     * @param {GameName} game
     * @param {string} board
     * @param {number} score
     * @returns {Promise<ScoreResponse|null>}
     */
    best: function (game, board, score) {
      const value = validScore(score);
      if (value === null) return Promise.resolve(null);
      /** @type {ScoreSubmission} */
      const submission = { game: game, board: board, score: value, token: tokenFor(game) };
      return ask({ game: game, board: board }, submission);
    }
  };
})();
