/* global process */
import { extractIdTokenFromRequest, verifyIdTokenUniversal, setStrictCors } from '../lib/apiAuth.js';

const PRE_LOGIN_RATE_LIMIT = new Map();
const PRE_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const PRE_LOGIN_MAX_ALERTS = 6;

const ALLOWED_PRE_LOGIN_TITLES = new Set([
    'Yeni Ziyaretçi Girişi',
    'Hatalı Giriş Denemesi',
    'Yeni Kayıt Talebi',
    'Yeni Üyelik Başvurusu',
    'Şüpheli Giriş Engellendi',
    'Onaysız Giriş Denemesi'
]);

function getClientIp(req) {
    return (
        req.headers?.['cf-connecting-ip'] ||
        req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
        req.headers?.['x-real-ip'] ||
        req.socket?.remoteAddress ||
        'unknown'
    );
}

function isSameSiteOrigin(req) {
    const origin = String(req.headers?.origin || req.headers?.referer || '');
    if (!origin) return false;
    return (
        origin.startsWith('https://inaner.tr') ||
        origin.startsWith('https://www.inaner.tr') ||
        /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?/.test(origin) ||
        origin.includes('.vercel.app')
    );
}

function sanitizeMentions(str = '') {
    return String(str || '').replace(/@(everyone|here)/gi, '[etiket-engellendi]').slice(0, 1500);
}

export default async function handler(req, res) {
    setStrictCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Sadece POST istekleri kabul edilir.' });
    }

    // 1. Oturum açmış kullanıcı kontrolü
    let isAuthenticated = false;
    const idToken = extractIdTokenFromRequest(req);
    if (idToken) {
        try {
            await verifyIdTokenUniversal(idToken);
            isAuthenticated = true;
        } catch {
            isAuthenticated = false;
        }
    }

    const rawEmbeds = Array.isArray(req.body?.embeds) ? req.body.embeds : [];
    const firstTitle = String(rawEmbeds[0]?.title || '').trim();

    // 2. Oturum yoksa yalnızca Login sayfasındaki güvenlik olaylarına, aynı kaynaktan ve hız sınırıyla izin ver
    if (!isAuthenticated) {
        const matchesPreLoginTitle = Array.from(ALLOWED_PRE_LOGIN_TITLES).some((t) => firstTitle.includes(t));
        if (!isSameSiteOrigin(req) || !matchesPreLoginTitle || rawEmbeds.length !== 1) {
            return res.status(401).json({ error: 'Yetkisiz bildirim isteği engellendi.' });
        }

        const ip = getClientIp(req);
        const now = Date.now();
        const entry = PRE_LOGIN_RATE_LIMIT.get(ip);
        if (entry && now < entry.resetAt) {
            if (entry.count >= PRE_LOGIN_MAX_ALERTS) {
                return res.status(429).json({ error: 'Çok fazla bildirim isteği.' });
            }
            entry.count += 1;
        } else {
            PRE_LOGIN_RATE_LIMIT.set(ip, { count: 1, resetAt: now + PRE_LOGIN_WINDOW_MS });
            if (PRE_LOGIN_RATE_LIMIT.size > 500) {
                const oldestKey = PRE_LOGIN_RATE_LIMIT.keys().next().value;
                PRE_LOGIN_RATE_LIMIT.delete(oldestKey);
            }
        }
    }

    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) {
        return res.status(500).json({ error: 'Discord Webhook URL yapılandırılmamış.' });
    }

    // 3. @everyone / @here ve aşırı büyük gövde temizliği
    const safeEmbeds = rawEmbeds.slice(0, 3).map((emb) => ({
        color: typeof emb.color === 'number' ? emb.color : 0x3B82F6,
        title: sanitizeMentions(emb.title || '').slice(0, 200),
        description: sanitizeMentions(emb.description || '').slice(0, 1200),
        fields: Array.isArray(emb.fields)
            ? emb.fields.slice(0, 10).map((f) => ({
                name: sanitizeMentions(f.name || '').slice(0, 120),
                value: sanitizeMentions(f.value || '').slice(0, 500),
                inline: Boolean(f.inline)
            }))
            : [],
        footer: emb.footer?.text ? { text: sanitizeMentions(emb.footer.text).slice(0, 120) } : undefined
    }));

    try {
        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embeds: safeEmbeds })
        });

        if (!response.ok) {
            const errText = await response.text();
            return res.status(response.status).json({ error: `Discord Hatası: ${errText}` });
        }

        return res.status(200).json({ success: true });
    } catch (error) {
        console.error('Discord webhook gönderilirken hata oluştu:', error);
        return res.status(500).json({ error: 'Sunucu hatası', details: error.message });
    }
}
