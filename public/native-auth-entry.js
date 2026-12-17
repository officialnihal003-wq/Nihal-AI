import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { SplashScreen } from '@capacitor/splash-screen';
const CALLBACK_URL = 'com.nihal.ai://login-callback';
const WEB_CALLBACK_URL = 'https://nihal-ai-node.onrender.com';
let client = null;
let listenerReady = false;
function report(message) { console.info('[Nihal AI Auth]', message); }

// Keep the branded native launch screen visible until the app's HTML is parsed.
// This prevents a blank WebView flash while the remote app is starting.
if (Capacitor.isNativePlatform()) {
  const hideNativeSplash = () => SplashScreen.hide().catch(error => report('Native splash hide failed: ' + (error?.message || String(error))));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hideNativeSplash, { once: true });
  else hideNativeSplash();
}
async function acceptCallback(url) {
  if (!url || !url.startsWith(CALLBACK_URL) || !client) return;
  try {
    const parsed = new URL(url);
    const params = new URLSearchParams((parsed.hash || '').replace(/^#/, '') || parsed.search.replace(/^\?/, ''));
    const authError = params.get('error_description') || params.get('error');
    if (authError) throw new Error(authError);
    const access_token = params.get('access_token');
    const refresh_token = params.get('refresh_token');
    if (!access_token || !refresh_token) { report('OAuth callback received without session tokens.'); return; }
    await Browser.close().catch(() => {});
    const { error } = await client.auth.setSession({ access_token, refresh_token });
    if (error) throw error;
    report('Google OAuth session accepted.');
  } catch (error) {
    report('OAuth callback failed: ' + (error?.message || String(error)));
    window.dispatchEvent(new CustomEvent('nihal-auth-error', { detail: error?.message || 'Google sign-in failed.' }));
  }
}
async function start(supabaseClient) {
  client = supabaseClient;
  if (!Capacitor.isNativePlatform() || listenerReady) return;
  listenerReady = true;
  await App.addListener('appUrlOpen', ({ url }) => acceptCallback(url));
  const launch = await App.getLaunchUrl();
  if (launch?.url) await acceptCallback(launch.url);
  report('Native auth deep-link listener ready.');
}
async function signIn(supabaseClient) {
  client = supabaseClient;
  if (!Capacitor.isNativePlatform()) {
    const { error } = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: WEB_CALLBACK_URL, queryParams: { prompt: 'select_account' } } });
    if (error) throw error;
    return;
  }
  if (!listenerReady) await start(client);
  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: CALLBACK_URL, skipBrowserRedirect: true, queryParams: { prompt: 'select_account' } }
  });
  if (error) throw error;
  if (!data?.url) throw new Error('Supabase ne Google sign-in URL return nahi kiya.');
  await Browser.open({ url: data.url, presentationStyle: 'popover' });
  report('Google account chooser opened in secure system browser.');
}
window.NihalNativeAuth = { start, signIn, isNative: () => Capacitor.isNativePlatform() };
