"use strict";

let state = null;
let currentTab = "home";
let timerInterval = null;
let selectedStatsStation = "";
let selectedStatsTf = "all";
let selectedStatsMetric = "e1rm";
let selectedPointsMode = "total_points";
let selectedAiLang = localStorage.getItem("diary_lang") || "en-IN";
let selectedMuscleRange = "7d";
let selectedMuscleId = "chest";
let lastHeatmapData = null;
let lastSummary = null;
let lastSummaryRecap = "";
let lastShareBlob = null;
let pendingSnapFile = null;
let activeRecorder = null;
let toastTimer = null;

// Station modal muscle draft
let stDraftPrimary = new Set();
let stDraftSecondary = new Set();

// Library state
let currentLibItemId = null;
let currentLibLang = "en-IN";
let lastLibAudioUrl = "";

// Active AI AbortController for cancellation
let activeAiAbort = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function showToast(msg, isErr = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3400);
}

function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtShortDur(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function fmtCountdown(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtDelta(val) {
  if (val === null || val === undefined) return `<span class="delta-flat">—</span>`;
  if (val > 0) return `<span class="delta-up">▲ +${val}%</span>`;
  if (val < 0) return `<span class="delta-down">▼ ${val}%</span>`;
  return `<span class="delta-flat">0%</span>`;
}

function fmtNum(v, decimals = 1) {
  const n = Number(v || 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(decimals);
}

async function api(path, body = null, { signal = null } = {}) {
  const opts = body !== null
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" };
  if (signal) opts.signal = signal;
  const res = await fetch(path, opts);
  const raw = await res.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); }
    catch (_) {
      throw new Error(`Server returned HTTP ${res.status} (non-JSON response). Please check your connection or API route.`);
    }
  }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (HTTP ${res.status})`);
  return data;
}

function playAudioB64(tts) {
  if (!tts || (!tts.audio && !tts.audio_url)) return;
  const p = $("ttsPlayer");
  p.src = tts.audio_url || `data:${tts.mime || "audio/mpeg"};base64,${tts.audio}`;
  p.play().catch(() => {});
}

function sanitizeNum(raw, min, max, fallback) {
  if (raw === "" || raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function compressImageFile(file, maxWidth = 1080, quality = 0.8) {
  return new Promise((resolve) => {
    if (!file || !file.type || !file.type.startsWith("image/")) return resolve(file);
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let w = img.width, h = img.height;
      if (w > maxWidth) { h = Math.round((h * maxWidth) / w); w = maxWidth; }
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, w, h);
      c.toBlob((blob) => {
        if (!blob) return resolve(file);
        const name = (file.name || "photo.jpg").replace(/\.[^.]+$/, "") + ".jpg";
        resolve(new File([blob], name, { type: "image/jpeg" }));
      }, "image/jpeg", quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

const GYM_QUOTES = [
  ["The iron never lies. Every rep you earn compounds.", "IronLog Mindset"],
  ["Discipline is doing what needs to be done, even when you don't feel like doing it.", "Daily Consistency"],
  ["Show up on the low-energy days. Those are the ones that build the streak.", "Resolution 02"],
  ["Strength doesn't come from what you can do. It comes from overcoming what you thought you couldn't.", "Rikki Rogers"],
  ["You don't have to be extreme, just consistent.", "Training Diary"],
  ["Sore today, stronger next week. Keep the flame lit.", "IronLog"],
  ["Small 2.5 kg jumps turn into massive PRs over a year.", "Progressive Overload"],
];
let quoteIdx = Math.floor(Date.now() / 86400000) % GYM_QUOTES.length;
function renderQuote() {
  const q = GYM_QUOTES[quoteIdx % GYM_QUOTES.length];
  if ($("quoteText")) $("quoteText").textContent = `"${q[0]}"`;
  if ($("quoteAuthor")) $("quoteAuthor").textContent = `— ${q[1]}`;
}
if ($("nextQuoteBtn")) {
  $("nextQuoteBtn").addEventListener("click", () => { quoteIdx = (quoteIdx + 1) % GYM_QUOTES.length; renderQuote(); });
}
renderQuote();

const LANG_TTS_MAP = { "en-IN": "en-IN", enhi: "hi-IN", "hi-IN": "hi-IN", "ta-IN": "ta-IN", "te-IN": "te-IN", "kn-IN": "kn-IN" };
function populateVoiceDropdown(langKey, preferredVoice) {
  const voices = state?.ai?.voices || [];
  const ttsLang = LANG_TTS_MAP[langKey] || "en-IN";
  const filtered = voices.filter((v) => v.lang === ttsLang);
  const list = filtered.length ? filtered : voices;
  const sel = $("aiPrefVoice");
  if (!sel) return;
  const activeVoice = list.some((v) => v.id === preferredVoice) ? preferredVoice : (list[0]?.id || "");
  sel.innerHTML = list.map((v) => `<option value="${esc(v.id)}" ${v.id === activeVoice ? "selected" : ""}>${esc(v.label)}</option>`).join("");
}

function speakDeviceFallback(text, lang = "en-IN", rate = 1) {
  if (!("speechSynthesis" in window) || !text) return false;
  const synth = window.speechSynthesis;
  const bcp = lang === "enhi" ? "en-IN" : lang;
  const doSpeak = () => {
    try {
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = bcp;
      u.rate = rate;
      const voices = synth.getVoices ? synth.getVoices() : [];
      if (voices.length > 0) {
        const match = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(bcp.slice(0, 2).toLowerCase()));
        if (match) u.voice = match;
      }
      // If getVoices() is empty, omit u.voice and rely on browser default utterance
      synth.speak(u);
    } catch (_) {}
  };
  const voices = synth.getVoices ? synth.getVoices() : [];
  if (voices.length === 0 && "onvoiceschanged" in synth) {
    let fired = false;
    synth.onvoiceschanged = () => {
      if (fired) return;
      fired = true;
      synth.onvoiceschanged = null;
      doSpeak();
    };
    setTimeout(() => { if (!fired) { fired = true; synth.onvoiceschanged = null; doSpeak(); } }, 250);
  } else {
    doSpeak();
  }
  return true;
}

async function speakText(text, lang = selectedAiLang, btn = null) {
  if (!text) return;
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "Loading..."; }
  try {
    const res = await api("/api/tts", { text, language: lang });
    playAudioB64(res);
  } catch (err) {
    if (state?.ai?.device_tts_fallback && speakDeviceFallback(text, lang)) {
      showToast("Offline: playing with device TTS");
    } else {
      showToast(err?.message || "TTS unavailable", true);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

async function recordVoiceInto(btn, onTranscript) {
  if (activeRecorder && activeRecorder.state === "recording") { activeRecorder.stop(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("Microphone recording is not supported in this browser.", true);
    return;
  }
  const oldLabel = btn.textContent;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    const rec = new MediaRecorder(stream);
    activeRecorder = rec;
    btn.classList.add("recording");
    btn.textContent = "Stop";
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      btn.classList.remove("recording");
      btn.textContent = "...";
      btn.disabled = true;
      try {
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        const fd = new FormData();
        fd.append("audio", blob, "rec.webm");
        const res = await fetch("/api/transcribe", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Transcription failed");
        if (data.transcript) onTranscript(data.transcript);
        else showToast("Didn't catch any speech. Try again.", true);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.textContent = oldLabel;
        btn.disabled = false;
        activeRecorder = null;
      }
    };
    rec.start();
  } catch (_) {
    showToast("Microphone permission denied.", true);
  }
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  if (tab === "insights" && state) renderInsights();
  if (tab === "library" && state) renderLibrary();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
document.querySelectorAll("[data-goto]").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.goto)));
$("activePill").addEventListener("click", () => switchTab("workout"));

// ---------------------------------------------------------------------------
// Master Render
// ---------------------------------------------------------------------------

function render(next) {
  state = next;
  if (!localStorage.getItem("diary_lang") && state.ai?.preferred_language) {
    selectedAiLang = state.ai.preferred_language;
  }
  const nick = (state.profile.nickname || "").trim();
  $("headerTitle").textContent = nick ? `${nick}'s IronLog` : "IronLog";

  const gl = $("globalLangSelect");
  if (gl) {
    gl.style.display = state.ai?.ready ? "inline-block" : "none";
    gl.innerHTML = (state.languages || []).map((l) =>
      `<option value="${esc(l.code)}" ${l.code === selectedAiLang ? "selected" : ""}>🌐 ${esc(l.label)}</option>`
    ).join("");
  }
  const hasWorkouts = (state.dashboard?.total_workouts || 0) > 0;
  const hasActive = Boolean(state.active_session);
  if ($("streakBriefBtn")) {
    $("streakBriefBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
    $("streakBriefBtn").disabled = !hasWorkouts;
    $("streakBriefBtn").title = hasWorkouts ? "Hear Sarvam AI spoken streak readout" : "Log at least one workout first";
  }
  if ($("analyzeInsightsBtn")) {
    $("analyzeInsightsBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
    $("analyzeInsightsBtn").disabled = !hasWorkouts;
    $("analyzeInsightsBtn").title = hasWorkouts ? "Analyze your logged progress" : "Log at least one workout first";
  }
  if ($("openAssistantBtn")) $("openAssistantBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
  if ($("detectStationBtn")) {
    $("detectStationBtn").style.display = "inline-flex";
    $("detectStationBtn").title = state.ai?.ready ? "Auto-detect machine from photo" : "Enable AI in Settings to auto-detect";
  }
  if ($("autoCaptionSnapBtn")) {
    $("autoCaptionSnapBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
    $("autoCaptionSnapBtn").disabled = !Boolean(pendingSnapFile);
    $("autoCaptionSnapBtn").title = pendingSnapFile ? "Auto-caption photo with Sarvam Vision" : "Pick a snap photo first";
  }
  if ($("quickLogMicBtn")) {
    $("quickLogMicBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
    $("quickLogMicBtn").disabled = !hasActive;
  }
  if ($("quickLogSendBtn")) {
    $("quickLogSendBtn").style.display = state.ai?.ready ? "inline-flex" : "none";
    $("quickLogSendBtn").disabled = !hasActive;
  }
  if ($("quickLogInput")) {
    $("quickLogInput").style.display = state.ai?.ready ? "block" : "none";
    $("quickLogInput").disabled = !hasActive;
  }
  if ($("libIdentifyBtn")) {
    const hasPhoto = Boolean($("libPhotoInput")?.files?.length);
    $("libIdentifyBtn").disabled = !hasPhoto;
    $("libIdentifyBtn").title = hasPhoto ? "Identify machine from photo" : "Select a machine photo first";
  }

  renderHome();
  renderDailyCalories();
  renderStations();
  renderWorkout();
  renderLibrary();
  renderCalcPresets();
  renderDataView();
  if (currentTab === "insights") renderInsights();
  startLiveTimers();

  if (!state.profile.intro_seen && !sessionStorage.getItem("intro_shown")) {
    sessionStorage.setItem("intro_shown", "1");
    $("introModal").classList.add("open");
  }
}

async function setUnifiedAiLanguage(langCode, persistRemote = true) {
  selectedAiLang = langCode;
  localStorage.setItem("diary_lang", selectedAiLang);
  if ($("globalLangSelect")) $("globalLangSelect").value = selectedAiLang;
  if ($("settingsLangSelect")) $("settingsLangSelect").value = selectedAiLang;
  populateVoiceDropdown(selectedAiLang, $("aiPrefVoice")?.value);
  if (persistRemote && state) {
    try {
      const matchedVoice = $("aiPrefVoice")?.value;
      const res = await api("/api/ai/settings", {
        preferred_language: selectedAiLang,
        ...(matchedVoice ? { preferred_voice: matchedVoice } : {}),
      });
      render(res);
    } catch (_) {
      renderDataView();
    }
  } else {
    renderDataView();
  }
}

$("globalLangSelect").addEventListener("change", (e) => {
  setUnifiedAiLanguage(e.target.value, true);
  showToast(`AI language: ${e.target.options[e.target.selectedIndex].text.replace("🌐 ", "")}`);
});

// ---------------------------------------------------------------------------
// Home & Streaks
// ---------------------------------------------------------------------------

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function renderWeekBars(container, weeks, limit = null) {
  const list = limit ? weeks.slice(-limit) : weeks;
  const maxW = Math.max(1, ...list.map((w) => w.workouts || 0));
  container.innerHTML = list.map((w) => {
    const pct = w.workouts > 0 ? Math.max(18, Math.round((w.workouts / maxW) * 100)) : (w.frozen ? 60 : 0);
    const cls = `wbar-col${w.frozen ? " frozen" : ""}${w.is_current ? " current" : ""}`;
    const label = w.frozen && !w.workouts ? "❄️" : (w.workouts ? `${w.workouts}×` : "—");
    return `
      <div class="${cls}" title="${esc(w.week)}: ${plural(w.workouts, "workout", "workouts")}, ${Math.round(w.points)} pts${w.frozen ? " · FROZEN" : ""}">
        <div class="wbar-val">${label}</div>
        <div class="wbar-track"><div class="wbar-fill" style="height:${pct}%"></div></div>
        <div class="wbar-label">${esc(w.label)}</div>
      </div>`;
  }).join("");
  if (container.parentElement) container.parentElement.scrollLeft = container.parentElement.scrollWidth;
}

function renderHome() {
  const st = state.streaks;
  const mode = st.mode || "weekly";
  const info = st[mode];
  // Dynamic daily greeting & Ronnie callout
  const dg = $("dailyGreeting");
  const rc = $("ronnieCallout");
  if (dg) {
    const dayName = new Date().toLocaleDateString("en-US", { weekday: "long" });
    const hr = new Date().getHours();
    const tod = hr < 12 ? "Morning" : hr < 17 ? "Afternoon" : "Evening";
    const nick = (state.profile?.nickname || "").trim();
    const who = nick ? `, ${nick}` : "";
    if (state.active_session) {
      dg.textContent = `${dayName} ${tod}${who} — Session live (${state.active_session.total_sets || 0} sets logged)`;
    } else if (info.status === "pending" || info.status === "expiring") {
      dg.textContent = `${dayName} ${tod}${who} — 1 workout keeps your ${info.streak}-week streak alive`;
    } else if (info.status === "active") {
      dg.textContent = `${dayName} ${tod}${who} — Flame lit! ${info.workouts_this_week || 1} logged this week`;
    } else {
      dg.textContent = `${dayName} ${tod}${who} — Light the flame with today's session`;
    }
  }
  if (rc) {
    const lw = state.dashboard?.last_workout;
    if (lw) {
      rc.textContent = `Ronnie: "${fmtShortDur(lw.duration_sec)} & ${fmtNum(lw.total_points)} pts last time — light weight, baby! Ready for round 2?"`;
      rc.style.display = "inline-flex";
    } else if (state.active_session) {
      rc.textContent = `Ronnie: "Yeah buddy! Tap my avatar anytime to log sets hands-free."`;
      rc.style.display = "inline-flex";
    } else {
      rc.textContent = `Ronnie: "Yeah buddy! Hit Start Workout and let's build that streak."`;
      rc.style.display = "inline-flex";
    }
  }
  if ($("streakHero")) $("streakHero").className = `home-hero ${info.status}`;
  $("streakOrb").textContent = info.status === "frozen" ? "❄️" : info.status === "expiring" ? "⏳" : info.status === "active" ? "🔥" : "💤";
  const unit = mode === "weekly" ? (info.streak === 1 ? "week" : "weeks") : (info.streak === 1 ? "day" : "days");
  $("streakNum").textContent = `${info.streak} ${unit}`;

  const badge = $("streakStatusBadge");
  if (info.status === "active") { badge.textContent = mode === "weekly" ? "Flame Lit This Week" : "Flame Lit Today"; badge.className = "badge flame"; }
  else if (info.status === "frozen") { badge.textContent = "Frozen · Grace Active"; badge.className = "badge ice"; }
  else if (info.status === "expiring") { badge.textContent = "Expiring Soon"; badge.className = "badge danger"; }
  else if (info.status === "pending") { badge.textContent = "Due This Week"; badge.className = "badge"; }
  else { badge.textContent = "Start Streak"; badge.className = "badge"; }

  if (mode === "weekly") {
    $("streakDesc").textContent = info.status === "expiring"
      ? `⏳ Log a workout within ${fmtCountdown(info.seconds_left)} (or freeze) to save your ${info.streak}-week streak!`
      : info.status === "pending"
        ? `${fmtCountdown(info.seconds_left)} left this week to keep your ${info.streak}-week streak · Best: ${info.best}w`
        : info.status === "frozen"
          ? `❄️ Rest-day grace active for ${info.current_week}. Your ${info.streak}-week streak is safe!`
          : info.status === "active"
            ? `${info.workouts_this_week} workout${info.workouts_this_week === 1 ? "" : "s"} this week · Best: ${info.best}w`
            : `Log a workout this week to light your flame · Best: ${info.best}w`;
  } else {
    $("streakDesc").textContent = info.status === "expiring"
      ? `⏳ Log within ${fmtCountdown(info.seconds_left)} to keep your ${info.streak}-day streak!`
      : info.status === "active"
        ? `Session logged today! Best daily streak: ${info.best}d`
        : `Log a workout today to start a daily streak · Best: ${info.best}d`;
  }

  document.querySelectorAll("#streakModeSeg button").forEach((b) => b.classList.toggle("active", b.dataset.smode === mode));
  const freezeBtn = $("freezeWeekBtn");
  freezeBtn.style.display = mode === "weekly" ? "inline-flex" : "none";
  freezeBtn.textContent = st.weekly.current_week_frozen ? "Remove Week Freeze" : `❄️ Freeze Week (${st.weekly.freezes_available})`;

  const suffix = mode === "weekly" ? "w" : "d";
  renderWeekBars($("homeWeekBars"), st.weeks_history, 12);
  if ($("ovSummaryChip")) $("ovSummaryChip").textContent = plural(state.dashboard.total_workouts, "workout", "workouts");

  // Onboarding checklist
  const ob = state.dashboard.onboarding;
  const steps = [
    { done: ob.has_station, title: "Add gym equipment / stations", btn: "Add Station", action: () => openStationModal() },
    { done: ob.started_workout, title: "Start a workout", btn: "Start", action: () => startWorkout() },
    { done: ob.logged_first_set, title: "Log your first sets", btn: "Open Workout", action: () => switchTab("workout") },
  ];
  $("onboardingProgress").textContent = `${steps.filter((s) => s.done).length}/3 complete`;
  $("onboardingCard").style.display = ob.all_done ? "none" : "block";
  $("onboardingList").innerHTML = steps.map((s, idx) => `
    <div class="check-row ${s.done ? "done" : ""}">
      <div class="row"><div class="check-circle">${s.done ? "✓" : idx + 1}</div><div style="font-size:14px;font-weight:600">${esc(s.title)}</div></div>
      ${s.done ? `<span class="badge lime">Done</span>` : `<button class="btn-sm" data-obidx="${idx}">${esc(s.btn)}</button>`}
    </div>
  `).join("");
  $("onboardingList").querySelectorAll("[data-obidx]").forEach((btn) => { btn.onclick = () => steps[Number(btn.dataset.obidx)].action(); });

  $("homeStartBtn").textContent = state.active_session ? "Resume Active Workout" : "Start Workout";
  const d = state.dashboard;
  $("ovWeek").textContent = d.workouts_this_week;
  $("ovMonth").textContent = d.workouts_this_month;
  $("ovDuration").textContent = d.typical_duration_sec ? fmtShortDur(d.typical_duration_sec) : "—";
  $("ovTotal").textContent = d.total_workouts;

  const lastBox = $("lastWorkoutBox");
  if (!d.last_workout) {
    lastBox.innerHTML = `<div class="empty">No completed workouts yet.</div>`;
  } else {
    const lw = d.last_workout;
    lastBox.innerHTML = `
      <div class="row-between" style="margin-bottom:8px">
        <div>
          <div style="font-weight:700;font-size:15px">${esc(lw.date)} ${lw.retroactive ? `<span class="badge">Past</span>` : ""}</div>
          <div class="small muted mono">${fmtShortDur(lw.duration_sec)} · ${plural(lw.exercise_count, "station", "stations")} · ${plural(lw.total_sets, "set", "sets")}</div>
        </div>
        <div class="badge lime">${fmtNum(lw.total_points)} pts</div>
      </div>
      <div class="breakdown-bar"><div class="bd-strength" style="width:${lw.strength_pct}%"></div><div class="bd-cardio" style="width:${lw.cardio_pct}%"></div></div>
      <div class="row-between small muted mono"><span>Strength ${lw.strength_pct}%</span><span>Cardio ${lw.cardio_pct}%</span></div>
      <button class="btn-sm" style="margin-top:10px" id="viewLastSummaryBtn">View Summary</button>`;
    $("viewLastSummaryBtn").onclick = () => showSummaryModal(lw);
  }

  const rBox = $("recentSessionsBox");
  const recent = state.recent_sessions.slice(0, 5);
  if (!recent.length) {
    rBox.innerHTML = `<div class="empty">Your completed workout history will appear here.</div>`;
  } else {
    rBox.innerHTML = `<div class="entry-list">${recent.map((s) => `
      <div class="entry-row" style="cursor:pointer" data-sid="${esc(s.id)}">
        <div>
          <div class="entry-title">${esc(s.date)} ${s.retroactive ? `<span class="badge">Retro</span>` : ""}</div>
          <div class="entry-meta">${fmtShortDur(s.duration_sec)} · ${plural(s.exercise_count, "station", "stations")} · ${plural(s.total_sets, "set", "sets")}</div>
        </div>
        <div class="row">
          <span class="mono small" style="color:var(--coral);font-weight:700">${fmtNum(s.total_points)} pts</span>
          <button class="btn-ghost btn-sm" data-sdel="${esc(s.id)}" style="color:#ff8e99">×</button>
        </div>
      </div>`).join("")}</div>`;
    rBox.querySelectorAll("[data-sid]").forEach((row) => {
      row.onclick = async (e) => {
        const del = e.target.closest("[data-sdel]");
        if (del) {
          e.stopPropagation();
          if (!confirm("Delete this workout session?")) return;
          try { render(await api("/api/sessions/delete", { id: del.dataset.sdel })); showToast("Deleted"); }
          catch (err) { showToast(err.message, true); }
          return;
        }
        const sess = state.recent_sessions.find((x) => x.id === row.dataset.sid);
        if (sess) showSummaryModal(sess);
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Feature 5: Daily Calorie Burn Target & Activity Split
// ---------------------------------------------------------------------------

function computeBmi(wtKg, htCm) {
  const w = Number(wtKg) || 70;
  const h = (Number(htCm) || 170) / 100;
  if (h <= 0) return { bmi: 0, label: "—", cls: "" };
  const bmi = w / (h * h);
  const rounded = Math.round(bmi * 10) / 10;
  if (bmi < 18.5) return { bmi: rounded, label: "Underweight", cls: "ice" };
  if (bmi < 25) return { bmi: rounded, label: "Healthy", cls: "lime" };
  if (bmi < 30) return { bmi: rounded, label: "Overweight", cls: "flame" };
  return { bmi: rounded, label: "Obese", cls: "danger" };
}

function updateIntroBmiPreview() {
  if (!$("introWeight") || !$("introHeight")) return;
  const res = computeBmi($("introWeight").value, $("introHeight").value);
  $("introBmiVal").textContent = res.bmi;
  $("introBmiCat").textContent = res.label;
  $("introBmiCat").className = `badge ${res.cls}`;
}
if ($("introWeight")) $("introWeight").addEventListener("input", updateIntroBmiPreview);
if ($("introHeight")) $("introHeight").addEventListener("input", updateIntroBmiPreview);

function renderDailyCalories() {
  const c = state.daily_calories;
  if (!c) return;
  const bmiInfo = computeBmi(state.profile.body_weight_kg || c.body_weight_kg, state.profile.height_cm || 170);
  if ($("homeBmiBadge")) {
    $("homeBmiBadge").textContent = `BMI ${bmiInfo.bmi} · ${bmiInfo.label}`;
    $("homeBmiBadge").className = `badge ${bmiInfo.cls}`;
  }
  $("calFormulaSub").textContent = `${c.body_weight_kg} kg · ${state.profile.height_cm || 170} cm · Strength MET ${c.strength_met}`;
  const circ = 238.76;
  const pct = c.rest_day ? 100 : Math.min(100, Math.max(0, c.completion_pct || 0));
  $("calRingArc").setAttribute("stroke-dashoffset", (circ * (1 - pct / 100)).toFixed(2));
  $("calPctCenter").textContent = c.rest_day ? "Rest" : `${Math.round(pct)}%`;
  $("calRemLabel").textContent = c.rest_day ? "recovery" : `${fmtNum(c.remaining_kcal, 0)} left`;
  $("calBurnedSummary").textContent = `${fmtNum(c.total_burned_kcal, 0)} / ${fmtNum(c.target_kcal, 0)} kcal`;
  $("calSplitSummary").textContent = `${fmtNum(c.workout_kcal, 0)} workout · ${fmtNum(c.step_kcal, 0)} steps`;
  $("restDayToggle").checked = Boolean(c.rest_day);
  $("nonWorkoutStepsCheck").checked = Boolean(c.non_workout_steps_only);
  if (document.activeElement !== $("todayStepsInput")) $("todayStepsInput").value = c.steps || "";

  const rb = $("calRestBanner");
  if (c.rest_day) {
    rb.textContent = "Recovery day active — missed-target alerts paused while streaks stay protected.";
    rb.classList.add("show");
  } else {
    rb.classList.remove("show");
  }

  const det = $("activitySplitDetails");
  const wrap = $("activitySplitWrap");
  if (c.activity_split && c.remaining_kcal > 0 && !c.rest_day) {
    const s = c.activity_split;
    det.style.display = "block";
    wrap.innerHTML = `
      <div class="split-grid">
        <div class="split-card"><div class="stat-label">Brisk Walk</div><strong>${fmtNum(s.brisk_walk_min, 0)} min</strong><div class="small muted">≈ ${s.brisk_walk_steps.toLocaleString()} steps</div></div>
        <div class="split-card"><div class="stat-label">Incline Walk</div><strong>${fmtNum(s.incline_treadmill_min, 0)} min</strong><div class="small muted">treadmill climb</div></div>
        <div class="split-card"><div class="stat-label">Jog / Cycle</div><strong>${fmtNum(s.light_jog_cycling_min, 0)} min</strong><div class="small muted">moderate pace</div></div>
      </div>`;
  } else {
    det.style.display = "none";
    det.open = false;
    wrap.innerHTML = "";
  }
}

$("saveStepsBtn").addEventListener("click", async () => {
  const steps = Math.max(0, Number($("todayStepsInput").value) || 0);
  try {
    render(await api("/api/activity/daily", { steps, non_workout_steps_only: $("nonWorkoutStepsCheck").checked }));
    showToast("Steps updated");
  } catch (err) { showToast(err.message, true); }
});
$("nonWorkoutStepsCheck").addEventListener("change", async () => {
  try { render(await api("/api/activity/daily", { non_workout_steps_only: $("nonWorkoutStepsCheck").checked })); }
  catch (err) { showToast(err.message, true); }
});
$("restDayToggle").addEventListener("change", async () => {
  try {
    render(await api("/api/activity/daily", { rest_day: $("restDayToggle").checked }));
    showToast($("restDayToggle").checked ? "Rest day enabled — enjoy recovery!" : "Active target resumed");
  } catch (err) { showToast(err.message, true); }
});

$("streakModeSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", async () => {
    try { render(await api("/api/profile", { streak_mode: b.dataset.smode })); } catch (err) { showToast(err.message, true); }
  });
});
$("freezeWeekBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/streak/freeze", { week: state.streaks.weekly.current_week }));
    showToast(state.streaks.weekly.current_week_frozen ? "❄️ Week frozen! Streak protected." : "Freeze removed.");
  } catch (err) { showToast(err.message, true); }
});
$("streakBriefBtn").addEventListener("click", async () => {
  if (!(state?.dashboard?.total_workouts > 0)) { showToast("Log at least one workout first.", true); return; }
  const btn = $("streakBriefBtn");
  btn.disabled = true; btn.textContent = "…";
  try {
    const res = await api("/api/ai/streak-brief", { language: selectedAiLang, with_audio: true });
    $("streakBriefBox").textContent = res.text;
    $("streakBriefBox").classList.add("show");
    if (res.tts) playAudioB64(res.tts);
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "🔊"; }
});

$("homeStartBtn").addEventListener("click", () => state.active_session ? switchTab("workout") : startWorkout());
$("homeShareBtn").addEventListener("click", () => openShareModal(null));
$("replayIntroBtn").addEventListener("click", () => {
  if (state?.profile) {
    $("introName").value = state.profile.nickname || "";
    $("introWeight").value = state.profile.body_weight_kg || 70;
    $("introHeight").value = state.profile.height_cm || 170;
    $("introCalTarget").value = state.profile.daily_cal_target || 450;
    updateIntroBmiPreview();
  }
  $("introModal").classList.add("open");
});
$("closeIntroBtn").addEventListener("click", async () => {
  $("introModal").classList.remove("open");
  try { render(await api("/api/profile", { intro_seen: true })); } catch (_) {}
});
$("introDoneBtn").addEventListener("click", async () => {
  const nickname = $("introName").value.trim();
  const bw = sanitizeNum($("introWeight").value, 1, 300, 70);
  const ht = sanitizeNum($("introHeight").value, 80, 260, 170);
  const cal = Math.round(sanitizeNum($("introCalTarget").value, 1, 10000, 450));
  $("introModal").classList.remove("open");
  try {
    render(await api("/api/profile", { nickname, body_weight_kg: bw, height_cm: ht, daily_cal_target: cal, intro_seen: true }));
    showToast("Profile & BMI saved!");
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Stations Management + Muscle Chip Mapping + Guide Link
// ---------------------------------------------------------------------------

function renderMuscleChips() {
  const groups = state?.muscle_groups || {};
  $("stMuscleChips").innerHTML = Object.entries(groups).map(([id, meta]) => {
    const cls = stDraftPrimary.has(id) ? "primary" : stDraftSecondary.has(id) ? "secondary" : "";
    const tag = stDraftPrimary.has(id) ? " (P)" : stDraftSecondary.has(id) ? " (S)" : "";
    return `<button type="button" class="m-chip ${cls}" data-mchip="${id}">${esc(meta.label)}${tag}</button>`;
  }).join("");
  $("stMuscleChips").querySelectorAll("[data-mchip]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.mchip;
      if (stDraftPrimary.has(id)) { stDraftPrimary.delete(id); stDraftSecondary.add(id); }
      else if (stDraftSecondary.has(id)) { stDraftSecondary.delete(id); }
      else { stDraftPrimary.add(id); }
      renderMuscleChips();
    };
  });
}

function openStationModal(station = null) {
  $("stationModalTitle").textContent = station ? "Edit Station" : "Add Station";
  $("stEditId").value = station ? station.id : "";
  $("stName").value = station ? station.name : "";
  $("stNumber").value = station ? (station.number || "") : "";
  $("stIncrement").value = station ? (station.weight_increment || 2.5) : 2.5;
  $("stMode").value = station ? station.mode : "strength";
  $("stPhoto").value = "";
  stDraftPrimary = new Set(station ? (station.primary_muscles || []) : []);
  stDraftSecondary = new Set(station ? (station.secondary_muscles || []) : []);
  renderMuscleChips();
  $("stationModal").classList.add("open");
  setTimeout(() => $("stName").focus(), 60);
}

function buildStationArtSvg(st) {
  const name = `${st.name || ""}`.toLowerCase();
  let art = "";
  let tag = st.mode === "cardio" ? "CARDIO" : "STRENGTH";
  if (/incline/.test(name)) {
    tag = "UPPER CHEST";
    art = `<path d="M56,112 L108,82 L116,96 L64,126 Z" fill="#293544"/><line x1="128" y1="42" x2="128" y2="118" stroke="#3c4d61" stroke-width="5"/><rect x="82" y="42" width="92" height="7" rx="3.5" fill="#f06449"/><rect x="74" y="28" width="12" height="35" rx="4" fill="#f5f2eb"/><rect x="170" y="28" width="12" height="35" rx="4" fill="#f5f2eb"/>`;
  } else if (/bench|chest|press/.test(name) && !/shoulder|leg/.test(name)) {
    tag = "CHEST PRESS";
    art = `<rect x="52" y="92" width="136" height="12" rx="6" fill="#293544"/><rect x="70" y="104" width="10" height="22" rx="3" fill="#3c4d61"/><rect x="160" y="104" width="10" height="22" rx="3" fill="#3c4d61"/><line x1="58" y1="54" x2="182" y2="54" stroke="#f06449" stroke-width="7" stroke-linecap="round"/><rect x="46" y="34" width="16" height="40" rx="5" fill="#f5f2eb"/><rect x="178" y="34" width="16" height="40" rx="5" fill="#f5f2eb"/><rect x="65" y="40" width="9" height="28" rx="3" fill="#f4c95d"/><rect x="166" y="40" width="9" height="28" rx="3" fill="#f4c95d"/>`;
  } else if (/lat|pulldown/.test(name)) {
    tag = "BACK · LATS";
    art = `<rect x="112" y="18" width="16" height="108" rx="4" fill="#293544"/><rect x="72" y="18" width="96" height="10" rx="5" fill="#3c4d61"/><line x1="120" y1="28" x2="120" y2="56" stroke="#6db4e8" stroke-width="2.5" stroke-dasharray="4 3"/><path d="M72,58 Q120,48 168,58" stroke="#f06449" stroke-width="7" stroke-linecap="round" fill="none"/><rect x="86" y="92" width="68" height="10" rx="5" fill="#f5f2eb" opacity="0.85"/><rect x="82" y="114" width="76" height="12" rx="5" fill="#3c4d61"/>`;
  } else if (/row|cable/.test(name)) {
    tag = "MID BACK";
    art = `<rect x="52" y="106" width="136" height="12" rx="6" fill="#293544"/><rect x="150" y="36" width="32" height="72" rx="6" fill="#3c4d61"/><rect x="156" y="46" width="20" height="8" rx="2" fill="#f4c95d"/><rect x="156" y="59" width="20" height="8" rx="2" fill="#f4c95d"/><line x1="94" y1="74" x2="152" y2="74" stroke="#6db4e8" stroke-width="2.5" stroke-dasharray="4 3"/><path d="M86,62 L98,74 L86,86" fill="none" stroke="#f06449" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><rect x="64" y="88" width="42" height="10" rx="5" fill="#f5f2eb" opacity="0.8"/>`;
  } else if (/shoulder|overhead|ohp/.test(name)) {
    tag = "SHOULDERS";
    art = `<rect x="92" y="58" width="14" height="60" rx="5" fill="#293544"/><rect x="94" y="98" width="52" height="12" rx="5" fill="#3c4d61"/><path d="M74,66 L74,40 M166,66 L166,40" stroke="#f06449" stroke-width="7" stroke-linecap="round"/><rect x="64" y="30" width="20" height="12" rx="4" fill="#f5f2eb"/><rect x="156" y="30" width="20" height="12" rx="4" fill="#f5f2eb"/><path d="M120,76 L120,46 M114,53 L120,45 L126,53" stroke="#f4c95d" stroke-width="2.5" fill="none" stroke-linecap="round"/>`;
  } else if (/leg press/.test(name)) {
    tag = "QUADS · GLUTES";
    art = `<path d="M46,118 L128,62 L138,76 L56,132 Z" fill="#293544"/><rect x="44" y="102" width="42" height="12" rx="5" fill="#3c4d61"/><path d="M132,36 L176,78 L164,90 L120,48 Z" fill="#f06449"/><circle cx="164" cy="54" r="14" fill="#f5f2eb"/><circle cx="164" cy="54" r="6" fill="#123c36"/>`;
  } else if (/squat|rack/.test(name)) {
    tag = "LEGS · POWER";
    art = `<rect x="68" y="20" width="10" height="106" rx="3" fill="#3c4d61"/><rect x="162" y="20" width="10" height="106" rx="3" fill="#3c4d61"/><rect x="68" y="20" width="104" height="8" rx="4" fill="#293544"/><line x1="42" y1="62" x2="198" y2="62" stroke="#f06449" stroke-width="7" stroke-linecap="round"/><rect x="36" y="42" width="14" height="40" rx="4" fill="#f5f2eb"/><rect x="190" y="42" width="14" height="40" rx="4" fill="#f5f2eb"/>`;
  } else if (/curl|bicep/.test(name)) {
    tag = "ARMS · BICEPS";
    art = `<rect x="52" y="64" width="136" height="10" rx="5" fill="#f06449" transform="rotate(-10 120 69)"/><rect x="46" y="46" width="18" height="46" rx="5" fill="#f5f2eb" transform="rotate(-10 55 69)"/><rect x="176" y="46" width="18" height="46" rx="5" fill="#f5f2eb" transform="rotate(-10 185 69)"/><rect x="68" y="54" width="10" height="30" rx="3" fill="#f4c95d" transform="rotate(-10 73 69)"/><rect x="162" y="54" width="10" height="30" rx="3" fill="#f4c95d" transform="rotate(-10 167 69)"/>`;
  } else if (/tricep|pushdown/.test(name)) {
    tag = "ARMS · TRICEPS";
    art = `<rect x="112" y="16" width="16" height="108" rx="4" fill="#293544"/><line x1="120" y1="24" x2="120" y2="62" stroke="#6db4e8" stroke-width="3" stroke-dasharray="4 3"/><path d="M120,62 L92,88 M120,62 L148,88" stroke="#f06449" stroke-width="8" stroke-linecap="round"/><circle cx="92" cy="88" r="6" fill="#f5f2eb"/><circle cx="148" cy="88" r="6" fill="#f5f2eb"/><path d="M120,76 L120,108 M113,100 L120,109 L127,100" stroke="#f4c95d" stroke-width="2.5" fill="none" stroke-linecap="round"/>`;
  } else if (/treadmill|bike|cycle|run|cardio|elliptical/.test(name)) {
    tag = "CARDIO";
    art = `<path d="M40,108 L170,84 L178,100 L44,124 Z" fill="#293544" stroke="#6db4e8" stroke-width="2"/><path d="M158,86 L170,34 L138,28" stroke="#3c4d61" stroke-width="7" stroke-linecap="round" fill="none"/><rect x="128" y="20" width="28" height="14" rx="4" fill="#f06449"/><circle cx="70" cy="112" r="6" fill="#f4c95d"/><circle cx="152" cy="96" r="6" fill="#f4c95d"/>`;
  } else {
    art = `<line x1="60" y1="68" x2="180" y2="68" stroke="#f06449" stroke-width="7" stroke-linecap="round"/><rect x="48" y="48" width="18" height="40" rx="5" fill="#f5f2eb"/><rect x="174" y="48" width="18" height="40" rx="5" fill="#f5f2eb"/>`;
  }
  return `<svg viewBox="0 0 240 144" style="width:100%;height:100%;display:block;background:radial-gradient(circle at 75% 20%, rgba(240,100,73,0.16), transparent 60%), linear-gradient(145deg,#17332e,#0f171b)">${art}<text x="226" y="132" text-anchor="end" fill="rgba(245,242,235,0.58)" font-size="9" font-family="Space Mono, monospace" font-weight="700" letter-spacing="1">${tag}</text></svg>`;
}

function getStationExercises(st) {
  const libItem = (state.machine_library || []).find((x) => x.station_id === st.id || (x.name || "").toLowerCase() === (st.name || "").toLowerCase());
  const libTut = libItem ? ((libItem.tutorials || {})["en-IN"] || Object.values(libItem.tutorials || {})[0]) : null;
  if (libTut && Array.isArray(libTut.possible_exercises) && libTut.possible_exercises.length) {
    return [...new Set([st.name, ...libTut.possible_exercises.map((e) => e.name).filter(Boolean)])];
  }
  const n = (st.name || "").toLowerCase();
  if (/lat|pulldown/.test(n)) return ["Lat Pulldown", "Wide-Grip Pulldown", "Close-Grip Pulldown", "Underhand Pulldown", "Straight-Arm Pulldown"];
  if (/row|cable/.test(n)) return ["Seated Cable Row", "Wide-Grip High Row", "Single-Arm Row", "Face Pull"];
  if (/leg press/.test(n)) return ["Leg Press", "High-Foot Glute Press", "Narrow-Stance Quad Press", "Leg Press Calf Raise"];
  if (/incline/.test(n)) return ["Incline Chest Press", "Incline Dumbbell Press", "Single-Arm Incline Press"];
  if (/bench|chest/.test(n)) return ["Bench Press", "Close-Grip Bench Press", "Pause Bench Press", "Chest Fly"];
  if (/shoulder|ohp/.test(n)) return ["Shoulder Press", "Neutral-Grip Press", "Arnold Press", "Lateral Raise"];
  if (/squat/.test(n)) return ["Squat", "Front Squat", "Box Squat", "Calf Raise"];
  if (/curl|bicep/.test(n)) return ["Bicep Curl", "Hammer Curl", "Preacher Curl", "Concentration Curl"];
  if (/tricep|pushdown/.test(n)) return ["Tricep Pushdown", "Rope Pushdown", "Overhead Extension", "Reverse-Grip Pushdown"];
  return [st.name];
}

function getStationPhotoUrl(st) {
  const n = `${st.name || ""}`.toLowerCase();
  if (/incline/.test(n)) return "/stations/incline.jpg";
  if (/bench|chest/.test(n)) return "/stations/bench.jpg";
  if (/lat|pulldown/.test(n)) return "/stations/latpull.jpg";
  if (/row|cable/.test(n)) return "/stations/row.jpg";
  if (/shoulder|overhead|ohp/.test(n)) return "/stations/shoulder.jpg";
  if (/leg press/.test(n)) return "/stations/legpress.jpg";
  if (/squat|rack/.test(n)) return "/stations/squat.jpg";
  if (/curl|bicep/.test(n)) return "/stations/curl.jpg";
  if (/tricep|pushdown/.test(n)) return "/stations/tricep.jpg";
  if (/treadmill|bike|cycle|run|cardio|elliptical/.test(n)) return "/stations/treadmill.jpg";
  return null;
}

function renderStations() {
  const archivedCount = state.stations.filter((st) => st.archived).length;
  if ($("showArchivedWrap")) {
    $("showArchivedWrap").style.display = archivedCount > 0 ? "inline-flex" : "none";
    if (archivedCount === 0) $("showArchivedCheck").checked = false;
  }
  const showArchived = $("showArchivedCheck").checked;
  const list = state.stations.filter((st) => showArchived || !st.archived);
  const grid = $("stationGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">No stations yet. Add your gym's machines to start logging.</div>`;
    return;
  }
  grid.innerHTML = list.map((st) => {
    const numTag = st.number ? `<span class="station-num-tag">#${esc(st.number)}</span>` : "";
    const stockUrl = getStationPhotoUrl(st);
    const media = st.photo_url
      ? `<img src="${esc(st.photo_url)}" alt="${esc(st.name)}" loading="lazy" />`
      : stockUrl
        ? `<img src="${stockUrl}" alt="${esc(st.name)}" loading="lazy" />`
        : buildStationArtSvg(st);
    const prog = (state.progressions || {})[st.id];
    const dotCls = prog?.status === "Improving" ? "Improving" : prog?.status === "Potential Plateau" ? "plateau" : prog?.status === "Recent Decline" ? "decline" : "";
    const progHtml = prog && prog.status !== "Insufficient Data"
      ? `<span class="small muted"><span class="prog-dot ${dotCls}"></span> ${esc(prog.status)}</span>` : "";
    const primaryM = (st.primary_muscles || []).slice(0, 2).map((m) => state.muscle_groups[m]?.label || m).join(", ");
    return `
      <div class="station-card ${st.archived ? "archived" : ""}">
        <div class="station-photo">${media}${numTag}</div>
        <div class="station-body">
          <div class="row-between">
            <div class="station-name">${esc(st.name)}</div>
            <span class="badge">${esc(st.mode)}</span>
          </div>
          <div class="row-between small muted">${primaryM ? `<span>${esc(primaryM)}</span>` : "<span></span>"}${progHtml}</div>
          <div class="station-actions">
            <button class="btn-sm" data-stguide="${esc(st.id)}">Guide</button>
            <button class="btn-sm" data-ststats="${esc(st.id)}">Stats</button>
            <button class="btn-sm" data-stedit="${esc(st.id)}">Edit</button>
            <button class="btn-sm btn-ghost" data-starch="${esc(st.id)}">${st.archived ? "Restore" : "Archive"}</button>
          </div>
        </div>
      </div>`;
  }).join("");

  grid.querySelectorAll("[data-ststats]").forEach((b) => {
    b.onclick = () => { selectedStatsStation = b.dataset.ststats; switchTab("insights"); setInsightsSub("station"); };
  });
  grid.querySelectorAll("[data-stguide]").forEach((b) => {
    b.onclick = () => openLibraryForStation(b.dataset.stguide);
  });
  grid.querySelectorAll("[data-stedit]").forEach((b) => {
    b.onclick = () => openStationModal(state.stations.find((x) => x.id === b.dataset.stedit));
  });
  grid.querySelectorAll("[data-starch]").forEach((b) => {
    b.onclick = async () => {
      try { render(await api("/api/stations/archive", { id: b.dataset.starch })); showToast("Station updated (history preserved)"); }
      catch (err) { showToast(err.message, true); }
    };
  });
}

$("newStationBtn").addEventListener("click", () => openStationModal());
$("quickAddStationBtn").addEventListener("click", () => openStationModal());
$("closeStationModalBtn").addEventListener("click", () => $("stationModal").classList.remove("open"));
$("showArchivedCheck").addEventListener("change", renderStations);

$("detectStationBtn").addEventListener("click", async () => {
  const rawFile = $("stPhoto").files[0];
  if (!rawFile) { showToast("Pick or snap a machine photo first.", true); $("stPhoto").click(); return; }
  const btn = $("detectStationBtn");
  btn.disabled = true; btn.textContent = "Scanning...";
  try {
    const file = await compressImageFile(rawFile, 1080, 0.8);
    const fd = new FormData();
    fd.append("photo", file);
    const res = await fetch("/api/ai/identify-machine", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Detection failed");
    if (data.name) $("stName").value = data.name;
    if (data.number) $("stNumber").value = data.number;
    if (data.mode) $("stMode").value = data.mode;
    showToast(`Detected: ${data.name || "Equipment"} (${data.confidence} confidence)`);
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "✨ Auto-Detect"; }
});

$("stationForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const editId = $("stEditId").value;
  const fd = new FormData();
  if (editId) fd.append("id", editId);
  fd.append("name", $("stName").value.trim());
  fd.append("number", $("stNumber").value.trim());
  fd.append("weight_increment", $("stIncrement").value || "2.5");
  fd.append("mode", $("stMode").value);
  fd.append("primary_muscles", [...stDraftPrimary].join(","));
  fd.append("secondary_muscles", [...stDraftSecondary].join(","));
  const file = $("stPhoto").files[0];
  if (file) fd.append("photo", await compressImageFile(file));

  const btn = $("stSubmitBtn");
  btn.disabled = true;
  try {
    const res = await fetch(editId ? "/api/stations/update" : "/api/stations/create", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not save station");
    $("stationModal").classList.remove("open");
    render(data);
    showToast(editId ? "Station updated" : "Station added!");
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; }
});

// ---------------------------------------------------------------------------
// Live Workout, Repeat Previous Set, Voice Confirm Preview & Progression Cards
// ---------------------------------------------------------------------------

async function startWorkout() {
  try { render(await api("/api/sessions/start", {})); switchTab("workout"); showToast("Workout started!"); }
  catch (err) { showToast(err.message, true); }
}

function getClientSessionSec(sess) {
  if (!sess || !sess.is_active) return sess ? (sess.duration_sec || 0) : 0;
  const startMs = new Date(sess.started_at).getTime();
  if (!startMs) return sess.duration_sec || 0;
  const pausedMs = (sess.paused_sec || 0) * 1000;
  const refMs = sess.is_paused && sess.paused_at ? new Date(sess.paused_at).getTime() : Date.now();
  return Math.max(0, Math.floor((refMs - startMs - pausedMs) / 1000));
}

function startLiveTimers() {
  clearInterval(timerInterval);
  const tick = () => {
    const sess = state && state.active_session;
    const pill = $("activePill");
    if (!sess) { pill.classList.remove("show"); return; }
    pill.classList.add("show");
    pill.classList.toggle("paused", Boolean(sess.is_paused));
    const sec = getClientSessionSec(sess);
    $("activePillTitle").textContent = sess.is_paused ? "Workout Paused" : "Workout in Progress";
    $("activePillMeta").textContent = `${fmtDur(sec)} · ${sess.total_sets} sets · ${fmtNum(sess.total_points)} pts`;
    $("sessionTimer").textContent = fmtDur(sec);
    $("sessionTimerLabel").textContent = sess.is_paused ? "Session Timer (Paused)" : "Session Timer";
    if (restCountdownEndMs && restCountdownEndMs > Date.now()) {
      const rem = Math.ceil((restCountdownEndMs - Date.now()) / 1000);
      $("restTimer").textContent = fmtDur(rem);
      if ($("restTimerLabel")) $("restTimerLabel").textContent = "Rest Countdown";
      if ($("stopRestBtn")) $("stopRestBtn").style.display = "inline-flex";
    } else {
      if (restCountdownEndMs && restCountdownEndMs <= Date.now()) {
        restCountdownEndMs = null;
        if ($("stopRestBtn")) $("stopRestBtn").style.display = "none";
        if (typeof speakAgent === "function") speakAgent("Rest complete. Ready for your next set.");
        showToast("Rest timer complete!");
      }
      if ($("restTimerLabel")) $("restTimerLabel").textContent = "Rest";
      if (sess.last_logged_at) {
        $("restTimer").textContent = fmtDur(Math.max(0, Math.floor((Date.now() - new Date(sess.last_logged_at).getTime()) / 1000)));
      } else {
        $("restTimer").textContent = "—";
      }
    }
  };
  tick();
  timerInterval = setInterval(tick, 1000);
}

function renderProgressionCardHtml(prog, includeExplainBtn = false) {
  if (!prog) return "";
  const statusCls = prog.status === "Improving" ? "Improving" : prog.status === "Potential Plateau" ? "plateau" : prog.status === "Recent Decline" ? "decline" : "";
  const badgeCls = prog.status === "Improving" ? "lime" : prog.status === "Potential Plateau" ? "flame" : prog.status === "Recent Decline" ? "danger" : "";
  return `
    <div class="prog-card ${statusCls}">
      <div class="row-between">
        <span class="badge ${badgeCls}">${esc(prog.status)}</span>
        <span class="mono small muted">${prog.trend_pct !== null && prog.trend_pct !== undefined ? `${prog.trend_pct > 0 ? "+" : ""}${prog.trend_pct}%` : ""}</span>
      </div>
      <div style="margin-top:5px"><strong>Next:</strong> ${esc(prog.suggested_target)}</div>
      <div class="muted small">${esc(prog.reason)}</div>
      ${includeExplainBtn && state.ai?.ready ? `<button type="button" class="btn-ghost btn-sm explain-prog-btn" data-epsid="${esc(prog.station_id)}" style="margin-top:6px;padding-left:0">✨ Explain in Hindi / Hinglish</button>` : ""}
    </div>`;
}

function renderWorkout() {
  const sess = state.active_session;
  $("workoutIdleState").style.display = sess ? "none" : "block";
  $("workoutActiveState").style.display = sess ? "block" : "none";
  if ($("workoutAiBar")) $("workoutAiBar").style.display = sess ? "flex" : "none";
  $("repeatPrevSetBtn").style.display = sess && sess.entries && sess.entries.length ? "inline-flex" : "none";
  if (!sess) return;

  $("pauseResumeBtn").textContent = sess.is_paused ? "Resume" : "Pause";
  $("livePoints").textContent = `${fmtNum(sess.total_volume || 0, 0)} kg`;
  $("liveSplit").textContent = `${fmtNum(sess.strength_points, 0)} / ${fmtNum(sess.cardio_points, 0)}`;
  $("liveStations").textContent = sess.exercise_count;
  $("liveSets").textContent = sess.total_sets;
  $("liveEntryCount").textContent = `${sess.entry_count} ${sess.entry_count === 1 ? "entry" : "entries"}`;

  const stations = state.stations.filter((st) => !st.archived);
  const loggers = $("stationLoggers");
  if (!stations.length) {
    loggers.innerHTML = `<div class="empty">No gym stations yet.<div style="margin-top:10px"><button type="button" class="btn-primary btn-sm" id="emptyAddStationBtn">+ Add Station</button></div></div>`;
    $("emptyAddStationBtn").onclick = () => openStationModal();
  } else {
    loggers.innerHTML = stations.map((st) => {
      const label = st.number ? `#${esc(st.number)} ${esc(st.name)}` : esc(st.name);
      const prog = (state.progressions || {})[st.id];
      const progHtml = prog && prog.status !== "Insufficient Data" ? renderProgressionCardHtml(prog, false) : "";
      if (st.mode === "cardio") {
        return `
          <div class="logger-card" data-logst="${esc(st.id)}">
            <div class="logger-top"><div style="font-weight:700">${label}</div><span class="badge ice">Cardio</span></div>
            <div class="logger-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
              <div><label class="field-label">Min</label><input class="in-dur" type="number" min="1" value="20" /></div>
              <div><label class="field-label">Add kg</label><input class="in-add" type="number" min="0" step="0.5" value="0" /></div>
              <div><label class="field-label">Calories</label><input class="in-cal" type="number" min="0" step="5" value="150" /></div>
            </div>
            ${progHtml}
            <button class="btn-primary btn-block btn-sm" style="margin-top:10px" data-logbtn="${esc(st.id)}">Log Cardio</button>
          </div>`;
      }
      const defaultWt = prog?.latest?.max_weight || 20;
      const inc = Number(st.weight_increment) || 2.5;
      const exOpts = getStationExercises(st);
      const exSelectHtml = exOpts.map((ex) => `<option value="${esc(ex)}">${esc(ex)}</option>`).join("") + `<option value="__custom__">+ Custom exercise…</option>`;
      return `
        <div class="logger-card" data-logst="${esc(st.id)}">
          <div class="logger-top"><div style="font-weight:700">${label}</div><span class="badge lime">Strength</span></div>
          <div style="margin-bottom:8px">
            <label class="field-label" style="margin-bottom:3px">Exercise on this machine</label>
            <select class="in-ex" style="min-height:36px;padding:4px 9px;font-size:12.5px">${exSelectHtml}</select>
            <input class="in-ex-custom" placeholder="Type custom exercise name…" style="display:none;margin-top:5px;min-height:36px;padding:4px 9px;font-size:12.5px" />
          </div>
          <div class="logger-grid" style="grid-template-columns:repeat(5,minmax(0,1fr))">
            <div><label class="field-label">Sets</label><input class="in-sets" type="number" min="1" value="3" /></div>
            <div><label class="field-label">Reps</label><input class="in-reps" type="number" min="1" value="10" /></div>
            <div><label class="field-label">Wt kg</label><input class="in-wt" type="number" min="0" step="0.25" value="${defaultWt}" /></div>
            <div><label class="field-label">Add kg</label><input class="in-add" type="number" min="0" step="0.25" value="0" /></div>
            <div><label class="field-label">RPE</label><input class="in-rpe" type="number" min="1" max="10" step="0.5" placeholder="opt" /></div>
          </div>
          <div class="row-between" style="margin-top:8px;gap:6px">
            <div class="row" style="gap:5px">
              <span class="mono small muted">Inc</span>
              <input class="in-inc" data-incst="${esc(st.id)}" type="number" min="0.25" max="50" step="0.25" value="${inc}" style="width:68px;min-height:32px;padding:3px 7px;font-size:12px" title="Weight increment (kg) for this machine" />
              <span class="mono small muted">kg</span>
            </div>
            <div class="row" style="gap:5px">
              <button type="button" class="btn-sm" data-stepwt="-1" data-stepsid="${esc(st.id)}" style="min-height:32px;padding:2px 11px;font-size:13px" title="Decrease weight by increment">−${inc}</button>
              <button type="button" class="btn-sm" data-stepwt="1" data-stepsid="${esc(st.id)}" style="min-height:32px;padding:2px 11px;font-size:13px" title="Increase weight by increment">+${inc}</button>
            </div>
          </div>
          ${progHtml}
          <button class="btn-primary btn-block btn-sm" style="margin-top:10px" data-logbtn="${esc(st.id)}">Log Sets</button>
        </div>`;
    }).join("");

    // Inline weight increment editor & ± quick-step buttons
    loggers.querySelectorAll("[data-incst]").forEach((inp) => {
      inp.addEventListener("change", async () => {
        const sid = inp.dataset.incst;
        const val = Math.max(0.25, Math.min(50, Number(inp.value) || 2.5));
        inp.value = val;
        const card = inp.closest(".logger-card");
        if (card) {
          const decBtn = card.querySelector('[data-stepwt="-1"]');
          const incBtn = card.querySelector('[data-stepwt="1"]');
          if (decBtn) decBtn.textContent = `−${val}`;
          if (incBtn) incBtn.textContent = `+${val}`;
        }
        try {
          await api("/api/stations/update", { id: sid, weight_increment: val });
          const stObj = state.stations.find((x) => x.id === sid);
          if (stObj) stObj.weight_increment = val;
          showToast(`Increment saved: ${val} kg`);
        } catch (err) { showToast(err.message, true); }
      });
    });
    loggers.querySelectorAll("[data-stepwt]").forEach((btn) => {
      btn.onclick = () => {
        const card = btn.closest(".logger-card");
        if (!card) return;
        const wtIn = card.querySelector(".in-wt");
        const incIn = card.querySelector(".in-inc");
        const step = Number(incIn?.value) || 2.5;
        const dir = Number(btn.dataset.stepwt) || 1;
        const cur = Number(wtIn?.value) || 0;
        if (wtIn) wtIn.value = Math.max(0, Math.round((cur + dir * step) * 100) / 100);
      };
    });

    loggers.querySelectorAll(".in-ex").forEach((sel) => {
      sel.addEventListener("change", () => {
        const cust = sel.closest(".logger-card")?.querySelector(".in-ex-custom");
        if (cust) {
          cust.style.display = sel.value === "__custom__" ? "block" : "none";
          if (sel.value === "__custom__") cust.focus();
        }
      });
    });

    loggers.querySelectorAll("[data-logbtn]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = btn.dataset.logbtn;
        const st = state.stations.find((x) => x.id === sid);
        const card = btn.closest(".logger-card");
        const body = { station_id: sid };
        if (st.mode === "cardio") {
          const durRaw = card.querySelector(".in-dur").value.trim();
          const addRaw = card.querySelector(".in-add").value.trim();
          const calRaw = card.querySelector(".in-cal").value.trim();
          const dur = Number(durRaw);
          const add = addRaw === "" ? 0 : Number(addRaw);
          const cal = calRaw === "" ? 0 : Number(calRaw);
          if (durRaw === "" || !Number.isFinite(dur) || dur < 1 || dur > 600) {
            showToast("Duration must be between 1 and 600 minutes.", true); return;
          }
          if (!Number.isFinite(cal) || cal < 0 || cal > 10000) {
            showToast("Calories must be between 0 and 10,000.", true); return;
          }
          if (!Number.isFinite(add) || add < 0 || add > 500) {
            showToast("Additional weight must be between 0 and 500 kg.", true); return;
          }
          body.duration_min = dur;
          body.additional_weight = add;
          body.calories = cal;
        } else {
          const exSel = card.querySelector(".in-ex");
          const exCust = card.querySelector(".in-ex-custom");
          const exName = exSel?.value === "__custom__" ? (exCust?.value.trim() || st.name) : (exSel?.value || st.name);
          const setsRaw = card.querySelector(".in-sets").value.trim();
          const repsRaw = card.querySelector(".in-reps").value.trim();
          const wtRaw = card.querySelector(".in-wt").value.trim();
          const addRaw = card.querySelector(".in-add").value.trim();
          const rpeRaw = card.querySelector(".in-rpe").value.trim();
          const sets = Number(setsRaw);
          const reps = Number(repsRaw);
          const wt = Number(wtRaw);
          const add = addRaw === "" ? 0 : Number(addRaw);
          if (setsRaw === "" || !Number.isInteger(sets) || sets < 1 || sets > 50) {
            showToast("Sets must be a whole number between 1 and 50.", true); return;
          }
          if (repsRaw === "" || !Number.isInteger(reps) || reps < 1 || reps > 200) {
            showToast("Reps must be a whole number between 1 and 200.", true); return;
          }
          if (wtRaw === "" || !Number.isFinite(wt) || wt < 0 || wt > 1000) {
            showToast("Weight must be between 0 and 1,000 kg.", true); return;
          }
          if (!Number.isFinite(add) || add < 0 || add > 500) {
            showToast("Additional weight must be between 0 and 500 kg.", true); return;
          }
          body.exercise_name = exName;
          body.sets = sets;
          body.reps = reps;
          body.weight = wt;
          body.additional_weight = add;
          if (rpeRaw !== "") {
            const rpe = Number(rpeRaw);
            if (!Number.isFinite(rpe) || rpe < 1 || rpe > 10) {
              showToast("RPE must be between 1 and 10.", true); return;
            }
            body.rpe = rpe;
          }
        }
        btn.disabled = true;
        try {
          const res = await api("/api/sessions/entry", body);
          render(res);
          const e = res.logged_entry;
          showToast(e.mode === "cardio"
            ? `Logged ${e.station_name} (+${e.points} pts)`
            : `Logged ${e.sets} ${e.sets === 1 ? "set" : "sets"} × ${e.reps} reps ${e.station_name} @ ${e.weight} kg · 1RM ${e.e1rm} kg`);
        } catch (err) { showToast(err.message, true); btn.disabled = false; }
      };
    });
  }

  const list = $("liveEntries");
  if (!sess.entries.length) {
    list.innerHTML = `<div class="empty">No exercises logged yet in this session.</div>`;
  } else {
    list.innerHTML = [...sess.entries].reverse().map((e) => {
      const stLabel = e.station_number ? `#${esc(e.station_number)} ${esc(e.station_name)}` : esc(e.station_name);
      const label = e.exercise_name && e.exercise_name.toLowerCase() !== (e.station_name || "").toLowerCase()
        ? `${esc(e.exercise_name)} <span class="muted small">· ${stLabel}</span>`
        : stLabel;
      const rpeTxt = e.rpe ? ` · RPE ${e.rpe}` : "";
      const detail = e.mode === "cardio"
        ? `${e.duration_min} min · ${e.calories} cal · ${fmtNum(e.points)} pts`
        : `${e.sets}×${e.reps} @ ${e.weight} kg${e.additional_weight ? ` (+${e.additional_weight})` : ""}${rpeTxt} · 1RM ${fmtNum(e.e1rm)} · ${fmtNum(e.points)} pts`;
      return `
        <div class="entry-row" data-erow="${esc(e.id)}" style="flex-direction:column;align-items:stretch;gap:8px">
          <div class="row-between">
            <div><div class="entry-title">${label}</div><div class="entry-meta ${e.mode === "cardio" ? "cardio" : ""}">${detail}</div></div>
            <div class="row" style="gap:2px">
              <button type="button" class="btn-ghost btn-sm" data-eedit="${esc(e.id)}" title="Edit this set">✎</button>
              <button type="button" class="btn-ghost btn-sm" data-edel="${esc(e.id)}" style="color:#ff8e99" title="Delete this set">×</button>
            </div>
          </div>
          <div class="eedit-form" data-eform="${esc(e.id)}" style="display:none;gap:6px;flex-wrap:wrap;align-items:center;padding-top:6px;border-top:1px solid var(--border-soft)">
            ${e.mode === "cardio"
              ? `<input class="ee-dur" type="number" min="1" value="${e.duration_min || 10}" style="width:76px;min-height:34px;padding:4px 8px;font-size:12px" placeholder="Min" />
                 <input class="ee-cal" type="number" min="0" value="${e.calories || 0}" style="width:82px;min-height:34px;padding:4px 8px;font-size:12px" placeholder="Cal" />`
              : `<input class="ee-sets" type="number" min="1" value="${e.sets || 1}" style="width:60px;min-height:34px;padding:4px 7px;font-size:12px" title="Sets" />
                 <span class="muted small">×</span>
                 <input class="ee-reps" type="number" min="1" value="${e.reps || 1}" style="width:62px;min-height:34px;padding:4px 7px;font-size:12px" title="Reps" />
                 <span class="muted small">@</span>
                 <input class="ee-wt" type="number" min="0" step="0.25" value="${e.weight || 0}" style="width:74px;min-height:34px;padding:4px 7px;font-size:12px" title="Weight (kg)" />
                 <input class="ee-rpe" type="number" min="1" max="10" step="0.5" value="${e.rpe ?? ""}" placeholder="RPE" style="width:62px;min-height:34px;padding:4px 7px;font-size:12px" title="RPE" />`}
            <button type="button" class="btn-primary btn-sm" data-esave="${esc(e.id)}" style="min-height:34px;padding:4px 12px">Save</button>
            <button type="button" class="btn-ghost btn-sm" data-ecancel="${esc(e.id)}" style="min-height:34px;padding:4px 10px">Cancel</button>
          </div>
        </div>`;
    }).join("");
    list.querySelectorAll("[data-eedit]").forEach((btn) => {
      btn.onclick = () => {
        const f = list.querySelector(`[data-eform="${CSS.escape(btn.dataset.eedit)}"]`);
        if (f) f.style.display = f.style.display === "none" ? "flex" : "none";
      };
    });
    list.querySelectorAll("[data-ecancel]").forEach((btn) => {
      btn.onclick = () => {
        const f = list.querySelector(`[data-eform="${CSS.escape(btn.dataset.ecancel)}"]`);
        if (f) f.style.display = "none";
      };
    });
    list.querySelectorAll("[data-esave]").forEach((btn) => {
      btn.onclick = async () => {
        const eid = btn.dataset.esave;
        const entry = sess.entries.find((x) => x.id === eid);
        const f = list.querySelector(`[data-eform="${CSS.escape(eid)}"]`);
        if (!entry || !f) return;
        const patch = { session_id: sess.id, entry_id: eid };
        if (entry.mode === "cardio") {
          patch.duration_min = Math.max(1, Number(f.querySelector(".ee-dur").value) || 1);
          patch.calories = Math.max(0, Number(f.querySelector(".ee-cal").value) || 0);
        } else {
          patch.sets = Math.max(1, Math.round(Number(f.querySelector(".ee-sets").value) || 1));
          patch.reps = Math.max(1, Math.round(Number(f.querySelector(".ee-reps").value) || 1));
          patch.weight = Math.max(0, Number(f.querySelector(".ee-wt").value) || 0);
          const rv = f.querySelector(".ee-rpe").value;
          patch.rpe = rv === "" ? null : Math.max(1, Math.min(10, Number(rv)));
        }
        btn.disabled = true;
        try {
          render(await api("/api/sessions/entry/update", patch));
          showToast("Set updated!");
        } catch (err) { showToast(err.message, true); btn.disabled = false; }
      };
    });
    list.querySelectorAll("[data-edel]").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm("Delete this logged set?")) return;
        try { render(await api("/api/sessions/entry/delete", { session_id: sess.id, entry_id: btn.dataset.edel })); showToast("Set deleted"); }
        catch (err) { showToast(err.message, true); }
      };
    });
  }
}

$("workoutStartBtn").addEventListener("click", startWorkout);
$("repeatPrevSetBtn").addEventListener("click", async () => {
  try {
    const res = await api("/api/sessions/repeat-last", {});
    render(res);
    showToast(`Repeated: ${res.logged_entry.station_name}`);
  } catch (err) { showToast(err.message, true); }
});
$("pauseResumeBtn").addEventListener("click", async () => {
  try { render(await api(state.active_session.is_paused ? "/api/sessions/resume" : "/api/sessions/pause", {})); }
  catch (err) { showToast(err.message, true); }
});
$("endWorkoutBtn").addEventListener("click", async () => {
  if (!(state?.active_session?.entries?.length)) {
    if (confirm("No exercises logged yet in this session. Discard this timer?")) {
      try { render(await api("/api/sessions/discard", {})); showToast("Empty workout discarded"); }
      catch (err) { showToast(err.message, true); }
    }
    return;
  }
  try {
    const res = await api("/api/sessions/end", {});
    render(res);
    showSummaryModal(res.summary);
    showToast("Workout completed!");
  } catch (err) { showToast(err.message, true); }
});
$("discardWorkoutBtn").addEventListener("click", async () => {
  if (!confirm("Discard this active workout?")) return;
  try { render(await api("/api/sessions/discard", {})); showToast("Discarded"); }
  catch (err) { showToast(err.message, true); }
});

// Feature 1: Parse Voice/Text -> ALWAYS show Confirm/Edit/Cancel preview!
function openVoiceConfirmModal(transcript, parsed) {
  $("vcTranscript").textContent = `"${transcript}"`;
  const warn = $("vcAmbiguityWarn");
  if (parsed.ambiguous) {
    warn.textContent = `⚠️ Review needed: ${parsed.ambiguity_reason || "Some details look uncertain."}`;
    warn.style.display = "block";
  } else {
    warn.style.display = "none";
  }

  const sel = $("vcStation");
  const fillVcStations = (selectedId) => {
    sel.innerHTML = `<option value="">-- Select Station --</option>` + state.stations.map((s) =>
      `<option value="${esc(s.id)}" ${s.id === selectedId ? "selected" : ""}>${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)} (${s.mode})</option>`
    ).join("") + `<option value="__new__">+ Create new station…</option>`;
  };
  fillVcStations(parsed.station_id);

  const newRow = $("vcNewStationRow");
  const newName = $("vcNewStName");
  const newMode = $("vcNewStMode");
  const suggestedName = (parsed.station_label || "").trim();
  newName.value = (!parsed.station_id && suggestedName) ? suggestedName : "";
  newMode.value = parsed.mode === "cardio" ? "cardio" : "strength";
  // Auto-open quick-create box if no station exists or voice mentioned a missing station
  newRow.style.display = (!state.stations.length || !parsed.station_id) ? "block" : "none";

  $("vcToggleNewStBtn").onclick = () => {
    const show = newRow.style.display === "none";
    newRow.style.display = show ? "block" : "none";
    if (show) {
      if (!newName.value && suggestedName) newName.value = suggestedName;
      newName.focus();
    }
  };

  $("vcCreateStBtn").onclick = async () => {
    const nm = newName.value.trim();
    if (!nm) { showToast("Enter a station name first.", true); newName.focus(); return; }
    const btn = $("vcCreateStBtn");
    btn.disabled = true; btn.textContent = "Adding…";
    try {
      const fd = new FormData();
      fd.append("name", nm);
      fd.append("mode", newMode.value || "strength");
      fd.append("weight_increment", newMode.value === "cardio" ? "1" : "2.5");
      const res = await fetch("/api/stations/create", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create station");
      render(data);
      const created = data.created_station || data.stations[data.stations.length - 1];
      fillVcStations(created.id);
      sel.value = created.id;
      newRow.style.display = "none";
      syncMode();
      showToast(`Created "${created.name}" & selected!`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false; btn.textContent = "Create";
    }
  };

  const syncMode = () => {
    if (sel.value === "__new__") {
      newRow.style.display = "block";
      sel.value = "";
      if (!newName.value && suggestedName) newName.value = suggestedName;
      newName.focus();
      return;
    }
    const st = state.stations.find((x) => x.id === sel.value);
    const isCardio = st ? st.mode === "cardio" : parsed.mode === "cardio";
    $("vcStrengthFields").style.display = isCardio ? "none" : "grid";
    $("vcCardioFields").style.display = isCardio ? "grid" : "none";
  };
  sel.onchange = syncMode;
  $("vcSets").value = parsed.sets || 1;
  $("vcReps").value = parsed.reps || 10;
  $("vcWeight").value = parsed.weight ?? "";
  $("vcRpe").value = parsed.rpe ?? "";
  $("vcDur").value = parsed.duration_min ?? 20;
  $("vcAdd").value = parsed.additional_weight ?? 0;
  $("vcCal").value = parsed.calories ?? 150;
  syncMode();
  $("voiceConfirmModal").classList.add("open");
}

async function runVoiceParse() {
  if (!state?.active_session) { showToast("Start a workout first before voice logging.", true); return; }
  const input = $("quickLogInput");
  const text = input.value.trim();
  if (!text) return;
  if (activeAiAbort) activeAiAbort.abort();
  activeAiAbort = new AbortController();
  const btn = $("quickLogSendBtn");
  btn.disabled = true; btn.textContent = "Parsing...";
  try {
    const res = await api("/api/ai/voice-parse", { text }, { signal: activeAiAbort.signal });
    openVoiceConfirmModal(res.transcript, res.parsed);
  } catch (err) {
    if (err.name !== "AbortError") showToast(err.message, true);
  } finally {
    btn.disabled = false; btn.textContent = "Parse";
    activeAiAbort = null;
  }
}

$("quickLogSendBtn").addEventListener("click", runVoiceParse);
$("quickLogInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); runVoiceParse(); } });
$("quickLogMicBtn").addEventListener("click", () => {
  if (!state?.active_session) { showToast("Start a workout first before voice logging.", true); return; }
  recordVoiceInto($("quickLogMicBtn"), (transcript) => {
    $("quickLogInput").value = transcript;
    runVoiceParse();
  });
});

$("vcCancelTop").addEventListener("click", () => $("voiceConfirmModal").classList.remove("open"));
$("vcCancelBtn").addEventListener("click", () => $("voiceConfirmModal").classList.remove("open"));
$("vcConfirmBtn").addEventListener("click", async () => {
  const sid = $("vcStation").value;
  if (!sid) { showToast("Please select a station before confirming.", true); return; }
  const st = state.stations.find((x) => x.id === sid);
  // Ensure active workout exists
  if (!state.active_session) {
    render(await api("/api/sessions/start", {}));
  }
  const body = { station_id: sid };
  if (st && st.mode === "cardio") {
    body.duration_min = Number($("vcDur").value) || 0;
    body.additional_weight = Number($("vcAdd").value) || 0;
    body.calories = Number($("vcCal").value) || 0;
  } else {
    body.sets = Number($("vcSets").value) || 1;
    body.reps = Number($("vcReps").value) || 1;
    body.weight = Number($("vcWeight").value) || 0;
    if ($("vcRpe").value) body.rpe = Number($("vcRpe").value);
  }
  try {
    render(await api("/api/sessions/entry", body));
    $("voiceConfirmModal").classList.remove("open");
    $("quickLogInput").value = "";
    switchTab("workout");
    showToast(`Logged to ${st.name}`);
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Post-Workout Summary Modal (with Daily Calorie Estimate + AI Recap)
// ---------------------------------------------------------------------------

function showSummaryModal(summary) {
  lastSummary = summary;
  lastSummaryRecap = "";
  $("summaryAiBox").classList.remove("show");
  $("summaryAiBox").textContent = "";
  const cal = state.daily_calories;
  const rows = (summary.entries || []).map((e) => {
    const label = e.station_number ? `#${esc(e.station_number)} ${esc(e.station_name)}` : esc(e.station_name);
    const meta = e.mode === "cardio"
      ? `${e.duration_min} min · ${e.calories} cal · ${fmtNum(e.points)} pts`
      : `${e.sets}×${e.reps} @ ${e.weight} kg${e.rpe ? ` · RPE ${e.rpe}` : ""} · 1RM ${fmtNum(e.e1rm)} kg · ${fmtNum(e.points)} pts`;
    return `<div class="entry-row"><div><div class="entry-title">${label}</div><div class="entry-meta ${e.mode === "cardio" ? "cardio" : ""}">${meta}</div></div></div>`;
  }).join("");

  const calChip = cal && summary.date === cal.date
    ? `<div class="stat-tile" style="margin-bottom:12px"><div class="stat-label">Today's Active Burn (Est.)</div><div class="row-between"><strong>${fmtNum(cal.total_burned_kcal, 0)} / ${fmtNum(cal.target_kcal, 0)} kcal (${cal.completion_pct}%)</strong><span class="small muted">${cal.rest_day ? "Rest day" : `${fmtNum(cal.remaining_kcal, 0)} kcal left`}</span></div></div>`
    : "";

  $("summaryContent").innerHTML = `
    <div class="grid-2" style="margin-bottom:12px">
      <div class="stat-tile"><div class="stat-label">Total Points</div><div class="stat-value lime">${fmtNum(summary.total_points)}</div></div>
      <div class="stat-tile"><div class="stat-label">Duration</div><div class="stat-value">${fmtShortDur(summary.duration_sec)}</div></div>
      <div class="stat-tile"><div class="stat-label">Exercises</div><div class="stat-value">${summary.exercise_count}</div></div>
      <div class="stat-tile"><div class="stat-label">Total Sets</div><div class="stat-value">${summary.total_sets}</div></div>
    </div>
    ${calChip}
    <div class="small muted mono row-between"><span>Strength: ${fmtNum(summary.strength_points)} (${summary.strength_pct}%)</span><span>Cardio: ${fmtNum(summary.cardio_points)} (${summary.cardio_pct}%)</span></div>
    <div class="breakdown-bar" style="margin-bottom:14px"><div class="bd-strength" style="width:${summary.strength_pct}%"></div><div class="bd-cardio" style="width:${summary.cardio_pct}%"></div></div>
    <div class="entry-list" style="max-height:240px;overflow-y:auto">${rows}</div>`;
  $("summaryModal").classList.add("open");
}

$("summaryAiRecapBtn").addEventListener("click", async () => {
  if (!lastSummary) return;
  const btn = $("summaryAiRecapBtn");
  btn.disabled = true; btn.textContent = "Thinking...";
  try {
    const res = await api("/api/ai/session-recap", { session_id: lastSummary.id, language: selectedAiLang, with_audio: false });
    lastSummaryRecap = res.text;
    $("summaryAiBox").textContent = res.text;
    $("summaryAiBox").classList.add("show");
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "✨ AI Recap"; }
});
$("summaryAiListenBtn").addEventListener("click", async () => {
  if (!lastSummaryRecap && lastSummary) {
    try {
      const res = await api("/api/ai/session-recap", { session_id: lastSummary.id, language: selectedAiLang, with_audio: true });
      lastSummaryRecap = res.text;
      $("summaryAiBox").textContent = res.text;
      $("summaryAiBox").classList.add("show");
      if (res.tts) playAudioB64(res.tts);
    } catch (err) { showToast(err.message, true); }
    return;
  }
  speakText(lastSummaryRecap, selectedAiLang, $("summaryAiListenBtn"));
});
$("summaryAiTranslateBtn").addEventListener("click", async () => {
  if (!lastSummaryRecap) { showToast("Generate an AI Recap first.", true); return; }
  try {
    const res = await api("/api/ai/translate", { text: lastSummaryRecap, target_language: selectedAiLang });
    lastSummaryRecap = res.translated_text;
    $("summaryAiBox").textContent = res.translated_text;
    $("summaryAiBox").classList.add("show");
  } catch (err) { showToast(err.message, true); }
});
$("closeSummaryModalBtn").addEventListener("click", () => $("summaryModal").classList.remove("open"));
$("summaryDoneBtn").addEventListener("click", () => { $("summaryModal").classList.remove("open"); switchTab("home"); });
$("summaryShareBtn").addEventListener("click", () => { $("summaryModal").classList.remove("open"); openShareModal(lastSummary); });

// ---------------------------------------------------------------------------
// Retroactive Workout Logger
// ---------------------------------------------------------------------------

function addRetroRow() {
  const stations = state.stations;
  if (!stations.length) return;
  const wrap = document.createElement("div");
  wrap.className = "logger-card"; wrap.style.marginBottom = "0";
  const opts = stations.map((s) => `<option value="${esc(s.id)}">${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)} (${s.mode})</option>`).join("");
  wrap.innerHTML = `<div class="row-between" style="margin-bottom:8px"><select class="r-st" style="flex:1">${opts}</select><button type="button" class="btn-ghost btn-sm r-del" style="color:#ff8e99">×</button></div><div class="r-fields"></div>`;
  const renderFields = () => {
    const st = stations.find((x) => x.id === wrap.querySelector(".r-st").value);
    wrap.querySelector(".r-fields").innerHTML = st && st.mode === "cardio"
      ? `<div class="grid-3"><div><label class="field-label">Min</label><input class="r-dur" type="number" value="25" min="1"/></div><div><label class="field-label">Add kg</label><input class="r-add" type="number" value="0" min="0" step="0.5"/></div><div><label class="field-label">Cal</label><input class="r-cal" type="number" value="200" min="0"/></div></div>`
      : `<div class="grid-4"><div><label class="field-label">Sets</label><input class="r-sets" type="number" value="3" min="1"/></div><div><label class="field-label">Reps</label><input class="r-reps" type="number" value="10" min="1"/></div><div><label class="field-label">Wt kg</label><input class="r-wt" type="number" value="40" min="0" step="0.5"/></div><div><label class="field-label">RPE</label><input class="r-rpe" type="number" min="1" max="10" step="0.5" placeholder="opt"/></div></div>`;
  };
  wrap.querySelector(".r-st").onchange = renderFields;
  wrap.querySelector(".r-del").onclick = () => wrap.remove();
  renderFields();
  $("retroRows").appendChild(wrap);
}

function openRetroModal() {
  if (!state.stations.length) { showToast("Add at least one station first!", true); switchTab("stations"); openStationModal(); return; }
  const todayStr = new Date().toISOString().slice(0, 10);
  $("retroDate").max = todayStr;
  $("retroDate").value = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  $("retroDuration").value = 45; $("retroNote").value = ""; $("retroRows").innerHTML = "";
  addRetroRow(); $("retroModal").classList.add("open");
}

$("logMissedBtn").addEventListener("click", openRetroModal);
$("workoutRetroBtn").addEventListener("click", openRetroModal);
$("openRetroFromHomeBtn").addEventListener("click", openRetroModal);
$("closeRetroModalBtn").addEventListener("click", () => $("retroModal").classList.remove("open"));
$("retroAddRowBtn").addEventListener("click", addRetroRow);
if ($("retroAddStationBtn")) {
  $("retroAddStationBtn").addEventListener("click", () => {
    $("retroModal").classList.remove("open");
    openStationModal();
  });
}

$("retroForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const rDate = $("retroDate").value;
  const todayStr = new Date().toISOString().slice(0, 10);
  if (!rDate || rDate > todayStr) {
    showToast("Workout date cannot be in the future.", true);
    return;
  }
  const entries = [];
  $("retroRows").querySelectorAll(".logger-card").forEach((row) => {
    const sid = row.querySelector(".r-st").value;
    const st = state.stations.find((x) => x.id === sid);
    if (!st) return;
    if (st.mode === "cardio") entries.push({ station_id: sid, duration_min: Number(row.querySelector(".r-dur").value) || 0, additional_weight: Number(row.querySelector(".r-add").value) || 0, calories: Number(row.querySelector(".r-cal").value) || 0 });
    else entries.push({ station_id: sid, sets: Number(row.querySelector(".r-sets").value) || 1, reps: Number(row.querySelector(".r-reps").value) || 1, weight: Number(row.querySelector(".r-wt").value) || 0, rpe: row.querySelector(".r-rpe").value ? Number(row.querySelector(".r-rpe").value) : null });
  });
  try {
    const res = await api("/api/sessions/retroactive", { date: rDate, duration_min: Number($("retroDuration").value) || 45, note: $("retroNote").value.trim(), entries });
    $("retroModal").classList.remove("open"); render(res); showSummaryModal(res.summary); showToast("Past workout saved!");
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Feature 4: Unified Personal Machine Library & Voice Tutorials
// ---------------------------------------------------------------------------

function openLibraryForStation(stationId) {
  switchTab("library");
  const st = state.stations.find((x) => x.id === stationId);
  if (!st) return;
  $("libStationSelect").value = stationId;
  $("libMachineName").value = st.name;
  const existing = (state.machine_library || []).find((x) => x.station_id === stationId || x.name.toLowerCase() === st.name.toLowerCase());
  if (existing) openLibraryItem(existing.id);
}

function inferPossibleExercises(tut) {
  if (Array.isArray(tut.possible_exercises) && tut.possible_exercises.length) {
    return tut.possible_exercises;
  }
  const txt = `${tut.name || ""} ${tut.category || ""}`.toLowerCase();
  if (/lat|pulldown/.test(txt)) {
    return [
      { name: "Wide-Grip Lat Pulldown", primary_muscles: ["lats", "upper_back"], secondary_muscles: ["biceps", "rear_delts"], tip: "Pull elbows toward hips, keep chest tall." },
      { name: "Close / Neutral-Grip Pulldown", primary_muscles: ["lats"], secondary_muscles: ["biceps", "forearms"], tip: "Drive elbows tight past your ribs for full squeeze." },
      { name: "Underhand Pulldown", primary_muscles: ["lats", "biceps"], secondary_muscles: ["upper_back"], tip: "Control the negative all the way to full stretch." },
      { name: "Straight-Arm Pulldown", primary_muscles: ["lats"], secondary_muscles: ["abs", "triceps"], tip: "Keep arms nearly locked and hinge slightly." },
    ];
  }
  if (/row|cable/.test(txt)) {
    return [
      { name: "Seated Cable Row (Neutral)", primary_muscles: ["lats", "upper_back"], secondary_muscles: ["biceps", "rear_delts"], tip: "Pause 1 sec with handle touching lower ribs." },
      { name: "Wide-Grip High Row", primary_muscles: ["upper_back", "rear_delts"], secondary_muscles: ["traps", "biceps"], tip: "Flare elbows out at 60–75° to hit upper back." },
      { name: "Single-Arm Cable Row", primary_muscles: ["lats"], secondary_muscles: ["obliques", "biceps"], tip: "Resist torso twist for stronger core bracing." },
    ];
  }
  if (/leg press|squat|hack/.test(txt)) {
    return [
      { name: "Standard Mid-Plate Press", primary_muscles: ["quads", "glutes"], secondary_muscles: ["hamstrings", "calves"], tip: "Keep lower back flat and don't lock knees hard." },
      { name: "High & Wide Foot Placement", primary_muscles: ["glutes", "hamstrings"], secondary_muscles: ["quads"], tip: "Emphasizes posterior chain and hip drive." },
      { name: "Low & Narrow Foot Placement", primary_muscles: ["quads"], secondary_muscles: ["glutes"], tip: "Keep heels firmly planted through the press." },
      { name: "Machine Calf Raise", primary_muscles: ["calves"], secondary_muscles: [], tip: "Full stretch at bottom, 1 sec pause at peak." },
    ];
  }
  if (/chest|bench|pec|fly|press/.test(txt) && !/shoulder|overhead|leg/.test(txt)) {
    return [
      { name: "Standard Press", primary_muscles: ["chest"], secondary_muscles: ["front_delts", "triceps"], tip: "Pin shoulder blades back and control descent." },
      { name: "Incline Press / Fly", primary_muscles: ["chest", "front_delts"], secondary_muscles: ["triceps"], tip: "Press slightly inward to maximize upper pecs." },
      { name: "Single-Arm Press", primary_muscles: ["chest"], secondary_muscles: ["obliques", "triceps"], tip: "Improves left-right balance and stability." },
    ];
  }
  if (/shoulder|overhead|deltoid|lateral/.test(txt)) {
    return [
      { name: "Overhead Machine Press", primary_muscles: ["front_delts", "side_delts"], secondary_muscles: ["triceps", "traps"], tip: "Keep core braced and avoid arching lower back." },
      { name: "Neutral-Grip Press", primary_muscles: ["front_delts"], secondary_muscles: ["triceps"], tip: "Easier on shoulder joints while pressing heavy." },
    ];
  }
  if (/treadmill|bike|cycle|elliptical|cardio|stair|run/.test(txt)) {
    return [
      { name: "Steady-State Zone 2", primary_muscles: ["quads", "calves"], secondary_muscles: ["hamstrings", "glutes"], tip: "Conversational pace for aerobic base and fat burn." },
      { name: "Incline Power Walk", primary_muscles: ["glutes", "calves"], secondary_muscles: ["hamstrings"], tip: "High incline, moderate speed—no holding rails." },
      { name: "HIIT Intervals (30s / 60s)", primary_muscles: ["quads", "hamstrings"], secondary_muscles: ["calves", "abs"], tip: "Alternate brisk surges with easy recovery." },
    ];
  }
  return [
    {
      name: `${tut.name || "Standard"} (Primary Movement)`,
      primary_muscles: tut.primary_muscles || [],
      secondary_muscles: tut.secondary_muscles || [],
      tip: "Full range of motion with a 2-second controlled eccentric.",
    },
    {
      name: "Single-Arm / Single-Leg Variation",
      primary_muscles: tut.primary_muscles || [],
      secondary_muscles: [...new Set([...(tut.secondary_muscles || []), "abs"])],
      tip: "Use lighter load to fix strength imbalances and boost stability.",
    },
    {
      name: "Pause Rep / Tempo Variation",
      primary_muscles: tut.primary_muscles || [],
      secondary_muscles: tut.secondary_muscles || [],
      tip: "Hold 2 seconds at the stretched or peak position to build control.",
    },
  ];
}

function build3dVisualSvg(tut) {
  const txt = `${tut.name || ""} ${tut.category || ""}`.toLowerCase();
  let motionLabel = "PUSH UP ↑ · LOWER SLOW ↓";
  let scene = `
    <!-- Bench / Press Scene -->
    <rect x="34" y="138" width="132" height="10" rx="5" fill="#2b3644"/>
    <rect x="52" y="148" width="10" height="22" rx="3" fill="#2b3644"/>
    <rect x="138" y="148" width="10" height="22" rx="3" fill="#2b3644"/>
    <!-- Athlete lying silhouette -->
    <circle cx="56" cy="116" r="11" fill="#f5f2eb"/>
    <path d="M68,120 L132,120 L152,138" stroke="#f5f2eb" stroke-width="11" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    <!-- Motion guide line -->
    <line x1="100" y1="104" x2="100" y2="48" stroke="#f4c95d" stroke-width="2" stroke-dasharray="4 4"/>
    <path d="M93,56 L100,45 L107,56" stroke="#f4c95d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    <!-- Animated barbell + arms -->
    <g class="demo-animate">
      <line x1="84" y1="118" x2="84" y2="68" stroke="#f5f2eb" stroke-width="6" stroke-linecap="round" opacity="0.85"/>
      <line x1="116" y1="118" x2="116" y2="68" stroke="#f5f2eb" stroke-width="6" stroke-linecap="round" opacity="0.85"/>
      <line x1="38" y1="68" x2="162" y2="68" stroke="#f06449" stroke-width="7" stroke-linecap="round"/>
      <rect x="30" y="50" width="14" height="36" rx="4" fill="#f06449"/>
      <rect x="156" y="50" width="14" height="36" rx="4" fill="#f06449"/>
    </g>
    <text x="100" y="24" text-anchor="middle" fill="#f4c95d" font-size="9.5" font-family="Space Mono, monospace" font-weight="700">EXHALE ON DRIVE ↑</text>
    <text x="100" y="182" text-anchor="middle" fill="#b7c2cf" font-size="9" font-family="Space Mono, monospace">BENCH · ELBOWS ~45°</text>`;

  if (/pull|lat|row|chin/.test(txt)) {
    motionLabel = "PULL TO CHEST ↓ · CONTROL UP ↑";
    scene = `
      <!-- Pulldown frame & pulley -->
      <rect x="32" y="18" width="136" height="8" rx="4" fill="#324050"/>
      <rect x="92" y="18" width="16" height="14" rx="4" fill="#46566a"/>
      <rect x="64" y="142" width="72" height="10" rx="5" fill="#2b3644"/>
      <rect x="74" y="122" width="52" height="8" rx="4" fill="#3a495c"/>
      <!-- Cable -->
      <line x1="100" y1="32" x2="100" y2="54" stroke="#6db4e8" stroke-width="2.5" stroke-dasharray="3 3"/>
      <!-- Athlete seated -->
      <circle cx="100" cy="96" r="10" fill="#f5f2eb"/>
      <path d="M100,108 L100,140" stroke="#f5f2eb" stroke-width="12" stroke-linecap="round"/>
      <!-- Animated bar & pull arrows -->
      <g class="demo-animate-down">
        <path d="M46,56 Q100,48 154,56" stroke="#f06449" stroke-width="7" stroke-linecap="round" fill="none"/>
        <circle cx="58" cy="56" r="4.5" fill="#fff"/>
        <circle cx="142" cy="56" r="4.5" fill="#fff"/>
        <line x1="58" y1="58" x2="88" y2="108" stroke="#f5f2eb" stroke-width="5" stroke-linecap="round" opacity="0.75"/>
        <line x1="142" y1="58" x2="112" y2="108" stroke="#f5f2eb" stroke-width="5" stroke-linecap="round" opacity="0.75"/>
      </g>
      <path d="M168,54 L168,100 M162,92 L168,101 L174,92" stroke="#f4c95d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <text x="100" y="176" text-anchor="middle" fill="#b7c2cf" font-size="9" font-family="Space Mono, monospace">DRIVE ELBOWS TO HIPS</text>`;
  } else if (/squat|leg|lunge|calf|hack/.test(txt)) {
    motionLabel = "LOWER TO 90° ↓ · PUSH HEELS ↑";
    scene = `
      <!-- Floor / platform -->
      <rect x="28" y="150" width="144" height="10" rx="5" fill="#2b3644"/>
      <rect x="132" y="92" width="14" height="58" rx="4" fill="#3a495c"/>
      <!-- Motion arrows -->
      <path d="M44,54 L44,110 M38,102 L44,111 L50,102" stroke="#f4c95d" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <path d="M56,110 L56,54 M50,62 L56,53 L62,62" stroke="#6fd3b5" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <!-- Animated squat athlete + bar -->
      <g class="demo-animate">
        <circle cx="96" cy="54" r="11" fill="#f5f2eb"/>
        <path d="M96,68 L90,108 L114,124 L106,148" stroke="#f5f2eb" stroke-width="11" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        <line x1="68" y1="70" x2="128" y2="70" stroke="#f06449" stroke-width="6" stroke-linecap="round"/>
        <rect x="60" y="56" width="11" height="28" rx="3" fill="#f06449"/>
        <rect x="125" y="56" width="11" height="28" rx="3" fill="#f06449"/>
      </g>
      <text x="100" y="24" text-anchor="middle" fill="#f4c95d" font-size="9.5" font-family="Space Mono, monospace" font-weight="700">CHEST UP · KNEES OUT</text>
      <text x="100" y="178" text-anchor="middle" fill="#b7c2cf" font-size="9" font-family="Space Mono, monospace">HEELS PLANTED ON PLATE</text>`;
  } else if (/treadmill|bike|cycle|run|elliptical|stair|cardio/.test(txt)) {
    motionLabel = "STEADY CADENCE · TALL POSTURE";
    scene = `
      <!-- Treadmill deck -->
      <path d="M28,140 L156,112 L166,128 L34,156 Z" fill="#2b3644" stroke="#6db4e8" stroke-width="2"/>
      <path d="M142,114 L154,48 L124,42" stroke="#53657a" stroke-width="6" stroke-linecap="round" fill="none"/>
      <rect x="116" y="34" width="24" height="12" rx="4" fill="#f06449"/>
      <!-- Animated stride athlete -->
      <g class="demo-animate">
        <circle cx="88" cy="48" r="10" fill="#f5f2eb"/>
        <path d="M88,62 L84,98 L68,128 M84,98 L108,118" stroke="#f5f2eb" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        <path d="M88,68 L112,78" stroke="#f5f2eb" stroke-width="6" stroke-linecap="round"/>
      </g>
      <!-- Forward arrows -->
      <path d="M46,96 L64,96 M58,91 L65,96 L58,101" stroke="#f4c95d" stroke-width="2.2" stroke-linecap="round" fill="none"/>
      <text x="100" y="178" text-anchor="middle" fill="#b7c2cf" font-size="9" font-family="Space Mono, monospace">EYES FORWARD · NO RAIL GRIP</text>`;
  }
  return `
    <div class="guide-3d-stage" id="guide3dStage">
      <div class="guide-3d-card" id="guide3dCard">
        <svg viewBox="0 0 200 190">${scene}</svg>
      </div>
      <span class="guide-motion-pill">${esc(motionLabel)}</span>
    </div>
    <div class="body-maps" style="max-width:100%">
      <div class="body-card">
        <div class="stat-label">Primary (Coral) · Front</div>
        <svg viewBox="0 0 180 360" id="libSvgFront">${$("svgBodyFront").innerHTML}</svg>
      </div>
      <div class="body-card">
        <div class="stat-label">Secondary (Sky) · Back</div>
        <svg viewBox="0 0 180 360" id="libSvgBack">${$("svgBodyBack").innerHTML}</svg>
      </div>
    </div>`;
}

function openLibraryItem(itemId) {
  currentLibItemId = itemId;
  const item = (state.machine_library || []).find((x) => x.id === itemId);
  if (!item) { $("libDetailCard").style.display = "none"; return; }
  $("libDetailCard").style.display = "block";
  $("libDetailTitle").textContent = item.name;
  $("libSeatInput").value = item.personal_seat_setting || "";
  $("libNotesInput").value = item.personal_notes || "";
  if (!item.tutorials || !item.tutorials[currentLibLang]) {
    currentLibLang = item.tutorials && item.tutorials["en-IN"] ? "en-IN" : Object.keys(item.tutorials || {})[0] || "en-IN";
  }
  document.querySelectorAll("#libLangSeg button").forEach((b) => b.classList.toggle("active", b.dataset.llang === currentLibLang));
  const tut = (item.tutorials || {})[currentLibLang];
  const cachedLangs = Object.keys(item.tutorials || {}).join(", ");
  $("libDetailMeta").textContent = tut ? `${tut.category} · Cached: ${cachedLangs || "none"}` : "No tutorial generated yet";

  if (!tut) {
    $("libVisualStage").innerHTML = "";
    $("libTutorialBody").innerHTML = `<div class="empty">Click "Get Guide" to generate a structured tutorial for this machine.</div>`;
    return;
  }

  $("libVisualStage").innerHTML = build3dVisualSvg(tut);
  const primSet = new Set(tut.primary_muscles || []);
  const secSet = new Set(tut.secondary_muscles || []);
  $("libVisualStage").querySelectorAll(".muscle-path").forEach((el) => {
    const mid = el.dataset.muscle;
    el.style.fill = primSet.has(mid) ? "#f06449" : secSet.has(mid) ? "#6db4e8" : "#252e3a";
  });
  const stage = $("guide3dStage"), card3d = $("guide3dCard");
  if (stage && card3d) {
    stage.onmousemove = (ev) => {
      const r = stage.getBoundingClientRect();
      const rx = ((ev.clientY - r.top) / r.height - 0.5) * -18;
      const ry = ((ev.clientX - r.left) / r.width - 0.5) * 18;
      card3d.style.transform = `rotateX(${rx.toFixed(1)}deg) rotateY(${ry.toFixed(1)}deg)`;
    };
    stage.onmouseleave = () => { card3d.style.transform = "rotateX(0deg) rotateY(0deg)"; };
  }
  const q = encodeURIComponent(tut.video_search_query || `${tut.name} form tutorial`);
  const exercises = inferPossibleExercises(tut);
  const exHtml = exercises.map((ex) => {
    const prim = (ex.primary_muscles || []).map((m) => `<span class="badge flame">${esc(state.muscle_groups[m]?.label || m)}</span>`).join("");
    const sec = (ex.secondary_muscles || []).map((m) => `<span class="badge ice">${esc(state.muscle_groups[m]?.label || m)}</span>`).join("");
    return `<div class="guide-ex-card">
      <div style="font-weight:700;font-size:14px;margin-bottom:5px">${esc(ex.name)}</div>
      <div class="row" style="gap:5px;margin-bottom:5px">
        ${prim ? `<span class="small muted">Primary:</span>${prim}` : ""}
        ${sec ? `<span class="small muted" style="margin-left:4px">Secondary:</span>${sec}` : ""}
      </div>
      ${ex.tip ? `<div class="small muted">${esc(ex.tip)}</div>` : ""}
    </div>`;
  }).join("");

  $("libTutorialBody").innerHTML = `
    <div class="tutorial-section">
      <h4>Possible Exercises on This Machine</h4>
      <div class="guide-ex-list">${exHtml}</div>
    </div>
    <div class="tutorial-section"><h4>Seat &amp; Starting Setup</h4><div>${esc(tut.seat_setup)}</div><div class="muted small" style="margin-top:4px"><strong>Start:</strong> ${esc(tut.starting_position)}</div></div>
    <div class="tutorial-section"><h4>Execution Steps</h4><ol style="margin:0;padding-left:18px">${(tut.execution_steps || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>
    <div class="grid-2">
      <div class="tutorial-section"><h4>Breathing</h4><div>${esc(tut.breathing)}</div></div>
      <div class="tutorial-section"><h4>Common Mistakes &amp; Safety</h4><ul style="margin:0;padding-left:18px">${(tut.common_mistakes || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul><div class="small muted" style="margin-top:6px"><strong>Safety:</strong> ${esc(tut.safety_notes)}</div></div>
    </div>
    <div class="row small muted">
      <span>Primary: ${(tut.primary_muscles || []).map((m) => state.muscle_groups[m]?.label || m).join(", ") || "—"}</span>
      <a class="btn btn-sm" style="margin-left:auto" target="_blank" rel="noopener" href="https://www.youtube.com/results?search_query=${q}">Search Demo Video ↗</a>
    </div>`;

  // Update "+ Add as Station" button state
  const addStBtn = $("libAddStationBtn");
  if (addStBtn) {
    const alreadyExists = state.stations.some((s) => s.id === item.station_id || s.name.toLowerCase() === item.name.toLowerCase());
    addStBtn.textContent = alreadyExists ? "✓ In Stations" : "+ Add as Station";
    addStBtn.disabled = alreadyExists;
  }
}

function renderLibrary() {
  const sel = $("libStationSelect");
  sel.innerHTML = `<option value="">Or type a machine name...</option>` + state.stations.map((s) =>
    `<option value="${esc(s.id)}">${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)} (${s.mode})${s.archived ? " [Archived]" : ""}</option>`
  ).join("");
  const lib = state.machine_library || [];
  $("libCount").textContent = `${lib.length} saved`;
  const grid = $("libSavedGrid");
  if (!lib.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">No saved machine guides yet. Lookup any machine above — cached tutorials and audio play 100% offline!</div>`;
    $("libDetailCard").style.display = "none";
  } else {
    grid.innerHTML = lib.map((item) => {
      const langs = Object.keys(item.tutorials || {}).map((l) => l === "enhi" ? "Hinglish" : l.slice(0, 2).toUpperCase()).join(" · ");
      const audioCount = Object.keys(item.audio_cache || {}).length;
      return `
        <div class="station-card" style="cursor:pointer" data-libid="${esc(item.id)}">
          <div class="station-body">
            <div class="station-name">${esc(item.name)}</div>
            <div class="small muted">${item.personal_seat_setting ? `Seat: ${esc(item.personal_seat_setting)}` : "No seat setting yet"}</div>
            <div class="row" style="gap:5px">${langs ? `<span class="badge lime">${esc(langs)}</span>` : ""}${audioCount ? `<span class="badge ice">🔊 ${audioCount}</span>` : ""}</div>
          </div>
        </div>`;
    }).join("");
    grid.querySelectorAll("[data-libid]").forEach((c) => { c.onclick = () => openLibraryItem(c.dataset.libid); });
    if (currentLibItemId && lib.some((x) => x.id === currentLibItemId)) openLibraryItem(currentLibItemId);
  }
}

$("libStationSelect").addEventListener("change", (e) => {
  const st = state.stations.find((x) => x.id === e.target.value);
  if (st) $("libMachineName").value = st.name;
});
$("libPhotoInput").addEventListener("change", () => {
  const hasPhoto = Boolean($("libPhotoInput").files?.length);
  $("libIdentifyBtn").disabled = !hasPhoto;
  $("libIdentifyBtn").title = hasPhoto ? "Identify machine from photo" : "Select a machine photo first";
});
$("libIdentifyBtn").addEventListener("click", async () => {
  const rawFile = $("libPhotoInput").files[0];
  if (!rawFile) { showToast("Choose or capture a machine photo first.", true); return; }
  const btn = $("libIdentifyBtn");
  btn.disabled = true;
  $("libIdentifyStatus").textContent = "Compressing & scanning visible labels with Sarvam Vision...";
  try {
    const file = await compressImageFile(rawFile, 1080, 0.8);
    const fd = new FormData();
    fd.append("photo", file);
    const res = await fetch("/api/ai/identify-machine", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not identify");
    if (data.name && data.name.toLowerCase() !== "unknown") {
      $("libMachineName").value = data.name;
      $("libIdentifyStatus").textContent = `Detected: ${data.name} (${data.confidence}). Confirm & click Get Guide.`;
    } else {
      $("libIdentifyStatus").textContent = "Label unclear — please type the machine name manually.";
    }
  } catch (err) {
    $("libIdentifyStatus").textContent = "Offline/unavailable — please enter machine name manually.";
    showToast(err.message, true);
  } finally {
    btn.disabled = !Boolean($("libPhotoInput").files?.length);
  }
});

async function generateLibGuide(refresh = false) {
  const name = $("libMachineName").value.trim() || ((state.machine_library || []).find((x) => x.id === currentLibItemId)?.name || "");
  if (!name) { showToast("Enter a machine name first.", true); return; }
  const stId = $("libStationSelect").value || "";
  const st = state.stations.find((x) => x.id === stId);
  const btn = $("libGenerateBtn");
  btn.disabled = true; btn.textContent = "Loading...";
  try {
    const res = await api("/api/library/generate", { name, mode: st ? st.mode : "strength", language: currentLibLang, station_id: stId || null, refresh });
    if (res.state) render(res.state);
    currentLibItemId = res.item.id;
    openLibraryItem(res.item.id);
    showToast(res.cached ? "Loaded from local cache (offline ready)" : "Tutorial saved locally!");
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "Get Guide"; }
}
$("libGenerateBtn").addEventListener("click", () => generateLibGuide(false));
$("libRefreshBtn").addEventListener("click", () => generateLibGuide(true));

$("libAddStationBtn").addEventListener("click", async () => {
  const item = (state.machine_library || []).find((x) => x.id === currentLibItemId);
  if (!item) return;
  const tut = (item.tutorials || {})[currentLibLang] || Object.values(item.tutorials || {})[0] || {};
  const name = (tut.name || item.name || "").trim();
  if (!name) return;
  const isCardio = /cardio|treadmill|bike|cycle|elliptical|stair|run/i.test(`${name} ${tut.category || ""}`);
  const btn = $("libAddStationBtn");
  btn.disabled = true; btn.textContent = "Adding...";
  try {
    const fd = new FormData();
    fd.append("name", name);
    fd.append("mode", isCardio ? "cardio" : "strength");
    fd.append("weight_increment", isCardio ? "1" : "2.5");
    fd.append("primary_muscles", (tut.primary_muscles || []).join(","));
    fd.append("secondary_muscles", (tut.secondary_muscles || []).join(","));
    const res = await fetch("/api/stations/create", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not add station");
    render(data);
    btn.textContent = "✓ In Stations";
    showToast(`Added "${name}" to your Stations!`);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "+ Add as Station";
    showToast(err.message, true);
  }
});

document.querySelectorAll("#libLangSeg button").forEach((b) => {
  b.addEventListener("click", async () => {
    currentLibLang = b.dataset.llang;
    const item = (state.machine_library || []).find((x) => x.id === currentLibItemId);
    if (!item) return;
    if (item.tutorials && item.tutorials[currentLibLang]) {
      openLibraryItem(item.id);
      return;
    }
    try {
      showToast(`Translating to ${b.textContent}...`);
      const res = await api("/api/library/translate", { id: item.id, target_language: currentLibLang });
      const idx = state.machine_library.findIndex((x) => x.id === item.id);
      if (idx >= 0) state.machine_library[idx] = res.item;
      openLibraryItem(item.id);
      showToast(res.cached ? "Loaded cached translation" : "Translation cached offline!");
    } catch (err) { showToast(err.message, true); }
  });
});

$("libPlayBtn").addEventListener("click", async () => {
  if (!currentLibItemId) return;
  const section = $("libAudioSection").value;
  const player = $("libAudioPlayer");
  player.playbackRate = Number($("libSpeedSelect").value) || 1;
  $("libAudioStatus").textContent = "Loading audio...";
  try {
    const res = await api("/api/library/tts", { id: currentLibItemId, language: currentLibLang, section });
    lastLibAudioUrl = res.audio_url;
    player.src = res.audio_url;
    player.playbackRate = Number($("libSpeedSelect").value) || 1;
    await player.play();
    $("libAudioStatus").textContent = res.cached ? "Playing (cached offline MP3)" : "Playing & cached offline";
  } catch (err) {
    const item = (state.machine_library || []).find((x) => x.id === currentLibItemId);
    const tut = item?.tutorials?.[currentLibLang];
    if (state.ai?.device_tts_fallback && tut) {
      const txt = section === "setup" ? `${tut.seat_setup}. ${tut.starting_position}`
        : section === "breathing" ? tut.breathing
          : section === "mistakes" ? (tut.common_mistakes || []).join(". ")
            : (tut.execution_steps || []).join(". ");
      if (speakDeviceFallback(txt, currentLibLang, Number($("libSpeedSelect").value) || 1)) {
        $("libAudioStatus").textContent = "Offline: device TTS fallback";
        return;
      }
    }
    $("libAudioStatus").textContent = "Audio unavailable";
    showToast(err.message, true);
  }
});
$("libPauseBtn").addEventListener("click", () => { $("libAudioPlayer").pause(); if ("speechSynthesis" in window) window.speechSynthesis.cancel(); });
$("libReplayBtn").addEventListener("click", () => { const p = $("libAudioPlayer"); if (lastLibAudioUrl) { p.currentTime = 0; p.play().catch(() => {}); } });
$("libSpeedSelect").addEventListener("change", () => { $("libAudioPlayer").playbackRate = Number($("libSpeedSelect").value) || 1; });

$("libSaveNotesBtn").addEventListener("click", async () => {
  if (!currentLibItemId) return;
  try {
    const res = await api("/api/library/save", {
      id: currentLibItemId,
      name: $("libDetailTitle").textContent,
      personal_seat_setting: $("libSeatInput").value.trim(),
      personal_notes: $("libNotesInput").value.trim(),
    });
    render(res);
    showToast("Personal seat setting & notes saved!");
  } catch (err) { showToast(err.message, true); }
});
$("libDeleteBtn").addEventListener("click", async () => {
  if (!currentLibItemId || !confirm("Remove this machine from your library?")) return;
  try {
    render(await api("/api/library/delete", { id: currentLibItemId }));
    currentLibItemId = null;
    $("libDetailCard").style.display = "none";
    showToast("Removed from library");
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Feature 3: Interactive Muscle Heatmap & Charts
// ---------------------------------------------------------------------------

function setInsightsSub(sub) {
  document.querySelectorAll("#insightsSubSeg button").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  $("insightsOverviewPane").style.display = sub === "overview" ? "block" : "none";
  $("insightsPrsPane").style.display = sub === "prs" ? "block" : "none";
  $("insightsMusclesPane").style.display = sub === "muscles" ? "block" : "none";
  $("insightsStationPane").style.display = sub === "station" ? "block" : "none";
  $("insightsCalcPane").style.display = sub === "calc" ? "block" : "none";
  if (sub === "prs") renderPrsPane();
  if (sub === "muscles") loadMuscleHeatmap();
  if (sub === "station") loadStationStats();
}

function renderPrsPane() {
  const pbs = state?.insights?.station_pbs || [];
  const grid = $("prsGrid");
  if (!grid) return;
  if (!pbs.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">Log your first workout to start tracking Personal Records.</div>`;
    return;
  }
  grid.innerHTML = pbs.map((p) => {
    const isC = p.mode === "cardio";
    const mainVal = isC ? `${fmtNum(p.pb.max_duration_min, 0)} min` : `${fmtNum(p.pb.max_e1rm)} kg`;
    const mainLbl = isC ? "Best Duration" : "Est. 1RM PR";
    const subLine = isC
      ? `Max Calories: ${fmtNum(p.pb.max_calories, 0)} kcal · ${p.sessions} sessions`
      : `Heaviest: ${fmtNum(p.pb.max_weight)} kg · ${p.sessions} sessions`;
    return `
      <div class="pr-card">
        <div class="row-between">
          <span class="stat-label">${esc(mainLbl)}</span>
          <span class="badge">${esc(p.progression_status || "—")}</span>
        </div>
        <div class="pr-val">${mainVal}</div>
        <div style="font-weight:700;font-size:14px">${p.number ? `#${esc(p.number)} ` : ""}${esc(p.name)}</div>
        <div class="small muted" style="margin-top:4px">${subLine}</div>
      </div>`;
  }).join("");
}
document.querySelectorAll("#insightsSubSeg button").forEach((b) => b.addEventListener("click", () => setInsightsSub(b.dataset.sub)));

document.querySelectorAll("#muscleRangeSeg button").forEach((b) => {
  b.addEventListener("click", () => {
    selectedMuscleRange = b.dataset.mr;
    document.querySelectorAll("#muscleRangeSeg button").forEach((x) => x.classList.toggle("active", x === b));
    $("muscleCustomRow").style.display = selectedMuscleRange === "custom" ? "flex" : "none";
    if (selectedMuscleRange !== "custom") loadMuscleHeatmap();
  });
});
$("muscleApplyCustomBtn").addEventListener("click", loadMuscleHeatmap);

async function loadMuscleHeatmap() {
  let url = `/api/muscles/heatmap?range=${encodeURIComponent(selectedMuscleRange)}`;
  if (selectedMuscleRange === "custom") {
    url += `&start=${encodeURIComponent($("muscleStart").value)}&end=${encodeURIComponent($("muscleEnd").value)}`;
  }
  try {
    lastHeatmapData = await api(url);
    renderMuscleHeatmap(lastHeatmapData);
  } catch (err) { showToast(err.message, true); }
}

function heatColor(rel) {
  if (rel <= 0) return "#222933";
  if (rel < 25) return "#4a322d";
  if (rel < 55) return "#8f4232";
  if (rel < 80) return "#f06449";
  return "#f4c95d";
}

function renderMuscleHeatmap(data) {
  const b = data.balance;
  $("balPushBar").style.width = `${b.push_pct}%`;
  $("balPullBar").style.width = `${b.pull_pct}%`;
  $("balPushPullText").innerHTML = `<span>Push ${b.push_pct}% (${b.push_sets} sets)</span><span>Pull ${b.pull_pct}% (${b.pull_sets} sets)</span>`;
  $("balUpperBar").style.width = `${b.upper_pct}%`;
  $("balLowerBar").style.width = `${b.lower_pct}%`;
  $("balUpperLowerText").innerHTML = `<span>Upper ${b.upper_pct}% (${b.upper_sets} sets)</span><span>Lower ${b.lower_pct}% (${b.lower_sets} sets)</span>`;

  document.querySelectorAll(".muscle-path").forEach((el) => {
    const mid = el.dataset.muscle;
    const m = data.muscles[mid];
    el.style.fill = heatColor(m ? m.relative_load : 0);
    el.classList.toggle("selected", mid === selectedMuscleId);
    el.onclick = () => { selectedMuscleId = mid; renderMuscleHeatmap(data); };
  });

  const m = data.muscles[selectedMuscleId];
  if (m) {
    const exHtml = m.recent_exercises.length
      ? m.recent_exercises.map((e) => `<div class="row-between small"><span>${esc(e.name)}</span><span class="mono muted">${e.sets} sets · ${esc(e.last_date)}</span></div>`).join("")
      : `<div class="small muted">No logged exercises hit this muscle in this range.</div>`;
    $("muscleDetailBox").innerHTML = `
      <div class="stat-label">${esc(m.region)} · ${esc(m.balance)}</div>
      <div style="font-size:20px;font-weight:800;margin-bottom:6px">${esc(m.label)}</div>
      <div class="grid-2" style="margin-bottom:10px">
        <div><span class="stat-label">Sets</span><div class="mono" style="font-size:18px;font-weight:700">${m.sets}</div></div>
        <div><span class="stat-label">Rel. Load</span><div class="mono" style="font-size:18px;font-weight:700;color:var(--coral)">${m.relative_load}%</div></div>
        <div><span class="stat-label">Volume</span><div class="mono">${fmtNum(m.volume, 0)} kg</div></div>
        <div><span class="stat-label">Last Trained</span><div class="mono">${esc(m.last_trained || "—")}</div></div>
      </div>
      <div class="badge ice" style="margin-bottom:10px">${esc(m.recovery_estimate)}</div>
      <div class="stat-label">Recent Exercises</div>
      <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px">${exHtml}</div>
      <div class="small muted" style="margin-top:10px;font-style:italic">${esc(data.disclaimer)}</div>`;
  }
}

// Interactive SVG Line Chart Helper
function drawLineChart(svgEl, tooltipEl, points, color = "#f06449", unit = "") {
  if (!points.length) {
    svgEl.classList.add("empty-compact");
    svgEl.setAttribute("viewBox", "0 0 680 52");
    svgEl.innerHTML = `<line x1="20" y1="26" x2="660" y2="26" stroke="#252e38" stroke-dasharray="4 4"/><text x="340" y="30" text-anchor="middle" fill="#707d8b" font-size="12" font-family="ui-monospace,monospace">No logged data yet</text>`;
    tooltipEl.textContent = "";
    return;
  }
  svgEl.classList.remove("empty-compact");
  const W = 680, H = 210, padL = 48, padR = 20, padT = 18, padB = 34;
  svgEl.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const vals = points.map((p) => Number(p.value || 0));
  const minV = Math.min(...vals), maxV = Math.max(...vals);
  const span = maxV - minV || Math.max(1, maxV * 0.2 || 1);
  const lo = Math.max(0, minV - span * 0.12), hi = maxV + span * 0.12;
  const xOf = (i) => points.length === 1 ? (padL + W - padR) / 2 : padL + (i / (points.length - 1)) * (W - padL - padR);
  const yOf = (v) => padT + (1 - (v - lo) / (hi - lo || 1)) * (H - padT - padB);
  let grid = "";
  for (let i = 0; i <= 3; i++) {
    const val = lo + ((hi - lo) * i) / 3; const y = yOf(val);
    grid += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#202831" stroke-dasharray="4 4"/>`;
    grid += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#7c8896" font-size="10" font-family="ui-monospace,monospace">${fmtNum(val, 0)}</text>`;
  }
  const lp = points.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
  const ap = `${lp} L${xOf(points.length - 1).toFixed(1)},${(H - padB).toFixed(1)} L${xOf(0).toFixed(1)},${(H - padB).toFixed(1)} Z`;
  const dots = points.map((p, i) => {
    const cx = xOf(i).toFixed(1), cy = yOf(p.value).toFixed(1);
    const lbl = (i === 0 || i === points.length - 1 || points.length <= 7 || i % Math.ceil(points.length / 6) === 0)
      ? `<text x="${cx}" y="${H - 10}" text-anchor="middle" fill="#7c8896" font-size="10" font-family="ui-monospace,monospace">${esc(p.label.slice(5))}</text>` : "";
    return `${lbl}<circle class="pt-dot" data-i="${i}" cx="${cx}" cy="${cy}" r="5.5" fill="${color}" stroke="#090b0e" stroke-width="2" style="cursor:pointer"/>`;
  }).join("");
  svgEl.innerHTML = `${grid}${points.length > 1 ? `<path d="${ap}" fill="${color}" fill-opacity="0.12"/><path d="${lp}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/>` : ""}${dots}`;
  svgEl.querySelectorAll(".pt-dot").forEach((dot) => {
    const show = () => { const p = points[Number(dot.dataset.i)]; tooltipEl.textContent = `${p.label}: ${fmtNum(p.value)}${unit}${p.extra ? " · " + p.extra : ""}`; };
    dot.addEventListener("mouseenter", show); dot.addEventListener("click", show);
  });
  const latest = points[points.length - 1];
  tooltipEl.textContent = `Latest (${latest.label}): ${fmtNum(latest.value)}${unit}`;
}

$("pointsModeSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    selectedPointsMode = b.dataset.pmode;
    $("pointsModeSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    renderPointsChart();
  });
});
$("analyzeInsightsBtn").addEventListener("click", async () => {
  if (!(state?.dashboard?.total_workouts > 0)) { showToast("Log at least one workout first.", true); return; }
  const btn = $("analyzeInsightsBtn");
  btn.disabled = true; btn.textContent = "Analyzing...";
  try {
    const res = await api("/api/ai/analyze-insights", { language: selectedAiLang });
    const box = $("insightsAiBox");
    box.innerHTML = `${esc(res.text)}<div style="margin-top:8px"><button type="button" class="btn-sm" id="listenInsightsAiBtn">🔊 Listen</button></div>`;
    box.classList.add("show");
    $("listenInsightsAiBtn").onclick = () => speakText(res.text, selectedAiLang, $("listenInsightsAiBtn"));
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "✨ Analyze Progress"; }
});

function renderPointsChart() {
  const hist = state.insights.points_history || [];
  const isNorm = selectedPointsMode === "normalized_index";
  drawLineChart($("pointsChart"), $("pointsTooltip"), hist.map((h) => ({ label: h.date, value: h[selectedPointsMode], extra: isNorm ? `raw ${fmtNum(h.total_points)} pts` : `${h.exercises} stations` })), isNorm ? "#6db4e8" : "#f06449", isNorm ? " idx" : " pts");
}

function renderInsights() {
  const ov = state.insights.overall;
  $("inVolume").textContent = `${fmtNum(ov.total_weight_moved, 0)} kg`;
  $("inTime").textContent = fmtShortDur(ov.total_time_sec);
  $("inAvgWeek").textContent = fmtNum(ov.avg_workouts_per_week, 1);
  $("inPoints").textContent = fmtNum(ov.total_points, 0);
  renderPointsChart();

  const hm = state.insights.heatmap || {};
  const today = new Date(), todayIso = today.toISOString().slice(0, 10);
  const start = new Date(today); start.setDate(start.getDate() - 181 - ((start.getDay() + 6) % 7));
  const maxPts = Math.max(1, ...Object.values(hm).map((v) => v.points || 0));
  let cells = "";
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const iso = d.toISOString().slice(0, 10), info = hm[iso];
    const lvl = info ? ((info.points / maxPts) > 0.75 ? "l4" : (info.points / maxPts) > 0.5 ? "l3" : (info.points / maxPts) > 0.25 ? "l2" : "l1") : "";
    const tip = info ? `${iso}: ${info.workouts} workout(s), ${fmtNum(info.points)} pts` : `${iso}: Rest day`;
    cells += `<div class="hm-cell ${lvl} ${iso === todayIso ? "today" : ""}" title="${esc(tip)}" data-tip="${esc(tip)}"></div>`;
  }
  $("heatmapGrid").innerHTML = cells;
  $("heatmapGrid").querySelectorAll(".hm-cell").forEach((c) => { c.onclick = () => { $("hmTooltip").textContent = c.dataset.tip; }; });

  renderWeekBars($("insightsWeekBars"), state.streaks.weeks_history, null);

  const pbs = state.insights.station_pbs || [];
  $("pbsTableWrap").innerHTML = !pbs.length
    ? `<div class="empty">Complete a workout to populate personal bests per machine.</div>`
    : `<table class="data-table"><thead><tr><th>Station</th><th>Status</th><th>Sessions</th><th>Best PB</th><th>vs Prev</th></tr></thead><tbody>${pbs.map((p) => {
      const pbText = p.mode === "cardio" ? `${fmtNum(p.pb.max_points)} pts · ${fmtNum(p.pb.max_duration_min, 0)}m` : `1RM ${fmtNum(p.pb.max_e1rm)} kg · Max ${fmtNum(p.pb.max_weight)} kg`;
      return `<tr><td><strong>${p.number ? `#${esc(p.number)} ` : ""}${esc(p.name)}</strong></td><td><span class="badge">${esc(p.progression_status || "—")}</span></td><td>${p.sessions}</td><td class="mono">${pbText}</td><td>${fmtDelta(p.mode === "cardio" ? p.deltas.points : p.deltas.e1rm)}</td></tr>`;
    }).join("")}</tbody></table>`;

  const sel = $("statsStationSelect");
  if (!state.stations.length) {
    sel.innerHTML = `<option value="">No stations yet</option>`;
    $("stationStatsBody").innerHTML = `<div class="empty">Create a gym station to track per-machine charts and PRs.</div>`;
  } else {
    if (!selectedStatsStation || !state.stations.some((s) => s.id === selectedStatsStation)) selectedStatsStation = state.stations[0].id;
    sel.innerHTML = state.stations.map((st) => `<option value="${esc(st.id)}" ${st.id === selectedStatsStation ? "selected" : ""}>${st.number ? `#${esc(st.number)} ` : ""}${esc(st.name)} (${st.mode})${st.archived ? " [Archived]" : ""}</option>`).join("");
  }
}

$("statsStationSelect").addEventListener("change", (e) => { selectedStatsStation = e.target.value; loadStationStats(); });
$("statsTfSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    selectedStatsTf = b.dataset.tf;
    $("statsTfSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    loadStationStats();
  });
});

async function loadStationStats() {
  if (!selectedStatsStation) return;
  try { renderStationStats(await api(`/api/stations/${encodeURIComponent(selectedStatsStation)}/stats?timeframe=${encodeURIComponent(selectedStatsTf)}`)); }
  catch (err) { $("stationStatsBody").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

function renderStationStats(data) {
  const st = data.station, isCardio = st.mode === "cardio";
  const metrics = isCardio
    ? [{ k: "points", label: "Points", unit: " pts", color: "#6db4e8" }, { k: "duration_min", label: "Duration", unit: " min", color: "#f06449" }, { k: "calories", label: "Calories", unit: " cal", color: "#f4c95d" }, { k: "additional_weight", label: "Add'l Wt", unit: " kg", color: "#76d6b5" }]
    : [{ k: "e1rm", label: "Est. 1RM", unit: " kg", color: "#f06449" }, { k: "points", label: "Points", unit: " pts", color: "#f4c95d" }, { k: "max_weight", label: "Max Weight", unit: " kg", color: "#6db4e8" }, { k: "avg_weight", label: "Avg Weight", unit: " kg", color: "#76d6b5" }, { k: "reps", label: "Reps", unit: " reps", color: "#f7b267" }, { k: "sets", label: "Sets", unit: " sets", color: "#b8a8ff" }];
  if (!metrics.some((m) => m.k === selectedStatsMetric)) selectedStatsMetric = metrics[0].k;
  const curM = metrics.find((m) => m.k === selectedStatsMetric);

  const pbGrid = isCardio
    ? `<div class="grid-4" style="margin-bottom:12px"><div class="stat-tile"><div class="stat-label">Best Points</div><div class="stat-value ice">${fmtNum(data.pb.max_points)}</div><div class="stat-sub">${fmtDelta(data.deltas.points)}</div></div><div class="stat-tile"><div class="stat-label">Longest</div><div class="stat-value">${fmtNum(data.pb.max_duration_min, 0)}m</div><div class="stat-sub">${fmtDelta(data.deltas.duration_min)}</div></div><div class="stat-tile"><div class="stat-label">Max Cal</div><div class="stat-value flame">${fmtNum(data.pb.max_calories, 0)}</div><div class="stat-sub">${fmtDelta(data.deltas.calories)}</div></div><div class="stat-tile"><div class="stat-label">Sessions</div><div class="stat-value">${data.sessions_total}</div></div></div>`
    : `<div class="grid-4" style="margin-bottom:12px"><div class="stat-tile"><div class="stat-label">All-Time 1RM PB</div><div class="stat-value lime">${fmtNum(data.pb.max_e1rm)} kg</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.e1rm)}</div></div><div class="stat-tile"><div class="stat-label">Max Wt PB</div><div class="stat-value">${fmtNum(data.pb.max_weight)} kg</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.max_weight)}</div></div><div class="stat-tile"><div class="stat-label">Best Points</div><div class="stat-value flame">${fmtNum(data.pb.max_points)}</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.points)}</div></div><div class="stat-tile"><div class="stat-label">Sessions</div><div class="stat-value">${data.sessions_total}</div></div></div>`;

  const pills = metrics.map((m) => `<button class="btn-sm ${m.k === selectedStatsMetric ? "btn-primary" : ""}" data-smetric="${m.k}">${esc(m.label)}</button>`).join("");
  const rows = [...data.series].reverse().map((r) => isCardio
    ? `<tr><td class="mono">${esc(r.date)}</td><td>${fmtNum(r.duration_min, 0)}m</td><td>${fmtNum(r.calories, 0)}</td><td>${fmtNum(r.additional_weight)} kg</td><td class="mono">${fmtNum(r.points)}</td></tr>`
    : `<tr><td class="mono">${esc(r.date)}</td><td>${r.sets}</td><td>${r.reps}</td><td>${fmtNum(r.avg_weight)} / ${fmtNum(r.max_weight)} kg</td><td class="mono" style="color:var(--coral)">${fmtNum(r.e1rm)} kg</td><td class="mono">${fmtNum(r.points)}</td></tr>`
  ).join("");

  $("stationStatsBody").innerHTML = `
    ${pbGrid}
    ${renderProgressionCardHtml(data.progression, true)}
    <div class="ai-note" id="stationAiBox" style="margin-bottom:12px"></div>
    <div class="row" style="margin:12px 0 10px">${pills}</div>
    <div class="chart-box" style="margin-bottom:14px"><svg id="stationChart" class="chart-svg"></svg><div class="chart-tooltip" id="stationTooltip"></div></div>
    <div class="table-wrap">${data.series.length ? `<table class="data-table"><thead><tr>${isCardio ? "<th>Date</th><th>Duration</th><th>Cal</th><th>Add Wt</th><th>Points</th>" : "<th>Date</th><th>Sets</th><th>Reps</th><th>Avg / Max Wt</th><th>Est. 1RM</th><th>Points</th>"}</tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">No entries in this timeframe.</div>`}</div>`;

  const expBtn = $("stationStatsBody").querySelector(".explain-prog-btn");
  if (expBtn) {
    expBtn.onclick = async () => {
      expBtn.disabled = true; expBtn.textContent = "Explaining...";
      try {
        const res = await api("/api/ai/explain-progression", { station_id: st.id, language: selectedAiLang === "hi-IN" ? "hi-IN" : "enhi" });
        const box = $("stationAiBox");
        box.innerHTML = `${esc(res.text)} <span class="small muted">${res.cached ? "(cached)" : ""}</span><div style="margin-top:6px"><button type="button" class="btn-sm" id="listenProgBtn">🔊 Listen</button></div>`;
        box.classList.add("show");
        $("listenProgBtn").onclick = () => speakText(res.text, res.language, $("listenProgBtn"));
      } catch (err) { showToast(err.message, true); }
      finally { expBtn.disabled = false; expBtn.textContent = "✨ Explain in Hindi / Hinglish"; }
    };
  }
  $("stationStatsBody").querySelectorAll("[data-smetric]").forEach((b) => { b.onclick = () => { selectedStatsMetric = b.dataset.smetric; renderStationStats(data); }; });
  drawLineChart($("stationChart"), $("stationTooltip"), data.series.map((r) => ({ label: r.date, value: r[curM.k] })), curM.color, curM.unit);
}

// ---------------------------------------------------------------------------
// 1RM Calculator
// ---------------------------------------------------------------------------

function renderCalcPresets() {
  const strength = state.stations.filter((s) => s.mode === "strength");
  $("calcPresetStation").innerHTML = `<option value="">Load from station...</option>` + strength.map((s) => `<option value="${esc(s.id)}">${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)}${s.archived ? " [Archived]" : ""}</option>`).join("");
}
function updateCalc() {
  const w = Math.max(0, Number($("calcWeight").value) || 0);
  const add = Math.max(0, Number($("calcAddWeight").value) || 0);
  const reps = Math.max(1, Math.round(Number($("calcReps").value) || 1));
  const sets = Math.max(1, Math.round(Number($("calcSets").value) || 1));
  const total = w + add;
  const e1rm = reps === 1 ? total : total * (1 + reps / 30);
  $("calcResult1rm").textContent = `${fmtNum(e1rm)} kg`;
  $("calcResultPts").textContent = fmtNum(sets * total * (1 + reps / 30));
  $("calcZonesBody").innerHTML = [[95,"1–2 reps (Peak)"],[90,"2–4 reps (Max Strength)"],[85,"4–6 reps (Strength)"],[80,"6–8 reps (Strength/Size)"],[75,"8–10 reps (Hypertrophy)"],[70,"10–12 reps (Volume)"],[65,"12–15 reps (Endurance)"],[60,"15+ reps (Control)"]].map(([p, d]) => `<tr><td class="mono"><strong>${p}%</strong></td><td class="mono" style="color:var(--coral)">${fmtNum(e1rm * p / 100)} kg</td><td class="muted">${d}</td></tr>`).join("");
}
["calcWeight","calcAddWeight","calcReps","calcSets"].forEach((id) => $(id).addEventListener("input", updateCalc));
$("calcPresetStation").addEventListener("change", async (e) => {
  if (!e.target.value) return;
  try {
    const st = await api(`/api/stations/${encodeURIComponent(e.target.value)}/stats?timeframe=all`);
    if (st.latest?.entries?.length) {
      const en = st.latest.entries[st.latest.entries.length - 1];
      $("calcWeight").value = en.weight || 0; $("calcAddWeight").value = en.additional_weight || 0; $("calcReps").value = en.reps || 1; $("calcSets").value = en.sets || 3;
      updateCalc();
    }
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Settings, AI Settings, Backup, Snaps & Diary Assistant
// ---------------------------------------------------------------------------

function renderDataView() {
  if (document.activeElement !== $("nicknameInput")) $("nicknameInput").value = state.profile.nickname || "";
  if (document.activeElement !== $("bodyWeightInput")) $("bodyWeightInput").value = state.profile.body_weight_kg || 70;
  if (document.activeElement !== $("heightCmInput")) $("heightCmInput").value = state.profile.height_cm || 170;
  if (document.activeElement !== $("calTargetInput")) $("calTargetInput").value = state.profile.daily_cal_target || 450;
  if (document.activeElement !== $("strengthMetInput")) $("strengthMetInput").value = state.profile.strength_met || 5;
  if (document.activeElement !== $("freezeBalanceInput")) $("freezeBalanceInput").value = state.streaks.weekly.freezes_available;

  // AI Settings
  const ai = state.ai || {};
  $("aiEnabledToggle").checked = Boolean(ai.enabled);
  $("aiDeviceFallbackCheck").checked = Boolean(ai.device_tts_fallback);
  $("aiStatusSub").textContent = ai.ready
    ? `Ready · Cache: ${ai.cache_entries} entries, ${ai.cached_audio_files} audio files`
    : (!ai.enabled ? "AI disabled · 100% local offline mode" : "No API key · manual logging works offline");
  $("aiKeyMeta").textContent = ai.configured ? `Source: ${ai.key_source} (${ai.key_masked})` : "Source: none configured";
  if ($("settingsLangSelect")) {
    $("settingsLangSelect").innerHTML = (ai.languages || []).map((l) => `<option value="${esc(l.code)}" ${l.code === selectedAiLang ? "selected" : ""}>${esc(l.label)}</option>`).join("");
  }
  populateVoiceDropdown(selectedAiLang, ai.preferred_voice);

  // Gym Snaps Strip (Front Page)
  const snaps = state.snaps || [];
  $("snapGallery").innerHTML = !snaps.length
    ? `<button type="button" class="snap-viewfinder" id="snapEmptyTrigger"><div class="snap-vf-icon">📷</div><div style="text-align:left"><div style="font-weight:700;font-size:13.5px;color:var(--text)">Capture today's post-workout check-in</div><div class="small muted">Tap here or + Snap to save a photo &amp; shareable streak card</div></div></button>`
    : snaps.map((sn) => `<div class="snap-tile" data-snap="${esc(sn.id)}"><img src="${esc(sn.url)}" alt="${esc(sn.caption || "Snap")}" loading="lazy"/><button type="button" class="snap-mini-btn" style="left:6px;right:auto;color:#ff8e99" data-sndel="${esc(sn.id)}" title="Delete snap">×</button><button type="button" class="snap-mini-btn" data-snshare="${esc(sn.id)}" title="Share snap">↗</button><div class="snap-cap"><div class="mono" style="font-size:9.5px;color:#ffd166">${esc(sn.date)}</div>${esc(sn.caption || "")}</div></div>`).join("");
  if ($("snapEmptyTrigger")) $("snapEmptyTrigger").onclick = () => $("snapFileInput").click();
  $("snapGallery").querySelectorAll("[data-sndel]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm("Delete this gym snap?")) return;
      try {
        render(await api("/api/snaps/delete", { id: btn.dataset.sndel }));
        showToast("Snap deleted");
      } catch (err) { showToast(err.message, true); }
    };
  });
  $("snapGallery").querySelectorAll("[data-snshare]").forEach((btn) => { btn.onclick = (e) => { e.stopPropagation(); openShareModal(null, snaps.find((x) => x.id === btn.dataset.snshare)); }; });
  $("snapGallery").querySelectorAll(".snap-tile").forEach((t) => { t.onclick = () => openShareModal(null, snaps.find((x) => x.id === t.dataset.snap)); });

  // Diary Assistant Modal messages
  if (ai.ready) {
    const chat = state.chat || [];
    $("aiMessages").innerHTML = chat.length
      ? chat.map((m, i) => m.role === "user"
          ? `<div style="align-self:flex-end;background:var(--coral);color:#fff;padding:8px 12px;border-radius:11px;font-size:13px;max-width:85%">${esc(m.content)}</div>`
          : `<div style="align-self:flex-start;background:var(--surface-2);padding:8px 12px;border-radius:11px;font-size:13px;max-width:88%;white-space:pre-wrap">${esc(m.content)}<div style="margin-top:5px"><button class="btn-ghost btn-sm" style="min-height:24px;padding:2px 6px;font-size:11px" data-tts="${i}">Listen</button></div></div>`
        ).join("")
      : `<div class="small muted">Ask about your streak, PRs, or logged history.</div>`;
    $("aiMessages").querySelectorAll("[data-tts]").forEach((b) => { b.onclick = () => speakText(chat[Number(b.dataset.tts)].content, chat[Number(b.dataset.tts)].language || selectedAiLang, b); });
  }
}

$("openAssistantBtn").addEventListener("click", () => $("assistantModal").classList.add("open"));
$("closeAssistantBtn").addEventListener("click", () => $("assistantModal").classList.remove("open"));
$("settingsLangSelect").addEventListener("change", (e) => setUnifiedAiLanguage(e.target.value, true));
$("importModeSelect").addEventListener("change", () => {
  $("importJsonBtn").classList.toggle("btn-danger", $("importModeSelect").value === "replace");
});

$("saveProfileBtn").addEventListener("click", async () => {
  const nickname = $("nicknameInput").value.trim();
  const rawBw = Number($("bodyWeightInput").value);
  const rawHt = Number($("heightCmInput").value);
  const rawCal = Number($("calTargetInput").value);
  const rawMet = Number($("strengthMetInput").value);
  const rawFreezes = Number($("freezeBalanceInput").value);
  const adjusted =
    (!Number.isFinite(rawBw) || rawBw < 1 || rawBw > 300) ||
    (!Number.isFinite(rawHt) || rawHt < 80 || rawHt > 260) ||
    (!Number.isFinite(rawCal) || rawCal < 1 || rawCal > 10000) ||
    (!Number.isFinite(rawMet) || rawMet < 1 || rawMet > 15) ||
    (!Number.isFinite(rawFreezes) || rawFreezes < 0 || rawFreezes > 30);
  const bw = sanitizeNum($("bodyWeightInput").value, 1, 300, state?.profile?.body_weight_kg || 70);
  const ht = sanitizeNum($("heightCmInput").value, 80, 260, state?.profile?.height_cm || 170);
  const cal = Math.round(sanitizeNum($("calTargetInput").value, 1, 10000, state?.profile?.daily_cal_target || 450));
  const met = sanitizeNum($("strengthMetInput").value, 1, 15, state?.profile?.strength_met || 5);
  const freezes = Math.round(sanitizeNum($("freezeBalanceInput").value, 0, 30, state?.streaks?.weekly?.freezes_available ?? 2));
  $("bodyWeightInput").value = bw;
  $("heightCmInput").value = ht;
  $("calTargetInput").value = cal;
  $("strengthMetInput").value = met;
  $("freezeBalanceInput").value = freezes;
  try {
    render(await api("/api/profile", { nickname, body_weight_kg: bw, height_cm: ht, daily_cal_target: cal, strength_met: met, freezes_available: freezes }));
    showToast(adjusted ? "Profile saved (out-of-range values adjusted to safe limits)" : "Profile saved!");
  } catch (e) { showToast(e.message, true); }
});

if ($("exportJsonBtn")) {
  $("exportJsonBtn").addEventListener("click", (e) => { if (window.__ironlogExport && window.__ironlogExport("json")) e.preventDefault(); });
}
if ($("exportCsvBtn")) {
  $("exportCsvBtn").addEventListener("click", (e) => { if (window.__ironlogExport && window.__ironlogExport("csv")) e.preventDefault(); });
}

$("aiEnabledToggle").addEventListener("change", async () => {
  try {
    render(await api("/api/ai/settings", { enabled: $("aiEnabledToggle").checked }));
    showToast($("aiEnabledToggle").checked ? "Sarvam AI enabled" : "Sarvam AI disabled (offline mode)");
  } catch (e) { showToast(e.message, true); }
});
$("aiSaveSettingsBtn").addEventListener("click", async () => {
  const payload = {
    enabled: $("aiEnabledToggle").checked,
    preferred_language: selectedAiLang,
    preferred_voice: $("aiPrefVoice").value,
    device_tts_fallback: $("aiDeviceFallbackCheck").checked,
  };
  const keyVal = $("aiKeyInput").value.trim();
  if (keyVal) payload.api_key = keyVal;
  try {
    const res = await api("/api/ai/settings", payload);
    $("aiKeyInput").value = "";
    render(res);
    showToast("AI settings saved locally!");
  } catch (e) { showToast(e.message, true); }
});
$("aiClearKeyBtn").addEventListener("click", async () => {
  try {
    const res = await api("/api/ai/settings", { clear_api_key: true });
    $("aiKeyInput").value = "";
    render(res);
    showToast("Saved local API key cleared");
  } catch (e) { showToast(e.message, true); }
});
$("aiTestConnBtn").addEventListener("click", async () => {
  const btn = $("aiTestConnBtn"); btn.disabled = true; btn.textContent = "Testing...";
  try {
    const pendingKey = $("aiKeyInput").value.trim();
    if (pendingKey || $("aiEnabledToggle").checked !== Boolean(state?.ai?.enabled)) {
      const saveRes = await api("/api/ai/settings", {
        enabled: $("aiEnabledToggle").checked,
        preferred_language: selectedAiLang,
        preferred_voice: $("aiPrefVoice").value,
        device_tts_fallback: $("aiDeviceFallbackCheck").checked,
        ...(pendingKey ? { api_key: pendingKey } : {}),
      });
      $("aiKeyInput").value = "";
      render(saveRes);
    }
    const res = await api("/api/ai/test", {});
    showToast(`Connected! ${res.model} replied in ${res.latency_ms} ms`);
  } catch (e) { showToast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = "Test Connection"; }
});
$("aiClearCacheBtn").addEventListener("click", async () => {
  try {
    const res = await api("/api/ai/cache/clear", {});
    render(res);
    showToast(`Cleared ${res.cleared.cleared_entries} cached items & ${res.cleared.cleared_audio} audio files`);
  } catch (e) { showToast(e.message, true); }
});

$("importJsonBtn").addEventListener("click", async () => {
  const file = $("importFileInput").files[0];
  if (!file) { showToast("Choose a JSON backup file first.", true); return; }
  try {
    const parsed = JSON.parse(await file.text());
    const mode = $("importModeSelect").value;
    if (mode === "replace" && !confirm("Replace ALL local data?")) return;
    render(await api("/api/import/json", { mode, data: parsed }));
    $("importFileInput").value = "";
    showToast(`Backup imported (${mode})`);
  } catch (e) { showToast(e.message, true); }
});

$("uploadSnapBtn").addEventListener("click", () => $("snapFileInput").click());
$("autoCaptionSnapBtn").addEventListener("click", async () => {
  if (!pendingSnapFile) { showToast("Pick a snap photo first.", true); $("snapFileInput").click(); return; }
  try {
    const fd = new FormData(); fd.append("image", pendingSnapFile); fd.append("language", selectedAiLang);
    const res = await fetch("/api/ai/caption-snap", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed");
    $("snapCaptionInput").value = data.caption || "";
    showToast("Caption generated!");
  } catch (e) { showToast(e.message, true); }
});
$("snapFileInput").addEventListener("change", async (e) => {
  const rawFile = e.target.files[0]; if (!rawFile) return;
  const file = await compressImageFile(rawFile, 1080, 0.8);
  pendingSnapFile = file;
  let caption = $("snapCaptionInput").value.trim();
  if (!caption && state.ai?.ready) {
    try {
      const cfd = new FormData(); cfd.append("image", file); cfd.append("language", selectedAiLang);
      const cr = await fetch("/api/ai/caption-snap", { method: "POST", body: cfd });
      const cd = await cr.json();
      if (cr.ok && cd.caption) caption = cd.caption;
    } catch (_) {}
  }
  const fd = new FormData(); fd.append("image", file); fd.append("caption", caption);
  try {
    const res = await fetch("/api/snaps/upload", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Upload failed");
    render(data); $("snapCaptionInput").value = ""; $("snapFileInput").value = "";
    showToast("Gym snap saved!");
  } catch (err) { showToast(err.message, true); }
});

$("aiForm").addEventListener("submit", async (e) => {
  e.preventDefault(); const msg = $("aiInput").value.trim(); if (!msg) return;
  try { render(await api("/api/coach", { message: msg, language: selectedAiLang })); $("aiInput").value = ""; }
  catch (err) { showToast(err.message, true); }
});
$("clearAiChatBtn").addEventListener("click", async () => { try { render(await api("/api/coach/clear", {})); } catch (e) { showToast(e.message, true); } });
$("aiMicBtn").addEventListener("click", () => recordVoiceInto($("aiMicBtn"), (t) => { $("aiInput").value = t; }));

// ---------------------------------------------------------------------------
// 1080×1920 Shareable Story Card
// ---------------------------------------------------------------------------

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function loadImg(src) {
  return new Promise((resolve, reject) => { const img = new Image(); img.crossOrigin = "anonymous"; img.onload = () => resolve(img); img.onerror = reject; img.src = src; });
}

async function openShareModal(summary = null, snap = null) {
  $("shareModal").classList.add("open");
  const canvas = $("shareCanvas"), ctx = canvas.getContext("2d");
  const W = 1080, H = 1920;
  ctx.clearRect(0, 0, W, H);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0b0e12"); bg.addColorStop(0.5, "#151b22"); bg.addColorStop(1, "#090b0e");
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  const photo = snap || (state.snaps && state.snaps[0]);
  if (photo && photo.url) {
    try {
      const img = await loadImg(photo.url);
      const scale = Math.max(W / img.width, H / img.height);
      ctx.drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
      const scrim = ctx.createLinearGradient(0, 0, 0, H);
      scrim.addColorStop(0, "rgba(8,10,12,0.75)"); scrim.addColorStop(0.45, "rgba(8,10,12,0.22)"); scrim.addColorStop(0.8, "rgba(8,10,12,0.88)"); scrim.addColorStop(1, "rgba(8,10,12,0.96)");
      ctx.fillStyle = scrim; ctx.fillRect(0, 0, W, H);
    } catch (_) {}
  }
  ctx.fillStyle = "rgba(18,22,29,0.78)"; roundRect(ctx, 72, 96, 460, 74, 37); ctx.fill();
  ctx.strokeStyle = "rgba(240,100,73,0.75)"; ctx.lineWidth = 3; ctx.stroke();
  ctx.fillStyle = "#f06449"; ctx.font = "800 28px Inter, system-ui, sans-serif";
  ctx.fillText((state.profile.nickname ? `${state.profile.nickname.toUpperCase()} · ` : "") + "IRONLOG", 112, 143);
  const st = state.streaks, info = st[st.mode || "weekly"];
  const cy = photo ? 1160 : 680;
  ctx.fillStyle = "rgba(18,60,54,0.86)"; roundRect(ctx, 72, cy, W - 144, 390, 42); ctx.fill();
  ctx.strokeStyle = "rgba(244,201,93,0.78)"; ctx.lineWidth = 4; ctx.stroke();
  ctx.font = "800 124px Inter, system-ui, sans-serif"; ctx.fillStyle = info.status === "frozen" ? "#6db4e8" : "#f4c95d";
  ctx.fillText(`${info.status === "frozen" ? "❄️" : info.status === "expiring" ? "⏳" : "🔥"} ${info.streak}`, 124, cy + 168);
  ctx.font = "800 44px Inter, system-ui, sans-serif"; ctx.fillStyle = "#f5f2eb";
  ctx.fillText(st.mode === "weekly" ? "WEEK STREAK" : "DAY STREAK", 130, cy + 240);
  const ts = summary || state.dashboard.last_workout;
  ctx.font = "600 30px ui-monospace, monospace"; ctx.fillStyle = "#6fd3b5";
  ctx.fillText(ts ? `${fmtNum(ts.total_points)} PTS · ${fmtShortDur(ts.duration_sec)} · ${ts.total_sets} SETS` : `BEST ${info.best}${st.mode === "weekly" ? "W" : "D"}`, 130, cy + 318);
  lastShareBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
$("closeShareModalBtn").addEventListener("click", () => $("shareModal").classList.remove("open"));
$("nativeShareBtn").addEventListener("click", async () => {
  if (!lastShareBlob) return;
  const f = new File([lastShareBlob], "ironlog-streak.png", { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ title: "IronLog", files: [f] }); return; } catch (_) {} }
  const u = URL.createObjectURL(lastShareBlob), a = document.createElement("a"); a.href = u; a.download = f.name; a.click(); URL.revokeObjectURL(u);
});
$("downloadShareBtn").addEventListener("click", () => { if (!lastShareBlob) return; const u = URL.createObjectURL(lastShareBlob), a = document.createElement("a"); a.href = u; a.download = "ironlog-streak.png"; a.click(); URL.revokeObjectURL(u); });
$("copyShareBtn").addEventListener("click", async () => {
  if (!lastShareBlob || !navigator.clipboard || typeof ClipboardItem === "undefined") { showToast("Use Download instead.", true); return; }
  try { await navigator.clipboard.write([new ClipboardItem({ "image/png": lastShareBlob })]); showToast("Copied!"); } catch (_) { showToast("Copy failed.", true); }
});

// ---------------------------------------------------------------------------
// Conversational Voice Workout Agent (Saaras STT -> Sarvam 105B -> State -> Bulbul TTS)
// ---------------------------------------------------------------------------
let restCountdownEndMs = null;
let vaState = "idle"; // idle | listening | processing | speaking | error
let vaMuted = false;
let vaRecorder = null;
let vaStream = null;
let vaChunks = [];
let vaAbort = null;
let vaWorkoutType = null;
let vaCurrentStationId = null;
let vaSkippedIds = new Set();
let vaLastUndo = null;
let vaLastTranscriptKey = "";
let vaLastTranscriptTs = 0;

if ($("startRest90Btn")) {
  $("startRest90Btn").addEventListener("click", () => {
    restCountdownEndMs = Date.now() + 90000;
    if ($("stopRestBtn")) $("stopRestBtn").style.display = "inline-flex";
    showToast("90s rest timer started");
  });
}
if ($("stopRestBtn")) {
  $("stopRestBtn").addEventListener("click", () => {
    restCountdownEndMs = null;
    $("stopRestBtn").style.display = "none";
    showToast("Rest timer stopped");
  });
}

// Persistent Rock voice + chat history (stored locally)
const ROCK_HIST_KEY = "ironlog_rock_history_v1";
let vaHistory = [];
try { vaHistory = JSON.parse(localStorage.getItem(ROCK_HIST_KEY) || "[]"); if (!Array.isArray(vaHistory)) vaHistory = []; } catch (_) { vaHistory = []; }

function renderVaHistory() {
  const box = $("vaChatHistory");
  if (!box) return;
  if (!vaHistory.length) {
    box.innerHTML = `<div class="va-msg rock"><span class="va-msg-meta">Ronnie · Coach</span>Yeah buddy! I'm Ronnie — light weight, baby! Tap my avatar to talk hands-free, or type below to log sets, start timers, or ask where anything is in IronLog.</div>`;
    return;
  }
  box.innerHTML = vaHistory.slice(-24).map((m) =>
    `<div class="va-msg ${m.role === "user" ? "user" : "rock"}"><span class="va-msg-meta">${m.role === "user" ? (m.via === "voice" ? "You · Voice" : "You") : "Ronnie · Coach"}</span>${esc(m.text)}</div>`
  ).join("");
  box.scrollTop = box.scrollHeight;
}

function pushVaMessage(role, text, via = "chat") {
  const clean = String(text || "").trim();
  if (!clean) return;
  vaHistory.push({ role, text: clean, via, ts: Date.now() });
  if (vaHistory.length > 40) vaHistory = vaHistory.slice(-40);
  try { localStorage.setItem(ROCK_HIST_KEY, JSON.stringify(vaHistory)); } catch (_) {}
  renderVaHistory();
}

function setVoiceState(nextState, transcript = null, reply = null) {
  vaState = nextState;
  const dock = $("voiceAgentDock");
  if (!dock) return;
  dock.dataset.vstate = nextState;
  const labels = { idle: "Ready", listening: "Listening…", processing: "Thinking…", speaking: "Speaking…", error: "Error" };
  if ($("vaStatePill")) $("vaStatePill").textContent = labels[nextState] || nextState;
  const avatar = $("vaAvatarSvg");
  const ico = $("vaMicIco");
  if (avatar && ico) {
    const showAvatar = nextState === "idle" || nextState === "speaking";
    avatar.style.display = showAvatar ? "block" : "none";
    ico.style.display = showAvatar ? "none" : "inline";
    ico.textContent = nextState === "listening" ? "⏹" : nextState === "processing" ? "⏳" : "!";
  }
  if ($("vaCancelBtn")) $("vaCancelBtn").style.display = (nextState === "listening" || nextState === "processing" || nextState === "speaking") ? "inline-flex" : "none";
  if (transcript !== null && $("vaTranscript")) $("vaTranscript").textContent = transcript;
  if (reply !== null && $("vaReply")) $("vaReply").textContent = reply;
  updateVaContextChip();
}

function updateVaContextChip() {
  const chip = $("vaContextChip");
  if (!chip) return;
  const sess = state?.active_session;
  if (!sess) {
    chip.textContent = 'Say "Start my pull workout"';
    return;
  }
  const curSt = state.stations.find((s) => s.id === vaCurrentStationId);
  const parts = [];
  if (vaWorkoutType) parts.push(`${vaWorkoutType.toUpperCase()}`);
  if (curSt) parts.push(curSt.name);
  parts.push(`${sess.total_sets || 0} sets`);
  chip.textContent = parts.join(" · ");
}

function buildAgentContext() {
  const sess = state?.active_session;
  const activeStations = (state?.stations || []).filter((s) => !s.archived);
  const entries = sess?.entries || [];
  const last = entries.length ? entries[entries.length - 1] : null;
  const touched = [...new Set(entries.map((e) => e.station_id))];
  const remaining = activeStations.filter((s) => !touched.includes(s.id) && !vaSkippedIds.has(s.id)).map((s) => s.name);
  const remRest = restCountdownEndMs && restCountdownEndMs > Date.now() ? Math.ceil((restCountdownEndMs - Date.now()) / 1000) : 0;

  // Cross-session memory for Ronnie (last 5 workouts, PRs, plateaus, streak & rest status)
  const recent = (state?.recent_sessions || []).slice(0, 5).map((r) => ({
    date: r.date,
    sets: r.total_sets,
    stations: [...new Set((r.entries || []).map((e) => e.station_name))].slice(0, 4),
  }));
  // Merge PRs across BOTH completed sessions AND active session entries (so just-logged sets count immediately!)
  const prMap = {};
  (state?.insights?.station_pbs || []).forEach((p) => {
    prMap[p.station_id] = {
      station: p.name,
      best_1rm: p.pb?.max_e1rm || 0,
      best_wt: p.pb?.max_weight || 0,
      status: p.progression_status || "—",
    };
  });
  (sess?.entries || []).forEach((e) => {
    if (e.mode !== "strength") return;
    const prev = prMap[e.station_id] || { station: e.station_name || e.exercise_name, best_1rm: 0, best_wt: 0, status: "Active" };
    const totW = (e.weight || 0) + (e.additional_weight || 0);
    if (totW > prev.best_wt) prev.best_wt = totW;
    if ((e.e1rm || 0) > prev.best_1rm) prev.best_1rm = e.e1rm;
    prMap[e.station_id] = prev;
  });
  const prs = Object.values(prMap).slice(0, 12);
  const plateaus = Object.values(state?.progressions || {})
    .filter((p) => p && (p.status === "Potential Plateau" || p.status === "Recent Decline"))
    .slice(0, 4)
    .map((p) => ({ station: p.station_name || p.station_id, status: p.status, next: p.suggested_target }));
  const recentMuscleCounts = {};
  (state?.recent_sessions || []).slice(0, 5).forEach((r) => {
    (r.entries || []).forEach((e) => {
      const st = state.stations.find((x) => x.id === e.station_id);
      (st?.primary_muscles || []).forEach((m) => { recentMuscleCounts[m] = (recentMuscleCounts[m] || 0) + (e.sets || 1); });
    });
  });
  const wkStreak = state?.streaks?.weekly;
  return {
    active_workout: Boolean(sess),
    workout_type: vaWorkoutType,
    current_exercise_id: vaCurrentStationId || last?.station_id || null,
    current_exercise_name: state?.stations?.find((s) => s.id === (vaCurrentStationId || last?.station_id))?.name || null,
    last_entry: last ? { station_id: last.station_id, station_name: last.station_name, exercise_name: last.exercise_name || last.station_name, weight: last.weight, reps: last.reps, sets: last.sets, mode: last.mode } : null,
    total_sets: sess?.total_sets || 0,
    completed_exercises: touched.map((id) => state?.stations?.find((s) => s.id === id)?.name).filter(Boolean),
    remaining_exercises: remaining.slice(0, 8),
    rest_timer_remaining_sec: remRest,
    streak_weeks: wkStreak ? `${wkStreak.streak} (${wkStreak.status})` : "0",
    recent_sessions: recent,
    recent_muscle_sets: recentMuscleCounts,
    personal_records: prs,
    plateau_alerts: plateaus,
  };
}

// Pre-cached instant IndexedDB audio store for Bulbul TTS (0ms replay, works offline!)
const TTS_CACHE_DB = "ironlog_tts_cache_v1";
const TTS_CACHE_STORE = "clips";
function openTtsCacheDb() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return reject(new Error("No IndexedDB"));
    const req = indexedDB.open(TTS_CACHE_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(TTS_CACHE_STORE)) req.result.createObjectStore(TTS_CACHE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function getCachedTtsBlob(key) {
  try {
    const db = await openTtsCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(TTS_CACHE_STORE, "readonly");
      const r = tx.objectStore(TTS_CACHE_STORE).get(key);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    });
  } catch (_) { return null; }
}
async function putCachedTtsBlob(key, blob) {
  try {
    const db = await openTtsCacheDb();
    await new Promise((resolve) => {
      const tx = db.transaction(TTS_CACHE_STORE, "readwrite");
      tx.objectStore(TTS_CACHE_STORE).put(blob, key);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch (_) {}
}
function b64ToBlob(b64, mime = "audio/mpeg") {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function stopAgentSpeech() {
  const p = $("ttsPlayer");
  if (p) { p.pause(); p.currentTime = 0; }
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
}

async function speakAgent(text) {
  const clean = String(text || "").trim();
  if (!clean) { setVoiceState("idle"); return; }
  pushVaMessage("rock", clean, "voice");
  if (vaMuted) { setVoiceState("idle", null, clean); return; }
  stopAgentSpeech();
  setVoiceState("speaking", null, clean);
  const lang = state?.ai?.preferred_language || state?.profile?.ai_settings?.preferred_language || "en-IN";
  const cacheable = clean.length <= 160;
  const cacheKey = `${lang}:${clean.toLowerCase()}`;
  const p = $("ttsPlayer");

  // 1. Instant IndexedDB cache hit (0ms latency, zero API call, works offline!)
  if (cacheable) {
    const cachedBlob = await getCachedTtsBlob(cacheKey);
    if (cachedBlob) {
      const objUrl = URL.createObjectURL(cachedBlob);
      p.src = objUrl;
      await new Promise((resolve) => {
        p.onended = resolve;
        p.onerror = resolve;
        p.play().catch(resolve);
      });
      URL.revokeObjectURL(objUrl);
      if (vaState === "speaking") setVoiceState("idle");
      return;
    }
  }

  // 2. Fetch from Sarvam Bulbul TTS & cache locally for next time
  try {
    const res = await api("/api/tts", { text: clean, language: lang });
    if (res && res.audio) {
      const mime = res.mime || "audio/mpeg";
      if (cacheable) {
        try { await putCachedTtsBlob(cacheKey, b64ToBlob(res.audio, mime)); } catch (_) {}
      }
      p.src = `data:${mime};base64,${res.audio}`;
      await new Promise((resolve) => {
        p.onended = resolve;
        p.onerror = resolve;
        p.play().catch(resolve);
      });
      if (vaState === "speaking") setVoiceState("idle");
      return;
    }
  } catch (_) { /* fall back to browser TTS */ }
  try {
    if ("speechSynthesis" in window) {
      await new Promise((resolve) => {
        const u = new SpeechSynthesisUtterance(clean);
        u.lang = lang === "hi-IN" ? "hi-IN" : "en-IN";
        u.onend = resolve;
        u.onerror = resolve;
        window.speechSynthesis.speak(u);
      });
    }
  } catch (_) {}
  if (vaState === "speaking") setVoiceState("idle");
}

function pickNextStation(skipCurrent = false) {
  const activeStations = (state?.stations || []).filter((s) => !s.archived && !vaSkippedIds.has(s.id));
  if (!activeStations.length) return null;
  if (!vaCurrentStationId) return activeStations[0];
  const idx = activeStations.findIndex((s) => s.id === vaCurrentStationId);
  if (skipCurrent) vaSkippedIds.add(vaCurrentStationId);
  const pool = (state?.stations || []).filter((s) => !s.archived && !vaSkippedIds.has(s.id));
  if (!pool.length) return null;
  return pool[(idx + 1) % pool.length];
}

// Confidence-based voice sanity check (catches noisy-gym mishearings like 60 <-> 16 kg!)
const TEEN_TY_PAIRS = { 13: 30, 30: 13, 14: 40, 40: 14, 15: 50, 50: 15, 16: 60, 60: 16, 17: 70, 70: 17, 18: 80, 80: 18, 19: 90, 90: 19 };

function getPrevWeightForStation(st) {
  const sess = state?.active_session;
  const matchInSess = [...(sess?.entries || [])].reverse().find((e) => e.station_id === st.id && e.mode === "strength");
  if (matchInSess && matchInSess.weight > 0) return Number(matchInSess.weight);
  const progWt = state?.progressions?.[st.id]?.latest?.max_weight;
  if (progWt && progWt > 0) return Number(progWt);
  const pb = (state?.insights?.station_pbs || []).find((p) => p.station_id === st.id);
  if (pb?.pb?.max_weight > 0) return Number(pb.pb.max_weight);
  return null;
}

function checkVoiceSetSanity(action, st) {
  if (!st || st.mode === "cardio") return null;
  const w = Number(action.weight_kg);
  const r = Number(action.reps);
  const sets = Number(action.sets || 1);
  if (!Number.isFinite(w) || w < 0) return { reason: "Weight looks invalid — please verify.", alts: [] };
  if (w > 350) return { reason: `${w} kg is unusually heavy — did you mean ${Math.round(w / 10)} kg?`, alts: [Math.round(w / 10), w] };
  if (r > 40) return { reason: `${r} reps sounds really high — did you mean to log that?`, alts: [], kind: "reps" };
  if (sets > 12) return { reason: `${sets} sets in one log is high — confirm to continue.`, alts: [], kind: "sets" };

  const prev = getPrevWeightForStation(st);
  if (prev !== null && prev >= 15 && w > 0) {
    // Direct teen/ty confusion check (e.g., 60 vs 16 kg)
    const twin = TEEN_TY_PAIRS[Math.round(w)];
    if (twin !== undefined && Math.abs(twin - prev) < Math.abs(w - prev) && Math.abs(w - prev) >= 15) {
      return {
        reason: `Last time on ${st.name} was ${prev} kg. Did you say ${twin} kg or ${w} kg?`,
        alts: [twin, w],
      };
    }
    // Large sudden jump or drop (>45% AND >= 15 kg difference)
    const diff = Math.abs(w - prev);
    if (diff >= 15 && diff / prev > 0.45) {
      return {
        reason: `Big jump from ${prev} kg → ${w} kg on ${st.name}. Confirm weight:`,
        alts: [w, prev],
      };
    }
  }
  return null;
}

function showVaConfirmBox(question, chips) {
  const box = $("vaConfirmBox");
  if (!box) return;
  if ($("voiceAgentDock")) $("voiceAgentDock").classList.add("panel-open");
  box.innerHTML = `<div class="va-confirm-q">⚠️ ${esc(question)}</div><div class="va-confirm-chips">${chips.map((c, i) => `<button type="button" class="${i === 0 ? "btn-primary" : "btn-sm"}" data-vachip="${i}">${esc(c.label)}</button>`).join("")}</div>`;
  box.style.display = "flex";
  box.querySelectorAll("[data-vachip]").forEach((b) => {
    b.onclick = () => {
      box.style.display = "none";
      chips[Number(b.dataset.vachip)].onClick();
    };
  });
}

function hideVaConfirmBox() {
  const box = $("vaConfirmBox");
  if (box) { box.style.display = "none"; box.innerHTML = ""; }
}

async function commitVoiceLogSet(action, st, overrideWeight = null) {
  vaCurrentStationId = st.id;
  const body = { station_id: st.id };
  if (action.exercise && action.exercise.toLowerCase() !== st.name.toLowerCase()) {
    body.exercise_name = action.exercise;
  }
  if (st.mode === "cardio") {
    body.duration_min = action.duration_min || 10;
    body.calories = action.calories || 0;
  } else {
    body.sets = action.sets || 1;
    body.reps = action.reps;
    body.weight = overrideWeight !== null ? overrideWeight : action.weight_kg;
    if (action.rpe) body.rpe = action.rpe;
  }
  const res = await api("/api/sessions/entry", body);
  render(res);
  const e = res.logged_entry;
  vaLastUndo = { type: "delete_entry", sessionId: res.active_session.id, entryId: e.id };
  if ($("vaUndoBtn")) $("vaUndoBtn").style.display = "inline-flex";
  const spoken = overrideWeight !== null
    ? `Logged ${e.station_name}, ${e.weight} kg, ${e.reps} reps. Yeah buddy!`
    : (action.response || (st.mode === "cardio" ? `Logged ${e.duration_min} minutes on ${e.station_name}.` : `Logged ${e.station_name}, ${e.weight} kg, ${e.reps} reps.`));
  showToast(spoken);
  await speakAgent(spoken);
}

async function executeAgentAction(action, skipSanity = false) {
  const intent = action.intent;
  let spoken = action.response || "";
  hideVaConfirmBox();

  if (intent === "start_workout") {
    if (action.workout_type) vaWorkoutType = action.workout_type;
    if (!state.active_session) {
      const res = await api("/api/sessions/start", {});
      render(res);
    }
    vaSkippedIds.clear();
    if (!spoken) spoken = vaWorkoutType ? `Yeah buddy! Started your ${vaWorkoutType} workout. Light weight, baby!` : "Yeah buddy! Workout started. Light weight, baby!";
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "log_set") {
    if (!state.active_session) {
      render(await api("/api/sessions/start", {}));
    }
    const st = state.stations.find((s) => s.id === action.station_id);
    if (!st) {
      spoken = action.response || "I couldn't find that station. Please add it or pick one.";
      await speakAgent(spoken);
      return;
    }
    if (!skipSanity) {
      const issue = checkVoiceSetSanity(action, st);
      if (issue) {
        const chips = [];
        (issue.alts || []).forEach((wt) => {
          chips.push({ label: `${wt} kg`, onClick: () => commitVoiceLogSet(action, st, wt) });
        });
        if (!chips.length) {
          chips.push({ label: `Confirm ${action.weight_kg} kg × ${action.reps}`, onClick: () => commitVoiceLogSet(action, st) });
        }
        chips.push({ label: "Edit", onClick: () => openVoiceConfirmModal(vaLastTranscriptKey || st.name, { station_id: st.id, station_label: st.name, mode: st.mode, sets: action.sets || 1, reps: action.reps || 10, weight: action.weight_kg, rpe: action.rpe, ambiguous: true, ambiguity_reason: issue.reason }) });
        chips.push({ label: "Cancel", onClick: () => { setVoiceState("idle", null, "Cancelled — nothing logged."); } });
        showVaConfirmBox(issue.reason, chips);
        await speakAgent(issue.reason);
        return;
      }
    }
    await commitVoiceLogSet(action, st);
    return;
  }

  if (intent === "update_last_set") {
    const sess = state.active_session;
    if (!sess || !sess.entries?.length) {
      await speakAgent("No logged set to update yet.");
      return;
    }
    const prev = { ...sess.entries[sess.entries.length - 1] };
    const patch = { session_id: sess.id, entry_id: prev.id };
    if (action.weight_kg !== null && action.weight_kg !== undefined) patch.weight = action.weight_kg;
    if (action.reps !== null && action.reps !== undefined) patch.reps = action.reps;
    if (action.rpe !== null && action.rpe !== undefined) patch.rpe = action.rpe;
    if (action.duration_min !== null && action.duration_min !== undefined) patch.duration_min = action.duration_min;
    const res = await api("/api/sessions/entry/update", patch);
    render(res);
    vaLastUndo = { type: "restore_entry", sessionId: sess.id, entryId: prev.id, snapshot: prev };
    if ($("vaUndoBtn")) $("vaUndoBtn").style.display = "inline-flex";
    const u = res.updated_entry;
    if (!spoken) spoken = `Updated last set to ${u.weight} kg, ${u.reps} reps.`;
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "undo_last_set") {
    const sess = state.active_session;
    if (!sess || !sess.entries?.length) {
      await speakAgent("Nothing to undo.");
      return;
    }
    const last = sess.entries[sess.entries.length - 1];
    const res = await api("/api/sessions/entry/delete", { session_id: sess.id, entry_id: last.id });
    render(res);
    vaLastUndo = null;
    if ($("vaUndoBtn")) $("vaUndoBtn").style.display = "none";
    if (!spoken) spoken = `Removed last ${last.station_name} set.`;
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "start_rest_timer") {
    const sec = Math.max(5, Math.min(600, action.rest_seconds || 90));
    restCountdownEndMs = Date.now() + sec * 1000;
    if ($("stopRestBtn")) $("stopRestBtn").style.display = "inline-flex";
    if (!spoken) spoken = `Rest timer running for ${sec} seconds.`;
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "stop_rest_timer") {
    restCountdownEndMs = null;
    if ($("stopRestBtn")) $("stopRestBtn").style.display = "none";
    if (!spoken) spoken = "Rest timer stopped.";
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "next_exercise" || intent === "skip_exercise") {
    const nxt = pickNextStation(intent === "skip_exercise");
    if (nxt) {
      vaCurrentStationId = nxt.id;
      const el = document.querySelector(`[data-logst="${CSS.escape(nxt.id)}"]`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (!spoken) spoken = `Moving to ${nxt.name}.`;
    } else {
      spoken = "No more stations left in this session.";
    }
    showToast(spoken);
    await speakAgent(spoken);
    return;
  }

  if (intent === "workout_status") {
    const sess = state.active_session;
    if (!spoken) {
      if (!sess) {
        spoken = "No workout is active right now.";
      } else {
        const mins = Math.max(1, Math.round(getClientSessionSec(sess) / 60));
        spoken = `You have logged ${sess.total_sets} sets across ${sess.exercise_count} stations in ${mins} minutes.`;
      }
    }
    await speakAgent(spoken);
    return;
  }

  if (intent === "finish_workout") {
    const sess = state.active_session;
    if (!sess) {
      await speakAgent("No active workout to finish.");
      return;
    }
    if (!sess.entries?.length) {
      await speakAgent("Log at least one set before finishing, or tap Discard.");
      return;
    }
    // Snapshot previous PBs to call out any brand-new PRs in this session!
    const prevBest1rm = {};
    (state.insights?.station_pbs || []).forEach((p) => { if (p.pb?.max_e1rm) prevBest1rm[p.station_id] = p.pb.max_e1rm; });
    const res = await api("/api/sessions/end", {});
    render(res);
    showSummaryModal(res.summary);
    restCountdownEndMs = null;
    vaWorkoutType = null;
    vaCurrentStationId = null;
    vaSkippedIds.clear();
    vaLastUndo = null;
    if ($("vaUndoBtn")) $("vaUndoBtn").style.display = "none";
    const s = res.summary;
    const newPrs = [];
    (s.entries || []).forEach((e) => {
      if (e.mode === "strength" && e.e1rm && (!prevBest1rm[e.station_id] || e.e1rm > prevBest1rm[e.station_id])) {
        if (!newPrs.some((p) => p.sid === e.station_id)) newPrs.push({ sid: e.station_id, name: e.exercise_name || e.station_name, val: e.e1rm });
      }
    });
    const prCallout = newPrs.length ? ` Light weight, baby! New PR on ${newPrs[0].name}: ${fmtNum(newPrs[0].val)} kg 1RM!` : "";
    const recap = `Yeah buddy! Workout complete — ${s.total_sets} sets across ${s.exercise_count} stations in ${Math.max(1, Math.round(s.duration_sec / 60))} minutes.${prCallout}`;
    showToast(newPrs.length ? `New PR on ${newPrs[0].name}!` : "Workout completed!");
    await speakAgent(recap);
    return;
  }

  // clarification | unknown
  await speakAgent(spoken || "Sorry, I didn't catch that. Try saying log bench press 60 kg 10 reps.");
}

async function processAgentTranscript(transcript, via = "voice") {
  const clean = String(transcript || "").trim();
  if (!clean) { setVoiceState("idle"); return; }
  // Duplicate-transcript guard (4-second window)
  const key = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (key && key === vaLastTranscriptKey && Date.now() - vaLastTranscriptTs < 4000) {
    setVoiceState("idle", `"${clean}"`, "Ignored duplicate command.");
    return;
  }
  vaLastTranscriptKey = key;
  vaLastTranscriptTs = Date.now();
  pushVaMessage("user", clean, via);
  if ($("voiceAgentDock")) $("voiceAgentDock").classList.add("panel-open");

  setVoiceState("processing", `"${clean}"`, "Understanding command…");
  if (vaAbort) vaAbort.abort();
  vaAbort = new AbortController();
  const lang = state?.ai?.preferred_language || state?.profile?.ai_settings?.preferred_language || "en-IN";
  try {
    const res = await api("/api/ai/voice-agent", { transcript: clean, language: lang, context: buildAgentContext() }, { signal: vaAbort.signal });
    await executeAgentAction(res.action);
  } catch (err) {
    if (err.name === "AbortError") { setVoiceState("idle"); return; }
    setVoiceState("error", `"${clean}"`, err.message || "Voice agent error");
    showToast(err.message || "Voice agent error", true);
  } finally {
    vaAbort = null;
  }
}

async function stopAgentRecording(cancel = false) {
  if (vaRecorder && vaRecorder.state === "recording") {
    if (cancel) vaChunks = [];
    vaRecorder.stop();
  }
  if (vaStream) { vaStream.getTracks().forEach((t) => t.stop()); vaStream = null; }
  if (cancel) {
    stopAgentSpeech();
    if (vaAbort) vaAbort.abort();
    setVoiceState("idle", "Cancelled.", "");
  }
}

if ($("vaMicBtn")) {
  $("vaMicBtn").addEventListener("click", async () => {
    // Echo guard: stop speaking instead of recording own output
    if (vaState === "speaking") {
      stopAgentSpeech();
      setVoiceState("idle");
      return;
    }
    if (vaState === "listening") {
      stopAgentRecording(false);
      return;
    }
    if (vaState === "processing") return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setVoiceState("error", "Microphone not supported in this browser.", "Use manual logging below.");
      return;
    }
    try {
      stopAgentSpeech();
      vaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      vaChunks = [];
      vaRecorder = new MediaRecorder(vaStream);
      vaRecorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) vaChunks.push(ev.data); };
      vaRecorder.onstop = async () => {
        const blobs = vaChunks.slice();
        vaChunks = [];
        if (!blobs.length) { if (vaState === "listening") setVoiceState("idle"); return; }
        setVoiceState("processing", "Transcribing with Sarvam Saaras…", "");
        try {
          const mimeRaw = (vaRecorder.mimeType || blobs[0].type || "audio/webm").toLowerCase();
          const ext = mimeRaw.includes("mp4") ? "mp4" : mimeRaw.includes("ogg") ? "ogg" : mimeRaw.includes("wav") ? "wav" : "webm";
          const audioBlob = new Blob(blobs, { type: mimeRaw.split(";")[0] || `audio/${ext}` });
          const fd = new FormData();
          fd.append("audio", audioBlob, `command.${ext}`);
          const res = await fetch("/api/transcribe", { method: "POST", body: fd });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Transcription failed");
          await processAgentTranscript(data.transcript);
        } catch (err) {
          setVoiceState("error", "Could not transcribe audio.", err.message);
          showToast(err.message, true);
        }
      };
      vaRecorder.start();
      setVoiceState("listening", "Listening… tap mic again when done.", "");
    } catch (err) {
      setVoiceState("error", "Microphone access denied.", "Allow mic permission or log manually.");
      showToast("Microphone permission denied.", true);
    }
  });
}
if ($("vaMuteBtn")) {
  $("vaMuteBtn").addEventListener("click", () => {
    vaMuted = !vaMuted;
    $("vaMuteBtn").textContent = vaMuted ? "🔇" : "🔊";
    if (vaMuted) stopAgentSpeech();
    showToast(vaMuted ? "Voice replies muted" : "Voice replies unmuted");
  });
}
if ($("vaCancelBtn")) {
  $("vaCancelBtn").addEventListener("click", () => stopAgentRecording(true));
}
if ($("vaUndoBtn")) {
  $("vaUndoBtn").addEventListener("click", async () => {
    if (!vaLastUndo) return;
    try {
      if (vaLastUndo.type === "delete_entry") {
        render(await api("/api/sessions/entry/delete", { session_id: vaLastUndo.sessionId, entry_id: vaLastUndo.entryId }));
      } else if (vaLastUndo.type === "restore_entry" && vaLastUndo.snapshot) {
        const snap = vaLastUndo.snapshot;
        render(await api("/api/sessions/entry/update", { session_id: vaLastUndo.sessionId, entry_id: vaLastUndo.entryId, sets: snap.sets, reps: snap.reps, weight: snap.weight, additional_weight: snap.additional_weight, rpe: snap.rpe, duration_min: snap.duration_min, calories: snap.calories }));
      }
      vaLastUndo = null;
      $("vaUndoBtn").style.display = "none";
      setVoiceState("idle", null, "Last voice action undone.");
      showToast("Undone!");
    } catch (err) { showToast(err.message, true); }
  });
}

if ($("vaChatToggleBtn")) {
  $("vaChatToggleBtn").addEventListener("click", () => {
    const dock = $("voiceAgentDock");
    if (!dock) return;
    dock.classList.toggle("panel-open");
    renderVaHistory();
    if (dock.classList.contains("panel-open") && $("vaTextInput")) $("vaTextInput").focus();
  });
}
if ($("vaClosePanelBtn")) {
  $("vaClosePanelBtn").addEventListener("click", () => {
    if ($("voiceAgentDock")) $("voiceAgentDock").classList.remove("panel-open");
  });
}
if ($("vaClearBtn")) {
  $("vaClearBtn").addEventListener("click", () => {
    vaHistory = [];
    try { localStorage.removeItem(ROCK_HIST_KEY); } catch (_) {}
    renderVaHistory();
    showToast("Ronnie chat cleared");
  });
}
if ($("vaChatForm")) {
  $("vaChatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const inp = $("vaTextInput");
    const txt = (inp?.value || "").trim();
    if (!txt) return;
    inp.value = "";
    await processAgentTranscript(txt, "chat");
  });
}

// Boot
renderVaHistory();
updateCalc();
api("/api/state").then(render).catch((err) => showToast(err.message, true));
