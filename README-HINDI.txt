NIHAL AI — UPDATED PROJECT

Is ZIP mein kya kaam karta hai:
- Mobile aur desktop responsive AI chat interface
- Server-side Gemini API chat (API key browser mein expose nahi hoti)
- PDF attach karke sawal poochhna
- Browser voice input (supported browsers par)
- Browser ke local storage mein chat history
- PWA install support
- Render deployment config (render.yaml) aur /api/health health-check

IMPORTANT: Ye abhi working starter/MVP hai, complete commercial app nahi. Login/signup, cloud chat sync, real image generation, paid subscriptions/payment verification, admin panel aur per-user quotas abhi implement nahi hain.

RENDER PAR DEPLOY:
1. Project files GitHub repository ke root mein honi chahiye (package.json root mein).
2. Render mein New + > Blueprint se repository connect karke render.yaml use karo; ya Web Service mein Runtime Node, Build Command `npm install`, Start Command `npm start` set karo.
3. Environment Variables mein GEMINI_API_KEY add karo (Google AI Studio wali private key). Is key ko public code, screenshot ya chat mein mat bhejna.
4. Health check path `/api/health` rakho.
5. Deploy ke baad `https://YOUR-SITE.onrender.com/api/health` kholne par JSON mein `ok: true` aana chahiye. `configured: false` ka matlab server par Gemini key add nahi hui.

Node.js 20 ya newer required.
