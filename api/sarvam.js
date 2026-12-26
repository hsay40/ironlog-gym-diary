// Vercel Edge Function: Centralized Sarvam AI Proxy (zero npm dependencies).
// Uses SARVAM_API_KEY from Vercel Environment Variables (or optional x-sarvam-key header).

export const config = {
  runtime: "edge",
};

const BASE_URL = "https://api.sarvam.ai";

function jsonResp(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export default async function handler(req) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return jsonResp(405, { error: "Method not allowed" });
  }

  const apiKey = (req.headers.get("x-sarvam-key") || process.env.SARVAM_API_KEY || "").trim();
  if (!apiKey) {
    return jsonResp(400, {
      error: "No Sarvam API key configured. Set SARVAM_API_KEY in Vercel Environment Variables or in AI Settings.",
    });
  }

  const contentType = req.headers.get("content-type") || "";
  try {
    // Multipart audio upload -> Sarvam STT (saaras:v4)
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const audio = form.get("audio") || form.get("file");
      if (!audio) return jsonResp(400, { error: "No audio file provided." });

      const outForm = new FormData();
      outForm.append("file", audio, audio.name || "recording.webm");
      outForm.append("model", "saaras:v4");
      outForm.append("mode", "codemix");

      const upstream = await fetch(`${BASE_URL}/speech-to-text`, {
        method: "POST",
        headers: { "api-subscription-key": apiKey },
        body: outForm,
      });
      const data = await upstream.json();
      if (!upstream.ok) return jsonResp(upstream.status, { error: data.message || data.detail || "STT failed" });
      return jsonResp(200, { transcript: (data.transcript || "").trim(), language_code: data.language_code || null });
    }

    const body = await req.json();
    const action = body.action;

    if (action === "chat") {
      const upstream = await fetch(`${BASE_URL}/v2/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
        body: JSON.stringify(body.payload),
      });
      const data = await upstream.json();
      if (!upstream.ok) return jsonResp(upstream.status, { error: data.message || data.detail || "Chat request failed" });
      const text = (data.choices?.[0]?.message?.content || "").trim();
      return jsonResp(200, { text, raw: data });
    }

    if (action === "tts") {
      const upstream = await fetch(`${BASE_URL}/text-to-speech`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
        body: JSON.stringify({
          text: body.text,
          target_language_code: body.target_language_code || "en-IN",
          speaker: body.speaker || "ashwin_en_sports_energetic",
          model: "bulbul:v4-flash",
          output_audio_codec: "mp3",
        }),
      });
      const data = await upstream.json();
      if (!upstream.ok) return jsonResp(upstream.status, { error: data.message || data.detail || "TTS failed" });
      return jsonResp(200, { audio: data.audios?.[0] || "", mime: "audio/mpeg" });
    }

    if (action === "translate") {
      const upstream = await fetch(`${BASE_URL}/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
        body: JSON.stringify({
          input: body.input,
          source_language_code: "auto",
          target_language_code: body.target_language_code || "hi-IN",
          mode: body.mode || undefined,
          output_script: body.output_script || undefined,
          model: "mayura:v1",
        }),
      });
      const data = await upstream.json();
      if (!upstream.ok) return jsonResp(upstream.status, { error: data.message || data.detail || "Translate failed" });
      return jsonResp(200, { translated_text: data.translated_text || "" });
    }

    return jsonResp(400, { error: "Unknown Sarvam action" });
  } catch (err) {
    return jsonResp(502, { error: err?.message || "Sarvam upstream error" });
  }
}
