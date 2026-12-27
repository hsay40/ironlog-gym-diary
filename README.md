# IronLog — Hit the Gym

> **A multilingual, local-first AI gym training diary that listens, learns, and coaches.**  
> Built for the **Sarvam AI Hackathon — Resolution 02: Hit the Gym**

![IronLog](ronnie.png)

## Problem Statement
**Resolution 02 — Hit the Gym:** Build a fitness or health habit app.

Most gym trackers either lock basic progress charts behind subscriptions, force account creation, or break the moment you lose signal inside a basement gym. And typing weights with chalky hands slows down every workout.

**IronLog** solves this with a single-user, offline-first gym diary paired with **Ronnie** — a hands-free conversational fitness trainer powered by **Sarvam AI** that understands English, Hindi, Hinglish, and 9 more Indian languages.

---

## Sarvam AI Integration (5 APIs)

All AI requests flow through one centralized service layer (`sarvam_service.py` locally, `netlify/functions/sarvam.mjs` on Netlify). Core logging, charts, timers, and cached audio work **100% offline** with zero API key.

| Sarvam Product | Model | Role in IronLog |
| :--- | :--- | :--- |
| **Saaras** | `saaras:v4` | Codemix STT for English, Hindi, Hinglish & regional voice commands (`input_audio_codec` & MIME normalized) |
| **Sarvam 105B** | `sarvam-105b` & `sarvam-105b-conversations` | Ronnie's strict **12-intent JSON voice agent**, machine guides, structured translations, workout recaps, insights & AI coaching |
| **Bulbul** | `bulbul:v4-flash` | Spoken workout confirmations, streak briefs, and audio form guides with **instant IndexedDB MP3 caching** |
| **Mayura / Sarvam Translate** | `mayura:v1` | Natural multilingual gym phrasing across **12 Indian languages** |
| **Token Factory** | `gemma4` | Machine photo auto-detection (`Stations` & `Library`) and Gym Snap auto-captions |

### Ronnie Voice Pipeline
```
Mic Tap
  → Sarvam Saaras v4 (STT, codemix)
  → Sarvam 105B (strict 12-intent JSON + cross-session memory)
  → Deterministic Confidence Sanity Check (60 ↔ 16 kg guard, jump check, rep check)
  → IronLog Local State (localStorage + IndexedDB)
  → Sarvam Bulbul v4-flash TTS (with 0ms IndexedDB clip cache + device TTS fallback)
```

---

## Key Features

### 1. **Ronnie** — Floating Mascot Trainer & Voice Agent
- Always-reachable floating avatar FAB (`ronnie.png`) with breathing ring, animated 4-bar waveform, and inline chat toggle (`💬`).
- **12 validated intents:** `start_workout`, `log_set`, `update_last_set`, `undo_last_set`, `start_rest_timer`, `stop_rest_timer`, `next_exercise`, `skip_exercise`, `workout_status`, `finish_workout`, `clarification`, `unknown`.
- **Cross-Session Memory:** Knows your **last 5 workouts, recent muscle-group volume, PRs, plateau alerts, and streak** — answers *"What should I train today?"* and celebrates **brand-new 1RM PRs** verbally on finish.
- **Confidence-Based Voice Sanity Check:** Catches noisy-gym mishearings (e.g. `16 kg` vs `60 kg`, sudden `>45%` jumps, `>40` reps) and shows quick-tap chips (`[60 kg] [16 kg] [Edit] [Cancel]`) instead of silently logging bad data.
- **Unified Voice + Chat History** persisted locally, plus `Mute`, `Clear`, `Cancel`, **`↺ Undo`**, echo prevention, 4s duplicate-transcript guard, and zero raw audio storage.
- **Gym, Health & Hinglish STT Glossary** (handles `wrap`→`reps`, `kilo`, `maara`, `pichla set`, `dedh min`, `do min`, `badha do`, muscle aliases, and injury safety) + full **IronLog App Map**.
- Signature coaching lines: *"Yeah buddy!"* and *"Light weight, baby!"*

### 2. Home Tab (Daily Habit Hub)
- **Top Motivation Quote Banner** with refresh control.
- **Snapchat-Style Streak Hero:** Weekly or Daily streaks, flame/hourglass/frozen indicators, milestones, editable **Streak Freeze** balance (`0–30`), and 10+ week bar chart.
- **Daily Active Burn & Health Ring:** Deterministic workout + step calories vs. daily target, **BMI badge** (Name / Weight / Height), non-workout steps filter, **Rest Day** toggle, and expandable **Activity Split** (*Brisk Walk*, *Incline Treadmill*, *Light Jog / Cycling*).
- **Gym Snaps Strip:** `3:4` progress photos with camera/upload, Sarvam Vision auto-caption, **`×` Delete**, and **1080×1920 Shareable Story Card** (Share / Download / Copy).

### 3. Live Workout Tracking
- Elapsed session timer (UTC-safe, Pause / Resume / End / Discard), floating active-session pill, and elapsed **+ voice-triggered Countdown Rest Timer**.
- **Station → Exercise separation:** Log multiple exercises on the same machine via the inline **`Exercise on this machine`** dropdown (with `+ Custom exercise…`).
- **Inline Weight Increment Editor:** Edit `Inc [kg]` directly inside each Strength card and step weight with `−` / `+` buttons (saved per machine).
- **`Confirm Voice Log`** modal with inline **`+ New Station`** quick-create when a mentioned machine isn't saved yet.
- Post-workout summary with Strength vs. Cardio breakdown, AI Recap, Listen, Translate & Share Card.

### 4. Stations & Free Real Equipment Photos
- **10 starter machines** auto-seeded for fresh/empty profiles (never overwriting existing user data):
  `Bench Press`, `Incline Chest Press`, `Lat Pulldown`, `Seated Cable Row`, `Shoulder Press`, `Leg Press`, `Squat Rack`, `Bicep Curl`, `Tricep Pushdown`, `Treadmill`.
- Bundled local photos under `/stations/*.jpg` (`640×400`, optimized Unsplash & Wikimedia Commons assets) — instant load, **100% offline**, automatically overridden by user-uploaded photos.
- Unlimited custom stations, `#number`, Strength/Cardio mode, Primary/Secondary muscle chips, **`✨ Auto-Detect`** from photo, and archive/restore.

### 5. Analytics & Insights (`Overview | PRs | Muscles | Station | 1RM`)
- **Transparent formulas (deterministic local JS/Python):**
  - Epley 1RM: `Weight × (1 + Reps / 30)` (`= Weight` when `Reps == 1`, includes additional weight)
  - Strength Points: `Sets × Total Weight × (1 + Reps / 30)`
  - Strength kcal estimate: `MET × 3.5 × weight_kg / 200 × duration_min`
  - Step kcal estimate: `steps × weight_kg × 0.0005`
- **26-week Calendar Heatmap**, Raw/Normalized workload chart, **PRs showcase**, **17-muscle interactive SVG body heatmap** (Push/Pull & Upper/Lower balance), **per-station progression/plateau detection**, and standalone **1RM Calculator** (`50%–95%` training zones).

### 6. Machine Library & Visual Guides (`📖`)
- Lookup by station, name, or **`✨ Identify Photo`** (Sarvam Vision).
- **3D tilt animated SVG form diagrams** + Primary (Coral) / Secondary (Sky) muscle maps + **Possible Exercises** list.
- **12-Language Switching** (cached offline), **Listen** controls (`0.75×–1.5×`, Bulbul MP3 cache + browser TTS fallback), seat/pin notes, and **`+ Add as Station`**.

### 7. 12 Supported Indian Languages
English (`en-IN`), Hinglish (`enhi`), Hindi (`hi-IN`), Bengali (`bn-IN`), Gujarati (`gu-IN`), Kannada (`kn-IN`), Malayalam (`ml-IN`), Marathi (`mr-IN`), Odia (`od-IN`), Punjabi (`pa-IN`), Tamil (`ta-IN`), Telugu (`te-IN`).

---

## Privacy & Local-First Design
- No accounts, no login, no ads, no paid tiers, no external database.
- Binary media (photos & TTS audio) stored in **IndexedDB** with `<canvas>` compression (`max 1080px`, JPEG `0.8`) — never bloating `localStorage`.
- JSON export automatically strips API keys; safe **Merge** deduplicates records by `id` using `updatedAt`.
- Zero raw audio stored on device or server.

---

## Quick Start

### Option A: Run Locally (Python + Sarvam SDK)
```bash
pip install -r requirements.txt
```
Create a `.env` file in the project root:
```env
SARVAM_API_KEY=your_sarvam_api_key_here
```
Start the server:
```bash
python app.py
```
Open `http://127.0.0.1:8000`.

### Option B: Deploy to Netlify (Zero Extra Dependencies)
1. Push this repo to GitHub and import into **Netlify**.
2. In **Site Configuration → Environment Variables**, add `SARVAM_API_KEY` (Functions/Runtime scope).
3. Deploy — `netlify/functions/sarvam.mjs` proxies Sarvam securely with zero npm dependencies.

---

## 60-Second Hackathon Demo Script
1. Open the app → **10 starter machines** with real photos & **Ronnie** avatar are immediately ready.
2. Tap **Ronnie** → *"Start my pull workout."* (Starts live session + speaks *"Yeah buddy!"*).
3. Say *"Lat pulldown, 45 kilos, 12 reps."* → logs immediately + shows `↺ Undo`.
4. Say *"Next set, 10 reps."* → inherits station & `45 kg`.
5. Say *"Actually, make it 50 kilos."* → edits last set in place (no duplicate).
6. Say *"Lat pulldown, 15 kilos, 10 reps."* → triggers **Confidence Sanity Check** quick-tap chips (`50 kg` / `15 kg`).
7. Say *"Rest for 90 seconds."* → starts amber countdown timer.
8. Say *"Finish workout."* → opens summary card + celebrates any **new 1RM PR** verbally.

---

## Project Structure
```
index.html                  # App shell, 4 tabs, modals, floating Ronnie FAB
styles.css                  # Dark editorial-athletic design system
app.js                      # UI, charts, Ronnie voice agent, TTS cache, sanity checks
local_adapter.js            # Browser localStorage + IndexedDB adapter for static hosting
app.py                      # Local Python ThreadingHTTPServer backend
sarvam_service.py           # Centralized Sarvam AI service layer (Python)
fitness_engine.py           # Deterministic 1RM, volume, heatmap, progression & kcal math
netlify/functions/sarvam.mjs # Netlify serverless Sarvam proxy (zero npm deps)
stations/*.jpg              # 10 optimized offline gym machine photos
ronnie.png                  # Optimized Ronnie mascot avatar
```

## Media Attribution
Starter machine photos in `/stations/*.jpg` are sourced from free-to-use **Unsplash** and **Wikimedia Commons** assets, cropped and optimized locally for offline performance.
