/* global process */
import crypto from 'crypto';
import { Readable } from 'stream';
import { db, messaging } from './firebaseAdmin.js';
import { setStrictCors } from './apiAuth.js';

const EU_OPEN_API_URL = process.env.TRACKSOLID_API_URL || 'https://eu-open.tracksolidpro.com/route/rest';
const EU_WEB_API_URL = 'https://eu.tracksolidpro.com';

const TRACKSOLID_ACCOUNT = process.env.TRACKSOLID_USER_ID || '';
const TRACKSOLID_PASSWORD = process.env.TRACKSOLID_USER_PWD || '';
const TRACKSOLID_PASSWORD_MD5 =
  process.env.TRACKSOLID_USER_PWD_MD5 ||
  (TRACKSOLID_PASSWORD ? crypto.createHash('md5').update(TRACKSOLID_PASSWORD).digest('hex') : '');

function isBlockedInternalOrPrivateHost(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h === '::1' || h === '0.0.0.0') {
    return true;
  }
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) {
    return true;
  }
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

function validateSafeMediaTarget(targetUrl) {
  let parsed;
  try {
    parsed = new URL(String(targetUrl));
  } catch {
    throw new Error('Geçersiz medya adresi.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Desteklenmeyen medya protokolü.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Medya adresinde kimlik bilgisi kullanılamaz.');
  }
  if (isBlockedInternalOrPrivateHost(parsed.hostname)) {
    throw new Error('Yerel veya dahili ağ adreslerine vekil erişim engellendi.');
  }
  // Alan adı ise yalnızca bilinen kamera/CDN sağlayıcılarına izin ver; ham genel IP ise Tracksolid yayın düğümlerine izin ver
  const host = parsed.hostname.toLowerCase();
  const isPublicIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  if (!isPublicIpv4) {
    const allowedDomainSuffixes = [
      'tracksolidpro.com',
      'tracksolid.com',
      'heytrack.com',
      'jimiiot.com',
      'jimi-iot.com',
      'aliyuncs.com',
      'amazonaws.com',
      'cloudfront.net'
    ];
    const domainOk = allowedDomainSuffixes.some((d) => host === d || host.endsWith(`.${d}`));
    if (!domainOk) {
      throw new Error('Bu alan adına kamera vekil sunucusu üzerinden erişilemez.');
    }
  }
  return parsed.toString();
}

// 1. Web REST API JWT Token Cache
let webTokenCache = {
  token: null,
  expiresAt: 0,
};

async function getWebToken() {
  if (!TRACKSOLID_ACCOUNT || !TRACKSOLID_PASSWORD_MD5) {
    throw new Error('TRACKSOLID_USER_ID veya TRACKSOLID_USER_PWD ortam değişkeni tanımlanmamış.');
  }
  const now = Date.now();
  if (webTokenCache.token && now < webTokenCache.expiresAt - 60000) {
    return webTokenCache.token;
  }

  const res = await fetch(`${EU_WEB_API_URL}/v3/new/homepage/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      account: TRACKSOLID_ACCOUNT,
      password: TRACKSOLID_PASSWORD_MD5,
      language: 'tr',
      validCode: '',
      nodeId: '',
    }),
  });

  const data = await res.json();
  if (data?.ok && data?.data?.token) {
    webTokenCache = {
      token: data.data.token,
      expiresAt: Date.now() + 12 * 3600 * 1000,
    };
    return webTokenCache.token;
  }

  throw new Error(data?.msg || 'Tracksolid Pro giriş başarısız');
}

/**
 * Jimi Open API MD5 İmza Algoritması
 */
function signTracksolidRequest(params, appSecret) {
  const sortedKeys = Object.keys(params).sort();
  let query = appSecret;
  for (const key of sortedKeys) {
    const val = params[key];
    if (key !== 'sign' && val !== undefined && val !== null && val !== '') {
      query += `${key}${val}`;
    }
  }
  query += appSecret;
  return crypto.createHash('md5').update(query, 'utf8').digest('hex').toUpperCase();
}

function getUtcTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
}

function ensureAppId(clientAppId) {
  if (clientAppId && /^[a-zA-Z0-9]{15}$/.test(clientAppId)) {
    return clientAppId;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const randomBytes = crypto.randomBytes(15);
  for (let i = 0; i < 15; i++) {
    out += chars[randomBytes[i] % chars.length];
  }
  return out;
}

// 2. Official Tracksolid Open API Token Cache (RAM + Firestore kalıcı önbellek + tek uçlu kilitleme)
let openTokenCache = {
  accessToken: null,
  refreshToken: null,
  expiresAt: 0,
};
let inflightOpenTokenPromise = null;

function hasOpenApiCredentials() {
  return Boolean(process.env.TRACKSOLID_APP_KEY && process.env.TRACKSOLID_APP_SECRET && TRACKSOLID_ACCOUNT && TRACKSOLID_PASSWORD_MD5);
}

async function getOpenAccessToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && openTokenCache.accessToken && now < openTokenCache.expiresAt - 120000) {
    return openTokenCache.accessToken;
  }

  if (inflightOpenTokenPromise) {
    return inflightOpenTokenPromise;
  }

  inflightOpenTokenPromise = (async () => {
    const checkNow = Date.now();
    if (!forceRefresh && openTokenCache.accessToken && checkNow < openTokenCache.expiresAt - 120000) {
      return openTokenCache.accessToken;
    }

    // 1. Serverless cold-start durumlarında rate-limit yaşamamak için Firestore'daki geçerli Open API token'ını kontrol et
    if (!forceRefresh && db) {
      try {
        const snap = await db.collection('system_tokens').doc('tracksolid_open').get();
        if (snap.exists) {
          const d = snap.data() || {};
          if (d.accessToken && Number(d.expiresAt) > Date.now() + 120000) {
            openTokenCache = {
              accessToken: d.accessToken,
              refreshToken: d.refreshToken || null,
              expiresAt: Number(d.expiresAt),
            };
            return openTokenCache.accessToken;
          }
          if (!openTokenCache.refreshToken && d.refreshToken) {
            openTokenCache.refreshToken = d.refreshToken;
          }
        }
      } catch {
        // Firestore okuma hatasını sessiz geç
      }
    }

    // 2. Süresi dolmuş ancak refreshToken mevcutsa önce yenileme dene
    if (openTokenCache.refreshToken) {
      const refreshData = await callTracksolidOpenApi('jimi.oauth.token.refresh', {
        refresh_token: openTokenCache.refreshToken,
        expires_in: '7200',
      }).catch(() => null);
      if (refreshData?.code === 0 && refreshData?.result?.accessToken) {
        const ttlSec = Math.max(300, Number(refreshData.result.expiresIn) || 7200);
        openTokenCache = {
          accessToken: refreshData.result.accessToken,
          refreshToken: refreshData.result.refreshToken || openTokenCache.refreshToken,
          expiresAt: Date.now() + ttlSec * 1000,
        };
        if (db) {
          db.collection('system_tokens')
            .doc('tracksolid_open')
            .set({ ...openTokenCache, updatedAt: new Date().toISOString() }, { merge: true })
            .catch(() => {});
        }
        return openTokenCache.accessToken;
      }
    }

    // 3. Yeni Open API OAuth token al
    const tokenData = await callTracksolidOpenApi('jimi.oauth.token.get', {
      user_id: TRACKSOLID_ACCOUNT,
      user_pwd_md5: TRACKSOLID_PASSWORD_MD5,
      expires_in: '7200',
    });

    if (tokenData?.code === 0 && tokenData?.result?.accessToken) {
      const ttlSec = Math.max(300, Number(tokenData.result.expiresIn) || 7200);
      openTokenCache = {
        accessToken: tokenData.result.accessToken,
        refreshToken: tokenData.result.refreshToken || null,
        expiresAt: Date.now() + ttlSec * 1000,
      };
      if (db) {
        db.collection('system_tokens')
          .doc('tracksolid_open')
          .set({ ...openTokenCache, updatedAt: new Date().toISOString() }, { merge: true })
          .catch(() => {});
      }
      return openTokenCache.accessToken;
    }

    throw new Error(tokenData?.message || `Tracksolid Open API token hatası (code: ${tokenData?.code ?? 'null'})`);
  })();

  try {
    return await inflightOpenTokenPromise;
  } finally {
    inflightOpenTokenPromise = null;
  }
}

async function callOpenApiWithToken(method, bizParams = {}) {
  let accessToken = await getOpenAccessToken(false);
  let res = await callTracksolidOpenApi(method, { access_token: accessToken, ...bizParams });
  // Token geçersiz veya süresi dolmuşsa 1 kez tazeleyip yeniden dene
  if (res && (res.code === 1004 || res.code === 1005 || res.code === 1006)) {
    accessToken = await getOpenAccessToken(true);
    res = await callTracksolidOpenApi(method, { access_token: accessToken, ...bizParams });
  }
  return res;
}

async function callTracksolidOpenApi(method, bizParams = {}) {
  const appKey = process.env.TRACKSOLID_APP_KEY;
  const appSecret = process.env.TRACKSOLID_APP_SECRET;
  if (!appKey || !appSecret) {
    return null;
  }

  const params = {
    app_key: appKey,
    format: 'json',
    method,
    sign_method: 'md5',
    timestamp: getUtcTimestamp(),
    v: '1.0',
    ...bizParams,
  };

  params.sign = signTracksolidRequest(params, appSecret);

  const body = new URLSearchParams(params).toString();
  const res = await fetch(EU_OPEN_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  });

  return res.json();
}

function formatUtcDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`;
}

function parseTracksolidLocalTimeIso(trTimeStr) {
  if (!trTimeStr || typeof trTimeStr !== 'string') return null;
  const clean = trTimeStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(clean)) return null;
  const d = new Date(`${clean.replace(' ', 'T')}+03:00`);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function parseTracksolidUtcTimeIso(utcTimeStr) {
  if (!utcTimeStr || typeof utcTimeStr !== 'string') return null;
  const clean = utcTimeStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(clean)) return null;
  const d = new Date(`${clean.replace(' ', 'T')}Z`);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function formatTrClockFromUtc(utcTimeStr) {
  const iso = parseTracksolidUtcTimeIso(utcTimeStr);
  if (!iso) return utcTimeStr || '';
  const tr = new Date(new Date(iso).getTime() + 3 * 3600 * 1000);
  return tr.toISOString().slice(0, 19).replace('T', ' ');
}

function formatTrHHMMFromUtc(utcTimeStr) {
  const trClock = formatTrClockFromUtc(utcTimeStr);
  return trClock.length >= 16 ? trClock.slice(11, 16) : '';
}

function parseStationaryMinutes(statusAbstract, statusStr) {
  const raw = `${statusAbstract || ''} ${statusStr || ''}`.toLowerCase();
  if (!raw.trim()) return null;

  let total = 0;
  let matched = false;

  const dayMatch = raw.match(/(\d+)\s*(?:d\b|g\b|gün|day)/);
  if (dayMatch) {
    total += parseInt(dayMatch[1], 10) * 1440;
    matched = true;
  }
  const hourMatch = raw.match(/(\d+)\s*(?:h\b|sa\b|saat|hr)/);
  if (hourMatch) {
    total += parseInt(hourMatch[1], 10) * 60;
    matched = true;
  }
  const minMatch = raw.match(/(\d+)\s*(?:min|dk|dakika|m\b)/);
  if (minMatch) {
    total += parseInt(minMatch[1], 10);
    matched = true;
  }
  if (!matched && /\b\d+\s*(?:s\b|sec|sn)/.test(raw)) {
    return 0;
  }
  return matched ? total : null;
}

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return 0;
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Sunucu tarafı kısa süreli telemetri ve geçmiş gün önbellekleri
const equipmentLookupCache = new Map(); // imei -> { expiresAt, dev }
const lastEdgeCameraPush = new Map();   // imei -> { time, lat, lon, acc, staticType }
const pastDayStatsCache = new Map();    // `${driverId}_${dateStr}` -> { km, idleMin, trips }
const historyListServerCache = new Map(); // `${imei}_${date}_${ch}` -> { expiresAt, segments }
const inflightHistoryRequests = new Map(); // `${imei}_${date}_${ch}` -> Promise<Array>
const hardwareStatusCache = new Map();  // imei -> { expiresAt, batteryVoltage, satellitesUsed, satellitesVisible, lteSignal, socConnected }
const hardwareHealthRuntime = new Map(); // imei -> { lastWeeklyCheckMs, lastAlarmWatchMs, inFlight, alertedFaults, alertedAlarmIds }
const streamTrafficCache = new Map();   // `${imei}_${month}` -> { expiresAt, data }

// 06 FTN 692 (İveco 24V) JC182 Donanım Kalibrasyon Profili
const JC182_CALIBRATION_PROFILE = {
  lowBatteryThresholdV: 23.2, // 232 (birim 0.1V) — 24V tır akü koruma eşiği
  recoveryVoltageV: 24.2,     // 242 (birim 0.1V) — toparlanma gerilimi
  lowBatteryDetectSec: 30,    // 30 sn — sabah marş basma anındaki anlık düşüşleri yoksayar
  angleDeg: 20,               // 20 derece viraj dönüş hassasiyeti
  angleTimerSec: 2,           // viraj içi 2 sn ek GPS noktası
  gpsTimerSec: 5,             // düz sürüş 5 sn GPS sıklığı
};

const WEEKLY_HEALTH_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const ALARM_WATCH_INTERVAL_MS = 30 * 1000;
const ALARM_RECENCY_WINDOW_MS = 15 * 60 * 1000;
const FAULT_ALERT_COOLDOWN_MS = 24 * 3600 * 1000;
const DEFAULT_CAMERA_COMPANY_ID = 'inaner_logistics';
let companyCameraSettingsCache = { expiresAt: 0, data: null };
const DEFAULT_DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL || '';

function parseCameraTfReply(raw) {
  const str = String(raw || '').trim();
  const match = str.match(/free\s*:\s*(\d+)\s*MB\s*\/\s*total\s*:\s*(\d+)\s*MB/i);
  const freeMb = match ? parseInt(match[1], 10) : null;
  const totalMb = match ? parseInt(match[2], 10) : null;
  const hasExplicitError = /(error|fail|no\s*tf|no\s*card|none|abnormal|unmount|format\s*err)/i.test(str);
  const healthy = Boolean(totalMb && totalMb >= 1024 && !hasExplicitError);
  return {
    raw: str,
    healthy,
    freeMb,
    totalMb,
    freeGb: freeMb !== null ? Number((freeMb / 1024).toFixed(1)) : null,
    totalGb: totalMb !== null ? Number((totalMb / 1024).toFixed(1)) : null,
    usedPercent:
      totalMb && totalMb > 0 && freeMb !== null
        ? Math.max(0, Math.min(100, Math.round(((totalMb - freeMb) / totalMb) * 100)))
        : null,
  };
}

function parseDeviceStatusReply(raw) {
  const str = String(raw || '').trim();
  const batMatch = str.match(/Battery\s*:\s*([\d.]+)\s*V/i);
  const capMatch = str.match(/CAPV\s*:\s*([\d.]+)\s*V/i);
  const socMatch = str.match(/SOC\s*:\s*([^;]+)/i);
  const lteMatch = str.match(/LTE Signal Level\s*:\s*([^;]+)/i);
  const svsMatch = str.match(/SVS Used in fix\s*:\s*(\d+)(?:\((\d+)\))?/i);
  const accMatch = str.match(/ACC\s*:\s*(ON|OFF)/i);
  const defMatch = str.match(/Defense\s*:\s*(ON|OFF)/i);

  const batteryVoltage = batMatch ? parseFloat(batMatch[1]) : null;
  const capVoltage = capMatch ? parseFloat(capMatch[1]) : null;
  const socText = socMatch ? socMatch[1].trim() : '';
  const socConnected = socText ? !/down|disconnect|err|fail/i.test(socText) : true;

  return {
    raw: str,
    batteryVoltage: Number.isFinite(batteryVoltage) ? batteryVoltage : null,
    capVoltage: Number.isFinite(capVoltage) ? capVoltage : null,
    socConnected,
    socStatus: socText || null,
    lteSignal: lteMatch ? lteMatch[1].trim() : null,
    satellitesUsed: svsMatch ? parseInt(svsMatch[1], 10) : null,
    satellitesVisible: svsMatch && svsMatch[2] ? parseInt(svsMatch[2], 10) : null,
    accOn: accMatch ? accMatch[1].toUpperCase() === 'ON' : null,
    defenseOn: defMatch ? defMatch[1].toUpperCase() === 'ON' : null,
  };
}

function extractOpenInstParams(rawParam = '') {
  if (!rawParam) return [];
  return String(rawParam)
    .split(';')
    .map((chunk) => {
      const idx = chunk.indexOf(',');
      return idx >= 0 ? chunk.slice(idx + 1).trim() : chunk.trim();
    })
    .filter((v) => v.length > 0);
}

async function sendJc182Instruction(webToken, imei, spec, maxAttempts = 3) {
  if (hasOpenApiCredentials()) {
    const instPayload = {
      inst_id: String(spec.instructionId || '386'),
      inst_template: String(spec.orderContent || '{0}'),
      params: extractOpenInstParams(spec.param),
      is_cover: 'true',
    };

    let lastRes = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      lastRes = await callOpenApiWithToken('jimi.open.instruction.send', {
        imei: String(imei),
        inst_param_json: JSON.stringify(instPayload),
      });
      if (lastRes?.code === 30039 && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 4500));
        continue;
      }
      break;
    }

    const replyText = typeof lastRes?.result === 'string' ? lastRes.result.trim() : '';
    return {
      ok: lastRes?.code === 0,
      code: lastRes?.code ?? 0,
      reply: replyText,
      msg: lastRes?.message || '',
    };
  }

  const now = new Date();
  const future = new Date(now.getTime() + 30 * 86400 * 1000);
  const body = {
    orderContent: spec.orderContent,
    instructionId: String(spec.instructionId),
    instructionName: spec.instructionName,
    param: spec.param || '',
    instructionPwd: '',
    isUsePwd: '0',
    isOffLine: '1',
    imeis: String(imei),
    startTime: formatUtcDate(now),
    endTime: formatUtcDate(future),
    equipmentBO: null,
  };

  let lastData = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(`${EU_WEB_API_URL}/v3/new/newDevice/sendIns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: webToken,
      },
      body: JSON.stringify(body),
    });
    lastData = await res.json();

    // 30039 = TS.Devices.Awakening (cihaz park uyku modundan 4G ile uyandırılıyor)
    if (lastData?.code === 30039 && attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 4500));
      continue;
    }
    break;
  }

  const replyText = typeof lastData?.data === 'string' ? lastData.data.trim() : '';
  const ok = Boolean(lastData?.ok || lastData?.code === 255 || lastData?.code === 10000);
  return {
    ok,
    code: lastData?.code ?? 0,
    reply: replyText,
    msg: lastData?.msg || '',
  };
}

// Kabin içindeki 3 durum LED'ini (Kırmızı Power, Mavi 4G, Yeşil GPS) toplu aç/kapat (LEDSW,ON# / LEDSW,OFF#).
// Ön taraftaki parlak beyaz aydınlatma (LIGHT) güvenlik nedeniyle kalıcı olarak devre dışıdır.
async function sendJc182StatusLedCommand(webToken, imei, enabled = false) {
  const mode = enabled ? 'ON' : 'OFF';
  return sendJc182Instruction(
    webToken,
    imei,
    {
      orderContent: '{0}',
      instructionId: '386',
      instructionName: 'User defined command',
      param: `689,LEDSW,${mode}#`,
    },
    1
  );
}

async function getCompanyCameraSettings(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && companyCameraSettingsCache.data && now < companyCameraSettingsCache.expiresAt) {
    return companyCameraSettingsCache.data;
  }

  const defaults = {
    companyId: DEFAULT_CAMERA_COMPANY_ID,
    cameraStatusLedEnabled: true,
    sosAlertEnabled: true,
    batteryAlertEnabled: true,
    crashAlertEnabled: true,
    smartVibrationAlertEnabled: true,
    idleAlertEnabled: true,
  };

  if (!db) {
    companyCameraSettingsCache = { expiresAt: now + 5000, data: defaults };
    return defaults;
  }

  try {
    let docData = null;
    const snapByField = await db
      .collection('companies')
      .where('id', '==', DEFAULT_CAMERA_COMPANY_ID)
      .limit(1)
      .get();

    if (!snapByField.empty) {
      docData = snapByField.docs[0].data() || {};
    } else {
      const directSnap = await db.collection('companies').doc(DEFAULT_CAMERA_COMPANY_ID).get();
      if (directSnap.exists) {
        docData = directSnap.data() || {};
      } else {
        const anySnap = await db.collection('companies').limit(1).get();
        if (!anySnap.empty) {
          docData = anySnap.docs[0].data() || {};
        }
      }
    }

    const resolved = docData
      ? {
          companyId: docData.id || DEFAULT_CAMERA_COMPANY_ID,
          cameraStatusLedEnabled: docData.cameraStatusLedEnabled !== false,
          sosAlertEnabled: docData.sosAlertEnabled !== false,
          batteryAlertEnabled: docData.batteryAlertEnabled !== false,
          crashAlertEnabled: docData.crashAlertEnabled !== false,
          smartVibrationAlertEnabled:
            (docData.smartVibrationAlertEnabled ?? docData.crashAlertEnabled) !== false,
          idleAlertEnabled: docData.idleAlertEnabled !== false,
        }
      : defaults;

    companyCameraSettingsCache = { expiresAt: now + 5000, data: resolved };
    return resolved;
  } catch {
    return companyCameraSettingsCache.data || defaults;
  }
}

async function sendHardwarePushNotification({
  title = 'İnaner.tr',
  body,
  targetTab = 'map',
  urgent = true,
  eventType = 'sos',
  companyId = DEFAULT_CAMERA_COMPANY_ID,
}) {
  if (!db || !body) return { sentCount: 0 };

  const cleanTitle = String(title || 'İnaner.tr').trim();
  const cleanBody = String(body).trim();
  const notifButtons = [
    {
      id: `btn_nav_${targetTab}`,
      label: 'Haritada Aç',
      icon: 'map_pin',
      actionType: 'navigate',
      targetTab,
      style: urgent ? 'red' : 'indigo',
    },
  ];

  let notificationId = null;
  try {
    const savedDoc = await db.collection('company_notifications').add({
      companyId,
      senderUid: 'jc182_hardware',
      senderEmail: 'JC182 Donanım Sistemi',
      targetType: 'all',
      targetUid: null,
      title: cleanTitle,
      body: cleanBody,
      imageUrl: null,
      targetTab,
      vibrationPattern: urgent ? 'sos' : 'general',
      buttons: notifButtons,
      buttonMode: 'nav',
      customNavLabel: 'Haritada Aç',
      requireAck: false,
      acknowledgements: {},
      readBy: [],
      eventType,
      createdAt: new Date().toISOString(),
    });
    notificationId = savedDoc.id;
  } catch {
    // Firestore arşiv hatası push gönderimini durdurmasın
  }

  if (!messaging) return { sentCount: 0, notificationId };

  try {
    const usersSnap = await db.collection('approved_users').get();
    const rawTokens = [];
    usersSnap.forEach((uDoc) => {
      const u = uDoc.data() || {};
      const belongsToCompany =
        !u.companyId ||
        u.companyId === companyId ||
        u.companyId === 'all' ||
        u.role === 'super_admin';
      if (belongsToCompany && Array.isArray(u.fcmTokens)) {
        rawTokens.push(...u.fcmTokens);
      }
    });

    const uniqueTokens = [...new Set(rawTokens)].filter((t) => typeof t === 'string' && t.trim().length > 0);
    if (uniqueTokens.length === 0) return { sentCount: 0, notificationId };

    const linkUrl = targetTab ? `/#tab=${targetTab}` : '/';
    const invalidTokens = [];
    let sentCount = 0;

    for (let i = 0; i < uniqueTokens.length; i += 500) {
      const chunk = uniqueTokens.slice(i, i + 500);
      const message = {
        notification: {
          title: cleanTitle,
          body: cleanBody,
        },
        data: {
          notificationId: notificationId || `hw_${Date.now()}`,
          title: cleanTitle,
          body: cleanBody,
          targetTab,
          buttons: JSON.stringify(notifButtons),
          requireAck: 'false',
          urgent: urgent ? 'true' : 'false',
          eventType: String(eventType || 'hardware'),
          click_action: linkUrl,
        },
        android: {
          priority: urgent ? 'high' : 'normal',
          notification: {
            title: cleanTitle,
            body: cleanBody,
            ...(urgent ? { sound: 'default', defaultVibrateTimings: true } : {}),
          },
        },
        webpush: {
          headers: {
            Urgency: urgent ? 'high' : 'normal',
          },
          notification: {
            title: cleanTitle,
            body: cleanBody,
            icon: '/tir-clear.png',
            badge: '/tir-clear.png',
            silent: !urgent,
            tag: `inaner-${notificationId || eventType}`,
            renotify: Boolean(urgent),
            requireInteraction: Boolean(urgent),
            ...(urgent ? { vibrate: [300, 100, 300, 100, 300] } : {}),
            actions: [{ action: `nav_${targetTab}`, title: 'Haritada Aç' }],
            data: {
              notificationId: notificationId || null,
              targetTab,
              buttons: JSON.stringify(notifButtons),
              url: linkUrl,
            },
          },
          fcmOptions: {
            link: linkUrl,
          },
        },
        apns: {
          headers: {
            'apns-priority': urgent ? '10' : '5',
          },
          payload: {
            aps: {
              alert: { title: cleanTitle, body: cleanBody },
              badge: 1,
              ...(urgent ? { sound: 'default' } : {}),
              'content-available': 1,
            },
          },
        },
        tokens: chunk,
      };

      const resp = await messaging.sendEachForMulticast(message);
      sentCount += resp.successCount || 0;
      resp.responses.forEach((r, idx) => {
        if (!r.success) {
          const code = r.error?.code;
          if (
            code === 'messaging/invalid-registration-token' ||
            code === 'messaging/registration-token-not-registered'
          ) {
            invalidTokens.push(chunk[idx]);
          }
        }
      });
    }

    if (invalidTokens.length > 0) {
      const invalidSet = new Set(invalidTokens);
      const batch = db.batch();
      let dirty = false;
      usersSnap.forEach((uDoc) => {
        const u = uDoc.data() || {};
        if (Array.isArray(u.fcmTokens)) {
          const cleaned = u.fcmTokens.filter((t) => !invalidSet.has(t));
          if (cleaned.length !== u.fcmTokens.length) {
            batch.update(uDoc.ref, { fcmTokens: cleaned });
            dirty = true;
          }
        }
      });
      if (dirty) await batch.commit().catch(() => {});
    }

    return { sentCount, notificationId };
  } catch {
    return { sentCount: 0, notificationId };
  }
}

async function lockEventAttachmentToCloud(webToken, imei, alarm, attachmentTypes = '1,0') {
  if (!webToken || !alarm?.eventAttachment || !alarm?.id) return;
  try {
    await fetch(`${EU_WEB_API_URL}/v3/new/newAlarmInfo/manualUploadEventAttachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: webToken,
      },
      body: JSON.stringify({
        imei: String(imei),
        esAlarmId: alarm.id,
        eventType: alarm.status || '1',
        latAndLng: `${alarm.lat || ''},${alarm.lng || ''}`,
        createTime: alarm.pushTime || '',
        supportChooseChannel: true,
        attachmentTypes,
        selectedChannels: [
          {
            channel: 1,
            camera: 1,
            channelName: 'CH1',
            enable: 1,
            name: 'Dashcam',
            eventAttachment: alarm.eventAttachment,
          },
        ],
      }),
    });
  } catch {
    // Kanıt kilitleme isteği sessiz geç
  }
}

async function sendHardwareDiscordEmbed(title, description, fields = [], color = 0xdc2626) {
  if (!DEFAULT_DISCORD_WEBHOOK) return;
  try {
    await fetch(DEFAULT_DISCORD_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title,
            description,
            color,
            fields,
            footer: { text: 'İnaner Lojistik Donanım Denetim Sistemi • 06 FTN 692 (JC182)' },
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });
  } catch {
    // Sessiz geç
  }
}

function getRuntimeHealthState(imei) {
  const key = String(imei);
  let st = hardwareHealthRuntime.get(key);
  if (!st) {
    st = {
      hydrated: false,
      hydratedAt: 0,
      lastWeeklyCheckMs: 0,
      lastAlarmWatchMs: 0,
      inFlight: false,
      alarmWatchInFlight: false,
      alertedFaults: {},
      alertedAlarmIds: new Set(),
    };
    hardwareHealthRuntime.set(key, st);
  }
  return st;
}

async function hydrateHardwareHealthState(imei) {
  const st = getRuntimeHealthState(imei);
  const nowMs = Date.now();
  if (st.hydrated && nowMs - (st.hydratedAt || 0) < 25000) return st;
  st.hydrated = true;
  st.hydratedAt = nowMs;
  if (!db) {
    // Yerel geliştirme veya Firestore yetkisi olmayan ortamlarda her yeniden başlatmada otomatik SMS/4G komutu atılmasını önle
    if (!st.lastWeeklyCheckMs) st.lastWeeklyCheckMs = nowMs;
    return st;
  }
  try {
    const docSnap = await db.collection('system_health').doc(`jc182_${imei}`).get();
    if (docSnap.exists) {
      const d = docSnap.data() || {};
      if (typeof d.lastWeeklyCheckMs === 'number') st.lastWeeklyCheckMs = d.lastWeeklyCheckMs;
      if (d.alertedFaults && typeof d.alertedFaults === 'object') {
        st.alertedFaults = { ...d.alertedFaults, ...st.alertedFaults };
      }
      if (Array.isArray(d.alertedAlarmIds)) {
        for (const id of d.alertedAlarmIds.slice(-100)) {
          st.alertedAlarmIds.add(id);
        }
      }
    }
  } catch {
    if (!st.lastWeeklyCheckMs) st.lastWeeklyCheckMs = nowMs;
  }
  return st;
}

async function persistHardwareHealthState(imei, extraData = {}) {
  const st = getRuntimeHealthState(imei);
  if (!db) return;
  try {
    await db
      .collection('system_health')
      .doc(`jc182_${imei}`)
      .set(
        {
          imei: String(imei),
          plate: '06 FTN 692',
          driverName: 'Göksel',
          model: 'JC182',
          lastWeeklyCheckMs: st.lastWeeklyCheckMs,
          alertedFaults: st.alertedFaults,
          alertedAlarmIds: Array.from(st.alertedAlarmIds).slice(-100),
          calibration: JC182_CALIBRATION_PROFILE,
          updatedAt: new Date().toISOString(),
          ...extraData,
        },
        { merge: true }
      );
  } catch {
    // Sessiz geç
  }
}

async function runHardwareHealthCheck(webToken, imei, { isScheduledWeekly = false } = {}) {
  const st = await hydrateHardwareHealthState(imei);
  const nowMs = Date.now();

  const tfCmd = await sendJc182Instruction(webToken, imei, {
    orderContent: 'CAMERA,TF#',
    instructionId: '524',
    instructionName: 'SD Kart',
    param: '',
  });
  const statusCmd = await sendJc182Instruction(webToken, imei, {
    orderContent: 'STATUS#',
    instructionId: '525',
    instructionName: 'Status',
    param: '',
  });

  const tfInfo = tfCmd.reply ? parseCameraTfReply(tfCmd.reply) : null;
  const statusInfo = statusCmd.reply ? parseDeviceStatusReply(statusCmd.reply) : null;

  if (statusInfo) {
    hardwareStatusCache.set(String(imei), {
      expiresAt: nowMs + 15 * 60 * 1000,
      ...statusInfo,
    });
  }

  // Cihaz yanıt verdiyse haftalık denetim zaman damgasını güncelle
  if (tfCmd.reply || statusCmd.reply) {
    st.lastWeeklyCheckMs = nowMs;
  }

  // 1. SD Kart / Kamera Birimi Arıza Kontrolü (Yalnızca gerçek hata varsa bildirim üretir)
  if (tfInfo && !tfInfo.healthy) {
    const lastSdAlert = st.alertedFaults.sd_fault || 0;
    if (nowMs - lastSdAlert > FAULT_ALERT_COOLDOWN_MS) {
      st.alertedFaults.sd_fault = nowMs;
      await sendHardwareDiscordEmbed(
        'SD KART KAYIT UYARISI — 06 FTN 692',
        'Araç kamerası hafıza kartı okunamıyor veya kapasite hatası bildiriyor. Olay ve geçmiş kayıtların aksamaması için kontrol edilmelidir.',
        [
          { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
          { name: 'Cihaz Yanıtı', value: tfInfo.raw || 'Yanıt alınamadı', inline: false },
        ],
        0xdc2626
      );
    }
  } else if (statusInfo && !statusInfo.socConnected) {
    const lastSocAlert = st.alertedFaults.soc_fault || 0;
    if (nowMs - lastSocAlert > FAULT_ALERT_COOLDOWN_MS) {
      st.alertedFaults.soc_fault = nowMs;
      await sendHardwareDiscordEmbed(
        'KAMERA BİRİMİ UYARISI — 06 FTN 692',
        'JC182 video işleme birimi (SOC) bağlantı kaybı bildirdi.',
        [
          { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
          { name: 'SOC Durumu', value: statusInfo.socStatus || 'Link Down', inline: true },
        ],
        0xdc2626
      );
    }
  }

  // 2. 24V İveco Düşük Akü Kontrolü (< 23.2V)
  if (
    statusInfo?.batteryVoltage &&
    statusInfo.batteryVoltage > 5 &&
    statusInfo.batteryVoltage < JC182_CALIBRATION_PROFILE.lowBatteryThresholdV
  ) {
    const lastBatAlert = st.alertedFaults.low_battery_24v || 0;
    if (nowMs - lastBatAlert > FAULT_ALERT_COOLDOWN_MS) {
      st.alertedFaults.low_battery_24v = nowMs;
      await sendHardwareDiscordEmbed(
        'DÜŞÜK AKÜ GERİLİMİ — 06 FTN 692',
        `24V araç akü gerilimi güvenlik eşiğinin (${JC182_CALIBRATION_PROFILE.lowBatteryThresholdV}V) altına düştü.`,
        [
          { name: 'Ölçülen Gerilim', value: `${statusInfo.batteryVoltage.toFixed(1)} V`, inline: true },
          { name: 'Güvenlik Eşiği', value: `${JC182_CALIBRATION_PROFILE.lowBatteryThresholdV} V`, inline: true },
          { name: 'Kontak Durumu', value: statusInfo.accOn ? 'Açık' : 'Kapalı (Park)', inline: true },
        ],
        0xd97706
      );
    }
  }

  const summary = {
    checkedAt: new Date(nowMs).toISOString(),
    trigger: isScheduledWeekly ? 'weekly_silent' : 'manual',
    sdCard: tfInfo,
    deviceStatus: statusInfo,
    calibration: JC182_CALIBRATION_PROFILE,
  };

  await persistHardwareHealthState(imei, {
    lastHealthSummary: summary,
  });

  return summary;
}

async function ensureWeeklyHardwareHealthCheck(webToken, imei) {
  if (!db) return;
  const st = await hydrateHardwareHealthState(imei);
  const nowMs = Date.now();
  if (st.inFlight || nowMs - st.lastWeeklyCheckMs < WEEKLY_HEALTH_INTERVAL_MS) {
    return;
  }
  st.inFlight = true;
  st.lastWeeklyCheckMs = nowMs;
  try {
    await db
      .collection('system_health')
      .doc(`jc182_${imei}`)
      .set({ lastWeeklyCheckMs: nowMs, updatedAt: new Date(nowMs).toISOString() }, { merge: true });
    await runHardwareHealthCheck(webToken, imei, { isScheduledWeekly: true });
  } catch {
    // Arka plan haftalık kontrol hatasını sessiz yut
  } finally {
    st.inFlight = false;
  }
}

async function fetchRecentAlarms(webToken, imei, pageSize = 15) {
  const safePageSize = Math.min(50, Math.max(1, Number(pageSize) || 15));
  if (hasOpenApiCredentials()) {
    const nowMs = Date.now();
    const beginTime = formatUtcDate(new Date(nowMs - 7 * 86400 * 1000));
    const endTime = formatUtcDate(new Date(nowMs + 120 * 1000));
    const alarmRes = await callOpenApiWithToken('jimi.device.alarm.list', {
      imeis: String(imei),
      begin_time: beginTime,
      end_time: endTime,
      page_no: '1',
      page_size: String(safePageSize),
    });
    const list = Array.isArray(alarmRes?.result) ? alarmRes.result : [];
    return list.map((a, idx) => {
      const rawPush = a.pushTime || a.alertTime || a.createTime || '';
      const pushIso = parseTracksolidUtcTimeIso(rawPush);
      const displayTime = formatTrClockFromUtc(rawPush) || rawPush;
      return {
        id: String(a.id || `${a.imei || imei}_${a.alertTypeId || a.status || 'ALM'}_${rawPush || idx}`),
        imei: a.imei || String(imei),
        status: String(a.alertTypeId || a.status || ''),
        statusName: a.alarmTypeName || a.statusName || a.alarmName || 'Olay Bildirimi',
        pushTime: displayTime,
        pushIso,
        lat: a.lat,
        lng: a.lng,
        speed: Number(a.speed) || 0,
        eventAttachment: a.eventAttachment || null,
      };
    });
  }

  const alarmRes = await fetch(`${EU_WEB_API_URL}/v3/new/userMsg/listAlarm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: webToken,
    },
    body: JSON.stringify({ page: 1, pageSize: safePageSize, imei: String(imei) }),
  });
  const alarmData = await alarmRes.json();
  const list = alarmData?.data?.alarmList || [];
  return list.map((a) => ({
    id: a.id,
    imei: a.imei || String(imei),
    status: String(a.status || a.alarmType || ''),
    statusName: a.statusName || a.alarmName || 'Olay Bildirimi',
    pushTime: a.pushTime || a.createTime || '',
    pushIso: parseTracksolidLocalTimeIso(a.pushTime || a.createTime),
    lat: a.lat,
    lng: a.lng,
    speed: Number(a.speed) || 0,
    eventAttachment: a.eventAttachment || null,
  }));
}

async function checkCriticalHardwareAlarms(webToken, imei, latestDev = null) {
  const st = await hydrateHardwareHealthState(imei);
  const nowMs = Date.now();
  if (st.alarmWatchInFlight || nowMs - st.lastAlarmWatchMs < ALARM_WATCH_INTERVAL_MS) {
    return;
  }
  st.alarmWatchInFlight = true;
  st.lastAlarmWatchMs = nowMs;

  try {
    const settings = await getCompanyCameraSettings();
    let stateDirty = false;
    const pendingJobs = [];

    const alarms = await fetchRecentAlarms(webToken, imei, 15);

    for (const a of alarms) {
      if (!a?.id || st.alertedAlarmIds.has(a.id)) continue;
      const pushIso = a.pushIso || parseTracksolidLocalTimeIso(a.pushTime);
      const ageMs = pushIso ? nowMs - new Date(pushIso).getTime() : Infinity;
      if (!Number.isFinite(ageMs) || ageMs > ALARM_RECENCY_WINDOW_MS) continue;

      const statusCode = String(a.status || '').trim();
      const statusName = String(a.statusName || a.alarmName || '');
      const coordsText = a.lat && a.lng ? `${Number(a.lat).toFixed(5)}, ${Number(a.lng).toFixed(5)}` : '-';
      const speedText = `${Math.round(Number(a.speed) || 0)} km/h`;

      const isSosAlarm = statusCode === '1' || /\bsos\b|acil\s*durum/i.test(statusName);
      const isPowerCutAlarm =
        statusCode === '2' ||
        statusCode === '136' ||
        /güç\s*kes|power\s*(cut|off|disconnect)|harici.*kes|acc.*cut/i.test(statusName);
      const isLowPowerAlarm =
        statusCode === '19' ||
        statusCode === '14' ||
        /düşük.*(güç|voltaj|gerilim|akü|pil)|harici.*güç|low.*(power|voltage|battery)|aeplv/i.test(statusName);
      const isCrashAlarm =
        statusCode === '44' ||
        statusCode === '147' ||
        /çarpışma|kaza|crash|collision/i.test(statusName);
      const isVibrationAlarm =
        statusCode === '3' ||
        /titreşim|sarsıntı|vibration/i.test(statusName);
      const isSdFaultAlarm = /sd\s*kart|tf\s*card|hafıza\s*kart/i.test(statusName);

      if (isSosAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        if (settings.sosAlertEnabled) {
          pendingJobs.push(
            sendHardwarePushNotification({
              title: 'İnaner.tr',
              body: 'FTN Plakalı Araçda SOS Aktif edildi.',
              targetTab: 'map',
              urgent: true,
              eventType: 'sos',
              companyId: settings.companyId,
            }),
            lockEventAttachmentToCloud(webToken, imei, a, '1,0'),
            sendHardwareDiscordEmbed(
              'ACİL DURUM (SOS) AKTİF EDİLDİ — 06 FTN 692',
              'FTN Plakalı Araçda SOS Aktif edildi.',
              [
                { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
                { name: 'Hız / Konum', value: `${speedText} (${coordsText})`, inline: true },
                { name: 'Zaman', value: a.pushTime || '-', inline: true },
              ],
              0xdc2626
            )
          );
        }
        continue;
      }

      if (isPowerCutAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        if (settings.batteryAlertEnabled) {
          pendingJobs.push(
            sendHardwarePushNotification({
              title: 'İnaner.tr',
              body: 'FTN Plakalı Araçta Ana Güç Kesintisi Algılandı.',
              targetTab: 'map',
              urgent: true,
              eventType: 'power_cut',
              companyId: settings.companyId,
            }),
            sendHardwareDiscordEmbed(
              'ANA GÜÇ KESİNTİSİ ALARMI — 06 FTN 692',
              'JC182 ana besleme bağlantısı kesildi veya harici güç kaybı bildirildi.',
              [
                { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
                { name: 'Uyarı Türü', value: statusName || `Kod ${statusCode}`, inline: true },
                { name: 'Zaman', value: a.pushTime || '-', inline: true },
              ],
              0xdc2626
            )
          );
        }
        continue;
      }

      if (isLowPowerAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        if (settings.batteryAlertEnabled) {
          pendingJobs.push(
            sendHardwarePushNotification({
              title: 'İnaner.tr',
              body: 'FTN Plakalı Araçta Düşük Akü Gerilimi Algılandı.',
              targetTab: 'map',
              urgent: true,
              eventType: 'low_battery',
              companyId: settings.companyId,
            }),
            sendHardwareDiscordEmbed(
              'DÜŞÜK AKÜ ALARMI — 06 FTN 692',
              `JC182 donanımı 24V harici akü geriliminin ${JC182_CALIBRATION_PROFILE.lowBatteryThresholdV}V eşiğinin altına düştüğünü bildirdi.`,
              [
                { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
                { name: 'Uyarı Türü', value: statusName || `Kod ${statusCode}`, inline: true },
                { name: 'Zaman', value: a.pushTime || '-', inline: true },
              ],
              0xd97706
            )
          );
        }
        continue;
      }

      if (isCrashAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        if (settings.crashAlertEnabled) {
          pendingJobs.push(
            lockEventAttachmentToCloud(webToken, imei, a, '1,0'),
            sendHardwarePushNotification({
              title: 'İnaner.tr',
              body: 'FTN Plakalı Araçta Şiddetli Sarsıntı / Çarpışma Algılandı.',
              targetTab: 'map',
              urgent: true,
              eventType: 'crash',
              companyId: settings.companyId,
            }),
            sendHardwareDiscordEmbed(
              'ÇARPIŞMA / ŞİDDETLİ SARSINTI — 06 FTN 692',
              'JC182 donanımı çarpışma veya şiddetli darbe algıladı. Olay kaydı bulut kilitlendi.',
              [
                { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
                { name: 'Hız / Konum', value: `${speedText} (${coordsText})`, inline: true },
                { name: 'Zaman', value: a.pushTime || '-', inline: true },
              ],
              0xdc2626
            )
          );
        }
        continue;
      }

      if (isVibrationAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        if (settings.smartVibrationAlertEnabled) {
          const isParked = latestDev ? (String(latestDev.acc) === '0' || latestDev.staticType === 'PARKING') : true;
          const parkMins = latestDev ? (parseStationaryMinutes(latestDev.statusAbstract, latestDev.statusStr) || 0) : 0;
          const lastParkVibAt = st.alertedFaults.park_vibration || 0;
          if (isParked && parkMins >= 15 && nowMs - lastParkVibAt >= 30 * 60 * 1000) {
            st.alertedFaults.park_vibration = nowMs;
            pendingJobs.push(
              sendHardwarePushNotification({
                title: 'İnaner.tr',
                body: 'FTN Plakalı Araçta Park Halinde Sarsıntı Algılandı.',
                targetTab: 'map',
                urgent: true,
                eventType: 'park_vibration',
                companyId: settings.companyId,
              }),
              sendHardwareDiscordEmbed(
                'PARK HALİNDE SARSINTI ALARMI — 06 FTN 692',
                `Araç ${parkMins} dakikadır park halindeyken donanım darbe/sarsıntı bildirdi.`,
                [
                  { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
                  { name: 'Konum', value: coordsText, inline: true },
                  { name: 'Zaman', value: a.pushTime || '-', inline: true },
                ],
                0xd97706
              )
            );
          }
        }
        continue;
      }

      if (isSdFaultAlarm) {
        st.alertedAlarmIds.add(a.id);
        stateDirty = true;
        pendingJobs.push(
          sendHardwareDiscordEmbed(
            'HAFIZA KARTI ALARMI — 06 FTN 692',
            'JC182 donanımı hafıza kartı uyarısı bildirdi.',
            [
              { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
              { name: 'Uyarı Türü', value: statusName || `Kod ${statusCode}`, inline: true },
              { name: 'Zaman', value: a.pushTime || '-', inline: true },
            ],
            0xdc2626
          )
        );
      }
    }

    // Uzun Rölanti Uyarısı (ACC=1 ve 30+ dk rölanti)
    if (
      settings.idleAlertEnabled &&
      latestDev &&
      latestDev.staticType === 'IDLING' &&
      (latestDev.acc === '1' || latestDev.acc === 1)
    ) {
      const idleMins = parseStationaryMinutes(latestDev.statusAbstract, latestDev.statusStr) || 0;
      const lastIdleAlert = st.alertedFaults.long_idle || 0;
      if (idleMins >= 30 && nowMs - lastIdleAlert >= 2 * 3600 * 1000) {
        st.alertedFaults.long_idle = nowMs;
        stateDirty = true;
        pendingJobs.push(
          sendHardwarePushNotification({
            title: 'İnaner.tr',
            body: 'FTN Plakalı Araç 30 Dakikadır Rölantide Bekliyor.',
            targetTab: 'map',
            urgent: false,
            eventType: 'long_idle',
            companyId: settings.companyId,
          }),
          sendHardwareDiscordEmbed(
            'UZUN RÖLANTİ UYARISI — 06 FTN 692',
            `Araç yaklaşık ${idleMins} dakikadır kontağı açık şekilde rölantide bekliyor.`,
            [
              { name: 'Araç / Sürücü', value: '06 FTN 692 (Göksel)', inline: true },
              { name: 'Rölanti Süresi', value: `${idleMins} dk`, inline: true },
            ],
            0xd97706
          )
        );
      }
    }

    if (stateDirty) {
      await persistHardwareHealthState(imei);
    }
    if (pendingJobs.length > 0) {
      await Promise.allSettled(pendingJobs);
    }
  } catch {
    // Sessiz geç
  } finally {
    st.alarmWatchInFlight = false;
  }
}

async function fetchEquipmentCached(webToken, imei) {
  const key = String(imei);
  const now = Date.now();
  const hit = equipmentLookupCache.get(key);
  if (hit && now < hit.expiresAt) {
    return hit.dev;
  }

  let dev = null;
  if (hasOpenApiCredentials()) {
    const locRes = await callOpenApiWithToken('jimi.device.location.get', { imeis: key });
    const raw = Array.isArray(locRes?.result) ? locRes.result[0] : null;
    if (raw) {
      const speedKmh = Number(raw.speed) || 0;
      const isAccOn = raw.accStatus === '1' || raw.accStatus === 1 || raw.accStatus === 'ON';
      const isMovingHw = speedKmh >= 2;
      const isOnline = String(raw.status) !== '0';
      const staticType = isMovingHw ? '' : (isAccOn ? 'IDLING' : 'PARKING');
      const gpsTimeIso = parseTracksolidUtcTimeIso(raw.gpsTime);
      const computedStationaryMin =
        !isMovingHw && gpsTimeIso
          ? Math.max(0, Math.round((now - new Date(gpsTimeIso).getTime()) / 60000))
          : null;
      const powerValNum = Number(raw.powerValue);

      dev = {
        ...raw,
        imei: raw.imei || key,
        deviceName: raw.deviceName || 'Göksel',
        mcType: raw.mcType || 'JC182',
        acc: isAccOn ? '1' : '0',
        speed: speedKmh,
        direction: Number(raw.direction) || 0,
        status: isMovingHw ? 'MOVE' : (isOnline ? 'STATIC' : 'OFFLINE'),
        staticType,
        statusStr: isMovingHw
          ? `${speedKmh} km/h`
          : (isAccOn ? 'Rölanti' : (isOnline ? 'Park' : 'Çevrimdışı')),
        stationaryMinutes: computedStationaryMin,
        GPSSignal: raw.gpsSignal,
        voltage: Number.isFinite(powerValNum) && powerValNum > 5 ? `${powerValNum.toFixed(1)}V` : null,
        powerPercentage: raw.electQuantity || null,
        supportChannel: Number(raw.supportChannel) || 1,
        _source: 'open_api',
      };
    }
  } else {
    const searchRes = await fetch(`${EU_WEB_API_URL}/v3/new/newEquipment/globalSearchEquipment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: webToken,
      },
      body: JSON.stringify({ page: 1, pageSize: 20, searchStr: key }),
    });
    const searchData = await searchRes.json();
    dev = searchData?.data?.[0] || null;
  }

  if (dev) {
    equipmentLookupCache.set(key, { expiresAt: now + 2000, dev });
  }
  return dev;
}

function normalizeStreamUrls(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { url: null, fallbackUrl: null, rawUrl: null };
  }

  // Tracksolid medya sunucuları (4.6.5 / 4.9.5 / heytrack) aynı adreste hem WSS hem HTTPS destekler.
  // Mobil ve masaüstü tarayıcılarda HTTP chunked tamponlamasını önlemek için WSS birincil protokoldür.
  if (rawUrl.startsWith('https://')) {
    const wssUrl = rawUrl.replace(/^https:\/\//, 'wss://');
    return {
      url: wssUrl,
      fallbackUrl: rawUrl,
      rawUrl,
    };
  }

  if (rawUrl.startsWith('wss://')) {
    return {
      url: rawUrl,
      fallbackUrl: rawUrl.replace(/^wss:\/\//, 'https://'),
      rawUrl,
    };
  }

  if (rawUrl.includes('tracksolidpro.com') || rawUrl.includes('heytrack.com')) {
    const wssUrl = rawUrl.replace(/^(http|ws):\/\//, 'wss://');
    const httpsUrl = rawUrl.replace(/^(http|ws):\/\//, 'https://');
    return {
      url: wssUrl,
      fallbackUrl: httpsUrl,
      rawUrl,
    };
  }

  // Ham IP tabanlı şifresiz (http:// veya ws://) akışlarda HTTPS Mixed-Content engeli için güvenli proxy
  const httpTarget = rawUrl.startsWith('ws://') ? rawUrl.replace(/^ws:\/\//, 'http://') : rawUrl;
  const proxyUrl = `/api/camera-stream?action=proxy_flv&target=${encodeURIComponent(httpTarget)}`;
  return {
    url: proxyUrl,
    fallbackUrl: proxyUrl,
    rawUrl,
  };
}

// ── Tracksolid Pro EU Bulut Rota Geçmişi Önbelleği ─────────────────────
const trackHistoryCache = new Map();

async function fetchTrackHistoryInternal(dateStr, imei) {
  const targetImei = String(imei || '869058070168628');
  const nowTurkey = new Date(Date.now() + 3 * 3600 * 1000);
  const todayStr = nowTurkey.toISOString().slice(0, 10);
  const isToday = dateStr === todayStr;
  const cacheKey = `${targetImei}_${dateStr}`;
  const nowMs = Date.now();

  const cached = trackHistoryCache.get(cacheKey);
  if (cached) {
    const ttl = isToday ? 30 * 1000 : 24 * 3600 * 1000;
    if (nowMs - cached.at < ttl) {
      return cached.data;
    }
  }

  const parsed = [];
  let webSummaryMeta = null;

  if (hasOpenApiCredentials()) {
    const startUtcIso = new Date(`${dateStr}T00:00:00+03:00`).toISOString();
    const endUtcIso = new Date(`${dateStr}T23:59:59+03:00`).toISOString();
    const trkRes = await callOpenApiWithToken('jimi.device.track.list', {
      imei: targetImei,
      begin_time: startUtcIso.slice(0, 19).replace('T', ' '),
      end_time: endUtcIso.slice(0, 19).replace('T', ' '),
    });
    const rows = Array.isArray(trkRes?.result) ? trkRes.result : [];
    for (const p of rows) {
      const lat = parseFloat(p.lat);
      const lon = parseFloat(p.lng);
      const timestamp = parseTracksolidUtcTimeIso(p.gpsTime);
      if (isNaN(lat) || isNaN(lon) || Math.abs(lat) < 0.01 || !timestamp) continue;

      const acc =
        p.accStatus === 'ON' || p.accStatus === '1' || p.accStatus === 1 || p.ignition === 'ON'
          ? 1
          : 0;
      const heading = parseFloat(p.direction) || 0;
      const speedKmh = parseFloat(p.gpsSpeed) || 0;
      const speedKnots = Number((speedKmh / 1.852).toFixed(2));

      parsed.push({
        driverId: 'Göksel',
        deviceId: 'Göksel',
        lat,
        lon,
        speed: speedKnots,
        speedKmh,
        altitude: 0,
        heading,
        direction: heading,
        acc,
        ignition: acc === 1,
        timestamp,
        createdAt: timestamp,
        point_time: new Date(timestamp).getTime(),
      });
    }
  } else {
    const webToken = await getWebToken();
    const res = await fetch(`${EU_WEB_API_URL}/v3/new/newTrackInfo/getPointList`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: webToken,
      },
      body: JSON.stringify({
        mapType: 'GOOGLE',
        startTime: `${dateStr} 00:00:00`,
        endTime: `${dateStr} 23:59:59`,
        imei: targetImei,
      }),
    });

    const data = await res.json();
    webSummaryMeta = data?.data || null;
    const rawList = data?.data?.gpsPointStrList || [];
    if (Array.isArray(rawList)) {
      for (const str of rawList) {
        const parts = str.split('|');
        if (parts.length < 10) continue;
        const acc = parts[0] === '1' ? 1 : 0;
        const heading = parseFloat(parts[1]) || 0;
        const speedKmh = parseFloat(parts[6]) || 0;
        const gpsTime = parts[7];
        const lat = parseFloat(parts[8]);
        const lon = parseFloat(parts[9]);
        if (isNaN(lat) || isNaN(lon) || Math.abs(lat) < 0.01) continue;

        const speedKnots = Number((speedKmh / 1.852).toFixed(2));
        const timestamp = new Date(`${gpsTime.replace(' ', 'T')}+03:00`).toISOString();

        parsed.push({
          driverId: 'Göksel',
          deviceId: 'Göksel',
          lat,
          lon,
          speed: speedKnots,
          speedKmh,
          altitude: 0,
          heading,
          direction: heading,
          acc,
          ignition: acc === 1,
          timestamp,
          createdAt: timestamp,
          point_time: new Date(timestamp).getTime(),
        });
      }
    }
  }

  if (parsed.length === 0) {
    const emptyResult = {
      points: [],
      rawCount: 0,
      filteredCount: 0,
      totalKm: 0,
      idleMinutes: 0,
      tripsNum: 0,
      startAddress: '',
      endAddress: '',
    };
    trackHistoryCache.set(cacheKey, { at: nowMs, data: emptyResult });
    return emptyResult;
  }

  // 2. Dead-Reckoning Filtresi (Virajları, hız değişimlerini ve kontak geçişlerini korur)
  const filtered = [parsed[0]];
  for (let i = 1; i < parsed.length; i++) {
    const prev = filtered[filtered.length - 1];
    const curr = parsed[i];
    const isLast = i === parsed.length - 1;

    const distKm = haversineDistanceKm(prev.lat, prev.lon, curr.lat, curr.lon);
    const headingDiff = Math.abs((curr.heading - prev.heading + 180) % 360 - 180);
    const speedDiffKmh = Math.abs(curr.speedKmh - prev.speedKmh);
    const accChanged = curr.acc !== prev.acc;
    const timeDiffSec = (curr.point_time - prev.point_time) / 1000;

    if (
      isLast ||
      accChanged ||
      (headingDiff >= 18 && distKm >= 0.03) ||
      speedDiffKmh >= 20 ||
      (prev.speedKmh < 3 && curr.speedKmh >= 3) ||
      (prev.speedKmh >= 3 && curr.speedKmh < 3) ||
      distKm >= 0.8 ||
      timeDiffSec >= 180
    ) {
      filtered.push(curr);
    }
  }

  // 3. Gerçek Kilometre & Kontak Açık Rölanti Hesabı
  let totalKm = parseFloat(webSummaryMeta?.totalMileage) || 0;
  if (!totalKm) {
    for (let i = 1; i < parsed.length; i++) {
      const d = haversineDistanceKm(parsed[i - 1].lat, parsed[i - 1].lon, parsed[i].lat, parsed[i].lon);
      if (d > 0.003 && d < 5) totalKm += d;
    }
    totalKm = Number(totalKm.toFixed(1));
  }

  let idleSec = 0;
  for (let i = 1; i < parsed.length; i++) {
    const p1 = parsed[i - 1];
    const p2 = parsed[i];
    const dtSec = Math.max(0, (p2.point_time - p1.point_time) / 1000);
    if (p1.acc === 1 && p1.speedKmh < 3 && dtSec > 0 && dtSec <= 1800) {
      idleSec += dtSec;
    }
  }
  const idleMinutes = Math.round(idleSec / 60);

  const result = {
    points: filtered,
    rawCount: parsed.length,
    filteredCount: filtered.length,
    totalKm,
    idleMinutes,
    tripsNum: webSummaryMeta?.tripsNum || 0,
    startAddress: webSummaryMeta?.startAddress || '',
    endAddress: webSummaryMeta?.endAddress || '',
  };

  trackHistoryCache.set(cacheKey, { at: nowMs, data: result });
  return result;
}

export default async function cameraStreamHandler(req, res) {
  setStrictCors(req, res);
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const {
    action = 'live',
    imei,
    driverId,
    period = 'all',
    sync_gps,
    channel = '1',
    codeType = '2',
    date,
    beginTime,
    endTime,
    appId: rawAppId,
    type = '0',
    target,
    cmd,
    mode = 'ON',
    keepLight,
    force,
    pageSize = '10',
  } = { ...(req.query || {}), ...(req.body || {}) };

  // ── 0. HTTPS FLV Akış Proxy'si (SSRF Korumalı) ──
  if (action === 'proxy_flv' && target) {
    try {
      const safeTarget = validateSafeMediaTarget(target);
      const upstream = await fetch(safeTarget, { redirect: 'error' });
      if (!upstream.ok || !upstream.body) {
        return res.status(upstream.status || 502).json({ error: 'Medya akışına bağlanılamadı' });
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/x-flv');
      res.setHeader('Cache-Control', 'no-store');
      Readable.fromWeb(upstream.body).pipe(res);
      return;
    } catch (err) {
      return res.status(403).json({ error: err.message });
    }
  }

  // ── 0.1 Orijinal Kamera Görsel Proxy'si (SSRF Korumalı) ──
  if (action === 'proxy_img' && target) {
    try {
      const safeTarget = validateSafeMediaTarget(target);
      const upstream = await fetch(safeTarget, { redirect: 'error' });
      if (!upstream.ok || !upstream.body) {
        return res.status(upstream.status || 502).json({ error: 'Görsel yüklenemedi' });
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      Readable.fromWeb(upstream.body).pipe(res);
      return;
    } catch (err) {
      return res.status(403).json({ error: err.message });
    }
  }

  // ── 0.1 TRACKSOLID PRO EU BULUT GEÇMİŞİ (Sıfır 4G SIM Kotası & Tam Rota) ──
  if (action === 'track_history') {
    try {
      const nowTr = new Date(Date.now() + 3 * 3600 * 1000);
      const todayStr = nowTr.toISOString().slice(0, 10);
      const targetDate = date || todayStr;
      const targetImei = String(imei || '869058070168628');
      const targetDriver = String(driverId || 'Göksel');

      const result = await fetchTrackHistoryInternal(targetDate, targetImei);
      return res.status(200).json({
        success: true,
        driverId: targetDriver,
        imei: targetImei,
        date: targetDate,
        totalKm: result.totalKm,
        idleMinutes: result.idleMinutes,
        rawCount: result.rawCount,
        filteredCount: result.filteredCount,
        tripsNum: result.tripsNum,
        startAddress: result.startAddress,
        endAddress: result.endAddress,
        points: result.points,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err.message,
        points: [],
      });
    }
  }

  // ── 0.2 DÖNEMSEL TELEMETRİ ÖZETİ (Mazot Kartları İçin GPS KM & Rölanti Süresi) ──
  if (action === 'period_telemetry') {
    const targetDriver = String(driverId || 'Göksel').trim();
    const targetPeriod = String(period || 'all').trim(); // 'all' veya 'YYYY-MM'
    const isCameraTruck = targetDriver === 'Göksel' || targetDriver === 'Goksel' || String(imei || '') === '869058070168628';
    // JC182 kontak (ACC) donanımının araca bağlandığı tarih (öncesindeki telefon GPS verilerinde kontak bilgisi yoktur)
    const JC182_ACTIVATION_DATE = '2026-11-04';

    try {
      const nowTr = new Date(Date.now() + 3 * 3600 * 1000);
      const todayStr = nowTr.toISOString().slice(0, 10);
      const datesToFetch = [];

      if (/^\d{4}-\d{2}$/.test(targetPeriod)) {
        const [yStr, mStr] = targetPeriod.split('-');
        const y = parseInt(yStr, 10);
        const m = parseInt(mStr, 10);
        const daysInMonth = new Date(y, m, 0).getDate();
        for (let d = 1; d <= daysInMonth; d++) {
          const dStr = `${yStr}-${mStr}-${String(d).padStart(2, '0')}`;
          if (dStr <= todayStr) datesToFetch.push(dStr);
        }
      } else if (targetPeriod === 'year') {
        const curYear = todayStr.slice(0, 4);
        const startMs = new Date(`${curYear}-01-01T00:00:00Z`).getTime();
        const endMs = new Date(`${todayStr}T00:00:00Z`).getTime();
        for (let ms = startMs; ms <= endMs; ms += 86400 * 1000) {
          datesToFetch.push(new Date(ms).toISOString().slice(0, 10));
        }
      } else {
        // 'all' seçiliyse tüm aktif geçmişi (2026-09-01'den bugüne) önbellekli tara
        const startMs = new Date('2026-09-01T00:00:00Z').getTime();
        const endMs = new Date(`${todayStr}T00:00:00Z`).getTime();
        for (let ms = startMs; ms <= endMs; ms += 86400 * 1000) {
          datesToFetch.push(new Date(ms).toISOString().slice(0, 10));
        }
      }

      const periodHasAccData = isCameraTruck && datesToFetch.some((d) => d >= JC182_ACTIVATION_DATE);

      // 1. Önce Cloudflare Edge D1 yerel toplama ucunu dene (güncel şema v2 aktifse <30ms yanıt verir)
      try {
        const edgeUrl = `https://www.inaner.tr/api/save-location?action=get_period_stats&v=2&driverId=${encodeURIComponent(targetDriver)}&period=${encodeURIComponent(targetPeriod)}&token=inaner123`;
        const edgeRes = await fetch(edgeUrl);
        const edgeJson = await edgeRes.json();
        if (edgeJson?.source === 'cloudflare_d1_period_v2' && edgeJson?.success) {
          let liveIdleAdd = 0;
          if (periodHasAccData && datesToFetch.includes(todayStr)) {
            try {
              const wt = hasOpenApiCredentials() ? null : await getWebToken();
              const dev = await fetchEquipmentCached(wt, imei || '869058070168628');
              if (dev && dev.staticType === 'IDLING' && (dev.acc === '1' || dev.acc === 1)) {
                liveIdleAdd = dev.stationaryMinutes ?? parseStationaryMinutes(dev.statusAbstract, dev.statusStr) ?? 0;
              }
            } catch {
              // ignore live idle lookup failure
            }
          }
          return res.status(200).json({
            success: true,
            driverId: targetDriver,
            period: targetPeriod,
            gpsKm: Number((edgeJson.gpsKm || 0).toFixed(1)),
            idleMinutes: periodHasAccData ? (edgeJson.idleMinutes || 0) + liveIdleAdd : 0,
            tripCount: edgeJson.tripCount || 0,
            hasHardwareAcc: periodHasAccData,
          });
        }
      } catch {
        // Edge ucu henüz v2 şemasına geçmediyse aşağıdaki D1 günlük geçmiş toplama katmanını kullan
      }

      // 2. D1 get_history üzerinden gerçek GPS mesafe ve kontak (ACC) bazlı rölanti hesabı
      // Park halini (ACC=0 veya sefer sonu/uzun park duruşlarını) kesin olarak rölantiden ayırır.
      const computeDayMetrics = (pts, dStr) => {
        if (!Array.isArray(pts) || pts.length < 2) return { km: 0, idleMin: 0, trips: 0 };
        const canMeasureIdle = isCameraTruck && dStr >= JC182_ACTIVATION_DATE;
        let km = 0;
        let idleSec = 0;
        let stopStartMs = 0;
        let trips = 0;
        let inTrip = false;
        let lastMoveMs = 0;

        for (let i = 1; i < pts.length; i++) {
          const p1 = pts[i - 1];
          const p2 = pts[i];
          const t1 = Number(p1.point_time) || new Date(p1.timestamp).getTime();
          const t2 = Number(p2.point_time) || new Date(p2.timestamp).getTime();
          const dtSec = Math.max(0, (t2 - t1) / 1000);
          if (dtSec <= 0) continue;

          const dist = haversineDistanceKm(Number(p1.lat), Number(p1.lon), Number(p2.lat), Number(p2.lon));
          const s1Kmh = (Number(p1.speed) || 0) * 1.852;
          const s2Kmh = (Number(p2.speed) || 0) * 1.852;

          if (dist > 0.003 && dist < 5) {
            km += dist;
          }

          const hasExplicitAcc = p1.acc !== undefined && p1.acc !== null && p1.acc !== '';

          if (s2Kmh >= 5) {
            // Kontak verisi varsa ve önceki nokta kontak açık duruş (ACC=1, hız < 3) ise kalkışa kadar geçen süre gerçek rölantidir
            if (canMeasureIdle) {
              if (hasExplicitAcc) {
                if (Number(p1.acc) === 1 && s1Kmh < 3 && dtSec <= 1800) {
                  idleSec += dtSec;
                }
              } else if (inTrip && s1Kmh < 3) {
                const fullStopSec = (t2 - (stopStartMs || t1)) / 1000;
                if (fullStopSec > 0 && fullStopSec <= 600) {
                  idleSec += fullStopSec;
                }
              }
            }
            if (!inTrip || (lastMoveMs > 0 && (t2 - lastMoveMs) > 30 * 60 * 1000)) {
              trips += 1;
              inTrip = true;
            }
            stopStartMs = 0;
            lastMoveMs = t2;
          } else if (canMeasureIdle) {
            if (hasExplicitAcc) {
              // Donanım kontak (ACC) verisi mevcut: SADECE p1'de kontak açık (ACC=1) ve hız < 3 km/h iken rölanti say (ACC 1->0 kapanış anına kadar olan rölanti dahil; ACC=0 Park süresi 0 sn)
              stopStartMs = 0;
              if (Number(p1.acc) === 1 && s1Kmh < 3 && dtSec <= 1800) {
                idleSec += dtSec;
              }
              if (Number(p1.acc) === 0 || Number(p2.acc) === 0) {
                inTrip = false;
              }
            } else if (inTrip && s1Kmh < 3) {
              if (!stopStartMs) stopStartMs = t1;
              if ((t2 - stopStartMs) > 10 * 60 * 1000) {
                // 10 dakikayı aşan duruşlar Park kabul edilir
                inTrip = false;
              }
            }
          } else if (lastMoveMs > 0 && (t2 - lastMoveMs) > 30 * 60 * 1000) {
            inTrip = false;
          }
        }
        // Not: Gün veya sefer sonunda hareket etmeden kalan pendingIdleSec (Park süresi) kasıtlı olarak eklenmez.
        return { km, idleMin: canMeasureIdle ? Math.round(idleSec / 60) : 0, trips };
      };

      let totalKm = 0;
      let totalIdleMin = 0;
      let totalTrips = 0;

      // 15'erli gruplar halinde paralel ve önbellekli sorgula
      for (let i = 0; i < datesToFetch.length; i += 15) {
        const chunk = datesToFetch.slice(i, i + 15);
        const chunkResults = await Promise.all(
          chunk.map(async (dStr) => {
            const cacheKey = `v2_${targetDriver}_${dStr}`;
            if (dStr < todayStr && pastDayStatsCache.has(cacheKey)) {
              return pastDayStatsCache.get(cacheKey);
            }

            // Kameralı araç (Göksel) için buluttan eksiksiz gerçek mesafe ve rölantiyi çek
            if (isCameraTruck && dStr >= JC182_ACTIVATION_DATE) {
              try {
                const hist = await fetchTrackHistoryInternal(dStr, imei || '869058070168628');
                if (hist && (hist.totalKm > 0 || hist.points.length > 0)) {
                  const metrics = {
                    km: hist.totalKm,
                    idleMin: hist.idleMinutes,
                    trips: hist.tripsNum || (hist.totalKm > 5 ? 1 : 0),
                  };
                  if (dStr < todayStr) {
                    pastDayStatsCache.set(cacheKey, metrics);
                  }
                  return metrics;
                }
              } catch {
                // Hata durumunda D1 fallback katmanına devam et
              }
            }

            try {
              const r = await fetch(
                `https://www.inaner.tr/api/save-location?action=get_history&driverId=${encodeURIComponent(targetDriver)}&date=${dStr}&token=inaner123`
              );
              const j = await r.json();
              const metrics = computeDayMetrics(j?.points || [], dStr);
              if (dStr < todayStr) {
                pastDayStatsCache.set(cacheKey, metrics);
              }
              return metrics;
            } catch {
              return { km: 0, idleMin: 0, trips: 0 };
            }
          })
        );
        for (const m of chunkResults) {
          totalKm += m.km;
          totalIdleMin += m.idleMin;
          totalTrips += m.trips;
        }
      }

      // Kameralı araç şu an canlı rölantideyse (ACC=1 & IDLING), aktif rölanti dakikasını ekle
      if (periodHasAccData && datesToFetch.includes(todayStr)) {
        try {
          const wt = hasOpenApiCredentials() ? null : await getWebToken();
          const dev = await fetchEquipmentCached(wt, imei || '869058070168628');
          if (dev && dev.staticType === 'IDLING' && (dev.acc === '1' || dev.acc === 1)) {
            const liveIdle = dev.stationaryMinutes ?? parseStationaryMinutes(dev.statusAbstract, dev.statusStr) ?? 0;
            totalIdleMin += liveIdle;
          }
        } catch {
          // ignore
        }
      }

      return res.status(200).json({
        success: true,
        driverId: targetDriver,
        period: targetPeriod,
        gpsKm: Number(totalKm.toFixed(1)),
        idleMinutes: periodHasAccData ? totalIdleMin : 0,
        tripCount: totalTrips,
        hasHardwareAcc: periodHasAccData,
      });
    } catch (err) {
      return res.status(200).json({
        success: false,
        driverId: targetDriver,
        period: targetPeriod,
        gpsKm: 0,
        idleMinutes: 0,
        tripCount: 0,
        hasHardwareAcc: isCameraTruck,
        error: err.message,
      });
    }
  }

  if (!imei) {
    return res.status(400).json({ error: 'IMEI parametresi zorunludur.' });
  }

  const appId = ensureAppId(rawAppId);

  try {
    const useOpenApi = hasOpenApiCredentials();
    const webToken = useOpenApi ? null : await getWebToken();

    // ── 1. CANLI YAYIN ADRESİ AL (Sıfır bloklama: anında WSS-FLV adresi döndürür) ──
    if (action === 'live') {
      try {
        let rawStreamUrl = null;
        let streamCode = 0;
        let streamMsg = null;

        if (useOpenApi) {
          const openRes = await callOpenApiWithToken('jimi.device.media.live.stream', {
            imei: String(imei),
            channel: String(channel),
            appId,
          });
          streamCode = openRes?.code ?? 0;
          streamMsg = openRes?.message || null;
          rawStreamUrl =
            typeof openRes?.result === 'string'
              ? openRes.result
              : openRes?.result?.url || openRes?.result?.flvUrl || openRes?.result?.wssUrl || null;
        } else {
          const streamRes = await fetch(
            `${EU_WEB_API_URL}/v3/new/newVideo/getLiveStreamUrl?imei=${encodeURIComponent(imei)}&channel=${encodeURIComponent(channel)}&codeType=${encodeURIComponent(codeType)}`,
            { headers: { Authorization: webToken } }
          );
          const streamData = await streamRes.json();
          streamCode = streamData?.code ?? 0;
          streamMsg = streamData?.msg || null;
          rawStreamUrl =
            streamData?.data?.liveStreamUrl ||
            streamData?.data?.url ||
            streamData?.data?.flvUrl ||
            (typeof streamData?.data === 'string' ? streamData.data : null);
        }

        if (rawStreamUrl) {
          const { url, fallbackUrl, rawUrl } = normalizeStreamUrls(rawStreamUrl);
          return res.status(200).json({
            code: 0,
            url,
            fallbackUrl,
            rawUrl,
            appId,
            channel: String(channel),
            offline: false,
          });
        }

        // Akış URL'si alınamadıysa son konum ve telemetri durumunu çek
        let telemetry = null;
        try {
          telemetry = await fetchEquipmentCached(webToken, imei);
        } catch {
          // Telemetri sessiz geç
        }

        return res.status(200).json({
          code: streamCode || 30032,
          offline: true,
          message: telemetry?.statusStr || streamMsg || 'Araç park modunda. Canlı görüntü için kamerayı uyandırabilirsiniz.',
          telemetry,
          appId,
          channel: String(channel),
        });
      } catch (streamErr) {
        return res.status(200).json({
          code: 500,
          offline: true,
          message: streamErr.message,
          appId,
        });
      }
    }

    // ── 2. CİHAZ ANLIK KONUM & GERÇEK TELEMETRİ SORGULA ──
    if (action === 'location' || action === 'telemetry') {
      const dev = await fetchEquipmentCached(webToken, imei);
      if (dev) {
        const isAccOn = dev.acc === '1' || dev.acc === 1;
        const speedKmh = Number(dev.speed) || 0;
        const heading = Number(dev.direction) || 0;
        const isMovingHw = dev.status === 'MOVE' || speedKmh >= 2;
        const isIdling = !isMovingHw && (dev.staticType === 'IDLING' || isAccOn);
        const isParked = !isMovingHw && (dev.staticType === 'PARKING' || !isAccOn);
        const stationaryMinutes = isMovingHw
          ? null
          : (dev.stationaryMinutes ?? parseStationaryMinutes(dev.statusAbstract, dev.statusStr));
        const parseTimeIso = dev._source === 'open_api' ? parseTracksolidUtcTimeIso : parseTracksolidLocalTimeIso;
        const gpsTimeIso = parseTimeIso(dev.gpsTime);
        const hbTimeIso = parseTimeIso(dev.hbTime);
        const latestIso =
          gpsTimeIso && hbTimeIso
            ? (new Date(gpsTimeIso).getTime() >= new Date(hbTimeIso).getTime() ? gpsTimeIso : hbTimeIso)
            : (hbTimeIso || gpsTimeIso || new Date().toISOString());
        const parsedLat = Number(dev.lat);
        const parsedLon = Number(dev.lng);

        const cachedHw = hardwareStatusCache.get(String(dev.imei || imei));
        const activeHwCache = cachedHw && Date.now() < cachedHw.expiresAt ? cachedHw : null;

        const parsedSatellites =
          dev.gpsNum !== null && dev.gpsNum !== undefined && dev.gpsNum !== ''
            ? Number(dev.gpsNum)
            : activeHwCache?.satellitesUsed ?? null;
        const parsedGpsSignal =
          dev.GPSSignal !== null && dev.GPSSignal !== undefined && dev.GPSSignal !== ''
            ? Number(dev.GPSSignal)
            : null;
        const realVoltage =
          dev.voltage ||
          dev.externalPower ||
          dev.nominalVoltage ||
          (activeHwCache?.batteryVoltage ? `${activeHwCache.batteryVoltage.toFixed(1)}V` : null);

        // Haftalık sessiz SD kart sağlık denetimi (CAMERA,TF#) ve 30 sn'lik SOS/donanım alarm takibi
        void ensureWeeklyHardwareHealthCheck(webToken, String(dev.imei || imei));
        await Promise.race([
          checkCriticalHardwareAlarms(webToken, String(dev.imei || imei), dev),
          new Promise((r) => setTimeout(r, 4000)),
        ]).catch(() => {});

        // Kamera GPS ve Kontak (ACC) otoritesini Cloudflare Edge D1'e senkronize et
        if (
          sync_gps === '1' &&
          Number.isFinite(parsedLat) &&
          Number.isFinite(parsedLon) &&
          (Math.abs(parsedLat) > 0.001 || Math.abs(parsedLon) > 0.001)
        ) {
          const imeiKey = String(dev.imei || imei);
          const prevPush = lastEdgeCameraPush.get(imeiKey);
          const nowMs = Date.now();
          const accNumeric = isAccOn ? 1 : 0;
          const currentGpsTime = String(dev.gpsTime || '');
          const gpsFixAdvanced = Boolean(currentGpsTime && (!prevPush || prevPush.gpsTime !== currentGpsTime));
          // Hareket halindeyken eski GPS koordinatını yeni zaman damgasıyla tekrar basıp simgeyi geri sıçratma;
          // yalnızca yeni uydu konumu (gpsTime) geldiğinde veya kontak/durum değiştiğinde ilet
          const shouldPush =
            !prevPush ||
            prevPush.acc !== accNumeric ||
            prevPush.status !== (dev.status || '') ||
            (isMovingHw ? gpsFixAdvanced : nowMs - prevPush.at >= 20000);

          if (shouldPush) {
            lastEdgeCameraPush.set(imeiKey, {
              at: nowMs,
              gpsTime: currentGpsTime,
              acc: accNumeric,
              status: dev.status || '',
              lat: parsedLat,
              lon: parsedLon,
            });
            const trackerToken = process.env.TRACKER_TOKEN || 'inaner123';
            const speedKnots = Number((speedKmh / 1.852).toFixed(2));
            const coordIso = gpsTimeIso || latestIso;
            fetch(`https://www.inaner.tr/api/save-location?token=${encodeURIComponent(trackerToken)}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Forwarded-From': 'Cloudflare-Edge',
              },
              body: JSON.stringify({
                id: 'Göksel',
                driverId: 'Göksel',
                deviceId: 'Göksel',
                source: 'jc182_camera',
                lat: parsedLat,
                lon: parsedLon,
                speed: speedKnots,
                altitude: 0,
                heading,
                direction: heading,
                acc: accNumeric,
                isIdling: isIdling ? 1 : 0,
                staticType: dev.staticType || '',
                stationaryMinutes,
                timestamp: coordIso,
              }),
            }).catch(() => {});
          }
        }

        return res.status(200).json({
          code: 0,
          success: true,
          deviceId: 'Göksel',
          deviceName: dev.deviceName || 'Göksel',
          imei: dev.imei,
          model: dev.mcType || 'JC182',
          lat: Number.isFinite(parsedLat) ? parsedLat : null,
          lon: Number.isFinite(parsedLon) ? parsedLon : null,
          speed: speedKmh,
          heading,
          acc: isAccOn ? 1 : 0,
          accText: isAccOn ? 'Kontak Açık' : 'Kontak Kapalı',
          isMoving: isMovingHw,
          isIdling,
          isParked,
          staticType: dev.staticType || '',
          stationaryMinutes,
          status: dev.status,
          hwStatus: dev.status || (isMovingHw ? 'MOVE' : 'STATIC'),
          statusStr: dev.statusStr || (isMovingHw ? `${speedKmh} km/h` : (isAccOn ? 'Rölanti' : 'Park')),
          gpsTime: dev.gpsTime || null,
          hbTime: dev.hbTime || null,
          gpsTimeIso,
          hbTimeIso,
          timestampIso: latestIso,
          satellites: Number.isFinite(parsedSatellites) && parsedSatellites > 0 ? parsedSatellites : null,
          gpsSignal: Number.isFinite(parsedGpsSignal) ? parsedGpsSignal : null,
          voltage: realVoltage ? String(realVoltage) : null,
          battery: dev.powerPercentage || null,
          supportChannel: Number(dev.supportChannel) || 1,
        });
      }
      return res.status(404).json({ error: 'Cihaz bulunamadı.' });
    }

    // ── 2.1 CİHAZ OLAY VE ALARM BİLDİRİMLERİ (Titreşim, Çarpışma, ADAS, Park Olayları) ──
    if (action === 'alarms') {
      const rawAlarms = await fetchRecentAlarms(webToken, imei, pageSize);
      const alarms = rawAlarms.map((a) => ({
        id: a.id,
        imei: a.imei,
        typeCode: a.status || '',
        title: a.statusName || 'Olay Bildirimi',
        time: a.pushTime || '',
        lat: a.lat,
        lon: a.lng,
        speed: Number(a.speed) || 0,
        eventAttachment: a.eventAttachment || null,
        hasMedia: Boolean(a.eventAttachment),
      }));
      return res.status(200).json({ code: 0, success: true, alarms });
    }

    // ── 3. SD KART GEÇMİŞ KAYIT LİSTESİ SORGULA (Jimi JC182 / JC450) ──
    if (action === 'history') {
      const todayTr = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
      const targetDate = date || todayTr;

      // 4 Kasım 2026 öncesinde araçta henüz kamera donanımı takılı değildi
      if (targetDate < '2026-11-04') {
        return res.status(200).json({
          code: 0,
          segments: [],
          recordedDates: [],
          cached: true,
          appId,
          message: 'Bu tarihte araçta kamera donanımı bulunmamaktadır.',
        });
      }

      const forceRefresh = req.query?.force === '1';
      const cacheKey = `${imei}_${targetDate}_${channel}`;
      const nowMs = Date.now();

      if (!forceRefresh) {
        const cachedHit = historyListServerCache.get(cacheKey);
        if (cachedHit && nowMs < cachedHit.expiresAt && cachedHit.segments.length > 0) {
          return res.status(200).json({
            code: 0,
            segments: cachedHit.segments,
            recordedDates: [targetDate],
            cached: true,
            appId,
          });
        }
      }

      try {
        let queryPromise = !forceRefresh ? inflightHistoryRequests.get(cacheKey) : null;

        if (!queryPromise) {
          queryPromise = (async () => {
            const runSingleHistoryAttempt = async (maxPolls) => {
              if (useOpenApi) {
                const instructionId = crypto.randomUUID().replace(/-/g, '');
                const cmdRes = await callOpenApiWithToken('jimi.device.media.history.list.cmd', {
                  imei: String(imei),
                  channel: String(channel),
                  dateTime: targetDate,
                  instructionId,
                  appId,
                });
                if (cmdRes?.code !== 0) {
                  return { answered: false, list: [] };
                }

                for (let poll = 0; poll < maxPolls; poll++) {
                  await new Promise((r) => setTimeout(r, 950));
                  try {
                    const listRes = await callOpenApiWithToken('jimi.device.media.history.list.get', {
                      instructionId,
                    });
                    if (listRes?.code === 0 && Array.isArray(listRes?.result)) {
                      return { answered: true, list: listRes.result };
                    }
                    if (listRes?.code !== 1207) {
                      break;
                    }
                  } catch {
                    // bekle ve tekrar dene
                  }
                }
                return { answered: false, list: [] };
              }

              const instructionId = 'ins_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
              await fetch(`${EU_WEB_API_URL}/v3/new/newVideo/historyVideo/getHistoryVideoListToSendIns`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: webToken,
                },
                body: JSON.stringify({
                  channel: Number(channel),
                  dateTime: targetDate,
                  imei: String(imei),
                  platform: 'web',
                  alarmFlag: 0,
                  resourceType: 0,
                  codeType: 0,
                  storageType: 0,
                  instructionId,
                }),
              });

              for (let poll = 0; poll < maxPolls; poll++) {
                await new Promise((r) => setTimeout(r, 950));
                try {
                  const pollRes = await fetch(
                    `${EU_WEB_API_URL}/v3/new/newVideo/historyVideo/getHistoryVideoListRoundRobin/${instructionId}`,
                    { headers: { Authorization: webToken } }
                  );
                  const pollData = await pollRes.json();
                  if (pollData?.code === 10000 && Array.isArray(pollData?.data)) {
                    return { answered: true, list: pollData.data };
                  }
                } catch {
                  // bekle ve tekrar dene
                }
              }
              return { answered: false, list: [] };
            };

            // 1. Deneme: 170+ segmentlik 4G Cat-1 listeleri 6-9 sn sürebildiği için 10 tura kadar bekle (geldiği an çıkar)
            let attempt = await runSingleHistoryAttempt(10);

            // Canlı yayın kapanışı sırasında ilk komut düşerse 1 kez taze instruction ile tekrarla
            if (!attempt.answered) {
              await new Promise((r) => setTimeout(r, 400));
              attempt = await runSingleHistoryAttempt(6);
            }

            return attempt.list;
          })();

          inflightHistoryRequests.set(cacheKey, queryPromise);
        }

        let rawList = [];
        try {
          rawList = await queryPromise;
        } finally {
          if (inflightHistoryRequests.get(cacheKey) === queryPromise) {
            inflightHistoryRequests.delete(cacheKey);
          }
        }

        const segments = rawList.map((item, idx) => ({
          id: `${targetDate}_seg_${idx}_${item.sortBeginTime || idx}`,
          startTime: useOpenApi ? formatTrHHMMFromUtc(item.beginTime) : (item.beginTime || '').slice(11, 16),
          endTime: useOpenApi ? formatTrHHMMFromUtc(item.endTime) : (item.endTime || '').slice(11, 16),
          beginTime: item.beginTime || '',
          endTimeFull: item.endTime || '',
          channel: item.channel || String(channel),
          codeType: item.codeType || Number(codeType),
          fileSize: item.fileSize || 0,
          fileName: item.fileName || null,
          url: item.url || '',
        }));

        if (segments.length > 0) {
          const ttlMs = targetDate === todayTr ? 45 * 1000 : 10 * 60 * 1000;
          historyListServerCache.set(cacheKey, {
            expiresAt: Date.now() + ttlMs,
            segments,
          });
        }

        return res.status(200).json({
          code: 0,
          segments,
          recordedDates: segments.length > 0 ? [targetDate] : [],
          appId,
        });
      } catch (err) {
        return res.status(200).json({
          code: 500,
          segments: [],
          recordedDates: [],
          message: err.message,
          appId,
        });
      }
    }

    // ── 4. SD KART GEÇMİŞ VİDEO AKIŞ ADRESİ AL (Jimi JC182 / JC450) ──
    if (action === 'history_stream') {
      try {
        let rawStreamUrl = null;
        let streamCode = 0;

        if (useOpenApi) {
          const playRes = await callOpenApiWithToken('jimi.device.media.history.stream', {
            imei: String(imei),
            channel: String(channel),
            beginTime: beginTime || '',
            endTime: endTime || '',
            fileNameList: req.query?.fileNameList || req.body?.fileNameList || '',
            appId,
          });
          streamCode = playRes?.code ?? 0;
          rawStreamUrl = typeof playRes?.result === 'string' ? playRes.result : playRes?.result?.url || null;
        } else {
          const playRes = await fetch(`${EU_WEB_API_URL}/v3/new/newVideo/historyVideo/getPullStreamUrl`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: webToken,
            },
            body: JSON.stringify({
              channel: Number(channel),
              imei: String(imei),
              resourceType: 0,
              codeType: 0,
              storageType: 0,
              playMethod: 0,
              forwardRewind: 0,
              instructionId: 'ins_' + Date.now(),
              platform: 'web',
              beginTime: beginTime || '',
              endTime: endTime || '',
            }),
          });
          const playData = await playRes.json();
          streamCode = playData?.code ?? 0;
          rawStreamUrl =
            playData?.data?.historyVideoStreamUrl ||
            playData?.data?.url ||
            playData?.data?.liveStreamUrl ||
            (typeof playData?.data === 'string' ? playData.data : null);
        }

        const { url, fallbackUrl, rawUrl } = normalizeStreamUrls(rawStreamUrl);

        return res.status(200).json({
          code: streamCode,
          url,
          fallbackUrl,
          rawUrl,
          appId,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }

    // ── 5. AKIŞI DURDUR / SIM KOTASINI KORU ──
    if (action === 'close_stream') {
      const closeJob = useOpenApi
        ? callOpenApiWithToken('jimi.device.media.close.stream', {
            imei: String(imei),
            channel: String(channel),
            type: String(type),
            appId,
          }).catch(() => {})
        : fetch(`${EU_WEB_API_URL}/v3/new/newVideo/closeStream`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: webToken,
            },
            body: JSON.stringify({
              imei: String(imei),
              channel: Number(channel),
              type: String(type),
              appId,
            }),
          }).catch(() => {});

      const jobs = [closeJob];
      if (String(type) === '0' && keepLight !== '1') {
        jobs.push(
          Promise.race([
            getCompanyCameraSettings(false)
              .then((camSettings) =>
                camSettings?.cameraStatusLedEnabled
                  ? sendJc182StatusLedCommand(webToken, imei, false)
                  : null
              )
              .catch(() => {}),
            new Promise((r) => setTimeout(r, 1500)),
          ])
        );
      }
      await Promise.allSettled(jobs);
      return res.status(200).json({ code: 0, message: 'stopped' });
    }

    // ── 5.1 KAMERA KABİN DURUM LED'İ KONTROLÜ (LEDSW,ON# / LEDSW,OFF#) ──
    if (action === 'light' || action === 'status_led') {
      const targetMode = String(mode || 'ON').toUpperCase();
      const wantOn = targetMode !== 'OFF' && targetMode !== '0';
      if (wantOn) {
        const camSettings = await getCompanyCameraSettings(true);
        if (!camSettings?.cameraStatusLedEnabled) {
          const offRes = await sendJc182StatusLedCommand(webToken, imei, false);
          return res.status(200).json({
            ok: Boolean(offRes?.ok),
            lightEnabled: false,
            mode: 'OFF',
            reply: offRes?.reply || '',
          });
        }
      }
      const cmdRes = await sendJc182StatusLedCommand(webToken, imei, wantOn);
      return res.status(200).json({
        ok: Boolean(cmdRes?.ok),
        lightEnabled: wantOn,
        mode: wantOn ? 'ON' : 'OFF',
        reply: cmdRes?.reply || '',
      });
    }

    // ── 6. KAMERAYI UYANDIR (WAKE UP / STATUS) ──
    if (action === 'wakeup') {
      const statusCmd = await sendJc182Instruction(webToken, imei, {
        orderContent: 'STATUS#',
        instructionId: '525',
        instructionName: 'Status',
        param: '',
      });
      const parsedStatus = statusCmd.reply ? parseDeviceStatusReply(statusCmd.reply) : null;
      if (parsedStatus) {
        hardwareStatusCache.set(String(imei), {
          expiresAt: Date.now() + 15 * 60 * 1000,
          ...parsedStatus,
        });
      }

      // Son telemetri durumunu da al
      let telemetry = null;
      try {
        telemetry = await fetchEquipmentCached(webToken, imei);
      } catch {
        // Telemetri sessiz geç
      }

      return res.status(200).json({
        ok: statusCmd.ok,
        code: statusCmd.code,
        message: 'Kamera uyandırma sinyali gönderildi.',
        statusText: statusCmd.reply || statusCmd.msg || 'Tamamlandı',
        parsedStatus,
        telemetry,
      });
    }

    // ── 6.1 JC182 DONANIM KALİBRASYONU (24V Akü Kalkanı + 20° Viraj GPS + SD Kart Denetimi) ──
    if (action === 'calibrate') {
      const batteryRawThreshold = Math.round(JC182_CALIBRATION_PROFILE.lowBatteryThresholdV * 10);
      const batteryRawRecovery = Math.round(JC182_CALIBRATION_PROFILE.recoveryVoltageV * 10);

      // 1. 24V İveco Düşük Akü Kalkanı: EVENTSET,AEPLV,232,242,30#
      const batteryShieldRes = await sendJc182Instruction(webToken, imei, {
        orderContent: 'EVENTSET,AEPLV,{0},{1},{2}#',
        instructionId: '735',
        instructionName: 'Araç Akü Düşük Gücü',
        param: `1346,${batteryRawThreshold};1347,${batteryRawRecovery};1348,${JC182_CALIBRATION_PROFILE.lowBatteryDetectSec}`,
      });

      // 2. 20° Viraj Dönüş Hassasiyeti: ANGLEREP,ON,20,2#
      const angleRepRes = await sendJc182Instruction(webToken, imei, {
        orderContent: 'ANGLEREP,ON,{0},{1}#',
        instructionId: '539',
        instructionName: 'Konum Tamamlayıcı',
        param: `1316,${JC182_CALIBRATION_PROFILE.angleDeg};1317,${JC182_CALIBRATION_PROFILE.angleTimerSec}`,
      });

      // 3. 5 Saniye Sürüş GPS Aralığı: TIMER,5#
      const timerRes = await sendJc182Instruction(webToken, imei, {
        orderContent: 'TIMER,{0}#',
        instructionId: '522',
        instructionName: 'Konum Noktasını Yükle',
        param: `939,${JC182_CALIBRATION_PROFILE.gpsTimerSec}`,
      });

      // 4. Başlangıç SD Kart (CAMERA,TF#) ve Donanım Durumu (STATUS#) kaydı
      const healthSummary = await runHardwareHealthCheck(webToken, imei, { isScheduledWeekly: false });

      return res.status(200).json({
        ok: Boolean(batteryShieldRes.ok && angleRepRes.ok && timerRes.ok),
        imei: String(imei),
        profile: JC182_CALIBRATION_PROFILE,
        results: {
          batteryShield24V: batteryShieldRes,
          corneringGps: angleRepRes,
          gpsTimer: timerRes,
        },
        health: healthSummary,
      });
    }

    // ── 6.2 SESSİZ SD KART & AKÜ SAĞLIK KONTROLÜ (CAMERA,TF# + STATUS#) ──
    if (action === 'health_check') {
      const summary = await runHardwareHealthCheck(webToken, imei, { isScheduledWeekly: false });
      return res.status(200).json({
        ok: true,
        imei: String(imei),
        ...summary,
      });
    }

    // ── 6.3 KAMERAYI UZAKTAN YENİDEN BAŞLAT (REBOOT#) ──
    if (action === 'reboot') {
      const rebootRes = await sendJc182Instruction(
        webToken,
        imei,
        {
          orderContent: '{0}',
          instructionId: '386',
          instructionName: 'User defined command',
          param: '689,REBOOT#',
        },
        2
      );
      return res.status(200).json({
        ok: Boolean(rebootRes?.ok),
        code: rebootRes?.code ?? 0,
        reply: rebootRes?.reply || '',
        message: rebootRes?.ok
          ? 'Kamera yeniden başlatma komutu (REBOOT#) cihaza iletildi.'
          : rebootRes?.msg || 'Komut iletilemedi.',
      });
    }

    // ── 6.4 AYLIK VE GÜNLÜK 4G AKIŞ VERİ KULLANIMI (searchStreamTrafficInfo) ──
    if (action === 'data_usage') {
      const nowTr = new Date(Date.now() + 3 * 3600 * 1000);
      const todayStr = nowTr.toISOString().slice(0, 10);
      const monthPrefix =
        period && /^\d{4}-\d{2}$/.test(String(period)) ? String(period) : todayStr.slice(0, 7);
      const [yearNum, monthNum] = monthPrefix.split('-').map((n) => parseInt(n, 10));
      const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
      const startTime = `${monthPrefix}-01 00:00:00`;
      const endTime = `${monthPrefix}-${String(lastDay).padStart(2, '0')} 23:59:59`;
      const cacheKey = `${imei}_${monthPrefix}`;
      const nowMs = Date.now();
      const cached = streamTrafficCache.get(cacheKey);
      if (force !== '1' && cached && nowMs < cached.expiresAt) {
        return res.status(200).json(cached.data);
      }

      if (useOpenApi) {
        return res.status(200).json({
          ok: true,
          imei: String(imei),
          month: monthPrefix,
          todayDate: todayStr,
          monthlyMb: 0,
          monthlyGb: 0,
          todayMb: 0,
          totalKb: 0,
          todayKb: 0,
          recordCount: 0,
          dailyMb: {},
          unavailable: true,
          updatedAt: new Date(nowMs).toISOString(),
        });
      }

      const trafficRes = await fetch(
        `${EU_WEB_API_URL}/v3/new/newReportStreamTraffic/searchStreamTrafficInfo`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: webToken,
          },
          body: JSON.stringify({
            imeis: String(imei),
            startTime,
            endTime,
            pageNo: 1,
            pageSize: 2000,
          }),
        }
      );
      const trafficData = await trafficRes.json();
      const rows = Array.isArray(trafficData?.data) ? trafficData.data : [];

      let totalKb = 0;
      let todayKb = 0;
      const dailyMap = {};
      for (const r of rows) {
        const kb = Number(r?.totalBytes || 0);
        if (!Number.isFinite(kb) || kb <= 0) continue;
        totalKb += kb;
        const dayKey = String(r?.statTime || '').slice(0, 10);
        if (dayKey) {
          dailyMap[dayKey] = Number(((dailyMap[dayKey] || 0) + kb / 1024).toFixed(2));
        }
        if (dayKey === todayStr) {
          todayKb += kb;
        }
      }

      const payload = {
        ok: true,
        imei: String(imei),
        month: monthPrefix,
        todayDate: todayStr,
        monthlyMb: Number((totalKb / 1024).toFixed(1)),
        monthlyGb: Number((totalKb / (1024 * 1024)).toFixed(2)),
        todayMb: Number((todayKb / 1024).toFixed(1)),
        totalKb,
        todayKb,
        recordCount: rows.length,
        dailyMb: dailyMap,
        updatedAt: new Date(nowMs).toISOString(),
      };
      streamTrafficCache.set(cacheKey, { expiresAt: nowMs + 60 * 1000, data: payload });
      return res.status(200).json(payload);
    }

    // ── 7. MİKROFON VE SES KAYDINI AÇ / AYARLA ──
    if (action === 'enable_audio') {
      const audioRes = await sendJc182Instruction(
        webToken,
        imei,
        {
          orderContent: 'RECORDAUDIO,1,{0}#',
          instructionId: '729',
          instructionName: 'Ses Kaydı',
          param: '1338,ON',
        },
        1
      );
      return res.status(200).json({
        ok: Boolean(audioRes?.ok),
        code: audioRes?.code ?? 0,
        message: 'Kamera mikrofon ve ses kaydı başarıyla etkinleştirildi.',
        data: audioRes?.reply || null,
      });
    }

    // ── 8. CİHAZDAN ORİJİNAL DONANIMSAL FOTOĞRAF ÇEK VE YÜKLE (SNAP# & manualUploadEventAttachments) ──
    if (action === 'snap') {
      if (useOpenApi || !webToken) {
        return res.status(200).json({
          ok: false,
          success: false,
          message: 'Donanımsal anlık fotoğraf çekimi Open API üzerinde desteklenmiyor.',
        });
      }
      const now = new Date();
      const future = new Date();
      future.setDate(future.getDate() + 30);

      // 1. Cihaza donanımsal anlık çekim komutu ilet (instructionId: 727, orderContent: 'SNAP#')
      try {
        await fetch(`${EU_WEB_API_URL}/v3/new/newDevice/sendIns`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: webToken,
          },
          body: JSON.stringify({
            orderContent: 'SNAP#',
            instructionId: '727',
            instructionName: 'Capture',
            param: '',
            instructionPwd: '',
            isUsePwd: '0',
            isOffLine: '1',
            imeis: String(imei),
            startTime: formatUtcDate(now),
            endTime: formatUtcDate(future),
            equipmentBO: null,
          }),
        });
      } catch (sendErr) {
        return res.status(500).json({ success: false, message: 'Fotoğraf çekim komutu iletilemedi: ' + sendErr.message });
      }

      // 2. Kameranın çekimi yapıp Tracksolid olay kaydı oluşturmasını bekle (2.5 saniye)
      await new Promise((r) => setTimeout(r, 2600));

      // 3. Son alarmlardan en son oluşan SOS/Capture olayını ve eventAttachment bilgisini bul
      let latestAlarm = null;
      try {
        const alarmRes = await fetch(`${EU_WEB_API_URL}/v3/new/userMsg/listAlarm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: webToken,
          },
          body: JSON.stringify({ page: 1, pageSize: 5, imei: String(imei) }),
        });
        const alarmData = await alarmRes.json();
        const alarms = alarmData?.data?.alarmList || [];
        latestAlarm = alarms[0] || null;
      } catch {
        // ignore alarm fetch error
      }

      if (!latestAlarm?.eventAttachment) {
        return res.status(200).json({
          ok: true,
          success: false,
          message: 'Fotoğraf komutu cihaza iletildi ancak olay kaydı henüz hazır değil.',
        });
      }

      // 4. Kameraya orijinal görsel dosyasını Tracksolid sunucusuna 4G ile yükleme emri ver
      try {
        await fetch(`${EU_WEB_API_URL}/v3/new/newAlarmInfo/manualUploadEventAttachments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: webToken,
          },
          body: JSON.stringify({
            imei: String(imei),
            esAlarmId: latestAlarm.id,
            eventType: latestAlarm.status || '1',
            latAndLng: `${latestAlarm.lat},${latestAlarm.lng}`,
            createTime: latestAlarm.pushTime,
            supportChooseChannel: true,
            attachmentTypes: '0', // 0 = Sadece Fotoğraf (OnlyPicture)
            selectedChannels: [
              {
                channel: 1,
                camera: 1,
                channelName: 'CH1',
                enable: 1,
                name: 'Dashcam',
                eventAttachment: latestAlarm.eventAttachment,
              },
            ],
          }),
        });
      } catch {
        // ignore upload trigger error
      }

      // 5. Görselin Tracksolid sunucusuna yüklenmesini bekle (en fazla 4 deneme = ~6 saniye)
      let photoUrl = null;
      let fileSize = null;
      const pushDate = new Date(latestAlarm.pushTime.replace(' ', 'T') + 'Z');
      const endDate = new Date(pushDate.getTime() + 15000);
      const endDateStr = formatUtcDate(endDate);

      for (let poll = 0; poll < 4; poll++) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const statusRes = await fetch(`${EU_WEB_API_URL}/v3/new/newAlarmInfo/getEventChannelStatusList`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: webToken,
            },
            body: JSON.stringify({
              imei: String(imei),
              esAlarmId: latestAlarm.id,
              eventAttachment: latestAlarm.eventAttachment,
              eventType: latestAlarm.status || '1',
              startDate: latestAlarm.pushTime,
              endDate: endDateStr,
            }),
          });
          const stData = await statusRes.json();
          const attachments = stData?.data?.attachments || [];
          const sameList = attachments[0]?.sameVideoEventList || attachments;
          for (const a of sameList) {
            if (a.url && (a.url.endsWith('.jpg') || a.mimeType === 'image/jpeg' || a.shootType === 1)) {
              photoUrl = a.url;
              fileSize = a.fileSize || null;
              break;
            }
          }
          if (photoUrl) break;
        } catch {
          // ignore poll error
        }
      }

      if (photoUrl) {
        return res.status(200).json({
          ok: true,
          success: true,
          photoUrl,
          fileSize,
          createAt: latestAlarm.pushTime,
          message: 'Cihazdan orijinal yüksek kaliteli fotoğraf başarıyla alındı.',
        });
      }

      return res.status(200).json({
        ok: true,
        success: false,
        message: 'Kamera çekimi tamamladı, dosya aktarımı devam ediyor.',
      });
    }

    // ── 9. AÇIK KOMUT GÖNDER ──
    if (action === 'command' && cmd) {
      if (useOpenApi) {
        const cmdRes = await sendJc182Instruction(
          webToken,
          imei,
          {
            orderContent: '{0}',
            instructionId: '386',
            instructionName: 'User defined command',
            param: `689,${String(cmd)}`,
          },
          1
        );
        return res.status(200).json(cmdRes);
      }

      const cmdRes = await fetch(`${EU_WEB_API_URL}/v3/new/newEquipment/sendCommand`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: webToken,
        },
        body: JSON.stringify({
          imei: String(imei),
          command: String(cmd),
        }),
      });
      const cmdData = await cmdRes.json();
      return res.status(200).json(cmdData);
    }

    return res.status(400).json({ error: 'Geçersiz action parametresi.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
