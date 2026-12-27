"""IronLog — Personal Gym Training Diary (single-user, local-first, offline-first).

Zero extra dependencies beyond Python stdlib (plus optional `sarvamai` SDK).
All AI calls route strictly through `sarvam_service.py`.
All fitness math (Epley 1RM, volume, progression, muscle load, calories) lives in `fitness_engine.py`.
Run: python app.py
"""

from __future__ import annotations

import base64
import csv
import datetime as dt
import hmac
import io
import json
import os
import re
import threading
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from fitness_engine import (
    MUSCLE_GROUPS,
    calc_cardio_points,
    calc_e1rm,
    calc_strength_points,
    calc_volume,
    compute_daily_calories,
    compute_muscle_heatmap,
    compute_station_progression,
    suggest_muscles,
)
from sarvam_service import (
    ALLOWED_VOICE_IDS,
    CONV_MODEL,
    CHAT_MODEL,
    LANGUAGE_CONFIG,
    SarvamService,
    SarvamServiceError,
)

BASE_DIR = Path(__file__).parent
ENV_PATH = BASE_DIR / ".env"
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR)))
DATA_PATH = DATA_DIR / "data.json"
INDEX_PATH = BASE_DIR / "index.html"
STYLES_PATH = BASE_DIR / "styles.css"
APP_JS_PATH = BASE_DIR / "app.js"
LOCAL_ADAPTER_PATH = BASE_DIR / "local_adapter.js"
UPLOADS_DIR = DATA_DIR / "uploads"
AI_AUDIO_DIR = UPLOADS_DIR / "ai_audio"
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8000"))
APP_PASSWORD = os.environ.get("APP_PASSWORD", "").strip()

DATA_LOCK = threading.Lock()
MAX_UPLOAD_BYTES = 12 * 1024 * 1024
ALLOWED_IMAGE_EXTS = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
MIME_TO_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
WEEKLY_MILESTONES = [4, 12, 26, 52]
DAILY_MILESTONES = [7, 14, 30, 100]


def load_env() -> None:
    if not ENV_PATH.exists():
        return
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env()
ENV_API_KEY = os.environ.get("SARVAM_API_KEY", "").strip()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def now_iso() -> str:
    return dt.datetime.now().replace(microsecond=0).isoformat()


def today_date() -> dt.date:
    return dt.date.today()


def iso_week_key(d: dt.date) -> str:
    iso = d.isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def week_start_from_date(d: dt.date) -> dt.date:
    return d - dt.timedelta(days=d.weekday())


def parse_iso_date(value: str | None) -> dt.date:
    if not value:
        return today_date()
    try:
        return dt.date.fromisoformat(value[:10])
    except ValueError:
        return today_date()


def parse_iso_dt(value: str | None) -> dt.datetime | None:
    if not value:
        return None
    try:
        return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        return None


def safe_float(value: Any, default: float = 0.0) -> float:
    try:
        if value in (None, ""):
            return default
        return float(value)
    except (ValueError, TypeError):
        return default


def safe_int(value: Any, default: int = 0) -> int:
    try:
        if value in (None, ""):
            return default
        return int(round(float(value)))
    except (ValueError, TypeError):
        return default


def normalize_muscle_list(raw: Any) -> list[str]:
    if isinstance(raw, str):
        raw = [x.strip() for x in raw.split(",") if x.strip()]
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw:
        m = str(item).strip().lower()
        if m in MUSCLE_GROUPS and m not in out:
            out.append(m)
    return out


# ---------------------------------------------------------------------------
# Storage & Non-Destructive Migration (Schema v3)
# ---------------------------------------------------------------------------

def default_data() -> dict[str, Any]:
    return {
        "version": 3,
        "profile": {
            "nickname": "",
            "intro_seen": False,
            "streak_mode": "weekly",
            "freezes_available": 2,
            "body_weight_kg": 70.0,
            "height_cm": 170.0,
            "daily_cal_target": 450.0,
            "strength_met": 5.0,
            "ai_settings": {
                "enabled": True,
                "api_key": "",
                "preferred_language": "en-IN",
                "preferred_voice": "ashwin_en_sports_energetic",
                "device_tts_fallback": True,
            },
        },
        "stations": [],
        "sessions": [],
        "frozen_weeks": [],
        "daily_activity": {},       # {"YYYY-MM-DD": {"steps": 0, "non_workout_steps_only": true, "rest_day": false, "strength_met": 5.0}}
        "machine_library": [],      # saved tutorials + personal seat settings + notes + translations + audio_cache refs
        "progression_snapshots": {},# {"station_id": last snapshot dict}
        "ai_cache": {},             # bounded local AI response cache
        "snaps": [],
        "chat": [],
    }


def migrate_data(raw: Any) -> dict[str, Any]:
    base = default_data()
    if not isinstance(raw, dict):
        return base
    out = dict(base)
    if isinstance(raw.get("profile"), dict):
        prof = dict(base["profile"])
        for k, v in raw["profile"].items():
            if k == "ai_settings" and isinstance(v, dict):
                ai = dict(base["profile"]["ai_settings"])
                ai.update(v)
                prof["ai_settings"] = ai
            else:
                prof[k] = v
        out["profile"] = prof

    # Migrate stations non-destructively (add weight_increment + muscle arrays if missing)
    migrated_stations = []
    for st in raw.get("stations") or []:
        if not isinstance(st, dict):
            continue
        item = dict(st)
        item.setdefault("number", "")
        item.setdefault("mode", "strength")
        item.setdefault("photo", None)
        item.setdefault("archived", False)
        item.setdefault("weight_increment", 2.5)
        prim = normalize_muscle_list(item.get("primary_muscles"))
        sec = normalize_muscle_list(item.get("secondary_muscles"))
        if not prim and not sec:
            prim, sec = suggest_muscles(item.get("name", ""), item.get("mode", "strength"))
        item["primary_muscles"] = prim
        item["secondary_muscles"] = sec
        migrated_stations.append(item)
    out["stations"] = migrated_stations

    out["sessions"] = raw.get("sessions") if isinstance(raw.get("sessions"), list) else []
    out["frozen_weeks"] = sorted({str(w) for w in (raw.get("frozen_weeks") or []) if w})
    out["daily_activity"] = raw.get("daily_activity") if isinstance(raw.get("daily_activity"), dict) else {}
    out["machine_library"] = raw.get("machine_library") if isinstance(raw.get("machine_library"), list) else []
    out["progression_snapshots"] = raw.get("progression_snapshots") if isinstance(raw.get("progression_snapshots"), dict) else {}
    out["ai_cache"] = raw.get("ai_cache") if isinstance(raw.get("ai_cache"), dict) else {}
    out["snaps"] = raw.get("snaps") if isinstance(raw.get("snaps"), list) else []
    out["chat"] = raw.get("chat") if isinstance(raw.get("chat"), list) else []
    out["version"] = 3
    return out


def load_data() -> dict[str, Any]:
    with DATA_LOCK:
        if not DATA_PATH.exists():
            data = default_data()
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            DATA_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")
            return data
        try:
            raw = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        except Exception:
            raw = default_data()
        return migrate_data(raw)


def save_data(data: dict[str, Any]) -> None:
    with DATA_LOCK:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        DATA_PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# Single centralized Sarvam AI service instance
SARVAM = SarvamService(
    get_data=load_data,
    save_data=save_data,
    env_api_key=ENV_API_KEY,
    audio_cache_dir=AI_AUDIO_DIR,
)


# ---------------------------------------------------------------------------
# Entry / Session Helpers (reuse canonical formulas!)
# ---------------------------------------------------------------------------

def enrich_entry(entry: dict[str, Any], station: dict[str, Any] | None = None) -> dict[str, Any]:
    mode = entry.get("mode") or (station.get("mode") if station else "strength")
    st_name = entry.get("station_name") or (station["name"] if station else "Station")
    ex_name = str(entry.get("exercise_name") or st_name).strip()[:80] or st_name
    out: dict[str, Any] = {
        "id": entry.get("id") or uuid.uuid4().hex[:10],
        "station_id": entry.get("station_id") or (station["id"] if station else ""),
        "station_name": st_name,
        "exercise_name": ex_name,
        "station_number": entry.get("station_number") if entry.get("station_number") is not None else (station.get("number", "") if station else ""),
        "mode": mode,
        "logged_at": entry.get("logged_at") or now_iso(),
        "note": str(entry.get("note") or "")[:160],
    }
    if mode == "cardio":
        dur = max(0.0, safe_float(entry.get("duration_min"), 0.0))
        add_w = max(0.0, safe_float(entry.get("additional_weight"), 0.0))
        cals = max(0.0, safe_float(entry.get("calories"), 0.0))
        out.update({
            "duration_min": round(dur, 2),
            "additional_weight": round(add_w, 2),
            "calories": round(cals, 1),
            "points": calc_cardio_points(dur, add_w, cals),
        })
    else:
        sets = max(1, safe_int(entry.get("sets"), 1))
        reps = max(1, safe_int(entry.get("reps"), 1))
        weight = max(0.0, safe_float(entry.get("weight"), 0.0))
        add_w = max(0.0, safe_float(entry.get("additional_weight"), 0.0))
        rpe_raw = entry.get("rpe")
        rpe = None
        if rpe_raw not in (None, "", 0):
            rpe = round(max(1.0, min(10.0, safe_float(rpe_raw))), 1)
        out.update({
            "sets": sets,
            "reps": reps,
            "weight": round(weight, 2),
            "additional_weight": round(add_w, 2),
            "total_weight": round(weight + add_w, 2),
            "rpe": rpe,
            "e1rm": calc_e1rm(weight, add_w, reps),
            "points": calc_strength_points(sets, weight, add_w, reps),
            "volume": calc_volume(sets, reps, weight, add_w),
        })
    return out


def compute_session_duration_sec(session: dict[str, Any]) -> int:
    if not session.get("is_active"):
        return max(0, safe_int(session.get("duration_sec"), 0))
    started = parse_iso_dt(session.get("started_at"))
    if not started:
        return 0
    paused_sec = max(0, safe_int(session.get("paused_sec"), 0))
    if session.get("is_paused") and session.get("paused_at"):
        paused_at = parse_iso_dt(session.get("paused_at")) or dt.datetime.now()
        return max(0, int((paused_at - started).total_seconds()) - paused_sec)
    return max(0, int((dt.datetime.now() - started).total_seconds()) - paused_sec)


def summarize_session(session: dict[str, Any]) -> dict[str, Any]:
    entries = session.get("entries") or []
    strength_pts = 0.0
    cardio_pts = 0.0
    total_sets = 0
    total_volume = 0.0
    station_ids: set[str] = set()
    for e in entries:
        pts = safe_float(e.get("points"), 0.0)
        if e.get("mode") == "cardio":
            cardio_pts += pts
            total_sets += 1
        else:
            strength_pts += pts
            total_sets += max(1, safe_int(e.get("sets"), 1))
            total_volume += safe_float(e.get("volume"), 0.0)
        if e.get("station_id"):
            station_ids.add(e["station_id"])
    total_pts = round(strength_pts + cardio_pts, 2)
    s_pct = round((strength_pts / total_pts) * 100, 1) if total_pts > 0 else 0.0
    c_pct = round(100.0 - s_pct, 1) if total_pts > 0 else 0.0
    last_logged = max((e.get("logged_at", "") for e in entries), default="") if entries else ""
    return {
        "id": session["id"],
        "date": session.get("date", ""),
        "started_at": session.get("started_at", ""),
        "ended_at": session.get("ended_at"),
        "duration_sec": compute_session_duration_sec(session),
        "paused_sec": max(0, safe_int(session.get("paused_sec"), 0)),
        "is_active": bool(session.get("is_active")),
        "is_paused": bool(session.get("is_paused")),
        "paused_at": session.get("paused_at"),
        "retroactive": bool(session.get("retroactive")),
        "note": session.get("note", ""),
        "entries": entries,
        "total_points": total_pts,
        "strength_points": round(strength_pts, 2),
        "cardio_points": round(cardio_pts, 2),
        "strength_pct": s_pct,
        "cardio_pct": c_pct,
        "exercise_count": len(station_ids) if station_ids else len(entries),
        "entry_count": len(entries),
        "total_sets": total_sets,
        "total_volume": round(total_volume, 2),
        "last_logged_at": last_logged,
    }


def completed_sessions(data: dict[str, Any]) -> list[dict[str, Any]]:
    items = [summarize_session(s) for s in data.get("sessions", []) if not s.get("is_active")]
    items.sort(key=lambda s: (s.get("date", ""), s.get("started_at", "")), reverse=True)
    return items


def find_active_session(data: dict[str, Any]) -> dict[str, Any] | None:
    return next((s for s in data.get("sessions", []) if s.get("is_active")), None)


def find_station(data: dict[str, Any], station_id: str) -> dict[str, Any] | None:
    return next((st for st in data.get("stations", []) if st.get("id") == station_id), None)


def active_voice_context(data: dict[str, Any]) -> dict[str, Any]:
    active = find_active_session(data)
    if active and active.get("entries"):
        last = active["entries"][-1]
        return {
            "last_station_id": last.get("station_id"),
            "last_station_name": last.get("station_name"),
            "last_weight": last.get("weight"),
            "last_additional_weight": last.get("additional_weight", 0),
            "last_reps": last.get("reps"),
            "last_sets": last.get("sets"),
            "last_rpe": last.get("rpe"),
        }
    return {"last_station_id": None, "last_weight": None}


# ---------------------------------------------------------------------------
# Streaks, Dashboard, Station Stats & Insights
# ---------------------------------------------------------------------------

def compute_streaks(data: dict[str, Any], completed: list[dict[str, Any]]) -> dict[str, Any]:
    now = dt.datetime.now()
    today = now.date()
    cur_week_start = week_start_from_date(today)
    cur_week_key = iso_week_key(today)
    frozen_set = set(data.get("frozen_weeks", []))

    workouts_by_week: dict[str, int] = {}
    points_by_week: dict[str, float] = {}
    workouts_by_day: dict[str, int] = {}
    for s in completed:
        d = parse_iso_date(s.get("date"))
        d_iso = d.isoformat()
        wk = iso_week_key(d)
        workouts_by_week[wk] = workouts_by_week.get(wk, 0) + 1
        points_by_week[wk] = round(points_by_week.get(wk, 0.0) + s["total_points"], 2)
        workouts_by_day[d_iso] = workouts_by_day.get(d_iso, 0) + 1

    snaps_by_day: dict[str, int] = {}
    for sn in data.get("snaps", []):
        d_iso = sn.get("date")
        if d_iso:
            snaps_by_day[d_iso] = snaps_by_day.get(d_iso, 0) + 1

    def week_kept(wk: str) -> bool:
        return workouts_by_week.get(wk, 0) > 0 or wk in frozen_set

    weekly_streak = 0
    cur_has = workouts_by_week.get(cur_week_key, 0) > 0
    cur_frozen = cur_week_key in frozen_set
    prev_start = cur_week_start - dt.timedelta(days=7)
    prev_key = iso_week_key(prev_start)

    if cur_has or cur_frozen:
        weekly_status = "frozen" if (cur_frozen and not cur_has) else "active"
        cursor = cur_week_start
        while week_kept(iso_week_key(cursor)):
            weekly_streak += 1
            cursor -= dt.timedelta(days=7)
    elif week_kept(prev_key):
        weekly_status = "expiring"
        cursor = prev_start
        while week_kept(iso_week_key(cursor)):
            weekly_streak += 1
            cursor -= dt.timedelta(days=7)
    else:
        weekly_status = "broken"

    all_week_keys = set(workouts_by_week.keys()) | frozen_set
    best_weekly = 0
    if all_week_keys:
        min_date = min(parse_iso_date(s.get("date")) for s in completed) if completed else today
        start_w = week_start_from_date(min_date)
        run = 0
        c = start_w
        while c <= cur_week_start:
            if week_kept(iso_week_key(c)):
                run += 1
                best_weekly = max(best_weekly, run)
            else:
                run = 0
            c += dt.timedelta(days=7)

    end_of_week = dt.datetime.combine(cur_week_start + dt.timedelta(days=7), dt.time.min)
    sec_left_week = max(0, int((end_of_week - now).total_seconds()))

    earliest = min((parse_iso_date(s.get("date")) for s in completed), default=today)
    span_start = min(week_start_from_date(earliest), cur_week_start - dt.timedelta(days=7 * 11))
    all_weeks: list[dict[str, Any]] = []
    c = span_start
    while c <= cur_week_start:
        wk = iso_week_key(c)
        wcount = workouts_by_week.get(wk, 0)
        frozen = wk in frozen_set
        all_weeks.append({
            "week": wk,
            "start": c.isoformat(),
            "label": c.strftime("%b %d"),
            "workouts": wcount,
            "points": points_by_week.get(wk, 0.0),
            "frozen": frozen,
            "active": wcount > 0 or frozen,
            "is_current": c == cur_week_start,
        })
        c += dt.timedelta(days=7)

    today_iso = today.isoformat()
    yest_iso = (today - dt.timedelta(days=1)).isoformat()
    daily_streak = 0
    if workouts_by_day.get(today_iso, 0) > 0:
        daily_status = "active"
        dc = today
        while workouts_by_day.get(dc.isoformat(), 0) > 0:
            daily_streak += 1
            dc -= dt.timedelta(days=1)
    elif workouts_by_day.get(yest_iso, 0) > 0:
        daily_status = "expiring"
        dc = today - dt.timedelta(days=1)
        while workouts_by_day.get(dc.isoformat(), 0) > 0:
            daily_streak += 1
            dc -= dt.timedelta(days=1)
    else:
        daily_status = "broken"

    sorted_days = sorted(parse_iso_date(k) for k, v in workouts_by_day.items() if v > 0)
    best_daily = 0
    d_run = 0
    prev_d: dt.date | None = None
    for d in sorted_days:
        d_run = d_run + 1 if (prev_d and (d - prev_d).days == 1) else 1
        best_daily = max(best_daily, d_run)
        prev_d = d

    tomorrow_start = dt.datetime.combine(today + dt.timedelta(days=1), dt.time.min)
    sec_left_day = max(0, int((tomorrow_start - now).total_seconds()))

    next_w_ms = next((m for m in WEEKLY_MILESTONES if m > weekly_streak), ((weekly_streak // 26) + 1) * 26)
    next_d_ms = next((m for m in DAILY_MILESTONES if m > daily_streak), ((daily_streak // 50) + 1) * 50)

    return {
        "mode": data["profile"].get("streak_mode", "weekly"),
        "weekly": {
            "streak": weekly_streak,
            "best": best_weekly,
            "status": weekly_status,
            "current_week": cur_week_key,
            "current_week_frozen": cur_frozen,
            "workouts_this_week": workouts_by_week.get(cur_week_key, 0),
            "seconds_left": sec_left_week,
            "next_milestone": next_w_ms,
            "milestones": [{"target": m, "unlocked": best_weekly >= m or weekly_streak >= m} for m in WEEKLY_MILESTONES],
            "freezes_available": max(0, safe_int(data["profile"].get("freezes_available"), 2)),
            "frozen_weeks": sorted(frozen_set),
        },
        "daily": {
            "streak": daily_streak,
            "best": best_daily,
            "status": daily_status,
            "seconds_left": sec_left_day,
            "next_milestone": next_d_ms,
            "milestones": [{"target": m, "unlocked": best_daily >= m or daily_streak >= m} for m in DAILY_MILESTONES],
        },
        "weeks_history": all_weeks,
        "snaps_by_day": snaps_by_day,
    }


def compute_dashboard(data: dict[str, Any], completed: list[dict[str, Any]]) -> dict[str, Any]:
    today = today_date()
    cur_week = iso_week_key(today)
    cur_month = today.strftime("%Y-%m")
    workouts_week = sum(1 for s in completed if iso_week_key(parse_iso_date(s["date"])) == cur_week)
    workouts_month = sum(1 for s in completed if s.get("date", "").startswith(cur_month))
    durations = [s["duration_sec"] for s in completed if s["duration_sec"] > 0]
    typical_dur = int(round(sum(durations) / len(durations))) if durations else 0
    last_w = completed[0] if completed else None
    has_sets = any(bool(s.get("entries")) for s in data["sessions"])
    onboarding = {
        "has_station": len(data["stations"]) > 0,
        "started_workout": len(data["sessions"]) > 0,
        "logged_first_set": has_sets,
        "all_done": len(data["stations"]) > 0 and len(data["sessions"]) > 0 and has_sets,
    }
    return {
        "workouts_this_week": workouts_week,
        "workouts_this_month": workouts_month,
        "total_workouts": len(completed),
        "typical_duration_sec": typical_dur,
        "last_workout": last_w,
        "onboarding": onboarding,
    }


def compute_station_stats(data: dict[str, Any], station_id: str, timeframe: str = "all") -> dict[str, Any]:
    station = find_station(data, station_id)
    if not station:
        raise ValueError("Station not found.")

    tf_days = {"3m": 90, "6m": 180, "1y": 365}.get(timeframe)
    cutoff = (today_date() - dt.timedelta(days=tf_days)).isoformat() if tf_days else None
    mode = station.get("mode", "strength")
    all_points_series: list[dict[str, Any]] = []

    for s in sorted(data.get("sessions", []), key=lambda x: (x.get("date", ""), x.get("started_at", ""))):
        if s.get("is_active"):
            continue
        matching = [e for e in (s.get("entries") or []) if e.get("station_id") == station_id]
        if not matching:
            continue
        date_iso = s.get("date", "")
        if mode == "cardio":
            dur = sum(safe_float(e.get("duration_min")) for e in matching)
            cals = sum(safe_float(e.get("calories")) for e in matching)
            add_w = max((safe_float(e.get("additional_weight")) for e in matching), default=0.0)
            pts = sum(safe_float(e.get("points")) for e in matching)
            row = {
                "session_id": s["id"],
                "date": date_iso,
                "points": round(pts, 2),
                "duration_min": round(dur, 2),
                "calories": round(cals, 1),
                "additional_weight": round(add_w, 2),
                "entries": matching,
            }
        else:
            pts = sum(safe_float(e.get("points")) for e in matching)
            total_sets = sum(max(1, safe_int(e.get("sets"), 1)) for e in matching)
            total_reps = sum(max(1, safe_int(e.get("sets"), 1)) * max(1, safe_int(e.get("reps"), 1)) for e in matching)
            weights = [safe_float(e.get("weight")) + safe_float(e.get("additional_weight")) for e in matching]
            max_weight = max(weights, default=0.0)
            avg_weight = (
                sum((safe_float(e.get("weight")) + safe_float(e.get("additional_weight"))) * max(1, safe_int(e.get("sets"), 1)) for e in matching)
                / total_sets if total_sets else 0.0
            )
            best_e1rm = max((safe_float(e.get("e1rm")) for e in matching), default=0.0)
            volume = sum(safe_float(e.get("volume")) for e in matching)
            row = {
                "session_id": s["id"],
                "date": date_iso,
                "points": round(pts, 2),
                "max_weight": round(max_weight, 2),
                "avg_weight": round(avg_weight, 2),
                "e1rm": round(best_e1rm, 2),
                "reps": total_reps,
                "sets": total_sets,
                "volume": round(volume, 2),
                "entries": matching,
            }
        all_points_series.append(row)

    def pct_delta(cur: float, prev: float) -> float | None:
        if prev is None or prev == 0:
            return None
        return round(((cur - prev) / prev) * 100.0, 1)

    filtered = [r for r in all_points_series if not cutoff or r["date"] >= cutoff]
    if mode == "cardio":
        pb = {
            "max_points": max((r["points"] for r in all_points_series), default=0.0),
            "max_duration_min": max((r["duration_min"] for r in all_points_series), default=0.0),
            "max_calories": max((r["calories"] for r in all_points_series), default=0.0),
            "max_additional_weight": max((r["additional_weight"] for r in all_points_series), default=0.0),
        }
        deltas = {}
        if len(all_points_series) >= 2:
            cur, prev = all_points_series[-1], all_points_series[-2]
            deltas = {
                "points": pct_delta(cur["points"], prev["points"]),
                "duration_min": pct_delta(cur["duration_min"], prev["duration_min"]),
                "calories": pct_delta(cur["calories"], prev["calories"]),
                "additional_weight": pct_delta(cur["additional_weight"], prev["additional_weight"]),
            }
    else:
        pb = {
            "max_e1rm": max((r["e1rm"] for r in all_points_series), default=0.0),
            "max_weight": max((r["max_weight"] for r in all_points_series), default=0.0),
            "max_points": max((r["points"] for r in all_points_series), default=0.0),
            "max_volume": max((r["volume"] for r in all_points_series), default=0.0),
            "max_reps": max((r["reps"] for r in all_points_series), default=0),
            "max_sets": max((r["sets"] for r in all_points_series), default=0),
        }
        deltas = {}
        if len(all_points_series) >= 2:
            cur, prev = all_points_series[-1], all_points_series[-2]
            deltas = {
                "points": pct_delta(cur["points"], prev["points"]),
                "e1rm": pct_delta(cur["e1rm"], prev["e1rm"]),
                "max_weight": pct_delta(cur["max_weight"], prev["max_weight"]),
                "avg_weight": pct_delta(cur["avg_weight"], prev["avg_weight"]),
                "reps": pct_delta(cur["reps"], prev["reps"]),
                "sets": pct_delta(cur["sets"], prev["sets"]),
            }

    progression = compute_station_progression(station, data.get("sessions", []))
    return {
        "station": station_public(station),
        "timeframe": timeframe,
        "sessions_total": len(all_points_series),
        "series": filtered,
        "latest": all_points_series[-1] if all_points_series else None,
        "pb": pb,
        "deltas": deltas,
        "progression": progression,
    }


def compute_insights(data: dict[str, Any], completed: list[dict[str, Any]]) -> dict[str, Any]:
    chron = list(reversed(completed))
    station_pts_lists: dict[str, list[float]] = {}
    for s in chron:
        per_st: dict[str, float] = {}
        for e in s["entries"]:
            sid = e.get("station_id") or e.get("station_name")
            per_st[sid] = per_st.get(sid, 0.0) + safe_float(e.get("points"))
        for sid, pts in per_st.items():
            station_pts_lists.setdefault(sid, []).append(pts)
    station_avg = {sid: (sum(vals) / len(vals)) for sid, vals in station_pts_lists.items() if vals and sum(vals) > 0}

    points_history = []
    for s in chron:
        per_st: dict[str, float] = {}
        for e in s["entries"]:
            sid = e.get("station_id") or e.get("station_name")
            per_st[sid] = per_st.get(sid, 0.0) + safe_float(e.get("points"))
        ratios = [(pts / station_avg[sid]) * 100.0 for sid, pts in per_st.items() if sid in station_avg and station_avg[sid] > 0]
        points_history.append({
            "session_id": s["id"],
            "date": s["date"],
            "total_points": s["total_points"],
            "strength_points": s["strength_points"],
            "cardio_points": s["cardio_points"],
            "normalized_index": round(sum(ratios) / len(ratios), 1) if ratios else 100.0,
            "exercises": s["exercise_count"],
        })

    day_totals: dict[str, dict[str, Any]] = {}
    for s in completed:
        d_iso = s["date"]
        item = day_totals.setdefault(d_iso, {"workouts": 0, "points": 0.0, "duration_sec": 0})
        item["workouts"] += 1
        item["points"] = round(item["points"] + s["total_points"], 2)
        item["duration_sec"] += s["duration_sec"]

    total_weight_moved = round(sum(s["total_volume"] for s in completed), 1)
    total_time_sec = sum(s["duration_sec"] for s in completed)
    if completed:
        first_d = min(parse_iso_date(s["date"]) for s in completed)
        weeks_span = max(1.0, ((today_date() - first_d).days + 1) / 7.0)
        avg_per_week = round(len(completed) / weeks_span, 2)
    else:
        avg_per_week = 0.0

    pbs = []
    for st in data.get("stations", []):
        st_stats = compute_station_stats(data, st["id"], "all")
        if st_stats["sessions_total"] == 0:
            continue
        pbs.append({
            "station_id": st["id"],
            "name": st["name"],
            "number": st.get("number", ""),
            "mode": st.get("mode", "strength"),
            "archived": bool(st.get("archived")),
            "sessions": st_stats["sessions_total"],
            "pb": st_stats["pb"],
            "deltas": st_stats["deltas"],
            "progression_status": st_stats["progression"]["status"],
        })

    return {
        "points_history": points_history,
        "heatmap": day_totals,
        "overall": {
            "total_workouts": len(completed),
            "total_weight_moved": total_weight_moved,
            "total_time_sec": total_time_sec,
            "avg_workouts_per_week": avg_per_week,
            "total_points": round(sum(s["total_points"] for s in completed), 1),
        },
        "station_pbs": pbs,
    }


def station_public(st: dict[str, Any]) -> dict[str, Any]:
    out = dict(st)
    photo = st.get("photo")
    out["photo_url"] = f"/uploads/{photo}" if photo else None
    return out


def public_profile(prof: dict[str, Any]) -> dict[str, Any]:
    """Never expose raw API key in client state responses."""
    out = dict(prof)
    ai = dict(out.get("ai_settings") or {})
    ai.pop("api_key", None)
    out["ai_settings"] = ai
    return out


def build_state_payload(data: dict[str, Any]) -> dict[str, Any]:
    completed = completed_sessions(data)
    active_raw = find_active_session(data)
    active = summarize_session(active_raw) if active_raw else None
    streaks = compute_streaks(data, completed)
    dashboard = compute_dashboard(data, completed)
    insights = compute_insights(data, completed)

    today_iso = today_date().isoformat()
    daily_calories = compute_daily_calories(
        body_weight_kg=safe_float(data["profile"].get("body_weight_kg"), 70.0),
        target_kcal=safe_float(data["profile"].get("daily_cal_target"), 500.0),
        date_iso=today_iso,
        sessions=data.get("sessions", []),
        activity_entry=(data.get("daily_activity") or {}).get(today_iso),
        default_met=safe_float(data["profile"].get("strength_met"), 5.0),
    )

    progressions = {
        st["id"]: compute_station_progression(st, data.get("sessions", []))
        for st in data.get("stations", [])
    }

    snaps = sorted(data.get("snaps", []), key=lambda s: s.get("ts", ""), reverse=True)[:40]
    snaps_out = [
        {"id": s["id"], "date": s["date"], "ts": s.get("ts", ""), "caption": s.get("caption", ""), "url": f"/uploads/{s['filename']}"}
        for s in snaps if s.get("filename")
    ]

    ai_status = SARVAM.public_status(data)
    return {
        "profile": public_profile(data["profile"]),
        "stations": [station_public(st) for st in data["stations"]],
        "active_session": active,
        "recent_sessions": completed[:40],
        "streaks": streaks,
        "dashboard": dashboard,
        "insights": insights,
        "progressions": progressions,
        "daily_calories": daily_calories,
        "muscle_groups": MUSCLE_GROUPS,
        "machine_library": data.get("machine_library", []),
        "snaps": snaps_out,
        "chat": data.get("chat", [])[-30:],
        "ai": ai_status,
        "api_configured": ai_status["ready"],
        "languages": ai_status["languages"],
        "formulas": {
            "e1rm": "1RM = (Weight + Additional Weight) × (1 + Reps / 30)  [If Reps == 1, 1RM = Total Weight]",
            "strength_points": "Points = Sets × (Weight + Additional Weight) × (1 + Reps / 30)",
            "cardio_points": "Points = Calories × (1 + Additional Weight / 100) + Duration (min) × 10",
            "strength_kcal": "MET × 3.5 × BodyWeight (kg) / 200 × Duration (min)",
            "step_kcal": "Steps × BodyWeight (kg) × 0.0005",
        },
    }


def sanitize_backup_export(data: dict[str, Any]) -> dict[str, Any]:
    """Never include plaintext API keys in exported backups."""
    copy_data = json.loads(json.dumps(data, ensure_ascii=False))
    if isinstance(copy_data.get("profile"), dict) and isinstance(copy_data["profile"].get("ai_settings"), dict):
        copy_data["profile"]["ai_settings"]["api_key"] = ""
    return copy_data


# ---------------------------------------------------------------------------
# Multipart & Upload Validation
# ---------------------------------------------------------------------------

def parse_multipart(content_type: str, body: bytes) -> tuple[dict[str, str], dict[str, tuple[bytes, str, str]]]:
    match = re.search(r'boundary=(?:"([^"]+)"|([^;]+))', content_type)
    if not match:
        raise ValueError("Missing multipart boundary.")
    boundary = (match.group(1) or match.group(2)).strip().encode("utf-8")
    fields: dict[str, str] = {}
    files: dict[str, tuple[bytes, str, str]] = {}
    for part in body.split(b"--" + boundary):
        if b"Content-Disposition" not in part:
            continue
        header_end = part.find(b"\r\n\r\n")
        if header_end == -1:
            continue
        headers_raw = part[:header_end].decode("utf-8", errors="ignore")
        payload = part[header_end + 4:]
        if payload.endswith(b"\r\n"):
            payload = payload[:-2]
        name_match = re.search(r'name="([^"]+)"', headers_raw)
        if not name_match:
            continue
        field_name = name_match.group(1)
        fn_match = re.search(r'filename="([^"]*)"', headers_raw)
        if fn_match and fn_match.group(1):
            ct_match = re.search(r"Content-Type:\s*([^\r\n]+)", headers_raw, re.IGNORECASE)
            filename = fn_match.group(1)
            mime = ct_match.group(1).strip() if ct_match else "application/octet-stream"
            files[field_name] = (payload, filename, mime)
        else:
            fields[field_name] = payload.decode("utf-8", errors="ignore").strip()
    return fields, files


def save_uploaded_image(img_bytes: bytes, orig_name: str, mime: str) -> str:
    if not img_bytes:
        raise ValueError("Uploaded image is empty.")
    if len(img_bytes) > MAX_UPLOAD_BYTES:
        raise ValueError("Image too large (max 12 MB).")
    ext = Path(orig_name).suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTS:
        ext = MIME_TO_EXT.get(mime.lower(), "")
    if not ext:
        raise ValueError("Only JPG, PNG, WebP, or GIF images are supported.")
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex[:12]}{ext}"
    (UPLOADS_DIR / filename).write_bytes(img_bytes)
    return filename


def delete_uploaded_image(filename: str | None) -> None:
    if not filename or not re.fullmatch(r"[a-zA-Z0-9._-]+", filename):
        return
    if not UPLOADS_DIR.exists():
        return
    target = (UPLOADS_DIR / filename).resolve()
    if target.parent == UPLOADS_DIR.resolve() and target.is_file():
        target.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# HTTP Request Handler
# ---------------------------------------------------------------------------

class DiaryHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] {fmt % args}")

    def check_auth(self) -> bool:
        if not APP_PASSWORD:
            return True
        auth = self.headers.get("Authorization", "")
        if auth.startswith("Basic "):
            try:
                decoded = base64.b64decode(auth[6:].strip()).decode("utf-8")
                _, _, pw = decoded.partition(":")
                if hmac.compare_digest(pw, APP_PASSWORD):
                    return True
            except Exception:
                pass
        self.send_response(HTTPStatus.UNAUTHORIZED)
        self.send_header("WWW-Authenticate", 'Basic realm="IronLog"')
        self.send_header("Content-Length", "0")
        self.end_headers()
        return False

    def send_bytes(self, blob: bytes, content_type: str, status: int = 200, cache: str = "no-store", extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(blob)))
        self.send_header("Cache-Control", cache)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(blob)

    def send_json(self, payload: Any, status: int = 200, extra_headers: dict[str, str] | None = None) -> None:
        blob = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_bytes(blob, "application/json; charset=utf-8", status=status, extra_headers=extra_headers)

    def read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self) -> None:
        if not self.check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path in ("/", "/index.html"):
            self.send_bytes(INDEX_PATH.read_bytes(), "text/html; charset=utf-8")
            return
        if path == "/styles.css":
            self.send_bytes(STYLES_PATH.read_bytes(), "text/css; charset=utf-8")
            return
        if path == "/app.js":
            self.send_bytes(APP_JS_PATH.read_bytes(), "application/javascript; charset=utf-8")
            return
        if path == "/local_adapter.js":
            self.send_bytes(LOCAL_ADAPTER_PATH.read_bytes(), "application/javascript; charset=utf-8")
            return
        if path == "/api/state":
            self.send_json(build_state_payload(load_data()))
            return
        if path == "/api/library":
            self.send_json({"items": load_data().get("machine_library", [])})
            return
        if path == "/api/muscles/heatmap":
            rng = (qs.get("range") or ["7d"])[0]
            today = today_date()
            if rng == "today":
                start_d, end_d = today.isoformat(), today.isoformat()
            elif rng == "30d":
                start_d, end_d = (today - dt.timedelta(days=29)).isoformat(), today.isoformat()
            elif rng == "custom":
                start_d = (qs.get("start") or [(today - dt.timedelta(days=6)).isoformat()])[0]
                end_d = (qs.get("end") or [today.isoformat()])[0]
            else:
                start_d, end_d = (today - dt.timedelta(days=6)).isoformat(), today.isoformat()
            data = load_data()
            self.send_json(compute_muscle_heatmap(data["stations"], data["sessions"], start_date=start_d, end_date=end_d))
            return
        if path.startswith("/api/stations/") and path.endswith("/stats"):
            sid = path[len("/api/stations/"):-len("/stats")].strip("/")
            tf = (qs.get("timeframe") or ["all"])[0]
            try:
                self.send_json(compute_station_stats(load_data(), sid, tf))
            except ValueError as exc:
                self.send_json({"error": str(exc)}, status=404)
            return
        if path.startswith("/api/stations/") and path.endswith("/progression"):
            sid = path[len("/api/stations/"):-len("/progression")].strip("/")
            data = load_data()
            st = find_station(data, sid)
            if not st:
                self.send_json({"error": "Station not found."}, status=404)
                return
            self.send_json(compute_station_progression(st, data["sessions"]))
            return
        if path == "/api/export/json":
            blob = json.dumps(sanitize_backup_export(load_data()), indent=2, ensure_ascii=False).encode("utf-8")
            self.send_bytes(
                blob,
                "application/json; charset=utf-8",
                extra_headers={"Content-Disposition": f'attachment; filename="ironlog-backup-{today_date().isoformat()}.json"'},
            )
            return
        if path == "/api/export/csv":
            data = load_data()
            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow([
                "session_id", "date", "duration_sec", "station_number", "station_name",
                "mode", "sets", "reps", "weight", "additional_weight", "rpe", "e1rm",
                "volume", "duration_min", "calories", "points", "note", "logged_at",
            ])
            for s in data.get("sessions", []):
                if s.get("is_active"):
                    continue
                for e in s.get("entries", []):
                    writer.writerow([
                        s.get("id", ""), s.get("date", ""), s.get("duration_sec", 0),
                        e.get("station_number", ""), e.get("station_name", ""), e.get("mode", ""),
                        e.get("sets", ""), e.get("reps", ""), e.get("weight", ""),
                        e.get("additional_weight", ""), e.get("rpe", ""), e.get("e1rm", ""),
                        e.get("volume", ""), e.get("duration_min", ""), e.get("calories", ""),
                        e.get("points", ""), e.get("note", ""), e.get("logged_at", ""),
                    ])
            self.send_bytes(
                buf.getvalue().encode("utf-8"),
                "text/csv; charset=utf-8",
                extra_headers={"Content-Disposition": f'attachment; filename="ironlog-workouts-{today_date().isoformat()}.csv"'},
            )
            return
        if path == "/ronnie.png":
            target = BASE_DIR / "ronnie.png"
            if target.is_file():
                self.send_bytes(target.read_bytes(), "image/png", cache="public, max-age=86400")
                return
        if path.startswith("/stations/"):
            filename = path[len("/stations/"):]
            if re.fullmatch(r"[a-z0-9_-]+\.jpg", filename):
                target = (BASE_DIR / "stations" / filename).resolve()
                if target.is_file():
                    self.send_bytes(target.read_bytes(), "image/jpeg", cache="public, max-age=86400")
                    return
        if path.startswith("/uploads/ai_audio/"):
            filename = path[len("/uploads/ai_audio/"):]
            if not re.fullmatch(r"[a-zA-Z0-9._-]+\.mp3", filename) or not AI_AUDIO_DIR.exists():
                self.send_json({"error": "Not found"}, status=404)
                return
            target = (AI_AUDIO_DIR / filename).resolve()
            if target.parent != AI_AUDIO_DIR.resolve() or not target.is_file():
                self.send_json({"error": "Not found"}, status=404)
                return
            self.send_bytes(target.read_bytes(), "audio/mpeg", cache="public, max-age=86400")
            return
        if path.startswith("/uploads/"):
            filename = path[len("/uploads/"):]
            if not re.fullmatch(r"[a-zA-Z0-9._-]+", filename):
                self.send_json({"error": "Invalid filename"}, status=400)
                return
            if not UPLOADS_DIR.exists():
                self.send_json({"error": "Not found"}, status=404)
                return
            target = (UPLOADS_DIR / filename).resolve()
            if target.parent != UPLOADS_DIR.resolve() or not target.is_file():
                self.send_json({"error": "Not found"}, status=404)
                return
            mime = ALLOWED_IMAGE_EXTS.get(target.suffix.lower(), "application/octet-stream")
            self.send_bytes(target.read_bytes(), mime, cache="public, max-age=3600")
            return
        self.send_json({"error": "Not found"}, status=404)

    def do_POST(self) -> None:
        if not self.check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            routes = {
                "/api/profile": self.handle_profile,
                "/api/activity/daily": self.handle_daily_activity,
                "/api/streak/freeze": self.handle_toggle_freeze,
                "/api/stations/create": self.handle_create_station,
                "/api/stations/update": self.handle_update_station,
                "/api/stations/archive": self.handle_archive_station,
                "/api/sessions/start": self.handle_start_session,
                "/api/sessions/pause": self.handle_pause_session,
                "/api/sessions/resume": self.handle_resume_session,
                "/api/sessions/end": self.handle_end_session,
                "/api/sessions/discard": self.handle_discard_session,
                "/api/sessions/delete": self.handle_delete_session,
                "/api/sessions/retroactive": self.handle_retroactive_session,
                "/api/sessions/entry": self.handle_log_entry,
                "/api/sessions/entry/update": self.handle_update_entry,
                "/api/sessions/entry/delete": self.handle_delete_entry,
                "/api/sessions/repeat-last": self.handle_repeat_last,
                "/api/import/json": self.handle_import_json,
                "/api/snaps/upload": self.handle_upload_snap,
                "/api/snaps/delete": self.handle_delete_snap,
                # AI Settings & Cache
                "/api/ai/settings": self.handle_ai_settings,
                "/api/ai/test": self.handle_ai_test,
                "/api/ai/cache/clear": self.handle_ai_cache_clear,
                # Feature 1: Voice Logging & Conversational Voice Workout Agent
                "/api/ai/voice-parse": self.handle_ai_voice_parse,
                "/api/ai/quick-log": self.handle_ai_voice_parse,
                "/api/ai/voice-agent": self.handle_ai_voice_agent,
                # Feature 2: Optional Hindi/Hinglish progression explanation
                "/api/ai/explain-progression": self.handle_ai_explain_progression,
                # Feature 4: Unified Machine Library, Vision OCR, Tutorials, Translate, Bulbul TTS
                "/api/library/save": self.handle_library_save,
                "/api/library/delete": self.handle_library_delete,
                "/api/library/generate": self.handle_library_generate,
                "/api/library/translate": self.handle_library_translate,
                "/api/library/tts": self.handle_library_tts,
                "/api/ai/identify-machine": self.handle_ai_identify_machine,
                "/api/ai/detect-station": self.handle_ai_identify_machine,
                # Existing Sarvam AI diary actions (all via SARVAM service!)
                "/api/ai/streak-brief": self.handle_ai_streak_brief,
                "/api/ai/session-recap": self.handle_ai_session_recap,
                "/api/ai/analyze-insights": self.handle_ai_analyze_insights,
                "/api/ai/station-insight": self.handle_ai_station_insight,
                "/api/ai/caption-snap": self.handle_ai_caption_snap,
                "/api/ai/translate": self.handle_ai_translate,
                "/api/coach": self.handle_coach,
                "/api/coach/clear": self.handle_clear_chat,
                "/api/tts": self.handle_tts,
                "/api/transcribe": self.handle_transcribe,
            }
            handler = routes.get(path)
            if not handler:
                self.send_json({"error": "Not found"}, status=404)
                return
            handler()
        except SarvamServiceError as exc:
            self.send_json({"error": str(exc), "offline": exc.offline, "rate_limited": exc.rate_limited}, status=exc.status)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self.send_json({"error": str(exc)}, status=500)

    # --- Profile, Daily Activity & Streaks ---

    def handle_profile(self) -> None:
        body = self.read_json()
        data = load_data()
        prof = data["profile"]
        if "nickname" in body:
            prof["nickname"] = str(body.get("nickname") or "").strip()[:40]
        if "intro_seen" in body:
            prof["intro_seen"] = bool(body.get("intro_seen"))
        if body.get("streak_mode") in ("weekly", "daily"):
            prof["streak_mode"] = body["streak_mode"]
        if "freezes_available" in body:
            prof["freezes_available"] = max(0, min(30, safe_int(body["freezes_available"], 2)))
        if "body_weight_kg" in body:
            bw = safe_float(body["body_weight_kg"], -1)
            if bw < 1 or bw > 300:
                raise ValueError("Body weight must be between 1 and 300 kg.")
            prof["body_weight_kg"] = round(bw, 1)
        if "height_cm" in body:
            ht = safe_float(body["height_cm"], -1)
            if ht < 80 or ht > 260:
                raise ValueError("Height must be between 80 and 260 cm.")
            prof["height_cm"] = round(ht, 1)
        if "daily_cal_target" in body:
            tgt = safe_float(body["daily_cal_target"], -1)
            if tgt <= 0 or tgt > 10000:
                raise ValueError("Daily calorie target must be greater than 0 (up to 10000 kcal).")
            prof["daily_cal_target"] = round(tgt, 0)
        if "strength_met" in body:
            met = safe_float(body["strength_met"], 5.0)
            prof["strength_met"] = round(max(1.0, min(15.0, met)), 1)
        prof["updatedAt"] = now_iso()
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_daily_activity(self) -> None:
        body = self.read_json()
        date_iso = parse_iso_date(body.get("date")).isoformat()
        data = load_data()
        cur = dict((data.get("daily_activity") or {}).get(date_iso) or {})
        if "steps" in body:
            cur["steps"] = max(0, min(150000, safe_int(body["steps"], 0)))
        if "non_workout_steps_only" in body:
            cur["non_workout_steps_only"] = bool(body["non_workout_steps_only"])
        if "rest_day" in body:
            cur["rest_day"] = bool(body["rest_day"])
        if "strength_met" in body:
            cur["strength_met"] = round(max(2.0, min(12.0, safe_float(body["strength_met"], 5.0))), 1)
        data.setdefault("daily_activity", {})[date_iso] = cur
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_toggle_freeze(self) -> None:
        body = self.read_json()
        data = load_data()
        wk = str(body.get("week") or iso_week_key(today_date())).strip()
        frozen = set(data.get("frozen_weeks", []))
        if wk in frozen:
            frozen.remove(wk)
            data["profile"]["freezes_available"] = min(12, safe_int(data["profile"].get("freezes_available"), 2) + 1)
        else:
            avail = safe_int(data["profile"].get("freezes_available"), 2)
            if avail <= 0:
                raise ValueError("No Streak Freezes left. Adjust balance in Settings.")
            frozen.add(wk)
            data["profile"]["freezes_available"] = avail - 1
        data["frozen_weeks"] = sorted(frozen)
        save_data(data)
        self.send_json(build_state_payload(data))

    # --- Stations ---

    def handle_create_station(self) -> None:
        ct = self.headers.get("Content-Type", "")
        if "multipart/form-data" in ct:
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            fields, files = parse_multipart(ct, raw)
            name = fields.get("name", "").strip()
            number = fields.get("number", "").strip()
            mode = fields.get("mode", "strength").strip().lower()
            inc = safe_float(fields.get("weight_increment"), 2.5)
            prim = normalize_muscle_list(fields.get("primary_muscles"))
            sec = normalize_muscle_list(fields.get("secondary_muscles"))
            photo_name = save_uploaded_image(*files["photo"]) if "photo" in files else None
        else:
            body = self.read_json()
            name = str(body.get("name") or "").strip()
            number = str(body.get("number") or "").strip()
            mode = str(body.get("mode") or "strength").strip().lower()
            inc = safe_float(body.get("weight_increment"), 2.5)
            prim = normalize_muscle_list(body.get("primary_muscles"))
            sec = normalize_muscle_list(body.get("secondary_muscles"))
            photo_name = None
        if not name:
            raise ValueError("Station name is required.")
        if mode not in ("strength", "cardio"):
            mode = "strength"
        if not prim and not sec:
            prim, sec = suggest_muscles(name, mode)
        data = load_data()
        station = {
            "id": uuid.uuid4().hex[:10],
            "name": name[:60],
            "number": number[:12].lstrip("#"),
            "mode": mode,
            "weight_increment": round(max(0.25, min(50.0, inc)), 2),
            "primary_muscles": prim,
            "secondary_muscles": sec,
            "photo": photo_name,
            "archived": False,
            "created_at": now_iso(),
        }
        data["stations"].append(station)
        save_data(data)
        payload = build_state_payload(data)
        payload["created_station"] = station_public(station)
        self.send_json(payload)

    def handle_update_station(self) -> None:
        ct = self.headers.get("Content-Type", "")
        if "multipart/form-data" in ct:
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            fields, files = parse_multipart(ct, raw)
            sid = fields.get("id", "").strip()
            name = fields.get("name")
            number = fields.get("number")
            mode = fields.get("mode")
            inc = fields.get("weight_increment")
            prim = fields.get("primary_muscles")
            sec = fields.get("secondary_muscles")
            remove_photo = fields.get("remove_photo", "").lower() in ("true", "1", "yes")
            new_photo = save_uploaded_image(*files["photo"]) if "photo" in files else None
        else:
            body = self.read_json()
            sid = str(body.get("id") or "").strip()
            name = body.get("name")
            number = body.get("number")
            mode = body.get("mode")
            inc = body.get("weight_increment")
            prim = body.get("primary_muscles")
            sec = body.get("secondary_muscles")
            remove_photo = bool(body.get("remove_photo"))
            new_photo = None
        data = load_data()
        st = find_station(data, sid)
        if not st:
            raise ValueError("Station not found.")
        if name is not None and str(name).strip():
            st["name"] = str(name).strip()[:60]
        if number is not None:
            st["number"] = str(number).strip()[:12].lstrip("#")
        if mode in ("strength", "cardio"):
            st["mode"] = mode
        if inc not in (None, ""):
            st["weight_increment"] = round(max(0.25, min(50.0, safe_float(inc, 2.5))), 2)
        if prim is not None:
            st["primary_muscles"] = normalize_muscle_list(prim)
        if sec is not None:
            st["secondary_muscles"] = normalize_muscle_list(sec)
        if remove_photo and st.get("photo"):
            delete_uploaded_image(st["photo"])
            st["photo"] = None
        if new_photo:
            if st.get("photo"):
                delete_uploaded_image(st["photo"])
            st["photo"] = new_photo
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_archive_station(self) -> None:
        body = self.read_json()
        sid = str(body.get("id") or "").strip()
        data = load_data()
        st = find_station(data, sid)
        if not st:
            raise ValueError("Station not found.")
        st["archived"] = not bool(st.get("archived")) if "archived" not in body else bool(body["archived"])
        save_data(data)
        self.send_json(build_state_payload(data))

    # --- Sessions ---

    def handle_start_session(self) -> None:
        data = load_data()
        if not find_active_session(data):
            data["sessions"].append({
                "id": uuid.uuid4().hex[:10],
                "date": today_date().isoformat(),
                "started_at": now_iso(),
                "ended_at": None,
                "duration_sec": 0,
                "paused_sec": 0,
                "is_active": True,
                "is_paused": False,
                "paused_at": None,
                "retroactive": False,
                "note": "",
                "entries": [],
            })
            save_data(data)
        self.send_json(build_state_payload(data))

    def handle_pause_session(self) -> None:
        data = load_data()
        s = find_active_session(data)
        if not s:
            raise ValueError("No active workout.")
        if not s.get("is_paused"):
            s["is_paused"] = True
            s["paused_at"] = now_iso()
            save_data(data)
        self.send_json(build_state_payload(data))

    def handle_resume_session(self) -> None:
        data = load_data()
        s = find_active_session(data)
        if not s:
            raise ValueError("No active workout.")
        if s.get("is_paused"):
            pa = parse_iso_dt(s.get("paused_at"))
            if pa:
                s["paused_sec"] = max(0, safe_int(s.get("paused_sec"), 0)) + max(0, int((dt.datetime.now() - pa).total_seconds()))
            s["is_paused"] = False
            s["paused_at"] = None
            save_data(data)
        self.send_json(build_state_payload(data))

    def handle_end_session(self) -> None:
        body = self.read_json()
        data = load_data()
        s = find_active_session(data)
        if not s:
            raise ValueError("No active workout.")
        if not s.get("entries"):
            raise ValueError("Log at least one exercise before ending, or discard.")
        dur = compute_session_duration_sec(s)
        if body.get("override_duration_min") not in (None, ""):
            dur = max(60, int(safe_float(body["override_duration_min"]) * 60))
        s["duration_sec"] = dur
        s["ended_at"] = now_iso()
        s["is_active"] = False
        s["is_paused"] = False
        s["paused_at"] = None
        if body.get("note") is not None:
            s["note"] = str(body.get("note") or "").strip()[:240]

        # Snapshot progression for touched stations
        touched = {e.get("station_id") for e in s.get("entries", []) if e.get("station_id")}
        for sid in touched:
            st = find_station(data, sid)
            if st:
                data.setdefault("progression_snapshots", {})[sid] = compute_station_progression(st, data["sessions"])

        save_data(data)
        payload = build_state_payload(data)
        payload["summary"] = summarize_session(s)
        self.send_json(payload)

    def handle_discard_session(self) -> None:
        data = load_data()
        data["sessions"] = [s for s in data["sessions"] if not s.get("is_active")]
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_delete_session(self) -> None:
        body = self.read_json()
        sid = str(body.get("id") or "").strip()
        data = load_data()
        data["sessions"] = [s for s in data["sessions"] if s.get("id") != sid]
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_log_entry(self) -> None:
        body = self.read_json()
        data = load_data()
        sid = str(body.get("session_id") or "").strip()
        session = next((s for s in data["sessions"] if s.get("id") == sid), None) if sid else find_active_session(data)
        if not session:
            raise ValueError("No active workout session found.")
        station = find_station(data, str(body.get("station_id") or "").strip())
        if not station:
            raise ValueError("Please pick a valid gym station.")
        entry = enrich_entry({**body, "mode": station.get("mode", "strength")}, station)
        session.setdefault("entries", []).append(entry)
        save_data(data)
        payload = build_state_payload(data)
        payload["logged_entry"] = entry
        self.send_json(payload)

    def handle_repeat_last(self) -> None:
        data = load_data()
        session = find_active_session(data)
        if not session or not session.get("entries"):
            raise ValueError("No previous set to repeat yet in this session.")
        last = dict(session["entries"][-1])
        last.pop("id", None)
        last["logged_at"] = now_iso()
        station = find_station(data, last.get("station_id", ""))
        entry = enrich_entry(last, station)
        session["entries"].append(entry)
        save_data(data)
        payload = build_state_payload(data)
        payload["logged_entry"] = entry
        self.send_json(payload)

    def handle_update_entry(self) -> None:
        body = self.read_json()
        data = load_data()
        sid = str(body.get("session_id") or "").strip()
        eid = str(body.get("entry_id") or "").strip()
        session = next((s for s in data["sessions"] if s.get("id") == sid), None) if sid else find_active_session(data)
        if not session or not session.get("entries"):
            raise ValueError("No logged set found to update.")
        idx = next((i for i, e in enumerate(session["entries"]) if e.get("id") == eid), -1) if eid else len(session["entries"]) - 1
        if idx < 0:
            raise ValueError("Set not found.")
        cur = dict(session["entries"][idx])
        for k in ("sets", "reps", "weight", "additional_weight", "rpe", "duration_min", "calories"):
            if k in body and body[k] is not None:
                cur[k] = body[k]
        station = find_station(data, cur.get("station_id", ""))
        updated = enrich_entry(cur, station)
        updated["id"] = cur["id"]
        updated["logged_at"] = cur.get("logged_at") or now_iso()
        session["entries"][idx] = updated
        save_data(data)
        payload = build_state_payload(data)
        payload["updated_entry"] = updated
        self.send_json(payload)

    def handle_delete_entry(self) -> None:
        body = self.read_json()
        sid = str(body.get("session_id") or "").strip()
        eid = str(body.get("entry_id") or "").strip()
        data = load_data()
        session = next((s for s in data["sessions"] if s.get("id") == sid), None) if sid else find_active_session(data)
        if not session:
            raise ValueError("Session not found.")
        session["entries"] = [e for e in session.get("entries", []) if e.get("id") != eid]
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_retroactive_session(self) -> None:
        body = self.read_json()
        date_iso = parse_iso_date(body.get("date")).isoformat()
        duration_min = max(1.0, safe_float(body.get("duration_min"), 45.0))
        note = str(body.get("note") or "").strip()[:240]
        data = load_data()
        built = []
        for item in body.get("entries") or []:
            st = find_station(data, str(item.get("station_id") or ""))
            if not st:
                continue
            ic = dict(item)
            ic["logged_at"] = f"{date_iso}T12:00:00"
            built.append(enrich_entry(ic, st))
        if not built:
            raise ValueError("Add at least one exercise entry.")
        session = {
            "id": uuid.uuid4().hex[:10],
            "date": date_iso,
            "started_at": f"{date_iso}T12:00:00",
            "ended_at": f"{date_iso}T12:{min(59, int(duration_min)):02d}:00",
            "duration_sec": int(duration_min * 60),
            "paused_sec": 0,
            "is_active": False,
            "is_paused": False,
            "paused_at": None,
            "retroactive": True,
            "note": note,
            "entries": built,
        }
        data["sessions"].append(session)
        save_data(data)
        payload = build_state_payload(data)
        payload["summary"] = summarize_session(session)
        self.send_json(payload)

    # --- Backup Import ---

    def handle_import_json(self) -> None:
        body = self.read_json()
        mode = str(body.get("mode") or "merge")
        incoming = body.get("data")
        if not isinstance(incoming, dict):
            raise ValueError("Invalid JSON backup format.")
        migrated = migrate_data(incoming)
        if mode == "replace":
            # Preserve existing local API key if backup had it stripped
            cur = load_data()
            if not migrated["profile"]["ai_settings"].get("api_key"):
                migrated["profile"]["ai_settings"]["api_key"] = cur["profile"]["ai_settings"].get("api_key", "")
            save_data(migrated)
            self.send_json(build_state_payload(migrated))
            return

        data = load_data()
        for coll in ("stations", "sessions", "snaps", "machine_library"):
            merged_map: dict[str, dict[str, Any]] = {
                x["id"]: x for x in data[coll] if isinstance(x, dict) and x.get("id")
            }
            for item in migrated[coll]:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                iid = item["id"]
                if iid not in merged_map:
                    merged_map[iid] = item
                else:
                    inc_ts = str(item.get("updatedAt") or item.get("updated_at") or item.get("ts") or "")
                    cur_ts = str(merged_map[iid].get("updatedAt") or merged_map[iid].get("updated_at") or merged_map[iid].get("ts") or "")
                    if inc_ts and (not cur_ts or inc_ts > cur_ts):
                        merged_map[iid] = item
            data[coll] = list(merged_map.values())

        data["frozen_weeks"] = sorted(set(data["frozen_weeks"]) | set(migrated["frozen_weeks"]))
        for d_iso, entry in (migrated.get("daily_activity") or {}).items():
            data.setdefault("daily_activity", {}).setdefault(d_iso, entry)
        for sid, snap in (migrated.get("progression_snapshots") or {}).items():
            data.setdefault("progression_snapshots", {}).setdefault(sid, snap)

        inc_prof = migrated.get("profile") or {}
        inc_ts = str(inc_prof.get("updatedAt") or "")
        cur_ts = str(data["profile"].get("updatedAt") or "")
        if inc_ts and (not cur_ts or inc_ts > cur_ts):
            for k in ("body_weight_kg", "height_cm", "daily_cal_target", "strength_met", "freezes_available"):
                if k in inc_prof:
                    data["profile"][k] = inc_prof[k]
            data["profile"]["updatedAt"] = inc_ts
        save_data(data)
        self.send_json(build_state_payload(data))

    # --- Snaps ---

    def handle_upload_snap(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("Upload must be a valid image under 12 MB.")
        fields, files = parse_multipart(self.headers.get("Content-Type", ""), self.rfile.read(length))
        entry = files.get("image") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("Please select an image file.")
        filename = save_uploaded_image(*entry)
        data = load_data()
        data["snaps"].append({
            "id": uuid.uuid4().hex[:10],
            "date": today_date().isoformat(),
            "ts": now_iso(),
            "filename": filename,
            "caption": fields.get("caption", "")[:140],
        })
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_delete_snap(self) -> None:
        body = self.read_json()
        sid = str(body.get("id") or "").strip()
        data = load_data()
        removed = None
        kept = []
        for sn in data.get("snaps", []):
            if sn.get("id") == sid:
                removed = sn.get("filename")
            else:
                kept.append(sn)
        data["snaps"] = kept
        save_data(data)
        delete_uploaded_image(removed)
        self.send_json(build_state_payload(data))

    # --- Centralized Sarvam AI Settings & Cache ---

    def handle_ai_settings(self) -> None:
        body = self.read_json()
        data = load_data()
        ai = data["profile"].setdefault("ai_settings", {})
        if "enabled" in body:
            ai["enabled"] = bool(body["enabled"])
        if "api_key" in body:
            val = str(body["api_key"] or "").strip()
            ai["api_key"] = val
            SARVAM.reset_client()
        if "clear_api_key" in body and body["clear_api_key"]:
            ai["api_key"] = ""
            SARVAM.reset_client()
        if body.get("preferred_language") in LANGUAGE_CONFIG:
            ai["preferred_language"] = body["preferred_language"]
        if body.get("preferred_voice") in ALLOWED_VOICE_IDS:
            ai["preferred_voice"] = body["preferred_voice"]
        if "device_tts_fallback" in body:
            ai["device_tts_fallback"] = bool(body["device_tts_fallback"])
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_ai_test(self) -> None:
        self.send_json(SARVAM.test_connection())

    def handle_ai_cache_clear(self) -> None:
        result = SARVAM.clear_cache()
        payload = build_state_payload(load_data())
        payload["cleared"] = result
        self.send_json(payload)

    # --- Feature 1: Smart Voice Workout Parsing (preview only!) ---

    def handle_ai_voice_agent(self) -> None:
        body = self.read_json()
        data = load_data()
        transcript = str(body.get("transcript") or body.get("text") or "").strip()
        language = str(body.get("language") or data["profile"]["ai_settings"].get("preferred_language") or "en-IN")
        context = body.get("context") if isinstance(body.get("context"), dict) else {}
        res = SARVAM.run_voice_agent(
            transcript=transcript,
            stations=data.get("stations", []),
            context=context,
            language=language,
        )
        self.send_json(res)

    def handle_ai_voice_parse(self) -> None:
        body = self.read_json()
        transcript = str(body.get("text") or body.get("transcript") or "").strip()
        if not transcript:
            raise ValueError("Please type or speak a workout command.")
        data = load_data()
        res = SARVAM.parse_voice_workout(
            transcript=transcript,
            stations=data.get("stations", []),
            active_context=active_voice_context(data),
        )
        self.send_json(res)

    # --- Feature 2: Optional Hindi/Hinglish Progression Explanation ---

    def handle_ai_explain_progression(self) -> None:
        body = self.read_json()
        sid = str(body.get("station_id") or "").strip()
        lang = str(body.get("language") or "enhi")
        data = load_data()
        st = find_station(data, sid)
        if not st:
            raise ValueError("Station not found.")
        prog = compute_station_progression(st, data.get("sessions", []))
        res = SARVAM.explain_progression(station_name=st["name"], progression=prog, language=lang)
        self.send_json({**res, "progression": prog})

    # --- Feature 4: Unified Personal Machine Library & Tutorials ---

    def handle_library_save(self) -> None:
        body = self.read_json()
        data = load_data()
        lib = data.setdefault("machine_library", [])
        item_id = str(body.get("id") or "").strip()
        station_id = str(body.get("station_id") or "").strip() or None
        name = str(body.get("name") or "").strip()[:80]
        if not name:
            raise ValueError("Machine name is required.")

        existing = None
        if item_id:
            existing = next((x for x in lib if x.get("id") == item_id), None)
        elif station_id:
            existing = next((x for x in lib if x.get("station_id") == station_id), None)

        if existing is None:
            existing = {
                "id": uuid.uuid4().hex[:10],
                "station_id": station_id,
                "name": name,
                "personal_seat_setting": "",
                "personal_notes": "",
                "tutorials": {},      # {"en-IN": {...}, "hi-IN": {...}, "enhi": {...}}
                "audio_cache": {},    # {"en-IN:setup": "/uploads/ai_audio/xxx.mp3"}
                "updated_at": now_iso(),
            }
            lib.append(existing)

        existing["name"] = name
        if station_id is not None:
            existing["station_id"] = station_id
        if "personal_seat_setting" in body:
            existing["personal_seat_setting"] = str(body["personal_seat_setting"] or "")[:120]
        if "personal_notes" in body:
            existing["personal_notes"] = str(body["personal_notes"] or "")[:400]
        if isinstance(body.get("tutorial"), dict):
            lang = str(body.get("language") or "en-IN")
            existing.setdefault("tutorials", {})[lang] = body["tutorial"]
        existing["updated_at"] = now_iso()
        save_data(data)
        payload = build_state_payload(data)
        payload["item"] = existing
        self.send_json(payload)

    def handle_library_delete(self) -> None:
        body = self.read_json()
        item_id = str(body.get("id") or "").strip()
        data = load_data()
        data["machine_library"] = [x for x in data.get("machine_library", []) if x.get("id") != item_id]
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_library_generate(self) -> None:
        body = self.read_json()
        name = str(body.get("name") or "").strip()
        mode = str(body.get("mode") or "strength")
        lang = str(body.get("language") or "en-IN")
        station_id = str(body.get("station_id") or "").strip() or None
        force_refresh = bool(body.get("refresh", False))
        extra = str(body.get("extra_context") or "").strip()
        if not name:
            raise ValueError("Enter a machine name first.")

        data = load_data()
        lib = data.setdefault("machine_library", [])
        existing = next(
            (x for x in lib if (station_id and x.get("station_id") == station_id) or x.get("name", "").lower() == name.lower()),
            None,
        )
        # Cache-first check inside machine_library (100% offline repeat views!)
        if existing and not force_refresh and (existing.get("tutorials") or {}).get(lang):
            self.send_json({"item": existing, "tutorial": existing["tutorials"][lang], "language": lang, "cached": True, "state": build_state_payload(data)})
            return

        gen = SARVAM.generate_machine_tutorial(machine_name=name, mode=mode, extra_context=extra, language=lang, use_cache=not force_refresh)
        data = load_data()
        lib = data.setdefault("machine_library", [])
        existing = next(
            (x for x in lib if (station_id and x.get("station_id") == station_id) or x.get("name", "").lower() == name.lower()),
            None,
        )
        if existing is None:
            existing = {
                "id": uuid.uuid4().hex[:10],
                "station_id": station_id,
                "name": gen["tutorial"]["name"] or name,
                "personal_seat_setting": "",
                "personal_notes": "",
                "tutorials": {},
                "audio_cache": {},
                "updated_at": now_iso(),
            }
            lib.append(existing)
        existing.setdefault("tutorials", {})[lang] = gen["tutorial"]
        existing["updated_at"] = now_iso()
        save_data(data)
        self.send_json({"item": existing, "tutorial": gen["tutorial"], "language": lang, "cached": gen["cached"], "state": build_state_payload(data)})

    def handle_library_translate(self) -> None:
        body = self.read_json()
        item_id = str(body.get("id") or "").strip()
        target_lang = str(body.get("target_language") or "hi-IN")
        data = load_data()
        item = next((x for x in data.get("machine_library", []) if x.get("id") == item_id), None)
        if not item or not item.get("tutorials"):
            raise ValueError("Generate a tutorial first before translating.")
        # Cache-first check!
        if item["tutorials"].get(target_lang) and not body.get("refresh"):
            self.send_json({"item": item, "tutorial": item["tutorials"][target_lang], "language": target_lang, "cached": True})
            return
        source = item["tutorials"].get("en-IN") or next(iter(item["tutorials"].values()))
        tr = SARVAM.translate_tutorial(source, target_lang)
        data = load_data()
        item = next((x for x in data.get("machine_library", []) if x.get("id") == item_id), None)
        if item:
            item.setdefault("tutorials", {})[target_lang] = tr["tutorial"]
            item["updated_at"] = now_iso()
            save_data(data)
        self.send_json({"item": item, "tutorial": tr["tutorial"], "language": target_lang, "cached": tr["cached"]})

    def handle_library_tts(self) -> None:
        body = self.read_json()
        item_id = str(body.get("id") or "").strip()
        lang = str(body.get("language") or "en-IN")
        section = str(body.get("section") or "execution").lower()
        data = load_data()
        item = next((x for x in data.get("machine_library", []) if x.get("id") == item_id), None)
        if not item:
            raise ValueError("Library item not found.")
        tut = (item.get("tutorials") or {}).get(lang) or next(iter((item.get("tutorials") or {}).values()), None)
        if not tut:
            raise ValueError("No tutorial saved for this machine yet.")

        cache_key = f"{lang}:{section}"
        cached_url = (item.get("audio_cache") or {}).get(cache_key)
        if cached_url and not body.get("refresh"):
            fname = cached_url.rsplit("/", 1)[-1]
            if re.fullmatch(r"[a-zA-Z0-9._-]+\.mp3", fname) and (AI_AUDIO_DIR / fname).is_file():
                self.send_json({"audio_url": cached_url, "cached": True, "section": section, "language": lang})
                return

        if section == "setup":
            text = f"Setup for {tut.get('name','')}. {tut.get('seat_setup','')}. Starting position: {tut.get('starting_position','')}"
        elif section == "breathing":
            text = f"Breathing cue for {tut.get('name','')}. {tut.get('breathing','')}"
        elif section == "mistakes":
            text = f"Common mistakes on {tut.get('name','')}. " + ". ".join(tut.get("common_mistakes") or []) + f". Safety: {tut.get('safety_notes','')}"
        else:
            steps = tut.get("execution_steps") or []
            text = f"How to perform {tut.get('name','')}. " + ". ".join(f"Step {i+1}: {s}" for i, s in enumerate(steps))

        tts = SARVAM.synthesize_speech(text, language=lang, use_cache=not body.get("refresh"))
        data = load_data()
        item = next((x for x in data.get("machine_library", []) if x.get("id") == item_id), None)
        if item:
            item.setdefault("audio_cache", {})[cache_key] = tts["audio_url"]
            save_data(data)
        self.send_json({"audio_url": tts["audio_url"], "audio": tts["audio"], "cached": tts["cached"], "section": section, "language": lang})

    def handle_ai_identify_machine(self) -> None:
        ct = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0"))
        if "multipart/form-data" not in ct or length <= 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("Attach a gym machine photo under 12 MB.")
        _, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("photo") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No photo found.")
        img_bytes, orig_name, mime = entry
        safe_mime = ALLOWED_IMAGE_EXTS.get(Path(orig_name).suffix.lower()) or mime
        self.send_json(SARVAM.detect_machine_from_image(img_bytes, safe_mime))

    # --- Existing Diary AI Endpoints (all routed through SARVAM!) ---

    def handle_ai_streak_brief(self) -> None:
        body = self.read_json()
        lang = str(body.get("language") or "en-IN")
        with_audio = bool(body.get("with_audio", True))
        cfg = LANGUAGE_CONFIG.get(lang, LANGUAGE_CONFIG["en-IN"])
        data = load_data()
        completed = completed_sessions(data)
        streaks = compute_streaks(data, completed)
        mode = streaks["mode"]
        info = streaks[mode]
        nick = data["profile"].get("nickname") or "champ"
        prompt = (
            f"Personal gym streak narrator. {cfg['instruction']}\n"
            f"User: {nick}. Mode: {mode}. Streak: {info['streak']} ({info['status']}), Best: {info['best']}. "
            f"Total workouts: {len(completed)}. Freezes: {streaks['weekly']['freezes_available']}.\n"
            "Write 1–2 punchy spoken sentences. No markdown, no preset workout plans."
        )
        res = SARVAM.chat_text([{"role": "user", "content": prompt}], model=CONV_MODEL, temperature=0.7, max_tokens=160)
        out: dict[str, Any] = {"text": res["text"], "language": lang}
        if with_audio and res["text"]:
            out["tts"] = SARVAM.synthesize_speech(res["text"], language=lang)
        self.send_json(out)

    def handle_ai_session_recap(self) -> None:
        body = self.read_json()
        sid = str(body.get("session_id") or "").strip()
        lang = str(body.get("language") or "en-IN")
        with_audio = bool(body.get("with_audio", False))
        cfg = LANGUAGE_CONFIG.get(lang, LANGUAGE_CONFIG["en-IN"])
        data = load_data()
        target = next((s for s in data["sessions"] if s.get("id") == sid), None)
        if not target:
            raise ValueError("Session not found.")
        summ = summarize_session(target)
        lines = [
            f"- {e['station_name']}: {e['duration_min']}m {e['calories']}cal {e['points']}pts"
            if e["mode"] == "cardio"
            else f"- {e['station_name']}: {e['sets']}x{e['reps']} @ {e['weight']}kg (+{e['additional_weight']}kg) 1RM={e['e1rm']}kg"
            for e in summ["entries"]
        ]
        prompt = (
            f"Give a crisp 2–3 sentence post-workout recap grounded ONLY in this session. {cfg['instruction']} "
            f"Date: {summ['date']} | Duration: {round(summ['duration_sec']/60,1)}m | Points: {summ['total_points']} "
            f"(Strength {summ['strength_pct']}% / Cardio {summ['cardio_pct']}%) | Sets: {summ['total_sets']}.\n"
            + "\n".join(lines)
        )
        res = SARVAM.chat_text([{"role": "user", "content": prompt}], model=CONV_MODEL, temperature=0.6, max_tokens=220, use_cache=True, cache_prefix="recap")
        out: dict[str, Any] = {"text": res["text"], "language": lang, "cached": res["cached"]}
        if with_audio and res["text"]:
            out["tts"] = SARVAM.synthesize_speech(res["text"], language=lang)
        self.send_json(out)

    def handle_ai_analyze_insights(self) -> None:
        body = self.read_json()
        lang = str(body.get("language") or "en-IN")
        cfg = LANGUAGE_CONFIG.get(lang, LANGUAGE_CONFIG["en-IN"])
        data = load_data()
        completed = completed_sessions(data)
        if not completed:
            raise ValueError("Log at least one workout first.")
        insights = compute_insights(data, completed)
        streaks = compute_streaks(data, completed)
        ov = insights["overall"]
        pbs = "\n".join(f"- {p['name']} ({p['progression_status']}): PB={p['pb']}" for p in insights["station_pbs"][:10])
        prompt = (
            f"Analyze this gym diary progress in 3–4 crisp sentences. {cfg['instruction']} No generic workout plans.\n"
            f"Totals: {ov['total_workouts']} workouts, {ov['total_weight_moved']} kg moved, {ov['avg_workouts_per_week']}/wk.\n"
            f"Streak: {streaks['weekly']['streak']}w ({streaks['weekly']['status']}), best {streaks['weekly']['best']}w.\n{pbs}"
        )
        res = SARVAM.chat_text([{"role": "user", "content": prompt}], model=CHAT_MODEL, temperature=0.5, max_tokens=300, use_cache=True, cache_prefix="ins")
        self.send_json({"text": res["text"], "language": lang, "cached": res["cached"]})

    def handle_ai_station_insight(self) -> None:
        body = self.read_json()
        sid = str(body.get("station_id") or "").strip()
        tf = str(body.get("timeframe") or "all")
        lang = str(body.get("language") or "en-IN")
        cfg = LANGUAGE_CONFIG.get(lang, LANGUAGE_CONFIG["en-IN"])
        stats = compute_station_stats(load_data(), sid, tf)
        if not stats["series"]:
            raise ValueError("No logged history for this station in this timeframe.")
        prompt = (
            f"Explain the trend on '{stats['station']['name']}' ({stats['station']['mode']}) in 2–3 sentences. {cfg['instruction']} "
            f"Status: {stats['progression']['status']}. PB: {json.dumps(stats['pb'])}. Deltas: {json.dumps(stats['deltas'])}. "
            f"No preset plans."
        )
        res = SARVAM.chat_text([{"role": "user", "content": prompt}], model=CONV_MODEL, temperature=0.5, max_tokens=200, use_cache=True, cache_prefix="st_ins")
        self.send_json({"text": res["text"], "language": lang, "cached": res["cached"]})

    def handle_ai_caption_snap(self) -> None:
        ct = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0"))
        if "multipart/form-data" not in ct or length <= 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("Attach an image under 12 MB.")
        fields, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("image") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No photo found.")
        img_bytes, orig_name, mime = entry
        safe_mime = ALLOWED_IMAGE_EXTS.get(Path(orig_name).suffix.lower()) or mime
        self.send_json(SARVAM.caption_snap(img_bytes, safe_mime, fields.get("language", "en-IN")))

    def handle_ai_translate(self) -> None:
        body = self.read_json()
        self.send_json(SARVAM.translate_text(str(body.get("text") or ""), str(body.get("target_language") or "hi-IN")))

    def handle_coach(self) -> None:
        body = self.read_json()
        message = str(body.get("message") or "").strip()
        lang = str(body.get("language") or "en-IN")
        cfg = LANGUAGE_CONFIG.get(lang, LANGUAGE_CONFIG["en-IN"])
        if not message:
            raise ValueError("Message cannot be empty.")
        data = load_data()
        completed = completed_sessions(data)
        streaks = compute_streaks(data, completed)
        insights = compute_insights(data, completed)
        ov = insights["overall"]
        sys_msg = (
            f"Concise personal gym diary assistant. Do NOT push preset workout plans. {cfg['instruction']}\n"
            f"User: {data['profile'].get('nickname') or 'Lifter'} | Streak: {streaks['weekly']['streak']}w ({streaks['weekly']['status']})\n"
            f"Workouts: {ov['total_workouts']} | Volume: {ov['total_weight_moved']} kg | Avg/wk: {ov['avg_workouts_per_week']}"
        )
        msgs = [{"role": "system", "content": sys_msg}]
        for turn in data.get("chat", [])[-8:]:
            if turn.get("role") in ("user", "assistant") and turn.get("content"):
                msgs.append({"role": turn["role"], "content": turn["content"]})
        msgs.append({"role": "user", "content": message})
        res = SARVAM.chat_text(msgs, model=CONV_MODEL, temperature=0.6, max_tokens=360)
        ts = now_iso()
        data.setdefault("chat", []).append({"role": "user", "content": message, "ts": ts})
        data["chat"].append({"role": "assistant", "content": res["text"], "ts": ts, "language": lang})
        save_data(data)
        payload = build_state_payload(data)
        payload["reply"] = res["text"]
        self.send_json(payload)

    def handle_clear_chat(self) -> None:
        data = load_data()
        data["chat"] = []
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_tts(self) -> None:
        body = self.read_json()
        self.send_json(SARVAM.synthesize_speech(str(body.get("text") or ""), language=str(body.get("language") or "en-IN")))

    def handle_transcribe(self) -> None:
        ct = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0"))
        _, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("audio") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No audio file found.")
        self.send_json(SARVAM.transcribe_audio(*entry))


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), DiaryHandler)
    print(f"IronLog Gym Training Diary running at http://{HOST}:{PORT}")
    print(f"Local data: {DATA_PATH} | Sarvam ready: {'yes' if SARVAM.is_configured() else 'no (offline-first)'}")
    print(f"Password gate: {'yes' if APP_PASSWORD else 'no (local mode)'}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
