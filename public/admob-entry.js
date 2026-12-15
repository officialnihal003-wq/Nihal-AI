import { Capacitor } from '@capacitor/core';
import { AdMob, BannerAdSize, BannerAdPosition } from '@capacitor-community/admob';

const LIVE_BANNER_ID = 'ca-app-pub-4744014068555059/1833201548';
let started = false;

async function startNihalAdMob() {
  if (started || !Capacitor.isNativePlatform()) return;
  started = true;
  try {
    let consent = await AdMob.requestConsentInfo();
    if (consent.isConsentFormAvailable && String(consent.status).toUpperCase().includes('REQUIRED')) {
      consent = await AdMob.showConsentForm();
    }
    if (!consent.canRequestAds) {
      console.info('[Nihal AI] Ads not requested: consent is not ready.');
      return;
    }
    await AdMob.initialize();
    await AdMob.showBanner({
      adId: LIVE_BANNER_ID,
      adSize: BannerAdSize.ADAPTIVE_BANNER,
      position: BannerAdPosition.BOTTOM_CENTER,
      margin: 0
    });
    console.info('[Nihal AI] AdMob banner request submitted.');
  } catch (error) {
    started = false;
    console.warn('[Nihal AI] AdMob banner could not start:', error?.message || error);
  }
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  setTimeout(startNihalAdMob, 700);
} else {
  window.addEventListener('DOMContentLoaded', () => setTimeout(startNihalAdMob, 700), { once: true });
}
