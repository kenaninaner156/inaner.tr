import { useState, useEffect } from 'react';

// ── Merkezi PIN Kilit Oturumu Yönetimi ──
// Borç & Kredi, Personel Yönetimi ve Vergi & SGK Masası ortak 5 dakikalık imzalı kilit oturumu paylaşır.

const PIN_SESSION_KEY = 'tir_pin_unlock_token';
const PIN_EXPIRY_MS = 5 * 60 * 1000; // 5 Dakika (300.000 ms)

function parseSignedUnlockToken(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const parts = raw.split('.');
    if (parts.length !== 2) return null;
    const expMs = parseInt(parts[0], 10);
    const sig = parts[1];
    if (!Number.isFinite(expMs) || !/^[a-f0-9]{32}$/i.test(sig)) return null;
    return { expMs, sig };
}

export const isPinSessionValid = () => {
    try {
        const stored = sessionStorage.getItem(PIN_SESSION_KEY);
        const parsed = parseSignedUnlockToken(stored);
        if (!parsed) return false;

        if (Date.now() < parsed.expMs) {
            return true;
        }

        sessionStorage.removeItem(PIN_SESSION_KEY);
        return false;
    } catch {
        return false;
    }
};

export const getRemainingPinSessionMs = () => {
    try {
        const stored = sessionStorage.getItem(PIN_SESSION_KEY);
        const parsed = parseSignedUnlockToken(stored);
        if (!parsed) return 0;

        const remaining = parsed.expMs - Date.now();
        return remaining > 0 ? remaining : 0;
    } catch {
        return 0;
    }
};

export const setPinSessionUnlocked = (signedToken = null) => {
    try {
        if (signedToken && parseSignedUnlockToken(signedToken)) {
            sessionStorage.setItem(PIN_SESSION_KEY, signedToken);
            window.dispatchEvent(new CustomEvent('tir_pin_session_change', { detail: { unlocked: true } }));
            return;
        }
        // Zaten sunucudan imzalı geçerli bir token yazılmışsa koru
        if (isPinSessionValid()) {
            window.dispatchEvent(new CustomEvent('tir_pin_session_change', { detail: { unlocked: true } }));
        }
    } catch (e) {
        console.error('PIN oturumu kaydetme hatası:', e);
    }
};

export const lockPinSession = () => {
    try {
        sessionStorage.removeItem(PIN_SESSION_KEY);
        sessionStorage.removeItem('tir_pin_unlock_timestamp');
        window.dispatchEvent(new CustomEvent('tir_pin_session_change', { detail: { unlocked: false } }));
    } catch (e) {
        console.error('PIN oturumu temizleme hatası:', e);
    }
};

export const usePinSession = () => {
    const [isUnlocked, setIsUnlocked] = useState(() => isPinSessionValid());

    useEffect(() => {
        const handleSessionChange = (e) => {
            if (e?.detail?.unlocked !== undefined) {
                setIsUnlocked(Boolean(e.detail.unlocked && isPinSessionValid()));
            } else {
                setIsUnlocked(isPinSessionValid());
            }
        };

        window.addEventListener('tir_pin_session_change', handleSessionChange);

        let timer = null;
        const remaining = getRemainingPinSessionMs();
        if (remaining > 0) {
            timer = setTimeout(() => {
                lockPinSession();
            }, remaining);
        }

        return () => {
            window.removeEventListener('tir_pin_session_change', handleSessionChange);
            if (timer) clearTimeout(timer);
        };
    }, [isUnlocked]);

    const unlock = (signedToken = null) => {
        setPinSessionUnlocked(signedToken);
        setIsUnlocked(isPinSessionValid());
    };

    const lock = () => {
        lockPinSession();
        setIsUnlocked(false);
    };

    return { isUnlocked, unlock, lock };
};
