"use strict";

let state = null;
let currentTab = "home";
let timerInterval = null;
let selectedStatsStation = "";
let selectedStatsTf = "all";
let selectedStatsMetric = "e1rm";
let selectedPointsMode = "total_points";
let selectedAiLang = localStorage.getItem("diary_lang") || "en-IN";
let lastSummary = null;
let lastSummaryRecap = "";
let lastShareBlob = null;
let pendingSnapFile = null;
let activeRecorder = null;
let toastTimer = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function showToast(msg, isErr = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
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

async function api(path, body = null) {
  const opts = body !== null
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" };
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  if (tab === "insights" && state) {
    renderInsights();
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelectorAll("[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});
document.querySelectorAll("[data-goto]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.goto));
});
$("activePill").addEventListener("click", () => switchTab("workout"));

// ---------------------------------------------------------------------------
// Render Orchestrator
// ---------------------------------------------------------------------------

function playAudioB64(tts) {
  if (!tts || !tts.audio) return;
  const p = $("ttsPlayer");
  p.src = `data:${tts.mime || "audio/mpeg"};base64,${tts.audio}`;
  p.play().catch(() => {});
}

async function speakText(text, lang = selectedAiLang, btn = null) {
  if (!text) return;
  const old = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "Loading..."; }
  try {
    const res = await api("/api/tts", { text, language: lang });
    playAudioB64(res);
  } catch (err) {
    showToast(err.message, true);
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

function render(next) {
  state = next;
  const nick = (state.profile.nickname || "").trim();
  $("headerTitle").textContent = nick ? `${nick}'s IronLog` : "IronLog";
  $("homeGreeting").textContent = nick ? `Hey ${nick}, ready to train?` : "Ready to train";

  // Global Sarvam AI language selector
  const gl = $("globalLangSelect");
  if (gl) {
    gl.style.display = state.api_configured ? "inline-block" : "none";
    gl.innerHTML = (state.languages || []).map((l) =>
      `<option value="${esc(l.code)}" ${l.code === selectedAiLang ? "selected" : ""}>🌐 ${esc(l.label)}</option>`
    ).join("");
  }
  const wBar = $("workoutAiBar");
  if (wBar) wBar.style.display = state.api_configured ? "flex" : "none";
  if ($("streakBriefBtn")) $("streakBriefBtn").style.display = state.api_configured ? "inline-flex" : "none";
  if ($("analyzeInsightsBtn")) $("analyzeInsightsBtn").style.display = state.api_configured ? "inline-flex" : "none";
  if ($("detectStationBtn")) $("detectStationBtn").style.display = state.api_configured ? "inline-flex" : "none";
  if ($("autoCaptionSnapBtn")) $("autoCaptionSnapBtn").style.display = state.api_configured ? "inline-flex" : "none";

  renderHome();
  renderStations();
  renderWorkout();
  renderCalcPresets();
  renderDataView();
  if (currentTab === "insights") renderInsights();
  startLiveTimers();

  if (!state.profile.intro_seen && !sessionStorage.getItem("intro_shown")) {
    sessionStorage.setItem("intro_shown", "1");
    $("introModal").classList.add("open");
  }
}

$("globalLangSelect").addEventListener("change", (e) => {
  selectedAiLang = e.target.value;
  localStorage.setItem("diary_lang", selectedAiLang);
  renderDataView();
  showToast(`Sarvam AI language: ${e.target.options[e.target.selectedIndex].text.replace("🌐 ", "")}`);
});

// ---------------------------------------------------------------------------
// Home & Snapchat-Style Streak
// ---------------------------------------------------------------------------

function renderWeekBars(container, weeks, limit = null) {
  const list = limit ? weeks.slice(-limit) : weeks;
  const maxW = Math.max(1, ...list.map((w) => w.workouts || 0));
  container.innerHTML = list.map((w) => {
    const pct = w.workouts > 0 ? Math.max(18, Math.round((w.workouts / maxW) * 100)) : (w.frozen ? 60 : 0);
    const cls = `wbar-col${w.frozen ? " frozen" : ""}${w.is_current ? " current" : ""}`;
    const label = w.frozen && !w.workouts ? "❄️" : (w.workouts ? `${w.workouts}` : "·");
    return `
      <div class="${cls}" title="${esc(w.week)} (${esc(w.start)}): ${w.workouts} workouts, ${Math.round(w.points)} pts${w.frozen ? " · FROZEN" : ""}">
        <div class="wbar-val">${label}</div>
        <div class="wbar-track"><div class="wbar-fill" style="height:${pct}%"></div></div>
        <div class="wbar-label">${esc(w.label)}</div>
      </div>`;
  }).join("");
  // Scroll to most recent week
  const parent = container.parentElement;
  if (parent) parent.scrollLeft = parent.scrollWidth;
}

function renderHome() {
  const st = state.streaks;
  const mode = st.mode || "weekly";
  const info = st[mode];
  const hero = $("streakHero");
  hero.className = `streak-hero ${info.status}`;

  $("streakOrb").textContent = info.status === "frozen" ? "❄️" : info.status === "expiring" ? "⏳" : info.status === "active" ? "🔥" : "💤";
  const unit = mode === "weekly" ? (info.streak === 1 ? "week" : "weeks") : (info.streak === 1 ? "day" : "days");
  $("streakNum").textContent = `${info.streak} ${unit}`;

  const badge = $("streakStatusBadge");
  if (info.status === "active") {
    badge.textContent = mode === "weekly" ? "Flame Lit This Week" : "Flame Lit Today";
    badge.className = "badge flame";
  } else if (info.status === "frozen") {
    badge.textContent = "Frozen · Grace Active";
    badge.className = "badge ice";
  } else if (info.status === "expiring") {
    badge.textContent = "Expiring Soon";
    badge.className = "badge danger";
  } else {
    badge.textContent = "Start Streak";
    badge.className = "badge";
  }

  if (mode === "weekly") {
    if (info.status === "expiring") {
      $("streakDesc").textContent = `⏳ Log a workout within ${fmtCountdown(info.seconds_left)} (or freeze) to save your ${info.streak}-week streak!`;
    } else if (info.status === "frozen") {
      $("streakDesc").textContent = `❄️ Rest-day grace active for ${info.current_week}. Your ${info.streak}-week streak is safe!`;
    } else if (info.status === "active") {
      $("streakDesc").textContent = `${info.workouts_this_week} workout${info.workouts_this_week === 1 ? "" : "s"} this week · Best: ${info.best}w`;
    } else {
      $("streakDesc").textContent = `Log a workout this week to light your flame · Best: ${info.best}w`;
    }
  } else {
    if (info.status === "expiring") {
      $("streakDesc").textContent = `⏳ Log within ${fmtCountdown(info.seconds_left)} to keep your ${info.streak}-day streak!`;
    } else if (info.status === "active") {
      $("streakDesc").textContent = `Session logged today! Best daily streak: ${info.best}d`;
    } else {
      $("streakDesc").textContent = `Log a workout today to start a daily streak · Best: ${info.best}d`;
    }
  }

  document.querySelectorAll("#streakModeSeg button").forEach((b) => {
    b.classList.toggle("active", b.dataset.smode === mode);
  });

  const freezeBtn = $("freezeWeekBtn");
  freezeBtn.style.display = mode === "weekly" ? "inline-flex" : "none";
  freezeBtn.textContent = st.weekly.current_week_frozen
    ? "Remove Week Freeze"
    : `❄️ Freeze Week (${st.weekly.freezes_available})`;

  // Milestones
  $("milestonesRow").innerHTML = info.milestones.map((m) => {
    const suffix = mode === "weekly" ? "w" : "d";
    return `<span class="ms-badge ${m.unlocked ? "unlocked" : ""}">${m.unlocked ? "🏅" : "🔒"} ${m.target}${suffix}</span>`;
  }).join("") + `<span class="small muted mono" style="margin-left:auto">Best: ${info.best}${mode === "weekly" ? "w" : "d"}</span>`;

  renderWeekBars($("homeWeekBars"), st.weeks_history, 12);

  // Onboarding Checklist
  const ob = state.dashboard.onboarding;
  const steps = [
    { done: ob.has_station, title: "Add gym equipment / stations", btn: "Add Station", action: () => openStationModal() },
    { done: ob.started_workout, title: "Start a workout", btn: "Start", action: () => startWorkout() },
    { done: ob.logged_first_set, title: "Log your first sets", btn: "Open Workout", action: () => switchTab("workout") },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  $("onboardingProgress").textContent = `${doneCount}/3 complete`;
  $("onboardingCard").style.display = ob.all_done ? "none" : "block";
  $("onboardingList").innerHTML = steps.map((s, idx) => `
    <div class="check-row ${s.done ? "done" : ""}">
      <div class="row">
        <div class="check-circle">${s.done ? "✓" : idx + 1}</div>
        <div style="font-size:14px;font-weight:600">${esc(s.title)}</div>
      </div>
      ${s.done ? `<span class="badge lime">Done</span>` : `<button class="btn-sm" data-obidx="${idx}">${esc(s.btn)}</button>`}
    </div>
  `).join("");
  $("onboardingList").querySelectorAll("[data-obidx]").forEach((btn) => {
    btn.onclick = () => steps[Number(btn.dataset.obidx)].action();
  });

  // Start / Resume button
  $("homeStartBtn").textContent = state.active_session ? "Resume Active Workout" : "Start Workout";

  // Quick Overview
  const d = state.dashboard;
  $("ovWeek").textContent = d.workouts_this_week;
  $("ovMonth").textContent = d.workouts_this_month;
  $("ovDuration").textContent = d.typical_duration_sec ? fmtShortDur(d.typical_duration_sec) : "—";
  $("ovTotal").textContent = d.total_workouts;

  // Last Workout
  const lastBox = $("lastWorkoutBox");
  if (!d.last_workout) {
    lastBox.innerHTML = `<div class="empty">No completed workouts yet. Start one or log a missed session!</div>`;
  } else {
    const lw = d.last_workout;
    lastBox.innerHTML = `
      <div class="row-between" style="margin-bottom:8px">
        <div>
          <div style="font-weight:700;font-size:15px">${esc(lw.date)} ${lw.retroactive ? `<span class="badge">Past Log</span>` : ""}</div>
          <div class="small muted mono">${fmtShortDur(lw.duration_sec)} · ${lw.exercise_count} stations · ${lw.total_sets} sets</div>
        </div>
        <div class="badge lime">${fmtNum(lw.total_points)} pts</div>
      </div>
      <div class="breakdown-bar">
        <div class="bd-strength" style="width:${lw.strength_pct}%"></div>
        <div class="bd-cardio" style="width:${lw.cardio_pct}%"></div>
      </div>
      <div class="row-between small muted mono">
        <span>Strength ${lw.strength_pct}%</span>
        <span>Cardio ${lw.cardio_pct}%</span>
      </div>
      <button class="btn-sm" style="margin-top:10px" id="viewLastSummaryBtn">View Summary</button>
    `;
    $("viewLastSummaryBtn").onclick = () => showSummaryModal(lw);
  }

  // Recent History
  const rBox = $("recentSessionsBox");
  const recent = state.recent_sessions.slice(0, 5);
  if (!recent.length) {
    rBox.innerHTML = `<div class="empty">Your completed workout history will appear here.</div>`;
  } else {
    rBox.innerHTML = `<div class="entry-list">${recent.map((s) => `
      <div class="entry-row" style="cursor:pointer" data-sid="${esc(s.id)}">
        <div>
          <div class="entry-title">${esc(s.date)} ${s.retroactive ? `<span class="badge" style="margin-left:4px">Retro</span>` : ""}</div>
          <div class="entry-meta">${fmtShortDur(s.duration_sec)} · ${s.exercise_count} stations · ${s.total_sets} sets</div>
        </div>
        <div class="row">
          <span class="mono small" style="color:var(--lime);font-weight:700">${fmtNum(s.total_points)} pts</span>
          <button class="btn-ghost btn-sm" data-sdel="${esc(s.id)}" title="Delete workout" style="color:#ff8e99">×</button>
        </div>
      </div>`).join("")}</div>`;
    rBox.querySelectorAll("[data-sid]").forEach((row) => {
      row.onclick = async (e) => {
        const del = e.target.closest("[data-sdel]");
        if (del) {
          e.stopPropagation();
          if (!confirm("Delete this workout session?")) return;
          try { render(await api("/api/sessions/delete", { id: del.dataset.sdel })); showToast("Workout deleted"); }
          catch (err) { showToast(err.message, true); }
          return;
        }
        const sess = state.recent_sessions.find((x) => x.id === row.dataset.sid);
        if (sess) showSummaryModal(sess);
      };
    });
  }
}

$("streakModeSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", async () => {
    try { render(await api("/api/profile", { streak_mode: b.dataset.smode })); }
    catch (err) { showToast(err.message, true); }
  });
});

$("freezeWeekBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/streak/freeze", { week: state.streaks.weekly.current_week }));
    showToast(state.streaks.weekly.current_week_frozen ? "❄️ Week frozen! Streak protected." : "Freeze removed.");
  } catch (err) { showToast(err.message, true); }
});

$("streakBriefBtn").addEventListener("click", async () => {
  const btn = $("streakBriefBtn");
  const box = $("streakBriefBox");
  btn.disabled = true;
  btn.textContent = "Generating...";
  try {
    const res = await api("/api/ai/streak-brief", { language: selectedAiLang, with_audio: true });
    box.textContent = res.text;
    box.classList.add("show");
    if (res.tts) playAudioB64(res.tts);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "🔊 Streak Brief";
  }
});

$("homeStartBtn").addEventListener("click", () => {
  if (state.active_session) switchTab("workout");
  else startWorkout();
});
$("homeShareBtn").addEventListener("click", () => openShareModal(null));
$("replayIntroBtn").addEventListener("click", () => $("introModal").classList.add("open"));
$("settingsReplayIntroBtn").addEventListener("click", () => $("introModal").classList.add("open"));
$("closeIntroBtn").addEventListener("click", markIntroSeen);
$("introDoneBtn").addEventListener("click", markIntroSeen);

async function markIntroSeen() {
  $("introModal").classList.remove("open");
  try { render(await api("/api/profile", { intro_seen: true })); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Stations Management
// ---------------------------------------------------------------------------

function openStationModal(station = null) {
  $("stationModalTitle").textContent = station ? "Edit Station" : "Add Station";
  $("stEditId").value = station ? station.id : "";
  $("stName").value = station ? station.name : "";
  $("stNumber").value = station ? (station.number || "") : "";
  $("stMode").value = station ? station.mode : "strength";
  $("stPhoto").value = "";
  $("stationModal").classList.add("open");
  setTimeout(() => $("stName").focus(), 60);
}

function renderStations() {
  const showArchived = $("showArchivedCheck").checked;
  const list = state.stations.filter((st) => showArchived || !st.archived);
  const grid = $("stationGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">No stations yet. Add your gym's machines (e.g., "#12 Leg Press", "Bench Press", "Treadmill") to start logging!</div>`;
    return;
  }
  grid.innerHTML = list.map((st) => {
    const icon = st.mode === "cardio" ? "🏃" : "🏋️";
    const numTag = st.number ? `<span class="station-num-tag">#${esc(st.number)}</span>` : "";
    const media = st.photo_url ? `<img src="${esc(st.photo_url)}" alt="${esc(st.name)}" />` : icon;
    return `
      <div class="station-card ${st.archived ? "archived" : ""}">
        <div class="station-photo">${media}${numTag}</div>
        <div class="station-body">
          <div class="row-between">
            <div class="station-name">${esc(st.name)}</div>
            <span class="badge ${st.mode === "cardio" ? "ice" : "lime"}">${esc(st.mode)}</span>
          </div>
          ${st.archived ? `<span class="badge">Archived (History Kept)</span>` : ""}
          <div class="station-actions">
            <button class="btn-sm" data-ststats="${esc(st.id)}">Stats</button>
            <button class="btn-sm" data-stedit="${esc(st.id)}">Edit</button>
            <button class="btn-sm btn-ghost" data-starch="${esc(st.id)}">${st.archived ? "Restore" : "Archive"}</button>
          </div>
        </div>
      </div>`;
  }).join("");

  grid.querySelectorAll("[data-ststats]").forEach((b) => {
    b.onclick = () => {
      selectedStatsStation = b.dataset.ststats;
      switchTab("insights");
      setInsightsSub("station");
    };
  });
  grid.querySelectorAll("[data-stedit]").forEach((b) => {
    b.onclick = () => openStationModal(state.stations.find((x) => x.id === b.dataset.stedit));
  });
  grid.querySelectorAll("[data-starch]").forEach((b) => {
    b.onclick = async () => {
      try {
        render(await api("/api/stations/archive", { id: b.dataset.starch }));
        showToast("Station updated (history preserved)");
      } catch (err) { showToast(err.message, true); }
    };
  });
}

$("newStationBtn").addEventListener("click", () => openStationModal());
$("quickAddStationBtn").addEventListener("click", () => openStationModal());
$("closeStationModalBtn").addEventListener("click", () => $("stationModal").classList.remove("open"));
$("showArchivedCheck").addEventListener("change", renderStations);

$("detectStationBtn").addEventListener("click", async () => {
  const file = $("stPhoto").files[0];
  if (!file) {
    showToast("Pick or snap a machine photo first, then tap Auto-Detect.", true);
    $("stPhoto").click();
    return;
  }
  const btn = $("detectStationBtn");
  btn.disabled = true;
  btn.textContent = "Scanning...";
  try {
    const fd = new FormData();
    fd.append("photo", file);
    const res = await fetch("/api/ai/detect-station", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Detection failed");
    if (data.name) $("stName").value = data.name;
    if (data.number) $("stNumber").value = data.number;
    if (data.mode) $("stMode").value = data.mode;
    showToast(`Detected: ${data.name || "Equipment"} (${data.mode}, ${data.confidence} confidence)`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ Auto-Detect";
  }
});

$("stationForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const editId = $("stEditId").value;
  const fd = new FormData();
  if (editId) fd.append("id", editId);
  fd.append("name", $("stName").value.trim());
  fd.append("number", $("stNumber").value.trim());
  fd.append("mode", $("stMode").value);
  const file = $("stPhoto").files[0];
  if (file) fd.append("photo", file);

  const btn = $("stSubmitBtn");
  btn.disabled = true;
  try {
    const res = await fetch(editId ? "/api/stations/update" : "/api/stations/create", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not save station");
    $("stationModal").classList.remove("open");
    render(data);
    showToast(editId ? "Station updated" : "Station added!");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Live Workout Tracking & Rest Timer
// ---------------------------------------------------------------------------

async function startWorkout() {
  try {
    render(await api("/api/sessions/start", {}));
    switchTab("workout");
    showToast("Workout started! Timer is running.");
  } catch (err) { showToast(err.message, true); }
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
    if (!sess) {
      pill.classList.remove("show");
      return;
    }
    pill.classList.add("show");
    pill.classList.toggle("paused", Boolean(sess.is_paused));
    const sec = getClientSessionSec(sess);
    $("activePillTitle").textContent = sess.is_paused ? "Workout Paused" : "Workout in Progress";
    $("activePillMeta").textContent = `${fmtDur(sec)} · ${sess.total_sets} sets · ${fmtNum(sess.total_points)} pts`;
    $("sessionTimer").textContent = fmtDur(sec);
    $("sessionTimerLabel").textContent = sess.is_paused ? "Session Timer (Paused)" : "Session Timer";

    if (sess.last_logged_at) {
      const restSec = Math.max(0, Math.floor((Date.now() - new Date(sess.last_logged_at).getTime()) / 1000));
      $("restTimer").textContent = fmtDur(restSec);
    } else {
      $("restTimer").textContent = "—";
    }
  };
  tick();
  timerInterval = setInterval(tick, 1000);
}

function renderWorkout() {
  const sess = state.active_session;
  $("workoutIdleState").style.display = sess ? "none" : "block";
  $("workoutActiveState").style.display = sess ? "block" : "none";
  if (!sess) return;

  $("pauseResumeBtn").textContent = sess.is_paused ? "Resume" : "Pause";
  $("livePoints").textContent = fmtNum(sess.total_points);
  $("liveSplit").textContent = `${fmtNum(sess.strength_points, 0)} / ${fmtNum(sess.cardio_points, 0)}`;
  $("liveStations").textContent = sess.exercise_count;
  $("liveSets").textContent = sess.total_sets;
  $("liveEntryCount").textContent = `${sess.entry_count} ${sess.entry_count === 1 ? "entry" : "entries"}`;

  // Station Loggers (only unarchived stations)
  const stations = state.stations.filter((st) => !st.archived);
  const loggers = $("stationLoggers");
  if (!stations.length) {
    loggers.innerHTML = `<div class="empty">Add a gym station first to start logging sets!</div>`;
  } else {
    loggers.innerHTML = stations.map((st) => {
      const label = st.number ? `#${esc(st.number)} ${esc(st.name)}` : esc(st.name);
      if (st.mode === "cardio") {
        return `
          <div class="logger-card" data-logst="${esc(st.id)}">
            <div class="logger-top">
              <div style="font-weight:700">${label}</div>
              <span class="badge ice">Cardio</span>
            </div>
            <div class="logger-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
              <div>
                <label class="field-label">Duration (min)</label>
                <input class="in-dur" type="number" min="1" step="1" value="20" />
              </div>
              <div>
                <label class="field-label">Add'l Wt (kg)</label>
                <input class="in-add" type="number" min="0" step="0.5" value="0" />
              </div>
              <div>
                <label class="field-label">Calories</label>
                <input class="in-cal" type="number" min="0" step="5" value="150" />
              </div>
            </div>
            <button class="btn-primary btn-block btn-sm" style="margin-top:10px" data-logbtn="${esc(st.id)}">Log Cardio</button>
          </div>`;
      }
      return `
        <div class="logger-card" data-logst="${esc(st.id)}">
          <div class="logger-top">
            <div style="font-weight:700">${label}</div>
            <span class="badge lime">Strength</span>
          </div>
          <div class="logger-grid">
            <div>
              <label class="field-label">Sets</label>
              <div class="stepper">
                <button type="button" data-step="-1" data-tgt="in-sets">−</button>
                <input class="in-sets" type="number" min="1" value="3" />
                <button type="button" data-step="1" data-tgt="in-sets">+</button>
              </div>
            </div>
            <div>
              <label class="field-label">Reps</label>
              <div class="stepper">
                <button type="button" data-step="-1" data-tgt="in-reps">−</button>
                <input class="in-reps" type="number" min="1" value="10" />
                <button type="button" data-step="1" data-tgt="in-reps">+</button>
              </div>
            </div>
            <div>
              <label class="field-label">Weight (kg)</label>
              <input class="in-wt" type="number" min="0" step="0.5" value="20" />
            </div>
            <div>
              <label class="field-label">Add'l (kg)</label>
              <input class="in-add" type="number" min="0" step="0.5" value="0" />
            </div>
          </div>
          <button class="btn-primary btn-block btn-sm" style="margin-top:10px" data-logbtn="${esc(st.id)}">Log Sets</button>
        </div>`;
    }).join("");

    loggers.querySelectorAll("[data-step]").forEach((btn) => {
      btn.onclick = () => {
        const card = btn.closest(".logger-card");
        const input = card.querySelector("." + btn.dataset.tgt);
        const next = Math.max(1, Number(input.value || 1) + Number(btn.dataset.step));
        input.value = next;
      };
    });

    loggers.querySelectorAll("[data-logbtn]").forEach((btn) => {
      btn.onclick = async () => {
        const sid = btn.dataset.logbtn;
        const st = state.stations.find((x) => x.id === sid);
        const card = btn.closest(".logger-card");
        const body = { station_id: sid };
        if (st.mode === "cardio") {
          body.duration_min = Number(card.querySelector(".in-dur").value) || 0;
          body.additional_weight = Number(card.querySelector(".in-add").value) || 0;
          body.calories = Number(card.querySelector(".in-cal").value) || 0;
        } else {
          body.sets = Number(card.querySelector(".in-sets").value) || 1;
          body.reps = Number(card.querySelector(".in-reps").value) || 1;
          body.weight = Number(card.querySelector(".in-wt").value) || 0;
          body.additional_weight = Number(card.querySelector(".in-add").value) || 0;
        }
        btn.disabled = true;
        try {
          const res = await api("/api/sessions/entry", body);
          render(res);
          const e = res.logged_entry;
          showToast(e.mode === "cardio" ? `Logged ${e.station_name} (+${e.points} pts)` : `Logged ${e.sets}×${e.reps} ${e.station_name} · 1RM ${e.e1rm} kg`);
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      };
    });
  }

  // Logged Entries (latest first)
  const list = $("liveEntries");
  if (!sess.entries.length) {
    list.innerHTML = `<div class="empty">No exercises logged yet in this session.</div>`;
  } else {
    const rev = [...sess.entries].reverse();
    list.innerHTML = rev.map((e) => {
      const label = e.station_number ? `#${esc(e.station_number)} ${esc(e.station_name)}` : esc(e.station_name);
      const detail = e.mode === "cardio"
        ? `${e.duration_min} min · ${e.calories} cal${e.additional_weight ? ` · +${e.additional_weight} kg` : ""} · ${fmtNum(e.points)} pts`
        : `${e.sets}×${e.reps} @ ${e.weight} kg${e.additional_weight ? ` (+${e.additional_weight} kg)` : ""} · 1RM ${fmtNum(e.e1rm)} · ${fmtNum(e.points)} pts`;
      return `
        <div class="entry-row">
          <div>
            <div class="entry-title">${label}</div>
            <div class="entry-meta ${e.mode === "cardio" ? "cardio" : ""}">${detail}</div>
          </div>
          <button class="btn-ghost btn-sm" data-edel="${esc(e.id)}" style="color:#ff8e99">×</button>
        </div>`;
    }).join("");
    list.querySelectorAll("[data-edel]").forEach((btn) => {
      btn.onclick = async () => {
        try { render(await api("/api/sessions/entry/delete", { session_id: sess.id, entry_id: btn.dataset.edel })); }
        catch (err) { showToast(err.message, true); }
      };
    });
  }
}

$("workoutStartBtn").addEventListener("click", startWorkout);
$("pauseResumeBtn").addEventListener("click", async () => {
  try {
    const path = state.active_session.is_paused ? "/api/sessions/resume" : "/api/sessions/pause";
    render(await api(path, {}));
  } catch (err) { showToast(err.message, true); }
});
$("endWorkoutBtn").addEventListener("click", async () => {
  try {
    const res = await api("/api/sessions/end", {});
    render(res);
    showSummaryModal(res.summary);
    showToast("Workout completed! Great work.");
  } catch (err) { showToast(err.message, true); }
});
$("discardWorkoutBtn").addEventListener("click", async () => {
  if (!confirm("Discard this active workout and its logged sets?")) return;
  try {
    render(await api("/api/sessions/discard", {}));
    showToast("Active workout discarded");
  } catch (err) { showToast(err.message, true); }
});

async function runQuickAiLog() {
  const input = $("quickLogInput");
  const text = input.value.trim();
  if (!text) return;
  const btn = $("quickLogSendBtn");
  btn.disabled = true;
  btn.textContent = "Logging...";
  try {
    const res = await api("/api/ai/quick-log", {
      text,
      language: selectedAiLang,
      auto_save: true,
      with_audio: true,
    });
    render(res);
    input.value = "";
    showToast(res.quick_log.confirmation);
    if (res.tts) playAudioB64(res.tts);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "AI Log";
  }
}
$("quickLogSendBtn").addEventListener("click", runQuickAiLog);
$("quickLogInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); runQuickAiLog(); } });
$("quickLogMicBtn").addEventListener("click", () => {
  recordVoiceInto($("quickLogMicBtn"), (transcript) => {
    $("quickLogInput").value = transcript;
    runQuickAiLog();
  });
});

// ---------------------------------------------------------------------------
// Post-Workout Summary Modal
// ---------------------------------------------------------------------------

function showSummaryModal(summary) {
  lastSummary = summary;
  lastSummaryRecap = "";
  const aiBox = $("summaryAiBox");
  aiBox.classList.remove("show");
  aiBox.textContent = "";
  const rows = (summary.entries || []).map((e) => {
    const label = e.station_number ? `#${esc(e.station_number)} ${esc(e.station_name)}` : esc(e.station_name);
    const meta = e.mode === "cardio"
      ? `${e.duration_min} min · ${e.calories} cal${e.additional_weight ? ` · +${e.additional_weight} kg` : ""} · ${fmtNum(e.points)} pts`
      : `${e.sets}×${e.reps} @ ${e.weight} kg${e.additional_weight ? ` (+${e.additional_weight} kg)` : ""} · 1RM ${fmtNum(e.e1rm)} kg · ${fmtNum(e.points)} pts`;
    return `<div class="entry-row"><div><div class="entry-title">${label}</div><div class="entry-meta ${e.mode === "cardio" ? "cardio" : ""}">${meta}</div></div></div>`;
  }).join("");

  $("summaryContent").innerHTML = `
    <div class="grid-2" style="margin-bottom:12px">
      <div class="stat-tile"><div class="stat-label">Total Points</div><div class="stat-value lime">${fmtNum(summary.total_points)}</div></div>
      <div class="stat-tile"><div class="stat-label">Duration</div><div class="stat-value">${fmtShortDur(summary.duration_sec)}</div></div>
      <div class="stat-tile"><div class="stat-label">Exercises</div><div class="stat-value">${summary.exercise_count}</div></div>
      <div class="stat-tile"><div class="stat-label">Total Sets</div><div class="stat-value">${summary.total_sets}</div></div>
    </div>
    <div class="small muted mono row-between">
      <span>Strength: ${fmtNum(summary.strength_points)} pts (${summary.strength_pct}%)</span>
      <span>Cardio: ${fmtNum(summary.cardio_points)} pts (${summary.cardio_pct}%)</span>
    </div>
    <div class="breakdown-bar" style="margin-bottom:14px">
      <div class="bd-strength" style="width:${summary.strength_pct}%"></div>
      <div class="bd-cardio" style="width:${summary.cardio_pct}%"></div>
    </div>
    <div class="entry-list" style="max-height:260px;overflow-y:auto">${rows}</div>
  `;
  $("summaryModal").classList.add("open");
}

$("summaryAiRecapBtn").addEventListener("click", async () => {
  if (!lastSummary) return;
  const btn = $("summaryAiRecapBtn");
  btn.disabled = true;
  btn.textContent = "Thinking...";
  try {
    const res = await api("/api/ai/session-recap", { session_id: lastSummary.id, language: selectedAiLang, with_audio: false });
    lastSummaryRecap = res.text;
    $("summaryAiBox").textContent = res.text;
    $("summaryAiBox").classList.add("show");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ AI Recap";
  }
});
$("summaryAiListenBtn").addEventListener("click", async () => {
  if (!lastSummaryRecap && lastSummary) {
    const btn = $("summaryAiListenBtn");
    btn.disabled = true;
    try {
      const res = await api("/api/ai/session-recap", { session_id: lastSummary.id, language: selectedAiLang, with_audio: true });
      lastSummaryRecap = res.text;
      $("summaryAiBox").textContent = res.text;
      $("summaryAiBox").classList.add("show");
      if (res.tts) playAudioB64(res.tts);
    } catch (err) { showToast(err.message, true); }
    finally { btn.disabled = false; }
    return;
  }
  speakText(lastSummaryRecap, selectedAiLang, $("summaryAiListenBtn"));
});
$("summaryAiTranslateBtn").addEventListener("click", async () => {
  if (!lastSummaryRecap) {
    showToast("Generate an AI Recap first, then translate it.", true);
    return;
  }
  const btn = $("summaryAiTranslateBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/ai/translate", { text: lastSummaryRecap, target_language: selectedAiLang });
    lastSummaryRecap = res.translated_text;
    $("summaryAiBox").textContent = res.translated_text;
    $("summaryAiBox").classList.add("show");
    showToast("Translated with Sarvam Mayura");
  } catch (err) { showToast(err.message, true); }
  finally { btn.disabled = false; }
});

$("closeSummaryModalBtn").addEventListener("click", () => $("summaryModal").classList.remove("open"));
$("summaryDoneBtn").addEventListener("click", () => {
  $("summaryModal").classList.remove("open");
  switchTab("home");
});
$("summaryShareBtn").addEventListener("click", () => {
  $("summaryModal").classList.remove("open");
  openShareModal(lastSummary);
});

// ---------------------------------------------------------------------------
// Retroactive / Missed Workout Logger
// ---------------------------------------------------------------------------

function addRetroRow() {
  const stations = state.stations;
  if (!stations.length) {
    showToast("Add a station first before logging a missed workout.", true);
    return;
  }
  const wrap = document.createElement("div");
  wrap.className = "logger-card";
  wrap.style.marginBottom = "0";
  const opts = stations.map((s) => `<option value="${esc(s.id)}">${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)} (${s.mode})</option>`).join("");
  wrap.innerHTML = `
    <div class="row-between" style="margin-bottom:8px">
      <select class="r-st" style="flex:1">${opts}</select>
      <button type="button" class="btn-ghost btn-sm r-del" style="color:#ff8e99">×</button>
    </div>
    <div class="r-fields"></div>
  `;
  const renderFields = () => {
    const st = stations.find((x) => x.id === wrap.querySelector(".r-st").value);
    const box = wrap.querySelector(".r-fields");
    if (st && st.mode === "cardio") {
      box.innerHTML = `<div class="grid-3">
        <div><label class="field-label">Min</label><input class="r-dur" type="number" value="25" min="1"/></div>
        <div><label class="field-label">Add kg</label><input class="r-add" type="number" value="0" min="0" step="0.5"/></div>
        <div><label class="field-label">Cal</label><input class="r-cal" type="number" value="200" min="0"/></div>
      </div>`;
    } else {
      box.innerHTML = `<div class="grid-4">
        <div><label class="field-label">Sets</label><input class="r-sets" type="number" value="3" min="1"/></div>
        <div><label class="field-label">Reps</label><input class="r-reps" type="number" value="10" min="1"/></div>
        <div><label class="field-label">Wt kg</label><input class="r-wt" type="number" value="40" min="0" step="0.5"/></div>
        <div><label class="field-label">Add kg</label><input class="r-add" type="number" value="0" min="0" step="0.5"/></div>
      </div>`;
    }
  };
  wrap.querySelector(".r-st").onchange = renderFields;
  wrap.querySelector(".r-del").onclick = () => wrap.remove();
  renderFields();
  $("retroRows").appendChild(wrap);
}

function openRetroModal() {
  if (!state.stations.length) {
    showToast("Add at least one station first!", true);
    switchTab("stations");
    openStationModal();
    return;
  }
  const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  $("retroDate").value = yest;
  $("retroDuration").value = 45;
  $("retroNote").value = "";
  $("retroRows").innerHTML = "";
  addRetroRow();
  $("retroModal").classList.add("open");
}

$("logMissedBtn").addEventListener("click", openRetroModal);
$("workoutRetroBtn").addEventListener("click", openRetroModal);
$("openRetroFromHomeBtn").addEventListener("click", openRetroModal);
$("closeRetroModalBtn").addEventListener("click", () => $("retroModal").classList.remove("open"));
$("retroAddRowBtn").addEventListener("click", addRetroRow);

$("retroForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const entries = [];
  $("retroRows").querySelectorAll(".logger-card").forEach((row) => {
    const sid = row.querySelector(".r-st").value;
    const st = state.stations.find((x) => x.id === sid);
    if (!st) return;
    if (st.mode === "cardio") {
      entries.push({
        station_id: sid,
        duration_min: Number(row.querySelector(".r-dur").value) || 0,
        additional_weight: Number(row.querySelector(".r-add").value) || 0,
        calories: Number(row.querySelector(".r-cal").value) || 0,
      });
    } else {
      entries.push({
        station_id: sid,
        sets: Number(row.querySelector(".r-sets").value) || 1,
        reps: Number(row.querySelector(".r-reps").value) || 1,
        weight: Number(row.querySelector(".r-wt").value) || 0,
        additional_weight: Number(row.querySelector(".r-add").value) || 0,
      });
    }
  });
  try {
    const res = await api("/api/sessions/retroactive", {
      date: $("retroDate").value,
      duration_min: Number($("retroDuration").value) || 45,
      note: $("retroNote").value.trim(),
      entries,
    });
    $("retroModal").classList.remove("open");
    render(res);
    showSummaryModal(res.summary);
    showToast("Past workout saved!");
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Interactive SVG Line/Area Chart Helper
// ---------------------------------------------------------------------------

function drawLineChart(svgEl, tooltipEl, points, color = "#c8ff3e", unit = "") {
  const W = 680, H = 220;
  const padL = 48, padR = 20, padT = 18, padB = 34;
  svgEl.setAttribute("viewBox", `0 0 ${W} ${H}`);

  if (!points.length) {
    svgEl.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="#707d8b" font-size="13" font-family="ui-monospace,monospace">No logged data yet</text>`;
    tooltipEl.textContent = "Log workouts to see your progress curve.";
    return;
  }

  const vals = points.map((p) => Number(p.value || 0));
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || Math.max(1, maxV * 0.2 || 1);
  const lo = Math.max(0, minV - span * 0.12);
  const hi = maxV + span * 0.12;

  const xOf = (i) => points.length === 1 ? (padL + W - padR) / 2 : padL + (i / (points.length - 1)) * (W - padL - padR);
  const yOf = (v) => padT + (1 - (v - lo) / (hi - lo || 1)) * (H - padT - padB);

  let grid = "";
  for (let i = 0; i <= 3; i++) {
    const val = lo + ((hi - lo) * i) / 3;
    const y = yOf(val);
    grid += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#202831" stroke-dasharray="4 4"/>`;
    grid += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#7c8896" font-size="10" font-family="ui-monospace,monospace">${fmtNum(val, 0)}</text>`;
  }

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${xOf(points.length - 1).toFixed(1)},${(H - padB).toFixed(1)} L${xOf(0).toFixed(1)},${(H - padB).toFixed(1)} Z`;

  const dots = points.map((p, i) => {
    const cx = xOf(i).toFixed(1);
    const cy = yOf(p.value).toFixed(1);
    const showLbl = i === 0 || i === points.length - 1 || points.length <= 7 || i % Math.ceil(points.length / 6) === 0;
    const lbl = showLbl ? `<text x="${cx}" y="${H - 10}" text-anchor="middle" fill="#7c8896" font-size="10" font-family="ui-monospace,monospace">${esc(p.label.slice(5))}</text>` : "";
    return `${lbl}<circle class="pt-dot" data-i="${i}" cx="${cx}" cy="${cy}" r="5.5" fill="${color}" stroke="#090b0e" stroke-width="2" style="cursor:pointer"/>`;
  }).join("");

  svgEl.innerHTML = `
    ${grid}
    ${points.length > 1 ? `<path d="${areaPath}" fill="${color}" fill-opacity="0.12"/>` : ""}
    ${points.length > 1 ? `<path d="${linePath}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
    ${dots}
  `;

  svgEl.querySelectorAll(".pt-dot").forEach((dot) => {
    const show = () => {
      const p = points[Number(dot.dataset.i)];
      tooltipEl.textContent = `${p.label}: ${fmtNum(p.value)}${unit}${p.extra ? " · " + p.extra : ""}`;
    };
    dot.addEventListener("mouseenter", show);
    dot.addEventListener("click", show);
  });
  const latest = points[points.length - 1];
  tooltipEl.textContent = `Latest (${latest.label}): ${fmtNum(latest.value)}${unit}`;
}

// ---------------------------------------------------------------------------
// Insights & Per-Station Stats
// ---------------------------------------------------------------------------

function setInsightsSub(sub) {
  document.querySelectorAll("#insightsSubSeg button").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  $("insightsOverviewPane").style.display = sub === "overview" ? "block" : "none";
  $("insightsStationPane").style.display = sub === "station" ? "block" : "none";
  if (sub === "station") loadStationStats();
}

document.querySelectorAll("#insightsSubSeg button").forEach((b) => {
  b.addEventListener("click", () => setInsightsSub(b.dataset.sub));
});

$("pointsModeSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    selectedPointsMode = b.dataset.pmode;
    $("pointsModeSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    renderPointsChart();
  });
});

$("analyzeInsightsBtn").addEventListener("click", async () => {
  const btn = $("analyzeInsightsBtn");
  const box = $("insightsAiBox");
  btn.disabled = true;
  btn.textContent = "Analyzing...";
  try {
    const res = await api("/api/ai/analyze-insights", { language: selectedAiLang });
    box.innerHTML = `${esc(res.text)}<div style="margin-top:8px"><button type="button" class="btn-sm" id="listenInsightsAiBtn">🔊 Listen</button></div>`;
    box.classList.add("show");
    $("listenInsightsAiBtn").onclick = () => speakText(res.text, selectedAiLang, $("listenInsightsAiBtn"));
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ Analyze Progress";
  }
});

function renderPointsChart() {
  const hist = state.insights.points_history || [];
  const isNorm = selectedPointsMode === "normalized_index";
  const pts = hist.map((h) => ({
    label: h.date,
    value: h[selectedPointsMode],
    extra: isNorm ? `raw ${fmtNum(h.total_points)} pts` : `${h.exercises} stations`,
  }));
  drawLineChart($("pointsChart"), $("pointsTooltip"), pts, isNorm ? "#62c8ff" : "#c8ff3e", isNorm ? " idx" : " pts");
}

function renderInsights() {
  const ov = state.insights.overall;
  $("inVolume").textContent = `${fmtNum(ov.total_weight_moved, 0)} kg`;
  $("inTime").textContent = fmtShortDur(ov.total_time_sec);
  $("inAvgWeek").textContent = fmtNum(ov.avg_workouts_per_week, 1);
  $("inPoints").textContent = fmtNum(ov.total_points, 0);

  renderPointsChart();

  // Heatmap (last 26 weeks = 182 days aligned to Monday)
  const hm = state.insights.heatmap || {};
  const today = new Date();
  const todayIso = today.toISOString().slice(0, 10);
  const start = new Date(today);
  start.setDate(start.getDate() - 181 - ((start.getDay() + 6) % 7));
  const maxPts = Math.max(1, ...Object.values(hm).map((v) => v.points || 0));
  let cells = "";
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const iso = d.toISOString().slice(0, 10);
    const info = hm[iso];
    let lvl = "";
    if (info) {
      const r = info.points / maxPts;
      lvl = r > 0.75 ? "l4" : r > 0.5 ? "l3" : r > 0.25 ? "l2" : "l1";
    }
    const isToday = iso === todayIso ? "today" : "";
    const tip = info ? `${iso}: ${info.workouts} workout(s), ${fmtNum(info.points)} pts` : `${iso}: Rest day`;
    cells += `<div class="hm-cell ${lvl} ${isToday}" title="${esc(tip)}" data-tip="${esc(tip)}"></div>`;
  }
  const hmGrid = $("heatmapGrid");
  hmGrid.innerHTML = cells;
  hmGrid.querySelectorAll(".hm-cell").forEach((c) => {
    c.onclick = () => { $("hmTooltip").textContent = c.dataset.tip; };
  });

  // Extended scrollable streak view (all-time, minimum 12 weeks shown)
  renderWeekBars($("insightsWeekBars"), state.streaks.weeks_history, null);

  // Personal Bests Table
  const pbs = state.insights.station_pbs || [];
  const wrap = $("pbsTableWrap");
  if (!pbs.length) {
    wrap.innerHTML = `<div class="empty">Complete a workout to populate personal bests per machine.</div>`;
  } else {
    wrap.innerHTML = `<table class="data-table">
      <thead><tr><th>Station</th><th>Mode</th><th>Sessions</th><th>Best PB</th><th>vs Prev</th></tr></thead>
      <tbody>
        ${pbs.map((p) => {
          const pbText = p.mode === "cardio"
            ? `${fmtNum(p.pb.max_points)} pts · ${fmtNum(p.pb.max_duration_min, 0)}m`
            : `1RM ${fmtNum(p.pb.max_e1rm)} kg · Max ${fmtNum(p.pb.max_weight)} kg`;
          const delta = p.mode === "cardio" ? p.deltas.points : p.deltas.e1rm;
          return `<tr>
            <td><strong>${p.number ? `#${esc(p.number)} ` : ""}${esc(p.name)}</strong>${p.archived ? ` <span class="badge">Archived</span>` : ""}</td>
            <td><span class="badge ${p.mode === "cardio" ? "ice" : "lime"}">${esc(p.mode)}</span></td>
            <td>${p.sessions}</td>
            <td class="mono">${pbText}</td>
            <td>${fmtDelta(delta)}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
  }

  // Populate station selector
  const sel = $("statsStationSelect");
  if (!state.stations.length) {
    sel.innerHTML = `<option value="">No stations yet</option>`;
    $("stationStatsBody").innerHTML = `<div class="empty">Create a gym station to track per-machine charts and PRs.</div>`;
  } else {
    if (!selectedStatsStation || !state.stations.some((s) => s.id === selectedStatsStation)) {
      selectedStatsStation = state.stations[0].id;
    }
    sel.innerHTML = state.stations.map((st) => `<option value="${esc(st.id)}" ${st.id === selectedStatsStation ? "selected" : ""}>${st.number ? `#${esc(st.number)} ` : ""}${esc(st.name)} (${st.mode})${st.archived ? " [Archived]" : ""}</option>`).join("");
  }
}

$("statsStationSelect").addEventListener("change", (e) => {
  selectedStatsStation = e.target.value;
  loadStationStats();
});
$("statsTfSeg").querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    selectedStatsTf = b.dataset.tf;
    $("statsTfSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    loadStationStats();
  });
});

async function loadStationStats() {
  if (!selectedStatsStation) return;
  try {
    const data = await api(`/api/stations/${encodeURIComponent(selectedStatsStation)}/stats?timeframe=${encodeURIComponent(selectedStatsTf)}`);
    renderStationStats(data);
  } catch (err) {
    $("stationStatsBody").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function renderStationStats(data) {
  const st = data.station;
  const isCardio = st.mode === "cardio";
  const metrics = isCardio
    ? [
        { k: "points", label: "Points", unit: " pts", color: "#62c8ff" },
        { k: "duration_min", label: "Duration", unit: " min", color: "#c8ff3e" },
        { k: "calories", label: "Calories", unit: " cal", color: "#ff9500" },
        { k: "additional_weight", label: "Add'l Weight", unit: " kg", color: "#ffd166" },
      ]
    : [
        { k: "e1rm", label: "Est. 1RM", unit: " kg", color: "#c8ff3e" },
        { k: "points", label: "Points", unit: " pts", color: "#ff9500" },
        { k: "max_weight", label: "Max Weight", unit: " kg", color: "#62c8ff" },
        { k: "avg_weight", label: "Avg Weight", unit: " kg", color: "#80ffdb" },
        { k: "reps", label: "Reps", unit: " reps", color: "#ffd166" },
        { k: "sets", label: "Sets", unit: " sets", color: "#d7b4ff" },
      ];
  if (!metrics.some((m) => m.k === selectedStatsMetric)) selectedStatsMetric = metrics[0].k;
  const curM = metrics.find((m) => m.k === selectedStatsMetric);

  const pbGrid = isCardio
    ? `<div class="grid-4" style="margin-bottom:14px">
        <div class="stat-tile"><div class="stat-label">Best Points</div><div class="stat-value ice">${fmtNum(data.pb.max_points)}</div><div class="stat-sub">${fmtDelta(data.deltas.points)}</div></div>
        <div class="stat-tile"><div class="stat-label">Longest</div><div class="stat-value">${fmtNum(data.pb.max_duration_min, 0)}m</div><div class="stat-sub">${fmtDelta(data.deltas.duration_min)}</div></div>
        <div class="stat-tile"><div class="stat-label">Max Calories</div><div class="stat-value flame">${fmtNum(data.pb.max_calories, 0)}</div><div class="stat-sub">${fmtDelta(data.deltas.calories)}</div></div>
        <div class="stat-tile"><div class="stat-label">Sessions</div><div class="stat-value">${data.sessions_total}</div></div>
      </div>`
    : `<div class="grid-4" style="margin-bottom:14px">
        <div class="stat-tile"><div class="stat-label">All-Time 1RM PB</div><div class="stat-value lime">${fmtNum(data.pb.max_e1rm)} kg</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.e1rm)}</div></div>
        <div class="stat-tile"><div class="stat-label">Max Weight PB</div><div class="stat-value">${fmtNum(data.pb.max_weight)} kg</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.max_weight)}</div></div>
        <div class="stat-tile"><div class="stat-label">Best Points</div><div class="stat-value flame">${fmtNum(data.pb.max_points)}</div><div class="stat-sub">vs prev ${fmtDelta(data.deltas.points)}</div></div>
        <div class="stat-tile"><div class="stat-label">Sessions</div><div class="stat-value">${data.sessions_total}</div><div class="stat-sub">Sets ${fmtDelta(data.deltas.sets)}</div></div>
      </div>`;

  const pills = metrics.map((m) => `<button class="btn-sm ${m.k === selectedStatsMetric ? "btn-primary" : ""}" data-smetric="${m.k}">${esc(m.label)}</button>`).join("");

  const tableRows = [...data.series].reverse().map((r) => {
    if (isCardio) {
      return `<tr><td class="mono">${esc(r.date)}</td><td>${fmtNum(r.duration_min, 0)} min</td><td>${fmtNum(r.calories, 0)} cal</td><td>${fmtNum(r.additional_weight)} kg</td><td class="mono">${fmtNum(r.points)}</td></tr>`;
    }
    return `<tr><td class="mono">${esc(r.date)}</td><td>${r.sets}</td><td>${r.reps}</td><td>${fmtNum(r.avg_weight)} / ${fmtNum(r.max_weight)} kg</td><td class="mono" style="color:var(--lime)">${fmtNum(r.e1rm)} kg</td><td class="mono">${fmtNum(r.points)}</td></tr>`;
  }).join("");

  $("stationStatsBody").innerHTML = `
    ${pbGrid}
    <div class="row-between" style="margin-bottom:10px">
      <div class="row">${pills}</div>
      ${state.api_configured ? `<button class="btn-sm" id="explainStationBtn">✨ Explain Trend</button>` : ""}
    </div>
    <div class="ai-note" id="stationAiBox" style="margin-bottom:12px;margin-top:0"></div>
    <div class="chart-box" style="margin-bottom:14px">
      <svg id="stationChart" class="chart-svg"></svg>
      <div class="chart-tooltip" id="stationTooltip"></div>
    </div>
    <div class="table-wrap">
      ${data.series.length
        ? `<table class="data-table"><thead><tr>${isCardio ? "<th>Date</th><th>Duration</th><th>Calories</th><th>Add'l Wt</th><th>Points</th>" : "<th>Date</th><th>Sets</th><th>Reps</th><th>Avg / Max Wt</th><th>Est. 1RM</th><th>Points</th>"}</tr></thead><tbody>${tableRows}</tbody></table>`
        : `<div class="empty">No entries for this station in the selected timeframe.</div>`}
    </div>
  `;

  if ($("explainStationBtn")) {
    $("explainStationBtn").onclick = async () => {
      const btn = $("explainStationBtn");
      const box = $("stationAiBox");
      btn.disabled = true;
      btn.textContent = "Analyzing...";
      try {
        const res = await api("/api/ai/station-insight", { station_id: st.id, timeframe: selectedStatsTf, language: selectedAiLang });
        box.innerHTML = `${esc(res.text)}<div style="margin-top:8px"><button type="button" class="btn-sm" id="listenStationAiBtn">🔊 Listen</button></div>`;
        box.classList.add("show");
        $("listenStationAiBtn").onclick = () => speakText(res.text, selectedAiLang, $("listenStationAiBtn"));
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ Explain Trend";
      }
    };
  }

  $("stationStatsBody").querySelectorAll("[data-smetric]").forEach((b) => {
    b.onclick = () => {
      selectedStatsMetric = b.dataset.smetric;
      renderStationStats(data);
    };
  });

  drawLineChart(
    $("stationChart"),
    $("stationTooltip"),
    data.series.map((r) => ({ label: r.date, value: r[curM.k] })),
    curM.color,
    curM.unit,
  );
}

// ---------------------------------------------------------------------------
// 1RM Calculator Utility
// ---------------------------------------------------------------------------

function renderCalcPresets() {
  const sel = $("calcPresetStation");
  const strength = state.stations.filter((s) => s.mode === "strength");
  sel.innerHTML = `<option value="">Load from station...</option>` + strength.map((s) => `<option value="${esc(s.id)}">${s.number ? `#${esc(s.number)} ` : ""}${esc(s.name)}</option>`).join("");
}

function updateCalc() {
  const w = Math.max(0, Number($("calcWeight").value) || 0);
  const add = Math.max(0, Number($("calcAddWeight").value) || 0);
  const reps = Math.max(1, Math.round(Number($("calcReps").value) || 1));
  const sets = Math.max(1, Math.round(Number($("calcSets").value) || 1));
  const total = w + add;
  const e1rm = reps === 1 ? total : total * (1 + reps / 30);
  const pts = sets * total * (1 + reps / 30);
  $("calcResult1rm").textContent = `${fmtNum(e1rm)} kg`;
  $("calcResultPts").textContent = fmtNum(pts);

  const zones = [
    [95, "1–2 reps (Peak)"],
    [90, "2–4 reps (Max Strength)"],
    [85, "4–6 reps (Strength)"],
    [80, "6–8 reps (Strength/Size)"],
    [75, "8–10 reps (Hypertrophy)"],
    [70, "10–12 reps (Volume)"],
    [65, "12–15 reps (Endurance)"],
    [60, "15+ reps (Control)"],
  ];
  $("calcZonesBody").innerHTML = zones.map(([pct, desc]) => `
    <tr>
      <td class="mono"><strong>${pct}%</strong></td>
      <td class="mono" style="color:var(--lime)">${fmtNum(e1rm * (pct / 100))} kg</td>
      <td class="muted">${desc}</td>
    </tr>
  `).join("");
}

["calcWeight", "calcAddWeight", "calcReps", "calcSets"].forEach((id) => $(id).addEventListener("input", updateCalc));
$("calcPresetStation").addEventListener("change", async (e) => {
  const sid = e.target.value;
  if (!sid) return;
  try {
    const st = await api(`/api/stations/${encodeURIComponent(sid)}/stats?timeframe=all`);
    if (st.latest && st.latest.entries && st.latest.entries.length) {
      const entry = st.latest.entries[st.latest.entries.length - 1];
      $("calcWeight").value = entry.weight || 0;
      $("calcAddWeight").value = entry.additional_weight || 0;
      $("calcReps").value = entry.reps || 1;
      $("calcSets").value = entry.sets || 3;
      updateCalc();
      showToast(`Loaded latest ${st.station.name}`);
    } else {
      showToast("No logged sets for that station yet.", true);
    }
  } catch (err) { showToast(err.message, true); }
});

// ---------------------------------------------------------------------------
// Backup, Settings, Snaps & Optional Sarvam AI
// ---------------------------------------------------------------------------

function renderDataView() {
  if (document.activeElement !== $("nicknameInput")) $("nicknameInput").value = state.profile.nickname || "";
  if (document.activeElement !== $("freezeBalanceInput")) $("freezeBalanceInput").value = state.streaks.weekly.freezes_available;

  // Gym Snaps Gallery
  const snaps = state.snaps || [];
  const sg = $("snapGallery");
  if (!snaps.length) {
    sg.innerHTML = `<div class="empty" style="grid-column:1/-1">No gym snaps yet. Upload a photo to share as a Story Card!</div>`;
  } else {
    sg.innerHTML = snaps.map((sn) => `
      <div class="snap-tile" data-snap="${esc(sn.id)}">
        <img src="${esc(sn.url)}" alt="${esc(sn.caption || "Snap")}" loading="lazy" />
        <button class="snap-mini-btn" data-snshare="${esc(sn.id)}" title="Share">↗</button>
        <div class="snap-cap"><div class="mono" style="font-size:9.5px;color:#ffd166">${esc(sn.date)}</div>${esc(sn.caption || "")}</div>
      </div>
    `).join("");
    sg.querySelectorAll("[data-snshare]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sn = snaps.find((x) => x.id === btn.dataset.snshare);
        openShareModal(null, sn);
      };
    });
    sg.querySelectorAll(".snap-tile").forEach((tile) => {
      tile.onclick = () => {
        const sn = snaps.find((x) => x.id === tile.dataset.snap);
        openShareModal(null, sn);
      };
    });
  }

  // Optional Sarvam AI Assistant
  $("optionalAiCard").style.display = state.api_configured ? "block" : "none";
  if (state.api_configured) {
    $("aiLangRow").innerHTML = (state.languages || []).map((l) =>
      `<button type="button" class="btn-sm ${l.code === selectedAiLang ? "btn-primary" : ""}" data-ailang="${esc(l.code)}">${esc(l.label)}</button>`
    ).join("");
    $("aiLangRow").querySelectorAll("[data-ailang]").forEach((b) => {
      b.onclick = () => {
        selectedAiLang = b.dataset.ailang;
        localStorage.setItem("diary_lang", selectedAiLang);
        renderDataView();
      };
    });
    const chat = state.chat || [];
    $("aiMessages").innerHTML = chat.length
      ? chat.map((m, idx) => m.role === "user"
          ? `<div style="align-self:flex-end;background:var(--lime);color:var(--lime-ink);padding:8px 12px;border-radius:11px;font-size:13px;max-width:85%">${esc(m.content)}</div>`
          : `<div style="align-self:flex-start;background:var(--surface-2);border:1px solid var(--border);padding:8px 12px;border-radius:11px;font-size:13px;max-width:88%;white-space:pre-wrap">${esc(m.content)}<div style="margin-top:5px"><button class="btn-ghost btn-sm" style="min-height:24px;padding:2px 6px;font-size:11px" data-tts="${idx}">Listen</button></div></div>`
        ).join("")
      : `<div class="small muted">Ask anything about your logged history, streak, or station progress.</div>`;
    $("aiMessages").querySelectorAll("[data-tts]").forEach((b) => {
      b.onclick = async () => {
        const msg = chat[Number(b.dataset.tts)];
        b.disabled = true;
        try {
          const res = await api("/api/tts", { text: msg.content, language: msg.language || selectedAiLang });
          const p = $("ttsPlayer");
          p.src = `data:${res.mime};base64,${res.audio}`;
          await p.play();
        } catch (err) { showToast(err.message, true); }
        finally { b.disabled = false; }
      };
    });
  }
}

$("saveNicknameBtn").addEventListener("click", async () => {
  try { render(await api("/api/profile", { nickname: $("nicknameInput").value.trim() })); showToast("Display name saved"); }
  catch (err) { showToast(err.message, true); }
});
$("saveFreezeBalanceBtn").addEventListener("click", async () => {
  try { render(await api("/api/profile", { freezes_available: Number($("freezeBalanceInput").value) })); showToast("Freeze credits updated"); }
  catch (err) { showToast(err.message, true); }
});
$("settingsShareBtn").addEventListener("click", () => openShareModal(null));

$("importJsonBtn").addEventListener("click", async () => {
  const file = $("importFileInput").files[0];
  if (!file) { showToast("Choose a JSON backup file first.", true); return; }
  try {
    const parsed = JSON.parse(await file.text());
    const mode = $("importModeSelect").value;
    if (mode === "replace" && !confirm("Replace ALL local data with this backup?")) return;
    render(await api("/api/import/json", { mode, data: parsed }));
    showToast(`Backup imported (${mode})`);
    $("importFileInput").value = "";
  } catch (err) { showToast(err.message || "Invalid JSON file", true); }
});

$("uploadSnapBtn").addEventListener("click", () => $("snapFileInput").click());
$("autoCaptionSnapBtn").addEventListener("click", async () => {
  if (!pendingSnapFile) {
    showToast("Pick a snap photo first (click Add Photo Snap).", true);
    $("snapFileInput").click();
    return;
  }
  const btn = $("autoCaptionSnapBtn");
  btn.disabled = true;
  btn.textContent = "Captioning...";
  try {
    const fd = new FormData();
    fd.append("image", pendingSnapFile);
    fd.append("language", selectedAiLang);
    const res = await fetch("/api/ai/caption-snap", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Captioning failed");
    $("snapCaptionInput").value = data.caption || "";
    showToast("Caption generated by Sarvam Vision!");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ Auto-Caption";
  }
});
$("snapFileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pendingSnapFile = file;
  let caption = $("snapCaptionInput").value.trim();
  if (!caption && state.api_configured) {
    try {
      const cfd = new FormData();
      cfd.append("image", file);
      cfd.append("language", selectedAiLang);
      const cres = await fetch("/api/ai/caption-snap", { method: "POST", body: cfd });
      const cdata = await cres.json();
      if (cres.ok && cdata.caption) caption = cdata.caption;
    } catch (_) {}
  }
  const fd = new FormData();
  fd.append("image", file);
  fd.append("caption", caption);
  try {
    const res = await fetch("/api/snaps/upload", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Upload failed");
    render(data);
    $("snapCaptionInput").value = "";
    $("snapFileInput").value = "";
    showToast(caption ? `Snap saved: "${caption}"` : "Gym snap saved locally!");
  } catch (err) { showToast(err.message, true); }
});

$("aiForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("aiInput").value.trim();
  if (!msg) return;
  try {
    render(await api("/api/coach", { message: msg, language: selectedAiLang }));
    $("aiInput").value = "";
  } catch (err) { showToast(err.message, true); }
});
$("clearAiChatBtn").addEventListener("click", async () => {
  try { render(await api("/api/coach/clear", {})); } catch (err) { showToast(err.message, true); }
});
$("aiMicBtn").addEventListener("click", () => {
  recordVoiceInto($("aiMicBtn"), (transcript) => {
    $("aiInput").value = transcript;
  });
});

// ---------------------------------------------------------------------------
// 1080×1920 Shareable Streak / Summary Story Card
// ---------------------------------------------------------------------------

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function loadImg(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function openShareModal(summary = null, snap = null) {
  $("shareModal").classList.add("open");
  const canvas = $("shareCanvas");
  const ctx = canvas.getContext("2d");
  const W = 1080, H = 1920;

  ctx.clearRect(0, 0, W, H);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0b0e12");
  bg.addColorStop(0.5, "#151b22");
  bg.addColorStop(1, "#090b0e");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const photo = snap || (state.snaps && state.snaps[0]);
  if (photo && photo.url) {
    try {
      const img = await loadImg(photo.url);
      const scale = Math.max(W / img.width, H / img.height);
      const dw = img.width * scale, dh = img.height * scale;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      const scrim = ctx.createLinearGradient(0, 0, 0, H);
      scrim.addColorStop(0, "rgba(8,10,12,0.75)");
      scrim.addColorStop(0.45, "rgba(8,10,12,0.22)");
      scrim.addColorStop(0.8, "rgba(8,10,12,0.88)");
      scrim.addColorStop(1, "rgba(8,10,12,0.96)");
      ctx.fillStyle = scrim;
      ctx.fillRect(0, 0, W, H);
    } catch (_) {}
  } else {
    const glow = ctx.createRadialGradient(W / 2, H * 0.42, 40, W / 2, H * 0.42, 620);
    glow.addColorStop(0, "rgba(255,149,0,0.34)");
    glow.addColorStop(0.55, "rgba(200,255,62,0.12)");
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
  }

  ctx.fillStyle = "rgba(11,13,15,0.72)";
  roundRect(ctx, 72, 96, 460, 74, 37);
  ctx.fill();
  ctx.strokeStyle = "rgba(200,255,62,0.6)";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = "#c8ff3e";
  ctx.font = "800 28px Inter, system-ui, sans-serif";
  ctx.fillText((state.profile.nickname ? `${state.profile.nickname.toUpperCase()} · ` : "") + "IRONLOG", 112, 143);

  const st = state.streaks;
  const info = st[st.mode || "weekly"];
  const icon = info.status === "frozen" ? "❄️" : info.status === "expiring" ? "⏳" : "🔥";
  const unit = st.mode === "weekly" ? "WEEK STREAK" : "DAY STREAK";

  const cy = photo ? 1160 : 680;
  ctx.fillStyle = "rgba(11,13,15,0.74)";
  roundRect(ctx, 72, cy, W - 144, 390, 42);
  ctx.fill();
  ctx.strokeStyle = "rgba(255,149,0,0.72)";
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.font = "800 124px Inter, system-ui, sans-serif";
  ctx.fillStyle = info.status === "frozen" ? "#62c8ff" : "#ffb84d";
  ctx.fillText(`${icon} ${info.streak}`, 124, cy + 168);

  ctx.font = "800 44px Inter, system-ui, sans-serif";
  ctx.fillStyle = "#ffffff";
  ctx.fillText(unit, 130, cy + 240);

  const targetSummary = summary || state.dashboard.last_workout;
  ctx.font = "600 30px ui-monospace, monospace";
  ctx.fillStyle = "#c8ff3e";
  if (targetSummary) {
    ctx.fillText(`${fmtNum(targetSummary.total_points)} PTS · ${fmtShortDur(targetSummary.duration_sec)} · ${targetSummary.total_sets} SETS`, 130, cy + 318);
  } else {
    ctx.fillText(`BEST ${info.best}${st.mode === "weekly" ? "W" : "D"} · ${state.dashboard.total_workouts} WORKOUTS`, 130, cy + 318);
  }

  if (snap && snap.caption) {
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 42px Inter, system-ui, sans-serif";
    ctx.fillText(`"${snap.caption.slice(0, 44)}"`, 76, 1650);
  }
  ctx.fillStyle = "rgba(255,255,255,0.6)";
  ctx.font = "600 26px ui-monospace, monospace";
  ctx.fillText("LOCAL PERSONAL GYM TRAINING DIARY", 76, H - 88);

  lastShareBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

$("closeShareModalBtn").addEventListener("click", () => $("shareModal").classList.remove("open"));
$("nativeShareBtn").addEventListener("click", async () => {
  if (!lastShareBlob) return;
  const file = new File([lastShareBlob], "ironlog-streak.png", { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ title: "IronLog Streak", files: [file] }); return; }
    catch (err) { if (err && err.name === "AbortError") return; }
  }
  const url = URL.createObjectURL(lastShareBlob);
  const a = document.createElement("a"); a.href = url; a.download = file.name; a.click();
  URL.revokeObjectURL(url);
  showToast("Downloaded PNG (ready to share)");
});
$("downloadShareBtn").addEventListener("click", () => {
  if (!lastShareBlob) return;
  const url = URL.createObjectURL(lastShareBlob);
  const a = document.createElement("a"); a.href = url; a.download = "ironlog-streak.png"; a.click();
  URL.revokeObjectURL(url);
  showToast("Card downloaded");
});
$("copyShareBtn").addEventListener("click", async () => {
  if (!lastShareBlob || !navigator.clipboard || typeof ClipboardItem === "undefined") {
    showToast("Copy image not supported — use Download.", true); return;
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": lastShareBlob })]);
    showToast("Copied to clipboard!");
  } catch (_) { showToast("Could not copy — use Download.", true); }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

updateCalc();
api("/api/state").then(render).catch((err) => showToast(err.message, true));
