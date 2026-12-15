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


const pendingConnectorActions = new Map();
function pendingId(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === "nihal_pending_action") return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
function setPendingCookie(res, id) {
  res.append("Set-Cookie", "nihal_pending_action=" + encodeURIComponent(id) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600");
}
function clearPendingCookie(res) {
  res.append("Set-Cookie", "nihal_pending_action=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
}
function stageAction(req, res, action) {
  const id = crypto.randomBytes(18).toString("hex");
  pendingConnectorActions.set(id, { action, createdAt: Date.now() });
  setPendingCookie(res, id);
  return { pendingConfirmation: true, action: action.type, preview: action.preview, message: "Nothing has been changed or sent yet. Review this preview and explicitly reply CONFIRM to execute it, or CANCEL to discard it." };
}
async function executePending(req, res) {
  const id = pendingId(req), pending = pendingConnectorActions.get(id);
  if (!id || !pending || Date.now() - pending.createdAt > 10 * 60 * 1000) {
    clearPendingCookie(res);
    return { success: false, message: "There is no valid pending action. Prepare it again." };
  }
  const a = pending.action;
  try {
    let result;
    if (a.type === "github_file") {
      const t = tokenFor(req, "github");
      if (!t?.accessToken) throw new Error("GitHub is no longer connected.");
      const api = "https://api.github.com/repos/" + encodeURIComponent(a.owner) + "/" + encodeURIComponent(a.repo) + "/contents/" + a.path.split("/").map(encodeURIComponent).join("/");
      let existing = null;
      try { existing = await jsonFetch(api + "?ref=" + encodeURIComponent(a.branch), { headers: { Authorization: "Bearer " + t.accessToken, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } }); } catch {}
      const payload = { message: a.message, content: Buffer.from(a.content, "utf8").toString("base64"), branch: a.branch };
      if (existing?.sha) payload.sha = existing.sha;
      result = await jsonFetch(api, { method: "PUT", headers: { Authorization: "Bearer " + t.accessToken, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      result = { commit: result.commit?.html_url, file: result.content?.html_url, sha: result.commit?.sha };
    } else if (a.type === "gmail_send") {
      const access = await googleAccess(req);
      const raw = ["To: " + a.to, "Subject: " + a.subject, "Content-Type: text/plain; charset=UTF-8", "", a.body].join("\r\n");
      const encoded = Buffer.from(raw, "utf8").toString("base64url");
      result = await jsonFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" }, body: JSON.stringify({ raw: encoded }) });
      result = { messageId: result.id, threadId: result.threadId, sent: true };
    } else if (a.type === "calendar_event") {
      const access = await googleAccess(req);
      result = await jsonFetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", { method: "POST", headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" }, body: JSON.stringify({ summary: a.summary, description: a.description || "", start: { dateTime: a.start, timeZone: a.timeZone || "Asia/Kolkata" }, end: { dateTime: a.end, timeZone: a.timeZone || "Asia/Kolkata" }, location: a.location || "" }) });
      result = { id: result.id, htmlLink: result.htmlLink, summary: result.summary, created: true };
    } else if (a.type === "instagram_publish") {
      const t = tokenFor(req, "instagram");
      if (!t?.accessToken) throw new Error("Instagram is no longer connected.");
      const accountId = a.accountId;
      const container = await jsonFetch("https://graph.instagram.com/" + encodeURIComponent(accountId) + "/media", { method: "POST", headers: { Authorization: "Bearer " + t.accessToken, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ image_url: a.imageUrl, caption: a.caption }) });
      result = await jsonFetch("https://graph.instagram.com/" + encodeURIComponent(accountId) + "/media_publish", { method: "POST", headers: { Authorization: "Bearer " + t.accessToken, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ creation_id: container.id }) });
      result = { id: result.id, published: true };
    } else throw new Error("Unknown pending action.");
    pendingConnectorActions.delete(id);
    clearPendingCookie(res);
    return { success: true, action: a.type, result };
  } catch (error) {
    return { success: false, action: a.type, message: error.message || "Action failed. The pending action remains available for retry." };
  }
}

const connectorFunctionDeclarations = [
  { name: "list_github_repositories", description: "List repositories available to the connected GitHub account.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "get_youtube_channel", description: "Get the connected YouTube channel profile and statistics.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "list_youtube_videos", description: "List recent uploads from the connected YouTube channel with views and links.", parameters: { type: "OBJECT", properties: { limit: { type: "INTEGER", description: "Number of videos, maximum 20." } }, required: [] } },
  { name: "search_google_drive", description: "Search files in the connected Google Drive by name.", parameters: { type: "OBJECT", properties: { query: { type: "STRING", description: "Words in the file name to search for." } }, required: ["query"] } },
  { name: "read_google_drive_text_file", description: "Read a text file or export a Google Doc as plain text using its Drive file ID.", parameters: { type: "OBJECT", properties: { fileId: { type: "STRING" } }, required: ["fileId"] } },
  { name: "list_google_calendar_events", description: "List upcoming events in the connected primary Google Calendar.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "list_gmail_messages", description: "List recent messages in the connected Gmail inbox.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "read_gmail_message", description: "Read the subject, sender and body of a Gmail message by its message ID.", parameters: { type: "OBJECT", properties: { messageId: { type: "STRING" } }, required: ["messageId"] } },
  { name: "get_instagram_account", description: "Get the connected Instagram professional account profile.", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "list_instagram_media", description: "List recent posts and reels from the connected Instagram professional account.", parameters: { type: "OBJECT", properties: { limit: { type: "INTEGER" } }, required: [] } },

  { name: "prepare_github_file_change", description: "Prepare but do NOT yet commit a file change to an authorized GitHub repository. Always show the exact file path, branch, commit message and content summary; ask the user to reply CONFIRM before execution.", parameters: { type: "OBJECT", properties: { owner: { type: "STRING" }, repo: { type: "STRING" }, path: { type: "STRING" }, branch: { type: "STRING" }, message: { type: "STRING" }, content: { type: "STRING" } }, required: ["owner", "repo", "path", "branch", "message", "content"] } },
  { name: "prepare_gmail_send", description: "Prepare a Gmail message but do NOT send it yet. Show recipient, subject and body preview; require explicit CONFIRM in a later user message.", parameters: { type: "OBJECT", properties: { to: { type: "STRING" }, subject: { type: "STRING" }, body: { type: "STRING" } }, required: ["to", "subject", "body"] } },
  { name: "prepare_calendar_event", description: "Prepare a Google Calendar event but do NOT create it yet. Show summary, start/end, timezone and require explicit CONFIRM in a later user message.", parameters: { type: "OBJECT", properties: { summary: { type: "STRING" }, description: { type: "STRING" }, start: { type: "STRING" }, end: { type: "STRING" }, timeZone: { type: "STRING" }, location: { type: "STRING" } }, required: ["summary", "start", "end"] } },
  { name: "prepare_instagram_publish", description: "Prepare an Instagram image post but do NOT publish it yet. Image URL must be publicly accessible HTTPS. Show image URL and caption; require explicit CONFIRM in a later user message.", parameters: { type: "OBJECT", properties: { imageUrl: { type: "STRING" }, caption: { type: "STRING" } }, required: ["imageUrl", "caption"] } },
  { name: "confirm_pending_action", description: "Execute the one pending external write action only when the current user message explicitly confirms it (for example CONFIRM, yes send it, publish it, create it, commit it).", parameters: { type: "OBJECT", properties: {}, required: [] } },
  { name: "cancel_pending_action", description: "Discard the pending external write action without executing it.", parameters: { type: "OBJECT", properties: {}, required: [] } },
 ];
async function runConnectorTool(req, name, args = {}, res, allowConfirmation = false) {
  if (name === "prepare_github_file_change") {
    const owner=String(args.owner||"").trim(), repo=String(args.repo||"").trim(), path=String(args.path||"").trim(), branch=String(args.branch||"main").trim(), message=String(args.message||"").trim(), content=String(args.content||"");
    if(!/^[A-Za-z0-9_.-]{1,100}$/.test(owner)||!/^[A-Za-z0-9_.-]{1,100}$/.test(repo)||!path||path.startsWith("/")||path.split("/").some(x=>!x||x===".."||x==="." )||content.length>120000)throw new Error("Invalid GitHub file change or content too large.");
    if(!tokenFor(req,"github")?.accessToken)throw new Error("Connect GitHub first.");
    return stageAction(req,res,{type:"github_file",owner,repo,path,branch,message,content,preview:{repository:owner+"/"+repo,file:path,branch,commitMessage:message,contentCharacters:content.length}});
  }
  if (name === "prepare_gmail_send") {
    const to=String(args.to||"").trim(),subject=String(args.subject||"").trim(),body=String(args.body||"");
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)||!subject||!body||body.length>30000)throw new Error("Provide a valid recipient, subject and message body.");
    if(!tokenFor(req,"google")?.refreshToken)throw new Error("Connect Google first.");
    return stageAction(req,res,{type:"gmail_send",to,subject,body,preview:{to,subject,body:body.slice(0,1800)}});
  }
  if (name === "prepare_calendar_event") {
    const summary=String(args.summary||"").trim(),start=String(args.start||""),end=String(args.end||""),timeZone=String(args.timeZone||"Asia/Kolkata");
    if(!summary||!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end))||Date.parse(end)<=Date.parse(start))throw new Error("Provide a valid event title and ISO start/end date-time.");
    if(!tokenFor(req,"google")?.refreshToken)throw new Error("Connect Google first.");
    return stageAction(req,res,{type:"calendar_event",summary,description:String(args.description||""),start,end,timeZone,location:String(args.location||""),preview:{summary,start,end,timeZone,location:String(args.location||"")}});
  }
  if (name === "prepare_instagram_publish") {
    const imageUrl=String(args.imageUrl||"").trim(),caption=String(args.caption||"");
    if(!/^https:\/\//i.test(imageUrl)||imageUrl.length>2000||caption.length>2200)throw new Error("Instagram image must be a public HTTPS URL; caption must be under 2,200 characters.");
    if(!tokenFor(req,"instagram")?.accessToken)throw new Error("Connect Instagram first.");
    const account=await jsonFetch("https://graph.instagram.com/me?fields=id,username",{headers:{Authorization:"Bearer "+tokenFor(req,"instagram").accessToken}});
    return stageAction(req,res,{type:"instagram_publish",accountId:account.id,imageUrl,caption,preview:{account:account.username||account.id,imageUrl,caption}});
  }
  if (name === "confirm_pending_action") {
    if(!allowConfirmation) return {success:false,message:"The user has not explicitly confirmed this pending action in the current message. Ask them to reply CONFIRM."};
    return executePending(req,res);
  }
  if (name === "cancel_pending_action") {
    const id=pendingId(req); if(id)pendingConnectorActions.delete(id);clearPendingCookie(res);return {cancelled:true,message:"Pending action discarded; nothing was changed."};
  }
  if (name === "list_github_repositories") {
    const t = tokenFor(req, "github");
    if (!t?.accessToken) return { connected: false, message: "GitHub is not connected yet." };
    const d = await jsonFetch("https://api.github.com/user/repos?sort=updated&per_page=30", { headers: { Authorization: "Bearer " + t.accessToken, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
    return { repositories: d.map(x => ({ name: x.full_name, private: x.private, url: x.html_url, defaultBranch: x.default_branch })) };
  }
  if (name === "list_youtube_videos") {
    const a = await googleAccess(req), channel = await jsonFetch("https://youtube.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true", { headers: { Authorization: "Bearer " + a } });
    const uploads = channel.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) return { videos: [] };
    const limit = Math.max(1, Math.min(20, Number(args.limit) || 10));
    const playlist = await jsonFetch("https://youtube.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=" + encodeURIComponent(uploads) + "&maxResults=" + limit, { headers: { Authorization: "Bearer " + a } });
    const ids = (playlist.items || []).map(x => x.contentDetails?.videoId).filter(Boolean);
    let stats = {};
    if (ids.length) { const v = await jsonFetch("https://youtube.googleapis.com/youtube/v3/videos?part=statistics&id=" + ids.join(","), { headers: { Authorization: "Bearer " + a } }); stats = Object.fromEntries((v.items || []).map(x => [x.id, x.statistics])); }
    return { videos: (playlist.items || []).map(x => ({ id: x.contentDetails?.videoId, title: x.snippet?.title, publishedAt: x.contentDetails?.videoPublishedAt, url: "https://youtu.be/" + x.contentDetails?.videoId, statistics: stats[x.contentDetails?.videoId] || {} })) };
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
  if (name === "read_google_drive_text_file") {
    const a = await googleAccess(req), id = String(args.fileId || "").trim();
    if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new Error("Invalid Google Drive file ID.");
    const meta = await jsonFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "?fields=id,name,mimeType", { headers: { Authorization: "Bearer " + a } });
    let url = "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "?alt=media";
    if (meta.mimeType === "application/vnd.google-apps.document") url = "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "/export?mimeType=text/plain";
    const response = await fetch(url, { headers: { Authorization: "Bearer " + a }, signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw new Error("Drive file could not be downloaded or exported.");
    const text = (await response.text()).slice(0, 16000);
    if (meta.mimeType.startsWith("application/vnd.google-apps.") && meta.mimeType !== "application/vnd.google-apps.document") throw new Error("This Google file type is not supported for text reading yet.");
    return { name: meta.name, mimeType: meta.mimeType, text };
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
  if (name === "read_gmail_message") {
    const a = await googleAccess(req), id = String(args.messageId || "").trim();
    if (!id) throw new Error("Gmail message ID is required.");
    const m = await jsonFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(id) + "?format=full", { headers: { Authorization: "Bearer " + a } });
    const headers = Object.fromEntries((m.payload?.headers || []).map(x => [x.name.toLowerCase(), x.value]));
    function decodeParts(part) {
      let out = "";
      if (part.body?.data) out += Buffer.from(part.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      for (const child of part.parts || []) out += decodeParts(child);
      return out;
    }
    const body = decodeParts(m.payload || {}).slice(0, 12000);
    return { id: m.id, subject: headers.subject || "", from: headers.from || "", date: headers.date || "", snippet: m.snippet, body };
  }
  if (name === "get_instagram_account") {
    const t = tokenFor(req, "instagram");
    if (!t?.accessToken) return { connected: false, message: "Instagram is not connected yet." };
    return { account: await jsonFetch("https://graph.instagram.com/me?fields=id,username,account_type,media_count", { headers: { Authorization: "Bearer " + t.accessToken } }) };
  }
  if (name === "list_instagram_media") {
    const t = tokenFor(req, "instagram");
    if (!t?.accessToken) throw new Error("Connect Instagram first.");
    const limit = Math.max(1, Math.min(20, Number(args.limit) || 10));
    const d = await jsonFetch("https://graph.instagram.com/me/media?" + new URLSearchParams({ fields: "id,caption,media_type,permalink,timestamp,thumbnail_url,media_url", limit: String(limit) }), { headers: { Authorization: "Bearer " + t.accessToken } });
    return { media: d.data || [] };
  }
  return { error: "Unknown connector action." };
}

module.exports = { registerConnectorRoutes, connectorFunctionDeclarations, runConnectorTool };
