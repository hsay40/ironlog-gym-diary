"""Personal Gym Training Diary — single-user, local-first, zero accounts.

Zero extra dependencies beyond Python stdlib (plus optional `sarvamai` if installed
and SARVAM_API_KEY is configured in .env).
Run: python app.py
"""

from __future__ import annotations

import base64
import csv
import datetime as dt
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

try:
    from sarvamai import SarvamAI
except Exception:
    SarvamAI = None  # type: ignore

BASE_DIR = Path(__file__).parent
ENV_PATH = BASE_DIR / ".env"
DATA_PATH = BASE_DIR / "data.json"
INDEX_PATH = BASE_DIR / "index.html"
STYLES_PATH = BASE_DIR / "styles.css"
APP_JS_PATH = BASE_DIR / "app.js"
UPLOADS_DIR = BASE_DIR / "uploads"
PORT = int(os.environ.get("PORT", "8000"))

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
API_KEY = os.environ.get("SARVAM_API_KEY", "").strip()
CLIENT = SarvamAI(api_subscription_key=API_KEY) if (API_KEY and SarvamAI is not None) else None

LANGUAGE_CONFIG: dict[str, dict[str, str]] = {
    "en-IN": {
        "label": "English",
        "tts_lang": "en-IN",
        "speaker": "ashwin_en_sports_energetic",
        "instruction": "Reply in crisp, practical Indian English.",
    },
    "enhi": {
        "label": "Hinglish",
        "tts_lang": "hi-IN",
        "speaker": "shubh_enhi_companion",
        "instruction": "Reply in natural Hinglish (Roman script, mix of Hindi and English).",
    },
    "hi-IN": {
        "label": "Hindi",
        "tts_lang": "hi-IN",
        "speaker": "ratan_hi_sports",
        "instruction": "Reply in natural Hindi (Devanagari script).",
    },
    "ta-IN": {
        "label": "Tamil",
        "tts_lang": "ta-IN",
        "speaker": "gokul_ta_narration",
        "instruction": "Reply in natural Tamil.",
    },
    "te-IN": {
        "label": "Telugu",
        "tts_lang": "te-IN",
        "speaker": "tarun_te_narration",
        "instruction": "Reply in natural Telugu.",
    },
    "kn-IN": {
        "label": "Kannada",
        "tts_lang": "kn-IN",
        "speaker": "chetan_kn_conversation",
        "instruction": "Reply in natural Kannada.",
    },
}


# ---------------------------------------------------------------------------
# Transparent Formulas
# ---------------------------------------------------------------------------

def calc_e1rm(weight: float, additional_weight: float, reps: int) -> float:
    """Epley 1RM formula:
    total = weight + additional_weight
    if reps == 1: 1RM = total
    else: 1RM = total * (1 + reps / 30)
    """
    total = max(0.0, float(weight) + float(additional_weight))
    r = max(1, int(reps))
    if r == 1:
        return round(total, 2)
    return round(total * (1.0 + r / 30.0), 2)


def calc_strength_points(sets: int, weight: float, additional_weight: float, reps: int) -> float:
    """Strength Training Points: sets * (weight + additional_weight) * (1 + reps / 30)."""
    total = max(0.0, float(weight) + float(additional_weight))
    s = max(1, int(sets))
    r = max(1, int(reps))
    return round(s * total * (1.0 + r / 30.0), 2)


def calc_cardio_points(duration_min: float, additional_weight: float, calories: float) -> float:
    """Cardio Training Points: calories * (1 + additional_weight / 100) + duration_min * 10."""
    dur = max(0.0, float(duration_min))
    add_w = max(0.0, float(additional_weight))
    cals = max(0.0, float(calories))
    return round(cals * (1.0 + add_w / 100.0) + dur * 10.0, 2)


# ---------------------------------------------------------------------------
# Date & Week Helpers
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


# ---------------------------------------------------------------------------
# Storage & Migration (local data.json)
# ---------------------------------------------------------------------------

def default_data() -> dict[str, Any]:
    return {
        "version": 2,
        "profile": {
            "nickname": "",
            "intro_seen": False,
            "streak_mode": "weekly",   # "weekly" or "daily"
            "freezes_available": 2,
        },
        "stations": [],
        "sessions": [],
        "frozen_weeks": [],  # e.g. ["2026-W51"]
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
        prof.update(raw["profile"])
        out["profile"] = prof
    out["stations"] = raw.get("stations") if isinstance(raw.get("stations"), list) else []
    out["sessions"] = raw.get("sessions") if isinstance(raw.get("sessions"), list) else []
    out["frozen_weeks"] = sorted({str(w) for w in (raw.get("frozen_weeks") or []) if w})
    out["snaps"] = raw.get("snaps") if isinstance(raw.get("snaps"), list) else []
    out["chat"] = raw.get("chat") if isinstance(raw.get("chat"), list) else []
    out["version"] = 2
    return out


def load_data() -> dict[str, Any]:
    with DATA_LOCK:
        if not DATA_PATH.exists():
            data = default_data()
            DATA_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")
            return data
        try:
            raw = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        except Exception:
            raw = default_data()
        return migrate_data(raw)


def save_data(data: dict[str, Any]) -> None:
    with DATA_LOCK:
        DATA_PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# ---------------------------------------------------------------------------
# Entry / Session Helpers
# ---------------------------------------------------------------------------

def enrich_entry(entry: dict[str, Any], station: dict[str, Any] | None = None) -> dict[str, Any]:
    mode = entry.get("mode") or (station.get("mode") if station else "strength")
    out = {
        "id": entry.get("id") or uuid.uuid4().hex[:10],
        "station_id": entry.get("station_id") or (station["id"] if station else ""),
        "station_name": entry.get("station_name") or (station["name"] if station else "Station"),
        "station_number": entry.get("station_number") if entry.get("station_number") is not None else (station.get("number", "") if station else ""),
        "mode": mode,
        "logged_at": entry.get("logged_at") or now_iso(),
        "note": str(entry.get("note") or "")[:160],
    }
    if mode == "cardio":
        duration_min = max(0.0, safe_float(entry.get("duration_min"), 0.0))
        add_w = max(0.0, safe_float(entry.get("additional_weight"), 0.0))
        calories = max(0.0, safe_float(entry.get("calories"), 0.0))
        out.update({
            "duration_min": round(duration_min, 2),
            "additional_weight": round(add_w, 2),
            "calories": round(calories, 1),
            "points": calc_cardio_points(duration_min, add_w, calories),
        })
    else:
        sets = max(1, safe_int(entry.get("sets"), 1))
        reps = max(1, safe_int(entry.get("reps"), 1))
        weight = max(0.0, safe_float(entry.get("weight"), 0.0))
        add_w = max(0.0, safe_float(entry.get("additional_weight"), 0.0))
        out.update({
            "sets": sets,
            "reps": reps,
            "weight": round(weight, 2),
            "additional_weight": round(add_w, 2),
            "total_weight": round(weight + add_w, 2),
            "e1rm": calc_e1rm(weight, add_w, reps),
            "points": calc_strength_points(sets, weight, add_w, reps),
            "volume": round(sets * reps * (weight + add_w), 2),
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
            total_volume += safe_float(e.get("volume"), safe_int(e.get("sets"), 1) * safe_int(e.get("reps"), 1) * (safe_float(e.get("weight")) + safe_float(e.get("additional_weight"))))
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
    for s in data.get("sessions", []):
        if s.get("is_active"):
            return s
    return None


def find_station(data: dict[str, Any], station_id: str) -> dict[str, Any] | None:
    for st in data.get("stations", []):
        if st.get("id") == station_id:
            return st
    return None


# ---------------------------------------------------------------------------
# Streaks, Dashboard, Insights & Per-Station Stats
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

    # Also allow snaps to count as daily visual indicator (not falsely inflating workout stats)
    snaps_by_day: dict[str, int] = {}
    for sn in data.get("snaps", []):
        d_iso = sn.get("date")
        if d_iso:
            snaps_by_day[d_iso] = snaps_by_day.get(d_iso, 0) + 1

    def week_kept(wk: str) -> bool:
        return workouts_by_week.get(wk, 0) > 0 or wk in frozen_set

    # Current weekly streak (consecutive weeks with >=1 workout or freeze)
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

    # Best weekly streak across history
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

    # Seconds left until end of current ISO week (Sunday 23:59:59)
    end_of_week = dt.datetime.combine(cur_week_start + dt.timedelta(days=7), dt.time.min)
    sec_left_week = max(0, int((end_of_week - now).total_seconds()))

    # Calendar-week history (all weeks from earliest activity or minimum 12 weeks)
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

    # Daily / session streak (secondary view)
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

    active_stations = [st for st in data["stations"] if not st.get("archived")]
    has_sets = any(bool(s.get("entries")) for s in data["sessions"])
    onboarding = {
        "has_station": len(data["stations"]) > 0,
        "started_workout": len(data["sessions"]) > 0,
        "logged_first_set": has_sets,
        "active_stations_count": len(active_stations),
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


def compute_station_stats(
    data: dict[str, Any],
    station_id: str,
    timeframe: str = "all",
) -> dict[str, Any]:
    station = find_station(data, station_id)
    if not station:
        raise ValueError("Station not found.")

    tf_days = {"3m": 90, "6m": 180, "1y": 365}.get(timeframe)
    cutoff = (today_date() - dt.timedelta(days=tf_days)).isoformat() if tf_days else None

    mode = station.get("mode", "strength")
    # Gather per-session aggregates (chronological)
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
                / total_sets
                if total_sets
                else 0.0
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

    # All-time PB computed across all history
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

    return {
        "station": station_public(station),
        "timeframe": timeframe,
        "sessions_total": len(all_points_series),
        "series": filtered,
        "latest": all_points_series[-1] if all_points_series else None,
        "pb": pb,
        "deltas": deltas,
    }


def compute_insights(data: dict[str, Any], completed: list[dict[str, Any]]) -> dict[str, Any]:
    chron = list(reversed(completed))  # oldest -> newest

    # Points history + fair same-machine normalized comparison
    # For each session, compare each station's points to that station's all-time average points (index=100)
    station_pts_lists: dict[str, list[float]] = {}
    for s in chron:
        per_st: dict[str, float] = {}
        for e in s["entries"]:
            sid = e.get("station_id") or e.get("station_name")
            per_st[sid] = per_st.get(sid, 0.0) + safe_float(e.get("points"))
        for sid, pts in per_st.items():
            station_pts_lists.setdefault(sid, []).append(pts)
    station_avg = {
        sid: (sum(vals) / len(vals)) for sid, vals in station_pts_lists.items() if vals and sum(vals) > 0
    }

    points_history = []
    for s in chron:
        per_st: dict[str, float] = {}
        for e in s["entries"]:
            sid = e.get("station_id") or e.get("station_name")
            per_st[sid] = per_st.get(sid, 0.0) + safe_float(e.get("points"))
        ratios = [
            (pts / station_avg[sid]) * 100.0
            for sid, pts in per_st.items()
            if sid in station_avg and station_avg[sid] > 0
        ]
        norm_index = round(sum(ratios) / len(ratios), 1) if ratios else 100.0
        points_history.append({
            "session_id": s["id"],
            "date": s["date"],
            "total_points": s["total_points"],
            "strength_points": s["strength_points"],
            "cardio_points": s["cardio_points"],
            "normalized_index": norm_index,
            "exercises": s["exercise_count"],
        })

    # Heatmap across last 26 weeks (~182 days) + all workout day totals
    day_totals: dict[str, dict[str, Any]] = {}
    for s in completed:
        d_iso = s["date"]
        item = day_totals.setdefault(d_iso, {"workouts": 0, "points": 0.0, "duration_sec": 0})
        item["workouts"] += 1
        item["points"] = round(item["points"] + s["total_points"], 2)
        item["duration_sec"] += s["duration_sec"]

    # Overall cumulative metrics
    total_weight_moved = round(sum(s["total_volume"] for s in completed), 1)
    total_time_sec = sum(s["duration_sec"] for s in completed)
    if completed:
        first_d = min(parse_iso_date(s["date"]) for s in completed)
        weeks_span = max(1.0, ((today_date() - first_d).days + 1) / 7.0)
        avg_per_week = round(len(completed) / weeks_span, 2)
    else:
        avg_per_week = 0.0

    # Personal bests per station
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


def build_state_payload(data: dict[str, Any]) -> dict[str, Any]:
    completed = completed_sessions(data)
    active_raw = find_active_session(data)
    active = summarize_session(active_raw) if active_raw else None
    streaks = compute_streaks(data, completed)
    dashboard = compute_dashboard(data, completed)
    insights = compute_insights(data, completed)
    snaps = sorted(data.get("snaps", []), key=lambda s: s.get("ts", ""), reverse=True)[:40]
    snaps_out = [
        {
            "id": s["id"],
            "date": s["date"],
            "ts": s.get("ts", ""),
            "caption": s.get("caption", ""),
            "url": f"/uploads/{s['filename']}",
        }
        for s in snaps
        if s.get("filename")
    ]
    return {
        "profile": data["profile"],
        "stations": [station_public(st) for st in data["stations"]],
        "active_session": active,
        "recent_sessions": completed[:40],
        "streaks": streaks,
        "dashboard": dashboard,
        "insights": insights,
        "snaps": snaps_out,
        "chat": data.get("chat", [])[-30:],
        "api_configured": CLIENT is not None,
        "languages": [{"code": k, "label": v["label"]} for k, v in LANGUAGE_CONFIG.items()],
        "formulas": {
            "e1rm": "1RM = (Weight + Additional Weight) × (1 + Reps / 30)  [If Reps == 1, 1RM = Total Weight]",
            "strength_points": "Points = Sets × (Weight + Additional Weight) × (1 + Reps / 30)",
            "cardio_points": "Points = Calories × (1 + Additional Weight / 100) + Duration (min) × 10",
        },
    }


# ---------------------------------------------------------------------------
# Multipart Parser & Upload Validation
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


def require_client() -> Any:
    if CLIENT is None:
        raise RuntimeError("SARVAM_API_KEY is not configured in .env.")
    return CLIENT


def extract_json_object(text: str) -> dict[str, Any]:
    text = (text or "").strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if not match:
            raise ValueError("AI response did not contain valid JSON.")
        return json.loads(match.group(0))


def synthesize_tts(text: str, lang_key: str) -> dict[str, str]:
    client = require_client()
    lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
    clean_text = re.sub(r"[*_`#>-]+", " ", text)
    clean_text = re.sub(r"\s+", " ", clean_text).strip()[:1200]
    resp = client.text_to_speech.convert(
        text=clean_text,
        language_code=lang_cfg["tts_lang"],
        speaker=lang_cfg["speaker"],
        model="bulbul:v4-flash",
        output_audio_codec="mp3",
    )
    if not resp.audios:
        raise RuntimeError("No audio returned by Sarvam TTS.")
    return {"audio": resp.audios[0], "mime": "audio/mpeg", "speaker": lang_cfg["speaker"]}


# ---------------------------------------------------------------------------
# HTTP Request Handler
# ---------------------------------------------------------------------------

class DiaryHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] {fmt % args}")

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
        if path == "/api/state":
            self.send_json(build_state_payload(load_data()))
            return
        if path.startswith("/api/stations/") and path.endswith("/stats"):
            sid = path[len("/api/stations/"):-len("/stats")].strip("/")
            tf = (qs.get("timeframe") or ["all"])[0]
            try:
                self.send_json(compute_station_stats(load_data(), sid, tf))
            except ValueError as exc:
                self.send_json({"error": str(exc)}, status=404)
            return
        if path == "/api/export/json":
            data = load_data()
            blob = json.dumps(data, indent=2, ensure_ascii=False).encode("utf-8")
            self.send_bytes(
                blob,
                "application/json; charset=utf-8",
                extra_headers={"Content-Disposition": f'attachment; filename="gym-diary-backup-{today_date().isoformat()}.json"'},
            )
            return
        if path == "/api/export/csv":
            data = load_data()
            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow([
                "session_id", "date", "duration_sec", "station_number", "station_name",
                "mode", "sets", "reps", "weight", "additional_weight", "e1rm",
                "duration_min", "calories", "points", "note", "logged_at",
            ])
            for s in data.get("sessions", []):
                if s.get("is_active"):
                    continue
                for e in s.get("entries", []):
                    writer.writerow([
                        s.get("id", ""), s.get("date", ""), s.get("duration_sec", 0),
                        e.get("station_number", ""), e.get("station_name", ""), e.get("mode", ""),
                        e.get("sets", ""), e.get("reps", ""), e.get("weight", ""),
                        e.get("additional_weight", ""), e.get("e1rm", ""),
                        e.get("duration_min", ""), e.get("calories", ""),
                        e.get("points", ""), e.get("note", ""), e.get("logged_at", ""),
                    ])
            blob = buf.getvalue().encode("utf-8")
            self.send_bytes(
                blob,
                "text/csv; charset=utf-8",
                extra_headers={"Content-Disposition": f'attachment; filename="gym-diary-workouts-{today_date().isoformat()}.csv"'},
            )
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
            ext = target.suffix.lower()
            mime = ALLOWED_IMAGE_EXTS.get(ext, "application/octet-stream")
            self.send_bytes(target.read_bytes(), mime, cache="public, max-age=3600")
            return
        self.send_json({"error": "Not found"}, status=404)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            routes = {
                "/api/profile": self.handle_profile,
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
                "/api/sessions/entry/delete": self.handle_delete_entry,
                "/api/import/json": self.handle_import_json,
                "/api/snaps/upload": self.handle_upload_snap,
                "/api/snaps/delete": self.handle_delete_snap,
                "/api/ai/streak-brief": self.handle_ai_streak_brief,
                "/api/ai/detect-station": self.handle_ai_detect_station,
                "/api/ai/quick-log": self.handle_ai_quick_log,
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
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self.send_json({"error": str(exc)}, status=500)

    # --- Profile & Streaks ---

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
            prof["freezes_available"] = max(0, min(12, safe_int(body["freezes_available"], 2)))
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
                raise ValueError("No Streak Freezes left. Adjust freeze balance in Settings if needed.")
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
            photo_name = save_uploaded_image(*files["photo"]) if "photo" in files else None
        else:
            body = self.read_json()
            name = str(body.get("name") or "").strip()
            number = str(body.get("number") or "").strip()
            mode = str(body.get("mode") or "strength").strip().lower()
            photo_name = None
        if not name:
            raise ValueError("Station name is required.")
        if mode not in ("strength", "cardio"):
            mode = "strength"
        data = load_data()
        station = {
            "id": uuid.uuid4().hex[:10],
            "name": name[:60],
            "number": number[:12].lstrip("#"),
            "mode": mode,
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
            remove_photo = fields.get("remove_photo", "").lower() in ("true", "1", "yes")
            new_photo = save_uploaded_image(*files["photo"]) if "photo" in files else None
        else:
            body = self.read_json()
            sid = str(body.get("id") or "").strip()
            name = body.get("name")
            number = body.get("number")
            mode = body.get("mode")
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

    # --- Live & Retroactive Sessions ---

    def handle_start_session(self) -> None:
        data = load_data()
        existing = find_active_session(data)
        if existing:
            self.send_json(build_state_payload(data))
            return
        session = {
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
        }
        data["sessions"].append(session)
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_pause_session(self) -> None:
        data = load_data()
        session = find_active_session(data)
        if not session:
            raise ValueError("No active workout.")
        if not session.get("is_paused"):
            session["is_paused"] = True
            session["paused_at"] = now_iso()
            save_data(data)
        self.send_json(build_state_payload(data))

    def handle_resume_session(self) -> None:
        data = load_data()
        session = find_active_session(data)
        if not session:
            raise ValueError("No active workout.")
        if session.get("is_paused"):
            paused_at = parse_iso_dt(session.get("paused_at"))
            if paused_at:
                delta = max(0, int((dt.datetime.now() - paused_at).total_seconds()))
                session["paused_sec"] = max(0, safe_int(session.get("paused_sec"), 0)) + delta
            session["is_paused"] = False
            session["paused_at"] = None
            save_data(data)
        self.send_json(build_state_payload(data))

    def handle_end_session(self) -> None:
        body = self.read_json()
        data = load_data()
        session = find_active_session(data)
        if not session:
            raise ValueError("No active workout.")
        if not session.get("entries"):
            raise ValueError("Log at least one exercise before ending, or discard this session.")
        duration = compute_session_duration_sec(session)
        if body.get("override_duration_min") not in (None, ""):
            duration = max(60, int(safe_float(body["override_duration_min"]) * 60))
        session["duration_sec"] = duration
        session["ended_at"] = now_iso()
        session["is_active"] = False
        session["is_paused"] = False
        session["paused_at"] = None
        if body.get("note") is not None:
            session["note"] = str(body.get("note") or "").strip()[:240]
        save_data(data)
        payload = build_state_payload(data)
        payload["summary"] = summarize_session(session)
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
        session_id = str(body.get("session_id") or "").strip()
        session = None
        if session_id:
            session = next((s for s in data["sessions"] if s.get("id") == session_id), None)
        else:
            session = find_active_session(data)
        if not session:
            raise ValueError("No active or target workout session found.")

        station_id = str(body.get("station_id") or "").strip()
        station = find_station(data, station_id)
        if not station:
            raise ValueError("Please pick a valid gym station.")

        entry = enrich_entry({**body, "mode": station.get("mode", "strength")}, station)
        session.setdefault("entries", []).append(entry)
        save_data(data)
        payload = build_state_payload(data)
        payload["logged_entry"] = entry
        self.send_json(payload)

    def handle_delete_entry(self) -> None:
        body = self.read_json()
        session_id = str(body.get("session_id") or "").strip()
        entry_id = str(body.get("entry_id") or "").strip()
        data = load_data()
        session = next((s for s in data["sessions"] if s.get("id") == session_id), None) if session_id else find_active_session(data)
        if not session:
            raise ValueError("Session not found.")
        session["entries"] = [e for e in session.get("entries", []) if e.get("id") != entry_id]
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_retroactive_session(self) -> None:
        body = self.read_json()
        date_iso = parse_iso_date(body.get("date")).isoformat()
        duration_min = max(1.0, safe_float(body.get("duration_min"), 45.0))
        note = str(body.get("note") or "").strip()[:240]
        raw_entries = body.get("entries") or []
        data = load_data()

        built_entries = []
        for item in raw_entries:
            st = find_station(data, str(item.get("station_id") or ""))
            if not st:
                continue
            item_copy = dict(item)
            item_copy["logged_at"] = f"{date_iso}T12:00:00"
            built_entries.append(enrich_entry(item_copy, st))
        if not built_entries:
            raise ValueError("Add at least one exercise entry for the missed workout.")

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
            "entries": built_entries,
        }
        data["sessions"].append(session)
        save_data(data)
        payload = build_state_payload(data)
        payload["summary"] = summarize_session(session)
        self.send_json(payload)

    # --- Import / Export ---

    def handle_import_json(self) -> None:
        body = self.read_json()
        mode = str(body.get("mode") or "merge")
        incoming = body.get("data")
        if not isinstance(incoming, dict):
            raise ValueError("Invalid JSON backup format.")
        migrated = migrate_data(incoming)

        if mode == "replace":
            save_data(migrated)
            self.send_json(build_state_payload(migrated))
            return

        # Safe merge by ID
        data = load_data()
        existing_st_ids = {st["id"] for st in data["stations"]}
        for st in migrated["stations"]:
            if st.get("id") and st["id"] not in existing_st_ids:
                data["stations"].append(st)
                existing_st_ids.add(st["id"])

        existing_sess_ids = {s["id"] for s in data["sessions"]}
        for s in migrated["sessions"]:
            if s.get("id") and s["id"] not in existing_sess_ids:
                data["sessions"].append(s)
                existing_sess_ids.add(s["id"])

        data["frozen_weeks"] = sorted(set(data["frozen_weeks"]) | set(migrated["frozen_weeks"]))
        existing_snap_ids = {sn["id"] for sn in data["snaps"]}
        for sn in migrated["snaps"]:
            if sn.get("id") and sn["id"] not in existing_snap_ids:
                data["snaps"].append(sn)
                existing_snap_ids.add(sn["id"])
        if migrated["profile"].get("nickname") and not data["profile"].get("nickname"):
            data["profile"]["nickname"] = migrated["profile"]["nickname"]
        save_data(data)
        self.send_json(build_state_payload(data))

    # --- Gym Snaps (photo check-ins) ---

    def handle_upload_snap(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            raise ValueError("No image uploaded.")
        if length > MAX_UPLOAD_BYTES:
            raise ValueError("Image too large (max 12 MB).")
        ct = self.headers.get("Content-Type", "")
        fields, files = parse_multipart(ct, self.rfile.read(length))
        file_entry = files.get("image") or (next(iter(files.values())) if files else None)
        if not file_entry:
            raise ValueError("Please select an image file.")
        filename = save_uploaded_image(*file_entry)
        caption = fields.get("caption", "")[:140]
        data = load_data()
        snap_id = uuid.uuid4().hex[:10]
        data["snaps"].append({
            "id": snap_id,
            "date": today_date().isoformat(),
            "ts": now_iso(),
            "filename": filename,
            "caption": caption,
        })
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_delete_snap(self) -> None:
        body = self.read_json()
        sid = str(body.get("id") or "").strip()
        data = load_data()
        kept = []
        removed = None
        for sn in data.get("snaps", []):
            if sn.get("id") == sid:
                removed = sn.get("filename")
            else:
                kept.append(sn)
        data["snaps"] = kept
        save_data(data)
        delete_uploaded_image(removed)
        self.send_json(build_state_payload(data))

    # --- Full Sarvam AI Integrations (single-user, data-grounded, no pre-made plans) ---

    def handle_ai_streak_brief(self) -> None:
        body = self.read_json()
        lang_key = str(body.get("language") or "en-IN")
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
        with_audio = bool(body.get("with_audio", True))
        client = require_client()
        data = load_data()
        completed = completed_sessions(data)
        streaks = compute_streaks(data, completed)
        mode = streaks["mode"]
        info = streaks[mode]
        nick = data["profile"].get("nickname") or "champ"
        prompt = (
            f"You are the user's personal gym streak narrator. {lang_cfg['instruction']}\n"
            f"User: {nick}. Mode: {mode}. Streak: {info['streak']} ({info['status']}). "
            f"Best: {info['best']}. Total workouts: {len(completed)}. "
            f"Workouts this week: {streaks['weekly']['workouts_this_week']}. "
            f"Freezes available: {streaks['weekly']['freezes_available']}.\n"
            "Write 1–2 punchy, motivating spoken sentences tailored to this exact streak status. "
            "No bullet lists, no markdown, no pre-made workout plans."
        )
        resp = client.chat.completions_v2(
            model="sarvam-105b-conversations",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.7,
            max_tokens=160,
        )
        text = (resp.choices[0].message.content or "").strip()
        out: dict[str, Any] = {"text": text, "language": lang_key}
        if with_audio and text:
            out["tts"] = synthesize_tts(text, lang_key)
        self.send_json(out)

    def handle_ai_detect_station(self) -> None:
        ct = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0"))
        if "multipart/form-data" not in ct or length <= 0:
            raise ValueError("Please attach a gym machine photo.")
        if length > MAX_UPLOAD_BYTES:
            raise ValueError("Image too large (max 12 MB).")
        _, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("photo") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No photo found.")
        img_bytes, orig_name, mime = entry
        ext = Path(orig_name).suffix.lower()
        safe_mime = ALLOWED_IMAGE_EXTS.get(ext) or (mime if mime.startswith("image/") else "image/jpeg")
        encoded = base64.b64encode(img_bytes).decode("utf-8")

        client = require_client()
        resp = client.chat.completions_v2(
            model="gemma4",
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": (
                                "Identify the gym machine or exercise equipment in this image. "
                                "Return ONLY a JSON object with keys: "
                                '{"name": string (short machine name like "Leg Press", "Bench Press", "Treadmill"), '
                                '"number": string (machine number if visible on a label, else ""), '
                                '"mode": "strength" | "cardio", '
                                '"confidence": "high" | "medium" | "low"}. '
                                "No markdown fences."
                            ),
                        },
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:{safe_mime};base64,{encoded}"},
                        },
                    ],
                }
            ],
            temperature=0.1,
            max_tokens=200,
        )
        parsed = extract_json_object(resp.choices[0].message.content or "{}")
        mode = str(parsed.get("mode") or "strength").lower()
        if mode not in ("strength", "cardio"):
            mode = "strength"
        self.send_json({
            "name": str(parsed.get("name") or "").strip()[:60],
            "number": str(parsed.get("number") or "").strip()[:12].lstrip("#"),
            "mode": mode,
            "confidence": str(parsed.get("confidence") or "medium"),
        })

    def handle_ai_quick_log(self) -> None:
        body = self.read_json()
        text = str(body.get("text") or "").strip()
        lang_key = str(body.get("language") or "en-IN")
        auto_save = bool(body.get("auto_save", True))
        with_audio = bool(body.get("with_audio", False))
        if not text:
            raise ValueError("Please type or speak what you logged.")
        data = load_data()
        stations = data.get("stations", [])
        if not stations:
            raise ValueError("Add at least one gym station before using AI Quick Log.")

        station_lines = "\n".join(
            f'- id="{s["id"]}", number="{s.get("number", "")}", name="{s["name"]}", mode="{s["mode"]}"'
            for s in stations if not s.get("archived")
        ) or "\n".join(
            f'- id="{s["id"]}", number="{s.get("number", "")}", name="{s["name"]}", mode="{s["mode"]}"'
            for s in stations
        )
        system_prompt = (
            "You parse gym workout logs from natural language (English, Hindi, Hinglish, Tamil, Telugu, Kannada, etc.) "
            "and match them ONLY to the user's existing gym stations below.\n"
            f"STATIONS:\n{station_lines}\n\n"
            "Return ONLY a JSON object with this exact schema:\n"
            "{\n"
            '  "entries": [\n'
            '    {"station_id": string, "sets": int, "reps": int, "weight": number, "additional_weight": number, '
            '"duration_min": number, "calories": number, "note": string}\n'
            "  ],\n"
            '  "confirmation": string\n'
            "}\n"
            "Rules:\n"
            "- Match stations by name, synonym, or machine number (e.g., 'leg press 12' or 'machine 12' matches number='12').\n"
            "- Only use station_id values from the list above.\n"
            "- For strength stations, fill sets (default 1), reps (default 1), weight (kg, default 0), additional_weight (default 0).\n"
            "- For cardio stations, fill duration_min, additional_weight (default 0), calories (default 0).\n"
            "- confirmation should be one crisp spoken sentence summarizing what was logged."
        )
        client = require_client()
        resp = client.chat.completions_v2(
            model="sarvam-105b",
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": text},
            ],
            response_format={"type": "json_object"},
            reasoning_effort="none",
            temperature=0.0,
            max_tokens=500,
        )
        parsed = extract_json_object(resp.choices[0].message.content or "{}")
        raw_entries = parsed.get("entries") or []
        confirmation = str(parsed.get("confirmation") or "Logged!").strip()

        enriched_entries = []
        for item in raw_entries:
            st = find_station(data, str(item.get("station_id") or ""))
            if not st:
                continue
            item_copy = dict(item)
            item_copy["mode"] = st.get("mode", "strength")
            enriched_entries.append(enrich_entry(item_copy, st))

        if not enriched_entries:
            raise ValueError("Couldn't match that to any of your gym stations. Try naming the machine or #number.")

        if auto_save:
            session = find_active_session(data)
            if not session:
                session = {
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
                }
                data["sessions"].append(session)
            session.setdefault("entries", []).extend(enriched_entries)
            save_data(data)

        out = build_state_payload(data)
        out["quick_log"] = {
            "entries": enriched_entries,
            "confirmation": confirmation,
            "saved": auto_save,
        }
        if with_audio and confirmation:
            try:
                out["tts"] = synthesize_tts(confirmation, lang_key)
            except Exception:
                pass
        self.send_json(out)

    def handle_ai_session_recap(self) -> None:
        body = self.read_json()
        session_id = str(body.get("session_id") or "").strip()
        lang_key = str(body.get("language") or "en-IN")
        with_audio = bool(body.get("with_audio", False))
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])

        data = load_data()
        target = next((s for s in data["sessions"] if s.get("id") == session_id), None)
        if not target:
            raise ValueError("Session not found.")
        summ = summarize_session(target)
        lines = []
        for e in summ["entries"]:
            if e["mode"] == "cardio":
                lines.append(f"- {e['station_name']}: {e['duration_min']} min, {e['calories']} cal, {e['points']} pts")
            else:
                lines.append(f"- {e['station_name']}: {e['sets']}x{e['reps']} @ {e['weight']}kg (+{e['additional_weight']}kg), 1RM {e['e1rm']}kg, {e['points']} pts")

        client = require_client()
        prompt = (
            f"Give a sharp, encouraging 2–3 sentence post-workout recap grounded ONLY in this session data. "
            f"{lang_cfg['instruction']} Highlight standout numbers, Strength vs Cardio balance, and total points. "
            "No markdown bullets, no pre-made workout plans.\n"
            f"Date: {summ['date']} | Duration: {round(summ['duration_sec']/60, 1)} min | "
            f"Total Points: {summ['total_points']} (Strength {summ['strength_pct']}% / Cardio {summ['cardio_pct']}%) | "
            f"Total Sets: {summ['total_sets']}\nExercises:\n" + "\n".join(lines)
        )
        resp = client.chat.completions_v2(
            model="sarvam-105b-conversations",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.65,
            max_tokens=220,
        )
        text = (resp.choices[0].message.content or "").strip()
        out: dict[str, Any] = {"text": text, "language": lang_key}
        if with_audio and text:
            out["tts"] = synthesize_tts(text, lang_key)
        self.send_json(out)

    def handle_ai_analyze_insights(self) -> None:
        body = self.read_json()
        lang_key = str(body.get("language") or "en-IN")
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
        data = load_data()
        completed = completed_sessions(data)
        if not completed:
            raise ValueError("Log at least one completed workout before analyzing progress.")
        insights = compute_insights(data, completed)
        streaks = compute_streaks(data, completed)
        ov = insights["overall"]
        pbs_txt = "\n".join(
            f"- {p['name']} ({p['mode']}, {p['sessions']} sessions): PB={p['pb']} | deltas={p['deltas']}"
            for p in insights["station_pbs"][:12]
        )
        recent_pts = [f"{p['date']}: {p['total_points']} pts (idx {p['normalized_index']})" for p in insights["points_history"][-8:]]
        prompt = (
            f"Analyze this person's real gym diary progress in 3–5 crisp sentences or short bullets. "
            f"{lang_cfg['instruction']} Mention momentum, consistency, strongest improving machine, and one clear data-backed observation. "
            "Do NOT generate generic pre-made workout plans.\n"
            f"Totals: {ov['total_workouts']} workouts, {ov['total_weight_moved']} kg moved, "
            f"{round(ov['total_time_sec']/3600, 1)} hrs in gym, {ov['avg_workouts_per_week']} workouts/week.\n"
            f"Weekly streak: {streaks['weekly']['streak']}w ({streaks['weekly']['status']}), best {streaks['weekly']['best']}w.\n"
            f"Recent points history: {', '.join(recent_pts)}\n"
            f"Station PBs:\n{pbs_txt}"
        )
        client = require_client()
        resp = client.chat.completions_v2(
            model="sarvam-105b",
            messages=[{"role": "user", "content": prompt}],
            reasoning_effort="none",
            temperature=0.5,
            max_tokens=320,
        )
        self.send_json({"text": (resp.choices[0].message.content or "").strip(), "language": lang_key})

    def handle_ai_station_insight(self) -> None:
        body = self.read_json()
        sid = str(body.get("station_id") or "").strip()
        tf = str(body.get("timeframe") or "all")
        lang_key = str(body.get("language") or "en-IN")
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
        stats = compute_station_stats(load_data(), sid, tf)
        if not stats["series"]:
            raise ValueError("No logged history for this station in this timeframe.")
        client = require_client()
        st = stats["station"]
        series_summary = json.dumps(stats["series"][-10:], ensure_ascii=False)
        prompt = (
            f"Explain the user's progress trend on gym station '{st['name']}' ({st['mode']}) in 2–3 crisp sentences. "
            f"{lang_cfg['instruction']} Reference exact PB numbers and recent % change. No pre-made plans.\n"
            f"Timeframe: {tf} | PB: {json.dumps(stats['pb'])} | Deltas vs previous: {json.dumps(stats['deltas'])}\n"
            f"Recent sessions: {series_summary}"
        )
        resp = client.chat.completions_v2(
            model="sarvam-105b-conversations",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.5,
            max_tokens=220,
        )
        self.send_json({"text": (resp.choices[0].message.content or "").strip(), "language": lang_key})

    def handle_ai_caption_snap(self) -> None:
        ct = self.headers.get("Content-Type", "")
        length = int(self.headers.get("Content-Length", "0"))
        if "multipart/form-data" not in ct or length <= 0:
            raise ValueError("Please attach a gym photo.")
        if length > MAX_UPLOAD_BYTES:
            raise ValueError("Image too large (max 12 MB).")
        fields, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("image") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No photo found.")
        img_bytes, orig_name, mime = entry
        lang_key = fields.get("language", "en-IN")
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
        ext = Path(orig_name).suffix.lower()
        safe_mime = ALLOWED_IMAGE_EXTS.get(ext) or (mime if mime.startswith("image/") else "image/jpeg")
        encoded = base64.b64encode(img_bytes).decode("utf-8")

        client = require_client()
        resp = client.chat.completions_v2(
            model="gemma4",
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": (
                                f"Write one short, punchy gym check-in caption (max 10 words, no hashtags, no quotes) for this photo. "
                                f"{lang_cfg['instruction']}"
                            ),
                        },
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:{safe_mime};base64,{encoded}"},
                        },
                    ],
                }
            ],
            temperature=0.7,
            max_tokens=60,
        )
        cap = (resp.choices[0].message.content or "").strip().strip('"').strip("'")[:120]
        self.send_json({"caption": cap})

    def handle_ai_translate(self) -> None:
        body = self.read_json()
        text = str(body.get("text") or "").strip()
        target = str(body.get("target_language") or "hi-IN")
        if not text:
            raise ValueError("Text is required.")
        client = require_client()
        if target == "enhi":
            resp = client.text.translate(
                input=text[:1500],
                source_language_code="auto",
                target_language_code="hi-IN",
                mode="code-mixed",
                output_script="roman",
                model="mayura:v1",
            )
        else:
            lang_cfg = LANGUAGE_CONFIG.get(target, LANGUAGE_CONFIG["hi-IN"])
            resp = client.text.translate(
                input=text[:1500],
                source_language_code="auto",
                target_language_code=lang_cfg["tts_lang"],
                model="mayura:v1",
            )
        translated = getattr(resp, "translated_text", "") or str(resp)
        self.send_json({"translated_text": translated, "target_language": target})

    def handle_coach(self) -> None:
        body = self.read_json()
        message = str(body.get("message") or "").strip()
        lang_key = str(body.get("language") or "en-IN")
        lang_cfg = LANGUAGE_CONFIG.get(lang_key, LANGUAGE_CONFIG["en-IN"])
        if not message:
            raise ValueError("Message cannot be empty.")
        client = require_client()
        data = load_data()
        completed = completed_sessions(data)
        streaks = compute_streaks(data, completed)
        insights = compute_insights(data, completed)
        ov = insights["overall"]
        stations_list = [f"#{st.get('number') or '-'} {st['name']} ({st['mode']})" for st in data["stations"] if not st.get("archived")]
        pbs_lines = [
            f"{p['name']}: {p['pb'].get('max_e1rm', p['pb'].get('max_points'))}"
            for p in insights["station_pbs"][:8]
        ]
        last_w = completed[0] if completed else None
        last_summary = (
            f"{last_w['date']}: {last_w['exercise_count']} stations, {last_w['total_sets']} sets, {last_w['total_points']} pts"
            if last_w else "No completed workouts yet."
        )
        system_prompt = (
            "You are a concise, practical personal gym diary assistant. Do NOT push generic pre-made workout plans unless the user asks specifically. "
            "Focus strictly on analyzing their own logged progress, stations, PRs, and consistency.\n"
            f"{lang_cfg['instruction']}\n"
            f"User: {data['profile'].get('nickname') or 'Lifter'}\n"
            f"Weekly Streak: {streaks['weekly']['streak']} weeks ({streaks['weekly']['status']}) | Best: {streaks['weekly']['best']}w\n"
            f"Totals: {ov['total_workouts']} workouts, {ov['total_weight_moved']} kg moved, {ov['avg_workouts_per_week']}/wk\n"
            f"Last Workout: {last_summary}\n"
            f"Station PBs: {', '.join(pbs_lines) if pbs_lines else 'None yet'}\n"
            f"Active Stations: {', '.join(stations_list) if stations_list else 'None yet'}"
        )
        messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
        for turn in data.get("chat", [])[-8:]:
            if turn.get("role") in ("user", "assistant") and turn.get("content"):
                messages.append({"role": turn["role"], "content": turn["content"]})
        messages.append({"role": "user", "content": message})
        resp = client.chat.completions_v2(
            model="sarvam-105b-conversations",
            messages=messages,
            temperature=0.6,
            max_tokens=400,
        )
        reply = (resp.choices[0].message.content or "").strip()
        ts = now_iso()
        data.setdefault("chat", []).append({"role": "user", "content": message, "ts": ts})
        data["chat"].append({"role": "assistant", "content": reply, "ts": ts, "language": lang_key})
        save_data(data)
        payload = build_state_payload(data)
        payload["reply"] = reply
        self.send_json(payload)

    def handle_clear_chat(self) -> None:
        data = load_data()
        data["chat"] = []
        save_data(data)
        self.send_json(build_state_payload(data))

    def handle_tts(self) -> None:
        body = self.read_json()
        text = str(body.get("text") or "").strip()
        lang_key = str(body.get("language") or "en-IN")
        if not text:
            raise ValueError("Text is required.")
        self.send_json(synthesize_tts(text, lang_key))

    def handle_transcribe(self) -> None:
        client = require_client()
        length = int(self.headers.get("Content-Length", "0"))
        ct = self.headers.get("Content-Type", "")
        _, files = parse_multipart(ct, self.rfile.read(length))
        entry = files.get("audio") or (next(iter(files.values())) if files else None)
        if not entry:
            raise ValueError("No audio file found.")
        audio_bytes, filename, mime = entry
        codec = "webm"
        lower = (filename + " " + mime).lower()
        for c in ("wav", "mp3", "ogg", "mp4"):
            if c in lower:
                codec = c
                break
        resp = client.speech_to_text.transcribe(
            file=(filename, io.BytesIO(audio_bytes), mime),
            model="saaras:v4",
            mode="codemix",
            input_audio_codec=codec,
        )
        self.send_json({"transcript": (resp.transcript or "").strip()})


def main() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", PORT), DiaryHandler)
    print(f"Gym Training Diary running at http://127.0.0.1:{PORT}")
    print(f"Local data file: {DATA_PATH}")
    print(f"Optional Sarvam AI ready: {'yes' if CLIENT is not None else 'no'}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
