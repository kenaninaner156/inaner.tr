/* global process, Buffer */
import crypto from 'crypto';
import path from 'path';
import { db, adminAuth } from './firebaseAdmin.js';

const TOKEN_CACHE = new Map();
const PROFILE_CACHE = new Map();
const TOKEN_TTL_MS = 2 * 60 * 1000; // 2 dakika
const PROFILE_TTL_MS = 2 * 60 * 1000;

function getFirebaseProjectConfig() {
    return {
        projectId: (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'v2-tir').trim(),
        apiKey: (process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '').trim()
    };
}

export function setStrictCors(req, res) {
    const origin = req.headers?.origin || '';
    const isAllowed =
        !origin ||
        origin === 'https://inaner.tr' ||
        origin === 'https://www.inaner.tr' ||
        origin.endsWith('.vercel.app') ||
        /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin);

    if (origin && isAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Is-Local, X-Forwarded-From');
}

export function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    const parts = cookieHeader.split(';');
    for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const k = part.slice(0, eqIdx).trim();
        const v = part.slice(eqIdx + 1).trim();
        if (k) {
            try {
                out[k] = decodeURIComponent(v);
            } catch {
                out[k] = v;
            }
        }
    }
    return out;
}

export function extractIdTokenFromRequest(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();
        if (token && token !== 'null' && token !== 'undefined') return token;
    }

    const cookies = parseCookies(req.headers?.cookie);
    if (cookies.inaner_session && cookies.inaner_session !== 'null' && cookies.inaner_session !== 'undefined') {
        return cookies.inaner_session;
    }

    return null;
}

function decodeJwtPayloadUnsafe(jwt) {
    try {
        const parts = String(jwt || '').split('.');
        if (parts.length !== 3) return null;
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const json = Buffer.from(b64, 'base64').toString('utf8');
        return JSON.parse(json);
    } catch {
        return null;
    }
}

export async function verifyIdTokenUniversal(idToken) {
    if (!idToken || typeof idToken !== 'string' || idToken.length < 40) {
        throw new Error('Geçersiz oturum anahtarı.');
    }

    const cacheKey = crypto.createHash('sha256').update(idToken).digest('hex');
    const cached = TOKEN_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.decoded;
    }

    // 1. Birincil Yol: Firebase Admin SDK (Vercel / Servis Hesabı mevcutsa)
    if (adminAuth) {
        const decoded = await adminAuth.verifyIdToken(idToken);
        const tokenExpMs = decoded.exp ? decoded.exp * 1000 : Date.now() + TOKEN_TTL_MS;
        TOKEN_CACHE.set(cacheKey, {
            decoded,
            expiresAt: Math.min(Date.now() + TOKEN_TTL_MS, tokenExpMs - 5000)
        });
        if (TOKEN_CACHE.size > 300) {
            const firstKey = TOKEN_CACHE.keys().next().value;
            TOKEN_CACHE.delete(firstKey);
        }
        return decoded;
    }

    // 2. Resmi Google Identity Toolkit Doğrulaması (Yerel geliştirme yedeklemesi)
    const { projectId, apiKey } = getFirebaseProjectConfig();
    if (!apiKey) {
        throw new Error('Firebase API anahtarı yapılandırılmamış.');
    }

    const payload = decodeJwtPayloadUnsafe(idToken);
    if (!payload || payload.aud !== projectId || !payload.exp || payload.exp * 1000 <= Date.now()) {
        throw new Error('Süresi dolmuş veya başka projeye ait oturum anahtarı.');
    }

    const verifyRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
    });

    if (!verifyRes.ok) {
        throw new Error('Firebase oturum doğrulaması başarısız.');
    }

    const verifyJson = await verifyRes.json();
    const userObj = verifyJson?.users?.[0];
    if (!userObj || !userObj.localId || userObj.disabled) {
        throw new Error('Geçersiz veya devre dışı kullanıcı oturumu.');
    }

    const decoded = {
        uid: userObj.localId,
        email: userObj.email || payload.email || '',
        exp: payload.exp
    };

    TOKEN_CACHE.set(cacheKey, {
        decoded,
        expiresAt: Math.min(Date.now() + TOKEN_TTL_MS, payload.exp * 1000 - 5000)
    });
    if (TOKEN_CACHE.size > 300) {
        const firstKey = TOKEN_CACHE.keys().next().value;
        TOKEN_CACHE.delete(firstKey);
    }

    return decoded;
}

function parseFirestoreFields(fields = {}) {
    const out = {};
    for (const [k, v] of Object.entries(fields)) {
        if (v.stringValue !== undefined) out[k] = v.stringValue;
        else if (v.booleanValue !== undefined) out[k] = v.booleanValue;
        else if (v.integerValue !== undefined) out[k] = Number(v.integerValue);
        else if (v.doubleValue !== undefined) out[k] = Number(v.doubleValue);
        else if (v.nullValue !== undefined) out[k] = null;
    }
    return out;
}

export async function resolveCallerProfile(decodedToken, rawIdToken) {
    const uid = decodedToken.uid;
    const email = (decodedToken.email || '').toLowerCase();
    const isSuperAdminFallback = email === 'kenan@inaner.com' || email === 'admin@inaner.com';

    const cached = PROFILE_CACHE.get(uid);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.profile;
    }

    let userData = null;

    if (db) {
        const docSnap = await db.collection('approved_users').doc(uid).get();
        if (docSnap.exists) {
            userData = docSnap.data();
        }
    } else if (rawIdToken) {
        const { projectId } = getFirebaseProjectConfig();
        const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/approved_users/${encodeURIComponent(uid)}`;
        const fsRes = await fetch(url, {
            headers: { Authorization: `Bearer ${rawIdToken}` }
        });
        if (fsRes.ok) {
            const fsJson = await fsRes.json();
            if (fsJson?.fields) {
                userData = parseFirestoreFields(fsJson.fields);
            }
        }
    }

    if (!userData && !isSuperAdminFallback) {
        const err = new Error('Kullanıcı kaydınız onaylı kullanıcılar arasında bulunamadı.');
        err.statusCode = 403;
        throw err;
    }

    const profile = {
        uid,
        email,
        username: userData?.username || email.split('@')[0] || uid,
        role: userData?.role || (isSuperAdminFallback ? 'super_admin' : 'user'),
        companyId: userData?.companyId || (isSuperAdminFallback ? 'inaner_logistics' : null)
    };

    PROFILE_CACHE.set(uid, {
        profile,
        expiresAt: Date.now() + PROFILE_TTL_MS
    });

    return profile;
}

export async function requireApprovedUser(req, res, { adminOnly = false } = {}) {
    const idToken = extractIdTokenFromRequest(req);
    if (!idToken) {
        res.status(401).json({ error: 'Yetkisiz erişim. Lütfen oturum açın.' });
        return null;
    }

    try {
        const decoded = await verifyIdTokenUniversal(idToken);
        const profile = await resolveCallerProfile(decoded, idToken);

        if (adminOnly && !['super_admin', 'company_admin', 'admin'].includes(profile.role)) {
            res.status(403).json({ error: 'Bu işlem için yönetici yetkisi gereklidir.' });
            return null;
        }

        return { ...profile, idToken };
    } catch (err) {
        const code = err.statusCode || 401;
        res.status(code).json({ error: err.message || 'Oturum doğrulanamadı.' });
        return null;
    }
}

/**
 * Hem yerel dosya sisteminde hem WebDAV dizinlerinde Path Traversal (.., null byte, kök dışına çıkma) saldırılarını engeller.
 */
export function sanitizeRelativePath(relPath = '') {
    if (relPath === null || relPath === undefined) return '';
    const raw = String(relPath);
    if (raw.includes('\0')) {
        throw new Error('Geçersiz dizin karakteri.');
    }

    const normalized = raw.replace(/\\/g, '/').trim();
    const segments = normalized.split('/').filter(Boolean);

    for (const seg of segments) {
        if (seg === '.' || seg === '..') {
            throw new Error('Üst dizine erişim izni reddedildi.');
        }
    }

    return segments.join('/');
}

export function resolveSafeLocalPath(rootDir, relPath = '') {
    const cleanRel = sanitizeRelativePath(relPath);
    const rootResolved = path.resolve(rootDir);
    const targetResolved = cleanRel ? path.resolve(rootResolved, cleanRel) : rootResolved;

    if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + path.sep)) {
        throw new Error('Yetkisiz dizin erişimi engellendi!');
    }
    return targetResolved;
}
