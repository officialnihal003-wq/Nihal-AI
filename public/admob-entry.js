import { Capacitor } from '@capacitor/core';
import { AdMob, BannerAdSize, BannerAdPosition, BannerAdPluginEvents } from '@capacitor-community/admob';
const LIVE_BANNER_ID = 'ca-app-pub-3940256099942544/6300978111';
let started = false, attempts = 0, listenersReady = false;
async function report(event, detail = '') {
  const safeDetail = String(detail || '').slice(0, 450);
  console.info('[Nihal AI AdMob]', event, safeDetail);
  try { await fetch('/api/admob-diagnostic',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({event,detail:safeDetail,platform:Capacitor.getPlatform()}),keepalive:true}); } catch (_) {}
}
async function installListeners() {
  if (listenersReady) return;
  listenersReady = true;
  await AdMob.addListener(BannerAdPluginEvents.Loaded, () => report('banner_loaded'));
  await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, error => report('banner_failed_to_load', error?.message || JSON.stringify(error)));
  await AdMob.addListener(BannerAdPluginEvents.SizeChanged, size => report('banner_size_changed', JSON.stringify(size)));
}
async function startNihalAdMob() {
  if (started) return;
  if (!Capacitor.isNativePlatform()) { await report('skipped_not_native','Capacitor native bridge not detected'); return; }
  started = true; attempts += 1;
  try {
    await report('starting','attempt '+attempts);
    let consent = await AdMob.requestConsentInfo();
    if (consent.isConsentFormAvailable && String(consent.status).toUpperCase().includes('REQUIRED')) consent = await AdMob.showConsentForm();
    const consentStatus = String(consent.status || '').toUpperCase();
    const canRequestAds = consent.canRequestAds === true || consentStatus === 'NOT_REQUIRED';
    if (!canRequestAds) { started=false; await report('blocked_by_consent',JSON.stringify({status:consent.status,canRequestAds:consent.canRequestAds})); return; }
    await report('consent_cleared',JSON.stringify({status:consent.status,canRequestAds}));
    await installListeners();
    await new Promise(resolve => setTimeout(resolve, 1800));
    await AdMob.initialize();
    await AdMob.showBanner({adId:LIVE_BANNER_ID,adSize:BannerAdSize.ADAPTIVE_BANNER,position:BannerAdPosition.BOTTOM_CENTER,margin:0});
    await report('banner_request_submitted','live ad unit configured');
  } catch (error) {
    started=false; await report('startup_error',error?.message || String(error));
    if (attempts < 3) setTimeout(startNihalAdMob,3500);
  }
}
function boot(){setTimeout(startNihalAdMob,1800);}
if(document.readyState==='complete'||document.readyState==='interactive')boot();
else window.addEventListener('DOMContentLoaded',boot,{once:true});
