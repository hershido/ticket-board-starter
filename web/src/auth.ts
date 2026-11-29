// Google sign-in through Firebase Auth, loaded from Google's CDN (no bundler).
const SDK = 'https://www.gstatic.com/firebasejs/10.12.2';

/* eslint-disable @typescript-eslint/no-explicit-any */
let auth: any;
let mod: any;

export interface AuthUser {
  email: string;
  getIdToken(): Promise<string>;
}

async function loadConfig(): Promise<Record<string, string>> {
  // Firebase Hosting serves the project's web config here. Local dev serves its own copy.
  for (const url of ['/__/firebase/init.json', '/local-config.json']) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {
      /* try the next one */
    }
  }
  throw new Error('no Firebase config');
}

export async function initAuth(onUser: (u: AuthUser | null) => void) {
  const cfg = await loadConfig();
  // The app lives on the project's firebaseapp.com host, which is also Google's registered
  // sign-in return address. Same origin, so sign-in works inside the installed iPhone app.
  if (location.hostname.endsWith('.firebaseapp.com')) cfg.authDomain = location.host;
  const app = await import(`${SDK}/firebase-app.js`);
  mod = await import(`${SDK}/firebase-auth.js`);
  auth = mod.initializeAuth(app.initializeApp(cfg), {
    persistence: [mod.indexedDBLocalPersistence, mod.browserLocalPersistence],
    popupRedirectResolver: mod.browserPopupRedirectResolver,
  });
  if (cfg.authEmulator) mod.connectAuthEmulator(auth, cfg.authEmulator, { disableWarnings: true });
  try {
    await mod.getRedirectResult(auth);
  } catch (e) {
    console.warn('redirect sign-in failed', e);
  }
  mod.onAuthStateChanged(auth, (u: any) => onUser(u ? { email: u.email, getIdToken: () => u.getIdToken() } : null));
}

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;

export async function signIn() {
  const provider = new mod.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  // Popups are unreliable in an installed iOS web app; redirect there, popup elsewhere.
  if (isStandalone()) await mod.signInWithRedirect(auth, provider);
  else await mod.signInWithPopup(auth, provider);
}

export async function signOut() {
  await mod.signOut(auth);
}

export async function idToken(): Promise<string | null> {
  return auth?.currentUser ? auth.currentUser.getIdToken() : null;
}
