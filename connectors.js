const crypto = require("crypto");

const providers = {
  github: { client: () => process.env.GITHUB_CLIENT_ID, secret: () => process.env.GITHUB_CLIENT_SECRET },
  google: { client: () => process.env.GOOGLE_CLIENT_ID, secret: () => process.env.GOOGLE_CLIENT_SECRET },
  instagram: { client: () => process.env.META_APP_ID, secret: () => process.env.META_APP_SECRET }
};
const callback = p => "https://nihal-ai-node.onrender.com/api/connectors/" + p + "/callback";
const key = () => {
  const value = Buffer.from(process.env.CONNECTOR_ENCRYPTION_KEY || "", "base64url");
  if (value.length !== 32) throw new Error("Connector encryption key is not configured.");
  return value;
};
function seal(value) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
function open(value) {
  try {
    const b = Buffer.from(value, "base64url");
    const d = crypto.createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
  } catch { return null; }
}
function cookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
function setCookie(res, name, value, age = 2592000) {
  res.append("Set-Cookie", name + "=" + encodeURIComponent(value) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age);
}
function clearCookie(res, name) {
  res.append("Set-Cookie", name + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
}
function stateFor(provider) {
  const payload = provider + "." + crypto.randomBytes(24).toString("hex");
  return payload + "." + crypto.createHmac("sha256", key()).update(payload).digest("hex");
}
function validState(value, provider) {
  const p = String(value || "").split(".");
  if (p.length !== 3 || p[0] !== provider) return false;
  const expected = crypto.createHmac("sha256", key()).update(p[0] + "." + p[1]).digest("hex");
  return p[2].length === expected.length && crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(expected));
}
function tokenFor(req, p) { return open(cookie(req, "nihal_conn_" + p)); }
async function jsonFetch(url, options = {}) {
  const r = await fetch(url, { ...options, signal: AbortSignal.timeout(25000) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || data.error_description || data.message || "Connected app request failed.");
  return data;
}
async function googleAccess(req) {
  const t = tokenFor(req, "google");
  if (!t?.refreshToken) throw new Error("Google account is not connected.");
  const c = providers.google;
  const d = await jsonFetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.client(), client_secret: c.secret(), refresh_token: t.refreshToken, grant_type: "refresh_token" })
  });
  return d.access_token;
}

function registerConnectorRoutes(app) {
  app.get("/api/connectors/catalog", (_req, res) => res.json([
    { id: "github", name: "GitHub", description: "Repositories, code, commits, issues and pull requests." },
    { id: "google", name: "Google Account", description: "Gmail, Drive, Calendar and YouTube in one connection." },
    { id: "instagram", name: "Instagram", description: "Professional account insights, publishing and comments." }
  ]));
  app.get("/api/connectors/status", (req, res) => {
    const result = {};
    for (const p of Object.keys(providers)) {
      const c = providers[p], t = tokenFor(req, p);
      result[p] = { configured: Boolean(c.client() && c.secret() && process.env.CONNECTOR_ENCRYPTION_KEY), connected: Boolean(t && (t.accessToken || t.refreshToken)), account: t?.account || null };
    }
    res.json(result);
  });
  app.get("/api/connectors/:provider/connect", (req, res) => {
    const p = req.params.provider, c = providers[p];
    if (!c) return res.status(404).json({ error: "Connector not found." });
    if (!c.client() || !c.secret() || !process.env.CONNECTOR_ENCRYPTION_KEY) return res.status(503).json({ error: "Provider OAuth credentials are not configured yet." });
    const state = stateFor(p);
    setCookie(res, "nihal_oauth_state", state, 600);
    let u;
    if (p === "github") {
      u = new URL("https://github.com/login/oauth/authorize");
      u.search = new URLSearchParams({ client_id: c.client(), redirect_uri: callback(p), scope: "repo read:user user:email", state }).toString();
    } else if (p === "google") {
      u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      u.search = new URLSearchParams({
        client_id: c.client(), redirect_uri: callback(p), response_type: "code", access_type: "offline",
        prompt: "consent", include_granted_scopes: "true", state,
        scope: ["openid", "email", "profile", "https://www.googleapis.com/auth/youtube.readonly",
          "https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send",
          "https://www.googleapis.com/auth/drive.readonly", "https://www.googleapis.com/auth/calendar.events"].join(" ")
      }).toString();
    } else {
      u = new URL("https://www.instagram.com/oauth/authorize");
      u.search = new URLSearchParams({
        client_id: c.client(), redirect_uri: callback(p), response_type: "code",
        scope: "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments", state
      }).toString();
    }
    res.redirect(u.toString());
  });
  app.get("/api/connectors/:provider/callback", async (req, res) => {
    const p = req.params.provider, c = providers[p], state = String(req.query.state || "");
    const saved = cookie(req, "nihal_oauth_state");
    clearCookie(res, "nihal_oauth_state");
    if (!c || !validState(state, p) || state !== saved) return res.redirect("/?connector_error=invalid_state");
    if (req.query.error || !req.query.code) return res.redirect("/?connector_error=authorization_denied");
    try {
      const redirect_uri = callback(p);
      let token = {};
      if (p === "github") {
        const d = await jsonFetch("https://github.com/login/oauth/access_token", {
          method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: c.client(), client_secret: c.secret(), code: req.query.code, redirect_uri, state })
        });
        const user = await jsonFetch("https://api.github.com/user", { headers: { Authorization: "Bearer " + d.access_token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
        token = { accessToken: d.access_token, account: user.login, connectedAt: Date.now() };
      } else if (p === "google") {
        const d = await jsonFetch("https://oauth2.googleapis.com/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ code: req.query.code, client_id: c.client(), client_secret: c.secret(), redirect_uri, grant_type: "authorization_code" })
        });
        if (!d.refresh_token) throw new Error("Google refresh token missing; revoke Nihal AI access in Google Account and reconnect.");
        let user = {};
        try { user = await jsonFetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: "Bearer " + d.access_token } }); } catch {}
        token = { refreshToken: d.refresh_token, account: user.email || "Google account", connectedAt: Date.now() };
      } else {
        const d = await jsonFetch("https://api.instagram.com/oauth/access_token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: c.client(), client_secret: c.secret(), grant_type: "authorization_code", redirect_uri, code: req.query.code })
        });
        const long = await jsonFetch("https://graph.instagram.com/access_token?" + new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: c.secret(), access_token: d.access_token }));
        token = { accessToken: long.access_token, account: String(d.user_id || ""), expiresAt: Date.now() + Number(long.expires_in || 5184000) * 1000, connectedAt: Date.now() };
      }
      setCookie(res, "nihal_conn_" + p, seal(token));
      res.redirect("/?connector_connected=" + p);
    } catch (e) {
      console.error("OAuth callback failed:", p, e.message);
      res.redirect("/?connector_error=" + p);
    }
  });
  app.post("/api/connectors/:provider/disconnect", (req, res) => {
    const p = req.params.provider;
    if (!providers[p]) return res.status(404).json({ error: "Connector not found." });
    clearCookie(res, "nihal_conn_" + p);
    res.json({ ok: true, connected: false });
  });
  app.get("/api/connectors/github/repos", async (req, res) => {
    try {
      const t = tokenFor(req, "github");
      if (!t?.accessToken) return res.status(401).json({ error: "GitHub is not connected." });
      const d = await jsonFetch("https://api.github.com/user/repos?sort=updated&per_page=50", { headers: { Authorization: "Bearer " + t.accessToken, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
      res.json({ repositories: d.map(x => ({ name: x.full_name, private: x.private, url: x.html_url, defaultBranch: x.default_branch })) });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/connectors/google/youtube/channel", async (req, res) => {
    try { const a = await googleAccess(req); const d = await jsonFetch("https://youtube.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", { headers: { Authorization: "Bearer " + a } }); res.json({ channel: d.items?.[0] || null }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/connectors/google/drive/search", async (req, res) => {
    try {
      const a = await googleAccess(req), q = String(req.query.q || "").slice(0, 120);
      const query = q ? "name contains '" + q.replace(/'/g, "\\'") + "' and trashed=false" : "trashed=false";
      const d = await jsonFetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({ q: query, pageSize: "30", fields: "files(id,name,mimeType,modifiedTime,webViewLink)" }), { headers: { Authorization: "Bearer " + a } });
      res.json({ files: d.files || [] });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/connectors/google/calendar/events", async (req, res) => {
    try { const a = await googleAccess(req); const d = await jsonFetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?" + new URLSearchParams({ maxResults: "25", orderBy: "startTime", singleEvents: "true", timeMin: new Date().toISOString() }), { headers: { Authorization: "Bearer " + a } }); res.json({ events: d.items || [] }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/connectors/google/gmail/messages", async (req, res) => {
    try { const a = await googleAccess(req); const d = await jsonFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20", { headers: { Authorization: "Bearer " + a } }); res.json({ messages: d.messages || [] }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/connectors/instagram/account", async (req, res) => {
    try { const t = tokenFor(req, "instagram"); if (!t?.accessToken) return res.status(401).json({ error: "Instagram is not connected." }); const d = await jsonFetch("https://graph.instagram.com/me?fields=id,username,account_type,media_count", { headers: { Authorization: "Bearer " + t.accessToken } }); res.json({ account: d }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
}

const connectorFunctionDeclarations = [
  { name: "list_github_repositories", description: "List repositories available to the connected GitHub account.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "get_youtube_channel", description: "Get the connected YouTube channel profile and statistics.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "search_google_drive", description: "Search files in the connected Google Drive by name.", parameters: { type: "OBJECT", properties: { query: { type: "STRING", description: "Words in the file name to search for." } }, required: ["query"] } },
  { name: "list_google_calendar_events", description: "List upcoming events in the connected primary Google Calendar.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "list_gmail_messages", description: "List recent messages in the connected Gmail inbox.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "get_instagram_account", description: "Get the connected Instagram professional account profile.", parameters: { type: "OBJECT", properties: {}, required: [] } }
];
async function runConnectorTool(req, name, args = {}) {
  if (name === "list_github_repositories") {
    const t = tokenFor(req, "github");
    if (!t?.accessToken) return { connected: false, message: "GitHub is not connected yet." };
    const d = await jsonFetch("https://api.github.com/user/repos?sort=updated&per_page=30", { headers: { Authorization: "Bearer " + t.accessToken, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
    return { repositories: d.map(x => ({ name: x.full_name, private: x.private, url: x.html_url, defaultBranch: x.default_branch })) };
  }
  if (name === "get_youtube_channel") {
    const a = await googleAccess(req);
    const d = await jsonFetch("https://youtube.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", { headers: { Authorization: "Bearer " + a } });
    return { channel: d.items?.[0] || null };
  }
  if (name === "search_google_drive") {
    const a = await googleAccess(req), q = String(args.query || "").slice(0, 120);
    const query = q ? "name contains '" + q.replace(/'/g, "\\'") + "' and trashed=false" : "trashed=false";
    const d = await jsonFetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({ q: query, pageSize: "20", fields: "files(id,name,mimeType,modifiedTime,webViewLink)" }), { headers: { Authorization: "Bearer " + a } });
    return { files: d.files || [] };
  }
  if (name === "list_google_calendar_events") {
    const a = await googleAccess(req);
    const d = await jsonFetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?" + new URLSearchParams({ maxResults: "20", orderBy: "startTime", singleEvents: "true", timeMin: new Date().toISOString() }), { headers: { Authorization: "Bearer " + a } });
    return { events: (d.items || []).map(x => ({ summary: x.summary, start: x.start, end: x.end, location: x.location, htmlLink: x.htmlLink })) };
  }
  if (name === "list_gmail_messages") {
    const a = await googleAccess(req);
    const list = await jsonFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10", { headers: { Authorization: "Bearer " + a } });
    const messages = [];
    for (const item of (list.messages || []).slice(0, 10)) {
      const m = await jsonFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(item.id) + "?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date", { headers: { Authorization: "Bearer " + a } });
      const h = Object.fromEntries((m.payload?.headers || []).map(x => [x.name.toLowerCase(), x.value]));
      messages.push({ id: m.id, snippet: m.snippet, subject: h.subject || "", from: h.from || "", date: h.date || "" });
    }
    return { messages };
  }
  if (name === "get_instagram_account") {
    const t = tokenFor(req, "instagram");
    if (!t?.accessToken) return { connected: false, message: "Instagram is not connected yet." };
    return { account: await jsonFetch("https://graph.instagram.com/me?fields=id,username,account_type,media_count", { headers: { Authorization: "Bearer " + t.accessToken } }) };
  }
  return { error: "Unknown connector action." };
}

module.exports = { registerConnectorRoutes, connectorFunctionDeclarations, runConnectorTool };
