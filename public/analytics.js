(function(){
  const ADMIN_EMAIL="officialnihal003@gmail.com";
  const key="nihal-ai-visitor-id", sessionKey="nihal-ai-session-id", firstOpenKey="nihal-ai-first-open";
  const makeId=()=>((crypto&&crypto.randomUUID)?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2));
  function id(k){let v=localStorage.getItem(k);if(!v){v=makeId();localStorage.setItem(k,v);}return v;}
  const visitor=id(key), session=id(sessionKey);
  let client=null, ready=false;
  const pending=[];
  let authAccessToken=null, firstOpenPending=false;
  function notifyAdmin(event,token){if(!token)return;fetch("/api/admin-notify",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+token},body:JSON.stringify({event})}).catch(()=>{});}
  const platform=/Android/i.test(navigator.userAgent)?"android":/iPhone|iPad/i.test(navigator.userAgent)?"ios":"web";
  async function init(){
    try{
      const c=await fetch("/api/config",{cache:"no-store"}).then(r=>r.json());
      if(!c.supabaseUrl||!c.supabaseAnonKey||!window.supabase?.createClient){console.warn("Nihal AI analytics: Supabase config missing.");return;}
      client=window.supabase.createClient(c.supabaseUrl,c.supabaseAnonKey,{auth:{persistSession:true,autoRefreshToken:true}});
      ready=true;
      await flush();
      track("page_view");
      // Record authenticated sign-ins and distinguish newly created accounts.
      client.auth.onAuthStateChange((event, session) => {
        authAccessToken=session?.access_token||null;
        if(firstOpenPending&&authAccessToken){firstOpenPending=false;notifyAdmin("app_first_open",authAccessToken);}
        if (event !== "SIGNED_IN" || !session?.user?.id) return;
        const user = session.user;
        const eventKey = "nihal-ai-auth-event:" + user.id + ":" + session.access_token.slice(-12);
        if (sessionStorage.getItem(eventKey)) return;
        sessionStorage.setItem(eventKey, "1");
        const createdAt = Date.parse(user.created_at || "");
        const isNew = Number.isFinite(createdAt) && Date.now() - createdAt < 3 * 60 * 1000;
        const authEvent=isNew ? "user_signup" : "user_login";
        track(authEvent, { provider: user.app_metadata?.provider || "email" });
        notifyAdmin(authEvent,session.access_token);
      });
      client.auth.getSession().then(({data})=>{authAccessToken=data?.session?.access_token||authAccessToken;if(firstOpenPending&&authAccessToken){firstOpenPending=false;notifyAdmin("app_first_open",authAccessToken);}}).catch(()=>{});
      if(!localStorage.getItem(firstOpenKey)){localStorage.setItem(firstOpenKey,"1");track("app_first_open");firstOpenPending=true;}
      const original=window.fetch.bind(window);
      window.fetch=function(input,init){
        const url=typeof input==="string"?input:(input&&input.url)||"";
        const method=String((init&&init.method)||(input&&input.method)||"GET").toUpperCase();
        const promise=original(input,init);
        if(method==="POST"&&/^\/api\/(chat|image|video|tts)(?:\?|$)/.test(url)){
          promise.then(r=>{if(r.ok)track(({chat:"chat_use",image:"image_use",video:"video_use",tts:"voice_use"})[url.split("/")[2]]);}).catch(()=>{});
        }
        return promise;
      };
      document.addEventListener("click",e=>{
        const a=e.target.closest("[data-ad-click]");
        if(a)track("ad_click",{placement:a.getAttribute("data-ad-click")||"unknown"});
      },true);
      document.querySelectorAll("[data-ad-impression]").forEach(el=>{
        if("IntersectionObserver" in window){
          const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){track("ad_impression",{placement:el.getAttribute("data-ad-impression")||"unknown"});observer.unobserve(el);}}),{threshold:.5});
          observer.observe(el);
        }
      });
    }catch(e){console.warn("Nihal AI analytics init failed:",e.message);}
  }
  async function flush(){
    if(!ready||!client||!pending.length)return;
    const batch=pending.splice(0,pending.length);
    const {error}=await client.from("analytics_events").insert(batch);
    if(error){pending.unshift(...batch);console.warn("Analytics table setup pending:",error.message);}
  }
  function track(type,metadata={}){
    const row={event_type:type,visitor_id:visitor,session_id:session,page_path:location.pathname,platform,metadata};
    if(!ready||!client){pending.push(row);return;}
    client.from("analytics_events").insert(row).then(({error})=>{if(error)console.warn("Analytics event failed:",error.message);});
  }
  window.NihalAnalytics={track};
  init();
})();