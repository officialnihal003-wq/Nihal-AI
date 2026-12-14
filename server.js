const express = require("express");
const path = require("path");

const app = express();
app.use(express.json({ limit: "18mb" }));
app.use(express.static(path.join(__dirname, "public")));

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const API_KEY = () => process.env.GEMINI_API_KEY;

const CLOUDFLARE_ACCOUNT_ID = () => process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = () => process.env.CLOUDFLARE_API_TOKEN;

const CLOUDFLARE_CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

function isGeminiQuotaError(error) {
  return error?.status === 429 || /quota|resource_exhausted|rate.?limit|daily limit/i.test(error?.message || "");
}

async function cloudflareChat(messages) {
  if (!CLOUDFLARE_ACCOUNT_ID() || !CLOUDFLARE_API_TOKEN()) {
    throw new Error("Cloudflare AI fallback configure nahi hai.");
  }
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(CLOUDFLARE_ACCOUNT_ID()) + "/ai/run/" + CLOUDFLARE_CHAT_MODEL;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + CLOUDFLARE_API_TOKEN(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ messages }),
    signal: AbortSignal.timeout(120000)
  });
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const error = new Error(data.errors?.map(item => item.message).join("; ") || data.result?.error || "Cloudflare AI fallback request failed.");
    error.status = response.status || 502;
    throw error;
  }
  const answer = data.result?.response || data.result?.choices?.[0]?.message?.content ||
    data.result?.output || "";
  if (!String(answer).trim()) throw new Error("Cloudflare AI ne khaali response diya.");
  return String(answer).trim();
}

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

async function understandImagePrompt(userPrompt, hasReferenceImage) {
  const instruction = [
    "You are an expert visual art director who converts a user's request into one precise image-generation prompt.",
    "Understand the user's language, including Hindi and Hinglish. Return only the final image prompt in clear English.",
    "Preserve every requested subject, object, brand/logo, and exact text. Never omit, rename, translate, misspell, or invent requested text.",
    "Treat quoted phrases and phrases introduced as 'text', 'name', 'likhna', or 'naam' as exact text that must appear visibly in the image.",
    "Describe a clear composition and hierarchy: main subject, supporting elements, placement, background, lighting, and visual style.",
    "Create a premium, professionally art-directed result with a strong focal point, deliberate visual hierarchy, polished composition, rich but controlled colour grading, crisp detail, realistic materials and lighting, and refined depth.",
    "Choose the best professional visual treatment for the user's actual purpose (for example gaming thumbnail, channel logo, poster, portrait, product image, or wallpaper); do not force every request into the same generic style.",
    "For gaming thumbnails and creator branding, use bold readable typography, dramatic cinematic lighting, layered depth, sharp subject separation, high contrast, tasteful glow and particles only when they support the brief.",
    "Make the image look finished and production-quality, not like a rough collage, random collection of clip-art, plain text graphic, or low-detail AI draft.",
    "Keep the requested number of subjects and objects exact. Give each requested element a clear position and visual role; never substitute a written word for the actual requested character or logo.",
    "Do not add unrelated words, extra characters, random logos, watermarks, signatures, or decorative objects the user did not request.",
    "If the user requests a specific game character or logo, depict that requested subject/logo clearly rather than replacing it with generic text or unrelated imagery.",
    "If a reference image is attached, use it as visual guidance and preserve the requested subject; do not describe the attachment as a new unrelated subject.",
    "Never ask the user follow-up questions. If any detail is missing (character pose, colour palette, background, typography, composition, lighting, effects, or aspect ratio), choose the strongest professional option yourself based on the requested purpose and complete the design in one pass.",
    "For gaming mascot logos, create an actual illustrated game-inspired mascot/character as the main visual, with the exact requested channel name as prominent custom typography. Do not return a design that is only words or plain text. Use a bold emblem composition, polished 3D/illustrated finish, controlled dramatic lighting, and a clean professional background unless the user requests otherwise.",
    "For requests like 'X jaisa', treat the named creator/channel as style inspiration only; do not copy an existing logo exactly. Make an original design with similar professional energy and visual quality.",
    "Be concise but specific. Return the finished image prompt only; never ask questions, give options, or include explanations or headings."
  ].join(" ");
  try {
    const data = await geminiRequest("gemini-3.8-flash", {
      contents: [{ role: "user", parts: [{ text: instruction + "\\n\\nUser's image request: " + String(userPrompt).slice(0, 5000) + (hasReferenceImage ? "\\nA reference image is attached; use it as visual guidance." : "") }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 700 }
    });
    const refined = data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("").trim();
    return refined || String(userPrompt).slice(0, 5000);
  } catch (error) {
    console.error("Gemini image prompt understanding unavailable; trying Cloudflare AI:", error.message || "unknown");
    try {
      return await cloudflareChat([
        { role: "system", content: instruction + " Never ask the user any follow-up questions. Fill in missing creative details yourself and return one complete image-generation prompt only." },
        { role: "user", content: "User's image request: " + String(userPrompt).slice(0, 5000) + (hasReferenceImage ? "\\nA reference image is attached; use it as visual guidance." : "") }
      ]);
    } catch (cloudflareError) {
      console.error("Cloudflare image prompt understanding failed:", cloudflareError.message || "unknown");
      return String(userPrompt).slice(0, 5000);
    }
  }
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
    let data;
    try {
      data = await geminiRequest("gemini-3.8-flash", body);
    } catch (geminiError) {
      if (!isGeminiQuotaError(geminiError) || attachments.length) throw geminiError;
      console.warn("Gemini quota reached; switching chat to Cloudflare Workers AI.");
      const fallbackMessages = [
        { role: "system", content: "You are Nihal AI, a helpful multilingual assistant. Reply naturally in the user's language, including Hindi/Hinglish when appropriate. Be accurate, clear, and honest. If the user asks for live/current information and web search is unavailable, clearly say you cannot verify live information right now." },
        ...contents.map(item => ({
          role: item.role === "model" ? "assistant" : "user",
          content: item.parts.map(part => part.text || "").join("\\n")
        }))
      ];
      const fallbackReply = await cloudflareChat(fallbackMessages);
      return res.json({ reply: fallbackReply, sources: [], searchQueries: [], provider: "cloudflare-fallback", notice: "Gemini free quota reached; answered using backup AI." });
    }
    const candidate = data.candidates?.[0];
    const answer = candidate?.content?.parts?.map(p => p.text || "").join("") || "Koi response nahi mila.";
    const grounding = candidate?.groundingMetadata;
    const sources = (grounding?.groundingChunks || []).map(x => x.web).filter(x => x?.uri).map(x => ({ title: x.title || x.uri, url: x.uri })).slice(0, 8);
    res.json({ reply: answer, sources, searchQueries: grounding?.webSearchQueries || [], provider: "gemini" });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || "Server error." });
  }
});



function getYouTubeVideoId(input) {
  try {
    const url = new URL(input);
    if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(url.hostname)) return null;
    if (url.hostname.includes("youtu.be")) return url.pathname.split("/").filter(Boolean)[0] || null;
    if (url.pathname === "/watch") return url.searchParams.get("v");
    const parts = url.pathname.split("/").filter(Boolean);
    if (["shorts", "embed", "live"].includes(parts[0])) return parts[1] || null;
    return null;
  } catch { return null; }
}
function decodeYouTubeText(value) {
  return String(value || "").replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\s+/g, " ").trim();
}
async function getYouTubeTranscript(videoId) {
  const watch = await fetch("https://www.youtube.com/watch?v=" + encodeURIComponent(videoId), {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept-Language": "en-US,en;q=0.9,hi;q=0.8" },
    signal: AbortSignal.timeout(25000)
  });
  if (!watch.ok) throw new Error("YouTube video page access nahi ho paya. Video public hai ya nahi check karein.");
  const html = await watch.text();
  const titleMatch = html.match(/<meta\s+name="title"\s+content="([^"]*)"/i) || html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i);
  const descMatch = html.match(/<meta\s+property="og:description"\s+content="([^"]*)"/i);
  const captionsMatch = html.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*,\s*"audioTracks"/);
  if (!captionsMatch) throw new Error("Is video ke captions/transcript available nahi hain, ya YouTube ne access block kiya hai.");
  let tracks;
  try { tracks = JSON.parse(captionsMatch[1]); } catch { throw new Error("YouTube transcript data read nahi ho paya."); }
  if (!tracks.length) throw new Error("Is video mein captions available nahi hain.");
  const track = tracks.find(x => x.languageCode === "en") || tracks.find(x => /^hi/.test(x.languageCode || "")) || tracks[0];
  const captionUrl = new URL(track.baseUrl);
  captionUrl.searchParams.set("fmt", "srv3");
  const captionResponse = await fetch(captionUrl, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) });
  if (!captionResponse.ok) throw new Error("YouTube transcript download nahi ho paya.");
  const xml = await captionResponse.text();
  let lines = [...xml.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m => decodeYouTubeText(m[1])).filter(Boolean);
  if (!lines.length) lines = [...xml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(m => decodeYouTubeText(m[1])).filter(Boolean);
  if (!lines.length) throw new Error("Transcript empty hai ya captions supported format mein nahi mile.");
  return { title: decodeYouTubeText(titleMatch?.[1] || ""), description: decodeYouTubeText(descMatch?.[1] || ""), language: track.languageCode || "unknown", transcript: lines.join("\n") };
}

app.post("/api/youtube", async (req, res) => {
  try {
    if (!API_KEY()) return res.status(503).json({ error: "Server par Gemini API key configure nahi hai." });
    const url = String(req.body?.url || "").trim();
    const videoId = getYouTubeVideoId(url);
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) return res.status(400).json({ error: "Valid YouTube video link paste karein." });
    const video = await getYouTubeTranscript(videoId);
    const transcript = video.transcript.slice(0, 48000);
    const wasTruncated = video.transcript.length > transcript.length;
    const prompt = [
      "You are a precise YouTube video research assistant. Analyze only the supplied video metadata and caption transcript. Do not invent details or claim to have watched visuals.",
      "Write the answer in the same language as the transcript, or clear Hindi/Hinglish if the transcript is mixed.",
      "Provide: (1) video overview, (2) detailed section-by-section explanation, (3) key points and facts, (4) names/tools/examples mentioned, (5) practical takeaways, (6) a clean structured script reconstructed from the transcript while preserving the speaker's meaning, (7) a short summary, and (8) any unclear/missing parts.",
      "Clearly say that the script is reconstructed from available captions, not guaranteed to be a perfect word-for-word official transcript. Do not infer visuals from captions.",
      "Video title: " + (video.title || "Not available"),
      "Video description: " + (video.description || "Not available"),
      "Caption language: " + video.language,
      "Transcript truncated for processing: " + (wasTruncated ? "yes" : "no"),
      "Transcript:\n" + transcript
    ].join("\n\n");
    let reply;
    try {
      const data = await geminiRequest("gemini-3.8-flash", {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.25, maxOutputTokens: 5000 }
      });
      reply = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
    } catch (geminiError) {
      if (!isGeminiQuotaError(geminiError)) throw geminiError;
      console.warn("Gemini quota reached; switching YouTube analysis to Cloudflare Workers AI.");
      reply = await cloudflareChat([
        { role: "system", content: "You are a precise YouTube video research assistant. Analyze only supplied video metadata and caption transcript. Do not invent details or claim to have watched visuals. Reply in clear Hindi/Hinglish if transcript is mixed. Include overview, detailed explanation, key points, practical takeaways, reconstructed script, summary, and limitations." },
        { role: "user", content: prompt }
      ]);
    }
    if (!reply) throw new Error("Video analysis ka response nahi mila.");
    res.json({ reply, title: video.title, transcript, language: video.language, truncated: wasTruncated, videoUrl: url, provider: "cloudflare-fallback" });
  } catch (error) {
    console.error("YouTube analysis failed:", error.message || "unknown");
    res.status(error.status || 502).json({ error: error.message || "YouTube video analyze nahi ho paya." });
  }
});

app.post("/api/image", async (req, res) => {
  try {
    if (!API_KEY() && !(CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN())) return res.status(503).json({ error: "Image generation ke liye Cloudflare AI ya Gemini credentials configure nahi hain." });
    const { prompt = "", attachments = [] } = req.body || {};
    if (!String(prompt).trim()) return res.status(400).json({ error: "Image ka description likho." });

    const rawPrompt = String(prompt).slice(0, 5000);
    const hasReferenceImage = Array.isArray(attachments) && attachments.some(file =>
      file && typeof file.data === "string" &&
      ["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)
    );
    // Automatically art-direct the request in one pass. Missing creative details are chosen
    // by the AI; the user is never interrupted with avoidable clarification questions.
    let textPrompt = await understandImagePrompt(rawPrompt, hasReferenceImage);

    // Prefer Cloudflare Workers AI for image generation when its credentials are configured.
    // This keeps image generation independent from Gemini's separate image quota.
    if (CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()) {
      try {
        const cfResponse = await fetch(
          "https://api.cloudflare.com/client/v4/accounts/" +
            encodeURIComponent(CLOUDFLARE_ACCOUNT_ID()) +
            "/ai/run/@cf/black-forest-labs/flux-1-schnell",
          {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + CLOUDFLARE_API_TOKEN(),
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ prompt: textPrompt }),
            signal: AbortSignal.timeout(180000)
          }
        );
        const cfData = await cfResponse.json();
        if (!cfResponse.ok || cfData.success === false) {
          const cfError = new Error(
            cfData.errors?.map(item => item.message).join("; ") ||
            cfData.error || "Cloudflare image generation failed."
          );
          cfError.status = cfResponse.status;
          throw cfError;
        }
        const imageData = cfData.result?.image;
        if (!imageData) throw new Error("Cloudflare ne image return nahi ki.");
        return res.json({ reply: "Image ready hai!", image: imageData, mimeType: "image/jpeg" });
      } catch (cfError) {
        console.error("Cloudflare image generation failed:", JSON.stringify({
          status: cfError.status || null,
          error: cfError.message || "unknown"
        }));
        // Keep the existing Gemini path as a fallback if Cloudflare is temporarily unavailable.
      }
    }

    if (!API_KEY()) return res.status(502).json({ error: "Cloudflare image service abhi image nahi bana paaya. Gemini backup key available nahi hai; thodi der baad dobara try karein." });

    const files = attachments.slice(0, 1).filter(file =>
      file && typeof file.data === "string" &&
      ["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)
    );
    if (files[0]?.data.length > 8_500_000) {
      return res.status(413).json({ error: "Image 6 MB se chhoti honi chahiye." });
    }

    const input = [{ type: "text", text: textPrompt }];
    if (files[0]) input.push({ type: "image", mime_type: files[0].mimeType, data: files[0].data });

    let lastError;
    // Retry the fast image model once for temporary provider overload.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY() },
          body: JSON.stringify({
            model: "gemini-3.1-flash-image",
            input,
            response_format: { type: "image", mime_type: "image/png", aspect_ratio: "1:1", image_size: "1K" }
          }),
          signal: AbortSignal.timeout(180000)
        });
        const data = await response.json();
        if (!response.ok) {
          const error = new Error(data.error?.message || data.message || "Gemini image request failed.");
          error.status = response.status;
          throw error;
        }
        const generated = data.output_image ||
          data.steps?.flatMap(step => step.content || []).find(part => part.type === "image" && part.data);
        if (generated?.data) {
          return res.json({ reply: "Image ready hai!", image: generated.data, mimeType: generated.mime_type || "image/png" });
        }
        throw new Error("Gemini ne image return nahi ki.");
      } catch (error) {
        lastError = error;
        if (![429, 500, 502, 503, 504].includes(error.status) || attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
    }

    // Backup image model/API path if Nano Banana 2 is temporarily overloaded.
    try {
      const parts = [{ text: textPrompt }];
      if (files[0]) parts.push({ inlineData: { mimeType: files[0].mimeType, data: files[0].data } });
      const backup = await geminiRequest("gemini-3-pro-image", {
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio: "1:1", imageSize: "1K" }
        }
      });
      const imagePart = backup.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data);
      if (imagePart?.inlineData?.data) {
        return res.json({ reply: "Image ready hai!", image: imagePart.inlineData.data, mimeType: imagePart.inlineData.mimeType || "image/png" });
      }
      throw new Error("Backup model ne image return nahi ki.");
    } catch (backupError) {
      console.error("Image generation failed:", JSON.stringify({
        primaryStatus: lastError?.status || null,
        primaryError: lastError?.message || "unknown",
        backupStatus: backupError.status || null,
        backupError: backupError.message || "unknown"
      }));
      const status = backupError.status || lastError?.status || 502;
      const combinedError = String(lastError?.message || "") + " " + String(backupError.message || "");
      const isQuotaZero = /quota|limit:\\s*0|free.?tier/i.test(combinedError);
      const message = isQuotaZero
        ? "Google ke free image models ka quota abhi 0 hai. Free image generation ke liye Cloudflare setup pending hai."
        : [429, 500, 502, 503, 504].includes(status)
          ? "Image provider abhi busy hai ya free limit reach ho gayi hai. Thodi der baad try karein."
          : backupError.message || lastError?.message || "Image generation failed.";
      return res.status(status).json({ error: message });
    }
  } catch (error) {
    console.error("Image route error:", error.message);
    res.status(error.status || 500).json({ error: error.message || "Image generation failed." });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log("Nihal AI running on " + port));
