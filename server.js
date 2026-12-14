const express = require("express");
const path = require("path");

const app = express();
app.use(express.json({ limit: "12mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, configured: Boolean(process.env.GEMINI_API_KEY) });
});

app.post("/api/chat", async (req, res) => {
  try {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(503).json({ error: "Server par Gemini API key configure nahi hai." });

    const { messages = [], prompt = "", attachments = [] } = req.body || {};
    const contents = messages.slice(-8).map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.text || "").slice(0, 4000) }]
    }));

    const currentParts = [{ text: String(prompt).slice(0, 12000) }];
    for (const file of attachments.slice(0, 3)) {
      if (!file || typeof file.data !== "string" || typeof file.mimeType !== "string") continue;
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "audio/webm", "audio/mp4", "audio/wav", "audio/mpeg", "audio/ogg"];
      if (!allowed.includes(file.mimeType)) continue;
      if (file.data.length > 8_500_000) return res.status(413).json({ error: "File bahut badi hai. 6 MB se chhoti file upload karein." });
      currentParts.push({ inlineData: { mimeType: file.mimeType, data: file.data } });
    }
    if (prompt || currentParts.length > 1) contents.push({ role: "user", parts: currentParts });
    if (!contents.length) return res.status(400).json({ error: "Message khaali hai." });

    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=" + encodeURIComponent(key), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents,
        generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
      })
    });
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json({ error: data.error?.message || "Gemini request failed." });
    const answer = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "Koi response nahi mila.";
    res.json({ reply: answer });
  } catch (error) {
    res.status(500).json({ error: "Server error: " + error.message });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log("Nihal AI running on " + port));
