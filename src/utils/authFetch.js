import { auth } from '../services/firebaseConfig';
import { onIdTokenChanged } from 'firebase/auth';

let cookieSyncInitialized = false;

export function syncSessionCookie(token) {
    if (typeof document === 'undefined') return;
    const isHttps = typeof window !== 'undefined' && window.location?.protocol === 'https:';
    const secureAttr = isHttps ? '; Secure' : '';
    if (token) {
        document.cookie = `inaner_session=${encodeURIComponent(token)}; Path=/api; Max-Age=3600; SameSite=Strict${secureAttr}`;
    } else {
        document.cookie = `inaner_session=; Path=/api; Max-Age=0; SameSite=Strict${secureAttr}`;
    }
}

export function initAuthSessionCookieSync() {
    if (cookieSyncInitialized || typeof window === 'undefined') return;
    cookieSyncInitialized = true;

    onIdTokenChanged(auth, async (user) => {
        if (!user) {
            syncSessionCookie(null);
            return;
        }
        try {
            const token = await user.getIdToken();
            syncSessionCookie(token);
        } catch {
            // sessiz geç
        }
    });
}

export async function getCurrentIdToken() {
    if (typeof auth.authStateReady === 'function') {
        await auth.authStateReady();
    }
    const user = auth.currentUser;
    if (!user) return null;
    try {
        const token = await user.getIdToken();
        syncSessionCookie(token);
        return token;
    } catch {
        return null;
    }
}

/**
 * Standart fetch çağrısına otomatik olarak Firebase Authorization Bearer başlığı ekler.
 */
export async function authFetch(input, init = {}) {
    const token = await getCurrentIdToken();
    const headers = new Headers(init.headers || {});
    if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(input, {
        ...init,
        headers,
        credentials: init.credentials || 'same-origin'
    });
}
