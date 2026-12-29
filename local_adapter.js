/* Browser localStorage + IndexedDB adapter for static hosting (e.g. Netlify).
 * Automatically steps aside if a local Python `app.py` backend is running.
 */
"use strict";

(function () {
  const ORIG_FETCH = window.fetch.bind(window);
  const STORAGE_KEY = "ironlog_v3_data";
  const IDB_NAME = "ironlog_media_db";
  const IDB_STORE = "blobs";
  let isStaticMode = true; // Vercel static mode (no Python backend) — avoids /api/state 404 on load
  const objectUrlCache = new Map(); // idb_key -> objectURL

  // ---------------------------------------------------------------------------
  // IndexedDB Binary Store (Photos + Cached Audio Blobs)
  // ---------------------------------------------------------------------------
  function openMediaDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("IndexedDB unavailable"));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(key, blob) {
    const db = await openMediaDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(blob, key);
      tx.oncomplete = () => {
        if (objectUrlCache.has(key)) URL.revokeObjectURL(objectUrlCache.get(key));
        objectUrlCache.set(key, URL.createObjectURL(blob));
        resolve(key);
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbGet(key) {
    if (!key) return null;
    const db = await openMediaDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbDelete(key) {
    if (!key) return;
    if (objectUrlCache.has(key)) {
      URL.revokeObjectURL(objectUrlCache.get(key));
      objectUrlCache.delete(key);
    }
    const db = await openMediaDb();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function idbClearAll() {
    for (const u of objectUrlCache.values()) URL.revokeObjectURL(u);
    objectUrlCache.clear();
    const db = await openMediaDb();
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function resolveMediaUrl(key) {
    if (!key) return null;
    if (objectUrlCache.has(key)) return objectUrlCache.get(key);
    try {
      const blob = await idbGet(key);
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      objectUrlCache.set(key, url);
      return url;
    } catch (_) {
      return null;
    }
  }

  function dataUrlToBlob(dataUrl) {
    const [meta, b64] = dataUrl.split(",");
    const mimeMatch = (meta || "").match(/data:([^;]+)/);
    const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";
    const bin = atob(b64 || "");
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  // Non-destructive migration of any legacy base64 blobs out of localStorage into IndexedDB
  async function migrateLegacyBlobs(d) {
    let changed = false;
    for (const st of d.stations || []) {
      if (st.photo_data && st.photo_data.startsWith("data:")) {
        const key = `station:${st.id}`;
        try {
          await idbPut(key, dataUrlToBlob(st.photo_data));
          st.photo_idb = key;
          delete st.photo_data;
          changed = true;
        } catch (_) {}
      }
    }
    for (const sn of d.snaps || []) {
      if (sn.data_url && sn.data_url.startsWith("data:")) {
        const key = `snap:${sn.id}`;
        try {
          await idbPut(key, dataUrlToBlob(sn.data_url));
          sn.idb_key = key;
          delete sn.data_url;
          changed = true;
        } catch (_) {}
      }
    }
    for (const item of d.machine_library || []) {
      const ac = item.audio_cache || {};
      for (const [k, val] of Object.entries(ac)) {
        if (typeof val === "string" && val.startsWith("data:")) {
          const key = `audio:${item.id}:${k}`;
          try {
            await idbPut(key, dataUrlToBlob(val));
            ac[k] = `idb://${key}`;
            changed = true;
          } catch (_) {}
        }
      }
    }
    if (changed) saveData(d);
  }

  // ---------------------------------------------------------------------------
  // Constants & Sanitization Helpers
  // ---------------------------------------------------------------------------
  const MUSCLE_GROUPS = {
    chest: { label: "Chest", side: "front", region: "upper", balance: "push" },
    front_delts: { label: "Front Delts", side: "front", region: "upper", balance: "push" },
    side_delts: { label: "Side Delts", side: "both", region: "upper", balance: "push" },
    rear_delts: { label: "Rear Delts", side: "back", region: "upper", balance: "pull" },
    biceps: { label: "Biceps", side: "front", region: "upper", balance: "pull" },
    triceps: { label: "Triceps", side: "back", region: "upper", balance: "push" },
    forearms: { label: "Forearms", side: "both", region: "upper", balance: "pull" },
    lats: { label: "Lats", side: "back", region: "upper", balance: "pull" },
    upper_back: { label: "Upper Back", side: "back", region: "upper", balance: "pull" },
    lower_back: { label: "Lower Back", side: "back", region: "upper", balance: "pull" },
    traps: { label: "Traps", side: "back", region: "upper", balance: "pull" },
    abs: { label: "Abs", side: "front", region: "upper", balance: "core" },
    obliques: { label: "Obliques", side: "front", region: "upper", balance: "core" },
    quads: { label: "Quads", side: "front", region: "lower", balance: "push" },
    hamstrings: { label: "Hamstrings", side: "back", region: "lower", balance: "pull" },
    glutes: { label: "Glutes", side: "back", region: "lower", balance: "pull" },
    calves: { label: "Calves", side: "both", region: "lower", balance: "push" },
  };

  const LANGS = {
    "en-IN": { label: "English", tts: "en-IN", voice: "ashwin_en_sports_energetic", instr: "Reply in crisp, practical Indian English." },
    enhi: { label: "Hinglish", tts: "hi-IN", voice: "shubh_enhi_companion", instr: "Reply in natural Hinglish (Roman script) with gym terminology." },
    "hi-IN": { label: "Hindi (हिन्दी)", tts: "hi-IN", voice: "ratan_hi_sports", instr: "Reply in natural Hindi (Devanagari) with gym terminology." },
    "bn-IN": { label: "Bengali (বাংলা)", tts: "bn-IN", voice: "shubh_enhi_companion", instr: "Reply in natural Bengali (বাংলা script) with everyday gym terminology." },
    "gu-IN": { label: "Gujarati (ગુજરાતી)", tts: "gu-IN", voice: "shubh_enhi_companion", instr: "Reply in natural Gujarati (ગુજરાતી script) with everyday gym terminology." },
    "kn-IN": { label: "Kannada (ಕನ್ನಡ)", tts: "kn-IN", voice: "chetan_kn_conversation", instr: "Reply in natural Kannada with everyday gym terminology." },
    "ml-IN": { label: "Malayalam (മലയാളം)", tts: "ml-IN", voice: "shubh_enhi_companion", instr: "Reply in natural Malayalam (മലയാളം script) with everyday gym terminology." },
    "mr-IN": { label: "Marathi (मराठी)", tts: "mr-IN", voice: "ratan_hi_sports", instr: "Reply in natural Marathi (Devanagari script) with everyday gym terminology." },
    "od-IN": { label: "Odia (ଓଡ଼ିଆ)", tts: "od-IN", voice: "shubh_enhi_companion", instr: "Reply in natural Odia (ଓଡ଼ିଆ script) with everyday gym terminology." },
    "pa-IN": { label: "Punjabi (ਪੰਜਾਬੀ)", tts: "pa-IN", voice: "ratan_hi_sports", instr: "Reply in natural Punjabi (Gurmukhi script) with everyday gym terminology." },
    "ta-IN": { label: "Tamil (தமிழ்)", tts: "ta-IN", voice: "gokul_ta_narration", instr: "Reply in natural Tamil with everyday gym terminology." },
    "te-IN": { label: "Telugu (తెలుగు)", tts: "te-IN", voice: "tarun_te_narration", instr: "Reply in natural Telugu with everyday gym terminology." },
  };

  const VOICES = [
    { id: "ashwin_en_sports_energetic", label: "Ashwin (EN · Sports Energetic)", lang: "en-IN" },
    { id: "shubh_en_sports", label: "Shubh (EN · Sports Coach)", lang: "en-IN" },
    { id: "simran_en_conversation", label: "Simran (EN · Conversational)", lang: "en-IN" },
    { id: "shubh_enhi_companion", label: "Shubh (Hinglish · Companion)", lang: "hi-IN" },
    { id: "ishita_enhi_companion", label: "Ishita (Hinglish · Companion)", lang: "hi-IN" },
    { id: "ratan_hi_sports", label: "Ratan (HI · Sports Coach)", lang: "hi-IN" },
    { id: "priya_hi_recovery", label: "Priya (HI · Calm Recovery)", lang: "hi-IN" },
    { id: "gokul_ta_narration", label: "Gokul (TA · Narration)", lang: "ta-IN" },
    { id: "tarun_te_narration", label: "Tarun (TE · Narration)", lang: "te-IN" },
    { id: "chetan_kn_conversation", label: "Chetan (KN · Conversational)", lang: "kn-IN" },
  ];

  const uid = () => Math.random().toString(16).slice(2, 12);
  const localIsoOf = (dt) => new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const todayIso = () => localIsoOf(new Date());
  const nowIso = () => new Date().toISOString();
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      if (!blob) return resolve(null);
      const r = new FileReader();
      r.onload = () => resolve(typeof r.result === "string" ? r.result : null);
      r.onerror = () => resolve(null);
      r.readAsDataURL(blob);
    });
  }

  function clampNum(val, min, max, fallback) {
    if (val === "" || val === null || val === undefined) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function isoWeekKey(dateStr) {
    const d = new Date(dateStr + "T12:00:00");
    const dayNum = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - dayNum + 3);
    const firstThu = new Date(d.getFullYear(), 0, 4);
    const wk = 1 + Math.round(((d - firstThu) / 86400000 - 3 + ((firstThu.getDay() + 6) % 7)) / 7);
    return `${d.getFullYear()}-W${String(wk).padStart(2, "0")}`;
  }

  function defaultStations() {
    const ts = nowIso();
    const list = [
      { id: "def_bench", name: "Bench Press", number: "1", mode: "strength", weight_increment: 2.5, primary_muscles: ["chest"], secondary_muscles: ["front_delts", "triceps"] },
      { id: "def_incline", name: "Incline Chest Press", number: "2", mode: "strength", weight_increment: 2.5, primary_muscles: ["chest", "front_delts"], secondary_muscles: ["triceps"] },
      { id: "def_latpull", name: "Lat Pulldown", number: "3", mode: "strength", weight_increment: 5, primary_muscles: ["lats", "upper_back"], secondary_muscles: ["biceps", "rear_delts"] },
      { id: "def_row", name: "Seated Cable Row", number: "4", mode: "strength", weight_increment: 5, primary_muscles: ["lats", "upper_back"], secondary_muscles: ["biceps", "rear_delts"] },
      { id: "def_ohp", name: "Shoulder Press", number: "5", mode: "strength", weight_increment: 2.5, primary_muscles: ["front_delts", "side_delts"], secondary_muscles: ["triceps"] },
      { id: "def_legpress", name: "Leg Press", number: "6", mode: "strength", weight_increment: 10, primary_muscles: ["quads", "glutes"], secondary_muscles: ["hamstrings", "calves"] },
      { id: "def_squat", name: "Squat Rack", number: "7", mode: "strength", weight_increment: 5, primary_muscles: ["quads", "glutes"], secondary_muscles: ["hamstrings", "lower_back"] },
      { id: "def_curl", name: "Bicep Curl", number: "8", mode: "strength", weight_increment: 1.25, primary_muscles: ["biceps"], secondary_muscles: ["forearms"] },
      { id: "def_tricep", name: "Tricep Pushdown", number: "9", mode: "strength", weight_increment: 2.5, primary_muscles: ["triceps"], secondary_muscles: ["forearms"] },
      { id: "def_treadmill", name: "Treadmill", number: "10", mode: "cardio", weight_increment: 1, primary_muscles: ["quads", "calves"], secondary_muscles: ["glutes", "hamstrings"] },
    ];
    return list.map((s) => ({ ...s, photo_idb: null, archived: false, created_at: ts, updatedAt: ts }));
  }

  function defaultData() {
    return {
      version: 3,
      profile: {
        nickname: "", intro_seen: false, streak_mode: "weekly", freezes_available: 2,
        body_weight_kg: 70, height_cm: 170, daily_cal_target: 450, strength_met: 5, updatedAt: nowIso(),
        ai_settings: { enabled: true, api_key: "", preferred_language: "en-IN", preferred_voice: "ashwin_en_sports_energetic", device_tts_fallback: true },
      },
      stations: defaultStations(), sessions: [], frozen_weeks: [], daily_activity: {}, machine_library: [],
      progression_snapshots: {}, ai_cache: {}, snaps: [], chat: [],
    };
  }

  function loadData() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!raw || typeof raw !== "object") return defaultData();
      const base = defaultData();
      const prof = { ...base.profile, ...(raw.profile || {}), ai_settings: { ...base.profile.ai_settings, ...(raw.profile?.ai_settings || {}) } };
      prof.body_weight_kg = clampNum(prof.body_weight_kg, 1, 300, 70);
      prof.height_cm = clampNum(prof.height_cm, 80, 260, 170);
      prof.daily_cal_target = clampNum(prof.daily_cal_target, 1, 10000, 450);
      prof.strength_met = clampNum(prof.strength_met, 1, 15, 5);
      prof.freezes_available = Math.round(clampNum(prof.freezes_available, 0, 30, 2));
      const merged = { ...base, ...raw, profile: prof };
      if (!Array.isArray(merged.stations) || (merged.stations.length === 0 && (!Array.isArray(merged.sessions) || merged.sessions.length === 0))) {
        merged.stations = defaultStations();
        saveData(merged);
      }
      return merged;
    } catch (_) { return defaultData(); }
  }
  function saveData(d) { localStorage.setItem(STORAGE_KEY, JSON.stringify(d)); }

  function calcE1rm(w, add, r) {
    const tot = Math.max(0, (Number(w) || 0) + (Number(add) || 0));
    const reps = Math.max(1, Math.round(Number(r) || 1));
    return reps === 1 ? round2(tot) : round2(tot * (1 + reps / 30));
  }
  function calcStrengthPts(s, w, add, r) {
    return round2(Math.max(1, Number(s) || 1) * Math.max(0, (Number(w) || 0) + (Number(add) || 0)) * (1 + Math.max(1, Number(r) || 1) / 30));
  }
  function calcCardioPts(dur, add, cal) {
    return round2((Number(cal) || 0) * (1 + (Number(add) || 0) / 100) + (Number(dur) || 0) * 10);
  }

  function enrichEntry(e, st) {
    const mode = e.mode || st?.mode || "strength";
    const stName = e.station_name || st?.name || "Station";
    const exName = String(e.exercise_name || stName).trim().slice(0, 80) || stName;
    const base = { id: e.id || uid(), station_id: e.station_id || st?.id || "", station_name: stName, exercise_name: exName, station_number: e.station_number ?? st?.number ?? "", mode, logged_at: e.logged_at || nowIso(), note: String(e.note || "").slice(0, 160) };
    if (mode === "cardio") {
      const dur = Math.max(0, Number(e.duration_min) || 0), add = Math.max(0, Number(e.additional_weight) || 0), cal = Math.max(0, Number(e.calories) || 0);
      return { ...base, duration_min: dur, additional_weight: add, calories: cal, points: calcCardioPts(dur, add, cal) };
    }
    const sets = Math.max(1, Math.round(Number(e.sets) || 1)), reps = Math.max(1, Math.round(Number(e.reps) || 1));
    const w = Math.max(0, Number(e.weight) || 0), add = Math.max(0, Number(e.additional_weight) || 0);
    const rpe = e.rpe ? Math.max(1, Math.min(10, Number(e.rpe))) : null;
    return { ...base, sets, reps, weight: w, additional_weight: add, total_weight: round2(w + add), rpe, e1rm: calcE1rm(w, add, reps), points: calcStrengthPts(sets, w, add, reps), volume: round2(sets * reps * (w + add)) };
  }

  function summarizeSession(s) {
    const entries = s.entries || [];
    let sp = 0, cp = 0, sets = 0, vol = 0; const sids = new Set();
    entries.forEach((e) => {
      if (e.mode === "cardio") { cp += e.points || 0; sets += 1; }
      else { sp += e.points || 0; sets += e.sets || 1; vol += e.volume || 0; }
      if (e.station_id) sids.add(e.station_id);
    });
    const tot = round2(sp + cp);
    const spct = tot > 0 ? round2((sp / tot) * 100) : 0;
    const endRefMs = (s.is_paused && s.paused_at) ? new Date(s.paused_at).getTime() : Date.now();
    const dur = s.is_active ? Math.min(14400, Math.max(0, Math.floor((endRefMs - new Date(s.started_at).getTime()) / 1000) - (s.paused_sec || 0))) : Math.min(14400, s.duration_sec || 0);
    return { ...s, duration_sec: dur, total_points: tot, strength_points: round2(sp), cardio_points: round2(cp), strength_pct: spct, cardio_pct: round2(100 - spct), exercise_count: sids.size || entries.length, entry_count: entries.length, total_sets: sets, total_volume: round2(vol), last_logged_at: entries.length ? entries[entries.length - 1].logged_at : "" };
  }

  function computeProgression(st, sessions) {
    const rows = sessions.filter((s) => !s.is_active).sort((a, b) => a.date.localeCompare(b.date)).map((s) => {
      const m = (s.entries || []).filter((e) => e.station_id === st.id);
      if (!m.length) return null;
      if (st.mode === "cardio") return { date: s.date, metric: m.reduce((a, e) => a + e.points, 0), duration_min: m.reduce((a, e) => a + e.duration_min, 0), calories: m.reduce((a, e) => a + e.calories, 0) };
      const best = Math.max(...m.map((e) => e.e1rm || 0)), maxW = Math.max(...m.map((e) => (e.weight || 0) + (e.additional_weight || 0)));
      const totS = m.reduce((a, e) => a + (e.sets || 1), 0), totR = m.reduce((a, e) => a + (e.sets || 1) * (e.reps || 1), 0);
      return { date: s.date, metric: best, e1rm: best, max_weight: maxW, avg_reps: round2(totR / totS), sets: totS };
    }).filter(Boolean);
    if (rows.length < 2) return { station_id: st.id, station_name: st.name, mode: st.mode, status: "Insufficient Data", trend_pct: null, pr_value: rows[0]?.metric || 0, latest: rows[0] || null, suggested_target: "Log 2+ sessions to unlock progression.", reason: "Need at least 2 comparable sessions." };
    const recent = rows.slice(-5), first = recent[0].metric, last = recent[recent.length - 1].metric, pr = Math.max(...rows.map((r) => r.metric));
    const delta = first > 0 ? round2(((last - first) / first) * 100) : 0;
    const spread = Math.max(...recent.map((r) => r.metric)) > 0 ? ((Math.max(...recent.map((r) => r.metric)) - Math.min(...recent.map((r) => r.metric))) / Math.max(...recent.map((r) => r.metric))) * 100 : 0;
    let status = "Stable", reason = `Holding steady (${delta >= 0 ? "+" : ""}${delta}%).`;
    if ((rows.length >= 3 && ((rows[rows.length - 1].metric - rows[rows.length - 3].metric) / (rows[rows.length - 3].metric || 1)) * 100 <= -3) || delta <= -5) { status = "Recent Decline"; reason = `Down ${delta}% across recent sessions.`; }
    else if (delta >= 2 || (last >= pr && last > rows[rows.length - 2].metric)) { status = "Improving"; reason = `Up ${delta}% across last ${recent.length} sessions.`; }
    else if (rows.length >= 3 && spread < 2) { status = "Potential Plateau"; reason = `Flat spread across ${recent.length} sessions.`; }
    const l = rows[rows.length - 1], inc = st.weight_increment || 2.5;
    const target = st.mode === "cardio" ? `${Math.round(l.duration_min + 2)} min` : `${round2(l.max_weight + inc)} kg × ${Math.max(1, Math.round(l.avg_reps))} reps`;
    return { station_id: st.id, station_name: st.name, mode: st.mode, status, trend_pct: delta, pr_value: pr, latest: l, suggested_target: target, reason };
  }

  async function buildState(d) {
    await migrateLegacyBlobs(d);
    const completed = d.sessions.filter((s) => !s.is_active).map(summarizeSession).sort((a, b) => b.date.localeCompare(a.date));
    const activeRaw = d.sessions.find((s) => s.is_active);
    const tIso = todayIso();
    const curWk = isoWeekKey(tIso);
    const wkCounts = {}, wkPts = {};
    completed.forEach((s) => { const w = isoWeekKey(s.date); wkCounts[w] = (wkCounts[w] || 0) + 1; wkPts[w] = (wkPts[w] || 0) + s.total_points; });
    const frozen = new Set(d.frozen_weeks || []);
    // Real remaining seconds until end of Sunday (weekly) and end of today (daily)
    const nowDt = new Date();
    const endOfDay = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() + 1, 0, 0, 0);
    const secLeftDay = Math.max(0, Math.floor((endOfDay.getTime() - nowDt.getTime()) / 1000));
    const daysToEndOfWeek = 7 - ((nowDt.getDay() + 6) % 7); // Mon=7, Sun=1
    const endOfWeek = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() + daysToEndOfWeek, 0, 0, 0);
    const secLeftWeek = Math.max(0, Math.floor((endOfWeek.getTime() - nowDt.getTime()) / 1000));

    const weeksHist = [];
    for (let i = 11; i >= 0; i--) {
      const dt = new Date(); dt.setDate(dt.getDate() - i * 7);
      const iso = localIsoOf(dt), wk = isoWeekKey(iso);
      weeksHist.push({ week: wk, start: iso, label: dt.toLocaleDateString("en-US", { month: "short", day: "numeric" }), workouts: wkCounts[wk] || 0, points: wkPts[wk] || 0, frozen: frozen.has(wk), active: (wkCounts[wk] || 0) > 0 || frozen.has(wk), is_current: i === 0 });
    }
    let wStreak = 0;
    for (let i = weeksHist.length - 1; i >= 0; i--) {
      if (weeksHist[i].active) wStreak++;
      else if (i === weeksHist.length - 1) continue;
      else break;
    }
    const wStatus = (wkCounts[curWk] || 0) > 0
      ? "active"
      : frozen.has(curWk)
        ? "frozen"
        : (wStreak > 0 ? (secLeftWeek <= 48 * 3600 ? "expiring" : "pending") : "broken");

    const wt = clampNum(d.profile.body_weight_kg, 1, 300, 70);
    const tgt = clampNum(d.profile.daily_cal_target, 1, 10000, 500);
    const met = clampNum(d.profile.strength_met, 1, 15, 5);
    const act = d.daily_activity[tIso] || {};
    let cardioCal = 0, strengthCal = 0, totalCardioMins = 0;
    completed.filter((s) => s.date === tIso).forEach((s) => {
      let cMins = 0, hasStr = false;
      (s.entries || []).forEach((e) => { if (e.mode === "cardio") { cardioCal += e.calories || 0; cMins += e.duration_min || 0; } else hasStr = true; });
      totalCardioMins += cMins;
      if (hasStr) strengthCal += met * 3.5 * wt / 200 * Math.max(0, (s.duration_sec || 0) / 60 - cMins);
    });
    const steps = act.steps || 0;
    const nonWorkoutOnly = act.non_workout_steps_only !== false;
    // When "Non-workout steps only" is unchecked, deduct estimated cardio-workout steps (~110 steps/min) so cardio isn't double-counted
    const effectiveSteps = nonWorkoutOnly ? steps : Math.max(0, steps - Math.round(totalCardioMins * 110));
    const stepCal = round2(effectiveSteps * wt * 0.0005), workCal = round2(cardioCal + strengthCal);
    const totalBurnedRounded = Math.round(workCal + stepCal);
    const rem = Math.max(0, Math.round(tgt) - totalBurnedRounded);
    const daily_calories = {
      date: tIso, body_weight_kg: wt, target_kcal: tgt, strength_met: met, workout_kcal: workCal, cardio_kcal: round2(cardioCal), strength_kcal_estimate: round2(strengthCal),
      steps, non_workout_steps_only: nonWorkoutOnly, effective_steps: effectiveSteps, step_kcal: stepCal, total_burned_kcal: totalBurnedRounded,
      remaining_kcal: rem, completion_pct: Math.round(Math.min(100, (totalBurnedRounded / tgt) * 100)), rest_day: Boolean(act.rest_day),
      activity_split: rem > 0 && !act.rest_day ? { brisk_walk_min: round2(rem / (wt * 0.065)), brisk_walk_steps: Math.round(rem / (wt * 0.0005)), incline_treadmill_min: round2(rem / (wt * 0.11)), light_jog_cycling_min: round2(rem / (wt * 0.13)) } : null,
    };

    const progressions = {};
    d.stations.forEach((st) => { progressions[st.id] = computeProgression(st, d.sessions); });

    const heatmap = {};
    completed.forEach((s) => { const h = heatmap[s.date] || { workouts: 0, points: 0, duration_sec: 0 }; h.workouts++; h.points += s.total_points; h.duration_sec += s.duration_sec; heatmap[s.date] = h; });

    const stationsResolved = await Promise.all(d.stations.map(async (s) => ({
      ...s,
      photo_url: s.photo_idb ? await resolveMediaUrl(s.photo_idb) : (s.photo_data || null),
    })));
    const snapsResolved = await Promise.all((d.snaps || []).map(async (sn) => ({
      ...sn,
      url: sn.idb_key ? await resolveMediaUrl(sn.idb_key) : (sn.data_url || sn.url || null),
    })));

    const aiSet = d.profile.ai_settings || {};
    const hasLocalKey = Boolean((aiSet.api_key || "").trim());
    const profPublic = { ...d.profile, ai_settings: { ...aiSet, api_key: "" } };

    const stationPbs = d.stations.map((st) => {
      const stSessions = completed.filter((s) => (s.entries || []).some((e) => e.station_id === st.id));
      if (!stSessions.length) return null;
      const entries = stSessions.flatMap((s) => (s.entries || []).filter((e) => e.station_id === st.id).map((e) => ({ ...e, _date: s.date })));
      if (st.mode === "cardio") {
        const maxPts = Math.max(0, ...entries.map((e) => e.points || 0));
        const maxDur = Math.max(0, ...entries.map((e) => e.duration_min || 0));
        const maxCal = Math.max(0, ...entries.map((e) => e.calories || 0));
        return { station_id: st.id, name: st.name, number: st.number || "", mode: st.mode, archived: Boolean(st.archived), sessions: stSessions.length, pb: { max_points: maxPts, max_duration_min: maxDur, max_calories: maxCal }, deltas: {}, progression_status: progressions[st.id]?.status || "—" };
      }
      const max1rm = Math.max(0, ...entries.map((e) => e.e1rm || 0));
      const maxWt = Math.max(0, ...entries.map((e) => (e.weight || 0) + (e.additional_weight || 0)));
      const maxPts = Math.max(0, ...entries.map((e) => e.points || 0));
      return { station_id: st.id, name: st.name, number: st.number || "", mode: st.mode, archived: Boolean(st.archived), sessions: stSessions.length, pb: { max_e1rm: max1rm, max_weight: maxWt, max_points: maxPts }, deltas: {}, progression_status: progressions[st.id]?.status || "—" };
    }).filter(Boolean);

    // Median duration resists outliers (e.g. a forgotten 3-hour open timer)
    const sortedDurs = completed.map((s) => s.duration_sec || 0).filter((n) => n > 0).sort((a, b) => a - b);
    const medianDur = sortedDurs.length
      ? (sortedDurs.length % 2 === 1 ? sortedDurs[(sortedDurs.length - 1) / 2] : Math.round((sortedDurs[sortedDurs.length / 2 - 1] + sortedDurs[sortedDurs.length / 2]) / 2))
      : 0;

    return {
      profile: profPublic,
      stations: stationsResolved,
      active_session: activeRaw ? summarizeSession(activeRaw) : null,
      recent_sessions: completed.slice(0, 40),
      streaks: {
        mode: d.profile.streak_mode || "weekly",
        weekly: { streak: wStreak, best: wStreak, status: wStatus, current_week: curWk, current_week_frozen: frozen.has(curWk), workouts_this_week: wkCounts[curWk] || 0, seconds_left: secLeftWeek, milestones: [4, 12, 26, 52].map((m) => ({ target: m, unlocked: wStreak >= m })), freezes_available: d.profile.freezes_available ?? 2 },
        daily: { streak: completed.some((s) => s.date === tIso) ? 1 : 0, best: completed.length ? 1 : 0, status: completed.some((s) => s.date === tIso) ? "active" : "broken", seconds_left: secLeftDay, milestones: [7, 14, 30, 100].map((m) => ({ target: m, unlocked: false })) },
        weeks_history: weeksHist,
      },
      dashboard: { workouts_this_week: wkCounts[curWk] || 0, workouts_this_month: completed.filter((s) => s.date.startsWith(tIso.slice(0, 7))).length, total_workouts: completed.length, typical_duration_sec: medianDur, last_workout: completed[0] || null, onboarding: { has_station: d.stations.length > 0, started_workout: d.sessions.length > 0, logged_first_set: d.sessions.some((s) => (s.entries || []).length > 0), all_done: d.stations.length > 0 && d.sessions.some((s) => (s.entries || []).length > 0) } },
      insights: { points_history: [...completed].reverse().map((s) => ({ session_id: s.id, date: s.date, total_points: s.total_points, normalized_index: 100, exercises: s.exercise_count })), heatmap, overall: { total_workouts: completed.length, total_weight_moved: round2(completed.reduce((a, s) => a + s.total_volume, 0)), total_time_sec: completed.reduce((a, s) => a + s.duration_sec, 0), avg_workouts_per_week: completed.length, total_points: round2(completed.reduce((a, s) => a + s.total_points, 0)) }, station_pbs: stationPbs },
      progressions, daily_calories, muscle_groups: MUSCLE_GROUPS, machine_library: d.machine_library || [],
      snaps: snapsResolved.filter((sn) => sn.url), chat: d.chat || [],
      ai: {
        enabled: aiSet.enabled !== false,
        configured: hasLocalKey,
        ready: aiSet.enabled !== false,
        key_source: hasLocalKey ? "settings" : "none_local (or Vercel env)",
        key_masked: hasLocalKey ? "••••" + aiSet.api_key.trim().slice(-4) : "",
        preferred_language: aiSet.preferred_language || "en-IN",
        preferred_voice: aiSet.preferred_voice || "ashwin_en_sports_energetic",
        device_tts_fallback: aiSet.device_tts_fallback !== false,
        cache_entries: Object.keys(d.ai_cache || {}).length,
        cached_audio_files: 0,
        voices: VOICES,
        languages: Object.entries(LANGS).map(([code, v]) => ({ code, label: v.label })),
      },
      api_configured: aiSet.enabled !== false,
      languages: Object.entries(LANGS).map(([code, v]) => ({ code, label: v.label })),
    };
  }

  function jsonRes(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
  }

  // Deduplicate array by unique `id` using a Map, keeping newer `updatedAt` / `ts`
  function mergeById(existingArr, incomingArr) {
    const map = new Map();
    for (const item of existingArr || []) {
      if (item && item.id) map.set(item.id, item);
    }
    for (const inc of incomingArr || []) {
      if (!inc || !inc.id) continue;
      const prev = map.get(inc.id);
      if (!prev) {
        map.set(inc.id, inc);
      } else {
        const incTs = inc.updatedAt || inc.updated_at || inc.ts || "";
        const prevTs = prev.updatedAt || prev.updated_at || prev.ts || "";
        if (incTs && (!prevTs || incTs > prevTs)) {
          map.set(inc.id, inc);
        }
      }
    }
    return Array.from(map.values());
  }

  async function callSarvamFn(payloadOrForm, isForm = false) {
    const d = loadData();
    if (d.profile.ai_settings.enabled === false) throw new Error("AI is disabled in Settings.");
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("You are offline. Core logging and cached guides still work.");
    }
    const headers = {};
    if (d.profile.ai_settings.api_key) headers["x-sarvam-key"] = d.profile.ai_settings.api_key;
    if (!isForm) headers["Content-Type"] = "application/json";
    const res = await ORIG_FETCH("/api/sarvam", { method: "POST", headers, body: isForm ? payloadOrForm : JSON.stringify(payloadOrForm) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Sarvam AI request failed");
    return data;
  }

  async function handleStaticApi(url, opts = {}) {
    const path = new URL(url, location.origin).pathname;
    const d = loadData();
    const body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : {};

    if (path === "/api/state") return jsonRes(await buildState(d));
    if (path === "/api/profile") {
      if ("nickname" in body) d.profile.nickname = String(body.nickname || "").trim().slice(0, 40);
      if ("intro_seen" in body) d.profile.intro_seen = Boolean(body.intro_seen);
      if (body.streak_mode === "weekly" || body.streak_mode === "daily") d.profile.streak_mode = body.streak_mode;
      if ("freezes_available" in body) d.profile.freezes_available = Math.round(clampNum(body.freezes_available, 0, 30, d.profile.freezes_available ?? 2));
      if ("body_weight_kg" in body) d.profile.body_weight_kg = round2(clampNum(body.body_weight_kg, 1, 300, d.profile.body_weight_kg || 70));
      if ("height_cm" in body) d.profile.height_cm = round2(clampNum(body.height_cm, 80, 260, d.profile.height_cm || 170));
      if ("daily_cal_target" in body) d.profile.daily_cal_target = Math.round(clampNum(body.daily_cal_target, 1, 10000, d.profile.daily_cal_target || 450));
      if ("strength_met" in body) d.profile.strength_met = round2(clampNum(body.strength_met, 1, 15, d.profile.strength_met || 5));
      d.profile.updatedAt = nowIso();
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/activity/daily") {
      const t = todayIso();
      const cur = d.daily_activity[t] || {};
      if ("steps" in body) cur.steps = Math.round(clampNum(body.steps, 0, 200000, 0));
      if ("non_workout_steps_only" in body) cur.non_workout_steps_only = Boolean(body.non_workout_steps_only);
      if ("rest_day" in body) cur.rest_day = Boolean(body.rest_day);
      d.daily_activity[t] = cur;
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/streak/freeze") {
      const wk = body.week || isoWeekKey(todayIso()); const set = new Set(d.frozen_weeks || []);
      if (set.has(wk)) { set.delete(wk); d.profile.freezes_available = Math.min(30, (d.profile.freezes_available || 0) + 1); }
      else if ((d.profile.freezes_available || 0) > 0) { set.add(wk); d.profile.freezes_available--; }
      d.frozen_weeks = [...set]; d.profile.updatedAt = nowIso(); saveData(d); return jsonRes(await buildState(d));
    }
    if (path === "/api/stations/create" || path === "/api/stations/update") {
      let fields = body, photoBlob = null;
      if (opts.body instanceof FormData) {
        fields = Object.fromEntries(opts.body.entries());
        if (fields.photo instanceof File && fields.photo.size) photoBlob = fields.photo;
      }
      if (path.endsWith("create")) {
        const cleanName = String(fields.name || "").trim();
        if (!cleanName) return jsonRes({ error: "Station name is required." }, 400);
        const dup = d.stations.find((x) => !x.archived && x.name.toLowerCase() === cleanName.toLowerCase());
        if (dup && !fields.allow_duplicate) return jsonRes({ error: `A station named "${dup.name}" already exists.` }, 409);
        const id = uid();
        const photoKey = photoBlob ? await idbPut(`station:${id}`, photoBlob) : null;
        const st = { id, name: cleanName, number: String(fields.number || "").replace(/^#/, ""), mode: fields.mode || "strength", weight_increment: clampNum(fields.weight_increment, 0.25, 50, 2.5), primary_muscles: String(fields.primary_muscles || "").split(",").filter(Boolean), secondary_muscles: String(fields.secondary_muscles || "").split(",").filter(Boolean), photo_idb: photoKey, archived: false, created_at: nowIso(), updatedAt: nowIso() };
        d.stations.push(st); saveData(d); return jsonRes({ ...(await buildState(d)), created_station: st });
      } else {
        const st = d.stations.find((x) => x.id === fields.id);
        if (st) {
          const nextPrim = fields.primary_muscles !== undefined ? String(fields.primary_muscles || "").split(",").filter(Boolean) : st.primary_muscles;
          const nextSec = fields.secondary_muscles !== undefined ? String(fields.secondary_muscles || "").split(",").filter(Boolean) : st.secondary_muscles;
          Object.assign(st, { name: fields.name || st.name, number: fields.number ?? st.number, mode: fields.mode || st.mode, weight_increment: clampNum(fields.weight_increment, 0.25, 50, st.weight_increment || 2.5), primary_muscles: nextPrim, secondary_muscles: nextSec, updatedAt: nowIso() });
          if (photoBlob) st.photo_idb = await idbPut(`station:${st.id}`, photoBlob);
        }
        saveData(d); return jsonRes(await buildState(d));
      }
    }
    if (path === "/api/stations/archive") { const st = d.stations.find((x) => x.id === body.id); if (st) { st.archived = !st.archived; st.updatedAt = nowIso(); } saveData(d); return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/start") { if (!d.sessions.some((s) => s.is_active)) { d.sessions.push({ id: uid(), date: todayIso(), started_at: nowIso(), updatedAt: nowIso(), is_active: true, is_paused: false, paused_sec: 0, entries: [] }); saveData(d); } return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/pause") { const s = d.sessions.find((x) => x.is_active); if (s && !s.is_paused) { s.is_paused = true; s.paused_at = nowIso(); saveData(d); } return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/resume") { const s = d.sessions.find((x) => x.is_active); if (s && s.is_paused) { s.paused_sec += Math.max(0, Math.floor((Date.now() - new Date(s.paused_at).getTime()) / 1000)); s.is_paused = false; s.paused_at = null; saveData(d); } return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/end") { const s = d.sessions.find((x) => x.is_active); if (!s || !s.entries.length) return jsonRes({ error: "Log at least one exercise first." }, 400); const sum = summarizeSession(s); s.duration_sec = sum.duration_sec; s.is_active = false; s.is_paused = false; s.paused_at = null; s.ended_at = nowIso(); s.updatedAt = nowIso(); saveData(d); return jsonRes({ ...(await buildState(d)), summary: summarizeSession(s) }); }
    if (path === "/api/sessions/discard") { d.sessions = d.sessions.filter((s) => !s.is_active); saveData(d); return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/delete") { d.sessions = d.sessions.filter((s) => s.id !== body.id); saveData(d); return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/entry") {
      const s = d.sessions.find((x) => x.is_active);
      const st = d.stations.find((x) => x.id === body.station_id);
      if (!s || !st) return jsonRes({ error: "Invalid session or station" }, 400);
      if (st.mode === "cardio") {
        const dur = Number(body.duration_min), cal = Number(body.calories || 0);
        if (!Number.isFinite(dur) || dur <= 0 || dur > 600) return jsonRes({ error: "Enter valid cardio duration (1–600 min)." }, 400);
        if (!Number.isFinite(cal) || cal < 0 || cal > 10000) return jsonRes({ error: "Enter valid calories (0–10,000)." }, 400);
      } else {
        const sets = Number(body.sets), reps = Number(body.reps), wt = Number(body.weight);
        if (!Number.isInteger(sets) || sets < 1 || sets > 50) return jsonRes({ error: "Sets must be a whole number from 1 to 50." }, 400);
        if (!Number.isInteger(reps) || reps < 1 || reps > 200) return jsonRes({ error: "Reps must be a whole number from 1 to 200." }, 400);
        if (!Number.isFinite(wt) || wt < 0 || wt > 1000) return jsonRes({ error: "Weight must be between 0 and 1,000 kg." }, 400);
      }
      const en = enrichEntry(body, st); s.entries.push(en); s.updatedAt = nowIso(); saveData(d);
      return jsonRes({ ...(await buildState(d)), logged_entry: en });
    }
    if (path === "/api/sessions/entry/update") {
      const s = body.session_id ? d.sessions.find((x) => x.id === body.session_id) : d.sessions.find((x) => x.is_active);
      if (!s || !s.entries.length) return jsonRes({ error: "No logged set to update." }, 400);
      const idx = body.entry_id ? s.entries.findIndex((e) => e.id === body.entry_id) : s.entries.length - 1;
      if (idx < 0) return jsonRes({ error: "Set not found." }, 404);
      const cur = { ...s.entries[idx] };
      ["sets", "reps", "weight", "additional_weight", "rpe", "duration_min", "calories"].forEach((k) => { if (body[k] !== undefined && body[k] !== null) cur[k] = body[k]; });
      const st = d.stations.find((x) => x.id === cur.station_id);
      const updated = { ...enrichEntry(cur, st), id: cur.id, logged_at: cur.logged_at || nowIso() };
      s.entries[idx] = updated;
      s.updatedAt = nowIso();
      saveData(d);
      return jsonRes({ ...(await buildState(d)), updated_entry: updated });
    }
    if (path === "/api/sessions/repeat-last") { const s = d.sessions.find((x) => x.is_active); if (!s || !s.entries.length) return jsonRes({ error: "No previous set." }, 400); const last = { ...s.entries[s.entries.length - 1], id: uid(), logged_at: nowIso() }; s.entries.push(last); s.updatedAt = nowIso(); saveData(d); return jsonRes({ ...(await buildState(d)), logged_entry: last }); }
    if (path === "/api/sessions/entry/delete") { const s = d.sessions.find((x) => x.id === body.session_id); if (s) { s.entries = s.entries.filter((e) => e.id !== body.entry_id); s.updatedAt = nowIso(); } saveData(d); return jsonRes(await buildState(d)); }
    if (path === "/api/sessions/retroactive") {
      if (!body.date || body.date > todayIso()) return jsonRes({ error: "Future dates aren't allowed for past workouts." }, 400);
      const entries = (body.entries || []).map((e) => enrichEntry({ ...e, logged_at: `${body.date}T12:00:00` }, d.stations.find((x) => x.id === e.station_id)));
      const s = { id: uid(), date: body.date, started_at: `${body.date}T12:00:00`, duration_sec: clampNum(body.duration_min, 1, 600, 45) * 60, is_active: false, retroactive: true, updatedAt: nowIso(), entries };
      d.sessions.push(s); saveData(d); return jsonRes({ ...(await buildState(d)), summary: summarizeSession(s) });
    }
    if (path.startsWith("/api/stations/") && path.endsWith("/stats")) {
      const sid = path.split("/")[3]; const st = d.stations.find((x) => x.id === sid);
      const sp = new URL(url, location.origin).searchParams;
      const tf = sp.get("timeframe") || "all";
      let minDate = "1970-01-01";
      if (tf === "7d" || tf === "30d" || tf === "90d") {
        const days = tf === "7d" ? 6 : tf === "30d" ? 29 : 89;
        const dt = new Date(todayIso() + "T12:00:00");
        dt.setDate(dt.getDate() - days);
        minDate = localIsoOf(dt);
      }
      const series = d.sessions.filter((s) => !s.is_active && s.date >= minDate).sort((a, b) => a.date.localeCompare(b.date)).map((s) => {
        const m = (s.entries || []).filter((e) => e.station_id === sid); if (!m.length) return null;
        if (st.mode === "cardio") {
          return { date: s.date, points: m.reduce((a, e) => a + e.points, 0), duration_min: m.reduce((a, e) => a + e.duration_min, 0), calories: m.reduce((a, e) => a + e.calories, 0), additional_weight: 0, entries: m };
        }
        const totSets = m.reduce((a, e) => a + (e.sets || 1), 0);
        const weightedWt = m.reduce((a, e) => a + (e.total_weight || 0) * (e.sets || 1), 0);
        return { date: s.date, sets: totSets, reps: m.reduce((a, e) => a + (e.sets || 1) * (e.reps || 1), 0), max_weight: Math.max(...m.map((e) => e.total_weight || 0)), avg_weight: round2(totSets > 0 ? weightedWt / totSets : 0), e1rm: Math.max(...m.map((e) => e.e1rm || 0)), points: m.reduce((a, e) => a + e.points, 0), entries: m };
      }).filter(Boolean);
      return jsonRes({ station: st, sessions_total: series.length, series, latest: series[series.length - 1] || null, pb: { max_e1rm: Math.max(0, ...series.map((r) => r.e1rm || 0)), max_weight: Math.max(0, ...series.map((r) => r.max_weight || 0)), max_points: Math.max(0, ...series.map((r) => r.points || 0)), max_duration_min: Math.max(0, ...series.map((r) => r.duration_min || 0)), max_calories: Math.max(0, ...series.map((r) => r.calories || 0)) }, deltas: {}, progression: computeProgression(st, d.sessions) });
    }
    if (path === "/api/muscles/heatmap") {
      const sp = new URL(url, location.origin).searchParams;
      const range = sp.get("range") || "7d";
      const tIso = todayIso();
      let startIso = "1970-01-01", endIso = tIso;
      if (range === "today") { startIso = tIso; endIso = tIso; }
      else if (range === "7d") { const dt = new Date(tIso + "T12:00:00"); dt.setDate(dt.getDate() - 6); startIso = dt.toISOString().slice(0, 10); }
      else if (range === "30d") { const dt = new Date(tIso + "T12:00:00"); dt.setDate(dt.getDate() - 29); startIso = dt.toISOString().slice(0, 10); }
      else if (range === "custom") { startIso = sp.get("start") || "1970-01-01"; endIso = sp.get("end") || tIso; }

      const muscles = {}; Object.entries(MUSCLE_GROUPS).forEach(([id, m]) => { muscles[id] = { id, ...m, sets: 0, volume: 0, load_score: 0, relative_load: 0, last_trained: null, recovery_estimate: "Fresh", recent_exercises: [] }; });
      let pushSets = 0, pullSets = 0, upperSets = 0, lowerSets = 0;
      const exTrack = {};
      d.sessions.filter((s) => !s.is_active && s.date >= startIso && s.date <= endIso).forEach((s) => (s.entries || []).forEach((e) => {
        if (e.mode === "cardio") return;
        const st = d.stations.find((x) => x.id === e.station_id);
        const sets = e.sets || 1;
        const applyMuscle = (mid, weight) => {
          const m = muscles[mid];
          if (!m) return;
          m.sets = round2(m.sets + sets * weight);
          m.volume = round2(m.volume + (e.volume || 0) * weight);
          m.load_score += sets * 10 * weight;
          if (!m.last_trained || s.date > m.last_trained) { m.last_trained = s.date; m.recovery_estimate = `Trained ${s.date}`; }
          if (weight === 1) {
            if (m.balance === "push") pushSets += sets;
            else if (m.balance === "pull") pullSets += sets;
            if (m.region === "upper") upperSets += sets;
            else if (m.region === "lower") lowerSets += sets;
          }
          const exName = e.exercise_name || e.station_name;
          exTrack[mid] = exTrack[mid] || {};
          const prevEx = exTrack[mid][exName] || { name: exName, sets: 0, last_date: s.date };
          prevEx.sets = round2(prevEx.sets + sets * weight);
          if (s.date > prevEx.last_date) prevEx.last_date = s.date;
          exTrack[mid][exName] = prevEx;
        };
        (st?.primary_muscles || []).forEach((mid) => applyMuscle(mid, 1));
        (st?.secondary_muscles || []).forEach((mid) => applyMuscle(mid, 0.5));
      }));
      const maxL = Math.max(1, ...Object.values(muscles).map((m) => m.load_score));
      Object.values(muscles).forEach((m) => {
        m.relative_load = m.load_score > 0 ? round2((m.load_score / maxL) * 100) : 0;
        m.recent_exercises = Object.values(exTrack[m.id] || {}).sort((a, b) => b.last_date.localeCompare(a.last_date)).slice(0, 5);
      });
      const ppTot = pushSets + pullSets;
      const ulTot = upperSets + lowerSets;
      return jsonRes({
        muscles,
        balance: {
          push_sets: round2(pushSets), pull_sets: round2(pullSets),
          push_pct: ppTot > 0 ? Math.round((pushSets / ppTot) * 100) : 50,
          pull_pct: ppTot > 0 ? Math.round((pullSets / ppTot) * 100) : 50,
          upper_sets: round2(upperSets), lower_sets: round2(lowerSets),
          upper_pct: ulTot > 0 ? Math.round((upperSets / ulTot) * 100) : 50,
          lower_pct: ulTot > 0 ? Math.round((lowerSets / ulTot) * 100) : 50,
        },
        disclaimer: "Recovery cues are estimates from your logged training history only.",
      });
    }
    if (path === "/api/snaps/upload" && opts.body instanceof FormData) {
      const img = opts.body.get("image");
      const snapId = uid();
      const idbKey = await idbPut(`snap:${snapId}`, img);
      d.snaps.push({ id: snapId, date: todayIso(), ts: nowIso(), updatedAt: nowIso(), caption: String(opts.body.get("caption") || "").slice(0, 140), idb_key: idbKey });
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/snaps/delete") {
      const target = (d.snaps || []).find((sn) => sn.id === body.id);
      if (target && target.idb_key) await idbDelete(target.idb_key);
      d.snaps = (d.snaps || []).filter((sn) => sn.id !== body.id);
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/import/json") {
      const inc = body.data;
      if (!inc || typeof inc !== "object" || Array.isArray(inc) || !Array.isArray(inc.stations) || !Array.isArray(inc.sessions)) {
        return jsonRes({ error: "Invalid IronLog backup file. Expected JSON with stations[] and sessions[]." }, 400);
      }
      if (body.mode === "replace") {
        const curKey = d.profile.ai_settings.api_key;
        const next = { ...defaultData(), ...inc };
        if (!next.profile?.ai_settings?.api_key) next.profile.ai_settings.api_key = curKey;
        saveData(next);
      } else {
        d.stations = mergeById(d.stations, inc.stations);
        d.sessions = mergeById(d.sessions, inc.sessions);
        d.snaps = mergeById(d.snaps, inc.snaps);
        d.machine_library = mergeById(d.machine_library, inc.machine_library);
        d.frozen_weeks = [...new Set([...(d.frozen_weeks || []), ...(inc.frozen_weeks || [])])];
        // Scalar profile fields: only overwrite if incoming.profile.updatedAt is strictly newer
        const incProf = inc.profile || {};
        const incTs = incProf.updatedAt || "";
        const curTs = d.profile.updatedAt || "";
        if (incTs && (!curTs || incTs > curTs)) {
          if (incProf.body_weight_kg !== undefined) d.profile.body_weight_kg = clampNum(incProf.body_weight_kg, 1, 300, d.profile.body_weight_kg);
          if (incProf.daily_cal_target !== undefined) d.profile.daily_cal_target = clampNum(incProf.daily_cal_target, 1, 10000, d.profile.daily_cal_target);
          if (incProf.strength_met !== undefined) d.profile.strength_met = clampNum(incProf.strength_met, 1, 15, d.profile.strength_met);
          if (incProf.freezes_available !== undefined) d.profile.freezes_available = Math.round(clampNum(incProf.freezes_available, 0, 30, d.profile.freezes_available));
          d.profile.updatedAt = incTs;
        }
        saveData(d);
      }
      return jsonRes(await buildState(loadData()));
    }
    if (path === "/api/ai/settings") {
      if ("enabled" in body) d.profile.ai_settings.enabled = Boolean(body.enabled);
      if ("api_key" in body) d.profile.ai_settings.api_key = String(body.api_key || "").trim();
      if (body.clear_api_key) d.profile.ai_settings.api_key = "";
      if (body.preferred_language && LANGS[body.preferred_language]) d.profile.ai_settings.preferred_language = body.preferred_language;
      if (body.preferred_voice) d.profile.ai_settings.preferred_voice = body.preferred_voice;
      if ("device_tts_fallback" in body) d.profile.ai_settings.device_tts_fallback = Boolean(body.device_tts_fallback);
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/ai/cache/clear") {
      d.ai_cache = {};
      for (const item of d.machine_library || []) {
        for (const k of Object.keys(item.audio_cache || {})) {
          const val = item.audio_cache[k];
          if (typeof val === "string" && val.startsWith("idb://")) await idbDelete(val.slice(6));
        }
        item.audio_cache = {};
      }
      saveData(d);
      return jsonRes({ ...(await buildState(d)), cleared: { cleared_entries: 0, cleared_audio: 0 } });
    }
    if (path === "/api/ai/identify-machine" || path === "/api/ai/detect-station" || path === "/api/ai/caption-snap") {
      const file = opts.body instanceof FormData ? (opts.body.get("photo") || opts.body.get("image")) : null;
      if (!file) return jsonRes({ error: "No image attached." }, 400);
      const dataUrl = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(file); });
      const prompt = path === "/api/ai/caption-snap"
        ? "Write one short, punchy gym check-in caption (max 10 words, no hashtags, no quotes) for this photo."
        : 'Identify the gym machine in this photo. Return ONLY JSON: {"name": string, "number": string, "mode": "strength"|"cardio", "confidence": "high"|"medium"|"low"}.';
      const r = await callSarvamFn({ action: "chat", payload: { model: "gemma4", temperature: 0.2, max_tokens: 180, messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: dataUrl } }] }] } });
      if (path === "/api/ai/caption-snap") return jsonRes({ caption: (r.text || "").replace(/^["']|["']$/g, "").slice(0, 120) });
      try { return jsonRes(JSON.parse(r.text.replace(/^```(?:json)?\s*|\s*```$/gi, ""))); }
      catch (_) { return jsonRes({ name: "", number: "", mode: "strength", confidence: "low" }); }
    }
    if (path === "/api/ai/test") { const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b-conversations", messages: [{ role: "user", content: "Reply: Ready" }], max_tokens: 10 } }); return jsonRes({ ok: true, reply: r.text, latency_ms: 0, model: "sarvam-105b-conversations" }); }
    if (path === "/api/transcribe") return jsonRes(await callSarvamFn(opts.body, true));
    if (path === "/api/tts") {
      const cfg = LANGS[body.language] || LANGS["en-IN"];
      const matchingVoice = VOICES.find((v) => v.id === d.profile.ai_settings.preferred_voice && v.lang === cfg.tts)?.id || cfg.voice;
      return jsonRes(await callSarvamFn({ action: "tts", text: body.text, target_language_code: cfg.tts, speaker: matchingVoice }));
    }
    if (path === "/api/ai/translate") { const cfg = LANGS[body.target_language] || LANGS["hi-IN"]; return jsonRes(await callSarvamFn({ action: "translate", input: body.text, target_language_code: cfg.tts, mode: body.target_language === "enhi" ? "code-mixed" : undefined, output_script: body.target_language === "enhi" ? "roman" : undefined })); }
    if (path === "/api/ai/voice-agent") {
      const transcript = String(body.transcript || body.text || "").trim();
      if (!transcript) return jsonRes({ error: "Transcript is empty." }, 400);
      const lang = body.language || d.profile.ai_settings.preferred_language || "en-IN";
      const cfg = LANGS[lang] || LANGS["en-IN"];
      const activeStations = d.stations.filter((s) => !s.archived);
      const stationList = (activeStations.length ? activeStations : d.stations).map((s) => `id="${s.id}" name="${s.name}" #${s.number || ""} (${s.mode})`).join("; ") || "(none)";
      const ctx = body.context || {};
      const gymGlossary = `GYM & HEALTH GLOSSARY: Interpret STT typos/aliases naturally ('wrap'/'raps'='reps', 'kilo'='kg', 'maara'/'kiya'/'laga diye'='did', 'pichla set'='last set', 'agla set'='next set', 'badha do'=increase weight, 'kam kar do'=decrease weight, 'dedh min'=90s, 'do min'=120s, 'saath'=60, 'pachas'=50, 'pecs'=chest, 'delts'=shoulders, 'lats'=back, 'bi'=biceps, 'tri'=triceps, 'quads'=front thigh, 'hams'=back thigh). Understand core terms: reps, sets, superset, drop set, PR/PB, 1RM (Epley), RPE/RIR, progressive overload, deload, tempo (eccentric/concentric/pause), ROM, compound/isolation, PPL (push/pull/legs), Zone 2/HIIT/LISS, BMI, calorie deficit/surplus, macros/protein, hydration, DOMS, recovery, rest day. For sharp pain/injury, advise stopping and consulting a professional (no medical diagnosis).`;
      const sys = `You are Ronnie, IronLog's hyped, friendly human fitness trainer mascot and hands-free workout assistant. Your iconic catchphrases are "Yeah buddy!" and "Light weight, baby!" — use them naturally (sparingly) when hyping starts, heavy/completed sets, PRs, or finishes. Understand English, Hindi, and Hinglish (plus Bengali, Gujarati, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil, Telugu). Reply in the SAME language/script the user just used (English, Hindi Devanagari, or Hinglish); if unclear, default to ${cfg.label}. Keep spoken "response" SHORT (max 18 words).\n${gymGlossary}\nIRONLOG WEBSITE GUIDE (use when user asks where to do anything): Home tab = Streak card, Start Workout, Gym Snaps (+ Snap & × Delete), Daily Calorie Burn ring & steps, Last Workout, Onboarding. Workout tab = Live timer, manual station logging with inline Inc kg editor & ± buttons, Rest countdown timer, + Log Missed. Stations tab = Add/edit/archive gym machines (10 defaults pre-loaded), muscle tags, Auto-Detect photo. Insights tab = Overview (workload chart, heatmap), PRs (all-time records), Muscles (interactive front/back body heatmap), Station (per-machine charts), 1RM (Epley calculator). Header icons = Book icon (Machine Library with animated visual guides, possible exercises with primary/secondary muscles, 12-language switch, Bulbul audio, + Add as Station), Sparkle icon (Ronnie AI Chat), Gear icon (Profile, BMI height/weight, daily calorie target, Language, Sarvam API key/voice, Export/Import JSON & CSV).\nNEVER invent missing weight_kg or reps — return intent='clarification' instead.\nFor read-only questions about PRs, recent workouts, streak, or "what is my PR?", answer directly in "response" from CONTEXT.personal_records / recent_sessions / streak_weeks using intent='workout_status' (do NOT require an active workout). For general fitness/health questions or "where is X in the app?" questions, return intent='clarification' with a crisp helpful answer in "response".\nSTATIONS: ${stationList}\nCONTEXT: ${JSON.stringify(ctx)}\nReturn ONLY JSON: {"intent":"start_workout"|"log_set"|"update_last_set"|"undo_last_set"|"start_rest_timer"|"stop_rest_timer"|"next_exercise"|"skip_exercise"|"workout_status"|"finish_workout"|"clarification"|"unknown","workout_type":string|null,"station_id":string|null,"exercise":string|null,"sets":number|null,"weight_kg":number|null,"reps":number|null,"rpe":number|null,"duration_min":number|null,"calories":number|null,"rest_seconds":number|null,"response":string,"needs_clarification":boolean}`;
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b", response_format: { type: "json_object" }, reasoning_effort: "none", temperature: 0, max_tokens: 320, messages: [{ role: "system", content: sys }, { role: "user", content: transcript }] } });
      const raw = JSON.parse(String(r.text || "{}").replace(/^```(?:json)?\s*|\s*```$/gi, ""));
      const validIds = new Set(d.stations.map((s) => s.id));
      let sid = validIds.has(raw.station_id) ? raw.station_id : null;
      if (!sid && raw.exercise) {
        const q = String(raw.exercise).toLowerCase();
        const m = (activeStations.length ? activeStations : d.stations).find((s) => s.name.toLowerCase().includes(q) || q.includes(s.name.toLowerCase()));
        if (m) sid = m.id;
      }
      if (raw.intent === "log_set") {
        if (!sid && ctx.current_exercise_id && validIds.has(ctx.current_exercise_id)) sid = ctx.current_exercise_id;
        if (!sid && ctx.last_entry?.station_id && validIds.has(ctx.last_entry.station_id)) sid = ctx.last_entry.station_id;
        if (raw.weight_kg == null && ctx.last_entry?.weight != null) raw.weight_kg = ctx.last_entry.weight;
      }
      const action = {
        intent: raw.intent || "unknown",
        workout_type: raw.workout_type || null,
        station_id: sid,
        exercise: sid ? d.stations.find((s) => s.id === sid)?.name : (raw.exercise || null),
        sets: raw.sets != null ? Math.max(1, Math.round(Number(raw.sets) || 1)) : 1,
        weight_kg: raw.weight_kg != null ? Number(raw.weight_kg) : null,
        reps: raw.reps != null ? Math.round(Number(raw.reps)) : null,
        rpe: raw.rpe != null ? Number(raw.rpe) : null,
        duration_min: raw.duration_min != null ? Number(raw.duration_min) : null,
        calories: raw.calories != null ? Number(raw.calories) : null,
        rest_seconds: raw.rest_seconds != null ? Math.max(5, Math.min(600, Math.round(Number(raw.rest_seconds)))) : null,
        response: String(raw.response || "").slice(0, 200),
        needs_clarification: Boolean(raw.needs_clarification),
      };
      if (action.intent === "log_set") {
        const stObj = sid ? d.stations.find((s) => s.id === sid) : null;
        if (!sid && !action.exercise) { action.intent = "clarification"; action.needs_clarification = true; action.response = "Which exercise should I log?"; }
        else if (stObj?.mode === "cardio" && !action.duration_min) { action.intent = "clarification"; action.needs_clarification = true; action.response = "How many minutes of cardio?"; }
        else if (!action.reps || action.reps <= 0) { action.intent = "clarification"; action.needs_clarification = true; action.response = "How many reps did you do?"; }
        else if (action.weight_kg == null) { action.intent = "clarification"; action.needs_clarification = true; action.response = "What weight in kg?"; }
      }
      return jsonRes({ transcript, action });
    }
    if (path === "/api/ai/voice-parse") {
      const list = d.stations.map((s) => `id="${s.id}" name="${s.name}" #${s.number} (${s.mode})`).join("; ");
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b", response_format: { type: "json_object" }, reasoning_effort: "none", temperature: 0, max_tokens: 300, messages: [{ role: "system", content: `Parse gym log to JSON {"station_id":string|null,"station_label":string,"mode":"strength"|"cardio","sets":int,"reps":int,"weight":number|null,"rpe":number|null,"ambiguous":boolean,"ambiguity_reason":string}. Stations: ${list}` }, { role: "user", content: body.text }] } });
      return jsonRes({ transcript: body.text, parsed: JSON.parse(r.text) });
    }
    if (path === "/api/coach/clear") {
      d.chat = [];
      saveData(d);
      return jsonRes(await buildState(d));
    }
    if (path === "/api/coach") {
      const lang = body.language || d.profile.ai_settings.preferred_language || "en-IN";
      const cfg = LANGS[lang] || LANGS["en-IN"];
      const activeSess = d.sessions.find((s) => s.is_active);
      const completed = d.sessions.filter((s) => !s.is_active).sort((a, b) => b.date.localeCompare(a.date));
      const lastW = completed[0];
      const stationNames = d.stations.filter((s) => !s.archived).map((s) => s.name).join(", ") || "none yet";
      const recentSummary = completed.slice(0, 5).map((s) => `${s.date}: ${[...new Set((s.entries || []).map((e) => e.station_name))].slice(0, 3).join(", ")} (${(s.entries || []).reduce((a, e) => a + (e.sets || 1), 0)} sets)`).join(" | ") || "none yet";
      // Compute PRs across BOTH completed sessions AND active session so Ronnie never misses a just-logged set!
      const prByStation = {};
      d.sessions.forEach((s) => (s.entries || []).forEach((e) => {
        if (e.mode !== "strength") return;
        const k = e.station_name || e.exercise_name || "Exercise";
        const cur = prByStation[k] || { max_wt: 0, max_e1rm: 0 };
        const totW = (e.weight || 0) + (e.additional_weight || 0);
        if (totW > cur.max_wt) cur.max_wt = totW;
        if ((e.e1rm || 0) > cur.max_e1rm) cur.max_e1rm = e.e1rm;
        prByStation[k] = cur;
      }));
      const prSummary = Object.entries(prByStation).map(([k, v]) => `${k}: max ${v.max_wt} kg (est 1RM ${v.max_e1rm} kg)`).join("; ") || "none yet";
      const activeSummary = activeSess ? (activeSess.entries || []).map((e) => `${e.exercise_name || e.station_name} ${e.sets}x${e.reps}@${e.weight}kg`).join(", ") || "0 sets so far" : "No";
      const coachSys =
        `You are Ronnie, the built-in gym trainer mascot inside IronLog (a personal local-first gym training diary). ` +
        `Your iconic catchphrases are "Yeah buddy!" and "Light weight, baby!" — weave them in naturally to motivate the lifter without overdoing it. ` +
        `Never ask "which diary app?" — you live inside IronLog. Respond briefly (2-4 short sentences) in the SAME language/script the user just used (English, Hindi Devanagari, or Hinglish); if unclear, default to ${cfg.label}. ` +
        `Use the user's real workout memory below to answer "What should I train today?", PR, and recovery questions accurately. ` +
        `GYM & HEALTH KNOWLEDGE: Fluently explain and understand reps/sets (incl. Hinglish/typos like 'wrap'='reps', 'maara'='did'), supersets, drop sets, failure, PR/PB, 1RM (Epley), RPE/RIR, progressive overload, deload, tempo (eccentric/concentric/pause), ROM, compound vs isolation, PPL (push/pull/legs), Upper/Lower, Zone 2/HIIT/LISS cardio, BMI, BMR/TDEE, calorie deficit/surplus/maintenance, macros/protein, hydration, DOMS, sleep, recovery, rest days, and muscle aliases (pecs, delts, lats, quads, hams, glutes, core). If user reports sharp pain/injury, advise stopping and seeing a doctor (never diagnose). ` +
        `FULL APP MAP (help users navigate accurately): ` +
        `Home tab = Streak counter, Start Workout, Gym Snaps (+ Snap & × Delete), Daily Active Burn calorie ring & steps, Last Workout, Onboarding. ` +
        `Workout tab = Live timer, manual station logging (with Exercise picker, inline Inc kg & ± weight step buttons), Rest countdown timer, + Log Missed. ` +
        `Stations tab = Add/edit/archive machines (10 starter machines with real photos pre-loaded), muscle tags, Auto-Detect photo. ` +
        `Insights tab = Overview (workload chart, heatmap), PRs (all-time records), Muscles (interactive body heatmap), Station (per-machine charts), 1RM (Epley calculator). ` +
        `Top header icons = Book (Machine Library with animated visual guides, possible exercises with primary/secondary muscles, 12-language switch, audio coaching, + Add as Station), Sparkle (Ronnie AI Coach), Gear (Profile, BMI height/weight, daily calorie target, Language, Sarvam API key/voice, Export/Import JSON & CSV). ` +
        `Floating Ronnie avatar button = tap to talk hands-free (12 Indian languages) or open chat icon to type/view history. ` +
        `User stations: ${stationNames}. Active workout: ${activeSummary}. ` +
        `Personal Records (incl. active session): ${prSummary}. ` +
        `Last 5 workouts: ${recentSummary}.`;
      const history = (d.chat || []).slice(-8).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "") }));
      const messages = [{ role: "system", content: coachSys }, ...history, { role: "user", content: String(body.message || "").trim() }];
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b-conversations", messages, max_tokens: 260, temperature: 0.4 } });
      d.chat.push({ role: "user", content: body.message }, { role: "assistant", content: r.text });
      saveData(d);
      return jsonRes({ ...(await buildState(d)), reply: r.text });
    }
    if (path === "/api/ai/streak-brief") {
      const st = await buildState(d);
      const lang = body.language || d.profile.ai_settings.preferred_language || "en-IN";
      const cfg = LANGS[lang] || LANGS["en-IN"];
      const mode = st.streaks.mode || "weekly";
      const sInfo = st.streaks[mode];
      const cal = st.daily_calories;
      const lw = st.dashboard.last_workout;
      const prompt = `You are Ronnie, IronLog's hyped gym coach ("Yeah buddy!" / "Light weight, baby!"). Give a SHORT (2 sentences max, ~35 words) encouraging spoken streak brief in ${cfg.label} using ONLY these real numbers:\n- Streak: ${sInfo.streak} ${mode === "weekly" ? "weeks" : "days"} (${sInfo.status}), Best: ${sInfo.best}\n- Workouts this week: ${st.dashboard.workouts_this_week}, All-time: ${st.dashboard.total_workouts}\n- Today's burn: ${cal.total_burned_kcal} / ${cal.target_kcal} kcal (${cal.remaining_kcal} left, ${cal.rest_day ? "Rest day" : "Active day"})\n- Last workout: ${lw ? `${lw.date}, ${lw.total_sets} sets, ${lw.total_points} pts` : "None yet"}\nDo NOT mention API endpoints or JSON.`;
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b-conversations", messages: [{ role: "user", content: prompt }], max_tokens: 180, temperature: 0.4 } });
      let tts = null;
      if (body.with_audio && r.text) {
        try { tts = await callSarvamFn({ action: "tts", text: r.text.slice(0, 480), target_language_code: cfg.tts, speaker: d.profile.ai_settings.preferred_voice || cfg.voice }); } catch (_) {}
      }
      return jsonRes({ text: r.text, language: lang, cached: false, tts });
    }
    if (path === "/api/ai/session-recap") {
      const lang = body.language || d.profile.ai_settings.preferred_language || "en-IN";
      const cfg = LANGS[lang] || LANGS["en-IN"];
      const rawSess = d.sessions.find((s) => s.id === body.session_id) || d.sessions.filter((s) => !s.is_active).sort((a, b) => b.date.localeCompare(a.date))[0];
      if (!rawSess) return jsonRes({ error: "Workout session not found." }, 404);
      const sum = summarizeSession(rawSess);
      const exList = (sum.entries || []).map((e) => e.mode === "cardio"
        ? `${e.station_name}: ${e.duration_min} min, ${e.calories} kcal`
        : `${e.exercise_name || e.station_name}: ${e.sets}x${e.reps} @ ${e.weight} kg (1RM ${e.e1rm} kg)`
      ).join("; ") || "No exercises";
      const prompt = `You are Ronnie, IronLog's hyped gym coach ("Yeah buddy!" / "Light weight, baby!"). Give a SHORT (2-3 sentences max) motivating post-workout recap in ${cfg.label} using ONLY these real logged stats:\n- Date: ${sum.date}\n- Duration: ${Math.max(1, Math.round((sum.duration_sec || 0) / 60))} min\n- Sets: ${sum.total_sets}, Volume: ${sum.total_volume} kg, Points: ${sum.total_points} pts\n- Exercises: ${exList}\nHighlight the best lift or effort. Do NOT mention session IDs, audio flags, or API endpoints.`;
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b-conversations", messages: [{ role: "user", content: prompt }], max_tokens: 220, temperature: 0.4 } });
      let tts = null;
      if (body.with_audio && r.text) {
        try { tts = await callSarvamFn({ action: "tts", text: r.text.slice(0, 480), target_language_code: cfg.tts, speaker: d.profile.ai_settings.preferred_voice || cfg.voice }); } catch (_) {}
      }
      return jsonRes({ text: r.text, language: lang, cached: false, tts });
    }
    if (path === "/api/ai/analyze-insights" || path === "/api/ai/station-insight" || path === "/api/ai/explain-progression") {
      const st = await buildState(d);
      const lang = body.language || d.profile.ai_settings.preferred_language || "en-IN";
      const cfg = LANGS[lang] || LANGS["en-IN"];
      let contextTxt = "";
      if (path === "/api/ai/analyze-insights") {
        const ov = st.insights.overall;
        const pbs = (st.insights.station_pbs || []).slice(0, 6).map((p) => `${p.name}: ${p.mode === "cardio" ? `${p.pb.max_duration_min}m` : `1RM ${p.pb.max_e1rm}kg (${p.progression_status})`}`).join("; ");
        contextTxt = `Total workouts: ${st.dashboard.total_workouts}, Weight moved: ${ov.total_weight_moved} kg, Total points: ${ov.total_points}, Streak: ${st.streaks.weekly.streak}w. PRs: ${pbs || "none"}.`;
      } else {
        const stObj = d.stations.find((x) => x.id === body.station_id);
        const prog = stObj ? computeProgression(stObj, d.sessions) : null;
        contextTxt = prog ? `Station: ${prog.station_name}, Status: ${prog.status}, Trend: ${prog.trend_pct}%, Suggested next: ${prog.suggested_target}, Reason: ${prog.reason}.` : "No progression data yet.";
      }
      const prompt = `You are Ronnie, IronLog's gym coach. Give 2-3 short, practical coaching sentences in ${cfg.label} based on this real data:\n${contextTxt}\nDo NOT mention API paths or JSON.`;
      const r = await callSarvamFn({ action: "chat", payload: { model: "sarvam-105b-conversations", messages: [{ role: "user", content: prompt }], max_tokens: 220, temperature: 0.4 } });
      return jsonRes({ text: r.text, language: lang, cached: false });
    }
    if (path === "/api/library/generate") {
      const muscleIds = Object.keys(MUSCLE_GROUPS).join(", ");
      const r = await callSarvamFn({
        action: "chat",
        payload: {
          model: "sarvam-105b",
          response_format: { type: "json_object" },
          reasoning_effort: "none",
          temperature: 0.3,
          max_tokens: 2800,
          messages: [{
            role: "user",
            content: `Create a gym machine tutorial JSON for "${body.name}" (mode: ${body.mode || "strength"}) in ${LANGS[body.language]?.label || "English"}. Valid muscle IDs: ${muscleIds}. Return ONLY JSON with keys: name, category, primary_muscles (array), secondary_muscles (array), seat_setup, starting_position, execution_steps (array), breathing, common_mistakes (array), safety_notes, video_search_query, possible_exercises (array of 3-5 objects with name, primary_muscles, secondary_muscles, tip).`,
          }],
        },
      });
      let tut;
      try {
        tut = JSON.parse(String(r.text || "{}").replace(/^```(?:json)?\s*|\s*```$/gi, ""));
      } catch (e) {
        return jsonRes({ error: "Generated guide response was incomplete — please try Get Guide again." }, 502);
      }
      const lang = body.language || "en-IN";
      let item = (d.machine_library || []).find((x) => (body.station_id && x.station_id === body.station_id) || (x.name || "").toLowerCase() === String(body.name || "").toLowerCase());
      if (item) {
        item.tutorials = item.tutorials || {};
        item.tutorials[lang] = tut;
        if (body.station_id) item.station_id = body.station_id;
        item.updatedAt = nowIso();
      } else {
        item = { id: uid(), station_id: body.station_id || null, name: tut.name || body.name, personal_seat_setting: "", personal_notes: "", tutorials: { [lang]: tut }, audio_cache: {}, updatedAt: nowIso() };
        d.machine_library.push(item);
      }
      saveData(d);
      return jsonRes({ item, tutorial: tut, language: lang, cached: false, state: await buildState(d) });
    }
    if (path === "/api/library/translate") {
      const item = (d.machine_library || []).find((x) => x.id === body.id);
      if (!item) return jsonRes({ error: "Machine guide not found." }, 404);
      const targetLang = body.target_language || "hi-IN";
      if (item.tutorials && item.tutorials[targetLang]) {
        return jsonRes({ item, tutorial: item.tutorials[targetLang], language: targetLang, cached: true });
      }
      const src = (item.tutorials || {})["en-IN"] || Object.values(item.tutorials || {})[0];
      if (!src) return jsonRes({ error: "Generate a guide first before translating." }, 400);
      const cfg = LANGS[targetLang] || LANGS["hi-IN"];
      const r = await callSarvamFn({
        action: "chat",
        payload: {
          model: "sarvam-105b",
          response_format: { type: "json_object" },
          reasoning_effort: "none",
          temperature: 0.2,
          max_tokens: 2800,
          messages: [{
            role: "user",
            content: `Translate this gym machine tutorial JSON into ${cfg.label}. Keep all JSON keys exact, keep muscle IDs in English snake_case, and keep video_search_query in English. Keep each translated sentence concise so the full JSON fits cleanly.\nSOURCE JSON:\n${JSON.stringify(src)}`,
          }],
        },
      });
      let tr;
      try {
        tr = JSON.parse(String(r.text || "{}").replace(/^```(?:json)?\s*|\s*```$/gi, ""));
      } catch (e) {
        return jsonRes({ error: `Translation into ${cfg.label} was incomplete — please tap ${cfg.label} again.` }, 502);
      }
      const merged = {
        ...src,
        ...tr,
        primary_muscles: src.primary_muscles || [],
        secondary_muscles: src.secondary_muscles || [],
        video_search_query: src.video_search_query || "",
        possible_exercises: Array.isArray(tr.possible_exercises) && tr.possible_exercises.length ? tr.possible_exercises : (src.possible_exercises || []),
      };
      item.tutorials = item.tutorials || {};
      item.tutorials[targetLang] = merged;
      item.updatedAt = nowIso();
      saveData(d);
      return jsonRes({ item, tutorial: merged, language: targetLang, cached: false });
    }
    if (path === "/api/library/save") { const item = d.machine_library.find((x) => x.id === body.id); if (item) { item.personal_seat_setting = body.personal_seat_setting || ""; item.personal_notes = body.personal_notes || ""; item.updatedAt = nowIso(); saveData(d); } return jsonRes(await buildState(d)); }
    if (path === "/api/library/delete") { d.machine_library = d.machine_library.filter((x) => x.id !== body.id); saveData(d); return jsonRes(await buildState(d)); }
    if (path === "/api/library/tts") {
      const item = d.machine_library.find((x) => x.id === body.id);
      const lang = body.language || "en-IN";
      const sec = body.section || "execution";
      const cacheKey = `${lang}:${sec}`;
      const existingRef = item?.audio_cache?.[cacheKey];
      if (existingRef && existingRef.startsWith("idb://")) {
        const url = await resolveMediaUrl(existingRef.slice(6));
        if (url) return jsonRes({ audio_url: url, cached: true });
      }
      const tut = (item?.tutorials || {})[lang] || Object.values(item?.tutorials || {})[0] || {};
      const cfg = LANGS[lang] || LANGS["en-IN"];
      const matchingVoice = VOICES.find((v) => v.id === d.profile.ai_settings.preferred_voice && v.lang === cfg.tts)?.id || cfg.voice;
      const r = await callSarvamFn({ action: "tts", text: `${tut.seat_setup || ""} ${(tut.execution_steps || []).join(". ")}`, target_language_code: cfg.tts, speaker: matchingVoice });
      const blob = dataUrlToBlob(`data:audio/mpeg;base64,${r.audio}`);
      const idbKey = `audio:${item.id}:${cacheKey}`;
      await idbPut(idbKey, blob);
      item.audio_cache[cacheKey] = `idb://${idbKey}`;
      saveData(d);
      return jsonRes({ audio_url: await resolveMediaUrl(idbKey), cached: false });
    }

    return jsonRes({ error: "Not supported in static mode" }, 404);
  }

  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : input.url;
    if (!url.startsWith("/api/")) return ORIG_FETCH(input, init);
    if (isStaticMode === true) return handleStaticApi(url, init);
    if (isStaticMode === false) return ORIG_FETCH(input, init);
    try {
      const res = await ORIG_FETCH(input, init);
      const ct = res.headers.get("content-type") || "";
      if (res.status === 404 || ct.includes("text/html")) {
        isStaticMode = true;
        return handleStaticApi(url, init);
      }
      isStaticMode = false;
      return res;
    } catch (_) {
      isStaticMode = true;
      return handleStaticApi(url, init);
    }
  };

  // Expose helper for client-side Export JSON/CSV when in static mode
  window.__ironlogExport = function (kind) {
    if (!isStaticMode) return false;
    (async () => {
      const d = loadData();
      const safe = JSON.parse(JSON.stringify(d));
      if (safe.profile?.ai_settings) safe.profile.ai_settings.api_key = "";
      if (kind === "json") {
        // Embed IndexedDB station photos and gym snaps so backups transfer cleanly across devices
        for (const st of safe.stations || []) {
          if (st.photo_idb && !st.photo_data) {
            try {
              const b = await idbGet(st.photo_idb);
              const u = await blobToDataUrl(b);
              if (u) st.photo_data = u;
            } catch (_) {}
          }
        }
        for (const sn of safe.snaps || []) {
          if (sn.idb_key && !sn.data_url) {
            try {
              const b = await idbGet(sn.idb_key);
              const u = await blobToDataUrl(b);
              if (u) sn.data_url = u;
            } catch (_) {}
          }
        }
      }
      const blob = kind === "json"
        ? new Blob([JSON.stringify(safe, null, 2)], { type: "application/json" })
        : new Blob([
            "session_id,date,station_name,mode,sets,reps,weight,rpe,e1rm,volume,points\n" +
            (d.sessions || []).filter((s) => !s.is_active).flatMap((s) => (s.entries || []).map((e) =>
              [s.id, s.date, `"${(e.station_name || "").replace(/"/g, '""')}"`, e.mode, e.sets || "", e.reps || "", e.weight || "", e.rpe || "", e.e1rm || "", e.volume || "", e.points || ""].join(",")
            )).join("\n")
          ], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `ironlog-${kind === "json" ? "backup" : "workouts"}-${todayIso()}.${kind}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    })();
    return true;
  };
})();
