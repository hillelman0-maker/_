/*
 * מנוע המבוך — פיזיקה, קלט, מלכודות וציור.
 * המנוע לא מכיר אף שלב ספציפי: הוא מקבל מערך שלבים (window.MazeLevels,
 * ראו את הפורמט בראש maze-levels.js) ובונה מכל שלב עולם חי עם מצב ריצה.
 *
 * עקרונות:
 *   - כל סוג מלכודת ממומש במקום אחד (buildTrap / updateTrap / drawTrap), כך שאין
 *     שכפול קוד בין שלבים — שלב הוא נתון בלבד.
 *   - פיזיקה בקצב קבוע (60 צעדים בשנייה) עם צעד כפול כשהפריים ארוך.
 *   - מוות ⇒ חזרה מיידית לתחילת השלב, בלי חלון קופץ ובלי כפתור.
 *   - Coyote Time ו־Jump Buffering כדי ששליטה לא תרגיש אשמה במוות.
 *
 * חוזה חיצוני: window.MazeGame = { start, goto, restart }.
 * אירועים: window "maze:hud" ({stage,total,deaths,best,unlocked,win}).
 */
(function () {
  "use strict";

  const W = 640;
  const H = 400;
  const GRAV = 0.58;
  const JUMP = -11.6;
  const RUN = 3.8;
  const MAXFALL = 13;
  const JUMP_CUT = -4.2; // גובה קפיצה משתנה: שחרור המקש חותך את העלייה
  const PW = 26;
  const PH = 32;
  const COYOTE = 6;      // פריימים שאפשר עוד לקפוץ אחרי שירדת מקצה
  const BUFFER = 7;      // פריימים שנשמרת לחיצת קפיצה מוקדמת
  const HITSTOP = 6;     // ≈100ms קפיאה מלאה ברגע הפגיעה
  const RESPAWN = 38;    // אנימציית מוות שלמה: קפיאה, פיצוץ ורעידת מסך
  const NEXT = 26;       // השהיה קצרה לפני השלב הבא

  const LEVELS = window.MazeLevels || [];

  // פלטה שטוחה בסגנון Level Devil: חול, דיו וקרם. בלי גרדיאנטים ובלי הצללות.
  const SAND = "#e8c170";
  const SAND_LINE = "#dcb35f";
  const INK = "#2b1b17";
  const CREAM = "#fbf8f0";

  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const face = new Image();
  face.src = "assets/face.png?v=3";

  /* ---------- אחסון התקדמות ---------- */

  const KEY_UNLOCKED = "maze:unlocked";
  const KEY_DEATHS = "maze:deaths";
  const KEY_BEST = "maze:best";

  function readNum(key, fallback) {
    try {
      const value = Number(localStorage.getItem(key));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeNum(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch (error) {
      /* אין אחסון — ההתקדמות תישמר עד לרענון */
    }
  }

  const lastStage = Math.max(1, LEVELS.length);
  let bestStage = Math.min(readNum(KEY_BEST, 1), lastStage);
  let unlocked = Math.min(Math.max(readNum(KEY_UNLOCKED, 1), bestStage), lastStage);
  let totalDeaths = readNum(KEY_DEATHS, 1) - 1; // 0 בפעם הראשונה
  if (totalDeaths < 0) totalDeaths = 0;

  /* ---------- מצב המשחק ---------- */

  let levelIndex = 0;
  let level = null;
  let player = null;
  let frame = 0;
  let state = "play";          // play | dead | clear | finished
  let stateTimer = 0;
  let started = false;

  // ספיד ראן: ריצה על 25 או 50 השלבים הראשונים, עם טיימר שלא נעצר בפסילה
  let run = null; // { limit, frames, reported }

  function runMs() {
    return Math.round(run.frames / 60 * 1000);
  }

  function levelEnd() {
    return run ? Math.min(run.limit, LEVELS.length) : LEVELS.length;
  }

  // דלתות מסיח שכבר התגלו: המידע נשמר בין פסילות, אחרת הדלת האמיתית
  // הייתה נעלמת בכל מוות ואי אפשר היה לסיים את השלב לעולם.
  const foundDecoys = new Set();

  const keys = { left: false, right: false };
  let jumpBuffer = 0;
  let jumpHeld = false;   // המקש עוד לחוץ ⇒ הקפיצה גבוהה
  let keyJump = false;    // מקש הקפיצה במקלדת
  let padJump = false;    // כפתור הקפיצה במסך (לפחות מצביע אחד לוחץ)
  let jumpFlip = false;   // שלב שמהפך מקשים בכל קפיצה
  let blinkShow = 0;      // פריימים שבהם פלטפורמות הזיכרון נראות

  // אפקטים חזותיים בלבד: פיצוץ המוות, רעידת מסך ומעיכה בנחיתה
  let particles = [];
  let shake = { power: 0, frames: 0 };
  let wasOnGround = true;
  let landFrames = 0;

  // מקלדת וכפתורי המסך מחזיקים את הקפיצה בנפרד; jumpHeld הוא האיחוד שלהם,
  // כדי ששחרור של מקור אחד לא יחתוך קפיצה שהמקור השני עדיין מחזיק.
  function syncJump() {
    jumpHeld = keyJump || padJump;
  }

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function overlap(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }

  /* ---------- בניית שלב מנתונים ---------- */

  function buildLevel(def) {
    const alreadyFound = foundDecoys.has(levelIndex);
    const world = {
      def,
      solids: (def.solid || []).map(r => ({ x: r[0], y: r[1], w: r[2], h: r[3] })),
      fakes: [],
      spikes: [],
      crushers: [],
      springs: [],
      zones: [],
      walls: [],
      movers: [],
      chases: [],
      decoys: [],
      buttons: [],
      blink: [],
      toggles: [],
      noJump: [],
      ice: [],
      keys: [],
      saws: [],
      fallsaws: [],
      balls: [],
      gates: [],
      signs: [],
      toggleGroup: "a",
      toggleTimer: 0,
      hasKey: false,
      quiet: 0,
      quietX: 0,
      quietY: 0,
      patienceDone: false,
      downpour: false,
      lastSpring: -1,
      melt: def.melt ? { x: def.melt[0], y: def.melt[1], w: def.melt[2], h: def.melt[3], speed: def.melt[4] || 3.5 } : null,
      ceil: def.ceil ? { y: def.ceil[0], speed: def.ceil[1] || 0.7, on: !!def.ceil[2] } : null,
      clone: def.clone || null,
      reverseZone: null,
      reverseDone: false,
      buttonReverse: false,
      moved: false,
      goal: null,
      revealed: alreadyFound || !(def.goal && def.goal.hidden),
      flash: { text: "", timer: 0 }
    };

    for (const d of def.traps || []) {
      switch (d.t) {
        case "fake":
          world.fakes.push({
            x: d.x, y: d.y, w: d.w, h: d.h,
            when: d.when || "step", near: d.near || 40, delay: d.delay || 0,
            slideTo: d.slideTo, slideSpeed: d.slideSpeed || 1.4,
            state: "idle", timer: 0, vy: 0, shake: 0
          });
          break;
        case "spike": {
          const armedFromStart = d.tx === undefined && !d.zone && !d.dormant;
          world.spikes.push({
            x: d.x, y: d.y, w: d.w, h: d.h,
            dir: d.dir || "up", mode: d.mode || "real",
            power: d.power || 13, tx: d.tx, zone: d.zone,
            alert: d.zone ? { x: d.zone[0], y: d.zone[1], w: d.zone[2], h: d.zone[3] } : null,
            dormant: !!d.dormant, delay: d.delay || 0,
            up: armedFromStart ? 1 : 0, pop: armedFromStart ? 1 : 0,
            armed: armedFromStart, wait: 0
          });
          break;
        }
        case "crusher":
          world.crushers.push({
            x: d.x, y0: d.y0, y1: d.y1, y: d.y0, w: d.w, h: d.h,
            tx: d.tx === undefined ? 1e9 : d.tx, rest: d.rest || 60,
            look: d.look || "hammer", state: "idle", timer: 0
          });
          break;
        case "spring":
          world.springs.push({
            x: d.x, y: d.y, w: d.w, h: d.h,
            power: d.power || 14, hidden: !!d.hidden, seen: false,
            appearAt: d.appearAt || 0, slideTo: d.slideTo, slideWhenLeave: d.slideWhenLeave,
            sliding: false
          });
          break;
        case "reverse":
        case "grav":
          world.zones.push({ kind: d.t, x: d.x, y: d.y, w: d.w, h: d.h });
          break;
        case "wall":
          world.walls.push({ x: d.x, y: d.y, w: d.w, h: d.h, patience: !!d.patience });
          break;
        case "mover":
          world.movers.push({
            x: d.x, y: d.y, w: d.w, h: d.h,
            x0: d.x, y0: d.y,
            range: d.range || 0, speed: d.speed || 1,
            axis: d.axis || "x", phase: d.phase || 0
          });
          break;
        case "chase":
          world.chases.push({
            x: d.x, speed: d.speed || 0.9, side: d.side || "left",
            tx: d.tx === undefined ? 1e9 : d.tx, go: false
          });
          break;
        case "decoy":
          world.decoys.push({ x: d.x, y: d.y, w: d.w, h: d.h, gone: false });
          break;
        case "button":
          world.buttons.push({
            x: d.x, y: d.y, w: d.w, h: d.h, pressed: false,
            action: d.action || "open", text: d.text || "", goalTo: d.goalTo || null
          });
          break;
        case "blink":
          world.blink.push({ x: d.x, y: d.y, w: d.w, h: d.h });
          break;
        case "toggle":
          world.toggles.push({ x: d.x, y: d.y, w: d.w, h: d.h, group: d.group || "a" });
          break;
        case "nojump":
          world.noJump.push({ x: d.x, y: d.y, w: d.w, h: d.h });
          break;
        case "ice":
          world.ice.push({ x: d.x, y: d.y, w: d.w, h: d.h });
          break;
        case "key":
          world.keys.push({
            x: d.x, y: d.y, w: d.w || 22, h: d.h || 22, got: false,
            fleeTo: d.fleeTo || null, fleeX: d.fleeX === undefined ? 1e9 : d.fleeX, fled: false
          });
          break;
        case "saw":
          world.saws.push({
            x0: d.x, x: d.x, y: d.y, baseY: d.y, w: d.w || 46, h: d.h || 46,
            range: d.range === undefined ? 128 : d.range,
            speed: d.speed === undefined ? 2 : d.speed, dir: 1, vy: 0, air: false
          });
          break;
        case "fallsaw":
          world.fallsaws.push({
            x: d.x, y: d.y === undefined ? -60 : d.y, y0: d.y === undefined ? -60 : d.y,
            y1: d.y1 === undefined ? 300 : d.y1, w: d.w || 44, h: d.h || 44,
            tx: d.tx === undefined ? 1e9 : d.tx, wait: -1, falling: false
          });
          break;
        case "ball":
          world.balls.push({ x: d.x, y: d.y, r: d.r || 34, speed: d.speed || 6, start: d.x });
          break;
        case "gate":
          world.gates.push({
            x: d.x, y: d.y === undefined ? 0 : d.y, w: d.w || 26, h: d.h || H,
            period: d.period || 90, phase: d.phase || 0,
            fast: d.fast || 2, fastX: d.fastX, boost: 1, open: false
          });
          break;
        case "sign":
          world.signs.push({ x: d.x, y: d.y, text: d.text || "" });
          break;
        default:
          break;
      }
    }

    const g = def.goal || { x: 560, y: 310, w: 38, h: 50 };
    world.goal = {
      x: g.x, y: g.y, w: g.w, h: g.h,
      hidden: !!g.hidden && !alreadyFound, locked: !!g.locked, flee: g.flee || null,
      hops: g.hops || 0, hopX: g.hopX === undefined ? 580 : g.hopX,
      appearAt: g.appear || 0,
      fleeRight: true
    };

    return world;
  }

  function placePlayer() {
    const spawn = (level.def.spawn || [30, 328]);
    player = {
      x: spawn[0], y: spawn[1], w: PW, h: PH,
      vx: 0, vy: 0, onGround: false, standing: null,
      coyote: 0, face: 1, trail: 0, jumping: false
    };
  }

  function loadLevel(index) {
    levelIndex = clamp(index, 0, LEVELS.length - 1);
    level = buildLevel(LEVELS[levelIndex]);
    placePlayer();
    frame = 0;
    state = "play";
    stateTimer = 0;
    particles = [];
    shake = { power: 0, frames: 0 };
    wasOnGround = true;
    landFrames = 0;
    jumpBuffer = 0;
    jumpFlip = false;
    blinkShow = 0;
    // המקשים לא מתאפסים כאן: השחקן עוד מחזיק אותם בזמן החזרה לחיים

    if (levelIndex + 1 > bestStage) {
      bestStage = levelIndex + 1;
      writeNum(KEY_BEST, bestStage);
      syncOnline();
    }
    if (levelIndex + 1 > unlocked) {
      unlocked = levelIndex + 1;
      writeNum(KEY_UNLOCKED, unlocked);
    }
    emit();
  }

  /* ---------- התקדמות משותפת ---------- */

  function emit() {
    window.dispatchEvent(new CustomEvent("maze:hud", {
      detail: {
        stage: levelIndex + 1,
        total: LEVELS.length,
        deaths: totalDeaths,
        best: bestStage,
        unlocked,
        win: state === "finished",
        run: run ? { limit: run.limit, ms: runMs(), done: !!run.reported } : null
      }
    }));
  }

  function applyOnline(data) {
    if (!data || !data.bests) return;
    const value = Number(data.bests.default);
    if (!Number.isFinite(value) || value <= bestStage) return;
    bestStage = Math.min(value, LEVELS.length);
    writeNum(KEY_BEST, bestStage);
    if (bestStage > unlocked) {
      unlocked = bestStage;
      writeNum(KEY_UNLOCKED, unlocked);
    }
    emit();
  }

  function loadOnline() {
    if (!window.OnlineScores) return;
    window.OnlineScores.get("maze", "default").then(applyOnline).catch(() => {});
  }

  function syncOnline() {
    if (!window.OnlineScores) return;
    window.OnlineScores.best("maze", "default", bestStage).then(applyOnline).catch(() => {});
  }

  /* ---------- מוות, ניצחון, מעברים ---------- */

  function kill() {
    if (state !== "play") return;
    state = "dead";
    stateTimer = RESPAWN;
    totalDeaths++;
    writeNum(KEY_DEATHS, totalDeaths + 1);
    burst();
    shake = { power: 15, frames: 25 };
    emit();
  }

  /** מפזר 15 ריבועים מנקודת הפגיעה — חזותי בלבד, ללא נגיעה בפיזיקה. */
  function burst() {
    particles = [];
    for (let i = 0; i < 15; i++) {
      const angle = (i / 15) * Math.PI * 2 + Math.random() * 0.6;
      const speed = 1.6 + Math.random() * 5;
      particles.push({
        x: player.x + PW / 2 + (Math.random() - 0.5) * PW,
        y: player.y + PH / 2 + (Math.random() - 0.5) * PH,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 3.2,
        size: 4 + Math.random() * 4,
        spin: Math.random() * Math.PI,
        spinSpeed: (Math.random() - 0.5) * 0.4,
        tone: i % 5 === 0 ? CREAM : INK
      });
    }
  }

  /** מקדם את החלקיקים ואת רעידת המסך. נקרא רק אחרי ה־hit-stop. */
  function updateDeath() {
    for (const p of particles) {
      p.vy += 0.62;
      p.x += p.vx;
      p.y += p.vy;
      p.spin += p.spinSpeed;
    }
    if (shake.frames > 0) shake.frames--;
  }

  function complete() {
    if (state !== "play") return;
    state = "clear";
    stateTimer = NEXT;
    const reached = levelIndex + 2;
    if (reached <= LEVELS.length && reached > unlocked) {
      unlocked = reached;
      writeNum(KEY_UNLOCKED, unlocked);
      emit();
    }
  }

  /* ---------- שאילתות ---------- */

  function gravityDir() {
    for (const z of level.zones) {
      if (z.kind !== "grav") continue;
      if (overlap(player, z)) return -1;
    }
    return 1;
  }

  // היפוך שמאל/ימין: נדלק ברגע שנכנסים לאזור ונשאר עד שיוצאים מצדו הימני.
  // (אזור שמחליף כיוון בכל פריים היה הופך לקיר — אי אפשר ללכת לתוכו.)
  function reversedControls() {
    return !!level.reverseZone || !!level.buttonReverse;
  }

  function solidsNow() {
    const list = [];
    for (const s of level.solids) list.push(s);
    for (const m of level.movers) list.push(m);
    for (const w of level.walls) if (!w.gone) list.push(w);
    if (level.melt && level.melt.w > 0) list.push(level.melt);
    for (const f of level.fakes) {
      if (f.state === "idle" || f.state === "shake" || f.state === "slide") list.push(f);
    }
    for (const b of level.blink) list.push(b);
    return list;
  }

  function spikeBox(s) {
    const len = s.h * s.up;
    if (len <= 0) return null;
    if (s.dir === "down") return { x: s.x, y: s.y, w: s.w, h: len };
    return { x: s.x, y: s.y - len, w: s.w, h: len };
  }

  function launch(power, gdir) {
    player.vy = -power * gdir;
    player.onGround = false;
    player.standing = null;
    player.coyote = 0;
    player.jumping = false; // שיגור אינו קפיצה: אין לחתוך אותו
  }

  /* ---------- עדכון מלכודות ---------- */

  function updateTraps(gdir) {
    // משטחים נעים (והסחיבה של מי שעומד עליהם)
    for (const m of level.movers) {
      const prevX = m.x;
      const prevY = m.y;
      m.phase += 0.018 * m.speed;
      if (m.axis === "y") m.y = m.y0 + Math.sin(m.phase) * m.range;
      else m.x = m.x0 + Math.sin(m.phase) * m.range;
      if (player.standing === m) {
        player.x += m.x - prevX;
        player.y += m.y - prevY;
      }
    }

    // פטישים / תקרות נופלות
    for (const c of level.crushers) {
      if (c.state === "idle" && player.x + PW > c.tx) {
        c.state = "fall";
      } else if (c.state === "fall") {
        c.y += 7;
        if (c.y >= c.y1) {
          c.y = c.y1;
          c.state = "rest";
          c.timer = c.rest;
        }
      } else if (c.state === "rest") {
        c.timer--;
        if (c.timer <= 0) c.state = "rise";
      } else if (c.state === "rise") {
        c.y -= 4;
        if (c.y <= c.y0) {
          c.y = c.y0;
          c.state = "idle";
        }
      }
    }

    // דוקרנים: סטטיים, מושהים, או ישנים עד שהדלת המזויפת מתגלה
    for (const s of level.spikes) {
      if (s.dormant && !level.revealed) continue;
      let trigger = false;
      if (s.tx !== undefined) trigger = player.x + PW > s.tx;
      else if (s.alert) trigger = overlap(player, s.alert);
      else trigger = true;
      if (!trigger) continue;
      if (!s.armed) {
        s.armed = true;
        s.wait = s.delay;
      }
      if (s.wait > 0) s.wait--;
      else {
        s.up = Math.min(1, s.up + 0.14);
        // הופעה חזותית מהירה (3 פריימים); טווח הפגיעה נשאר כמו שהיה
        s.pop = Math.min(1, s.pop + 0.34);
      }
    }

    // רצפות מתפוררות או מחליקות
    for (const f of level.fakes) {
      if (f.state === "gone") continue;
      if (f.state === "idle") {
        if (f.when === "button") continue; // נפתחות רק בלחיצה על כפתור
        let trigger;
        const feet = player.y + PH;
        const overX = player.x < f.x + f.w && player.x + PW > f.x;
        if (f.when === "step") {
          // עמידה בדיוק על המשטח: אין חפיפה אנכית, לכן בודקים את כפות הרגליים
          trigger = overX && Math.abs(feet - f.y) <= 3 && player.vy >= 0;
        } else {
          trigger = Math.abs((player.x + PW / 2) - (f.x + f.w / 2)) < f.w / 2 + f.near &&
            Math.abs(feet - f.y) < 80;
        }
        if (trigger) {
          if (f.slideTo !== undefined) {
            f.state = "slide";
          } else {
            f.state = "shake";
            f.timer = f.delay;
          }
        }
      } else if (f.state === "slide") {
        // הבור "מחליק" הצידה ומשאיר חור איפה שעמדת לנחות
        f.x += f.slideTo > f.x ? f.slideSpeed : -f.slideSpeed;
        if (Math.abs(f.slideTo - f.x) < f.slideSpeed) {
          f.x = f.slideTo;
          f.vy = 0;
          f.state = "fall";
        }
      } else if (f.state === "shake") {
        f.shake = Math.sin(frame * 0.9) * 2.5;
        f.timer--;
        if (f.timer <= 0) f.state = "fall";
      } else if (f.state === "fall") {
        f.shake = 0;
        f.vy += 0.55;
        f.y += f.vy;
        if (f.y > H + 60) f.state = "gone";
      }
    }

    // כפתור: פותח את הדלת, מהפך את המקשים לתמיד ומפיל את הרצפות המסומנות
    for (const b of level.buttons) {
      if (b.pressed || !overlap(player, b)) continue;
      b.pressed = true;
      if (b.action === "reverse") {
        level.buttonReverse = true;
        level.flash = { text: "המקשים התהפכו.", timer: 120 };
      } else if (b.action === "saw") {
        level.downpour = true;
        level.flash = { text: "מסורים מהתקרה.", timer: 120 };
      } else if (b.action === "ceil") {
        if (level.ceil) level.ceil.on = true;
        level.flash = { text: "התקרה יורדת.", timer: 120 };
      } else if (b.action === "trap") {
        level.buttonReverse = true;
        level.goal.hidden = false;
        if (b.goalTo) {
          level.goal.x = b.goalTo[0];
          level.goal.y = b.goalTo[1];
        }
        level.flash = { text: b.text || "פספסת!", timer: 160 };
      } else {
        level.buttonReverse = true;
        level.goal.hidden = false;
        level.flash = { text: "הדלת נפתחה. גם הראש שלך.", timer: 120 };
        for (const f of level.fakes) {
          if (f.when !== "button" || f.state !== "idle") continue;
          f.state = "shake";
          f.timer = f.delay;
        }
      }
      if (level.def.boss && level.buttons.every(x => x.pressed)) {
        level.goal.hidden = false;
        level.flash = { text: "הדלת יצאה לדרך.", timer: 140 };
      }
    }

    // היפוך מקשים: קורה פעם אחת באמצע האזור, וממשיך עד סוף השלב
    if (!level.reverseDone) {
      for (const z of level.zones) {
        if (z.kind !== "reverse") continue;
        if (player.x + PW / 2 >= z.x + z.w / 2) {
          level.reverseZone = z;
          level.reverseDone = true;
          level.flash = { text: "המקשים התהפכו!", timer: 120 };
          break;
        }
      }
    }

    // קיר רודף
    for (const c of level.chases) {
      if (!c.go) {
        if (c.side === "right") c.go = player.x < c.tx;
        else c.go = player.x + PW > c.tx;
      }
      if (c.go) c.x += c.speed * (c.side === "right" ? -1 : 1);
    }

    // דלת מזויפת
    for (const d of level.decoys) {
      if (d.gone || !overlap(player, d)) continue;
      d.gone = true;
      foundDecoys.add(levelIndex);
      level.revealed = true;
      level.goal.hidden = false;
      level.flash = { text: "זו לא הדלת.", timer: 110 };
      for (const s of level.spikes) {
        if (s.dormant) {
          s.dormant = false;
          s.armed = true;
          s.wait = s.delay;
        }
      }
      kill();
    }

    // מסור נע שקופץ כשהשחק כופץ לידו
    for (const s of level.saws) {
      s.x += s.speed * s.dir;
      if (s.x > s.x0 + s.range) { s.x = s.x0 + s.range; s.dir = -1; }
      if (s.x < s.x0 - s.range) { s.x = s.x0 - s.range; s.dir = 1; }
      if (s.air) {
        s.vy += 0.55;
        s.y += s.vy;
        if (s.y >= s.baseY) { s.y = s.baseY; s.vy = 0; s.air = false; }
      }
    }

    // מסורים שנופלים מהתקרה אחרי השהיה
    for (const f of level.fallsaws) {
      if (f.wait === -1 && !f.falling && f.y === f.y0 && player.x + PW > f.tx) f.wait = 15;
      if (f.wait > 0) f.wait--;
      else if (f.wait === 0) { f.wait = -2; f.falling = true; }
      if (f.falling) {
        f.y += 8;
        if (f.y >= f.y1) { f.y = f.y1; f.falling = false; }
      }
    }
    if (level.downpour && frame % 90 === 0) {
      level.fallsaws.push({
        x: 48 + (Math.floor(frame / 90) % 15) * 38, y: -50, y0: -50, y1: 300,
        w: 40, h: 40, tx: 1e9, wait: -2, falling: true
      });
    }

    // כדור דוקרנים
    for (const b of level.balls) {
      b.x += b.speed;
      if (b.x > W + b.r * 2) b.x = b.start - W * 0.5;
    }

    // קירות מספריים
    for (const g of level.gates) {
      if (g.fastX !== undefined && player.x > g.fastX) g.boost = g.fast;
      g.phase += (Math.PI * 2 / g.period) * g.boost;
      g.open = Math.sin(g.phase) > 0;
    }

    // רצפה שמתכווצת
    if (level.melt && level.moved) {
      level.melt.x += level.melt.speed;
      level.melt.w -= level.melt.speed;
      if (level.melt.w < 0) level.melt.w = 0;
    }

    // תקרה יורדת
    if (level.ceil && level.ceil.on && level.ceil.y < H) level.ceil.y += level.ceil.speed;

    // קפיצים שמחליקים
    for (const s of level.springs) {
      if (!s.sliding) continue;
      s.x += s.slideTo > s.x ? 4 : -4;
      if (Math.abs(s.slideTo - s.x) < 4) { s.x = s.slideTo; s.sliding = false; }
    }
  }

  /* ---------- עדכון ראשי ---------- */

  function update() {
    frame++;
    if (level.flash.timer > 0) level.flash.timer--;
    if (blinkShow > 0) blinkShow--;

    // החלפת המצב נדחית: הספירה מתחילה ברגע הקפיצה
    if (level.toggleTimer > 0) {
      level.toggleTimer--;
      if (level.toggleTimer === 0) level.toggleGroup = level.toggleGroup === "a" ? "b" : "a";
    }

    const gdir = gravityDir();
    updateTraps(gdir);

    const reversed = reversedControls();
    const dir = ((keys.right ? 1 : 0) - (keys.left ? 1 : 0)) * (reversed ? -1 : 1) * (jumpFlip ? -1 : 1);
    if (dir) player.face = dir;
    if (keys.left || keys.right) level.moved = true;

    // רוח: דחיפה מחזורית, או אזור שמהפך את כיוונה
    let windX = 0;
    if (level.def.wind) {
      const w = level.def.wind;
      const cycle = (frame + (w.phase || 0)) % ((w.period || 120) + (w.dur || 60));
      if (cycle >= (w.period || 120)) windX = w.force || 0;
      if (w.zone && player.x < w.zone[0] + w.zone[2] && player.x + PW > w.zone[0] &&
        player.y < w.zone[1] + w.zone[3] && player.y + PH > w.zone[1]) {
        windX = w.zoneForce || 0;
      }
    }

    // קרח: תאוצה וחיכוך במקום עצירה מיידית
    let onIce = !!level.def.friction;
    if (!onIce) {
      for (const z of level.ice) {
        if (overlap(player, z)) { onIce = true; break; }
      }
    }
    if (onIce) {
      const fr = level.def.friction || 0.96;
      player.vx = clamp(player.vx * fr + dir * 0.45, -RUN, RUN) + windX;
    } else {
      player.vx = dir * RUN + windX;
    }

    player.x += player.vx;
    if (level.def.wrap) {
      if (player.x < -PW) player.x = W - 1;
      if (player.x > W - 1) player.x = -PW + 1;
    } else {
      if (player.x < 0) player.x = 0;
      if (player.x + PW > W) player.x = W - PW;
    }

    let boxes = solidsNow();
    for (const p of boxes) {
      if (player.vx > 0 && overlap(player, p)) player.x = p.x - PW;
      else if (player.vx < 0 && overlap(player, p)) player.x = p.x + p.w;
    }

    if (player.onGround) player.coyote = COYOTE;
    else player.coyote = Math.max(0, player.coyote - 1);

    if (level.def.patience) {
      // "עמידה במקום" נמדדת לפי תזוזה בפועל ולא לפי מקש לחוץ: מי שמחזיק
      // ימינה כשהוא חסום בקיר עדיין עומד, אחרת הקיר לא נפתח אף פעם.
      const movedNow = Math.abs(player.x - level.quietX) > 0.5 ||
        Math.abs(player.y - level.quietY) > 0.5;
      level.quiet = movedNow ? 0 : level.quiet + 1;
      level.quietX = player.x;
      level.quietY = player.y;
      if (!level.patienceDone && level.quiet >= level.def.patience.frames) {
        level.patienceDone = true;
        for (const w of level.walls) if (w.patience) w.gone = true;
        level.goal.hidden = false;
        level.goal.x = clamp(player.x + 70, 0, W - level.goal.w);
        level.goal.y = clamp(player.y - 18, 0, H - level.goal.h);
        level.flash = { text: "הקיר ויתר.", timer: 150 };
      }
    }

    if (jumpBuffer > 0) {
      jumpBuffer--;
      let blocked = false;
      for (const z of level.noJump) {
        if (overlap(player, z)) { blocked = true; break; }
      }
      if (player.coyote > 0 && !blocked) {
        player.vy = JUMP * gdir;
        player.onGround = false;
        player.coyote = 0;
        jumpBuffer = 0;
        player.jumping = true;
        blinkShow = 26;
        if (level.def.flipOnJump) jumpFlip = !jumpFlip;
        if (level.def.toggleOnJump) {
          const delay = level.def.toggleDelay || 0;
          if (delay > 0) level.toggleTimer = delay;
          else level.toggleGroup = level.toggleGroup === "a" ? "b" : "a";
        }
        for (const s of level.saws) {
          if (!s.air && Math.abs((player.x + PW / 2) - s.x) < 128) { s.air = true; s.vy = -12; }
        }
      }
    }

    // גובה קפיצה משתנה: שחרור המקש בשלב העלייה חותך אותה
    if (player.jumping) {
      if (!jumpHeld && player.vy < JUMP_CUT) player.vy = JUMP_CUT;
      if (player.vy >= 0 || player.onGround) player.jumping = false;
    }

    // מהירות הנפילה חסומה, אבל שיגור מלמטה לא נחתך בתקרת המהירות
    const nextVy = player.vy + GRAV * gdir;
    player.vy = gdir > 0 ? Math.min(nextVy, MAXFALL) : Math.max(nextVy, -MAXFALL);
    player.y += player.vy;
    player.onGround = false;
    player.standing = null;

    for (const p of boxes) {
      if (!overlap(player, p)) continue;
      if (player.vy > 0) {
        player.y = p.y - PH;
        player.vy = 0;
        if (gdir > 0) {
          player.onGround = true;
          player.standing = p;
        }
      } else if (player.vy < 0) {
        player.y = p.y + p.h;
        player.vy = 0;
        if (gdir < 0) {
          player.onGround = true;
          player.standing = p;
        }
      }
    }

    // קפיצה אוטומטית: כל נחיתה מדרדרת קפיצה
    if (level.def.autoJump && player.onGround && gdir > 0) {
      player.vy = -11;
      player.onGround = false;
      player.standing = null;
      player.jumping = false;
    }

    // קפיצה רצופה: כל עוד מקש הקפיצה לחוץ, גם נחיתה בלי אירוע מקלדת נוסף
    // מקפיצה שוב. בלי זה הקפיצה הרצופה הייתה תלויה בחזרות המקלדת של מערכת
    // ההפעלה — שנעצרות ברגע שלוחצים מקש כיוון נוסף (וינדוס חוזר רק על המקש
    // האחרון), ובמסך המגע בכלל לא מגיעות.
    if (jumpHeld && player.onGround && gdir > 0) {
      jumpBuffer = Math.max(jumpBuffer, 1);
    }

    // קפיצים
    let touchedSpring = -1;
    for (let i = 0; i < level.springs.length; i++) {
      const s = level.springs[i];
      if (s.appearAt && frame < s.appearAt) continue;
      if (!overlap(player, s)) continue;
      s.seen = true;
      touchedSpring = i;
      launch(s.power, gdir);
    }
    if (level.lastSpring >= 0 && touchedSpring !== level.lastSpring) {
      for (const s of level.springs) {
        if (s.slideWhenLeave === level.lastSpring) s.sliding = true;
      }
    }
    level.lastSpring = touchedSpring;

    // דוקרנים: קטלניים, מקפיצים, או תפאורה
    for (const s of level.spikes) {
      const box = spikeBox(s);
      if (!box || !overlap(player, box)) continue;
      if (s.mode === "bounce") launch(s.power, gdir);
      else if (s.mode === "real") kill();
    }

    for (const c of level.crushers) {
      if (c.state === "rise") continue;
      if (overlap(player, { x: c.x, y: c.y, w: c.w, h: c.h })) kill();
    }

    for (const t of level.toggles) {
      if (t.group !== level.toggleGroup) continue;
      if (overlap(player, { x: t.x, y: t.y - t.h, w: t.w, h: t.h })) { kill(); break; }
    }

    for (const k of level.keys) {
      if (k.got) continue;
      if (!k.fled && k.fleeTo && player.x > k.fleeX) {
        k.fled = true;
        k.x = k.fleeTo[0];
        k.y = k.fleeTo[1];
        level.flash = { text: "המפתח ברח.", timer: 110 };
        continue;
      }
      if (!overlap(player, k)) continue;
      k.got = true;
      level.hasKey = true;
      level.flash = { text: "המפתח ביד.", timer: 100 };
      for (const f of level.fakes) {
        if (f.when !== "key" || f.state !== "idle") continue;
        f.state = "shake";
        f.timer = 6;
      }
    }

    for (const g of level.gates) {
      if (g.open) continue;
      if (overlap(player, { x: g.x, y: g.y, w: g.w, h: g.h })) { kill(); break; }
    }

    for (const s of level.saws) {
      if (overlap(player, { x: s.x - s.w / 2, y: s.y - s.h / 2, w: s.w, h: s.h })) { kill(); break; }
    }

    for (const b of level.balls) {
      if (overlap(player, { x: b.x - b.r, y: b.y - b.r, w: b.r * 2, h: b.r * 2 })) { kill(); break; }
    }

    for (const f of level.fallsaws) {
      if (overlap(player, { x: f.x, y: f.y, w: f.w, h: f.h })) { kill(); break; }
    }

    if (level.clone) {
      const ghost = { x: player.x, y: player.y + level.clone.dy, w: PW, h: PH };
      for (const s of level.spikes) {
        const box = spikeBox(s);
        if (box && overlap(ghost, box)) { kill(); break; }
      }
    }

    if (level.ceil && level.ceil.on && player.y < level.ceil.y) kill();

    for (const c of level.chases) {
      const box = c.side === "right"
        ? { x: c.x, y: 0, w: 42, h: H }
        : { x: c.x - 42, y: 0, w: 42, h: H };
      if (overlap(player, box)) kill();
    }

    if (player.y > H + 40 || player.y < -220) kill();

    if (level.goal.hidden && level.goal.appearAt && frame >= level.goal.appearAt) {
      level.goal.hidden = false;
      level.flash = { text: "הדלת הופיעה.", timer: 100 };
    }

    goalStep(gdir);

    const gateOpen = !level.goal.locked || level.hasKey;
    if (state === "play" && overlap(player, level.goal) && !level.goal.hidden && gateOpen) complete();
  }

  function goalStep(gdir) {
    const g = level.goal;
    if (g.hidden) return;
    const cx = player.x + PW / 2;
    if (g.flee) {
      const dist = Math.abs(cx - (g.x + g.w / 2));
      if (dist < g.flee.dist) {
        g.fleeRight = cx < g.x + g.w / 2;
        const step = g.flee.force === "left" ? -g.flee.speed
          : g.flee.force === "right" ? g.flee.speed
            : g.flee.speed * (g.fleeRight ? 1 : -1);
        g.x = clamp(g.x + step, 0, g.flee.maxX);
      }
    }
    if (g.hops > 0) {
      const dist = Math.abs(cx - (g.x + g.w / 2));
      if (dist < 90) {
        g.x = cx < W / 2 ? g.hopX : 60;
        g.hops--;
        level.flash = { text: "היא ברחה.", timer: 90 };
      }
    }
    void gdir;
  }

  /* ---------- ציור ---------- */

  /* ---------- ציור ---------- */

  const SHAKE_PAD = 18;

  function drawBackground() {
    ctx.fillStyle = SAND;
    ctx.fillRect(-SHAKE_PAD, -SHAKE_PAD, W + SHAKE_PAD * 2, H + SHAKE_PAD * 2);

    // רשת חול כהה בקווים שטוחים — בלי גרדיאנט ובלי הצללה
    ctx.strokeStyle = SAND_LINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= W; x += 40) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, H);
    }
    for (let y = 0; y <= H; y += 40) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(W, y + 0.5);
    }
    ctx.stroke();
  }

  function drawSlab(x, y, w, h) {
    if (w <= 0 || h <= 0) return;
    ctx.fillStyle = INK;
    ctx.fillRect(x, y, w, h);
  }

  function drawSpikes(s) {
    const shown = s.pop === undefined ? s.up : s.pop;
    if (shown <= 0.02) return;
    const len = s.h * shown;
    const teeth = Math.max(2, Math.round(s.w / 14));
    const tw = s.w / teeth;
    const base = s.y;
    const tip = s.dir === "down" ? s.y + len : s.y - len;

    ctx.fillStyle = INK;
    ctx.beginPath();
    for (let i = 0; i < teeth; i++) {
      const left = s.x + i * tw;
      ctx.moveTo(left, base);
      ctx.lineTo(left + tw / 2, tip);
      ctx.lineTo(left + tw, base);
      ctx.closePath();
    }
    ctx.fill();

    // קו בסיס דק שמראה איפה הדוקרנים יושבים גם כשהם מכווצים
    ctx.fillStyle = INK;
    ctx.fillRect(s.x, s.dir === "down" ? s.y - 2 : s.y, s.w, 2);
  }

  function drawCrusher(c) {
    ctx.fillStyle = INK;
    ctx.fillRect(c.x, c.y, c.w, c.h);

    ctx.fillStyle = CREAM;
    if (c.look === "spike") {
      const teeth = Math.max(2, Math.round(c.w / 14));
      const tw = c.w / teeth;
      ctx.beginPath();
      for (let i = 0; i < teeth; i++) {
        const left = c.x + i * tw;
        ctx.moveTo(left + 1, c.y + c.h);
        ctx.lineTo(left + tw / 2, c.y + c.h + 9);
        ctx.lineTo(left + tw - 1, c.y + c.h);
        ctx.closePath();
      }
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(c.x + c.w / 2 - 8, c.y + c.h - 11);
      ctx.lineTo(c.x + c.w / 2 + 8, c.y + c.h - 11);
      ctx.lineTo(c.x + c.w / 2, c.y + c.h);
      ctx.closePath();
      ctx.fill();
    }
  }

  function drawDoor(g) {
    // מסגרת דיו עבה ופנים קרם — דלת שאפשר לזהות מהצד השני של המסך
    ctx.fillStyle = INK;
    ctx.fillRect(g.x - 5, g.y - 5, g.w + 10, g.h + 10);
    ctx.fillStyle = CREAM;
    ctx.fillRect(g.x, g.y, g.w, g.h);

    ctx.fillStyle = INK;
    ctx.fillRect(g.x + g.w - 13, g.y + g.h * 0.52 - 3, 6, 6);

    // דלת נעולה: פס רוחבי עם חור מפתח, עד שהמפתח ביד
    if (g.locked && level && !level.hasKey) {
      ctx.fillStyle = INK;
      ctx.fillRect(g.x, g.y + g.h * 0.34, g.w, 10);
      ctx.fillStyle = CREAM;
      ctx.fillRect(g.x + g.w / 2 - 2, g.y + g.h * 0.34 + 3, 4, 4);
    }
  }

  function drawChase(c) {
    // אותו מקום בדיוק כמו ה-hitbox: בצד ימין הגוף מתחיל ב-c.x ונמשך 44px
    const bodyX = c.side === "right" ? c.x : c.x - 44;
    ctx.fillStyle = INK;
    ctx.fillRect(bodyX, 0, 44, H);
    ctx.fillStyle = CREAM;
    const teeth = 16;
    const th = H / teeth;
    // השיניים פונות תמיד לעבר השחקן
    const toothBase = c.side === "right" ? c.x + 13 : c.x - 13;
    ctx.beginPath();
    for (let i = 0; i < teeth; i++) {
      ctx.moveTo(toothBase, i * th);
      ctx.lineTo(c.x, i * th + th / 2);
      ctx.lineTo(toothBase, (i + 1) * th);
      ctx.closePath();
    }
    ctx.fill();
  }

  function drawSpring(s) {
    if (s.hidden && !s.seen) return;
    ctx.fillStyle = INK;
    ctx.fillRect(s.x, s.y - 8, s.w, 8);
    ctx.fillStyle = CREAM;
    for (let i = 0; i < 3; i++) {
      ctx.fillRect(s.x + 3 + i * (s.w / 3), s.y - 6, s.w / 6, 2);
    }
  }

  function drawButton(b) {
    ctx.fillStyle = INK;
    ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.fillStyle = CREAM;
    const lift = b.pressed ? 1 : 3;
    ctx.fillRect(b.x + 3, b.y + 3 + lift, Math.max(2, b.w - 6), Math.max(2, b.h - 6 - lift));
  }

  function drawGate(g) {
    // החריץ מסומן תמיד, והקיר עצמו רק כשהוא סגור
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.strokeRect(g.x, g.y, g.w, g.h);
    if (!g.open) drawSlab(g.x, g.y, g.w, g.h);
  }

  function drawBall(b) {
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fill();

    // שיניים בכיוון הסיבוב
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + frame * 0.12;
      const half = 0.12;
      ctx.beginPath();
      ctx.moveTo(b.x + Math.cos(a - half) * (b.r - 1), b.y + Math.sin(a - half) * (b.r - 1));
      ctx.lineTo(b.x + Math.cos(a) * (b.r + 8), b.y + Math.sin(a) * (b.r + 8));
      ctx.lineTo(b.x + Math.cos(a + half) * (b.r - 1), b.y + Math.sin(a + half) * (b.r - 1));
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = CREAM;
    ctx.beginPath();
    ctx.arc(b.x, b.y, Math.max(2, b.r * 0.22), 0, Math.PI * 2);
    ctx.fill();
  }

  function drawSaw(s) {
    const r = s.w / 2;
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.fill();

    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + frame * 0.09;
      const half = 0.13;
      ctx.beginPath();
      ctx.moveTo(s.x + Math.cos(a - half) * r, s.y + Math.sin(a - half) * r);
      ctx.lineTo(s.x + Math.cos(a) * (r + 8), s.y + Math.sin(a) * (r + 8));
      ctx.lineTo(s.x + Math.cos(a + half) * r, s.y + Math.sin(a + half) * r);
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = CREAM;
    ctx.beginPath();
    ctx.arc(s.x, s.y, Math.max(2, r * 0.24), 0, Math.PI * 2);
    ctx.fill();
  }

  function drawFallSaw(f) {
    ctx.fillStyle = INK;
    ctx.fillRect(f.x + 8, f.y, f.w - 16, 8);
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo(f.x + i * (f.w / 3), f.y + 8);
      ctx.lineTo(f.x + (i + 0.5) * (f.w / 3), f.y + f.h);
      ctx.lineTo(f.x + (i + 1) * (f.w / 3), f.y + 8);
      ctx.closePath();
      ctx.fill();
    }
  }

  function drawKey(k) {
    const y = k.y + k.h / 2;
    ctx.fillStyle = INK;
    ctx.fillRect(k.x + 9, y - 3, k.w - 9, 6);
    ctx.fillRect(k.x + k.w - 12, y + 3, 4, 6);
    ctx.fillRect(k.x + k.w - 20, y + 3, 4, 6);
    ctx.beginPath();
    ctx.arc(k.x + 9, y, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = SAND;
    ctx.beginPath();
    ctx.arc(k.x + 9, y, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawSign(s) {
    ctx.font = "700 16px ui-monospace, 'Cascadia Mono', Consolas, monospace";
    ctx.textAlign = "center";
    const width = ctx.measureText(s.text).width + 16;
    ctx.fillStyle = CREAM;
    ctx.fillRect(s.x - width / 2, s.y - 20, width, 26);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.strokeRect(s.x - width / 2 + 1, s.y - 19, width - 2, 24);
    ctx.fillStyle = INK;
    ctx.fillText(s.text, s.x, s.y - 2);
    ctx.textAlign = "start";
  }

  /* ---------- שחקן: פרצוף קיים, תנועה חדשה ---------- */

  function drawPlayer() {
    if (!player) return;

    if (player.onGround && !wasOnGround) landFrames = 7;
    wasOnGround = player.onGround;
    if (landFrames > 0) landFrames--;

    let scaleX = 1;
    let scaleY = 1;
    if (!player.onGround) {
      // מתיחה באוויר לפי מהירות הנפילה / העלייה
      const stretch = Math.min(1, Math.abs(player.vy) / 13);
      scaleY = 1 + 0.2 * stretch;
      scaleX = 1 - 0.15 * stretch;
    } else if (landFrames > 0) {
      // מעיכה קצרה ברגע הנחיתה
      const squash = landFrames / 7;
      scaleY = 1 - 0.3 * squash;
      scaleX = 1 + 0.24 * squash;
    }

    const walking = player.onGround && Math.abs(player.vx) > 0.4;
    const bob = walking ? Math.sin(frame * 0.5) * 1.6 : 0;
    const direction = player.face < 0 ? -1 : 1;

    ctx.save();
    // העוגן בתחתית הגוף: המעיכה והמתיחה לא מזיזות את הרגליים מהקרקע
    ctx.translate(player.x + PW / 2, player.y + PH + bob);
    ctx.scale(scaleX * direction, scaleY);

    if (face.complete && face.naturalWidth) {
      const side = Math.min(face.naturalWidth, face.naturalHeight);
      const sourceX = (face.naturalWidth - side) / 2;
      const sourceY = (face.naturalHeight - side) / 2;
      ctx.drawImage(
        face,
        sourceX, sourceY, side, side,
        -PW / 2, -PH, PW, PH
      );
    } else {
      ctx.fillStyle = CREAM;
      ctx.fillRect(-PW / 2, -PH, PW, PH);
    }

    ctx.restore();
  }

  /* ---------- חלקיקים, רעידה והודעות ---------- */

  function exploded() {
    return state === "dead" && RESPAWN - stateTimer > HITSTOP;
  }

  function shakeOffset() {
    if (shake.frames <= 0) return { x: 0, y: 0 };
    const falloff = shake.frames / 25;
    return {
      x: (Math.random() - 0.5) * shake.power * falloff,
      y: (Math.random() - 0.5) * shake.power * falloff
    };
  }

  function drawParticles() {
    for (const p of particles) {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.spin);
      ctx.fillStyle = p.tone;
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
      ctx.restore();
    }
  }

  function drawDark() {
    if (!level.def.dark || !player) return;
    const lightX = player.x + PW / 2;
    const lightY = player.y + PH / 2;
    const radius = 104;
    // חושך מוחלט מחוץ לעיגול, ומעבר הדרגתי לשחור בתוכו: המרכז נקי והשפה אטומה.
    // הגרדיאנט נמשך עד הקצה, ומעבר לרדיוס הגרדיאנט ממלא בצבע האחרון — שחור מלא.
    const fog = ctx.createRadialGradient(lightX, lightY, radius * 0.16, lightX, lightY, radius);
    fog.addColorStop(0, "rgba(0, 0, 0, 0)");
    fog.addColorStop(0.45, "rgba(0, 0, 0, 0.42)");
    fog.addColorStop(0.78, "rgba(0, 0, 0, 0.86)");
    fog.addColorStop(1, "rgba(0, 0, 0, 1)");
    ctx.fillStyle = fog;
    ctx.fillRect(-SHAKE_PAD, -SHAKE_PAD, W + SHAKE_PAD * 2, H + SHAKE_PAD * 2);
  }

  function drawPlate(text, centerY, fontSize) {
    ctx.font = "700 " + fontSize + "px ui-monospace, 'Cascadia Mono', Consolas, monospace";
    ctx.textAlign = "center";
    const width = Math.max(90, ctx.measureText(text).width + 34);
    const height = fontSize + 18;
    const x = (W - width) / 2;
    const y = centerY - height / 2;
    ctx.fillStyle = CREAM;
    ctx.fillRect(x, y, width, height);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 3;
    ctx.strokeRect(x + 1.5, y + 1.5, width - 3, height - 3);
    ctx.fillStyle = INK;
    ctx.fillText(text, W / 2, centerY + fontSize * 0.36);
    ctx.textAlign = "start";
  }

  function drawMessages() {
    if (level.flash.timer > 0) {
      ctx.globalAlpha = Math.min(1, level.flash.timer / 45);
      drawPlate(level.flash.text, 60, 18);
      ctx.globalAlpha = 1;
    }
    if (state === "clear") {
      ctx.globalAlpha = Math.min(1, stateTimer / 12);
      drawPlate("עברת!", H / 2 - 30, 24);
      ctx.globalAlpha = 1;
    }
    if (state === "dead" && !exploded()) {
      // הבזק הפגיעה: קפיאה של 100ms עם מסך בהיר לפני שהחלקיקים עפים
      ctx.fillStyle = "rgba(251, 248, 240, 0.5)";
      ctx.fillRect(0, 0, W, H);
    }
  }

  /* ---------- גוף הסצנה ---------- */

  function drawWorld() {
    for (const s of level.solids) drawSlab(s.x, s.y, s.w, s.h);
    // רק קירות מלכודת שמסומנים כ-patience מצוירים; קירות בלתי נראים (למשל שלב 8) נשארים בלתי נראים
    for (const w of level.walls) if (!w.gone && w.patience) drawSlab(w.x, w.y, w.w, w.h);
    for (const m of level.movers) drawSlab(m.x, m.y, m.w, m.h);
    for (const f of level.fakes) {
      if (f.state === "gone") continue;
      drawSlab(f.x + f.shake, f.y, f.w, f.h);
    }

    // פלטפורמות זיכרון: נראות בעמידה וברגעים שאחרי קפיצה
    if (!level.moved || blinkShow > 0) {
      for (const b of level.blink) drawSlab(b.x, b.y, b.w, b.h);
    }

    for (const s of level.spikes) drawSpikes(s);
    for (const c of level.crushers) drawCrusher(c);
    for (const s of level.springs) drawSpring(s);
    for (const b of level.buttons) drawButton(b);
    for (const c of level.chases) drawChase(c);

    for (const t of level.toggles) {
      drawSpikes({
        x: t.x, y: t.y, w: t.w, h: t.h, dir: "up",
        up: t.group === level.toggleGroup ? 1 : 0
      });
    }

    for (const g of level.gates) drawGate(g);
    for (const b of level.balls) drawBall(b);
    for (const s of level.saws) drawSaw(s);
    for (const f of level.fallsaws) drawFallSaw(f);
    for (const k of level.keys) if (!k.got) drawKey(k);
    for (const s of level.signs) drawSign(s);

    if (level.melt) drawSlab(level.melt.x, level.melt.y, level.melt.w, level.melt.h);

    if (level.ceil && level.ceil.y > 0) {
      ctx.fillStyle = INK;
      ctx.fillRect(0, 0, W, level.ceil.y);
      ctx.fillStyle = CREAM;
      for (let i = 0; i < 20; i++) {
        ctx.beginPath();
        ctx.moveTo(i * 32 + 7, level.ceil.y);
        ctx.lineTo(i * 32 + 16, level.ceil.y + 10);
        ctx.lineTo(i * 32 + 25, level.ceil.y);
        ctx.closePath();
        ctx.fill();
      }
    }

    if (level.clone && player) {
      ctx.globalAlpha = 0.35;
      drawSlab(player.x, player.y + level.clone.dy, PW, PH);
      ctx.globalAlpha = 1;
    }

    if (!level.goal.hidden) drawDoor(level.goal);
    for (const d of level.decoys) if (!d.gone) drawDoor(d);
  }

  function draw() {
    const jitter = shakeOffset();

    ctx.save();
    ctx.translate(jitter.x, jitter.y);
    drawBackground();
    drawWorld();
    if (!exploded()) drawPlayer();
    ctx.restore();

    if (exploded()) drawParticles();
    drawDark();
    drawMessages();
  }

  /* ---------- לופ ---------- */

  let lastTime = 0;
  let acc = 0;

  function loop(now) {
    requestAnimationFrame(loop);
    if (!lastTime) lastTime = now;
    let dt = (now - lastTime) / 16.6667;
    lastTime = now;
    if (dt > 3) dt = 3;
    acc += dt;

    while (acc >= 1) {
      acc -= 1;
      step();
    }

    if (level) draw();
  }

  function step() {
    if (run && !run.reported) run.frames++;
    if (state === "play") {
      update();
      return;
    }
    if (state === "dead") {
      stateTimer--;
      // Hit-stop: הפריימים הראשונים קפואים לגמרי, ורק אחריכם החלקיקים והרעידה
      if (RESPAWN - stateTimer > HITSTOP) updateDeath();
      if (stateTimer <= 0) loadLevel(levelIndex);
      return;
    }
    if (state === "clear") {
      stateTimer--;
      if (stateTimer <= 0) {
        if (levelIndex + 1 >= levelEnd()) {
          state = "finished";
          if (run && !run.reported) {
            run.reported = true;
            window.dispatchEvent(new CustomEvent("maze:speedrun", {
              detail: { limit: run.limit, ms: runMs() }
            }));
          }
          emit();
        } else {
          loadLevel(levelIndex + 1);
        }
      }
    }
  }

  /* ---------- קלט ---------- */

  /**
   * האם האירוע הוא המקש המבוקש. הבדיקה לפי שם המקש וגם לפי מיקומו הפיזי
   * (event.code), כדי ש־WASD יעבוד גם כשמקלדת המשתמש בפריסה אחרת או כש־Caps Lock דולק.
   * @param {KeyboardEvent} event
   * @param {string} key
   * @param {string} code
   * @returns {boolean}
   */
  function isKey(event, key, code) {
    const name = String(event.key || "").toLowerCase();
    return name === key || String(event.code || "") === code;
  }

  function press(event) {
    const left = isKey(event, "arrowleft", "ArrowLeft") || isKey(event, "a", "KeyA");
    const right = isKey(event, "arrowright", "ArrowRight") || isKey(event, "d", "KeyD");
    const jump = isKey(event, "arrowup", "ArrowUp") || isKey(event, " ", "Space") ||
      isKey(event, "spacebar", "Space") || isKey(event, "w", "KeyW");
    if (!left && !right && !jump) return;
    event.preventDefault();
    if (left) keys.left = true;
    if (right) keys.right = true;
    if (jump) {
      jumpBuffer = BUFFER;
      keyJump = true;
      syncJump();
    }
  }

  function release(event) {
    if (isKey(event, "arrowleft", "ArrowLeft") || isKey(event, "a", "KeyA")) keys.left = false;
    if (isKey(event, "arrowright", "ArrowRight") || isKey(event, "d", "KeyD")) keys.right = false;
    if (isKey(event, "arrowup", "ArrowUp") || isKey(event, " ", "Space") ||
      isKey(event, "spacebar", "Space") || isKey(event, "w", "KeyW")) {
      keyJump = false;
      syncJump();
    }
  }

  /**
   * האם המקלדת נמצאת בשדה טקסט (למשל שם לשיא). מקשי המשחק לא נחטפים שם,
   * אחרת אי אפשר להקליד R או להזיז את הסמן עם החצים בטופס הפתוח.
   * @param {KeyboardEvent} event
   * @returns {boolean}
   */
  function isTyping(event) {
    const el = event.target;
    if (!el || !el.tagName) return false;
    return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true;
  }

  document.addEventListener("keydown", event => {
    if (isTyping(event)) return;
    if (isKey(event, "r", "KeyR")) {
      loadLevel(levelIndex);
      return;
    }
    if (event.key === "Escape") {
      window.dispatchEvent(new CustomEvent("maze:menu"));
      return;
    }
    press(event);
  });
  document.addEventListener("keyup", release);

  // כפתורי המסך: כל מצביע נרשם בנפרד והשחרור מזוהה לפי pointerId. כך אצבע
  // שמחליקה מהכפתור או עכבר שמשחרר מחוץ לו לא משאירים מקש "תקוע", אך גם
  // לא חותכים קפיצה ארוכה ברגע שמזיזים את האצבע לעבר כפתור כיוון.
  const padPointers = new Map();

  function syncPadJump() {
    padJump = false;
    for (const act of padPointers.values()) {
      if (act === "jump") { padJump = true; break; }
    }
    syncJump();
  }

  function applyPad(act, down) {
    if (act === "left") keys.left = down;
    if (act === "right") keys.right = down;
    if (act !== "jump") return;
    syncPadJump();
    if (down) jumpBuffer = BUFFER;
  }

  document.querySelectorAll(".pad button").forEach(btn => {
    btn.addEventListener("pointerdown", event => {
      event.preventDefault();
      padPointers.set(event.pointerId, btn.dataset.act);
      applyPad(btn.dataset.act, true);
    });
  });

  function releasePad(event) {
    const act = padPointers.get(event.pointerId);
    if (!act) return;
    padPointers.delete(event.pointerId);
    applyPad(act, false);
  }

  document.addEventListener("pointerup", releasePad);
  document.addEventListener("pointercancel", releasePad);

  // מעבר חלון/טאב באמצע לחיצה משאיר מקשים לחוצים בלי keyup או pointerup
  function releaseAllInput() {
    padPointers.clear();
    keys.left = false;
    keys.right = false;
    keyJump = false;
    padJump = false;
    jumpBuffer = 0;
    syncJump();
  }

  window.addEventListener("blur", releaseAllInput);

  face.addEventListener("load", () => { if (level) draw(); });

  /* ---------- API ---------- */

  window.MazeGame = {
    start(index) {
      loadOnline();
      loadLevel(index || 0);
      if (!started) {
        started = true;
        requestAnimationFrame(loop);
      }
    },
    goto(index) {
      if (run && !run.reported) run = null;
      loadLevel(index);
    },
    restart() {
      loadLevel(levelIndex);
    },
    // ספיד ראן: 25 או 50 שלבים מההתחלה, הטיימר ממשיך גם אחרי פסילות
    speedrun(limit) {
      const total = LEVELS.length;
      const size = Number(limit) === 50 ? 50 : 25;
      run = { limit: Math.min(size, total), frames: 0, reported: false };
      loadLevel(0);
      if (!started) {
        started = true;
        requestAnimationFrame(loop);
      }
      emit();
    },
    stopSpeedrun() {
      run = null;
      emit();
    },
    snapshot() {
      return {
        stage: levelIndex + 1, total: LEVELS.length, deaths: totalDeaths,
        best: bestStage, unlocked, state,
        x: Math.round(player.x), y: Math.round(player.y), frame,
        run: run ? { limit: run.limit, ms: runMs(), done: !!run.reported } : null
      };
    }
  };
})();
