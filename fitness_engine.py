"""Pure deterministic local fitness engines for IronLog.

Zero network calls, zero AI dependency. Reuses canonical Epley 1RM, volume,
and training-point formulas across Live Workout, Progression Detection,
Muscle Heatmap, and Daily Calorie Burn Target.
"""

from __future__ import annotations

import datetime as dt
import re
from typing import Any

# Canonical 17 muscle groups for front/back SVG heatmap
MUSCLE_GROUPS: dict[str, dict[str, str]] = {
    "chest": {"label": "Chest", "side": "front", "region": "upper", "balance": "push"},
    "front_delts": {"label": "Front Delts", "side": "front", "region": "upper", "balance": "push"},
    "side_delts": {"label": "Side Delts", "side": "both", "region": "upper", "balance": "push"},
    "rear_delts": {"label": "Rear Delts", "side": "back", "region": "upper", "balance": "pull"},
    "biceps": {"label": "Biceps", "side": "front", "region": "upper", "balance": "pull"},
    "triceps": {"label": "Triceps", "side": "back", "region": "upper", "balance": "push"},
    "forearms": {"label": "Forearms", "side": "both", "region": "upper", "balance": "pull"},
    "lats": {"label": "Lats", "side": "back", "region": "upper", "balance": "pull"},
    "upper_back": {"label": "Upper Back", "side": "back", "region": "upper", "balance": "pull"},
    "lower_back": {"label": "Lower Back", "side": "back", "region": "upper", "balance": "pull"},
    "traps": {"label": "Traps", "side": "back", "region": "upper", "balance": "pull"},
    "abs": {"label": "Abs", "side": "front", "region": "upper", "balance": "core"},
    "obliques": {"label": "Obliques", "side": "front", "region": "upper", "balance": "core"},
    "quads": {"label": "Quads", "side": "front", "region": "lower", "balance": "push"},
    "hamstrings": {"label": "Hamstrings", "side": "back", "region": "lower", "balance": "pull"},
    "glutes": {"label": "Glutes", "side": "back", "region": "lower", "balance": "pull"},
    "calves": {"label": "Calves", "side": "both", "region": "lower", "balance": "push"},
}

# Helpful auto-mapping defaults when creating a station without picking muscles manually
_MUSCLE_HINTS: list[tuple[tuple[str, ...], list[str], list[str]]] = [
    (("bench", "chest press", "pec", "fly", "pushup", "push up", "dip"), ["chest"], ["front_delts", "triceps"]),
    (("incline",), ["chest", "front_delts"], ["triceps"]),
    (("overhead", "shoulder press", "military", "arnold"), ["front_delts", "side_delts"], ["triceps", "traps"]),
    (("lateral", "side raise"), ["side_delts"], ["traps"]),
    (("rear delt", "face pull", "reverse fly"), ["rear_delts"], ["upper_back", "traps"]),
    (("lat pull", "pullup", "pull up", "chin up", "chinup"), ["lats"], ["biceps", "upper_back", "forearms"]),
    (("row", "cable row", "t-bar", "seated row"), ["upper_back", "lats"], ["rear_delts", "biceps", "forearms"]),
    (("shrug",), ["traps"], ["forearms"]),
    (("deadlift", "rdl", "back ext", "hyperext"), ["lower_back", "hamstrings", "glutes"], ["upper_back", "traps", "forearms"]),
    (("curl", "bicep", "preacher", "hammer"), ["biceps"], ["forearms"]),
    (("tricep", "pushdown", "skull", "extension"), ["triceps"], ["forearms"]),
    (("wrist", "forearm"), ["forearms"], []),
    (("crunch", "ab", "plank", "leg raise"), ["abs"], ["obliques"]),
    (("oblique", "russian twist", "side bend"), ["obliques"], ["abs"]),
    (("squat", "leg press", "hack squat", "lunge", "quad"), ["quads", "glutes"], ["hamstrings", "lower_back"]),
    (("leg ext",), ["quads"], []),
    (("leg curl", "hamstring"), ["hamstrings"], ["calves"]),
    (("hip thrust", "glute", "abductor"), ["glutes"], ["hamstrings"]),
    (("calf", "calves"), ["calves"], []),
    (("treadmill", "run", "jog", "walk", "incline walk"), ["quads", "calves", "glutes"], ["hamstrings"]),
    (("cycle", "bike", "spin"), ["quads", "hamstrings", "calves"], ["glutes"]),
    (("rower", "rowing"), ["lats", "upper_back", "quads"], ["hamstrings", "biceps", "forearms"]),
    (("stair", "elliptical"), ["quads", "glutes", "calves"], ["hamstrings"]),
]


def suggest_muscles(name: str, mode: str = "strength") -> tuple[list[str], list[str]]:
    low = (name or "").lower()
    for keywords, primary, secondary in _MUSCLE_HINTS:
        if any(k in low for k in keywords):
            return list(primary), list(secondary)
    if mode == "cardio":
        return ["quads", "calves"], ["glutes", "hamstrings"]
    return [], []


# ---------------------------------------------------------------------------
# Canonical Formulas (single source of truth)
# ---------------------------------------------------------------------------

def calc_e1rm(weight: float, additional_weight: float, reps: int) -> float:
    total = max(0.0, float(weight) + float(additional_weight))
    r = max(1, int(reps))
    if r == 1:
        return round(total, 2)
    return round(total * (1.0 + r / 30.0), 2)


def calc_volume(sets: int, reps: int, weight: float, additional_weight: float) -> float:
    return round(max(1, int(sets)) * max(1, int(reps)) * max(0.0, float(weight) + float(additional_weight)), 2)


def calc_strength_points(sets: int, weight: float, additional_weight: float, reps: int) -> float:
    total = max(0.0, float(weight) + float(additional_weight))
    return round(max(1, int(sets)) * total * (1.0 + max(1, int(reps)) / 30.0), 2)


def calc_cardio_points(duration_min: float, additional_weight: float, calories: float) -> float:
    return round(max(0.0, float(calories)) * (1.0 + max(0.0, float(additional_weight)) / 100.0) + max(0.0, float(duration_min)) * 10.0, 2)


# ---------------------------------------------------------------------------
# Feature 2: Deterministic Progression & Plateau Detection Engine
# ---------------------------------------------------------------------------

def compute_station_progression(station: dict[str, Any], sessions: list[dict[str, Any]]) -> dict[str, Any]:
    """Classify a station's recent progression using strictly logged local data."""
    sid = station["id"]
    mode = station.get("mode", "strength")
    inc = max(0.25, float(station.get("weight_increment") or 2.5))

    rows: list[dict[str, Any]] = []
    for s in sorted(sessions, key=lambda x: (x.get("date", ""), x.get("started_at", ""))):
        if s.get("is_active"):
            continue
        entries = [e for e in (s.get("entries") or []) if e.get("station_id") == sid]
        if not entries:
            continue
        if mode == "cardio":
            pts = sum(float(e.get("points") or 0) for e in entries)
            dur = sum(float(e.get("duration_min") or 0) for e in entries)
            cal = sum(float(e.get("calories") or 0) for e in entries)
            rows.append({"date": s.get("date", ""), "metric": pts, "duration_min": dur, "calories": cal, "points": pts})
        else:
            best_e1rm = max(float(e.get("e1rm") or 0) for e in entries)
            max_w = max(float(e.get("weight") or 0) + float(e.get("additional_weight") or 0) for e in entries)
            tot_sets = sum(max(1, int(e.get("sets") or 1)) for e in entries)
            tot_reps = sum(max(1, int(e.get("sets") or 1)) * max(1, int(e.get("reps") or 1)) for e in entries)
            avg_reps = round(tot_reps / tot_sets, 1) if tot_sets else 0
            vol = sum(float(e.get("volume") or 0) for e in entries)
            rpes = [float(e["rpe"]) for e in entries if e.get("rpe") not in (None, "", 0)]
            avg_rpe = round(sum(rpes) / len(rpes), 1) if rpes else None
            rows.append({
                "date": s.get("date", ""),
                "metric": best_e1rm,
                "e1rm": best_e1rm,
                "max_weight": max_w,
                "reps": tot_reps,
                "avg_reps": avg_reps,
                "sets": tot_sets,
                "volume": vol,
                "avg_rpe": avg_rpe,
            })

    if len(rows) < 2:
        last = rows[-1] if rows else None
        return {
            "station_id": sid,
            "station_name": station["name"],
            "mode": mode,
            "weight_increment": inc,
            "status": "Insufficient Data",
            "sessions_analyzed": len(rows),
            "trend_pct": None,
            "pr_value": round(last["metric"], 2) if last else 0.0,
            "latest": last,
            "suggested_target": (
                f"Aim for {round(last['max_weight'], 1)} kg × {int(round(last['avg_reps'])) + 1} reps"
                if (last and mode == "strength")
                else "Log at least 2 sessions to unlock progression analysis."
            ),
            "reason": "Need at least 2 comparable sessions to detect a trend.",
            "computed_at": dt.datetime.now().replace(microsecond=0).isoformat(),
        }

    recent = rows[-5:]
    first_val = recent[0]["metric"]
    last_val = recent[-1]["metric"]
    pr_val = max(r["metric"] for r in rows)
    delta_pct = round(((last_val - first_val) / first_val) * 100.0, 1) if first_val > 0 else 0.0

    # Linear direction over last 3 comparable sessions
    last3 = rows[-3:]
    last3_delta = ((last3[-1]["metric"] - last3[0]["metric"]) / last3[0]["metric"] * 100.0) if last3[0]["metric"] > 0 else 0.0
    max_recent = max(r["metric"] for r in recent)
    min_recent = min(r["metric"] for r in recent)
    spread_pct = ((max_recent - min_recent) / max_recent * 100.0) if max_recent > 0 else 0.0

    # Deterministic classification rules
    if len(rows) >= 3 and last3_delta <= -3.0:
        status = "Recent Decline"
        reason = f"Down {abs(round(last3_delta, 1))}% over the last {len(last3)} sessions."
    elif delta_pct >= 2.0 or (last_val >= pr_val and last_val > rows[-2]["metric"]):
        status = "Improving"
        reason = f"Up {delta_pct}% across the last {len(recent)} sessions (PR: {round(pr_val, 1)} {'pts' if mode == 'cardio' else 'kg 1RM'})."
    elif len(rows) >= 3 and spread_pct < 2.0 and last_val <= pr_val:
        status = "Potential Plateau"
        reason = f"No meaningful gain (spread {round(spread_pct, 1)}%) across {len(recent)} comparable sessions."
    else:
        status = "Stable"
        reason = f"Holding steady ({delta_pct:+.1f}% over {len(recent)} sessions)."

    # Next target suggestion respecting machine weight increment & optional RPE
    last = rows[-1]
    if mode == "cardio":
        if status == "Improving":
            target = f"{int(round(last['duration_min'] + 2))} min or +{int(round(last['calories'] * 0.05 + 10))} kcal"
        elif status == "Recent Decline":
            target = f"Steady {int(round(last['duration_min']))} min recovery pace"
        else:
            target = f"{int(round(last['duration_min'] + 3))} min (+10–15 pts)"
    else:
        cur_w = last["max_weight"]
        cur_reps = max(1, int(round(last["avg_reps"])))
        rpe = last.get("avg_rpe")
        if status == "Improving":
            if rpe is not None and rpe <= 7.5:
                target = f"{round(cur_w + inc, 2)} kg × {cur_reps} reps (RPE was {rpe})"
            elif cur_reps >= 10:
                target = f"{round(cur_w + inc, 2)} kg × {max(6, cur_reps - 2)} reps"
            else:
                target = f"{round(cur_w, 2)} kg × {cur_reps + 1} reps"
        elif status == "Potential Plateau":
            target = f"Try {round(cur_w, 2)} kg × {cur_reps + 1} reps or micro-load +{inc} kg with 1 extra set"
        elif status == "Recent Decline":
            target = f"Consolidate at {round(cur_w, 2)} kg × {cur_reps} reps (check recovery/RPE)"
        else:
            target = f"{round(cur_w + inc, 2)} kg × {max(1, cur_reps - 1)} reps or {round(cur_w, 2)} kg × {cur_reps + 1} reps"

    return {
        "station_id": sid,
        "station_name": station["name"],
        "mode": mode,
        "weight_increment": inc,
        "status": status,
        "sessions_analyzed": len(recent),
        "total_sessions": len(rows),
        "trend_pct": delta_pct,
        "last3_delta_pct": round(last3_delta, 1),
        "pr_value": round(pr_val, 2),
        "is_pr_latest": last_val >= pr_val and pr_val > 0,
        "latest": last,
        "suggested_target": target,
        "reason": reason,
        "computed_at": dt.datetime.now().replace(microsecond=0).isoformat(),
    }


# ---------------------------------------------------------------------------
# Feature 3: Interactive Muscle Heatmap & Push/Pull + Upper/Lower Balance
# ---------------------------------------------------------------------------

def compute_muscle_heatmap(
    stations: list[dict[str, Any]],
    sessions: list[dict[str, Any]],
    *,
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict[str, Any]:
    st_map = {s["id"]: s for s in stations}
    today = dt.date.today()

    muscles: dict[str, dict[str, Any]] = {
        mid: {
            "id": mid,
            "label": meta["label"],
            "side": meta["side"],
            "region": meta["region"],
            "balance": meta["balance"],
            "sets": 0.0,
            "volume": 0.0,
            "load_score": 0.0,
            "last_trained": None,
            "days_since": None,
            "recovery_estimate": "Fresh / Untrained",
            "exercises": {},
        }
        for mid, meta in MUSCLE_GROUPS.items()
    }

    for s in sessions:
        if s.get("is_active"):
            continue
        d_iso = (s.get("date") or "")[:10]
        if start_date and d_iso < start_date:
            continue
        if end_date and d_iso > end_date:
            continue
        try:
            d_obj = dt.date.fromisoformat(d_iso)
            days_ago = max(0, (today - d_obj).days)
        except ValueError:
            days_ago = 0
        # Mild recency weighting so recent fatigue reflects on recovery cue
        recency_factor = max(0.35, 1.0 - (days_ago / 30.0) * 0.5)

        for e in s.get("entries") or []:
            st = st_map.get(e.get("station_id") or "")
            prim = list((st or {}).get("primary_muscles") or [])
            sec = list((st or {}).get("secondary_muscles") or [])
            if not prim and not sec:
                prim, sec = suggest_muscles(e.get("station_name", ""), e.get("mode", "strength"))

            if e.get("mode") == "cardio":
                eff_sets = max(1.0, float(e.get("duration_min") or 10) / 10.0)
                eff_vol = float(e.get("points") or 0.0)
            else:
                eff_sets = float(max(1, int(e.get("sets") or 1)))
                eff_vol = float(e.get("volume") or 0.0)

            ex_name = e.get("station_name") or (st["name"] if st else "Exercise")
            for weight_mult, group_list in ((1.0, prim), (0.5, sec)):
                for mid in group_list:
                    if mid not in muscles:
                        continue
                    m = muscles[mid]
                    m["sets"] = round(m["sets"] + eff_sets * weight_mult, 1)
                    m["volume"] = round(m["volume"] + eff_vol * weight_mult, 1)
                    m["load_score"] = round(m["load_score"] + (eff_sets * 10.0 + eff_vol * 0.01) * weight_mult * recency_factor, 2)
                    if m["last_trained"] is None or d_iso > m["last_trained"]:
                        m["last_trained"] = d_iso
                        m["days_since"] = days_ago
                    prev_ex = m["exercises"].get(ex_name, {"name": ex_name, "sets": 0.0, "last_date": d_iso})
                    prev_ex["sets"] = round(prev_ex["sets"] + eff_sets * weight_mult, 1)
                    if d_iso > prev_ex["last_date"]:
                        prev_ex["last_date"] = d_iso
                    m["exercises"][ex_name] = prev_ex

    max_load = max((m["load_score"] for m in muscles.values()), default=0.0)
    push_sets = 0.0
    pull_sets = 0.0
    upper_sets = 0.0
    lower_sets = 0.0

    for m in muscles.values():
        m["relative_load"] = round((m["load_score"] / max_load) * 100.0, 1) if max_load > 0 else 0.0
        ds = m["days_since"]
        if ds is None:
            m["recovery_estimate"] = "Fresh (no recent logs)"
        elif ds == 0:
            m["recovery_estimate"] = "Recovering (trained today)"
        elif ds == 1:
            m["recovery_estimate"] = "Moderate fatigue (~1d since trained)"
        elif ds <= 3:
            m["recovery_estimate"] = f"Mostly recovered ({ds}d ago)"
        else:
            m["recovery_estimate"] = f"Fresh ({ds}d ago)"
        m["recent_exercises"] = sorted(m["exercises"].values(), key=lambda x: x["last_date"], reverse=True)[:6]
        del m["exercises"]

        if m["balance"] == "push":
            push_sets += m["sets"]
        elif m["balance"] == "pull":
            pull_sets += m["sets"]
        if m["region"] == "upper":
            upper_sets += m["sets"]
        elif m["region"] == "lower":
            lower_sets += m["sets"]

    pp_tot = push_sets + pull_sets
    ul_tot = upper_sets + lower_sets
    return {
        "start_date": start_date,
        "end_date": end_date,
        "muscles": muscles,
        "balance": {
            "push_sets": round(push_sets, 1),
            "pull_sets": round(pull_sets, 1),
            "push_pct": round((push_sets / pp_tot) * 100, 1) if pp_tot > 0 else 50.0,
            "pull_pct": round((pull_sets / pp_tot) * 100, 1) if pp_tot > 0 else 50.0,
            "upper_sets": round(upper_sets, 1),
            "lower_sets": round(lower_sets, 1),
            "upper_pct": round((upper_sets / ul_tot) * 100, 1) if ul_tot > 0 else 50.0,
            "lower_pct": round((lower_sets / ul_tot) * 100, 1) if ul_tot > 0 else 50.0,
        },
        "disclaimer": "Recovery cues are estimates from your logged training history only.",
    }


# ---------------------------------------------------------------------------
# Feature 5: Daily Calorie Burn Target & Activity Split (Local Math)
# ---------------------------------------------------------------------------

def compute_daily_calories(
    *,
    body_weight_kg: float,
    target_kcal: float,
    date_iso: str,
    sessions: list[dict[str, Any]],
    activity_entry: dict[str, Any] | None = None,
    default_met: float = 5.0,
) -> dict[str, Any]:
    wt = max(25.0, min(300.0, float(body_weight_kg or 70.0)))
    tgt = max(50.0, min(5000.0, float(target_kcal or 500.0)))
    act = activity_entry or {}
    steps = max(0, int(act.get("steps") or 0))
    non_workout_only = bool(act.get("non_workout_steps_only", True))
    rest_day = bool(act.get("rest_day", False))
    strength_met = max(2.0, min(12.0, float(act.get("strength_met") or default_met)))

    # Workout kcal: logged cardio calories directly + strength MET estimate (zero double-counting!)
    cardio_kcal = 0.0
    strength_kcal = 0.0
    for s in sessions:
        if s.get("is_active") or (s.get("date") or "")[:10] != date_iso:
            continue
        entries = s.get("entries") or []
        has_strength = any(e.get("mode") != "cardio" for e in entries)
        cardio_mins = 0.0
        for e in entries:
            if e.get("mode") == "cardio":
                cardio_kcal += max(0.0, float(e.get("calories") or 0.0))
                cardio_mins += max(0.0, float(e.get("duration_min") or 0.0))
        if has_strength:
            total_dur_min = max(0.0, float(s.get("duration_sec") or 0) / 60.0)
            strength_mins = max(0.0, total_dur_min - cardio_mins)
            # MET * 3.5 * weight_kg / 200 * duration_minutes
            strength_kcal += strength_met * 3.5 * wt / 200.0 * strength_mins

    workout_kcal = round(cardio_kcal + strength_kcal, 1)
    step_kcal = round(steps * wt * 0.0005, 1)
    burned_total = round(workout_kcal + step_kcal, 1)
    remaining = round(max(0.0, tgt - burned_total), 1)
    pct = round(min(100.0, (burned_total / tgt) * 100.0), 1) if tgt > 0 else 0.0

    # Activity Split (only populated when calories remain)
    activity_split = None
    if remaining > 0 and not rest_day:
        activity_split = {
            "brisk_walk_min": round(remaining / (wt * 0.065), 1),
            "brisk_walk_steps": int(round(remaining / (wt * 0.0005))),
            "incline_treadmill_min": round(remaining / (wt * 0.11), 1),
            "light_jog_cycling_min": round(remaining / (wt * 0.13), 1),
        }

    return {
        "date": date_iso,
        "body_weight_kg": round(wt, 1),
        "target_kcal": round(tgt, 1),
        "strength_met": strength_met,
        "workout_kcal": workout_kcal,
        "cardio_kcal": round(cardio_kcal, 1),
        "strength_kcal_estimate": round(strength_kcal, 1),
        "steps": steps,
        "non_workout_steps_only": non_workout_only,
        "step_kcal": step_kcal,
        "total_burned_kcal": burned_total,
        "remaining_kcal": remaining,
        "completion_pct": pct,
        "rest_day": rest_day,
        "target_met": remaining == 0,
        "activity_split": activity_split,
        "formulas": {
            "strength_kcal": f"MET ({strength_met}) × 3.5 × {wt} kg / 200 × strength_minutes (estimate)",
            "step_kcal": f"steps × {wt} kg × 0.0005",
            "remaining": "max(0, target - workout_kcal - step_kcal)",
        },
    }
