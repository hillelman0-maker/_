/*
 * admin.js — כניסת מנהל למשחקים: קובייה קטנה בפינה, סיסמה, רשימת רמאים,
 * מחיקת שיאים והדלקה/כיבוי של ההפנייה לאליאקספרס.
 *
 * תפקיד הקובץ: ממשק בלבד. הפעולות עצמן (מחיקת שיאים, רשימת הרמאים והגדרת
 * ההפנייה) קורות ב־api/cheats.js, והשרת הוא שמאשר אותן לפי הסיסמה.
 *
 * הסיסמה נשלחת לשרת והוא היחיד שמכיר אותה — אין טוקן בקוד הזה, ולכן מי
 * שפותח את כלי הפיתוח לא יכול להסיר רמאי ולא לקרוא את רשימת הרמאים.
 * השרת מחזיר לכל רשומה מזהה אטום בלבד ולא כתובת IP, כדי שאין בדפדפן שום
 * מקום שבו נחשפות כתובות של גולשים אחרים.
 * הסיסמה נשמרת בזיכרון הדף בלבד, כך שכל טעינה דורשת אותה מחדש.
 *
 * תלוי ב־guard.js (window.GameGuard) — הוא זה שסופר לחיצות ומדווח רמאות.
 */
(function () {
  "use strict";

  const ENDPOINT = "api/cheats";
  const LEGACY_KEY = "guard:admin";
  const LOCAL_KEY = "guard:cheats";
  const REASONS = {
    "scores-hook": "החלפת פונקציות השיאים מהקונסולה",
    "engine-hook": "החלפת מנוע המשחק מהקונסולה",
    "guard-hook": "ניסיון לעקוף את השומר",
    other: "דיווח שלא זוהה",
    f12: "פתיחת כלי מפתחים (F12) במהלך משחק",
    devtools: "פתיחת כלי פיתוח (דיווח ישן)"
  };

  const CSS = [
    ".guard-cube{position:fixed;left:12px;bottom:12px;z-index:60;width:26px;height:26px;padding:0;display:grid;place-items:center;",
    "border:2px solid #16130f;background:#fbf8f0;box-shadow:3px 3px 0 #16130f;cursor:pointer;opacity:.55}",
    ".guard-cube:hover,.guard-cube:focus-visible{opacity:1}",
    ".guard-cube span{width:10px;height:10px;background:#16130f}",
    ".guard-panel{position:fixed;inset:0;z-index:75;display:grid;place-items:center;padding:18px;background:rgba(22,19,15,.45)}",
    ".guard-panel[hidden]{display:none}",
    ".guard-card{width:min(580px,100%);max-height:86vh;overflow:auto;padding:16px;background:#fbf8f0;color:#16130f;",
    "border:2px solid #16130f;box-shadow:6px 6px 0 #16130f;font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:.85rem;direction:rtl}",
    ".guard-card h2{margin:0;font-size:1rem}",
    ".guard-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
    ".guard-card input{font:inherit;padding:8px 10px;min-width:150px;border:2px solid #16130f;background:#fff;color:#16130f}",
    ".guard-card button{font:inherit;font-weight:700;padding:6px 12px;border:2px solid #16130f;background:#16130f;color:#fbf8f0;",
    "box-shadow:3px 3px 0 #e8c170;cursor:pointer}",
    ".guard-card button.ghost{background:#fbf8f0;color:#16130f;box-shadow:3px 3px 0 #16130f}",
    ".guard-list{display:grid;gap:6px;margin-top:10px}",
    ".guard-entry{border:2px solid #16130f;padding:8px;display:grid;gap:3px;line-height:1.45}",
    ".guard-entry b{font-size:.88rem}",
    ".guard-meta{color:#6d6558;font-size:.78rem;word-break:break-all}",
    ".guard-note{margin:8px 0 0;color:#6d6558;font-size:.78rem}",
    ".guard-error{margin:8px 0 0;color:#b4483c;font-size:.82rem}",
    ".guard-error[hidden],.guard-body[hidden],.guard-login[hidden]{display:none}"
  ].join("");

  /** @type {HTMLElement|null} */
  let panel = null;
  let loginBox = null;
  let bodyBox = null;
  let listBox = null;
  let statusEl = null;
  let errorEl = null;
  let redirectBtn = null;
  let redirectEnabled = true;
  /** @type {string} */
  let password = "";

  /**
   * @param {string} where
   * @param {unknown} error
   */
  function reportFailure(where, error) {
    if (typeof console !== "undefined" && console.warn) {
      console.warn("[admin] " + where + " failed:", error);
    }
  }

  /**
   * שם המשחק הנוכחי, כמו שהוא מדווח ב־guard.js.
   * @returns {string}
   */
  function gameName() {
    return window.GameGuard ? String(window.GameGuard.game()) : "site";
  }

  /**
   * מוסיף את עיצוב החלונית פעם אחת.
   */
  function injectStyle() {
    if (document.getElementById("guard-admin-style")) return;
    const style = document.createElement("style");
    style.id = "guard-admin-style";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  /**
   * יוצר את הקובייה הקטנה בפינת המסך.
   */
  function buildCube() {
    const cube = document.createElement("button");
    cube.type = "button";
    cube.className = "guard-cube";
    cube.setAttribute("aria-label", "ניהול");
    cube.title = "ניהול";
    // הסימון הזה עוצר את ספירת הלחיצות: לחיצות בתוך הניהול אינן נספרות
    cube.setAttribute("data-guard-skip", "");
    cube.appendChild(document.createElement("span"));
    cube.addEventListener("click", open);
    document.body.appendChild(cube);
  }

  /**
   * בונה את שלד החלונית (טקסט קבוע בלבד; נתוני שרת נכנסים ב־textContent).
   * @returns {HTMLElement}
   */
  function buildPanel() {
    const root = document.createElement("div");
    root.className = "guard-panel";
    root.hidden = true;
    root.setAttribute("data-guard-skip", "");
    root.innerHTML = [
      "<div class=\"guard-card\" role=\"dialog\" aria-label=\"ניהול\">",
      "<div class=\"guard-row\" style=\"justify-content:space-between\"><h2>ניהול</h2>",
      "<button type=\"button\" class=\"ghost\" data-close>סגור</button></div>",
      "<div class=\"guard-login\"><p class=\"guard-note\">סיסמת מנהל:</p>",
      "<div class=\"guard-row\"><input type=\"password\" data-pass aria-label=\"סיסמת מנהל\">",
      "<button type=\"button\" data-enter>כניסה</button></div>",
      "<p class=\"guard-error\" data-error hidden>סיסמה שגויה</p></div>",
      "<div class=\"guard-body\" hidden><div class=\"guard-row\">",
      "<button type=\"button\" class=\"ghost\" data-refresh>רענן</button>",
      "<button type=\"button\" class=\"ghost\" data-redirect>הפנייה: פועלת</button>",
      "<button type=\"button\" class=\"ghost\" data-clear>מחק את כל השיאים של המשחק</button>",
      "</div><p class=\"guard-note\" data-status></p><div class=\"guard-list\" data-list></div></div>",
      "</div>"
    ].join("");
    document.body.appendChild(root);
    return root;
  }

  /**
   * מחבר את הכפתורים הקבועים בחלונית.
   */
  function wirePanel() {
    loginBox = panel.querySelector(".guard-login");
    bodyBox = panel.querySelector(".guard-body");
    listBox = panel.querySelector("[data-list]");
    statusEl = panel.querySelector("[data-status]");
    errorEl = panel.querySelector("[data-error]");
    redirectBtn = panel.querySelector("[data-redirect]");

    panel.querySelector("[data-close]").addEventListener("click", close);
    panel.querySelector("[data-enter]").addEventListener("click", unlock);
    panel.querySelector("[data-pass]").addEventListener("keydown", event => {
      if (event.key === "Enter") unlock();
    });
    panel.querySelector("[data-refresh]").addEventListener("click", load);
    redirectBtn.addEventListener("click", toggleRedirect);
    panel.querySelector("[data-clear]").addEventListener("click", clearGame);
    panel.addEventListener("click", event => {
      if (event.target === panel) close();
    });
  }

  /**
   * פותח את החלונית; כל עוד הסיסמה אומתה בדף הזה לא צריך להקליד אותה שוב.
   */
  function open() {
    if (!panel) return;
    panel.hidden = false;
    if (isUnlocked()) {
      showBody();
      load();
    } else {
      loginBox.hidden = false;
      bodyBox.hidden = true;
      errorEl.hidden = true;
      panel.querySelector("[data-pass]").focus();
    }
  }

  function close() {
    if (!panel) return;
    panel.hidden = true;
  }

  /**
   * @returns {boolean} האם הסיסמה אומתה מול השרת בסשן הזה
   */
  function isUnlocked() {
    return password !== "";
  }

  /**
   * מציג הודעת שגיאה בטופס הסיסמה.
   * @param {string} text
   */
  function showError(text) {
    errorEl.textContent = text;
    errorEl.hidden = false;
  }

  /**
   * נועל את החלונית חזרה לטופס הסיסמה (סיסמה שנדחתה או ניסיונות חסומים).
   * @param {string} message
   */
  function lock(message) {
    password = "";
    loginBox.hidden = false;
    bodyBox.hidden = true;
    showError(message);
    panel.querySelector("[data-pass]").focus();
  }

  /**
   * מוחק את הטוקן הישן שנשמר בסשן לפני שהסיסמה עברה לשרת.
   */
  function dropLegacyToken() {
    try {
      sessionStorage.removeItem(LEGACY_KEY);
    } catch (error) {
      reportFailure("sessionStorage", error);
    }
  }

  /**
   * שולח את הסיסמה לשרת ומאמת אותה. בלי אישור שרת אין מצב מנהל.
   */
  async function unlock() {
    const input = panel.querySelector("[data-pass]");
    const value = String(input.value || "").trim();
    if (!value) {
      showError("צריך סיסמה");
      input.focus();
      return;
    }
    password = value;
    const result = await adminPost({ action: "login" });
    if (!result || !result.ok) {
      password = "";
      if (result && result.error === "attempts") showError("יותר מדי ניסיונות — נסו בעוד שעה");
      else if (result && result.error === "disabled") showError("הניהול מושבת — חסר ADMIN_PASSWORD בשרת");
      else if (result && result.error === "auth") showError("סיסמה שגויה");
      else showError("אין חיבור לשרת");
      input.select();
      return;
    }
    input.value = "";
    errorEl.hidden = true;
    showBody();
    load();
  }

  /**
   * מציג את גוף הניהול במקום טופס הסיסמה.
   */
  function showBody() {
    loginBox.hidden = true;
    bodyBox.hidden = false;
    errorEl.hidden = true;
  }

  /**
   * קורא JSON מתשובת השרת; תשובה שאינה JSON נרשמת ללוג.
   * @param {Response} response
   * @returns {Promise<any>}
   */
  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      reportFailure("response.json", error);
      return null;
    }
  }

  /**
   * שולח פעולת מנהל לשרת ומחזיר את התשובה, או null כשאין שרת.
   * @param {Record<string, unknown>} body
   * @returns {Promise<any>}
   */
  async function adminPost(body) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ password: password }, body))
      });
      if (response.status === 403) return { ok: false, error: "auth" };
      if (response.status === 429) return { ok: false, error: "attempts" };
      if (response.status === 503) return { ok: false, error: "disabled" };
      if (!response.ok) throw new Error("http " + response.status);
      return await readJson(response);
    } catch (error) {
      reportFailure("adminPost", error);
      return null;
    }
  }

  /**
   * @param {string} text
   */
  function setStatus(text) {
    statusEl.textContent = text;
  }

  /**
   * מציג את מצב ההפנייה על הכפתור.
   */
  function paintRedirect() {
    redirectBtn.textContent = "הפנייה: " + (redirectEnabled ? "פועלת" : "כבויה");
  }

  /**
   * מתרגם קוד סיבה שמגיע מהדפדפן לטקסט קריא ברשימה.
   * @param {unknown} value
   * @returns {string}
   */
  function reasonLabel(value) {
    const reason = String(value || "");
    return REASONS[reason] || reason || "—";
  }

  /**
   * כפתור פעולה משנית לשורה ברשימה.
   * @param {string} label
   * @param {() => void} onClick
   * @returns {HTMLButtonElement}
   */
  function actionButton(label, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  /**
   * שורה אחת ברשימת הרמאים, עם כפתור למחיקת השיאים שלהם ועם כפתור להסרת
   * הרמאי עצמו מהרשימה.
   * @param {Record<string, unknown>} entry
   * @param {boolean} localOnly
   * @returns {HTMLElement}
   */
  function buildEntry(entry, localOnly) {
    const row = document.createElement("div");
    row.className = "guard-entry";

    const title = document.createElement("b");
    title.textContent = String(entry.name || "ללא שם");
    row.appendChild(title);

    const who = document.createElement("span");
    who.className = "guard-meta";
    who.textContent = "מזהה: " + String(entry.id || entry.ip || "—") + " · " +
      String(entry.game || "—") + " · " + reasonLabel(entry.reason);
    row.appendChild(who);

    const when = document.createElement("span");
    when.className = "guard-meta";
    when.textContent = localOnly
      ? "דיווח מקומי שלא נשלח לשרת · " + String(entry.at || "")
      : "דיווחים: " + String(entry.count || 0) + " · אחרון: " + String(entry.last || "—");
    row.appendChild(when);

    const actions = document.createElement("div");
    actions.className = "guard-row";
    actions.appendChild(actionButton("מחק שיאים", () => deleteEntry(entry)));
    actions.appendChild(actionButton("מחק מהרשימה", () => forgetCheater(entry, localOnly)));
    row.appendChild(actions);
    return row;
  }

  /**
   * @param {Array<Record<string, unknown>>} entries
   * @param {boolean} localOnly
   */
  function renderCheaters(entries, localOnly) {
    listBox.textContent = "";
    if (!entries.length) {
      const empty = document.createElement("p");
      empty.className = "guard-note";
      empty.textContent = "אין רישומי רמאות.";
      listBox.appendChild(empty);
      return;
    }
    entries.forEach(entry => listBox.appendChild(buildEntry(entry, localOnly)));
  }

  /**
   * רישומי הרמאות שנשמרו בדפדפן הזה (כשאין שרת זמין).
   * @returns {Array<Record<string, unknown>>}
   */
  function localCheaters() {
    try {
      const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (error) {
      reportFailure("localCheaters", error);
      return [];
    }
  }

  /**
   * טוען מהשרת את רשימת הרמאים ואת מצב ההפנייה. בלי אישור שרת אין רשימה.
   */
  async function load() {
    setStatus("טוען…");
    const data = await adminPost({ action: "list" });
    if (data && data.ok) {
      redirectEnabled = data.redirect !== false;
      paintRedirect();
      renderCheaters(Array.isArray(data.cheaters) ? data.cheaters : [], false);
      setStatus("מחובר לשרת · משחק: " + gameName());
      return;
    }
    if (data && data.error === "auth") {
      lock("הסיסמה נדחתה — הזינו סיסמה מחדש");
      return;
    }
    redirectEnabled = window.GameGuard ? window.GameGuard.isRedirectEnabled() : true;
    paintRedirect();
    renderCheaters(localCheaters(), true);
    setStatus("אין חיבור לשרת — מוצגים רישומים מקומיים בלבד");
  }

  /**
   * מוחק את השיאים של רשומת רמאי אחת.
   * @param {Record<string, unknown>} entry
   */
  async function deleteEntry(entry) {
    setStatus("מוחק…");
    const result = await adminPost({
      action: "delete-name",
      name: String(entry.name || ""),
      player: String(entry.player || "")
    });
    if (!result || !result.ok) {
      setStatus("המחיקה נכשלה — אין חיבור לשרת");
      return;
    }
    setStatus("נמחקו " + Number(result.removed || 0) + " רשומות");
  }

  /**
   * מסיר רמאי מרשימת הרמאים: רישום מקומי נמחק מהדפדפן, ורישום מהשרת נמחק
   * מהשרת והרשימה נטענת מחדש.
   * @param {Record<string, unknown>} entry
   * @param {boolean} localOnly
   */
  async function forgetCheater(entry, localOnly) {
    if (localOnly) {
      removeLocalCheater(String(entry.ip || ""));
      renderCheaters(localCheaters(), true);
      setStatus("הרישום המקומי הוסר");
      return;
    }
    // השרת מזהה את הרשומה לפי מזהה אטום ולא לפי IP, כדי שהכתובת לא תיחשף
    const id = String(entry.id || "");
    if (!id) {
      setStatus("אין מזהה לרשומה — רעננו ונסו שוב");
      return;
    }
    setStatus("מסיר את הרמאי מהרשימה…");
    const result = await adminPost({ action: "forget-cheater", id: id });
    if (!result || !result.ok) {
      setStatus("ההסרה נכשלה — אין חיבור לשרת");
      return;
    }
    await load();
    setStatus("הרמאי הוסר מהרשימה");
  }

  /**
   * מוחק רישום רמאות מקומי לפי כתובת IP.
   * @param {string} ip
   */
  function removeLocalCheater(ip) {
    try {
      const kept = localCheaters().filter(entry => String(entry.ip || "") !== ip);
      localStorage.setItem(LOCAL_KEY, JSON.stringify(kept));
    } catch (error) {
      reportFailure("removeLocalCheater", error);
    }
  }

  /**
   * מוחק את כל השיאים של המשחק הנוכחי.
   */
  async function clearGame() {
    setStatus("מוחק את כל השיאים של " + gameName() + "…");
    const result = await adminPost({ action: "clear-scores", game: gameName() });
    if (!result || !result.ok) {
      setStatus("המחיקה נכשלה — אין חיבור לשרת");
      return;
    }
    setStatus("נמחקו " + Number(result.removed || 0) + " מפתחות שיאים");
  }

  /**
   * מדליק או מכבה את ההפנייה לאליאקספרס בכל לחיצה שלישית.
   */
  async function toggleRedirect() {
    const next = !redirectEnabled;
    redirectEnabled = next;
    paintRedirect();
    const result = await adminPost({ action: "redirect", enabled: next });
    if (!result || !result.ok) {
      setStatus("ההגדרה עודכנה בדפדפן הזה בלבד — אין חיבור לשרת");
      return;
    }
    setStatus(next ? "ההפנייה הודלקה" : "ההפנייה כובתה");
  }

  injectStyle();
  dropLegacyToken();
  buildCube();
  panel = buildPanel();
  wirePanel();
})();
