/*
 * guard.js — זיהוי רמאות, חסימת כתיבת ניקוד והפניית כל לחיצה שנייה לאליאקספרס.
 *
 * תפקיד הקובץ: לדווח לשרת (api/cheats.js) על שחקן שהריץ פקודה בקונסולה ושינה
 * בה את קוד המשחק (החליף את אובייקט השיאים, את מנוע המשחק או את השומר עצמו),
 * ולסמן אותו כרמאי. גם פתיחת כלי מפתחים (F12) במהלך משחק נחשבת לרמאות, כפי
 * שכתוב בהודעה שמוצגת בכניסה לכל משחק: הדפדפן מסומן, הדיווח נשלח לשרת, וכל
 * כתיבת ניקוד שלו נחסמת — כך התוצאה לא נכנסת ללוח השיאים. הזיהוי הוא קירוב
 * (הפרש בין חלון הדפדפן לאזור התצוגה), ולכן הוא נספר רק כשלוש בדיקות רצופות:
 * רק כשהשחקן כבר נתן קלט במשחק, ורק כל עוד לשונית המשחק מוצגת ופעילה.
 * פתיחת לשונית אחרת, מעבר ללשונית אחרת או חלון לא ממוקד מאפסים את הספירה,
 * ולכן פתיחת כרטסייה של המשחק עצמה אינה נחשבת לרמאות.
 *
 * רק מי שסומן כרמאי (מקומית או לפי ה־IP ששמור בשרת) נספרות לו הלחיצות — כל
 * לחיצה שנייה מפנה לאליאקספרס, וזה קורה רק כל עוד המנהל לא כיבה את זה
 * בחלונית הניהול (admin.js קורא ל־GameGuard).
 *
 * הסימון המקומי הוא רק מטמון של רשומת השרת, ואי אפשר להסיר אותו מהדפדפן:
 * הוא נשמר גם ב־localStorage וגם בעוגייה, נקרא מחדש בכל לחיצה, והשומר שואל
 * את השרת שוב כל דקה ובכל חזרה ללשונית — ולכן מי שמנקה את האחסון מהקונסולה
 * מקבל את הסימון חזרה לבד. ניקוד של רמאי נדחה בכל מקרה בשרת לפי ה־IP.
 *
 * הדיווח נשלח עם מזהה השחקן והשם השמור; השרת מוסיף את כתובת ה־IP שלו, כי
 * מהדפדפן אי אפשר לדעת אותה. אין כאן חוקי משחק ואין ציור — רק קלט ומודל.
 *
 * הניקוד עצמו לא מחושב כאן. הדפדפן רק שולח אותו, והשרת שומר את
 * הערך שחזר ממנו, ולכן שינוי הניקוד בדף לא משנה את השיא שבשרת.
 *
 * הגנת קוד: אין כאן חסימת F12 או תפריט ימני — אלה לא אבטחה, כי אפשר לעקוף
 * אותם מהדפדפן. ההגנה האמיתית היא שאובייקטי ה־API של המשחק (OnlineScores,
 * MazeGame, GameGuard) מוקפאים אחרי הטעינה, כך שפקודה בקונסולה לא יכולה
 * להחליף אותם, ושהשרת הוא זה שמחליט על ניקוד (api/scores.js).
 *
 * חוזה חיצוני: window.GameGuard = {game, report, isCheater, isRedirectEnabled}.
 * אין setter להפנייה ואין פונקציה שמכבה את ספירת הלחיצות, כדי שפקודה
 * בקונסולה לא תוכל לעקוף את ההפנייה. לחיצות בתוך חלונית הניהול מדולגות לפי
 * התכונה `data-guard-skip` שעל האלמנט עצמו, ולא לפי דגל שאפשר לשנות.
 */
(function () {
  "use strict";

  const ENDPOINT = "api/cheats";
  const ALIEXPRESS = "https://www.aliexpress.com/";
  const CLICKS_KEY = "guard:clicks";
  const FLAG_KEY = "guard:flagged";
  const FLAG_COOKIE = "guard_flag";
  const FLAG_COOKIE_AGE = 15552000; // 180 יום
  const SYNC_INTERVAL = 60000;
  const LOCAL_KEY = "guard:cheats";
  const VERSION_KEY = "guard:version";
  const FLAG_VERSION = "2";
  const MAX_LOCAL = 20;
  const REDIRECT_EVERY = 2;
  const GAME_NAMES = ["maze", "snake", "tetris", "doodle", "runner"];
  const TAMPER_INTERVAL = 1000;
  const DEVTOOLS_GAP = 160;
  const DEVTOOLS_STRIKES = 3;
  const DEVTOOLS_POLL = 700;
  const DEVTOOLS_GRACE = 1500;
  const NOTICE_ID = "guard-notice";
  const NOTICE_MS = 9000;
  const ENTRY_NOTICE = "פתיחת כלי מפתחים (F12) במהלך משחק נחשבת לרמאות — " +
    "התוצאה לא תיכנס ללוח השיאים.";
  const FLAGGED_NOTICE = "זוהתה פתיחת כלי מפתחים — הדפדפן סומן כרמאי והניקוד לא נשמר בלוח.";
  const NOTICE_STYLE = "position:fixed;right:12px;bottom:12px;z-index:90;" +
    "width:min(420px,calc(100vw - 24px));padding:10px 12px;border:2px solid #16130f;" +
    "background:#fbf8f0;color:#16130f;box-shadow:4px 4px 0 #16130f;direction:rtl;" +
    "font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:0.78rem;" +
    "line-height:1.55;text-align:right;pointer-events:none";
  const NOTICE_FLAGGED_STYLE = ";background:#16130f;color:#fbf8f0;border-color:#c0392b";

  /** @type {boolean} */
  let redirectEnabled = true;
  /** @type {boolean} */
  let cheaterFlagged = false;
  /** @type {number} */
  let clickCount = 0;
  /** @type {number} */
  let devtoolsStrikes = 0;
  /** @type {number} */
  let devtoolsActiveSince = 0;
  /** @type {boolean} */
  let playStarted = false;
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
   * מצייר או מעדכן את הודעת השומר בתחתית המסך. אלמנט אחד בלבד, כדי שהודעת
   * הכניסה והודעת הסימון לא ייערמו זו על זו. ההודעה אינה לוכדת לחיצות.
   * @param {string} text
   * @param {boolean} serious
   */
  function paintNotice(text, serious) {
    if (!document.body) return;
    let box = document.getElementById(NOTICE_ID);
    if (!box) {
      box = document.createElement("div");
      box.id = NOTICE_ID;
      box.setAttribute("role", "status");
      document.body.appendChild(box);
    }
    box.dir = "rtl";
    box.textContent = "\u26a0\ufe0f " + text;
    box.style.cssText = NOTICE_STYLE + (serious ? NOTICE_FLAGGED_STYLE : "");
  }

  /**
   * מסיר את ההודעה, אם היא קיימת.
   */
  function hideNotice() {
    const box = document.getElementById(NOTICE_ID);
    if (box) box.remove();
  }

  /**
   * מציג בכניסה לכל משחק את הכלל: פתיחת כלי מפתחים נחשבת לרמאות.
   * ההודעה נעלמת לבד אחרי כמה שניות, אלא אם הדפדפן סומן בינתיים.
   */
  function showEntryNotice() {
    if (gameName() === "site") return;
    paintNotice(ENTRY_NOTICE, false);
    window.setTimeout(function () {
      if (!cheaterFlagged) hideNotice();
    }, NOTICE_MS);
  }

  /**
   * האם כלי המפתחים נראה פתוח: הפרש גדול בין חלון הדפדפן לאזור התצוגה
   * נוצר כשהכלים מעוגנים בצד או בתחתית. כלים צפים לא מגדילים את ההפרש ולכן
   * לא מזוהים — זו בדיקה מקרבת, לא אבטחה.
   * @returns {boolean}
   */
  function devtoolsOpen() {
    const widthGap = Number(window.outerWidth) - Number(window.innerWidth);
    const heightGap = Number(window.outerHeight) - Number(window.innerHeight);
    return widthGap > DEVTOOLS_GAP || heightGap > DEVTOOLS_GAP;
  }

  /**
   * האם לשונית המשחק היא זו שמוצגת עכשיו. לשונית ברקע, חלון ממוזער
   * או לשונית שהוחלפה אינם "במהלך משחק" ולכן אינם נספרים.
   * @returns {boolean}
   */
  function gameTabVisible() {
    if (document.hidden) return false;
    return !document.visibilityState || document.visibilityState === "visible";
  }

  /**
   * מתחיל לספור "בתוך משחק" רק אחרי שהשחקן נתן קלט בעמוד, כדי שלשונית
   * שנפתחה ולא שוחקו בה לא תיחשב לרמאות.
   */
  function markPlayStarted() {
    playStarted = true;
  }

  /**
   * מאפס את ספירות כלי המפתחים — כשעוברים ללשונית אחרת, כשהחלון מאבד
   * מיקוד או כשמשחק לא פעיל. ריצה חייבת להיות רצופה כדי להיספר.
   */
  function resetDevtoolsCount() {
    devtoolsStrikes = 0;
    devtoolsActiveSince = 0;
  }

  /**
   * בודק שוב ושוב אם כלי המפתחים נפתחו בזמן משחק פעיל בלשונית הנראית.
   * שלוש בדיקות רצופות (יותר משתי שניות) נדרשות כדי לסמן, כך שרטיטות
   * גודל, פתיחת לשונית ומעבר ללשונית אחרת לא ייחשבו לרמאות.
   */
  function watchDevtools() {
    if (gameName() === "site") return;
    document.addEventListener("visibilitychange", resetDevtoolsCount);
    window.addEventListener("blur", resetDevtoolsCount);
    ["keydown", "pointerdown", "touchstart"].forEach(function (name) {
      document.addEventListener(name, markPlayStarted, { passive: true });
    });
    window.setInterval(function () {
      if (!playStarted || !gameTabVisible() || !devtoolsOpen()) {
        resetDevtoolsCount();
        return;
      }
      if (!devtoolsActiveSince) devtoolsActiveSince = Date.now();
      if (Date.now() - devtoolsActiveSince < DEVTOOLS_GRACE) return;
      devtoolsStrikes += 1;
      if (devtoolsStrikes < DEVTOOLS_STRIKES) return;
      reportCheat("f12");
      paintNotice(FLAGGED_NOTICE, true);
    }, DEVTOOLS_POLL);
  }

  /**
   * עוטף פונקציית כתיבה של שכבת השיאים כך שדפדפן שסומן כרמאי לא כותב לשרת.
   * הניקוד שנשמר הוא תמיד זה שהשרת אישר, ולכן סימון חוסם גם שיא אישי וגם שם.
   * @param {Record<string, unknown>} api
   * @param {string} name
   */
  function blockWrite(api, name) {
    const original = api[name];
    if (typeof original !== "function") return;
    /**
     * כתיבה עטופה: עוברת לשכבת השיאים רק כשהדפדפן אינו מסומן.
     * @param {...unknown} args
     * @returns {Promise<unknown>}
     */
    api[name] = function guardedWrite(...args) {
      if (!cheaterFlagged) return original.apply(api, args);
      reportFailure("blocked write", name);
      paintNotice(FLAGGED_NOTICE, true);
      return Promise.resolve(null);
    };
  }

  /**
   * חוסם כתיבת ניקוד לפני הקפאת ה־API, כדי שדגל הרמאי ייבדק בכל קריאה.
   */
  function blockScoreWrites() {
    const api = window.OnlineScores;
    if (!api || typeof api !== "object") return;
    const record = /** @type {Record<string, unknown>} */ (api);
    blockWrite(record, "submit");
    blockWrite(record, "best");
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
   * האם עוגיית הסימון קיימת. הסימון נשמר גם בעוגייה ולא רק ב־localStorage,
   * כדי שפקודת ניקוי אחסון בקונסולה לא תסיר אותו בלחיצה אחת.
   * @returns {boolean}
   */
  function flagCookie() {
    try {
      return /(?:^|;\s*)guard_flag=1(?:;|$)/.test(String(document.cookie || ""));
    } catch (error) {
      reportFailure("flagCookie", error);
      return false;
    }
  }

  /**
   * האם הדפדפן הזה כבר סומן כרמאי בעבר (באחסון או בעוגייה).
   * @returns {boolean}
   */
  function readFlagged() {
    if (flagCookie()) return true;
    try {
      return localStorage.getItem(FLAG_KEY) === "1";
    } catch (error) {
      reportFailure("readFlagged", error);
      return false;
    }
  }

  /**
   * כותב או מוחק את עוגיית הסימון. כתיבה נכשלת בשקט בדפים בלי עוגיות,
   * ולכן הסימון עצמו נשאר באחסון המקומי.
   * @param {boolean} flagged
   */
  function writeFlagCookie(flagged) {
    try {
      document.cookie = FLAG_COOKIE + (flagged ? "=1" : "=0") + "; path=/; max-age=" +
        (flagged ? FLAG_COOKIE_AGE : 0) + "; SameSite=Lax";
    } catch (error) {
      reportFailure("writeFlagCookie", error);
    }
  }

  /**
   * מסמן את הדפדפן כרמאי — הסימון הוא מה שמפעיל את ההפנייה לאליאקספרס.
   */
  function markCheater() {
    cheaterFlagged = true;
    writeFlagCookie(true);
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
    writeFlagCookie(false);
    try {
      localStorage.removeItem(FLAG_KEY);
      localStorage.removeItem(CLICKS_KEY);
    } catch (error) {
      reportFailure("clearFlag", error);
    }
  }

  /**
   * מעביר פעם אחת את דגל הרמאי בין גרסאות השומר. הסימון עצמו נשמר: פתיחת
   * כלי מפתחים נחשבת היום לרמאות, ולכן אין סיבה למחוק סימון קיים.
   */
  function migrateFlag() {
    try {
      // השוואה מספרית: ערך שהוזן ידנית לדפדפן (למשל "999") לא מפעיל מחיקה
      // חוזרת של הסימון בכל טעינה.
      const stored = Number(localStorage.getItem(VERSION_KEY));
      if (Number.isFinite(stored) && stored >= Number(FLAG_VERSION)) return;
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
   * סופר לחיצה של רמאי בלבד, וכל לחיצה שנייה שלו מפנה לאליאקספרס כשההפנייה
   * פעילה. שחקן שלא סומן כרמאי לא נספר ולא מופנה לשום מקום.
   * @param {PointerEvent} event
   */
  function countClick(event) {
    // הסימון נקרא שוב מהאחסון ומהעוגייה בכל לחיצה, כך שסימון שהוחזר בלשונית
    // אחרת או מהשרת חל מיד גם אם הדגל בזיכרון נמחק.
    if (!cheaterFlagged && readFlagged()) cheaterFlagged = true;
    if (!cheaterFlagged) return;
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
        if (data.cheater === true) {
          // ההודעה מוצגת רק כשהסימון חזר אחרי מחיקה — לא בכל בדיקה חוזרת.
          const restored = !cheaterFlagged;
          markCheater();
          if (restored) paintNotice(FLAGGED_NOTICE, true);
        }
        if (data.cheater === false && cheaterFlagged) clearFlag();
      })
      .catch(error => reportFailure("settings", error));
  }

  /**
   * בודק מחדש מול השרת כל דקה ואחרי כל חזרה ללשונית. השרת הוא מקור האמת:
   * מי שמוחק מהקונסולה את הסימון המקומי מקבל אותו חזרה תוך דקה, בלי לרענן
   * את הדף — ואי אפשר להסיר את עצמך מרשימת הרמאים מהדפדפן.
   */
  function watchServerFlag() {
    if (gameName() === "site") return;
    window.setInterval(function () {
      if (gameTabVisible()) loadSettings();
    }, SYNC_INTERVAL);
    document.addEventListener("visibilitychange", function () {
      if (gameTabVisible()) loadSettings();
    });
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
    // החסימה מוכנסת לפני ההקפאה: אחרי Object.freeze אי אפשר להחליף פונקציות.
    blockScoreWrites();
    freezeApi("OnlineScores");
    freezeApi("MazeGame");
    freezeApi("GameGuard");
    const points = entryPoints();
    watchTamper(points, snapshotOf(points));
    watchDevtools();
    watchServerFlag();
  }

  migrateFlag();
  cheaterFlagged = readFlagged();
  document.addEventListener("pointerdown", countClick, true);
  window.addEventListener("load", startWatching);
  showEntryNotice();
  if (cheaterFlagged) paintNotice(FLAGGED_NOTICE, true);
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
     * @returns {boolean} מצב ההפנייה כפי שנקרא מהשרת (או ברירת המחדל)
     */
    isRedirectEnabled: function () {
      return redirectEnabled;
    }
  };
})();
