import { Capacitor } from '@capacitor/core';
import { AdMob, BannerAdPluginEvents, BannerAdPosition, BannerAdSize, NativeAdFeed, NativeAdPluginEvents, NativeAdTemplate } from '@capacitor-community/admob';

// Temporary Google-provided test units. Restore production units after diagnostics.
const BANNER_AD_UNIT_ID = 'ca-app-pub-3940256099942544/6300978111';
const NATIVE_AD_UNIT_ID = 'ca-app-pub-3940256099942544/2247696110';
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
    await report('skipped_not_native', 'AdMob test ads are Android/iOS only; web preview does not request ads.');
    return;
  }

  started = true;
  attempts += 1;
  try {
    await report('starting_test_ads', 'Google test ad units; attempt ' + attempts);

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

    try {
      await AdMob.addListener(BannerAdPluginEvents.Loaded, () => report('test_banner_ad_loaded', 'Google test banner loaded.'));
      await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, event => report('test_banner_ad_failed_to_load', JSON.stringify({ message: event?.message || event })));
      await AdMob.addListener(BannerAdPluginEvents.SizeChanged, size => {
        const app = document.querySelector('.app');
        if (app) app.style.paddingBottom = size?.height > 0 ? (size.height + 12) + 'px' : '';
        report('test_banner_ad_size_changed', JSON.stringify({ width: size?.width, height: size?.height }));
      });
      await AdMob.showBanner({
        adId: BANNER_AD_UNIT_ID,
        adSize: BannerAdSize.ADAPTIVE_BANNER,
        position: BannerAdPosition.BOTTOM_CENTER,
        margin: 0,
        isTesting: true
      });
      await report('test_banner_ad_request_started', 'Google test banner request submitted.');
    } catch (bannerError) {
      await report('test_banner_ad_startup_error', bannerError?.message || String(bannerError));
    }

    const feed = await NativeAdFeed.create({
      feedId: FEED_ID,
      adId: NATIVE_AD_UNIT_ID,
      template: NativeAdTemplate.Small,
      isTesting: true,
      androidScrollSnapshot: true,
      style: {
        backgroundColor: '#131314',
        cornerRadius: 0,
        headlineColor: '#f5f8ff',
        headlineFontSize: 18,
        bodyColor: '#d1d5db',
        bodyFontSize: 14,
        callToActionBackgroundColor: '#8ab4f8',
        callToActionTextColor: '#101827',
        callToActionFontSize: 14
      }
    });
    await feed.addListener(NativeAdPluginEvents.Loaded, event => report('test_native_ad_loaded', JSON.stringify({ slotKey: event.slotKey })));
    await feed.addListener(NativeAdPluginEvents.FailedToLoad, event => report('test_native_ad_failed_to_load', JSON.stringify({ slotKey: event.slotKey, message: event.message })));
    await feed.addListener(NativeAdPluginEvents.AdImpression, event => report('test_native_ad_impression', JSON.stringify({ slotKey: event.slotKey })));
    await feed.addListener(NativeAdPluginEvents.AdPaid, event => report('test_native_ad_paid', JSON.stringify({ slotKey: event.slotKey, valueMicros: event.valueMicros, currencyCode: event.currencyCode })));

    window.dispatchEvent(new Event('nihal-native-ads-ready'));
    await report('test_native_feed_created', 'Google test native ad unit configured; test ads only.');
  } catch (error) {
    started = false;
    await report('test_native_feed_startup_error', error?.message || String(error));
    if (attempts < 3) setTimeout(startNihalAdMob, 5000);
  }
}

function boot() { setTimeout(startNihalAdMob, 1800); }
if (document.readyState === 'complete' || document.readyState === 'interactive') boot();
else window.addEventListener('DOMContentLoaded', boot, { once: true });
