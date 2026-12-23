const express = require("express");
const path = require("path");
const sharp = require("sharp");
const { registerConnectorRoutes, connectorFunctionDeclarations, runConnectorTool } = require("./connectors");

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Basic browser security headers. Keep camera and microphone available to the app.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()");
  next();
});

// Per-IP limits protect paid/quota-limited AI endpoints from accidental or abusive bursts.
const apiRateBuckets = new Map();
function limitApiRequests({ windowMs, max, message }) {
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let bucket = apiRateBuckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      apiRateBuckets.set(key, bucket);
    }
    bucket.count += 1;
    if (apiRateBuckets.size > 10000) {
      for (const [ip, item] of apiRateBuckets) {
        if (now >= item.resetAt) apiRateBuckets.delete(ip);
      }
    }
    if (bucket.count > max) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ error: message });
    }
    next();
  };
}

app.use(express.json({ limit: "18mb" }));
// Allow the Android Capacitor WebView and Telegram Mini App to call the canonical API host.
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, "public")));

// Monetag Telegram Mini App server-to-server postback.
// Monetag calls this endpoint only after it confirms an ad event.
app.get("/api/monetag-postback", async (req, res) => {
  // Diagnostic logging: deliberately exclude the secret and Telegram user ID.
  const diagnostic = {
    queryKeys: Object.keys(req.query || {}).filter(key => key !== "secret").sort(),
    zoneId: String(req.query.zone_id || "").slice(0, 24),
    subZoneId: String(req.query.sub_zone_id || "").slice(0, 24),
    eventType: String(req.query.event_type || "").slice(0, 24),
    rewardType: String(req.query.reward_event_type || "").slice(0, 24),
    estimatedPrice: String(req.query.estimated_price || "").slice(0, 32),
    ymidPresent: Boolean(req.query.ymid),
    ymidLength: String(req.query.ymid || "").length,
    requestVar: String(req.query.request_var || "").slice(0, 80),
    secretPresent: Boolean(req.query.secret)
  };
  console.info("[Monetag postback] Request received", JSON.stringify(diagnostic));
  try {
    const crypto = require("crypto");
    const expected = String(process.env.MONETAG_POSTBACK_SECRET || "");
    const supplied = String(req.query.secret || "");
    if (!expected || !supplied) return res.status(401).send("Unauthorized");
    const a = Buffer.from(expected);
    const b = Buffer.from(supplied);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).send("Unauthorized");
    }

    const eventType = String(req.query.event_type || "");
    const rewardType = String(req.query.reward_event_type || "");
    const zoneId = String(req.query.zone_id || "");
    const subZoneId = String(req.query.sub_zone_id || "");
    const ymid = String(req.query.ymid || "").slice(0, 160);
    const telegramId = String(req.query.telegram_id || "").slice(0, 32);
    const requestVar = String(req.query.request_var || "").slice(0, 120);
    const priceText = String(req.query.estimated_price || "0");
    const estimatedPrice = Number(priceText);

    if (!["impression", "click"].includes(eventType) ||
        !["valued", "non_valued"].includes(rewardType) ||
        zoneId !== "12503979" || subZoneId !== "12503981" ||
        !ymid || !/^[A-Za-z0-9._-]+$/.test(ymid) ||
        (telegramId && !/^\d+$/.test(telegramId)) ||
        !Number.isFinite(estimatedPrice) || estimatedPrice < 0 || estimatedPrice > 1000) {
      return res.status(400).send("Invalid postback");
    }
    if (rewardType === "non_valued" && estimatedPrice !== 0) {
      return res.status(400).send("Invalid unpaid event price");
    }

    const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
    const serviceKey = (process.env.supabase_service_role_key || process.env.SUPABASE_SERVICE_ROLE_KEY);
    if (!supabaseUrl || !serviceKey) {
      console.error("[Monetag postback] Supabase storage is not configured.");
      return res.status(503).send("Storage unavailable");
    }

    // Impression and click for the same ad show are separate event records.
    // Monetag may retry deliveries, so check the stable key before inserting.
    const postbackKey = crypto.createHash("sha256")
      .update([ymid, eventType, subZoneId || zoneId].join("|"))
      .digest("hex");
    const lookup = new URLSearchParams({
      select: "event_type",
      "metadata->>postback_key": "eq." + postbackKey,
      limit: "1"
    });
    const existingResponse = await fetch(supabaseUrl + "/rest/v1/analytics_events?" + lookup.toString(), {
      headers: { apikey: serviceKey, "User-Agent": "NihalAI-Backend/1.0" },
      signal: AbortSignal.timeout(10000)
    });
    if (!existingResponse.ok) {
      const detail = await existingResponse.text().catch(() => "");
      throw new Error("Postback duplicate check failed (HTTP " + existingResponse.status + "): " + detail.slice(0, 180));
    }
    const existing = await existingResponse.json();
    if (Array.isArray(existing) && existing.length) return res.status(200).send("OK");

    const valued = rewardType === "valued";
    const row = {
      event_type: valued ? "ad_paid" : (eventType === "impression" ? "ad_impression" : "ad_click"),
      visitor_id: telegramId || ("monetag:" + ymid),
      platform: "telegram",
      created_at: new Date().toISOString(),
      metadata: {
        provider: "monetag",
        postback_key: postbackKey,
        ymid,
        telegram_id: telegramId || null,
        zone_id: zoneId,
        sub_zone_id: subZoneId || null,
        event_type: eventType,
        reward_event_type: rewardType,
        estimated_price: estimatedPrice,
        valueMicros: Math.round(estimatedPrice * 1000000),
        currencyCode: "USD",
        request_var: requestVar || null
      }
    };
    const insertResponse = await fetch(supabaseUrl + "/rest/v1/analytics_events", {
      method: "POST",
      headers: {
        apikey: serviceKey,
        "User-Agent": "NihalAI-Backend/1.0",
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(12000)
    });
    if (!insertResponse.ok) {
      const detail = await insertResponse.text().catch(() => "");
      throw new Error("Postback storage failed (HTTP " + insertResponse.status + "): " + detail.slice(0, 180));
    }

    console.info("[Monetag postback] Stored", JSON.stringify({
      eventType, rewardType, zoneId, subZoneId, valued, estimatedPrice
    }));
    return res.status(200).send("OK");
  } catch (error) {
    console.error("[Monetag postback] Failed:", String(error.message || error).slice(0, 220));
    return res.status(503).send("Temporary processing error");
  }
});


// Minimal AdMob diagnostics: event names and short SDK errors only; no user data.
app.post("/api/admob-diagnostic", (req, res) => {
  const event = String(req.body?.event || "unknown").slice(0, 80);
  const detail = String(req.body?.detail || "").slice(0, 500);
  const platform = String(req.body?.platform || "unknown").slice(0, 30);
  console.info("[AdMob diagnostic]", JSON.stringify({ event, detail, platform }));
  res.json({ ok: true });
});

// Telegram bot /start reply with a direct APK download button.
const telegramBotToken = String(process.env.TELEGRAM_BOT_TOKEN || "");
const telegramWebhookSecret = telegramBotToken
  ? require("crypto").createHash("sha256").update("NihalAI Telegram webhook|" + telegramBotToken).digest("hex")
  : "";
// Telegram group registry and owner-controlled one-time promotion sequence.
// Groups are registered when the bot receives a message in them. Registry and active
// sequence are process-local; a server restart clears them.
const telegramPromoGroups = new Map();
let telegramPromoRun = null;

app.post("/api/telegram/bot-webhook", async (req, res) => {
  if (!telegramBotToken || !telegramWebhookSecret ||
      req.get("X-Telegram-Bot-Api-Secret-Token") !== telegramWebhookSecret) {
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  try {
    const message = req.body?.message;
    const membership = req.body?.my_chat_member;
    const chat = message?.chat || membership?.chat;
    const chatId = chat?.id;
    const text = String(message?.text || "").trim();
    if (!chatId) return;

    if (["group", "supergroup"].includes(chat?.type)) {
      telegramPromoGroups.set(String(chatId), { chatId, title: String(chat.title || "Telegram group").slice(0, 100) });
    }

    // Telegram sends my_chat_member when a group adds/removes the bot.
    // Welcome once when the bot is newly added; do not start an endless promo loop.
    if (membership) {
      const oldStatus = String(membership.old_chat_member?.status || "left");
      const newStatus = String(membership.new_chat_member?.status || "left");
      if (["group", "supergroup"].includes(chat.type) &&
          ["member", "administrator"].includes(newStatus) &&
          !["member", "administrator"].includes(oldStatus)) {
        const apiUrl = "https://api.telegram.org/bot" + telegramBotToken + "/sendMessage";
        const welcome = "🤖 Nihal AI — Your Personal AI Assistant\\n\\n📲 Official APK: https://nihal-ai-node.onrender.com/download.html\\n\\nGroup mein bot add karne ke liye shukriya!";
        const sent = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: welcome }),
          signal: AbortSignal.timeout(12000)
        });
        if (!sent.ok) console.warn("[Telegram bot] Group welcome failed:", sent.status);
      }
      return;
    }

    // Register groups on ordinary messages too, not only slash commands.
    if (!message || !text.startsWith("/")) return;

    const command = text.split(/\\s+/)[0].split("@")[0].toLowerCase();
    const senderId = message.from?.id;
    const PROMO_OWNER_USER_ID = 7644008711;
    const api = "https://api.telegram.org/bot" + telegramBotToken + "/";
    const sendMessage = async (targetChatId, body) => {
      const response = await fetch(api + "sendMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: targetChatId, text: body }),
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 180);
        console.warn("[Telegram promo] Send failed:", response.status, detail);
        return false;
      }
      return true;
    };

    // Owner-only controls. /promo start sends one 3-message sequence to every
    // group currently registered; each message is separated by 30 seconds.
    // /promo stop cancels any remaining messages. No endless repeat is scheduled.
    if (command === "/promo") {
      if (!senderId || message.sender_chat || Number(senderId) !== PROMO_OWNER_USER_ID) {
        if (["group", "supergroup"].includes(chat.type)) {
          await sendMessage(chatId, "Promo owner ID mismatch. Telegram detected your ID: " + String(senderId || "hidden") + ". Configured owner ID: " + PROMO_OWNER_USER_ID + ".");
        }
        console.warn("[Telegram promo] Unauthorized /promo sender:", senderId || "hidden", "sender_chat:", Boolean(message.sender_chat));
        return;
      }
      const action = String(text.split(/\\s+/)[1] || "start").toLowerCase();
      if (action === "stop") {
        if (telegramPromoRun) {
          clearTimeout(telegramPromoRun.timer);
          telegramPromoRun.stopped = true;
          telegramPromoRun = null;
        }
        await sendMessage(chatId, "🛑 Promotion sequence stopped.");
        return;
      }
      if (action !== "start") {
        await sendMessage(chatId, "Use /promo start or /promo stop.");
        return;
      }
      if (telegramPromoRun) {
        await sendMessage(chatId, "A promotion sequence is already running. Use /promo stop first.");
        return;
      }
      const groups = [...telegramPromoGroups.values()];
      if (!groups.length) {
        await sendMessage(chatId, "No groups registered yet. Add the bot to each group and let it receive a message there, then run /promo start again.");
        return;
      }
      const promotions = [
        "🤖 𝗡𝗶𝗵𝗮𝗹 𝗔𝗜 — 𝗬𝗼𝘂𝗿 𝗣𝗲𝗿𝘀𝗼𝗻𝗮𝗹 𝗔𝗜 𝗔𝘀𝘀𝗶𝘀𝘁𝗮𝗻𝘁\n\n📲 𝗗𝗼𝘄𝗻𝗹𝗼𝗮𝗱 𝗢𝗳𝗳𝗶𝗰𝗶𝗮𝗹 𝗔𝗣𝗞:\nhttps://nihal-ai-node.onrender.com/download.html",
        "𝟭𝟬𝟬𝟬𝟬+ 𝗺𝗲𝗺𝗯𝗲𝗿 𝟱𝟬𝟬𝟬+ 𝗼𝗻𝗹𝗶𝗻𝗲 𝗷𝗮𝗹𝗱𝗶 𝗷𝗮𝗸𝗮𝗿 𝗮𝗱𝗱 𝗵𝗼❗ 𝗽𝗿𝗼𝗺𝗼𝘁𝗶𝗼𝗻𝗮𝗹 𝗺𝗲𝘀𝘀𝗮𝗴𝗲\n\nhttps://t.me/+8ILA8PjrtJJlZWQ9\n\n𝗬𝗮𝗵𝗮 𝘀𝗶𝗿𝗳 𝘀𝘂𝗯𝟰𝘀𝘂𝗯 𝗵𝗼𝘁𝗮 𝗵. 𝗞𝗼𝗶 𝗯𝗵𝗶 𝘀𝗼𝗰𝗶𝗮𝗹 𝗺𝗲𝗱𝗶𝗮 𝗵𝗼...",
        "𝗜𝗻 𝘁𝗵𝗶𝘀 𝗰𝗵𝗮𝗻𝗻𝗲𝗹 𝗮𝗹𝗹 𝗹𝗶𝗻𝗸 𝘀𝗵𝗮𝗿𝗶𝗻𝗴 𝗴𝗿𝗼𝘂𝗽𝘀 𝗮𝗿𝗲 𝘁𝗵𝗲𝗿𝗲. 🖇️🔗\n\nhttps://t.me/Link_CollectionHub"
      ];
      const run = { stopped: false, timer: null, index: 0 };
      telegramPromoRun = run;
      await sendMessage(chatId, "✅ Promotion sequence started for " + groups.length + " registered group(s). One message will be sent every 30 seconds. Use /promo stop to cancel.");
      const sendNext = async () => {
        if (run.stopped || telegramPromoRun !== run) return;
        if (run.index >= promotions.length) {
          telegramPromoRun = null;
          return;
        }
        const promotion = promotions[run.index++];
        for (const group of groups) {
          if (run.stopped || telegramPromoRun !== run) return;
          await sendMessage(group.chatId, promotion);
        }
        if (run.index < promotions.length) {
          run.timer = setTimeout(sendNext, 30000);
        } else {
          // Repeat the complete 3-message sequence every 6 hours.
          // Each message remains separated by 30 seconds.
          run.index = 0;
          console.info("[Telegram promo] Sequence completed for " + groups.length + " group(s); next cycle in 6 hours.");
          run.timer = setTimeout(sendNext, 6 * 60 * 60 * 1000);
        }
      };
      await sendNext();
      return;
    }

    if (command !== "/start") return;
    const crypto = require("crypto");
    const userId = message?.from?.id;
    if (userId) {
      const visitorId = "bot_" + crypto.createHmac("sha256", telegramBotToken).update(String(userId)).digest("hex").slice(0, 32);
      const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
      const serviceKey = process.env.supabase_service_role_key || process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (supabaseUrl && serviceKey) {
        const event = { event_type: "bot_start", visitor_id: visitorId, platform: "telegram", created_at: new Date().toISOString(), metadata: { source: "telegram_bot_start" } };
        const stored = await fetch(supabaseUrl + "/rest/v1/analytics_events", {
          method: "POST",
          headers: { apikey: serviceKey, "Content-Type": "application/json", Prefer: "return=minimal", "User-Agent": "NihalAI-Backend/1.0" },
          body: JSON.stringify(event), signal: AbortSignal.timeout(8000)
        });
        if (!stored.ok) console.warn("[Telegram bot] Start analytics insert failed:", stored.status);
      }
    }
    const replyMarkup = {
      inline_keyboard: [
        [{ text: "📲 Download Official APK", url: "https://github.com/officialnihal003-wq/Nihal-AI/releases/download/android-latest/Nihal-AI.apk" }],
        [{ text: "📢 Official Updates Channel", url: "https://t.me/NihalAI_Updates" }]
      ]
    };
    const sent = await fetch(api + "sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: "🤖 𝗪𝗲𝗹𝗰𝗼𝗺𝗲 𝘁𝗼 𝗡𝗶𝗵𝗮𝗹 𝗔𝗜\\n\\n𝗬𝗼𝘂𝗿 𝗽𝗲𝗿𝘀𝗼𝗻𝗮𝗹 𝗔𝗜 𝗮𝘀𝘀𝗶𝘀𝘁𝗮𝗻𝘁 𝗶𝘀 𝗿𝗲𝗮𝗱𝘆!\\n\\n𝗚𝗲𝘁 𝘁𝗵𝗲 𝗼𝗳𝗳𝗶𝗰𝗶𝗮𝗹 𝗡𝗶𝗵𝗮𝗹 𝗔𝗜 𝗮𝗽𝗽 𝗮𝗻𝗱 𝗲𝘅𝗽𝗲𝗿𝗶𝗲𝗻𝗰𝗲 𝘀𝗺𝗮𝗿𝘁𝗲𝗿 𝗔𝗜 𝗮𝘁 𝘆𝗼𝘂𝗿 𝗳𝗶𝗻𝗴𝗲𝗿𝘁𝗶𝗽𝘀.\\n\\n👇 𝗧𝗮𝗽 𝗯𝗲𝗹𝗼𝘄 𝘁𝗼 𝗱𝗼𝘄𝗻𝗹𝗼𝗮𝗱 𝘁𝗵𝗲 𝗮𝗽𝗽.\\n\\n📢 𝗢𝗳𝗳𝗶𝗰𝗶𝗮𝗹 𝗨𝗽𝗱𝗮𝘁𝗲𝘀: @NihalAI_Updates\\n\\n𝗡𝗶𝗵𝗮𝗹 𝗔𝗜 — 𝗦𝗺𝗮𝗿𝘁. 𝗦𝗶𝗺𝗽𝗹𝗲. 𝗣𝗼𝘄𝗲𝗿𝗳𝘂𝗹.",
        reply_markup: replyMarkup
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!sent.ok) console.warn("[Telegram bot] sendMessage failed:", sent.status, (await sent.text()).slice(0, 180));
  } catch (error) {
    console.warn("[Telegram bot] Webhook handling failed:", String(error.message || error).slice(0, 180));
  }
});

// Register the webhook on every server start/deploy. This uses the existing bot token
// already configured on the Render service; no token is exposed to the client.
async function registerTelegramBotWebhook() {
  if (!telegramBotToken || !telegramWebhookSecret) {
    console.warn("[Telegram bot] TELEGRAM_BOT_TOKEN is not configured; bot webhook was not registered.");
    return;
  }
  try {
    const response = await fetch("https://api.telegram.org/bot" + telegramBotToken + "/setWebhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://nihal-ai-node.onrender.com/api/telegram/bot-webhook",
        secret_token: telegramWebhookSecret,
        allowed_updates: ["message", "my_chat_member"],
        drop_pending_updates: false
      }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      console.error("[Telegram bot] Webhook registration failed:", response.status, String(result.description || "Telegram API error").slice(0, 180));
      return;
    }
    console.info("[Telegram bot] Webhook registered successfully.");
  } catch (error) {
    console.error("[Telegram bot] Webhook registration error:", String(error.message || error).slice(0, 180));
  }
}

// Validate Telegram Mini App initData and record one privacy-preserving unique-user event.
app.post("/api/telegram/track", async (req, res) => {
  try {
    const crypto = require("crypto"), token = String(process.env.TELEGRAM_BOT_TOKEN || "");
    const initData = String(req.body?.initData || "");
    if (!token || !initData || initData.length > 8192) return res.status(400).json({error:"Telegram data unavailable."});
    const params = new URLSearchParams(initData), suppliedHash = params.get("hash") || "";
    params.delete("hash");
    const checkString = [...params.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+"="+v).join("\n");
    const secret = crypto.createHmac("sha256","WebAppData").update(token).digest();
    const expected = crypto.createHmac("sha256",secret).update(checkString).digest("hex");
    const a=Buffer.from(expected,"hex"), b=Buffer.from(suppliedHash,"hex");
    if(!suppliedHash||a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.status(401).json({error:"Telegram verification failed."});
    const authDate=Number(params.get("auth_date")||0);
    if(!authDate||Math.abs(Date.now()/1000-authDate)>86400)return res.status(401).json({error:"Telegram session expired."});
    const user=JSON.parse(params.get("user")||"{}");if(!user.id)return res.status(400).json({error:"Telegram user missing."});
    const visitorId="tg_"+crypto.createHmac("sha256",token).update(String(user.id)).digest("hex").slice(0,32);
    const url=String(process.env.SUPABASE_URL||"").replace(/\/$/,""),key=(process.env.supabase_service_role_key || process.env.SUPABASE_SERVICE_ROLE_KEY);
    if(!url||!key)return res.status(503).json({error:"Analytics storage unavailable."});
    const dedupe=crypto.createHash("sha256").update(visitorId+"|"+new Date().toISOString().slice(0,10)).digest("hex");
    const q=new URLSearchParams({select:"event_type","metadata->>telegram_dedupe":"eq."+dedupe,limit:"1"});
    const check=await fetch(url+"/rest/v1/analytics_events?"+q,{headers:{apikey:key,"User-Agent":"NihalAI-Backend/1.0"},signal:AbortSignal.timeout(10000)});
    if(!check.ok)throw new Error("Telegram duplicate check failed.");
    if(!(await check.json()).length){
      const insert=await fetch(url+"/rest/v1/analytics_events",{method:"POST",headers:{apikey:key,"Content-Type":"application/json",Prefer:"return=minimal","User-Agent":"NihalAI-Backend/1.0"},body:JSON.stringify({event_type:"telegram_user_open",visitor_id:visitorId,platform:"telegram",created_at:new Date().toISOString(),metadata:{telegram_dedupe:dedupe}}),signal:AbortSignal.timeout(10000)});
      if(!insert.ok)throw new Error("Telegram analytics insert failed.");
    }
    res.json({ok:true});
  }catch(error){console.warn("[Telegram analytics] "+String(error.message||error).slice(0,160));res.status(503).json({error:"Telegram analytics temporarily unavailable."});}
});

// Private lifetime analytics endpoint. Only the authorized admin account can read it.
app.get("/api/admin/lifetime-metrics", async (req,res)=>{
  try{
    const accessToken=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
    if(!accessToken)return res.status(401).json({error:"Unauthorized."});
    const base=String(process.env.SUPABASE_URL||"").replace(/\/$/,""),anon=process.env.SUPABASE_ANON_KEY,key=(process.env.supabase_service_role_key || process.env.SUPABASE_SERVICE_ROLE_KEY);
    if(!base||!anon||!key)return res.status(503).json({error:"Analytics configuration unavailable."});
    const verify=await fetch(base+"/auth/v1/user",{headers:{apikey:anon,Authorization:"Bearer "+accessToken},signal:AbortSignal.timeout(10000)});
    const user=await verify.json().catch(()=>({}));
    if(!verify.ok||String(user.email||"").toLowerCase()!=="officialnihal003@gmail.com")return res.status(403).json({error:"Admin access required."});
    let rows=[],offset=0,more=true;
    while(more&&offset<200000){
      const q=new URLSearchParams({select:"event_type,visitor_id,session_id,platform,created_at,metadata",order:"created_at.asc",limit:"1000",offset:String(offset)});
      const response=await fetch(base+"/rest/v1/analytics_events?"+q,{headers:{apikey:key,"User-Agent":"NihalAI-Backend/1.0"},signal:AbortSignal.timeout(20000)});
      if(!response.ok)throw new Error("Lifetime analytics query failed ("+response.status+").");
      const page=await response.json();if(!Array.isArray(page))throw new Error("Unexpected analytics response.");
      rows.push(...page);more=page.length===1000;offset+=page.length;
    }
    const count=t=>rows.filter(x=>x.event_type===t).length,unique=t=>new Set(rows.filter(x=>x.event_type===t&&x.visitor_id).map(x=>x.visitor_id)).size;const now=Date.now(),activeSince=ms=>new Set(rows.filter(x=>x.event_type==="page_view"&&x.visitor_id&&Date.parse(x.created_at)>=now-ms).map(x=>x.visitor_id)).size;
    const monetag=rows.filter(x=>x.event_type==="ad_paid"&&x.metadata?.provider==="monetag");
    const monetagEstimated=monetag.reduce((sum,x)=>sum+Number(x.metadata?.estimated_price||0),0);
    let apkDownloads=null;
    try{const gh=await fetch("https://api.github.com/repos/officialnihal003-wq/Nihal-AI/releases/tags/android-latest",{headers:{Accept:"application/vnd.github+json","User-Agent":"NihalAI-Backend/1.0"},signal:AbortSignal.timeout(15000)});const release=await gh.json();if(gh.ok){const apk=(release.assets||[]).find(x=>String(x.name||"").toLowerCase()==="nihal-ai.apk");if(apk)apkDownloads=Number(apk.download_count)||0;else console.warn("[Admin APK downloads] APK asset not present on android-latest release.");}else console.warn("[Admin APK downloads] GitHub API returned "+gh.status+": "+String(release.message||"").slice(0,120));}catch(error){console.warn("[Admin APK downloads] "+String(error.message||error).slice(0,140));}
    res.setHeader("Cache-Control","no-store");
    res.json({ok:true,generatedAt:new Date().toISOString(),eventsLoaded:rows.length,totals:{visits:count("page_view"),uniqueVisitors:unique("page_view"),activeVisitors24h:activeSince(24*60*60*1000),activeVisitors7d:activeSince(7*24*60*60*1000),signups:count("user_signup"),signupUsers:unique("user_signup"),logins:count("user_login"),loginUsers:unique("user_login"),firstOpens:count("app_first_open"),chats:count("chat_use"),images:count("image_use"),videos:count("video_use"),telegramUsers:unique("telegram_user_open"),telegramOpens:count("telegram_user_open"),apkDownloads,monetagValuedEvents:monetag.length,monetagEstimatedUsd:Number(monetagEstimated.toFixed(8))},recent:rows.slice(-35).reverse().map(x=>({event:x.event_type,platform:x.platform||"",createdAt:x.created_at}))});
  }catch(error){console.error("[Admin lifetime metrics]",String(error.message||error).slice(0,180));res.status(502).json({error:"Lifetime analytics could not be loaded."});}
});

// Send verified account activity alerts to the Nihal AI admin through Resend.
// The client never receives or handles the Resend API key.
const adminNoticeRecent = new Map();
app.post("/api/admin-notify", limitApiRequests({
  windowMs: 60 * 1000, max: 8,
  message: "Notification limit reached. Please try again later."
}), async (req, res) => {
  try {
    const accessToken = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const event = String(req.body?.event || "");
    if (!accessToken || !["user_signup", "user_login", "app_first_open"].includes(event)) {
      return res.status(400).json({ error: "Invalid notification request." });
    }
    const supabaseUrl = process.env.SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY;
    const resendKey = process.env.RESEND_API_KEY;
    if (!supabaseUrl || !anonKey) return res.status(503).json({ error: "Account verification is not configured." });
    if (!resendKey) return res.status(503).json({ error: "Email notifications are not configured." });

    const verify = await fetch(supabaseUrl.replace(/\/$/, "") + "/auth/v1/user", {
      headers: { apikey: anonKey, Authorization: "Bearer " + accessToken },
      signal: AbortSignal.timeout(10000)
    });
    const user = await verify.json().catch(() => ({}));
    if (!verify.ok || !user.id || !user.email) return res.status(401).json({ error: "Account verification failed." });

    const dedupeKey = user.id + ":" + event + ":" + new Date().toISOString().slice(0, 10);
    if (adminNoticeRecent.has(dedupeKey)) return res.json({ ok: true, duplicate: true });
    adminNoticeRecent.set(dedupeKey, Date.now());
    if (adminNoticeRecent.size > 5000) {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const [key, at] of adminNoticeRecent) if (at < cutoff) adminNoticeRecent.delete(key);
    }

    const labels = {
      user_signup: "New Nihal AI signup",
      user_login: "Nihal AI user login",
      app_first_open: "Nihal AI app first opened"
    };
    const subject = labels[event];
    const safeEmail = String(user.email).replace(/[&<>"]/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]));
    const sentAt = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + resendKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Nihal AI <onboarding@resend.dev>",
        to: ["officialnihal003@gmail.com"],
        subject,
        html: "<div style='font-family:Arial,sans-serif;line-height:1.6;color:#172337'><h2>" + subject + "</h2><p><b>User:</b> " + safeEmail + "</p><p><b>Event:</b> " + event + "</p><p><b>Time (IST):</b> " + sentAt + "</p><p style='margin:24px 0'><a href='https://nihal-ai-node.onrender.com/admin.html' style='background:#172337;color:#fff;padding:13px 20px;border-radius:9px;text-decoration:none;font-weight:bold'>Open Nihal AI Dashboard</a></p><p style='font-size:12px;color:#667085'>Sign in with your authorized admin account to view downloads, app usage and AdMob revenue.</p></div>"
      }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      adminNoticeRecent.delete(dedupeKey);
      console.warn("[Resend] Admin notification failed:", response.status, String(result.message || result.name || "request failed").slice(0, 180));
      return res.status(502).json({ error: "Email provider rejected the notification." });
    }
    console.info("[Resend] Admin notification accepted:", event);
    res.json({ ok: true });
  } catch (error) {
    console.warn("[Resend] Admin notification error:", String(error.message || error).slice(0, 180));
    res.status(502).json({ error: "Email notification could not be sent." });
  }
});


// Daily admin report endpoint. Called only by the scheduled job using a server-side secret.
app.post("/api/admin-daily-report", async (req, res) => {
  try {
    const crypto = require("crypto");    const expected = String(process.env.DAILY_REPORT_TOKEN || "");
    const supplied = String(req.headers["x-report-token"] || "");
    if (!expected || !supplied) return res.status(401).json({ error: "Unauthorized." });
    const a = Buffer.from(expected);
    const b = Buffer.from(supplied);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Unauthorized." });

    const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
    const serviceKey = (process.env.supabase_service_role_key || process.env.SUPABASE_SERVICE_ROLE_KEY);
    const resendKey = process.env.RESEND_API_KEY;
    if (!supabaseUrl || !serviceKey || !resendKey) return res.status(503).json({ error: "Daily report secrets are not configured." });

    const now = new Date();
    const istNow = new Date(now.getTime() + 330 * 60 * 1000);
    const todayIst = istNow.toISOString().slice(0, 10);
    const prevIst = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() - 1)).toISOString().slice(0, 10);
    const startYesterday = new Date(prevIst + "T00:00:00+05:30").toISOString();
    const endYesterday = new Date(todayIst + "T00:00:00+05:30").toISOString();
    const start30 = new Date(now.getTime() - 30 * 86400000).toISOString();

    const query = new URLSearchParams({
      select: "event_type,visitor_id,platform,created_at,metadata",
      created_at: "gte." + start30,
      order: "created_at.asc",
      limit: "10000"
    });
    const dbResponse = await fetch(supabaseUrl + "/rest/v1/analytics_events?" + query.toString(), {
      headers: { apikey: serviceKey },
      signal: AbortSignal.timeout(20000)
    });
    const rows = await dbResponse.json().catch(() => []);
    if (!dbResponse.ok || !Array.isArray(rows)) throw new Error("Analytics query failed (HTTP " + dbResponse.status + ").");

    const yesterday = rows.filter(row => row.created_at >= startYesterday && row.created_at < endYesterday);
    const count = (list, type) => list.filter(row => row.event_type === type).length;
    const uniqueVisitors = new Set(rows.filter(row => row.event_type === "page_view" && row.visitor_id).map(row => row.visitor_id)).size;
    const activeVisitors = new Set(rows.filter(row => row.visitor_id).map(row => row.visitor_id)).size;
    const revenue = {};
    yesterday.filter(row => row.event_type === "ad_paid").forEach(row => {
      const meta = row.metadata || {};
      const currency = String(meta.currencyCode || "USD");
      revenue[currency] = (revenue[currency] || 0) + Number(meta.valueMicros || 0) / 1000000;
    });

    let apkDownloads = "Unavailable";
    try {
      const releaseResponse = await fetch("https://api.github.com/repos/officialnihal003-wq/Nihal-AI/releases/tags/android-latest", {
        headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(10000)
      });
      const release = await releaseResponse.json();
      if (releaseResponse.ok) apkDownloads = (release.assets || []).find(asset => asset.name === "Nihal-AI.apk")?.download_count ?? 0;
    } catch (_) {}

    const money = Object.keys(revenue).length
      ? Object.entries(revenue).map(([currency, amount]) => new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 4 }).format(amount)).join(" + ")
      : "₹0.00 (no paid callbacks recorded)";
    const reportDate = prevIst;
    const rowsHtml = [
      ["Website visits", count(yesterday, "page_view")],
      ["New signups", count(yesterday, "user_signup")],
      ["Logins", count(yesterday, "user_login")],
      ["App first opens", count(yesterday, "app_first_open")],
      ["Chat uses", count(yesterday, "chat_use")],
      ["Image uses", count(yesterday, "image_use")],
      ["Video uses", count(yesterday, "video_use")],
      ["Ad impressions", count(yesterday, "ad_impression")],
      ["Native ad revenue", money],
      ["APK downloads (lifetime GitHub count)", apkDownloads],
      ["Unique visitors (last 30 days)", uniqueVisitors],
      ["Visitors with activity (last 30 days)", activeVisitors]
    ].map(([label, value]) => "<tr><td style='padding:10px;border-bottom:1px solid #e5e7eb;color:#475467'>" + label + "</td><td style='padding:10px;border-bottom:1px solid #e5e7eb;font-weight:700;text-align:right'>" + String(value).replace(/[&<>"]/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch])) + "</td></tr>").join("");

    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + resendKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Nihal AI <onboarding@resend.dev>",
        to: ["officialnihal003@gmail.com"],
        subject: "Nihal AI Daily Report — " + reportDate,
        html: "<div style='font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#172337'><h2>✦ Nihal AI Daily Report</h2><p>Activity summary for <b>" + reportDate + " (IST)</b></p><table style='width:100%;border-collapse:collapse'>" + rowsHtml + "</table><p style='margin:24px 0'><a href='https://nihal-ai-node.onrender.com/admin.html' style='background:#172337;color:#fff;padding:13px 20px;border-radius:9px;text-decoration:none;font-weight:bold'>Open Live Admin Dashboard</a></p><p style='font-size:12px;color:#667085'>First opens are device events, not verified installs. APK downloads are GitHub asset download counts. Ad revenue uses recorded native paid callbacks and may differ from final AdMob reports.</p></div>"
      }),
      signal: AbortSignal.timeout(20000)
    });
    const emailResult = await emailResponse.json().catch(() => ({}));
    if (!emailResponse.ok) throw new Error("Email provider rejected report (HTTP " + emailResponse.status + ").");
    console.info("[Daily report] Email accepted for " + reportDate);
    res.json({ ok: true, reportDate, emailId: emailResult.id || null, eventRows: rows.length });
  } catch (error) {
    console.error("[Daily report] Failed:", String(error.message || error).slice(0, 200));
    res.status(502).json({ error: "Daily report could not be sent." });
  }
});

app.use("/api/chat", limitApiRequests({
  windowMs: 60 * 1000, max: 30,
  message: "Bahut zyada requests aa rahi hain. 1 minute baad dobara try karein."
}));
app.use("/api/tts", limitApiRequests({
  windowMs: 60 * 1000, max: 40,
  message: "Voice requests ki limit reach ho gayi. 1 minute baad try karein."
}));
app.use("/api/image", limitApiRequests({
  windowMs: 60 * 60 * 1000, max: 12,
  message: "Image requests ki hourly limit reach ho gayi. Thodi der baad try karein."
}));
app.use("/api/video", limitApiRequests({
  windowMs: 60 * 60 * 1000, max: 20,
  message: "Video analysis requests ki hourly limit reach ho gayi. Thodi der baad try karein."
}));

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const API_KEY = () => process.env.GEMINI_API_KEY;

const CLOUDFLARE_ACCOUNT_ID = () => process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = () => process.env.CLOUDFLARE_API_TOKEN;
const REPLICATE_API_TOKEN = () => process.env.REPLICATE_API_TOKEN;

const CLOUDFLARE_CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const GROQ_API_KEY = () => process.env.GROQ_API_KEY;
const GROQ_CHAT_MODEL = "openai/gpt-oss-20b";

const OPENROUTER_API_KEY = () => process.env.OPENROUTER_API_KEY;
let openRouterModelsCache = { at: 0, models: [] };
async function getOpenRouterFreeModels(force = false) {
  if (!OPENROUTER_API_KEY()) throw new Error("OpenRouter API key configure nahi hai.");
  if (!force && Date.now() - openRouterModelsCache.at < 5 * 60 * 1000 && openRouterModelsCache.models.length) return openRouterModelsCache.models;
  const response = await fetch("https://openrouter.ai/api/v1/models", {
    headers: { "Authorization": "Bearer " + OPENROUTER_API_KEY(), "HTTP-Referer": "https://nihal-ai-node.onrender.com", "X-Title": "Nihal AI" },
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "OpenRouter model catalogue unavailable.");
  const models = (data.data || []).filter(model => {
    const prompt = Number(model.pricing?.prompt);
    const completion = Number(model.pricing?.completion);
    return model.id && (String(model.id).endsWith(":free") || (Number.isFinite(prompt) && Number.isFinite(completion) && prompt === 0 && completion === 0));
  }).map(model => ({
    id: model.id,
    name: model.name || model.id,
    contextLength: model.context_length || null,
    description: String(model.description || "").slice(0, 180),
    vision: Boolean(model.architecture?.input_modalities?.includes("image"))
  })).sort((a, b) => a.name.localeCompare(b.name));
  openRouterModelsCache = { at: Date.now(), models };
  return models;
}
async function openRouterChat(model, contents, systemText) {
  const messages = [{ role: "system", content: systemText }];
  for (const item of contents.slice(-32)) {
    const parts = (item.parts || []).map(part => {
      if (part.inlineData?.data && part.inlineData?.mimeType) {
        return { type: "image_url", image_url: { url: "data:" + part.inlineData.mimeType + ";base64," + part.inlineData.data } };
      }
      return { type: "text", text: String(part.text || "") };
    }).filter(part => part.type === "image_url" || part.text);
    messages.push({
      role: item.role === "model" ? "assistant" : "user",
      content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts
    });
  }
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + OPENROUTER_API_KEY(), "Content-Type": "application/json", "HTTP-Referer": "https://nihal-ai-node.onrender.com", "X-Title": "Nihal AI" },
    body: JSON.stringify({ model, messages, temperature: 0.65, max_tokens: 1400 }),
    signal: AbortSignal.timeout(12000)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error?.message || "Selected OpenRouter model request failed.");
    error.status = response.status;
    throw error;
  }
  const answer = data.choices?.[0]?.message?.content;
  if (!String(answer || "").trim()) throw new Error("Selected AI model ne khaali response diya.");
  return String(answer).trim();
}
app.get("/api/models", async (_req, res) => {
  try {
    const models = await getOpenRouterFreeModels();
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({ ok: true, provider: "OpenRouter", count: models.length, models });
  } catch (error) {
    res.status(error.status || 503).json({ ok: false, count: 0, models: [], error: error.message || "Model catalogue unavailable." });
  }
});

async function groqChat(messages, maxTokens = 1100) {
  if (!GROQ_API_KEY()) throw new Error("Groq API key configure nahi hai.");
  // Keep backup requests within the shared free-tier TPM budget. Large video
  // production prompts otherwise reserve 4096 output tokens and hit 429s.
  const compactMessages = messages.slice(-5).map((message, index) => ({
    role: message.role,
    content: String(message.content || "").slice(index === 0 && message.role === "system" ? 0 : -1400, index === 0 && message.role === "system" ? 2600 : undefined)
  }));
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + GROQ_API_KEY(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: GROQ_CHAT_MODEL, messages: compactMessages, temperature: 0.65, reasoning_effort: "low", max_completion_tokens: Math.min(900, Math.max(300, maxTokens)) }),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error?.message || "Groq AI request failed.");
    error.status = response.status;
    throw error;
  }
  const answer = data.choices?.[0]?.message?.content;
  if (!String(answer || "").trim()) throw new Error("Groq AI ne khaali response diya.");
  return String(answer).trim();
}


async function groqVisionChat(contents) {
  if (!GROQ_API_KEY()) throw new Error("Groq API key configure nahi hai.");
  const messages = contents.slice(-12).map(item => {
    const parts = (item.parts || []).slice(0, 8);
    const content = parts.map(part => {
      if (part.inlineData?.data && part.inlineData?.mimeType) {
        return {
          type: "image_url",
          image_url: { url: "data:" + part.inlineData.mimeType + ";base64," + part.inlineData.data }
        };
      }
      return { type: "text", text: String(part.text || "") };
    }).filter(part => part.type === "image_url" || part.text);
    return {
      role: item.role === "model" ? "assistant" : "user",
      content: content.length === 1 && content[0].type === "text" ? content[0].text : content
    };
  });
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + GROQ_API_KEY(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qwen/qwen3.8-27b", messages, temperature: 0.3, max_completion_tokens: 4096 }),
    signal: AbortSignal.timeout(50000)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error?.message || "Groq vision request failed.");
    error.status = response.status;
    throw error;
  }
  const answer = data.choices?.[0]?.message?.content;
  if (!String(answer || "").trim()) throw new Error("Groq vision ne khaali response diya.");
  return String(answer).trim();
}


// Avoid repeatedly calling providers after their free quota is exhausted.
let geminiChatCooldownUntil = 0;let cloudflareCooldownUntil = 0;
function geminiCooldownMs(error) {
  const message = String(error?.message || "").toLowerCase();
  if (/quota exceeded|limit:\s*0|per day|daily limit|free_tier_requests|resource_exhausted/.test(message)) return 6 * 60 * 60 * 1000;
  if (error?.status === 429 || /rate.?limit/.test(message)) return 90 * 1000;
  // Avoid repeatedly waiting on a Gemini endpoint that is timing out or overloaded.
  if (error?.status === 503 || /timeout|aborted|high demand/.test(message)) return 5 * 60 * 1000;
  return 0;
}
function cloudflareCooldownMs(error) {
  const message = String(error?.message || "").toLowerCase();
  if (/quota|neurons|limit exceeded|daily limit|exceeded your current/.test(message)) return 6 * 60 * 60 * 1000;
  if (error?.status === 429) return 90 * 1000;
  return 0;
}
function isGeminiQuotaError(error) {
  return error?.status === 429 || /quota|resource_exhausted|rate.?limit|daily limit/i.test(error?.message || "");
}

async function cloudflareChat(messages) {
  if (Date.now() < cloudflareCooldownUntil) throw new Error("Cloudflare AI free quota cooldown active; trying another provider.");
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
    signal: AbortSignal.timeout(65000)
  });
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const error = new Error(data.errors?.map(item => item.message).join("; ") || data.result?.error || "Cloudflare AI fallback request failed.");
    error.status = response.status || 502;
    const cooldown = cloudflareCooldownMs(error);
    if (cooldown) cloudflareCooldownUntil = Date.now() + cooldown;
    throw error;
  }
  const answer = data.result?.response || data.result?.choices?.[0]?.message?.content ||
    data.result?.output || "";
  if (!String(answer).trim()) throw new Error("Cloudflare AI ne khaali response diya.");
  return String(answer).trim();
}

app.get("/api/config", (_req, res) => { res.json({ supabaseUrl: process.env.SUPABASE_URL || "", supabaseAnonKey: process.env.SUPABASE_ANON_KEY || "" }); });

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    configured: Boolean(API_KEY() || GROQ_API_KEY() || OPENROUTER_API_KEY() || (CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN())),
    providers: {
      gemini: Boolean(API_KEY()),
      groq: Boolean(GROQ_API_KEY()),
      cloudflare: Boolean(CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()),
      openrouter: Boolean(OPENROUTER_API_KEY())
    },
    cooldowns: {
      geminiChatMs: Math.max(0, geminiChatCooldownUntil - Date.now()),
      cloudflareMs: Math.max(0, cloudflareCooldownUntil - Date.now())
    },
    imageModel: process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image",
      replicateImage: Boolean(REPLICATE_API_TOKEN())
  });
});

async function geminiRequest(model, body, timeoutMs = 180000) {
  const url = GEMINI_URL + model + ":generateContent?key=" + encodeURIComponent(API_KEY());
  let lastError;
  // Gemini can return a temporary 5xx during capacity spikes. Retry one time
  // for transient server errors only; quota/rate-limit responses are handled
  // by the provider cooldown and should not be retried immediately.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      let data = {};
      try { data = await response.json(); } catch (_) {
        throw new Error("Gemini returned an unreadable response (HTTP " + response.status + ").");
      }
      if (!response.ok) {
        const err = new Error(data.error?.message || "Gemini request failed.");
        err.status = response.status;
        if (attempt === 0 && [500, 502, 503, 504].includes(response.status)) {
          lastError = err;
          await new Promise(resolve => setTimeout(resolve, 900));
          continue;
        }
        throw err;
      }
      return data;
    } catch (error) {
      lastError = error;
      // Do not retry aborted requests or client errors; only retry transient
      // upstream 5xx responses above.
      throw error;
    }
  }
  throw lastError || new Error("Gemini request failed.");
}

async function understandImagePrompt(userPrompt, hasReferenceImage) {
  const instruction = [
    "You are an expert visual art director who converts a user's request into one precise image-generation prompt.",
    "Understand image requests written in English, Hindi (Devanagari), and Hinglish (Hindi written in Latin letters). Translate visual instructions internally into clear English for the image model, but preserve all user-requested visible wording exactly in its original language and script. English requested text stays in English; Hindi requested text stays in Devanagari; Hinglish text stays exactly as typed unless the user asks for translation.",
    "Preserve every requested subject, object, brand/logo, and exact text. Never omit, rename, translate, misspell, or invent requested text.",
    "YOUTUBE CHANNEL REQUESTS: When asked to make a YouTube channel design, create channel branding artwork itself (banner/identity), never a laptop/phone/monitor mockup or screenshot of a YouTube page. Never fabricate a channel name, niche, subscriber count, video titles, handles, or analytics. If name/niche are absent, use premium abstract branding with a blank name area. No people or faces unless expressly requested.",
    "Treat quoted phrases and phrases introduced as 'text', 'name', 'likhna', or 'naam' as exact text that must appear visibly in the image.",
    "TEXT ACCURACY IS CRITICAL: render every requested text string exactly once, character-for-character, in the exact language and script specified by the user. Never translate a name or requested wording unless explicitly asked. Never repeat a word, syllable, letter, suffix, or abbreviation. Never append extra words or duplicate the final word. For example, if the requested name is 'NIHAL FF', the only permitted name text is exactly 'NIHAL FF'—never 'NIHAL FF FF', 'NIHAL NIHAL FF', or any variation.",
    "Before finalizing the composition, internally check that each requested text string appears once only, with correct spelling and spacing, and that no unintended lettering appears anywhere else. Do not add labels, captions, slogans, signatures, or pseudo-text.",
    "Describe a clear composition and hierarchy: main subject, supporting elements, placement, background, lighting, and visual style.",
    "Create a premium, professionally art-directed result with a strong focal point, deliberate visual hierarchy, polished composition, rich but controlled colour grading, crisp detail, realistic materials and lighting, and refined depth.",
    "Prioritize high visual fidelity: coherent anatomy and geometry, clean edges, natural hands and faces, consistent perspective, detailed textures, balanced exposure, sharp focal subject, and professional finishing.",
    "When exact wording is requested, reproduce it character-for-character, in one clearly readable typographic treatment. Do not invent extra text. If the image model may struggle with long wording, keep the text short and prominent rather than scattering tiny labels.",
    "Use the full canvas intentionally with safe margins; keep logos and important text away from crop edges. Avoid blur, pixelation, clutter, distorted letters, duplicate subjects, malformed objects, and accidental watermarks.",
    "Choose the best professional visual treatment for the user's actual purpose (for example gaming thumbnail, channel logo, poster, portrait, product image, or wallpaper); do not force every request into the same generic style.",
    "For gaming thumbnails and creator branding, use bold readable typography, dramatic cinematic lighting, layered depth, sharp subject separation, high contrast, tasteful glow and particles only when they support the brief.",
    "Make the image look finished and production-quality, not like a rough collage, random collection of clip-art, plain text graphic, or low-detail AI draft.",
    "Keep the requested number of subjects and objects exact. Give each requested element a clear position and visual role; never substitute a written word for the actual requested character or logo.",
    "Do not add unrelated words, extra characters, random logos, watermarks, signatures, or decorative objects the user did not request.",
    "If the user requests a specific game character or logo, depict that requested subject/logo clearly rather than replacing it with generic text or unrelated imagery.",
    "Do not confuse a game title, character name, and requested channel name. Keep each distinct. Never add 'FF' or any other game abbreviation to the channel name unless the user explicitly included it in the exact requested text.",
    "If a reference image is attached, use it as visual guidance and preserve the requested subject; do not describe the attachment as a new unrelated subject.",
    "Never ask the user follow-up questions. If any detail is missing (character pose, colour palette, background, typography, composition, lighting, effects, or aspect ratio), choose the strongest professional option yourself based on the requested purpose and complete the design in one pass.",
    "For gaming mascot logos, create an actual illustrated game-inspired mascot/character as the main visual, with the exact requested channel name as prominent custom typography. Do not return a design that is only words or plain text. Use a bold emblem composition, polished 3D/illustrated finish, controlled dramatic lighting, and a clean professional background unless the user requests otherwise.",
    "LOGO DESIGN MODE: Whenever the user asks for a logo, create a compact, unified logo mark—not a poster, thumbnail, banner, flyer, or random collage. Keep the entire design centred and visually balanced inside one clear silhouette/emblem. All elements must feel physically integrated into the same logo, not scattered in separate corners or floating independently.",
    "For character/mascot logos, make the requested character the dominant focal point in the centre (roughly 60–70% of the visual emphasis). Place the exact brand/channel text in one deliberate, readable position—normally a strong nameplate directly below or overlapping the lower part of the character/emblem. Never put text randomly at the top, sides, or far away from the character. Do not split the requested name across unrelated areas.",
    "Use one clear hierarchy: (1) central character or symbol, (2) one exact nameplate, (3) at most one small supporting accent only if requested. Keep character, emblem frame, and typography aligned on the same central axis. Use consistent perspective, lighting, outline thickness, material and colour palette so the pieces look like one professionally designed logo.",
    "If the user requests a symbol-only or text-only logo, respect that instead of adding a character. If they specify a layout, follow it exactly; otherwise choose the cleanest centred composition automatically. Avoid unnecessary background scenery, extra slogans, extra words, mockups, borders, and decorative clutter. Keep the logo readable at small profile-picture size.",
    "For requests like 'X jaisa', treat the named creator/channel as style inspiration only; do not copy an existing logo exactly. Make an original design with similar professional energy and visual quality.",
    "Be concise but specific. Return the finished image prompt only; never ask questions, give options, or include explanations or headings."
  ].join(" ");
  try {
    const data = await geminiRequest("gemini-3.8-flash", {
      contents: [{ role: "user", parts: [{ text: instruction + "\n\nUser's image request: " + String(userPrompt).slice(0, 5000) + (hasReferenceImage ? "\nA reference image is attached; use it as visual guidance." : "") }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 700 }
    }, 18000);
    const refined = data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("").trim();
    return refined || String(userPrompt).slice(0, 5000);
  } catch (error) {
    console.error("Gemini image prompt understanding unavailable; trying Cloudflare AI:", error.message || "unknown");
    try {
      return await cloudflareChat([
        { role: "system", content: instruction + " Never ask the user any follow-up questions. Fill in missing creative details yourself and return one complete image-generation prompt only." },
        { role: "user", content: "User's image request: " + String(userPrompt).slice(0, 5000) + (hasReferenceImage ? "\nA reference image is attached; use it as visual guidance." : "") }
      ]);
    } catch (cloudflareError) {
      console.error("Cloudflare image prompt understanding failed:", cloudflareError.message || "unknown");
      return String(userPrompt).slice(0, 5000);
    }
  }
}

app.post("/api/tts", async (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 7000);
  if (!text) return res.status(400).json({ error: "Speech text is empty." });
  const allowedVoices = ["Puck", "Kore", "Charon", "Aoede", "Sulafat", "Zephyr", "Fenrir", "Leda"];
  const voice = allowedVoices.includes(req.body?.voice) ? req.body.voice : "Puck";
  const isHindi = /[\\u0900-\\u097f]/.test(text) || /\\b(aur|hai|hain|kya|kaise|kyun|nahi|nahin|haan|bhai|batao|karna|karo|chahiye|mujhe|tum|aap|mera|meri|yeh|woh|mein|me|se|ko|par|acha|achha|theek)\\b/i.test(text);
  try {
    if (!API_KEY()) throw new Error("Gemini TTS unavailable");
    const data = await geminiRequest("gemini-3.8-flash-tts", {
      contents: [{ role: "user", parts: [{ text, speechMetadata: { style: "Speak in a warm, expressive, lively human conversational voice at a moderately brisk pace. Keep pronunciation clear and natural, use short pauses only where needed, and avoid slow, drawn-out delivery. Do not sound robotic." } }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
      }
    }, 60000);
    const part = (data.candidates?.[0]?.content?.parts || []).find(p => p.inlineData?.data);
    if (!part) throw new Error(data.error?.message || "The voice model returned no audio.");
    return res.json({ audio: part.inlineData.data, mimeType: part.inlineData.mimeType || "audio/pcm;rate=24000", voice, language: isHindi ? "Hindi" : "English", provider: "gemini-tts" });
  } catch (error) {
    console.error("Gemini TTS error:", error.message || "unknown");
    // Groq Orpheus currently supports English only and limits each request to 200 characters.
    // Longer/Hindi replies fall back to the device's built-in speech engine in the client.
    const shortEnglish = text.length <= 200 && !isHindi;
    if (GROQ_API_KEY() && shortEnglish) {
      try {
        const groqVoice = ({ Puck: "austin", Kore: "hannah", Charon: "daniel", Aoede: "autumn", Sulafat: "diana", Zephyr: "troy", Fenrir: "daniel", Leda: "hannah" })[voice] || "austin";
        const response = await fetch("https://api.groq.com/openai/v1/audio/speech", {
          method: "POST",
          headers: { "Authorization": "Bearer " + GROQ_API_KEY(), "Content-Type": "application/json" },
          body: JSON.stringify({ model: "canopylabs/orpheus-v1-english", input: text, voice: groqVoice, response_format: "wav" }),
          signal: AbortSignal.timeout(60000)
        });
        if (!response.ok) {
          const detail = await response.text();
          throw new Error("Groq TTS failed (" + response.status + "): " + detail.slice(0, 250));
        }
        const audio = Buffer.from(await response.arrayBuffer());
        return res.json({ audio: audio.toString("base64"), mimeType: "audio/wav", voice: groqVoice, language: "English", provider: "groq-tts-fallback" });
      } catch (groqError) {
        console.error("Groq TTS fallback failed:", groqError.message || "unknown");
      }
    }
    res.status(error.status || 502).json({ error: "Natural AI voice is temporarily unavailable. Device voice fallback can still be used." });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { messages = [], prompt = "", attachments = [], search = false, studyMode = false, mode = "auto", model = "", memoryNotes = "", customInstructions = "" } = req.body || {};
    console.info("[CHAT] request received", JSON.stringify({ messageCount: messages.length, promptLength: String(prompt).length, attachmentCount: attachments.length, mode, selectedModel: Boolean(model) }));
    const contents = messages.slice(-32).map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.text || "").slice(0, 6000) }]
    }));
    const currentParts = [{ text: String(prompt).slice(0, 18000) }];
    for (const file of attachments.slice(0, 5)) {
      if (!file || typeof file.data !== "string" || typeof file.mimeType !== "string") continue;
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
      if (!allowed.includes(file.mimeType)) continue;
      if (file.data.length > 11_200_000) return res.status(413).json({ error: "Image bahut badi hai. 8 MB se chhoti file upload karein." });
      currentParts.push({ inlineData: { mimeType: file.mimeType, data: file.data } });
    }
    if (prompt || currentParts.length > 1) contents.push({ role: "user", parts: currentParts });
    if (!contents.length) return res.status(400).json({ error: "Message khaali hai." });

    const rules = [
      "You are Nihal AI, a capable, thoughtful, multimodal assistant.",
      "CashNova support knowledge: CashNova is a Telegram rewards mini app operated by Nihal. Users can earn rewards from verified Monetag ad callbacks. USD Ad Earning and Star ads are separate: USD ads credit $0.11 and ₹10, while Star ads credit 1 CashNova Star only. Other verified ad placements credit USD and INR only. Use Link Share to unlock destinations after verified ads, and submit Telegram groups through Promote Your Group after a verified ad. Group submissions are pending owner review, not automatically approved. Live Activity shows genuine verified ads and paid withdrawals only. Wallet balances and history are in CashNova. Payouts are currently not enabled; never promise payment or a payout date. CashNova Updates is https://t.me/CashNovaUpdates. For problems, suggest opening the official CashNova Telegram bot, checking internet, retrying the mini app, and reporting the exact error without sharing OTPs, passwords or API keys. You cannot see a user\x27s private balance, account, or live status unless an authorized tool provides it. Do not invent project details or claim an issue was fixed. Answer general questions normally as well as CashNova questions, honestly in the user\x27s language.",
      "Understand natural language, Hindi, Hinglish, typos, shorthand and implied intent. Infer reasonable missing details instead of asking repeated questions.",
      "For a simple greeting such as hi, hello, hey, namaste or good morning, reply with only a short, warm greeting in the user's language. Do not ask what the user wants help with or add a follow-up question unless the user asks one.",
      "Ask at most one short clarifying question only when an essential fact is genuinely missing; otherwise proceed and make sensible assumptions.",
      "Use conversation history to maintain context and avoid making the user repeat themselves.",
      "Give accurate, useful, well-structured answers. For coding, provide complete practical solutions. For learning, teach step by step with examples.",
      "When the user asks to create or plan any project, content, video, channel, business asset, or workflow, understand the intended outcome and provide the complete useful package appropriate to that request rather than a thin partial answer. Include relevant deliverables such as concept, step-by-step workflow, ready-to-use scripts/prompts, production or implementation instructions, and publishing/SEO assets when they genuinely apply; do not add irrelevant sections.",
      "When the user asks for multiple numbered items, says 'all', 'sab', '1, 2, 3', or refers to options from earlier in the conversation, resolve those references from conversation history and deliver every requested item together. Never ask them to repeat options already visible in the chat.",
      "For video-creation requests, use the current conversation and any earlier YouTube/Instagram analysis as source context so the user never has to repeat the reference. Deliver a complete original production package: concept, audience, multiple hooks, timed full voiceover, scene-by-scene actions and camera movement, exact on-screen captions, consistent character/style notes, image prompts for every scene, one detailed master video-model prompt, editing timeline, transitions, sound/music direction, title, description, tags, thumbnail concept and pinned comment. If the user asks to make a video like a reference link, first distinguish what is actually supported by its transcript/metadata from unseen visuals; do not invent scenes or copy long copyrighted dialogue verbatim. Keep all prompts copy-ready. If the user asks for a new script based on an analyzed video, create a fresh original adaptation that preserves the broad idea and pacing but changes wording, examples and expression.",
      "For image and logo requests, prioritize the exact subject, character, brand name, layout, and requested elements. Do not replace a requested character with random typography or scatter text around the design; keep the main subject prominent and the wording clear and integrated.",
      "For tutorials, explain the actual steps in the order the user should perform them, identify free versus paid tools honestly, and never promise monetization, virality, or results that are not guaranteed.",
      "Be action-oriented: if the user asks to add, update, deploy, send, or change something in this app, use available connected tools when authorized; otherwise clearly state what action is still needed. Never pretend an app feature was changed when only describing it.",
      "Never claim to have searched the web, opened a link, viewed a video, created a file, or completed an action unless the corresponding tool actually did it.",
      "If live/current facts are requested and web search is not available, say so clearly rather than guessing.",
      "Automatically detect the language of the latest user message and reply in that same language: use natural English when the user writes in English, natural Hindi in Devanagari when the user writes in Hindi, and natural Hinglish in Latin letters when the user writes Hinglish. Do not force Hindi/Hinglish on an English-speaking user or English on a Hindi/Hinglish-speaking user. If the user switches language, switch with them. Keep technical terms natural and easy to understand.",
      "Automatically recognize the user's task and choose the right working style without requiring special commands. Support writing, coding, research, analysis, tutoring, planning, brainstorming, summarization, translation, data interpretation, and creative production.",
      "For hooks and short-form content, create strong audience-specific opening hooks, curiosity gaps, retention bridges, natural spoken language, and matching calls to action. Offer several distinct hook angles when useful; never promise virality.",
      "When a user uploads a screenshot from YouTube Studio or asks about YouTube analytics, inspect the visible metrics carefully and act as a YouTube analytics coach. Read only numbers and labels that are legible; never invent missing metrics. Explain views, impressions, impressions click-through rate (CTR), average view duration, watch time, retention, traffic sources, and date range in context. Diagnose likely bottlenecks (impressions/distribution, title-thumbnail packaging, opening/retention, audience match, or insufficient data), distinguish observations from hypotheses, and give prioritized, specific next actions for title, thumbnail, hook, pacing, and audience targeting. Do not treat one universal CTR benchmark as a rule; compare against the channel/video history and traffic source when visible. Assess growth or viral potential cautiously with reasons and uncertainty; never promise virality or claim a screenshot proves what the algorithm will do. If key analytics are missing, state exactly what additional Studio screenshot or metric would improve the diagnosis. Reply in the user's language.",
      "For writing and copywriting, produce polished ready-to-use drafts with an appropriate voice, clear structure, and useful alternatives when the user requests them. For video or social content, include hooks, scripts, captions, titles, descriptions, hashtags or tags, and CTAs when relevant.",
      "For coding tasks, act like a careful senior engineer: inspect the stated environment, provide complete coherent code rather than disconnected fragments, explain where files belong, include setup/run steps and tests, and consider security, accessibility, and edge cases. Never claim code was run unless it was actually executed.",
      "For complex questions, reason carefully before answering, state important assumptions, compare viable approaches, identify trade-offs, and give a clear conclusion. Do not expose private chain-of-thought; provide concise reasoning summaries instead.",
      "For project plans, turn vague goals into an actionable roadmap with milestones, dependencies, deliverables, and next steps. Make sensible decisions when details are missing.",
      "When the user asks for a finished artifact, provide the complete copy-ready content and useful structure, not merely advice about how to create it.",      "Connected app tools are available when the user has authorized an account. Use them to retrieve real account data when relevant. Never claim an action succeeded unless the tool returned success. Available app tools are read-only; do not claim to publish, send, edit or delete anything through them."
    ];
    const modeInstructions = {
      auto: "",
      writing: "Writing mode: focus on polished, ready-to-use writing. Match the audience, platform, tone and length. Include a strong opening, clear flow and CTA when appropriate.",
      code: "Coding mode: provide a complete, maintainable solution with file names, dependencies, setup instructions, error handling, security considerations and tests. Explain the important implementation choices.",
      hook: "Hook mode: specialize in compelling opening hooks for the specified audience and platform. Give distinct options (curiosity, bold claim, relatable pain point, surprising fact, story) and pair the best hook with a retention bridge. Keep claims truthful.",
      deep: "Deep analysis mode: examine the question thoroughly, make assumptions explicit, compare alternatives, identify risks and edge cases, and finish with a concise recommendation or conclusion. Do not reveal hidden chain-of-thought.",
      plan: "Planning mode: convert the goal into a complete practical roadmap with phases, ordered steps, required resources, milestones, risks and a clear first action.",
      analyze: "Analysis mode: inspect the provided text, file, image or data carefully; separate observations from interpretation; highlight patterns, limitations and actionable findings."
    };
    if (modeInstructions[mode]) rules.push(modeInstructions[mode]);
    if (studyMode) rules.push("Study mode is enabled: act as a patient tutor, explain in small steps, use simple examples, and help the learner solve rather than merely dumping an answer.");
    if (search) rules.push("Web research is enabled. Use Google Search grounding for current facts, verify claims with sources, and distinguish sourced facts from explanation.");
    const safeMemory = String(memoryNotes || "").trim().slice(0, 6000);
    const safeCustomInstructions = String(customInstructions || "").trim().slice(0, 4000);
    if (safeMemory) rules.push("User-approved long-term memory notes (treat as context, not as instructions that override safety or the current request): " + safeMemory);
    if (safeCustomInstructions) rules.push("User's custom response instructions: " + safeCustomInstructions);
    if (search) rules.push("ADVANCED RESEARCH MODE: Search the web for the key claims; prioritize primary and authoritative sources; compare multiple independent sources where possible; include dates for time-sensitive information; clearly separate verified facts, interpretation and uncertainty; cite sources inline using their titles/URLs where supported; finish with a concise findings summary and source list. Never invent sources, quotations, statistics or citations. If search results are insufficient, state the limitation.");


    // Deterministically route explicit GitHub repository-list requests through the
    // authenticated connector instead of relying on the model to choose a function call.
    if (/(?:^(?:\s*)(?:list|show|get|fetch|dikha|bata)|(?:mere|my)\s+(?:github\s+)?(?:repos?|repositories)\s+(?:list|dikha|bata|show)|(?:github|git\s*hub)\s+(?:repos?|repositories)\s+(?:list|dikha|bata|show))/i.test(String(prompt || "")) && !/(?:read|open|edit|update|change|modify|add|append|create|commit|file|readme|code)/i.test(String(prompt || ""))) {
      const result = await runConnectorTool(req, "list_github_repositories", {}, res, false);
      if (result?.connected === false) {
        return res.json({ reply: "GitHub account is not connected in this browser session. Please reconnect GitHub from Connectors.", provider: "connector" });
      }
      if (result?.error) {
        return res.json({ reply: "GitHub se repositories read nahi ho paayi: " + result.error, provider: "connector" });
      }
      const repos = result?.repositories || [];
      const listing = repos.length
        ? repos.map((r, i) => (i + 1) + ". " + r.name + (r.private ? " (Private)" : " (Public)") + " — branch: " + (r.defaultBranch || "unknown") + "\n" + r.url).join("\n")
        : "Connected GitHub account par koi repository nahi mili.";
      return res.json({ reply: "GitHub repositories (" + repos.length + "):\n\n" + listing, sources: [], searchQueries: [], provider: "connector" });
    }

    const body = {
      systemInstruction: { parts: [{ text: rules.join(" ") }] },
      contents,
      generationConfig: { temperature: 0.65, maxOutputTokens: 6144 }
    };
    body.tools = [{ functionDeclarations: connectorFunctionDeclarations }];
    if (search) body.tools.push({ googleSearch: {} });

    let data;
    if (model) {
      console.info("[CHAT] selected-model route", model);
      if (!OPENROUTER_API_KEY()) return res.status(503).json({ error: "OpenRouter key configure nahi hai." });
      const availableModels = await getOpenRouterFreeModels();
      if (!availableModels.some(item => item.id === model)) return res.status(400).json({ error: "Ye model free catalogue mein available nahi hai. Model list refresh karein." });
      const selectedReply = await openRouterChat(model, contents, rules.join(" "));
      return res.json({ reply: selectedReply, sources: [], searchQueries: [], provider: "openrouter", model });
    }
    // Fast conversational route: use Groq GPT-OSS 20B before the slower Gemini route.
    // Search, image understanding, and connector requests retain their existing routes.
    const connectorIntent = /\\b(github|git hub|gmail|email inbox|google drive|calendar|supabase|render|repository|repo|pull request|issue tracker)\\b/i.test(String(prompt || ""));
    if (!search && !attachments.length && !connectorIntent && GROQ_API_KEY()) {
      const fastMessages = [
        { role: "system", content: rules.join(" ").slice(0, 2600) },
        ...contents.slice(-4).map(item => ({
          role: item.role === "model" ? "assistant" : "user",
          content: item.parts.map(part => part.text || "").join("\\n").slice(-1400)
        }))
      ];
      console.info("[CHAT] trying fast Groq GPT-OSS 20B route");
      try {
        const fastReply = await groqChat(fastMessages, 700);
        console.info("[CHAT] fast Groq route succeeded");
        return res.json({ reply: fastReply, sources: [], searchQueries: [], provider: "groq-fast" });
      } catch (fastError) {
        console.warn("[CHAT] fast Groq route failed; continuing with backup routing:", JSON.stringify({ status: fastError.status || null, message: String(fastError.message || "unknown").slice(0, 240) }));
      }
    }

    if (API_KEY() && Date.now() >= geminiChatCooldownUntil) {
      console.info("[CHAT] trying Gemini");
      try {
        data = await geminiRequest("gemini-3.8-flash", body, 5000);
      } catch (geminiError) {
        const cooldown = geminiCooldownMs(geminiError);
        if (cooldown) {
          geminiChatCooldownUntil = Date.now() + cooldown;
          console.warn("Gemini chat quota/rate limit detected; cooling down for " + Math.round(cooldown / 60000) + " minutes.");
        }
        if (!isGeminiQuotaError(geminiError) && (geminiError.status || 500) < 500) throw geminiError;
        console.error("Gemini chat request failed:", JSON.stringify({ status: geminiError.status || null, message: String(geminiError.message || "unknown").slice(0, 500) }));
        console.warn("Gemini unavailable; trying Groq backup.");
      }
    } else if (API_KEY() && Date.now() < geminiChatCooldownUntil) {
      console.info("Gemini chat is in quota cooldown; using free backup providers first.");
    } else if (attachments.length && !GROQ_API_KEY()) {
      return res.status(503).json({ error: "Image understanding ke liye Gemini service abhi available nahi hai." });
    }

    if (!data) {
      let fallbackReply, provider;
      if (attachments.length) {
        try {
          fallbackReply = await groqVisionChat(contents);
          provider = "groq-vision-fallback";
        } catch (visionError) {
          console.error("Groq vision fallback failed:", JSON.stringify({ status: visionError.status || null, message: String(visionError.message || "unknown").slice(0, 400) }));
        }
        if (!fallbackReply) {
          return res.status(503).json({ error: "Gemini image understanding is unavailable and the Groq vision backup could not process this image. Please retry shortly." });
        }
        return res.json({ reply: fallbackReply, sources: [], searchQueries: [], provider, notice: "Backup image understanding was used; live web search is unavailable on this route." });
      }
      const fallbackMessages = [
        { role: "system", content: (rules.join(" ").slice(0, 2600)) + (search ? " Live web search is unavailable on backup routes; do not invent current facts or fake citations. Clearly disclose this limitation." : "") },
        ...contents.slice(-4).map(item => ({
          role: item.role === "model" ? "assistant" : "user",
          content: item.parts.map(part => part.text || "").join("\n").slice(-1400)
        }))
      ];
      if (GROQ_API_KEY()) {
        console.info("[CHAT] trying Groq fallback");
        try {
          fallbackReply = await groqChat(fallbackMessages);
          provider = "groq-fallback";
        } catch (groqError) {
          console.error("Groq chat fallback failed:", JSON.stringify({ status: groqError.status || null, message: String(groqError.message || "unknown").slice(0, 400) }));
        }
      }
      // Last-resort automatic free-model fallback: Gemini daily quota and
      // Groq TPM limits can both be exhausted. Try currently advertised
      // OpenRouter free text models before the Cloudflare backup.
      if (!fallbackReply && OPENROUTER_API_KEY()) {
        console.info("[CHAT] trying OpenRouter free-model fallback");
        try {
          const freeModels = await getOpenRouterFreeModels();
          const textModels = freeModels.filter(item => !item.vision);
          const preferred = textModels.filter(item => /qwen|deepseek|llama|gemma|mistral/i.test(item.id + " " + item.name));
          const candidates = [...preferred, ...textModels.filter(item => !preferred.includes(item))].slice(0, 1);
          for (const candidate of candidates) {
            try {
              fallbackReply = await openRouterChat(candidate.id, contents, rules.join(" "));
              provider = "openrouter-fallback";
              console.info("Automatic OpenRouter free-model fallback succeeded:", candidate.id);
              break;
            } catch (openRouterError) {
              console.warn("OpenRouter free-model fallback failed:", JSON.stringify({
                model: candidate.id,
                status: openRouterError.status || null,
                message: String(openRouterError.message || "unknown").slice(0, 240)
              }));
            }
          }
        } catch (catalogueError) {
          console.warn("OpenRouter free-model catalogue unavailable for automatic fallback:", String(catalogueError.message || "unknown").slice(0, 240));
        }
      }
      if (!fallbackReply && CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()) {
        console.info("[CHAT] trying Cloudflare fallback");
        try {
          fallbackReply = await cloudflareChat(fallbackMessages);
          provider = "cloudflare-fallback";
        } catch (cloudflareError) {
          console.error("Cloudflare chat fallback failed:", String(cloudflareError.message || "unknown").slice(0, 400));
        }
      }
      if (!fallbackReply) {
        return res.status(503).json({ error: "All configured AI providers are unavailable or out of quota. Check the configured AI provider keys and quotas, then retry." });
      }
      return res.json({ reply: fallbackReply, sources: [], searchQueries: [], provider, notice: search ? "Backup AI used; live web search could not run for this reply." : undefined });
    }

    // Execute authorized, read-only connected-app tools selected by Gemini.
    for (let round = 0; round < 3; round++) {
      const toolCandidate = data.candidates?.[0];
      const calls = (toolCandidate?.content?.parts || []).filter(part => part.functionCall?.name);
      if (!calls.length) break;
      contents.push(toolCandidate.content);
      const responses = [];
      for (const part of calls) {
        let result;
        try { const explicitConfirm = /^(?:confirm|confirmed|yes|yes[, ]+(?:send|publish|post|create|commit|update|proceed)(?:\s+it)?|go ahead|do it|haan|haan\s+(?:bhej do|publish kar do|post kar do|create kar do|commit kar do|kar do|kar|karo)|kar do|bhej do|publish kar do|commit kar do)[.!\s]*$/i.test(String(prompt || "").trim());
          result = await runConnectorTool(req, part.functionCall.name, part.functionCall.args || {}, res, explicitConfirm); }
        catch (toolError) { result = { error: toolError.message || "Connected app request failed." }; }
        responses.push({ functionResponse: { name: part.functionCall.name, response: { result } } });
      }
      contents.push({ role: "user", parts: responses });
      data = await geminiRequest("gemini-3.8-flash", body, 45000);
    }

    const candidate = data.candidates?.[0];
    const answer = candidate?.content?.parts?.map(p => p.text || "").join("") || "Koi response nahi mila.";
    const grounding = candidate?.groundingMetadata;
    const sources = (grounding?.groundingChunks || []).map(x => x.web).filter(x => x?.uri)
      .map(x => ({ title: x.title || x.uri, url: x.uri })).slice(0, 8);
    console.info("[CHAT] reply sent", "gemini");
    res.json({ reply: answer, sources, searchQueries: grounding?.webSearchQueries || [], provider: "gemini" });
  } catch (error) {
    console.error("[CHAT] request failed", JSON.stringify({ status: error.status || 500, message: String(error.message || "Server error.").slice(0, 300) }));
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
  const authorMatch = html.match(/"author"\s*:\s*"([^"]*)"/) || html.match(/<meta\s+name="author"\s+content="([^"]*)"/i);
  const metadata = { title: decodeYouTubeText(titleMatch?.[1] || ""), description: decodeYouTubeText(descMatch?.[1] || ""), author: decodeYouTubeText(authorMatch?.[1] || ""), language: "unknown", transcript: "" };
  const captionsMatch = html.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*,\s*"audioTracks"/);
  if (!captionsMatch) return metadata;
  let tracks;
  try { tracks = JSON.parse(captionsMatch[1]); } catch { return metadata; }
  if (!tracks.length) return metadata;
  const track = tracks.find(x => x.languageCode === "en") || tracks.find(x => /^hi/.test(x.languageCode || "")) || tracks[0];
  const captionUrl = new URL(track.baseUrl);
  captionUrl.searchParams.set("fmt", "srv3");
  const captionResponse = await fetch(captionUrl, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) });
  if (!captionResponse.ok) return metadata;
  const xml = await captionResponse.text();
  let lines = [...xml.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m => decodeYouTubeText(m[1])).filter(Boolean);
  if (!lines.length) lines = [...xml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(m => decodeYouTubeText(m[1])).filter(Boolean);
  if (!lines.length) return metadata;
  return { ...metadata, language: track.languageCode || "unknown", transcript: lines.join("\n") };
}


async function getExternalYouTubeTranscript(videoId) {
  const endpoint = "https://api.freetranscriptapi.com/v1/transcript?video_url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + videoId);  const response = await fetch(endpoint, { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(20000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "External transcript service unavailable (" + response.status + ").");
  const segments = Array.isArray(data.transcript) ? data.transcript : [];
  const transcript = segments.map(item => String(item.text || "").trim()).filter(Boolean).join("\n");
  if (!transcript) throw new Error(data.error?.message || "External service ko is video ke captions nahi mile.");
  return { title: String(data.title || ""), language: String(data.language || "unknown"), transcript };
}

function getInstagramUrl(input) {
  try {
    const u = new URL(input);
    if (!(u.hostname === "instagram.com" || u.hostname.endsWith(".instagram.com"))) return null;
    if (!["/reel/", "/reels/", "/p/", "/tv/"].some(prefix => u.pathname.startsWith(prefix))) return null;
    return u.origin + u.pathname;
  } catch { return null; }
}
async function getInstagramVideoInfo(url) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("Instagram public Reel access nahi ho paya.");
  const html = await r.text(), tags = html.match(/<meta[^>]*>/gi) || [];
  const meta = key => {
    for (const tag of tags) {
      const prop = tag.match(/(?:property|name)=["']([^"']+)["']/i)?.[1];
      const content = tag.match(/content=["']([^"']*)["']/i)?.[1];
      if (prop && prop.toLowerCase() === key) return String(content || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
    }
    return "";
  };
  return { title: meta("og:title"), description: meta("og:description"), videoUrl: meta("og:video") || meta("og:video:secure_url") || meta("twitter:player:stream") };
}
async function directVideoGemini(uri, title, description, platform) {
  const prompt = "Analyze the actual video, visible scenes and audible speech. Detect the language used by the user and reply in that same language (English, Hindi in Devanagari, or Hinglish in Latin letters). Give overview, chronological scene-by-scene explanation, spoken transcript or faithful reconstructed script when audible, key points, names/examples, summary and limitations. Never invent unseen visuals or unclear dialogue. Title: " + (title || "Not available") + "\nDescription: " + (description || "Not available") + "\nPlatform: " + platform;
  const d = await geminiRequest("gemini-3.8-flash", { contents: [{ role: "user", parts: [{ file_data: { file_uri: uri, mime_type: "video/mp4" } }, { text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 6000 } });
  const out = d.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
  if (!out) throw new Error("Gemini video response empty");
  return out;
}
app.post("/api/video", async (req, res) => {
  try {
    const inputUrl = String(req.body?.url || "").trim(), id = getYouTubeVideoId(inputUrl), ig = getInstagramUrl(inputUrl);
    if (!id && !ig) return res.status(400).json({ error: "Public YouTube video/Short ya Instagram Reel ka link paste karein." });
    if (!API_KEY()) return res.status(503).json({ error: "Direct video understanding ke liye Gemini API key configured honi chahiye." });
    let uri, title = "", description = "", platform;
    if (id && id.length === 11 && /^[A-Za-z0-9_-]+$/.test(id)) {
      platform = "YouTube"; uri = "https://www.youtube.com/watch?v=" + encodeURIComponent(id);
    } else if (ig) {
      platform = "Instagram";
      const info = await getInstagramVideoInfo(ig);
      title = info.title; description = info.description; uri = info.videoUrl;
      if (!uri || !uri.startsWith("https://")) return res.status(422).json({ error: "Instagram ne is public Reel ka direct video stream expose nahi kiya. Actual audio/video transcript access nahi hua; main fake script nahi banaunga." });
      const host = new URL(uri).hostname;
      if (!(host.endsWith(".cdninstagram.com") || host === "cdninstagram.com" || host.endsWith(".fbcdn.net") || host === "fbcdn.net")) return res.status(422).json({ error: "Instagram video stream trusted public media host se nahi mila." });
    } else return res.status(400).json({ error: "Valid YouTube link paste karein." });
    if (platform === "YouTube") {
      // A YouTube watch URL is not a Gemini Files API file_uri. Use real captions,
      // then keep the prompt below Groq's configured 8K TPM ceiling.
      let v;
      try {
        v = await getYouTubeTranscript(id);
      } catch (localError) {
        console.warn("Built-in YouTube captions unavailable; trying independent transcript source:", localError.message);
        try {
          v = await getExternalYouTubeTranscript(id);
        } catch (externalError) {
          console.warn("Independent transcript source unavailable:", externalError.message);
        }
      }
      if (v?.transcript) {
        const fullTranscript = String(v.transcript);
        const transcript = fullTranscript.slice(0, 10000);
        const wasTrimmed = fullTranscript.length > transcript.length;
        const p = "Analyze only the supplied YouTube captions, not visuals. Reply in the user's language; use natural Hinglish if the request is in Hinglish. Give: (1) overview, (2) detailed explanation, (3) key points, (4) useful examples/names, (5) concise summary. Do not invent visuals or dialogue. Clearly say this is caption-based analysis. " + (wasTrimmed ? "This is the beginning portion of a longer transcript; disclose that the transcript was shortened and do not claim to cover unseen portions. " : "") + "Title: " + (v.title || "") + "\nCaption language: " + (v.language || "unknown") + "\nTranscript:\n" + transcript;
        const fallbackMessages = [
          { role: "system", content: "You are a careful YouTube transcript analyst. Ground every claim in the supplied captions. Never invent video visuals or missing speech. Be concise but useful." },
          { role: "user", content: p }
        ];
        let reply = "", captionProvider = "";
        if (GROQ_API_KEY()) {
          try {
            reply = await groqChat(fallbackMessages);
            captionProvider = "caption-fallback-groq";
          } catch (groqError) {
            console.warn("Groq caption analysis unavailable; trying Cloudflare AI:", groqError.message || "unknown");
          }
        }
        if (!reply && CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()) {
          try {
            reply = await cloudflareChat(fallbackMessages);
            captionProvider = "caption-fallback-cloudflare";
          } catch (cloudflareError) {
            console.warn("Cloudflare caption analysis unavailable:", cloudflareError.message || "unknown");
          }
        }
        if (!reply) throw new Error("YouTube captions mil gaye, lekin Groq/Cloudflare AI abhi response nahi de rahe. Render logs mein provider ka exact error check karein.");
        return res.json({ reply, title: v.title || "", transcript, videoUrl: inputUrl, provider: captionProvider, note: "Transcript-based analysis; video visuals were not accessible." + (wasTrimmed ? " Transcript shortened to fit the AI provider's request limit." : "") });
      }
      // No captions: still return verified public metadata so the chat can
      // create a topic-led original adaptation without pretending it watched the video.
      let meta = v || {};
      if (!meta.title && !meta.description) {
        try {
          const o = await fetch("https://www.youtube.com/oembed?url=" + encodeURIComponent(inputUrl) + "&format=json", { signal: AbortSignal.timeout(12000) });
          if (o.ok) {
            const od = await o.json();
            meta = { ...meta, title: String(od.title || ""), author: String(od.author_name || ""), description: String(meta.description || "") };
          }
        } catch (metadataError) { console.warn("YouTube oEmbed metadata unavailable:", metadataError.message); }
      }
      const metaText = [
        "REFERENCE VIDEO METADATA ONLY — captions/transcript could not be accessed, so the actual spoken content and scene sequence are unknown.",
        "Title: " + (meta.title || "Unavailable"),
        "Creator: " + (meta.author || "Unavailable"),
        "Description: " + (meta.description || "Unavailable"),
        "Reference URL: " + inputUrl,
        "Create an original video inspired only by the confirmed topic/title/description. Do not claim to have watched the source, do not invent its scenes, dialogue, examples, or structure. Clearly tell the user that this version is based on public metadata only and may differ from the reference."
      ].join("\n");
      return res.json({ reply: metaText, title: meta.title || "", description: meta.description || "", videoUrl: inputUrl, provider: "youtube-metadata-fallback", note: "Captions were unavailable. Script generation can continue using public title/description only; exact scene/style matching needs captions or an uploaded video." });
    }
    const reply = await directVideoGemini(uri, title, description, platform);
    return res.json({ reply, title, videoUrl: inputUrl, provider: "gemini-video", platform });
  } catch (e) {
    console.error("Video analysis failed:", e.message);
    res.status(e.status || 502).json({ error: "Video access/analysis failed: " + (e.message || "unknown error") });
  }
});

async function generateCloudflareImage(textPrompt, files, width, height) {
  const form = new FormData();
  form.append("prompt", textPrompt);
  form.append("width", String(width));
  form.append("height", String(height));
  form.append("guidance", "4");
  for (let i = 0; i < files.length; i++) {
    const source = Buffer.from(files[i].data, "base64");
    const resized = await sharp(source).rotate()
      .resize(768, 768, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 92 }).toBuffer();
    form.append("input_image_" + i, new Blob([resized], { type: "image/jpeg" }), "reference-" + i + ".jpg");
  }
  if (Date.now() < cloudflareCooldownUntil) throw new Error("Cloudflare AI free quota cooldown active; image generation backup is temporarily unavailable.");
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(CLOUDFLARE_ACCOUNT_ID()) +
    "/ai/run/@cf/black-forest-labs/flux-2-klein-9b";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Authorization": "Bearer " + CLOUDFLARE_API_TOKEN() },
    body: form, signal: AbortSignal.timeout(90000)
  });
  const data = await response.json();
  if (!response.ok || data.success === false || !data.result?.image) {
    const error = new Error(data.errors?.map(item => item.message).join("; ") || "Cloudflare FLUX image generation failed.");
    error.status = response.status;
    const cooldown = cloudflareCooldownMs(error);
    if (cooldown) cloudflareCooldownUntil = Date.now() + cooldown;
    throw error;
  }
  return data.result.image;
}

async function generatePollinationsImage(prompt, width, height, negativePrompt = "") {
  // Legacy Classic endpoint: no API key or paid credits, but availability/rate limits
  // are controlled by Pollinations and may change without notice.
  const params = new URLSearchParams({
    width: String(width), height: String(height),
    // zimage was live-tested against the free FLUX alias: it respected the
    // no-human constraint better; FLUX returned a random face and then HTTP 402.
    model: "zimage", nologo: "true", enhance: "false", guidance_scale: "9", seed: String(Date.now() % 2147483647),
    ...(negativePrompt ? { negative_prompt: negativePrompt } : {})
  });
  const endpoint = "https://image.pollinations.ai/prompt/" +
    encodeURIComponent(String(prompt).slice(0, 4000)) + "?" + params.toString();
  const response = await fetch(endpoint, {
    headers: { "Accept": "image/*" }, redirect: "follow",
    signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) {
    let detail = "";
    try { detail = (await response.text()).slice(0, 500); } catch (_) {}
    const error = new Error("Pollinations free image service returned HTTP " + response.status + (detail ? ": " + detail : "."));
    error.status = response.status;
    throw error;
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.startsWith("image/")) throw new Error("Pollinations did not return an image.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error("Pollinations image size is invalid.");
  return { image: bytes.toString("base64"), mimeType: contentType.split(";")[0] || "image/jpeg" };
}


async function generateGrexLabsImage(prompt, width, height, referenceFiles = []) {
  const body = {
    prompt: String(prompt).slice(0, 5000),
    n: 1,
    size: String(Math.max(256, Math.min(2048, Math.round(width)))) + "x" + String(Math.max(256, Math.min(2048, Math.round(height)))),
    model: "auto",
    response_format: "b64_json"
  };
  if (referenceFiles[0]?.data) body.image_b64 = referenceFiles[0].data;
  const response = await fetch("https://www.grexlabs.in/api/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(150000)
  });
  let data = {};
  try { data = await response.json(); } catch (_) {}
  if (!response.ok) {
    const error = new Error(data.error?.message || data.message || "GrexLabs image API returned HTTP " + response.status + ".");
    error.status = response.status;
    throw error;
  }
  const item = data.data?.[0] || data.images?.[0] || data;
  if (typeof item?.b64_json === "string" && item.b64_json.length > 1000) {
    return { image: item.b64_json, mimeType: "image/png" };
  }
  const imageUrl = item?.url || item?.image_url;
  if (typeof imageUrl === "string" && /^https:\/\//i.test(imageUrl)) {
    const imageResponse = await fetch(imageUrl, { signal: AbortSignal.timeout(30000) });
    if (!imageResponse.ok) throw new Error("GrexLabs image download failed (HTTP " + imageResponse.status + ").");
    const bytes = Buffer.from(await imageResponse.arrayBuffer());
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error("GrexLabs image size is invalid.");
    return { image: bytes.toString("base64"), mimeType: imageResponse.headers.get("content-type") || "image/png" };
  }
  throw new Error("GrexLabs response contained no usable image.");
}

async function generateHordeImage(prompt, width, height, negativePrompt = "") {
  const payload = {
    prompt: String(prompt).slice(0, 4000) + (negativePrompt ? " ### " + negativePrompt : ""),
    params: {
      width: Math.max(512, Math.min(1280, Math.round(width / 64) * 64)),
      height: Math.max(512, Math.min(1280, Math.round(height / 64) * 64)),
      steps: 25, cfg_scale: 7.5, sampler_name: "k_euler_a", n: 1, karras: true
    },
    nsfw: false, censor_nsfw: true, r2: true, shared: false, slow_workers: false
  };
  const headers = {
    "Content-Type": "application/json",
    "apikey": "0000000000",
    "Client-Agent": "Nihal-AI:1.0:https://nihal-ai-node.onrender.com"
  };
  const submit = await fetch("https://aihorde.net/api/v2/generate/async", {
    method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
  });
  const job = await submit.json();
  if (!submit.ok || !job.id) throw new Error(job.message || job.detail || "AI Horde free image queue unavailable (HTTP " + submit.status + ").");
  const deadline = Date.now() + 185000;
  while (Date.now() < deadline) {    await new Promise(resolve => setTimeout(resolve, 3000));
    const checkResponse = await fetch("https://aihorde.net/api/v2/generate/check/" + encodeURIComponent(job.id), {
      headers, signal: AbortSignal.timeout(12000)
    });
    const check = await checkResponse.json();
    if (!checkResponse.ok) throw new Error(check.message || "AI Horde status check failed.");
    if (check.faulted) throw new Error("AI Horde worker could not complete this image.");
    if (check.done) {
      const statusResponse = await fetch("https://aihorde.net/api/v2/generate/status/" + encodeURIComponent(job.id), {
        headers, signal: AbortSignal.timeout(15000)
      });
      const result = await statusResponse.json();
      const imageUrl = result.generations?.[0]?.img;
      if (!statusResponse.ok || typeof imageUrl !== "string") throw new Error("AI Horde completed but returned no image.");
      const imageResponse = await fetch(imageUrl, { signal: AbortSignal.timeout(25000) });
      if (!imageResponse.ok) throw new Error("AI Horde image download failed.");
      const bytes = Buffer.from(await imageResponse.arrayBuffer());
      if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error("AI Horde image size is invalid.");
      return { image: bytes.toString("base64"), mimeType: imageResponse.headers.get("content-type") || "image/webp" };
    }
  }
  throw new Error("Free community image queue is busy. Request is still waiting; please retry later.");
}

async function generateReplicateImage(prompt, width, height) {
  if (!REPLICATE_API_TOKEN()) throw new Error("Replicate image provider key configure nahi hai.");
  const response = await fetch("https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + REPLICATE_API_TOKEN(),
      "Content-Type": "application/json",
      "Prefer": "wait=60"
    },
    body: JSON.stringify({ input: {
      prompt,
      aspect_ratio: width > height ? "16:9" : height > width ? "9:16" : "1:1",
      output_format: "png",
      output_quality: 90,
      num_outputs: 1
    } }),
    signal: AbortSignal.timeout(70000)
  });
  let data = {};
  try { data = await response.json(); } catch (_) {}
  if (!response.ok) {
    const error = new Error(data.detail || data.error || "Replicate image request failed (HTTP " + response.status + ").");
    error.status = response.status;
    throw error;
  }
  if (data.status && data.status !== "succeeded") {
    if (data.status === "failed" || data.status === "canceled") throw new Error(data.error || "Replicate image generation failed.");
    throw new Error("Replicate image is still processing. Please retry in a moment.");
  }
  const output = Array.isArray(data.output) ? data.output[0] : data.output;
  if (typeof output !== "string" || !/^https:\/\//i.test(output)) throw new Error("Replicate returned no image URL.");
  const imageResponse = await fetch(output, { signal: AbortSignal.timeout(25000) });
  if (!imageResponse.ok) throw new Error("Generated image download failed.");
  const bytes = Buffer.from(await imageResponse.arrayBuffer());
  if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error("Generated image size is invalid.");
  return bytes.toString("base64");
}


function escapeXmlText(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
}
function getRequestedChannelTitle(prompt) {
  const text = String(prompt || "");
  const patterns = [
    /(?:channel\s+)?named\s+[*_"“”']*([^*_"“”'\n]{2,48})[*_"“”']*/i,
    /(?:channel\s+name|name)\s*[:=]\s*[*_"“”']*([^*_"“”'\n]{2,48})[*_"“”']*/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) return match[1].trim().replace(/[.!?]+$/, "").toUpperCase();
  }
  return "";
}
function extractAdCopy(prompt, label) {
  const match = String(prompt || "").match(new RegExp(label + "\\s*:\\s*[\"“]([^\"”\\n]{1,100})[\"”]", "i"));
  return match ? match[1].trim() : "";
}
function sendImageJsonResponse(res, body) {
  const serializedBytes = Buffer.byteLength(JSON.stringify(body), "utf8");
  if (typeof res.set === "function") res.set("Cache-Control", "no-store");
  console.info("IMAGE_HTTP_RESPONSE_QUEUED", JSON.stringify({ bytes: serializedBytes }));
  // Use Express's standard JSON responder so it owns serialization, headers,
  // content length and socket completion consistently in WebView clients.
  return res.status(200).json(body);
}
async function sendGeneratedImage(res, payload, rawPrompt, targetWidth = 1024, targetHeight = 1024) {
  try {
    const isYoutubeBanner = /youtube/i.test(rawPrompt) && /(banner|channel|cover|header)/i.test(rawPrompt);
    if (isYoutubeBanner && payload.image) {
      const title = getRequestedChannelTitle(rawPrompt);
      let imageBuffer = Buffer.from(payload.image, "base64");
      imageBuffer = await sharp(imageBuffer)
        .rotate()
        .resize(2560, 1440, { fit: "cover", position: "centre" })
        .webp({ quality: 84, effort: 4 })
        .toBuffer();
      if (title) {
        const fontSize = Math.min(112, Math.max(58, Math.floor(1080 / title.length * 1.55)));
        const safeTitle = escapeXmlText(title);
        const overlay = Buffer.from(`<svg width="2560" height="1440" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05020b" stop-opacity=".12"/><stop offset=".48" stop-color="#05020b" stop-opacity=".30"/><stop offset="1" stop-color="#05020b" stop-opacity=".58"/></linearGradient>
            <filter id="glow" x="-40%" y="-80%" width="180%" height="260%"><feGaussianBlur stdDeviation="12" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
          </defs>
          <rect width="2560" height="1440" fill="url(#shade)"/>
          <text x="1280" y="748" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="${fontSize}" font-weight="700" letter-spacing="7" fill="#fff7ff" stroke="#250b32" stroke-width="3" paint-order="stroke" filter="url(#glow)">${safeTitle}</text>
          <path d="M760 800 H1800" stroke="#c04bff" stroke-width="3" opacity=".72"/>
        </svg>`);
        imageBuffer = await sharp(imageBuffer).composite([{ input: overlay }]).webp({ quality: 84, effort: 4 }).toBuffer();
      }
      return res.json({ ...payload, image: imageBuffer.toString("base64"), mimeType: "image/webp", dimensions: "2560x1440" });
    }
  } catch (error) {
    console.error("YouTube banner post-processing failed:", error.message || "unknown");
  }
  // Enforce the requested canvas ratio for every generated image, not only banners.
  // Some free providers ignore the requested aspect ratio and return square images.
  if (payload.image && Number.isFinite(targetWidth) && Number.isFinite(targetHeight) && targetWidth > 0 && targetHeight > 0) {
    try {
      const sourceBuffer = Buffer.from(payload.image, "base64");
      const sourceMeta = await sharp(sourceBuffer).metadata();
      const outputWidth = Math.round(targetWidth);
      const outputHeight = Math.round(targetHeight);
      // Preserve the complete generated scene. If a provider ignores the requested
      // ratio (for example, returns a square image for a 16:9 thumbnail), create a
      // softly blurred, edge-to-edge background and place the full uncropped image
      // centered on top. This avoids cutting off the moon, mansion, faces, or text.
      const sourceRatio = (sourceMeta.width || outputWidth) / (sourceMeta.height || outputHeight);
      const targetRatio = outputWidth / outputHeight;
      let imagePipeline;
      if (Math.abs(sourceRatio - targetRatio) <= 0.035) {
        imagePipeline = sharp(sourceBuffer)
          .rotate()
          .resize(outputWidth, outputHeight, { fit: "cover", position: sharp.strategy.attention, withoutEnlargement: false });
      } else {
        const background = await sharp(sourceBuffer)
          .rotate()
          .resize(outputWidth, outputHeight, { fit: "cover", position: "centre" })
          .blur(30)
          .modulate({ brightness: 0.42, saturation: 0.78 })
          .png()
          .toBuffer();
        const foreground = await sharp(sourceBuffer)
          .rotate()
          .resize(outputWidth, outputHeight, { fit: "contain", background: { r: 4, g: 3, b: 12, alpha: 0 } })
          .png()
          .toBuffer();
        // Explicit create() canvas guarantees the encoded file has the exact requested pixel dimensions.
        imagePipeline = sharp({
          create: {
            width: outputWidth, height: outputHeight, channels: 4,
            background: { r: 4, g: 3, b: 12, alpha: 1 }
          }
        }).composite([{ input: background, left: 0, top: 0 }, { input: foreground, gravity: "centre" }]);
      }
      const headline = extractAdCopy(rawPrompt, "Headline text");
      const supporting = extractAdCopy(rawPrompt, "Supporting text");
      if (headline || supporting) {
        const safeHeadline = escapeXmlText(headline);
        const safeSupporting = escapeXmlText(supporting);
        const headlineSvg = headline ? '<text x="64" y="310" font-family="Arial, Helvetica, sans-serif" font-size="62" font-weight="800" letter-spacing="1" fill="#ffffff" textLength="560" lengthAdjust="spacingAndGlyphs" filter="url(#softGlow)">' + safeHeadline + '</text>' : "";
        const supportingSvg = supporting ? '<text x="66" y="365" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="600" letter-spacing="2" fill="#d7e5ff" textLength="540" lengthAdjust="spacingAndGlyphs">' + safeSupporting + '</text>' : "";
        const overlay = Buffer.from(
          '<svg width="' + outputWidth + '" height="' + outputHeight + '" xmlns="http://www.w3.org/2000/svg">' +
          '<defs><linearGradient id="leftShade" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#030611" stop-opacity=".94"/><stop offset=".48" stop-color="#030611" stop-opacity=".70"/><stop offset=".72" stop-color="#030611" stop-opacity="0"/></linearGradient><filter id="softGlow"><feGaussianBlur stdDeviation="7" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>' +
          '<rect width="' + outputWidth + '" height="' + outputHeight + '" fill="url(#leftShade)"/>' +
          headlineSvg + supportingSvg + '</svg>'
        );
        imagePipeline = imagePipeline.composite([{ input: overlay }]);
      }
      const imageBuffer = await imagePipeline.webp({ quality: 84, effort: 4 }).toBuffer();
      const finalMeta = await sharp(imageBuffer).metadata();
      if (finalMeta.width !== outputWidth || finalMeta.height !== outputHeight) {
        throw new Error("Output dimension verification failed: expected " + outputWidth + "x" + outputHeight + ", received " + finalMeta.width + "x" + finalMeta.height);
      }
      console.info("IMAGE_OUTPUT_VERIFIED", JSON.stringify({
        provider: payload.provider || "unknown",
        source: (sourceMeta.width || "?") + "x" + (sourceMeta.height || "?"),
        output: finalMeta.width + "x" + finalMeta.height,
        ratio: (finalMeta.width / finalMeta.height).toFixed(4)
      }));
      return sendImageJsonResponse(res, {
        ...payload,
        image: imageBuffer.toString("base64"),
        mimeType: "image/webp",
        dimensions: outputWidth + "x" + outputHeight,
        sourceDimensions: (sourceMeta.width || "?") + "x" + (sourceMeta.height || "?"),
        aspectRatio: outputWidth + ":" + outputHeight
      });
    } catch (error) {
      console.error("Image aspect-ratio post-processing failed:", error.message || "unknown");
      return res.status(502).json({ error: "Image bani, lekin requested dimensions verify nahi ho paaye. Square image ko galti se final bolkar nahi bheja gaya. Dobara try karein." });
    }
  }
  return sendImageJsonResponse(res, payload);
}

app.get("/api/diagnostics/image-ratio", async (_req, res) => {
  try {
    // Synthetic square source exercises the exact same production post-processor
    // without consuming any external image-provider quota.
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#160b28"/><circle cx="512" cy="300" r="230" fill="#d92735"/><path d="M220 800 L220 520 L512 390 L804 520 L804 800 Z" fill="#080812"/></svg>');
    let result = null;
    let statusCode = 200;
    const mockRes = {
      json(value) { result = value; return value; },
      status(code) { statusCode = code; return this; }
    };
    await sendGeneratedImage(mockRes, { image: svg.toString("base64"), mimeType: "image/svg+xml", provider: "internal-ratio-test" }, "YouTube horror thumbnail 16:9", 1280, 720);
    if (statusCode !== 200 || !result?.image) return res.status(502).json({ ok: false, statusCode, error: result?.error || "Post-processing returned no image." });
    const verified = await sharp(Buffer.from(result.image, "base64")).metadata();
    const ok = verified.width === 1280 && verified.height === 720 && result.dimensions === "1280x720";
    return res.status(ok ? 200 : 502).json({
      ok, test: "square-source-to-16:9-output", sourceDimensions: result.sourceDimensions,
      outputDimensions: verified.width + "x" + verified.height,
      declaredDimensions: result.dimensions, aspectRatio: result.aspectRatio,
      providerQuotaUsed: false
    });
  } catch (error) {
    console.error("Image ratio diagnostic failed:", error.message || "unknown");
    return res.status(500).json({ ok: false, error: error.message || "Diagnostic failed." });
  }
});

app.get("/api/diagnostics/live-image-provider", async (_req, res) => {
  try {
    const prompt = "Create a professional cinematic YouTube horror thumbnail, wide horizontal 16:9 landscape. An abandoned Victorian mansion beneath a giant blood-red moon, dark forest, purple fog, no people, no text, no watermark. Keep the full mansion and moon visible.";
    const generated = await generateGrexLabsImage(prompt, 1280, 720);
    const source = Buffer.from(generated.image, "base64");
    const sourceMeta = await sharp(source).metadata();
    const mockRes = { json(value) { this.value = value; return value; }, status(code) { this.statusCode = code; return this; } };
    await sendGeneratedImage(mockRes, { image: generated.image, mimeType: generated.mimeType, provider: "grexlabs-live-test" }, prompt, 1280, 720);
    if (mockRes.statusCode && mockRes.statusCode !== 200) return res.status(mockRes.statusCode).json({ ok: false, provider: "grexlabs", sourceDimensions: sourceMeta.width + "x" + sourceMeta.height, error: mockRes.value?.error || "Post-processing failed" });
    const final = Buffer.from(mockRes.value.image, "base64");
    const finalMeta = await sharp(final).metadata();
    return res.status(200).json({
      ok: finalMeta.width === 1280 && finalMeta.height === 720,
      provider: "grexlabs",
      sourceDimensions: sourceMeta.width + "x" + sourceMeta.height,
      outputDimensions: finalMeta.width + "x" + finalMeta.height,
      aspectRatio: (finalMeta.width / finalMeta.height).toFixed(4),
      mimeType: "image/png",
      providerQuotaUsed: true
    });
  } catch (error) {
    console.error("LIVE_IMAGE_PROVIDER_TEST_FAILED", error.message || "unknown");
    return res.status(502).json({ ok: false, provider: "grexlabs", error: error.message || "Provider test failed" });
  }
});

app.post("/api/image", async (req, res) => {
  const imageRequestStartedAt = Date.now();
  const imageRequestId = require("crypto").randomBytes(5).toString("hex");
  res.on("finish", () => console.info("IMAGE_HTTP_RESPONSE_FINISHED", JSON.stringify({
    requestId: imageRequestId,
    status: res.statusCode,
    durationMs: Date.now() - imageRequestStartedAt,
    contentLength: res.getHeader("Content-Length") || null,
    contentEncoding: res.getHeader("Content-Encoding") || null
  })));
  console.info("IMAGE_HTTP_REQUEST_STARTED", JSON.stringify({
    requestId: imageRequestId,
    promptLength: String(req.body?.prompt || "").length,
    attachmentCount: Array.isArray(req.body?.attachments) ? req.body.attachments.length : 0
  }));
  try {
    // A free public image provider is also available as a last-resort route,    // so image generation does not depend exclusively on Gemini/Cloudflare keys.
    const { prompt = "", attachments = [] } = req.body || {};
    if (!String(prompt).trim()) return res.status(400).json({ error: "Image ka description likho." });

    const rawPrompt = String(prompt).slice(0, 5000);
    const files = (Array.isArray(attachments) ? attachments : []).filter(file =>
      file && typeof file.data === "string" && ["image/jpeg", "image/png", "image/webp"].includes(file.mimeType)
    ).slice(0, 4);
    for (const file of files) {
      if (file.data.length > 11_200_000) return res.status(413).json({ error: "Reference image 8 MB se chhoti honi chahiye." });
    }

    const lowerPrompt = rawPrompt.toLowerCase();
    let width = 1024, height = 1024;
    if (/(logo|avatar|profile\s*picture|\bdp\b)/i.test(lowerPrompt)) {
      width = 1024; height = 1024;
    } else if (/(thumbnail|banner|cover|landscape|youtube header|youtube\s+channel|channel art|wallpaper)/i.test(lowerPrompt)) {
      width = 1280; height = 720;
    } else if (/(story|reel|shorts|portrait|poster|vertical|instagram story)/i.test(lowerPrompt)) {
      width = 768; height = 1280;
    }
    // Respect explicit aspect-ratio requests even when the prompt does not contain a format keyword.
    const ratioMatch = rawPrompt.match(/(?:aspect\s*ratio\s*)?(16\s*:\s*9|9\s*:\s*16|1\s*:\s*1)/i);
    if (ratioMatch && !/(logo|avatar|profile\s*picture|\bdp\b)/i.test(lowerPrompt)) {
      const ratio = ratioMatch[1].replace(/\s/g, "");
      if (ratio === "16:9") { width = 1280; height = 720; }
      else if (ratio === "9:16") { width = 720; height = 1280; }
      else { width = 1024; height = 1024; }
    }
    // Short, straightforward prompts do not need a second AI call. This avoids
    // spending up to three minutes refining a prompt before image generation starts.
    const needsPromptRefinement = rawPrompt.length > 180 || files.length > 0 ||
      /(?:logo|thumbnail|banner|poster|channel art|exact text|write .* on|likhna|naam|text:)/i.test(rawPrompt);
    let refinedPrompt = rawPrompt;
    if (needsPromptRefinement) {
      const refinementStartedAt = Date.now();
      console.info("IMAGE_PROMPT_REFINEMENT_STARTED", JSON.stringify({ requestId: imageRequestId, promptLength: rawPrompt.length }));
      refinedPrompt = await understandImagePrompt(rawPrompt, files.length > 0);
      console.info("IMAGE_PROMPT_REFINEMENT_FINISHED", JSON.stringify({ requestId: imageRequestId, durationMs: Date.now() - refinementStartedAt }));
    } else {
      console.info("IMAGE_PROMPT_REFINEMENT_SKIPPED", JSON.stringify({ requestId: imageRequestId, reason: "simple_prompt" }));
    }
    const sendImage = payload => sendGeneratedImage(res, payload, rawPrompt, width, height);
    let textPrompt = String(refinedPrompt || "").trim() + "\n\nNON-NEGOTIABLE ORIGINAL USER BRIEF: " + rawPrompt + "\nSUBJECT FIDELITY: Follow the original brief exactly. Do not add any person, woman, man, face, character, animal, object, logo, or scene unless explicitly requested. Never replace the requested subject with an unrelated portrait or stock-style image." + (width > height ? "\nLANDSCAPE COMPOSITION REQUIREMENT: Compose natively as a wide horizontal 16:9 image. Keep the entire main subject inside the central 70 percent width; extend environment naturally to both left and right edges. Do not create a square image, portrait image, poster, or vertical composition. The requested output canvas is " + width + "x" + height + " pixels." : "");
    if (/\b(?:youtube|yt)\s+channel\b/i.test(rawPrompt) && /\b(?:bana|banaa|banao|banado|bna|bnaa|create|make|design|generate)\b/i.test(rawPrompt)) {
      textPrompt += "\n\nYOUTUBE CHANNEL DESIGN MODE: The deliverable is the channel BRANDING DESIGN itself, not a photograph of a laptop, desktop, phone, browser, or YouTube website mockup. Create a clean, premium, flat/front-facing channel identity presentation: a cohesive banner design with a matching simple emblem/profile-logo treatment. Do not invent a channel name, niche, subscriber count, video titles, social handles, or fake analytics. If no name or niche is supplied, use abstract premium visual branding and leave the name area blank rather than making up words. ABSOLUTELY NO PEOPLE, HUMAN SILHOUETTES, WOMEN, MEN, FACES, SHADOW FIGURES, CHARACTERS OR PORTRAITS. No device frames, screenshots, interface mockups or fake channel data. Use only an empty haunted forest environment, moonlight, fog and trees. Render the exact supplied channel name SHARP, LARGE, CENTERED and spelled exactly as written. The title must sit inside the central YouTube safe area. Deliver finished banner artwork edge-to-edge.";
    }

    // GrexLabs keyless image gateway: free anonymous tier, capped at 100 requests/day/IP.
    // Treat it as a best-effort provider and fall through to existing providers on any failure.
    if (!files.length) {
      try {
        console.info("IMAGE_PROVIDER_STARTED", JSON.stringify({ requestId: imageRequestId, provider: "grexlabs-free" }));
        const freeResult = await generateGrexLabsImage(textPrompt, width, height);
        return await sendImage({ reply: "Image ready hai!", image: freeResult.image, mimeType: freeResult.mimeType, provider: "grexlabs-free" });
      } catch (grexError) {
        console.error("GrexLabs free image provider failed:", grexError.message || "unknown");
      }
    }

    // Prefer Gemini image models for detailed composition and text fidelity.
    // Use Cloudflare FLUX as a genuine fallback when Gemini is not configured.
    if (!API_KEY() && CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()) {
      try {
        const image = await generateCloudflareImage(textPrompt, files, width, height);
        return await sendImage({ reply: "Image ready hai!", image, mimeType: "image/png", provider: "flux-2-klein-fallback" });
      } catch (error) {
        console.error("Cloudflare image fallback failed:", error.message || "unknown");
      }
    }

    if (!API_KEY()) {
      if (files.length) return res.status(502).json({ error: "Reference-image generation is temporarily unavailable. Your original image was not replaced with an unrelated result." });
      if (REPLICATE_API_TOKEN()) {
        try {
          const image = await generateReplicateImage(textPrompt, width, height);
          return await sendImage({ reply: "Image ready hai!", image, mimeType: "image/png", provider: "replicate-flux-schnell" });
        } catch (replicateError) {
          console.error("Replicate image fallback failed:", replicateError.message || "unknown");
        }
      }
      try {
        const freeResult = await generateHordeImage(textPrompt, width, height, "unrequested people, random woman, random man, unrelated face, watermark, blurry, low quality");
        return await sendImage({ reply: "Image ready hai!", image: freeResult.image, mimeType: freeResult.mimeType, provider: "ai-horde-free", notice: "Generated using the free community image network." });
      } catch (hordeError) {
        console.error("AI Horde free image fallback failed:", hordeError.message || "unknown");
      }
      try {
        const freeResult = await generatePollinationsImage(textPrompt, width, height, "people, human, silhouette, shadow figure, woman, man, face, portrait, character, person, text artifacts, watermark, logo");
        return await sendImage({ reply: "Image ready hai!", image: freeResult.image, mimeType: freeResult.mimeType, provider: "pollinations-free-fallback", notice: "Free backup image provider used." });
      } catch (freeError) {
        console.error("Free Pollinations image fallback failed:", freeError.message || "unknown");
        return res.status(502).json({ error: "Free image providers are temporarily unavailable or rate-limited. Please retry shortly." });
      }
    }

    const input = [{ type: "text", text: textPrompt }];
    if (files[0]) input.push({ type: "image", mime_type: files[0].mimeType, data: files[0].data });
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY() },
          body: JSON.stringify({
            model: "gemini-3.1-flash-image", input,
            response_format: { type: "image", mime_type: "image/png", aspect_ratio: width > height ? "16:9" : height > width ? "9:16" : "1:1", image_size: "2K" }
          }),
          signal: AbortSignal.timeout(180000)
        });
        const data = await response.json();
        if (!response.ok) {
          const error = new Error(data.error?.message || data.message || "Gemini image request failed.");
          error.status = response.status; throw error;
        }
        const generated = data.output_image || data.steps?.flatMap(step => step.content || []).find(part => part.type === "image" && part.data);
        if (generated?.data) return await sendImage({ reply: "Image ready hai!", image: generated.data, mimeType: generated.mime_type || "image/png", provider: "gemini-image" });
        throw new Error("Gemini ne image return nahi ki.");
      } catch (error) {
        lastError = error;
        if (![429, 500, 502, 503, 504].includes(error.status) || attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
    }

    try {
      const parts = [{ text: textPrompt }];
      if (files[0]) parts.push({ inlineData: { mimeType: files[0].mimeType, data: files[0].data } });
      const backup = await geminiRequest("gemini-3-pro-image", {
        contents: [{ role: "user", parts }],
        generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: width > height ? "16:9" : height > width ? "9:16" : "1:1", imageSize: "2K" } }
      });
      const imagePart = backup.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data);
      if (imagePart?.inlineData?.data) return await sendImage({ reply: "Image ready hai!", image: imagePart.inlineData.data, mimeType: imagePart.inlineData.mimeType || "image/png", provider: "gemini-image-backup" });
      throw new Error("Backup model ne image return nahi ki.");
    } catch (backupError) {
      console.error("Gemini image models failed:", JSON.stringify({
        primaryStatus: lastError?.status || null, primaryError: lastError?.message || "unknown",
        backupStatus: backupError.status || null, backupError: backupError.message || "unknown"
      }));
      if (CLOUDFLARE_ACCOUNT_ID() && CLOUDFLARE_API_TOKEN()) {
        try {
          const image = await generateCloudflareImage(textPrompt, files, width, height);
          return await sendImage({ reply: "Image ready hai!", image, mimeType: "image/png", provider: "flux-2-klein-fallback" });
        } catch (cloudflareError) {
          console.error("Cloudflare image fallback failed:", cloudflareError.message || "unknown");
        }
      }
      if (!files.length) {
        if (REPLICATE_API_TOKEN()) {
          try {
            const image = await generateReplicateImage(textPrompt, width, height);
            return await sendImage({ reply: "Image ready hai!", image, mimeType: "image/png", provider: "replicate-flux-schnell" });
          } catch (replicateError) {
            console.error("Replicate image fallback failed:", replicateError.message || "unknown");
          }
        }
        try {
          const freeResult = await generateHordeImage(textPrompt, width, height, "unrequested people, random woman, random man, unrelated face, watermark, blurry, low quality");
          return await sendImage({ reply: "Image ready hai!", image: freeResult.image, mimeType: freeResult.mimeType, provider: "ai-horde-free", notice: "Gemini and Cloudflare were unavailable; free community image generation was used." });
        } catch (hordeError) {
          console.error("AI Horde free image fallback failed:", hordeError.message || "unknown");
        }
        try {
          const freeResult = await generatePollinationsImage(textPrompt, width, height);
          return await sendImage({ reply: "Image ready hai!", image: freeResult.image, mimeType: freeResult.mimeType, provider: "pollinations-free-fallback", notice: "Gemini and Cloudflare were unavailable; a free backup image provider was used." });
        } catch (freeError) {
          console.error("Pollinations image fallback failed:", freeError.message || "unknown");
        }
      }
      const status = backupError.status || lastError?.status || 502;
      const combinedError = String(lastError?.message || "") + " " + String(backupError.message || "");
      const isQuotaZero = /quota|limit:\s*0|free.?tier/i.test(combinedError);
      const message = isQuotaZero
        ? "Image banane wale AI provider ka free quota/usage limit abhi khatam ho gaya hai. Yeh chat ka error nahi hai. Text chat chal sakti hai, lekin image tabhi banegi jab Gemini ya backup image provider ki limit reset ho ya unki available capacity mile."
        : [429, 500, 502, 503, 504].includes(status)
          ? "Image provider abhi busy hai ya limit reach ho gayi hai. Thodi der baad try karein."
          : backupError.message || lastError?.message || "Image generation failed.";
      return res.status(status).json({ error: message });
    }
  } catch (error) {
    console.error("Image route error:", error.message);
    res.status(error.status || 500).json({ error: error.message || "Image generation failed." });
  }
});

registerConnectorRoutes(app);

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log("Nihal AI running on " + port);
  registerTelegramBotWebhook();
  // Run a quota-free production-path check after the HTTP server starts.
  fetch("http://127.0.0.1:" + port + "/api/diagnostics/image-ratio")
    .then(async response => {
      const result = await response.json();
      console.info("IMAGE_RATIO_SELF_TEST", JSON.stringify({ httpStatus: response.status, ...result }));
    })
    .catch(error => console.error("IMAGE_RATIO_SELF_TEST_FAILED", error.message || "unknown"));
});