const express = require("express");
const path = require("path");

const app = express();
app.use(express.json({ limit: "18mb" }));
app.use(express.static(path.join(__dirname, "public")));

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const API_KEY = () => process.env.GEMINI_API_KEY;

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, configured: Boolean(API_KEY()), imageModel: process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image" });
});

async function geminiRequest(model, body) {
  const response = await fetch(GEMINI_URL + model + ":generateContent?key=" + encodeURIComponent(API_KEY()), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000)
  });
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.error?.message || "Gemini request failed.");
    err.status = response.status;
    throw err;
  }
  return data;
}

app.post("/api/chat", async (req, res) => {
  try {
    if (!API_KEY()) return res.status(503).json({ error: "Server par Gemini API key configure nahi hai." });
    const { messages = [], prompt = "", attachments = [], search = false } = req.body || {};
    const contents = messages.slice(-8).map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.text || "").slice(0, 4000) }]
    }));
    const currentParts = [{ text: String(prompt).slice(0, 12000) }];
    for (const file of attachments.slice(0, 3)) {
      if (!file || typeof file.data !== "string" || typeof file.mimeType !== "string") continue;
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
      if (!allowed.includes(file.mimeType)) continue;
      if (file.data.length > 8_500_000) return res.status(413).json({ error: "Image bahut badi hai. 6 MB se chhoti file upload karein." });
      currentParts.push({ inlineData: { mimeType: file.mimeType, data: file.data } });
    }
    if (prompt || currentParts.length > 1) contents.push({ role: "user", parts: currentParts });
    if (!contents.length) return res.status(400).json({ error: "Message khaali hai." });
    const body = { contents, generationConfig: { temperature: 0.7, maxOutputTokens: 2048 } };
    if (search) body.tools = [{ googleSearch: {} }];
    const data = await geminiRequest("gemini-3.8-flash", body);
    const candidate = data.candidates?.[0];
    const answer = candidate?.content?.parts?.map(p => p.text || "").join("") || "Koi response nahi mila.";
    const grounding = candidate?.groundingMetadata;
    const sources = (grounding?.groundingChunks || []).map(x => x.web).filter(x => x?.uri).map(x => ({ title: x.title || x.uri, url: x.uri })).slice(0, 8);
    res.json({ reply: answer, sources, searchQueries: grounding?.webSearchQueries || [] });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || "Server error." });
  }
});

app.post("/api/image", async (req, res) => {
  try {
    if (!API_KEY()) return res.status(503).json({ error: "Server par Gemini API key configure nahi hai." });
    const { prompt = "", attachments = [] } = req.body || {};
    if (!String(prompt).trim()) return res.status(400).json({ error: "Image ka description likho." });

    const model = process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image";
    const input = [{ type: "text", text: String(prompt).slice(0, 5000) }];

    for (const file of attachments.slice(0, 1)) {
      if (!file || typeof file.data !== "string" || !["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)) continue;
      if (file.data.length > 8_500_000) return res.status(413).json({ error: "Image 6 MB se chhoti honi chahiye." });
      input.push({ type: "image", mime_type: file.mimeType, data: file.data });
    }

    // Gemini's current Nano Banana image models use the Interactions API.
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": API_KEY()
      },
      body: JSON.stringify({
        model,
        input,
        response_format: {
          type: "image",
          mime_type: "image/png",
          aspect_ratio: "1:1",
          image_size: "1K"
        }
      }),
      signal: AbortSignal.timeout(180000)
    });

    const data = await response.json();
    if (!response.ok) {
      const err = new Error(data.error?.message || data.message || "Gemini image request failed.");
      err.status = response.status;
      throw err;
    }

    const generated = data.output_image || null;
    if (!generated?.data) {
      const message = data.error?.message || data.message || "Gemini ne image return nahi ki. API model access, billing ya quota check karein.";
      return res.status(502).json({ error: message });
    }

    res.json({
      reply: "Image ready hai!",
      image: generated.data,
      mimeType: generated.mime_type || "image/png"
    });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || "Image generation failed." });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log("Nihal AI running on " + port));
