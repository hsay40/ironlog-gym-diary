"""Centralized Sarvam AI Service Layer for IronLog.

All Sarvam AI calls route through this single module. Zero scattered SDK calls
elsewhere in the app. Designed for local-first, offline-safe usage:
- API key read from local AI Settings or SARVAM_API_KEY env var (never logged).
- Offline / disabled checks, timeouts, retries with backoff, 429 handling.
- Persistent local JSON cache + cached TTS MP3 files on disk.
- Clean response validation and graceful fallbacks when offline or unconfigured.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import socket
import threading
import time
from pathlib import Path
from typing import Any, Callable

try:
    from sarvamai import SarvamAI
except Exception:
    SarvamAI = None  # type: ignore


LANGUAGE_CONFIG: dict[str, dict[str, str]] = {
    "en-IN": {
        "label": "English",
        "tts_lang": "en-IN",
        "default_voice": "ashwin_en_sports_energetic",
        "instruction": "Reply in crisp, practical Indian English.",
    },
    "enhi": {
        "label": "Hinglish",
        "tts_lang": "hi-IN",
        "default_voice": "shubh_enhi_companion",
        "instruction": "Reply in natural Hinglish (Roman script, mix of Hindi and English) using everyday gym terminology.",
    },
    "hi-IN": {
        "label": "Hindi",
        "tts_lang": "hi-IN",
        "default_voice": "ratan_hi_sports",
        "instruction": "Reply in natural Hindi (Devanagari script) using everyday gym terminology.",
    },
    "ta-IN": {
        "label": "Tamil",
        "tts_lang": "ta-IN",
        "default_voice": "gokul_ta_narration",
        "instruction": "Reply in natural Tamil using everyday gym terminology.",
    },
    "te-IN": {
        "label": "Telugu",
        "tts_lang": "te-IN",
        "default_voice": "tarun_te_narration",
        "instruction": "Reply in natural Telugu using everyday gym terminology.",
    },
    "kn-IN": {
        "label": "Kannada (ಕನ್ನಡ)",
        "tts_lang": "kn-IN",
        "default_voice": "chetan_kn_conversation",
        "instruction": "Reply in natural Kannada using everyday gym terminology.",
    },
    "bn-IN": {
        "label": "Bengali (বাংলা)",
        "tts_lang": "bn-IN",
        "default_voice": "shubh_enhi_companion",
        "instruction": "Reply in natural Bengali (বাংলা script) using everyday gym terminology.",
    },
    "gu-IN": {
        "label": "Gujarati (ગુજરાતી)",
        "tts_lang": "gu-IN",
        "default_voice": "shubh_enhi_companion",
        "instruction": "Reply in natural Gujarati (ગુજરાતી script) using everyday gym terminology.",
    },
    "ml-IN": {
        "label": "Malayalam (മലയാളം)",
        "tts_lang": "ml-IN",
        "default_voice": "shubh_enhi_companion",
        "instruction": "Reply in natural Malayalam (മലയാളം script) using everyday gym terminology.",
    },
    "mr-IN": {
        "label": "Marathi (मराठी)",
        "tts_lang": "mr-IN",
        "default_voice": "ratan_hi_sports",
        "instruction": "Reply in natural Marathi (Devanagari script) using everyday gym terminology.",
    },
    "od-IN": {
        "label": "Odia (ଓଡ଼ିଆ)",
        "tts_lang": "od-IN",
        "default_voice": "shubh_enhi_companion",
        "instruction": "Reply in natural Odia (ଓଡ଼ିଆ script) using everyday gym terminology.",
    },
    "pa-IN": {
        "label": "Punjabi (ਪੰਜਾਬੀ)",
        "tts_lang": "pa-IN",
        "default_voice": "ratan_hi_sports",
        "instruction": "Reply in natural Punjabi (Gurmukhi script) using everyday gym terminology.",
    },
}

BULBUL_VOICES: list[dict[str, str]] = [
    {"id": "ashwin_en_sports_energetic", "label": "Ashwin (EN · Sports Energetic)", "lang": "en-IN"},
    {"id": "shubh_en_sports", "label": "Shubh (EN · Sports Coach)", "lang": "en-IN"},
    {"id": "simran_en_conversation", "label": "Simran (EN · Conversational)", "lang": "en-IN"},
    {"id": "shubh_enhi_companion", "label": "Shubh (Hinglish · Companion)", "lang": "hi-IN"},
    {"id": "ishita_enhi_companion", "label": "Ishita (Hinglish · Companion)", "lang": "hi-IN"},
    {"id": "ratan_hi_sports", "label": "Ratan (HI · Sports Coach)", "lang": "hi-IN"},
    {"id": "priya_hi_recovery", "label": "Priya (HI · Calm Recovery)", "lang": "hi-IN"},
    {"id": "gokul_ta_narration", "label": "Gokul (TA · Narration)", "lang": "ta-IN"},
    {"id": "tarun_te_narration", "label": "Tarun (TE · Narration)", "lang": "te-IN"},
    {"id": "chetan_kn_conversation", "label": "Chetan (KN · Conversational)", "lang": "kn-IN"},
]

ALLOWED_VOICE_IDS = {v["id"] for v in BULBUL_VOICES}

# Current verified models in sarvamai 0.1.52:
STT_MODEL = "saaras:v4"
CHAT_MODEL = "sarvam-105b"
CONV_MODEL = "sarvam-105b-conversations"
TRANSLATE_MODEL = "mayura:v1"
TTS_MODEL = "bulbul:v4-flash"
VISION_MODEL = "gemma4"

DEFAULT_TIMEOUT_SEC = 35.0
MAX_RETRIES = 2


class SarvamServiceError(RuntimeError):
    """Structured error carrying HTTP-friendly status & offline flag."""

    def __init__(self, message: str, *, status: int = 503, offline: bool = False, rate_limited: bool = False):
        super().__init__(message)
        self.status = status
        self.offline = offline
        self.rate_limited = rate_limited


def extract_json_object(text: str) -> dict[str, Any]:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw, flags=re.IGNORECASE | re.DOTALL).strip()
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            return obj
    except json.JSONDecodeError:
        pass
    match = re.search(r"\{.*\}", raw, re.DOTALL)
    if not match:
        raise ValueError("AI response did not contain a valid JSON object.")
    obj = json.loads(match.group(0))
    if not isinstance(obj, dict):
        raise ValueError("AI response JSON was not an object.")
    return obj


def _make_cache_key(prefix: str, payload: Any) -> str:
    serialized = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()[:20]
    return f"{prefix}:{digest}"


def _clean_tts_text(text: str) -> str:
    cleaned = re.sub(r"[*_`#>-]+", " ", text or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:1400]


def mask_api_key(key: str) -> str:
    if not key:
        return ""
    if len(key) <= 8:
        return "•" * len(key)
    return f"{key[:4]}{'•' * min(12, len(key) - 8)}{key[-4:]}"


class SarvamService:
    """Thread-safe centralized facade over the Sarvam AI Python SDK."""

    def __init__(
        self,
        *,
        get_data: Callable[[], dict[str, Any]],
        save_data: Callable[[dict[str, Any]], None],
        env_api_key: str,
        audio_cache_dir: Path,
    ):
        self._get_data = get_data
        self._save_data = save_data
        self._env_api_key = (env_api_key or "").strip()
        self._audio_cache_dir = audio_cache_dir
        self._client_lock = threading.Lock()
        self._cached_key = ""
        self._cached_client: Any = None

    # --- Settings & Client Resolution ---

    def _ai_settings(self, data: dict[str, Any] | None = None) -> dict[str, Any]:
        d = data if data is not None else self._get_data()
        return (d.get("profile") or {}).get("ai_settings") or {}

    def resolve_api_key(self, data: dict[str, Any] | None = None) -> tuple[str, str]:
        """Returns (api_key, source) where source is 'settings' | 'env' | 'none'."""
        settings = self._ai_settings(data)
        local_key = str(settings.get("api_key") or "").strip()
        if local_key:
            return local_key, "settings"
        if self._env_api_key:
            return self._env_api_key, "env"
        return "", "none"

    def is_enabled(self, data: dict[str, Any] | None = None) -> bool:
        settings = self._ai_settings(data)
        return bool(settings.get("enabled", True))

    def is_configured(self, data: dict[str, Any] | None = None) -> bool:
        key, _ = self.resolve_api_key(data)
        return bool(key and SarvamAI is not None and self.is_enabled(data))

    def public_status(self, data: dict[str, Any] | None = None) -> dict[str, Any]:
        d = data if data is not None else self._get_data()
        settings = self._ai_settings(d)
        key, source = self.resolve_api_key(d)
        cache_map = d.get("ai_cache") or {}
        audio_files = list(self._audio_cache_dir.glob("*.mp3")) if self._audio_cache_dir.exists() else []
        return {
            "enabled": bool(settings.get("enabled", True)),
            "configured": bool(key and SarvamAI is not None),
            "ready": bool(key and SarvamAI is not None and settings.get("enabled", True)),
            "sdk_installed": SarvamAI is not None,
            "key_source": source,
            "key_masked": mask_api_key(key),
            "preferred_language": settings.get("preferred_language") or "en-IN",
            "preferred_voice": settings.get("preferred_voice") or "ashwin_en_sports_energetic",
            "device_tts_fallback": bool(settings.get("device_tts_fallback", True)),
            "cache_entries": len(cache_map),
            "cached_audio_files": len(audio_files),
            "voices": BULBUL_VOICES,
            "languages": [{"code": k, "label": v["label"]} for k, v in LANGUAGE_CONFIG.items()],
            "models": {
                "stt": STT_MODEL,
                "chat": CHAT_MODEL,
                "conversation": CONV_MODEL,
                "translate": TRANSLATE_MODEL,
                "tts": TTS_MODEL,
                "vision": VISION_MODEL,
            },
        }

    def _client(self) -> Any:
        data = self._get_data()
        if not self.is_enabled(data):
            raise SarvamServiceError("AI features are disabled in Settings. Manual logging still works offline.", status=400)
        if SarvamAI is None:
            raise SarvamServiceError("The sarvamai Python package is not installed.", status=503)
        key, _ = self.resolve_api_key(data)
        if not key:
            raise SarvamServiceError("No Sarvam API key configured. Add it in Settings → AI Settings or in .env.", status=400)
        with self._client_lock:
            if self._cached_client is None or self._cached_key != key:
                self._cached_client = SarvamAI(api_subscription_key=key, timeout=DEFAULT_TIMEOUT_SEC)
                self._cached_key = key
            return self._cached_client

    def reset_client(self) -> None:
        with self._client_lock:
            self._cached_client = None
            self._cached_key = ""

    # --- Retry / Offline / Rate-limit Wrapper ---

    def _call(self, fn: Callable[[], Any], *, retries: int = MAX_RETRIES) -> Any:
        last_err: Exception | None = None
        for attempt in range(retries + 1):
            try:
                return fn()
            except SarvamServiceError:
                raise
            except Exception as exc:
                last_err = exc
                msg = str(exc)
                low = msg.lower()
                # Detect offline / DNS / connection failures
                is_net = (
                    isinstance(exc, (socket.gaierror, ConnectionError, TimeoutError, OSError))
                    or any(tok in low for tok in ("getaddrinfo", "connecterror", "network is unreachable", "timed out", "connection refused", "read timeout"))
                )
                is_rate = "429" in msg or "rate limit" in low or "too many requests" in low
                is_auth = "401" in msg or "403" in msg or "unauthorized" in low or "invalid api" in low
                if is_auth:
                    raise SarvamServiceError("Sarvam API key was rejected (401/403). Check AI Settings.", status=401)
                if attempt < retries and (is_rate or is_net or "502" in msg or "503" in msg or "504" in msg):
                    time.sleep(0.8 * (2 ** attempt))
                    continue
                if is_rate:
                    raise SarvamServiceError("Sarvam API rate limit reached (429). Please retry in a few seconds.", status=429, rate_limited=True)
                if is_net:
                    raise SarvamServiceError("You appear offline or Sarvam AI is unreachable. Core logging and cached content still work.", status=503, offline=True)
                raise SarvamServiceError(f"Sarvam AI request failed: {msg[:180]}", status=502)
        raise SarvamServiceError(str(last_err or "Sarvam AI request failed"), status=502)

    # --- Local Persistent Cache ---

    def _cache_get(self, key: str) -> Any | None:
        data = self._get_data()
        entry = (data.get("ai_cache") or {}).get(key)
        if not isinstance(entry, dict):
            return None
        return entry.get("value")

    def _cache_set(self, key: str, value: Any, kind: str) -> None:
        data = self._get_data()
        cache = data.setdefault("ai_cache", {})
        cache[key] = {"kind": kind, "value": value, "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
        # Keep JSON cache bounded (most recent 200 items)
        if len(cache) > 200:
            oldest = sorted(cache.items(), key=lambda kv: kv[1].get("ts", ""))[: len(cache) - 200]
            for old_k, _ in oldest:
                cache.pop(old_k, None)
        self._save_data(data)

    def clear_cache(self) -> dict[str, int]:
        data = self._get_data()
        cleared_entries = len(data.get("ai_cache") or {})
        data["ai_cache"] = {}
        # Clear cached audio refs on library items while keeping user text/notes/settings
        for item in data.get("machine_library") or []:
            if isinstance(item, dict):
                item["audio_cache"] = {}
        self._save_data(data)
        cleared_audio = 0
        if self._audio_cache_dir.exists():
            for f in self._audio_cache_dir.glob("*.mp3"):
                f.unlink(missing_ok=True)
                cleared_audio += 1
        return {"cleared_entries": cleared_entries, "cleared_audio": cleared_audio}

    # --- Connectivity Test ---

    def test_connection(self) -> dict[str, Any]:
        client = self._client()
        t0 = time.time()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CONV_MODEL,
                messages=[{"role": "user", "content": "Reply with one word: Ready."}],
                temperature=0.0,
                max_tokens=16,
            ),
            retries=1,
        )
        latency_ms = int((time.time() - t0) * 1000)
        reply = (resp.choices[0].message.content or "").strip()
        return {"ok": True, "reply": reply, "latency_ms": latency_ms, "model": CONV_MODEL}

    # --- Speech-to-Text (Saaras v4) ---

    def transcribe_audio(
        self,
        audio_bytes: bytes,
        filename: str = "recording.webm",
        mime: str = "audio/webm",
        language_code: str | None = None,
    ) -> dict[str, Any]:
        if not audio_bytes:
            raise SarvamServiceError("Empty audio recording.", status=400)
        client = self._client()
        codec = "webm"
        lower = f"{filename} {mime}".lower()
        for c in ("wav", "mp3", "ogg", "mp4"):
            if c in lower:
                codec = c
                break
        kwargs: dict[str, Any] = {
            "file": (filename, io.BytesIO(audio_bytes), mime),
            "model": STT_MODEL,
            "mode": "codemix",
            "input_audio_codec": codec,
        }
        if language_code and language_code in ("en-IN", "hi-IN", "ta-IN", "te-IN", "kn-IN", "bn-IN", "gu-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN"):
            kwargs["language_code"] = language_code
        resp = self._call(lambda: client.speech_to_text.transcribe(**kwargs))
        return {
            "transcript": (resp.transcript or "").strip(),
            "language_code": getattr(resp, "language_code", None),
            "model": STT_MODEL,
        }

    # --- Text-to-Speech (Bulbul v4 Flash) with Disk MP3 Cache ---

    def synthesize_speech(
        self,
        text: str,
        *,
        language: str = "en-IN",
        voice_override: str | None = None,
        use_cache: bool = True,
    ) -> dict[str, Any]:
        cleaned = _clean_tts_text(text)
        if not cleaned:
            raise SarvamServiceError("No text provided for speech synthesis.", status=400)
        lang_cfg = LANGUAGE_CONFIG.get(language, LANGUAGE_CONFIG["en-IN"])
        settings = self._ai_settings()
        speaker = voice_override or settings.get("preferred_voice") or lang_cfg["default_voice"]
        # Use language-appropriate voice if preferred voice belongs to another script
        if voice_override is None and speaker not in ALLOWED_VOICE_IDS:
            speaker = lang_cfg["default_voice"]
        if voice_override is None and language != "en-IN" and language != "enhi":
            matching = next((v["id"] for v in BULBUL_VOICES if v["id"] == speaker and v["lang"] == lang_cfg["tts_lang"]), None)
            if not matching:
                speaker = lang_cfg["default_voice"]

        cache_hash = hashlib.sha256(f"{TTS_MODEL}|{lang_cfg['tts_lang']}|{speaker}|{cleaned}".encode("utf-8")).hexdigest()[:20]
        self._audio_cache_dir.mkdir(parents=True, exist_ok=True)
        mp3_path = self._audio_cache_dir / f"{cache_hash}.mp3"

        if use_cache and mp3_path.is_file() and mp3_path.stat().st_size > 0:
            return {
                "audio_url": f"/uploads/ai_audio/{mp3_path.name}",
                "audio": base64.b64encode(mp3_path.read_bytes()).decode("utf-8"),
                "mime": "audio/mpeg",
                "speaker": speaker,
                "cached": True,
                "cache_file": mp3_path.name,
                "model": TTS_MODEL,
            }

        client = self._client()
        resp = self._call(
            lambda: client.text_to_speech.convert(
                text=cleaned,
                language_code=lang_cfg["tts_lang"],
                speaker=speaker,
                model=TTS_MODEL,
                output_audio_codec="mp3",
            )
        )
        if not resp.audios:
            raise SarvamServiceError("Sarvam TTS returned no audio.", status=502)
        b64 = resp.audios[0]
        mp3_bytes = base64.b64decode(b64)
        mp3_path.write_bytes(mp3_bytes)
        return {
            "audio_url": f"/uploads/ai_audio/{mp3_path.name}",
            "audio": b64,
            "mime": "audio/mpeg",
            "speaker": speaker,
            "cached": False,
            "cache_file": mp3_path.name,
            "model": TTS_MODEL,
        }

    # --- Translation (Mayura v1) ---

    def translate_text(self, text: str, target_language: str = "hi-IN", *, use_cache: bool = True) -> dict[str, Any]:
        clean = (text or "").strip()[:1800]
        if not clean:
            raise SarvamServiceError("Text is required for translation.", status=400)
        cache_key = _make_cache_key("tr", {"t": clean, "lang": target_language})
        if use_cache:
            cached = self._cache_get(cache_key)
            if cached:
                return {**cached, "cached": True}

        client = self._client()
        if target_language == "enhi":
            resp = self._call(
                lambda: client.text.translate(
                    input=clean,
                    source_language_code="auto",
                    target_language_code="hi-IN",
                    mode="code-mixed",
                    output_script="roman",
                    model=TRANSLATE_MODEL,
                )
            )
        else:
            lang_cfg = LANGUAGE_CONFIG.get(target_language, LANGUAGE_CONFIG["hi-IN"])
            resp = self._call(
                lambda: client.text.translate(
                    input=clean,
                    source_language_code="auto",
                    target_language_code=lang_cfg["tts_lang"],
                    model=TRANSLATE_MODEL,
                )
            )
        out = {
            "translated_text": getattr(resp, "translated_text", "") or str(resp),
            "target_language": target_language,
            "model": TRANSLATE_MODEL,
        }
        self._cache_set(cache_key, out, "translate")
        return {**out, "cached": False}

    # --- Feature 1: Smart Voice Workout Parsing (NEVER auto-saves!) ---

    def parse_voice_workout(
        self,
        *,
        transcript: str,
        stations: list[dict[str, Any]],
        active_context: dict[str, Any],
    ) -> dict[str, Any]:
        if not transcript.strip():
            raise SarvamServiceError("Transcript is empty.", status=400)
        station_lines = "\n".join(
            f'- id="{s["id"]}", number="{s.get("number", "")}", name="{s["name"]}", mode="{s["mode"]}", weight_increment={s.get("weight_increment", 2.5)}'
            for s in stations if not s.get("archived")
        ) or "\n".join(
            f'- id="{s["id"]}", number="{s.get("number", "")}", name="{s["name"]}", mode="{s["mode"]}", weight_increment={s.get("weight_increment", 2.5)}'
            for s in stations
        )
        ctx_json = json.dumps(active_context, ensure_ascii=False)
        system_prompt = (
            "You parse a gym workout voice command (English, Hindi, or Hinglish) into a structured preview JSON. "
            "Do NOT guess wildly—flag ambiguity whenever station, weight, or reps is unclear!\n"
            f"USER STATIONS:\n{station_lines or '(none)'}\n"
            f"CURRENT WORKOUT CONTEXT:\n{ctx_json}\n\n"
            "Handle context-aware relative commands:\n"
            '- "same weight, 8 reps" -> inherit last_station_id & last_weight from context.\n'
            '- "increase weight by 2.5 kg" / "badha do 2.5 kg" -> last_weight + delta.\n'
            '- "squats 80 kg 8 reps RPE 8" -> match station, weight=80, reps=8, rpe=8.\n\n'
            "Return ONLY a JSON object with this exact schema:\n"
            "{\n"
            '  "station_id": string|null,\n'
            '  "station_label": string,\n'
            '  "mode": "strength"|"cardio",\n'
            '  "sets": int,\n'
            '  "reps": int,\n'
            '  "weight": number|null,\n'
            '  "additional_weight": number,\n'
            '  "rpe": number|null,\n'
            '  "duration_min": number|null,\n'
            '  "calories": number|null,\n'
            '  "confidence": "high"|"medium"|"low",\n'
            '  "ambiguous": boolean,\n'
            '  "ambiguity_reason": string,\n'
            '  "note": string\n'
            "}"
        )
        client = self._client()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CHAT_MODEL,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": transcript},
                ],
                response_format={"type": "json_object"},
                reasoning_effort="none",
                temperature=0.0,
                max_tokens=360,
            )
        )
        parsed = extract_json_object(resp.choices[0].message.content or "{}")
        # Validate station existence
        valid_map = {s["id"]: s for s in stations}
        sid = parsed.get("station_id")
        if sid not in valid_map:
            # Try fallback to last_station_id only if user clearly used relative wording
            sid = None
            parsed["ambiguous"] = True
            parsed["ambiguity_reason"] = parsed.get("ambiguity_reason") or "Could not confidently match a station—please pick one before confirming."
        else:
            parsed["mode"] = valid_map[sid].get("mode", "strength")
            parsed["station_label"] = valid_map[sid]["name"]
        parsed["station_id"] = sid
        # Flag missing required metrics
        if parsed.get("mode") == "strength":
            if parsed.get("weight") is None or parsed.get("reps") in (None, 0):
                parsed["ambiguous"] = True
                parsed["ambiguity_reason"] = parsed.get("ambiguity_reason") or "Missing weight or reps—please verify."
        else:
            if not parsed.get("duration_min"):
                parsed["ambiguous"] = True
                parsed["ambiguity_reason"] = parsed.get("ambiguity_reason") or "Missing cardio duration—please verify."
        return {"parsed": parsed, "transcript": transcript, "model": CHAT_MODEL}

    # --- Conversational Voice Workout Agent (12 strict intents, hands-free loop) ---

    def run_voice_agent(
        self,
        *,
        transcript: str,
        stations: list[dict[str, Any]],
        context: dict[str, Any],
        language: str = "en-IN",
    ) -> dict[str, Any]:
        clean = (transcript or "").strip()
        if not clean:
            raise SarvamServiceError("Transcript is empty.", status=400)
        lang_cfg = LANGUAGE_CONFIG.get(language, LANGUAGE_CONFIG["en-IN"])
        active_stations = [s for s in stations if not s.get("archived")] or stations
        station_lines = "\n".join(
            f'- id="{s["id"]}", name="{s["name"]}", num="{s.get("number","")}", mode="{s.get("mode","strength")}"'
            for s in active_stations
        ) or "(none)"
        allowed_intents = {
            "start_workout", "log_set", "update_last_set", "undo_last_set",
            "start_rest_timer", "stop_rest_timer", "next_exercise", "skip_exercise",
            "workout_status", "finish_workout", "clarification", "unknown",
        }
        system_prompt = (
            "You are Ronnie, IronLog's hyped hands-free conversational gym workout agent and mascot trainer. Your iconic catchphrases are 'Yeah buddy!' and 'Light weight, baby!' — use them naturally when hyping starts, PRs, completed sets, or finishes. "
            "Understand natural English, Hindi, Hinglish, and regional Indian languages (including mixed English exercise names). "
            f"{lang_cfg['instruction']} Keep spoken `response` VERY SHORT (max 16 words, natural for TTS in the gym).\n\n"
            f"USER STATIONS:\n{station_lines}\n"
            f"CURRENT SESSION CONTEXT:\n{json.dumps(context, ensure_ascii=False)}\n\n"
            "GYM & HEALTH GLOSSARY: Interpret STT typos/aliases ('wrap'/'raps'='reps', 'kilo'='kg', 'maara'/'kiya'/'laga diye'='did', 'do minute'=120 sec, 'dedh minute'=90 sec, 'saath kilo'=60 kg, 'pachas'=50, 'pichla set'=last set, 'agla set'=next set, 'same weight'=inherit last_entry weight, 'badha do'=increase weight, 'kam kar do'=decrease weight, 'pecs'=chest, 'delts'=shoulders, 'lats'=back, 'bi'=biceps, 'tri'=triceps, 'quads'=front thigh, 'hams'=back thigh). Know core concepts: reps, sets, superset, drop set, PR/PB, 1RM (Epley), RPE/RIR, progressive overload, deload, tempo, ROM, compound/isolation, PPL, Zone 2/HIIT/LISS, BMI, calorie deficit/surplus, macros/protein, hydration, DOMS, recovery, rest day. For sharp pain/injury, advise stopping and consulting a professional (no medical diagnosis).\n"
            "Resolve follow-ups using CURRENT SESSION CONTEXT.\n"
            "NEVER invent missing weight_kg or reps. If a required value is missing and cannot be inherited from context, return intent='clarification' and ask briefly.\n\n"
            "Return ONLY a JSON object with this EXACT schema:\n"
            "{\n"
            '  "intent": "start_workout"|"log_set"|"update_last_set"|"undo_last_set"|"start_rest_timer"|"stop_rest_timer"|"next_exercise"|"skip_exercise"|"workout_status"|"finish_workout"|"clarification"|"unknown",\n'
            '  "workout_type": string|null,\n'
            '  "station_id": string|null,\n'
            '  "exercise": string|null,\n'
            '  "sets": int|null,\n'
            '  "weight_kg": number|null,\n'
            '  "reps": int|null,\n'
            '  "rpe": number|null,\n'
            '  "duration_min": number|null,\n'
            '  "calories": number|null,\n'
            '  "rest_seconds": int|null,\n'
            '  "response": string,\n'
            '  "needs_clarification": boolean\n'
            "}"
        )
        client = self._client()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CHAT_MODEL,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": clean},
                ],
                response_format={"type": "json_object"},
                reasoning_effort="none",
                temperature=0.0,
                max_tokens=320,
            )
        )
        raw = extract_json_object(resp.choices[0].message.content or "{}")
        intent = str(raw.get("intent") or "unknown").strip()
        if intent not in allowed_intents:
            intent = "unknown"

        valid_map = {s["id"]: s for s in stations}
        sid = raw.get("station_id")
        if sid not in valid_map:
            # Soft exact/substring fallback on exercise name
            ex_q = str(raw.get("exercise") or "").strip().lower()
            matched = next(
                (s for s in active_stations if ex_q and (ex_q in s["name"].lower() or s["name"].lower() in ex_q)),
                None,
            )
            sid = matched["id"] if matched else None

        # Inherit last station/weight for contextual follow-ups when missing
        last_entry = context.get("last_entry") if isinstance(context.get("last_entry"), dict) else None
        if intent == "log_set":
            if not sid and context.get("current_exercise_id") in valid_map:
                sid = context["current_exercise_id"]
            if not sid and last_entry and last_entry.get("station_id") in valid_map:
                sid = last_entry["station_id"]
            if raw.get("weight_kg") is None and last_entry and last_entry.get("weight") is not None:
                raw["weight_kg"] = last_entry["weight"]

        action = {
            "intent": intent,
            "workout_type": str(raw.get("workout_type") or "").strip() or None,
            "station_id": sid,
            "exercise": (valid_map[sid]["name"] if sid in valid_map else (str(raw.get("exercise") or "").strip() or None)),
            "sets": max(1, safe_int(raw.get("sets"), 1)) if raw.get("sets") is not None else 1,
            "weight_kg": float(raw["weight_kg"]) if raw.get("weight_kg") is not None else None,
            "reps": int(raw["reps"]) if raw.get("reps") is not None else None,
            "rpe": float(raw["rpe"]) if raw.get("rpe") is not None else None,
            "duration_min": float(raw["duration_min"]) if raw.get("duration_min") is not None else None,
            "calories": float(raw["calories"]) if raw.get("calories") is not None else None,
            "rest_seconds": max(5, min(600, int(raw["rest_seconds"]))) if raw.get("rest_seconds") is not None else None,
            "response": str(raw.get("response") or "").strip()[:200],
            "needs_clarification": bool(raw.get("needs_clarification")),
        }

        # Guard: never invent missing strength metrics
        if action["intent"] == "log_set":
            if not action["station_id"] and not action["exercise"]:
                action["intent"] = "clarification"
                action["needs_clarification"] = True
                action["response"] = "Which exercise should I log?"
            elif action["station_id"] in valid_map and valid_map[action["station_id"]].get("mode") == "cardio":
                if not action["duration_min"]:
                    action["intent"] = "clarification"
                    action["needs_clarification"] = True
                    action["response"] = "How many minutes of cardio?"
            elif action["reps"] is None or action["reps"] <= 0:
                action["intent"] = "clarification"
                action["needs_clarification"] = True
                action["response"] = "How many reps did you do?"
            elif action["weight_kg"] is None:
                action["intent"] = "clarification"
                action["needs_clarification"] = True
                action["response"] = "What weight in kg?"

        return {"transcript": clean, "action": action, "model": CHAT_MODEL}

    # --- Feature 2: Optional Hindi/Hinglish Progression Explanation ---

    def explain_progression(
        self,
        *,
        station_name: str,
        progression: dict[str, Any],
        language: str = "enhi",
        use_cache: bool = True,
    ) -> dict[str, Any]:
        lang_cfg = LANGUAGE_CONFIG.get(language, LANGUAGE_CONFIG["enhi"])
        cache_key = _make_cache_key("prog", {"s": station_name, "p": progression, "l": language})
        if use_cache:
            cached = self._cache_get(cache_key)
            if cached:
                return {**cached, "cached": True}

        client = self._client()
        prompt = (
            f"Explain this deterministic local progression analysis for '{station_name}' in 2–3 crisp, encouraging sentences. "
            f"{lang_cfg['instruction']} Do NOT invent new stats—cite only the exact numbers below. No generic workout plans.\n"
            f"DATA: {json.dumps(progression, ensure_ascii=False)}"
        )
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CONV_MODEL,
                messages=[{"role": "user", "content": prompt}],
                temperature=0.5,
                max_tokens=200,
            )
        )
        out = {"text": (resp.choices[0].message.content or "").strip(), "language": language, "model": CONV_MODEL}
        self._cache_set(cache_key, out, "progression")
        return {**out, "cached": False}

    # --- Feature 4: Machine Vision OCR & Structured Voice Tutorials ---

    def detect_machine_from_image(self, img_bytes: bytes, mime: str = "image/jpeg") -> dict[str, Any]:
        encoded = base64.b64encode(img_bytes).decode("utf-8")
        safe_mime = mime if mime.startswith("image/") else "image/jpeg"
        client = self._client()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=VISION_MODEL,
                messages=[
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "text",
                                "text": (
                                    "Inspect this gym machine or equipment photo. Read any visible label, name plate, number, or instruction sticker. "
                                    'Return ONLY JSON: {"name": string, "number": string, "mode": "strength"|"cardio", '
                                    '"visible_labels": [string], "confidence": "high"|"medium"|"low"}. No markdown.'
                                ),
                            },
                            {"type": "image_url", "image_url": {"url": f"data:{safe_mime};base64,{encoded}"}},
                        ],
                    }
                ],
                temperature=0.1,
                max_tokens=220,
            )
        )
        parsed = extract_json_object(resp.choices[0].message.content or "{}")
        mode = str(parsed.get("mode") or "strength").lower()
        return {
            "name": str(parsed.get("name") or "").strip()[:60],
            "number": str(parsed.get("number") or "").strip()[:12].lstrip("#"),
            "mode": mode if mode in ("strength", "cardio") else "strength",
            "visible_labels": [str(x)[:80] for x in (parsed.get("visible_labels") or [])[:6]],
            "confidence": str(parsed.get("confidence") or "low"),
            "model": VISION_MODEL,
        }

    def generate_machine_tutorial(
        self,
        *,
        machine_name: str,
        mode: str = "strength",
        extra_context: str = "",
        language: str = "en-IN",
        use_cache: bool = True,
    ) -> dict[str, Any]:
        lang_cfg = LANGUAGE_CONFIG.get(language, LANGUAGE_CONFIG["en-IN"])
        cache_key = _make_cache_key("tut", {"n": machine_name.lower().strip(), "m": mode, "l": language, "c": extra_context.strip()})
        if use_cache:
            cached = self._cache_get(cache_key)
            if cached:
                return {**cached, "cached": True}

        muscle_list = (
            "chest, front_delts, side_delts, rear_delts, biceps, triceps, forearms, "
            "lats, upper_back, lower_back, traps, abs, obliques, quads, hamstrings, glutes, calves"
        )
        system_prompt = (
            f"You create concise, accurate, safety-first gym machine tutorials. {lang_cfg['instruction']}\n"
            f"Valid muscle IDs: {muscle_list}.\n"
            "Return ONLY a JSON object with this exact schema:\n"
            "{\n"
            '  "name": string,\n'
            '  "category": string (e.g. "Chest Machine", "Legs", "Cardio"),\n'
            '  "primary_muscles": [string],\n'
            '  "secondary_muscles": [string],\n'
            '  "seat_setup": string,\n'
            '  "starting_position": string,\n'
            '  "execution_steps": [string],\n'
            '  "breathing": string,\n'
            '  "common_mistakes": [string],\n'
            '  "safety_notes": string,\n'
            '  "video_search_query": string,\n'
            '  "possible_exercises": [\n'
            '    { "name": string, "primary_muscles": [string], "secondary_muscles": [string], "tip": string }\n'
            '  ]\n'
            "}\n"
            "List 3 to 5 real exercises that can be performed on this machine (from standard to variations), using the valid muscle IDs above. Keep instructions concise, actionable, and natural for gym users."
        )
        user_msg = f"Machine: {machine_name} (Mode: {mode}). {extra_context}".strip()
        client = self._client()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CHAT_MODEL,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_msg},
                ],
                response_format={"type": "json_object"},
                reasoning_effort="none",
                temperature=0.35,
                max_tokens=800,
            )
        )
        tut = extract_json_object(resp.choices[0].message.content or "{}")
        out = {
            "tutorial": {
                "name": str(tut.get("name") or machine_name).strip(),
                "category": str(tut.get("category") or ("Cardio" if mode == "cardio" else "Strength")).strip(),
                "primary_muscles": [str(m).strip().lower() for m in (tut.get("primary_muscles") or []) if m],
                "secondary_muscles": [str(m).strip().lower() for m in (tut.get("secondary_muscles") or []) if m],
                "seat_setup": str(tut.get("seat_setup") or "").strip(),
                "starting_position": str(tut.get("starting_position") or "").strip(),
                "execution_steps": [str(s).strip() for s in (tut.get("execution_steps") or []) if str(s).strip()][:8],
                "breathing": str(tut.get("breathing") or "").strip(),
                "common_mistakes": [str(s).strip() for s in (tut.get("common_mistakes") or []) if str(s).strip()][:6],
                "safety_notes": str(tut.get("safety_notes") or "").strip(),
                "video_search_query": str(tut.get("video_search_query") or f"{machine_name} proper form tutorial").strip(),
                "possible_exercises": [
                    {
                        "name": str(ex.get("name") or "").strip(),
                        "primary_muscles": [str(m).strip().lower() for m in (ex.get("primary_muscles") or []) if m],
                        "secondary_muscles": [str(m).strip().lower() for m in (ex.get("secondary_muscles") or []) if m],
                        "tip": str(ex.get("tip") or "").strip(),
                    }
                    for ex in (tut.get("possible_exercises") or [])
                    if isinstance(ex, dict) and str(ex.get("name") or "").strip()
                ][:6],
            },
            "language": language,
            "model": CHAT_MODEL,
        }
        self._cache_set(cache_key, out, "tutorial")
        return {**out, "cached": False}

    def translate_tutorial(self, tutorial: dict[str, Any], target_language: str) -> dict[str, Any]:
        lang_cfg = LANGUAGE_CONFIG.get(target_language, LANGUAGE_CONFIG["hi-IN"])
        cache_key = _make_cache_key("tut_tr", {"n": tutorial.get("name"), "l": target_language, "s": tutorial.get("seat_setup", "")[:40]})
        cached = self._cache_get(cache_key)
        if cached:
            return {**cached, "cached": True}

        # Use CHAT_MODEL for structured JSON translation preserving exact gym terminology & schema
        client = self._client()
        prompt = (
            f"Translate this gym machine tutorial JSON into {lang_cfg['label']}. {lang_cfg['instruction']} "
            "Preserve exact JSON keys, keep muscle IDs in English snake_case, and keep video_search_query in English.\n"
            f"SOURCE JSON:\n{json.dumps(tutorial, ensure_ascii=False)}"
        )
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=CHAT_MODEL,
                messages=[{"role": "user", "content": prompt}],
                response_format={"type": "json_object"},
                reasoning_effort="none",
                temperature=0.2,
                max_tokens=850,
            )
        )
        tr = extract_json_object(resp.choices[0].message.content or "{}")
        merged = {
            "name": str(tr.get("name") or tutorial.get("name") or ""),
            "category": str(tr.get("category") or tutorial.get("category") or ""),
            "primary_muscles": tutorial.get("primary_muscles") or [],
            "secondary_muscles": tutorial.get("secondary_muscles") or [],
            "seat_setup": str(tr.get("seat_setup") or tutorial.get("seat_setup") or ""),
            "starting_position": str(tr.get("starting_position") or tutorial.get("starting_position") or ""),
            "execution_steps": tr.get("execution_steps") if isinstance(tr.get("execution_steps"), list) else (tutorial.get("execution_steps") or []),
            "breathing": str(tr.get("breathing") or tutorial.get("breathing") or ""),
            "common_mistakes": tr.get("common_mistakes") if isinstance(tr.get("common_mistakes"), list) else (tutorial.get("common_mistakes") or []),
            "safety_notes": str(tr.get("safety_notes") or tutorial.get("safety_notes") or ""),
            "video_search_query": tutorial.get("video_search_query") or "",
            "possible_exercises": tr.get("possible_exercises") if isinstance(tr.get("possible_exercises"), list) and tr.get("possible_exercises") else (tutorial.get("possible_exercises") or []),
        }
        out = {"tutorial": merged, "language": target_language, "model": CHAT_MODEL}
        self._cache_set(cache_key, out, "tutorial_translate")
        return {**out, "cached": False}

    # --- Existing Diary AI Methods (now routed through this single service!) ---

    def caption_snap(self, img_bytes: bytes, mime: str = "image/jpeg", language: str = "en-IN") -> dict[str, Any]:
        lang_cfg = LANGUAGE_CONFIG.get(language, LANGUAGE_CONFIG["en-IN"])
        encoded = base64.b64encode(img_bytes).decode("utf-8")
        safe_mime = mime if mime.startswith("image/") else "image/jpeg"
        client = self._client()
        resp = self._call(
            lambda: client.chat.completions_v2(
                model=VISION_MODEL,
                messages=[
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": f"Write one short, punchy gym check-in caption (max 10 words, no hashtags, no quotes) for this photo. {lang_cfg['instruction']}"},
                            {"type": "image_url", "image_url": {"url": f"data:{safe_mime};base64,{encoded}"}},
                        ],
                    }
                ],
                temperature=0.7,
                max_tokens=60,
            )
        )
        return {"caption": (resp.choices[0].message.content or "").strip().strip('"').strip("'")[:120], "model": VISION_MODEL}

    def chat_text(self, messages: list[dict[str, str]], *, model: str = CONV_MODEL, temperature: float = 0.6, max_tokens: int = 350, use_cache: bool = False, cache_prefix: str = "chat") -> dict[str, Any]:
        if use_cache:
            key = _make_cache_key(cache_prefix, {"m": model, "msgs": messages})
            cached = self._cache_get(key)
            if cached:
                return {**cached, "cached": True}
        client = self._client()
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if model == CHAT_MODEL:
            kwargs["reasoning_effort"] = "none"
        resp = self._call(lambda: client.chat.completions_v2(**kwargs))
        out = {"text": (resp.choices[0].message.content or "").strip(), "model": model}
        if use_cache:
            self._cache_set(key, out, cache_prefix)
        return {**out, "cached": False}
