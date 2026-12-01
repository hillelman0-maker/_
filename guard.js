/*
 * guard.js — זיהוי רמאות והפניית הלחיצה השלישית לאליאקספרס.
 *
 * תפקיד הקובץ: לדווח לשרת (api/cheats.js) על שחקן שהריץ פקודה בקונסולה ושינה
 * בה את קוד המשחק (החליף את אובייקט השיאים, את מנוע המשחק או את השומר עצמו),
 * ולסמן אותו כרמאי. פתיחת כלי פיתוח לבדה, זום או שינוי גודל חלון אינם רמאות. רק מי שסומן כרמאי (מקומית או לפי ה־IP
 * ששמור בשרת) נספרות לו הלחיצות — כל לחיצה שלישית מפנה לאליאקספרס, וזה קורה
 * רק כל עוד המנהל לא כיבה את זה בחלונית הניהול (admin.js קורא ל־GameGuard).
 *
 * הדיווח נשלח עם מזהה השחקן והשם השמור; השרת מוסיף את כתובת ה־IP שלו, כי
 * מהדפדפן אי אפשר לדעת אותה. אין כאן חוקי משחק ואין ציור — רק קלט ומודל.
 *
 * סימון רמאי שנוצר בבדיקות שהוסרו (פתיחת כלי פיתוח / גודל חלון) נמחק פעם
 * אחת בטעינה, כדי שמי שסומן בטעות לא יופנה לאליאקספרס יותר.
 *
 * הגנת קוד: תפריט הלחיצה הימנית, F12, ‏Ctrl+Shift+I/J/C/K ו־Ctrl+U חסומים,
 * ואובייקטי ה־API של המשחק (OnlineScores, MazeGame, GameGuard) מוקפאים אחרי
 * הטעינה, כך שפקודה בקונסולה לא יכולה להחליף אותם. זו הגנה בסיסית ולא הצפנה:
 * מי שמתעקש יכול עדיין לקרוא את הקבצים מהרשת.
 *
 * חוזה חיצוני: window.GameGuard = {game, report, isCheater, setPanelOpen,
 * isRedirectEnabled}. אין setter להפנייה, כדי שפקודה בקונסולה לא תוכל
 * לכבות אותה.
 */
(function () {
  "use strict";

  const ENDPOINT = "api/cheats";
  const ALIEXPRESS = "https://www.aliexpress.com/";
  const CLICKS_KEY = "guard:clicks";
  const FLAG_KEY = "guard:flagged";
  const LOCAL_KEY = "guard:cheats";
  const VERSION_KEY = "guard:version";
  const FLAG_VERSION = "2";
  const MAX_LOCAL = 20;
  const REDIRECT_EVERY = 3;
  const GAME_NAMES = ["maze", "snake", "tetris", "doodle", "runner"];
  const TAMPER_INTERVAL = 1000;

  /** @type {boolean} */
  let redirectEnabled = true;
  /** @type {boolean} */
  let panelOpen = false;
  /** @type {boolean} */
  let cheaterFlagged = false;
  /** @type {number} */
  let clickCount = 0;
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
   * מסיר את הסימון המקומי והלחיצות שנצברו — כשהשרת מדווח שהדפדפן הזה כבר
   * לא רשום כרמאי (למשל אחרי שהמנהל הסיר אותו מהרשימה).
   */
  function clearFlag() {
    cheaterFlagged = false;
    clickCount = 0;
    try {
      localStorage.removeItem(FLAG_KEY);
      localStorage.removeItem(CLICKS_KEY);
    } catch (error) {
      reportFailure("clearFlag", error);
    }
  }

  /**
   * מוחק פעם אחת סימון רמאי שנוצר בבדיקות שהוסרו (פתיחת כלי פיתוח / גודל
   * חלון). סימון כזה הוא הסיבה היחידה שבגללה מי שלא רימה הופנה לאליאקספרס;
   * רמאי אמיתי מסומן מחדש מיד עם הדיווח הבא או עם תשובת השרת.
   */
  function migrateFlag() {
    try {
      if (localStorage.getItem(VERSION_KEY) === FLAG_VERSION) return;
      localStorage.removeItem(FLAG_KEY);
      localStorage.removeItem(CLICKS_KEY);
      localStorage.setItem(VERSION_KEY, FLAG_VERSION);
    } catch (error) {
      reportFailure("migrateFlag", error);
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
   * נקודות הכניסה שהדף חושף: אובייקטים ופונקציות שאפשר להחליף בפקודה
   * בקונסולה. אלה הדברים שנבדקים אחר כך כל שנייה.
   * @returns {Array<{label: string, owner: Record<string, unknown>, key: string}>}
   */
  function entryPoints() {
    /** @type {Array<{label: string, owner: Record<string, unknown>, key: string}>} */
    const points = [
      { label: "scores-hook", owner: window, key: "OnlineScores" },
      { label: "engine-hook", owner: window, key: "MazeGame" },
      { label: "guard-hook", owner: window, key: "GameGuard" }
    ];
    addMembers(points, window.OnlineScores, "scores-hook");
    addMembers(points, window.MazeGame, "engine-hook");
    addMembers(points, window.GameGuard, "guard-hook");
    return points;
  }

  /**
   * מוסיף לרשימת נקודות הכניסה את הפונקציות של אובייקט אחד. רק פונקציות
   * נבדקות, כי נתונים שהמשחק עצמו משנה אינם רמאות.
   * @param {Array<{label: string, owner: Record<string, unknown>, key: string}>} points
   * @param {unknown} source
   * @param {string} label
   */
  function addMembers(points, source, label) {
    if (!source || typeof source !== "object") return;
    const record = /** @type {Record<string, unknown>} */ (source);
    Object.keys(record).forEach(function (key) {
      if (typeof record[key] !== "function") return;
      points.push({ label: label, owner: record, key: key });
    });
  }

  /**
   * מצלם את הערכים המקוריים של נקודות הכניסה, כדי להשוות אליהם בהמשך.
   * @param {Array<{label: string, owner: Record<string, unknown>, key: string}>} points
   * @returns {unknown[]}
   */
  function snapshotOf(points) {
    return points.map(point => point.owner[point.key]);
  }

  /**
   * בודק שוב ושוב שאיש לא החליף אובייקט או פונקציה של המשחק. זו הראיה
   * היחידה לרמאות: פקודה בקונסולה שנוגעת במשחק. כלי פיתוח פתוח, זום או
   * שינוי גודל חלון לא נחשבים.
   * @param {Array<{label: string, owner: Record<string, unknown>, key: string}>} points
   * @param {unknown[]} originals
   */
  function watchTamper(points, originals) {
    window.setInterval(function () {
      points.forEach(function (point, index) {
        if (point.owner[point.key] !== originals[index]) reportCheat(point.label);
      });
    }, TAMPER_INTERVAL);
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
        if (data.cheater === false && cheaterFlagged) clearFlag();
      })
      .catch(error => reportFailure("settings", error));
  }

  /**
   * חוסם את תפריט הלחיצה הימנית, שדרכו מגיעים ל"הצג מקור" ולכלי הפיתוח.
   * @param {MouseEvent} event
   */
  function blockContextMenu(event) {
    event.preventDefault();
  }

  /**
   * חוסם את קיצורי המקלדת שמציגים את הקוד: F12, ‏Ctrl+Shift+I/J/C/K ו־Ctrl+U.
   * @param {KeyboardEvent} event
   */
  function blockSourceKeys(event) {
    const key = String(event.key || "").toLowerCase();
    const opensInspector = (event.ctrlKey || event.metaKey) && event.shiftKey &&
      ["i", "j", "c", "k"].indexOf(key) >= 0;
    const opensSource = (event.ctrlKey || event.metaKey) && key === "u";
    if (event.key === "F12" || opensInspector || opensSource) event.preventDefault();
  }

  /**
   * מקפיא אובייקט API של המשחק ומונע החלפה שלו מהקונסולה. אובייקט שלא נטען
   * בדף הזה פשוט מדולג.
   * @param {string} name
   */
  function freezeApi(name) {
    const api = window[name];
    if (!api || typeof api !== "object") return;
    Object.freeze(api);
    try {
      Object.defineProperty(window, name, { value: api, writable: false, configurable: false });
    } catch (error) {
      reportFailure("freezeApi " + name, error);
    }
  }

  /**
   * מתחיל לעקוב אחרי רמאות אחרי שכל סקריפטי הדף נטענו — אז כל נקודות
   * הכניסה של המשחק כבר קיימות וניתן לצלם אותן. לפני הצילום האובייקטים
   * מוקפאים, כך שהחלפה שלהם מהקונסולה כבר לא אפשרית.
   */
  function startWatching() {
    freezeApi("OnlineScores");
    freezeApi("MazeGame");
    freezeApi("GameGuard");
    const points = entryPoints();
    watchTamper(points, snapshotOf(points));
  }

  migrateFlag();
  document.addEventListener("contextmenu", blockContextMenu);
  document.addEventListener("keydown", blockSourceKeys, true);
  cheaterFlagged = readFlagged();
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
     * @returns {boolean} מצב ההפנייה כפי שנקרא מהשרת (או ברירת המחדל)
     */
    isRedirectEnabled: function () {
      return redirectEnabled;
    }
  };
})();
