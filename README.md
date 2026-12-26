# IronLog — Vercel Deployment

Single-user, local-first gym training diary configured for **Vercel** (zero npm dependencies).

## Folder Structure
- `index.html`, `styles.css`, `app.js`, `local_adapter.js` — static frontend (uses `localStorage` + IndexedDB on-device)
- `api/sarvam.js` — Vercel Edge Function proxying Sarvam AI (STT, Chat, Translate, TTS, Vision)
- `vercel.json` — clean URLs & security headers
- `package.json` — ESM metadata (zero dependencies to install)

## Deploy to Vercel
1. Push this folder to a new GitHub repository (or import directly with Vercel CLI: `vercel`).
2. In **Vercel Dashboard → Project → Settings → Environment Variables**, add:
   - **Key:** `SARVAM_API_KEY`
   - **Value:** your Sarvam API key
   - Select **Production** (and Preview/Development if desired).
3. Deploy (Framework Preset: **Other**, Build Command: *empty*, Output Directory: `.`).
