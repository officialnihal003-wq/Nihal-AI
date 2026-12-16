import { Capacitor } from '@capacitor/core';
import { AdMob, NativeAdFeed, NativeAdPluginEvents, NativeAdTemplate } from '@capacitor-community/admob';

const NATIVE_AD_UNIT_ID = 'ca-app-pub-4744014068555059/5391484825';
const FEED_ID = 'nihal-chat-feed';
let started = false;
let attempts = 0;

async function report(event, detail = '') {
  const safeDetail = String(detail || '').slice(0, 450);
  console.info('[Nihal AI AdMob]', event, safeDetail);
  if (/failed|error|blocked/i.test(event)) {
    const statusEl = document.getElementById('status');
    if (statusEl) statusEl.textContent = 'AdMob: ' + event + (safeDetail ? ' · ' + safeDetail : '');
  }
  try {
    await fetch('/api/admob-diagnostic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, detail: safeDetail, platform: Capacitor.getPlatform() }),
      keepalive: true
    });
  } catch (_) {}
}

async function startNihalAdMob() {
  if (started) return;
  if (!Capacitor.isNativePlatform()) {
    await report('skipped_not_native', 'Native AdMob feed is Android/iOS only; web preview does not request ads.');
    return;
  }

  started = true;
  attempts += 1;
  try {
    await report('starting_native_ads', 'attempt ' + attempts);

    let consent = await AdMob.requestConsentInfo();
    if (consent.isConsentFormAvailable && String(consent.status).toUpperCase().includes('REQUIRED')) {
      consent = await AdMob.showConsentForm();
    }

    const status = String(consent.status || '').toUpperCase();
    const canRequestAds = consent.canRequestAds === true || status === 'NOT_REQUIRED';
    if (!canRequestAds) {
      started = false;
      await report('blocked_by_consent', JSON.stringify({ status: consent.status, canRequestAds }));
      return;
    }

    await AdMob.initialize();
    const feed = await NativeAdFeed.create({
      feedId: FEED_ID,
      adId: NATIVE_AD_UNIT_ID,
      template: NativeAdTemplate.Medium,
      isTesting: false,
      androidScrollSnapshot: true,
      style: {
        backgroundColor: '#192638',
        cornerRadius: 16,
        headlineColor: '#f5f8ff',
        bodyColor: '#b8c7da',
        callToActionBackgroundColor: '#8ab4f8',
        callToActionTextColor: '#101827'
      }
    });
    await feed.addListener(NativeAdPluginEvents.Loaded, event => report('native_ad_loaded', JSON.stringify({ slotKey: event.slotKey })));
    await feed.addListener(NativeAdPluginEvents.FailedToLoad, event => report('native_ad_failed_to_load', JSON.stringify({ slotKey: event.slotKey, message: event.message })));
    await feed.addListener(NativeAdPluginEvents.AdImpression, event => report('native_ad_impression', JSON.stringify({ slotKey: event.slotKey })));
    await feed.addListener(NativeAdPluginEvents.AdPaid, event => report('native_ad_paid', JSON.stringify({ slotKey: event.slotKey, valueMicros: event.valueMicros, currencyCode: event.currencyCode })));

    window.dispatchEvent(new Event('nihal-native-ads-ready'));
    await report('native_feed_created', 'Production native ad unit configured; Google SDK controls ad rendering and clicks.');
  } catch (error) {
    started = false;
    await report('native_feed_startup_error', error?.message || String(error));
    if (attempts < 3) setTimeout(startNihalAdMob, 5000);
  }
}

function boot() { setTimeout(startNihalAdMob, 1800); }
if (document.readyState === 'complete' || document.readyState === 'interactive') boot();
else window.addEventListener('DOMContentLoaded', boot, { once: true });
