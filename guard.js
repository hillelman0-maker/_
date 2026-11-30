/*
 * guard.js — זיהוי רמאות והפניית הלחיצה השלישית לאליאקספרס.
 *
 * תפקיד הקובץ: לדווח לשרת (api/cheats.js) על שחקן שפתח כלי פיתוח או החליף
 * פונקציות של המשחק, ולסמן אותו כרמאי. רק מי שסומן כרמאי (מקומית או לפי ה־IP
 * ששמור בשרת) נספרות לו הלחיצות — כל לחיצה שלישית מפנה לאליאקספרס, וזה קורה
 * רק כל עוד המנהל לא כיבה את זה בחלונית הניהול (admin.js קורא ל־GameGuard).
 *
 * הדיווח נשלח עם מזהה השחקן והשם השמור; השרת מוסיף את כתובת ה־IP שלו, כי
 * מהדפדפן אי אפשר לדעת אותה. אין כאן חוקי משחק ואין ציור — רק קלט ומודל.
 *
 * חוזה חיצוני: window.GameGuard = {game, report, isCheater, setPanelOpen,
 * setRedirectEnabled, isRedirectEnabled}.
 */
(function () {
  "use strict";

  const ENDPOINT = "api/cheats";
  const ALIEXPRESS = "https://www.aliexpress.com/";
  const CLICKS_KEY = "guard:clicks";
  const FLAG_KEY = "guard:flagged";
  const LOCAL_KEY = "guard:cheats";
  const MAX_LOCAL = 20;
  const REDIRECT_EVERY = 3;
  const GAME_NAMES = ["maze", "snake", "tetris", "doodle", "runner"];
  const DEVTOOLS_WIDTH = 240;
  const DEVTOOLS_HEIGHT = 260;

  /** @type {boolean} */
  let redirectEnabled = true;
  /** @type {boolean} */
  let panelOpen = false;
  /** @type {boolean} */
  let cheaterFlagged = false;
  /** @type {number} */
  let clickCount = 0;
  /** @type {number} */
  let devtoolsStreak = 0;
  /** @type {Set<string>} */
  const reportedReasons = new Set();

  /**
   * שם המשחק לפי שם הקובץ, כדי שכל דיווח יידע מאיפה הוא בא.
   * @returns {string}
   */
  function gameName() {
    const file = (location.pathname.split("/").pop() || "").replace(/\.html?$/i, "").toLowerCase();
    return GAME_NAMES.indexOf(file) >= 0 ? file : "site";
  }

  /**
   * מדווח על כשל שלא מפיל את המשחק (אין שרת / אין אחסון).
   * @param {string} where
   * @param {unknown} error
   */
  function reportFailure(where, error) {
    if (typeof console !== "undefined" && console.warn) {
      console.warn("[guard] " + where + " failed:", error);
    }
  }

  /**
   * מזהה השחקן של שכבת השיאים, אם היא נטענה.
   * @returns {string}
   */
  function playerId() {
    try {
      return window.OnlineScores ? String(window.OnlineScores.playerId()) : "";
    } catch (error) {
      reportFailure("playerId", error);
      return "";
    }
  }

  /**
   * השם האחרון שהשחקן שמר לאחד הלוחות (מפתחות שמסתיימים ב־":name").
   * @returns {string}
   */
  function savedName() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) || "";
        if (!/:name$/.test(key)) continue;
        const value = localStorage.getItem(key);
        if (value) return value.slice(0, 14);
      }
    } catch (error) {
      reportFailure("localStorage", error);
    }
    return "";
  }

  /**
   * האם הדפדפן הזה כבר סומן כרמאי בעבר.
   * @returns {boolean}
   */
  function readFlagged() {
    try {
      return localStorage.getItem(FLAG_KEY) === "1";
    } catch (error) {
      reportFailure("readFlagged", error);
      return false;
    }
  }

  /**
   * מסמן את הדפדפן כרמאי — הסימון הוא מה שמפעיל את ההפניה לאליאקספרס.
   */
  function markCheater() {
    cheaterFlagged = true;
    try {
      localStorage.setItem(FLAG_KEY, "1");
    } catch (error) {
      reportFailure("markCheater", error);
    }
  }

  /**
   * שומר את הדיווח מקומית, כדי שחלונית הניהול תציג אותו גם בלי שרת.
   * @param {Record<string, unknown>} payload
   */
  function storeLocally(payload) {
    try {
      const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]");
      const list = Array.isArray(raw) ? raw : [];
      list.unshift(Object.assign({ at: new Date().toISOString() }, payload));
      localStorage.setItem(LOCAL_KEY, JSON.stringify(list.slice(0, MAX_LOCAL)));
    } catch (error) {
      reportFailure("storeLocally", error);
    }
  }

  /**
   * מדווח על רמאות: פעם אחת לכל סוג בכל טעינה, מקומית וגם לשרת.
   * @param {string} reason
   */
  function reportCheat(reason) {
    if (reportedReasons.has(reason)) return;
    reportedReasons.add(reason);
    const payload = {
      action: "report",
      game: gameName(),
      reason: reason,
      name: savedName(),
      player: playerId()
    };
    storeLocally(payload);
    markCheater();
    if (typeof fetch !== "function") return;
    try {
      fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true
      }).then(response => {
        if (!response.ok) reportFailure("http " + response.status, reason);
      }).catch(error => reportFailure("fetch", error));
    } catch (error) {
      reportFailure("fetch", error);
    }
  }

  /**
   * האם חלון כלי הפיתוח פתוח (הפרש בין חלון החלון לאזור התוכן).
   * @returns {boolean}
   */
  function devtoolsOpen() {
    const widthGap = Math.abs(window.outerWidth - window.innerWidth);
    const heightGap = Math.abs(window.outerHeight - window.innerHeight);
    return widthGap > DEVTOOLS_WIDTH || heightGap > DEVTOOLS_HEIGHT;
  }

  /**
   * קיצורי המקלדת שפותחים את כלי הפיתוח.
   * @param {KeyboardEvent} event
   */
  function watchShortcuts(event) {
    const key = String(event.key || "");
    const f12 = key === "F12";
    const combo = event.ctrlKey && event.shiftKey && /^(i|j|c)$/i.test(key);
    if (f12 || combo) reportCheat("devtools");
  }

  /**
   * בודק אם מישהו החליף את פונקציות השיאים או את אובייקט המשחק מהקונסולה.
   * @param {{scores: unknown, submit: unknown, maze: unknown}} originals
   */
  function watchTamper(originals) {
    window.setInterval(function () {
      if (originals.scores && window.OnlineScores !== originals.scores) reportCheat("scores-hook");
      if (originals.submit && window.OnlineScores && window.OnlineScores.submit !== originals.submit) reportCheat("scores-hook");
      if (originals.maze && window.MazeGame !== originals.maze) reportCheat("engine-hook");
      // רק כשהפער נשאר לאורך כמה בדיקות: שינוי גודל חלון לא נחשב לרמאות
      devtoolsStreak = devtoolsOpen() ? devtoolsStreak + 1 : 0;
      if (devtoolsStreak >= 3) reportCheat("devtools");
    }, 2000);
  }

  /**
   * קורא את מספר הלחיצות שנספרו עד כה.
   * @returns {number}
   */
  function readClicks() {
    try {
      return Number(localStorage.getItem(CLICKS_KEY)) || 0;
    } catch (error) {
      reportFailure("readClicks", error);
      return 0;
    }
  }

  /**
   * שומר את מספר הלחיצות.
   * @param {number} value
   */
  function writeClicks(value) {
    try {
      localStorage.setItem(CLICKS_KEY, String(value));
    } catch (error) {
      reportFailure("writeClicks", error);
    }
  }

  /**
   * סופר לחיצה של רמאי בלבד, וכל לחיצה שלישית שלו מפנה לאליאקספרס כשההפנייה
   * פעילה. שחקן שלא סומן כרמאי לא נספר ולא מופנה לשום מקום.
   * @param {PointerEvent} event
   */
  function countClick(event) {
    if (panelOpen || !cheaterFlagged) return;
    const target = event.target;
    if (target && target.closest && target.closest("[data-guard-skip]")) return;
    clickCount = readClicks() + 1;
    writeClicks(clickCount);
    if (!redirectEnabled || clickCount % REDIRECT_EVERY !== 0) return;
    window.location.href = ALIEXPRESS;
  }

  /**
   * קורא מהשרת את מצב ההפנייה ואם כתובת ה־IP הזו כבר רשומה כרמאית. כשאין שרת
   * נשאר רק הסימון המקומי — ולכן מי שלא רימה לא מופנה לאליאקספרס.
   */
  function loadSettings() {
    if (typeof fetch !== "function") return;
    fetch(ENDPOINT + "?settings=1", { cache: "no-store" })
      .then(response => (response.ok ? response.json() : null))
      .then(data => {
        if (!data || !data.ok) return;
        if (data.redirect === false) redirectEnabled = false;
        if (data.cheater === true) markCheater();
      })
      .catch(error => reportFailure("settings", error));
  }

  /**
   * מתחיל לעקוב אחרי רמאות אחרי שכל סקריפטי הדף נטענו. הבדיקה מתחילה באיחור
   * קצר, כדי שפריסת החלון בטעינה לא תיראה כמו כלי פיתוח פתוח.
   */
  function startWatching() {
    /** @type {{scores: unknown, submit: unknown, maze: unknown}} */
    const originals = {
      scores: window.OnlineScores || null,
      submit: window.OnlineScores ? window.OnlineScores.submit : null,
      maze: window.MazeGame || null
    };
    window.setTimeout(function () {
      watchTamper(originals);
    }, 5000);
  }

  cheaterFlagged = readFlagged();
  document.addEventListener("keydown", watchShortcuts, true);
  document.addEventListener("pointerdown", countClick, true);
  window.addEventListener("load", startWatching);
  loadSettings();

  window.GameGuard = {
    game: gameName,
    report: reportCheat,

    /**
     * האם הדפדפן הזה סומן כרמאי (ורק אז ההפנייה חלה עליו).
     * @returns {boolean}
     */
    isCheater: function () {
      return cheaterFlagged;
    },

    /**
     * חלונית הניהול מדווחת שהיא פתוחה, כדי לחיצות בתוכה לא ייספרו.
     * @param {boolean} value
     */
    setPanelOpen: function (value) {
      panelOpen = !!value;
    },

    /**
     * @param {boolean} value
     */
    setRedirectEnabled: function (value) {
      redirectEnabled = !!value;
    },

    /**
     * @returns {boolean}
     */
    isRedirectEnabled: function () {
      return redirectEnabled;
    }
  };
})();
