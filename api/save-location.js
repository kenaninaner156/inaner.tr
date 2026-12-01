/* eslint-env node */
import admin from 'firebase-admin';
import { db } from '../lib/firebaseAdmin.js';
import cameraStreamHandler from '../lib/cameraStreamHandler.js';
import { requireApprovedUser } from '../lib/apiAuth.js';

function getHaversineKm(lat1, lon1, lat2, lon2) {
    if (lat1 === undefined || lon1 === undefined || lat2 === undefined || lon2 === undefined) return 0;
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const CAMERA_ACTIONS = new Set(['live', 'history', 'history_stream', 'close_stream', 'command', 'location', 'telemetry', 'period_telemetry', 'track_history', 'alarms', 'proxy_flv', 'wakeup', 'enable_audio', 'snap', 'proxy_img', 'calibrate', 'health_check', 'status_led', 'reboot', 'data_usage']);
const ADMIN_CAMERA_ACTIONS = new Set(['command', 'reboot', 'calibrate', 'status_led']);

export default async function handler(req, res) {
    const reqData = { ...(req.query || {}), ...(req.body || {}) };
    const EXPECTED_TOKEN = process.env.TRACKER_TOKEN || "inaner123";

    if (reqData.__camera === '1' || CAMERA_ACTIONS.has(reqData.action) || req.url?.startsWith('/api/camera-stream')) {
        if (req.method === 'OPTIONS') {
            return cameraStreamHandler(req, res);
        }

        // Cloudflare Edge periyodik GPS senkronu (sadece salt-okunur telemetri sync_gps=1 ve geçerli dahili token ile)
        const isInternalEdgeSync =
            reqData.action === 'telemetry' &&
            reqData.sync_gps === '1' &&
            req.headers?.['x-edge-internal'] === '1' &&
            (req.headers?.['x-tracker-token'] === EXPECTED_TOKEN || reqData.token === EXPECTED_TOKEN);

        if (!isInternalEdgeSync) {
            const caller = await requireApprovedUser(req, res, {
                adminOnly: ADMIN_CAMERA_ACTIONS.has(reqData.action)
            });
            if (!caller) return;
        }

        return cameraStreamHandler(req, res);
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Sadece GET veya POST kabul edilir' });
    }

    const data = { ...req.query, ...(req.body || {}) };
    
    if (data.token !== EXPECTED_TOKEN) {
        return res.status(401).json({ error: 'Yetkisiz islem. Gecersiz token.' });
    }

    // Canlı Filo Sorgusu (get_live)
    if (data.action === 'get_live' || data.action === 'get_vehicles') {
        if (db) {
            try {
                // Türkiye Yerel Tarihi (UTC+3, YYYY-MM-DD)
                const nowTurkey = new Date(Date.now() + 3 * 3600 * 1000);
                const todayDateStr = nowTurkey.toISOString().slice(0, 10);

                const snapshot = await db.collection('live_positions').get();
                const vehicles = [];
                for (const doc of snapshot.docs) {
                    const d = doc.data();
                    let dailyKm = d.dailyKm;

                    // Eğer dailyKm henüz hesaplanmamışsa veya tarih bugüne ait değilse, daily_routes dokümanından topla
                    if (dailyKm === undefined || d.dailyDate !== todayDateStr) {
                        try {
                            const dailySnap = await db.collection('daily_routes').doc(`${doc.id}_${todayDateStr}`).get();
                            if (dailySnap.exists) {
                                const pts = dailySnap.data().points || [];
                                let totalKm = 0;
                                for (let i = 1; i < pts.length; i++) {
                                    const dist = getHaversineKm(pts[i-1].lat, pts[i-1].lon, pts[i].lat, pts[i].lon);
                                    if (dist > 0.003 && dist < 5) totalKm += dist;
                                }
                                dailyKm = Number(totalKm.toFixed(1));
                                doc.ref.set({ dailyKm, dailyDate: todayDateStr }, { merge: true }).catch(() => {});
                            } else {
                                dailyKm = 0;
                            }
                        } catch (_) {
                            dailyKm = 0;
                        }
                    }

                    vehicles.push({
                        id: doc.id,
                        deviceId: d.deviceId || doc.id,
                        driverId: d.driverId || doc.id,
                        companyId: d.companyId || null,
                        lat: d.lat,
                        lon: d.lon,
                        speed: d.speed || 0,
                        heading: d.heading ?? 0,
                        acc: d.acc ?? null,
                        isIdling: Boolean(d.isIdling),
                        stationaryMinutes: d.stationaryMinutes ?? null,
                        altitude: d.altitude || 0,
                        timestamp: d.timestamp,
                        updatedAt: d.recordedAt || d.timestamp,
                        dailyKm: typeof dailyKm === 'number' ? dailyKm : 0,
                        recentTrail: Array.isArray(d.recentTrail) ? d.recentTrail : []
                    });
                }
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
                return res.status(200).json({ success: true, count: vehicles.length, vehicles, timestamp: new Date().toISOString() });
            } catch (fErr) {
                console.warn('Firestore get_live uyarisi:', fErr?.message || fErr);
            }
        }

        // Edge Hub Fallback (Canlı telemetri verisini inaner.tr Edge'den al)
        try {
            const edgeRes = await fetch('https://inaner.tr/api/save-location?action=get_live&token=' + EXPECTED_TOKEN);
            const edgeData = await edgeRes.json();
            return res.status(200).json(edgeData);
        } catch (_) {
            return res.status(200).json({ success: true, count: 0, vehicles: [] });
        }
    }

    // Discord Webhook Bildirim Yardımcısı (Ortam değişkeninden okunur)
    const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL || '';
    const notifyDiscord = async (msg) => {
        if (!DISCORD_WEBHOOK) return;
        try {
            await fetch(DISCORD_WEBHOOK, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: msg })
            });
        } catch (_) {}
    };

    // Doğrudan Vercel'e gelen sinyalleri Cloudflare Edge Hub'a tam URL ve parametrelerle eksiksiz ilet
    if (!req.headers['cf-ray'] && req.headers['x-forwarded-from'] !== 'Cloudflare-Edge') {
        try {
            const parsedUrl = new URL(req.url, 'http://localhost');
            const targetUrl = 'https://inaner.tr/api/save-location' + parsedUrl.search;
            await fetch(targetUrl, {
                method: req.method,
                headers: { 
                    'Content-Type': req.headers['content-type'] || 'application/json',
                    'X-Forwarded-From': 'Vercel-Function'
                },
                body: req.method === 'POST' ? JSON.stringify(data) : undefined
            });
        } catch (fErr) {
            console.error("Cloudflare Edge iletim hatasi:", fErr.message);
        }
    }

    try {
        // Cihaz silme işlemi
        if (data.action === 'delete_device' && data.deviceId) {
            const targetId = String(data.deviceId).trim();
            await db.collection('live_positions').doc(targetId).delete();
            
            // Eğer daily_routes dokümanı da belirtilmişse veya bugünün tarihiyle sil
            if (data.dailyDocId) {
                await db.collection('daily_routes').doc(data.dailyDocId).delete();
            }
            return res.status(200).json({ success: true, deleted: targetId });
        }

        let lat, lon, speed, altitude, timestampStr, deviceId;

        // 0. Tracksolid Pro (Jimi IoT) 7.1 / 7.4 / 7.5 Webhook Push Formatları
        if (data.msgType === 'jimi.push.device.alarm' && typeof data.data === 'string') {
            const alarmObj = JSON.parse(data.data);
            lat = parseFloat(alarmObj.lat);
            lon = parseFloat(alarmObj.lng);
            speed = 0;
            altitude = 0;
            timestampStr = alarmObj.alarmTime;
            deviceId = alarmObj.imei || alarmObj.deviceName || 'Göksel';
        } else if (data.deviceImei !== undefined && data.latitude !== undefined && data.longitude !== undefined) {
            lat = parseFloat(data.latitude);
            lon = parseFloat(data.longitude);
            const sKmh = parseFloat(data.speed) || 0;
            speed = sKmh > 0 ? sKmh / 1.852 : 0;
            altitude = 0;
            timestampStr = data.reportTime;
            deviceId = data.driverId || data.deviceImei || 'Göksel';
        } else if (data.msgType === 'jimi.push.device.status' && data.latitude !== undefined && data.longitude !== undefined) {
            lat = parseFloat(data.latitude);
            lon = parseFloat(data.longitude);
            speed = 0;
            altitude = 0;
            timestampStr = data.time;
            deviceId = data.driverId || data.imei || 'Göksel';
        }
        // 1. Traccar OsmAnd formatı (URL Query veya düz JSON)
        else if (data.lat !== undefined && data.lon !== undefined) {
            lat = parseFloat(data.lat);
            lon = parseFloat(data.lon);
            speed = parseFloat(data.speed) || 0;
            altitude = parseFloat(data.altitude) || 0;
            timestampStr = data.timestamp;
            deviceId = data.id || data.device_id || 'Bilinmeyen_Cihaz';
        } 
        // 2. iOS Traccar (TSLocationManager) Varsayılan JSON formatı (root property: location)
        else if (data.location && data.location.coords) {
            lat = parseFloat(data.location.coords.latitude);
            lon = parseFloat(data.location.coords.longitude);
            const rawSpeed = parseFloat(data.location.coords.speed);
            speed = (!isNaN(rawSpeed) && rawSpeed > 0) ? rawSpeed * 1.943844 : 0;
            altitude = parseFloat(data.location.coords.altitude) || 0;
            timestampStr = data.location.timestamp;
            // params içindeki device_id'yi de alalım
            deviceId = data.device_id || data.location.device_id || data.id || 'Bilinmeyen_Cihaz';
        }
        // 3. iOS Traccar (TSLocationManager) Custom Template JSON formatı
        else if (data.coords) {
            lat = parseFloat(data.coords.latitude);
            lon = parseFloat(data.coords.longitude);
            const rawSpeed = parseFloat(data.coords.speed);
            speed = (!isNaN(rawSpeed) && rawSpeed > 0) ? rawSpeed * 1.943844 : 0;
            altitude = parseFloat(data.coords.altitude) || 0;
            timestampStr = data.timestamp;
            deviceId = data.device_id || data.id || 'Bilinmeyen_Cihaz';
        } else {
             console.error("Gelen veri formati anlasilamadi:", data);
             return res.status(400).json({ error: 'Gecersiz enlem (lat) veya boylam (lon) verisi. Format anlasilamadi.' });
        }

        if (isNaN(lat) || isNaN(lon)) {
             return res.status(400).json({ error: 'Enlem veya boylam sayisal bir deger degil' });
        }

        let formattedTimestamp = new Date().toISOString();
        if (timestampStr) {
            // Eğer OsmAnd gibi saniye cinsinden UNIX ise:
            if (!isNaN(timestampStr) && timestampStr.toString().length === 10) {
                formattedTimestamp = new Date(parseInt(timestampStr) * 1000).toISOString();
            } 
            // Eğer milisaniye ise:
            else if (!isNaN(timestampStr) && timestampStr.toString().length === 13) {
                formattedTimestamp = new Date(parseInt(timestampStr)).toISOString();
            }
            // Eğer ISO string (2026-05-09T...) ise:
            else {
                formattedTimestamp = new Date(timestampStr).toISOString();
            }
        }

        // Turkey Local Time Helper (UTC+3)
        const getTurkeyDateStr = (dateInput) => {
            try {
                const d = new Date(dateInput);
                if (isNaN(d.getTime())) return '1970-01-01';
                const formatter = new Intl.DateTimeFormat('tr-TR', {
                    timeZone: 'Europe/Istanbul',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit'
                });
                const parts = formatter.formatToParts(d);
                const day = parts.find(p => p.type === 'day')?.value || '01';
                const month = parts.find(p => p.type === 'month')?.value || '01';
                const year = parts.find(p => p.type === 'year')?.value || '2026';
                return `${year}-${month}-${day}`;
            } catch {
                return new Date().toISOString().slice(0, 10);
            }
        };

        const cleanDeviceId = String(deviceId).trim();

        // Göksel artık araçta takılı Jimi JC182 kamera ve telemetri donanımı üzerinden takip edilmektedir.
        // Eski telefon GPS (Traccar iOS / OsmAnd) sinyallerinin donanım konumunu ezmesini engelle:
        if ((cleanDeviceId === 'Göksel' || cleanDeviceId === 'Goksel') && !data.msgType && !data.deviceImei && data.source !== 'jc182_camera') {
            return res.status(200).json({ success: true, message: 'Göksel JC182 donanımı ile takip edilmektedir, telefon sinyali devredışıdır.' });
        }

        const dateStr = getTurkeyDateStr(formattedTimestamp);
        const hwAcc = data.acc !== undefined && data.acc !== null ? (Number(data.acc) ? 1 : 0) : null;
        const hwIsIdling = Boolean(data.isIdling || data.staticType === 'IDLING');
        const hwStationaryMin = Number.isFinite(Number(data.stationaryMinutes)) ? Number(data.stationaryMinutes) : null;
        const hwHeading = Number.isFinite(Number(data.direction ?? data.heading)) ? Number(data.direction ?? data.heading) : 0;

        if (data.source !== 'jc182_camera') {
            notifyDiscord(`[VERCEL GPS] Cihaz: **${cleanDeviceId}** | Lat: ${lat.toFixed(5)} | Lon: ${lon.toFixed(5)} | Hız: ${speed.toFixed(1)} kn | Saat: ${formattedTimestamp}`);
        }

        const plainLocationData = {
            driverId: cleanDeviceId,
            deviceId: cleanDeviceId,
            lat: lat,
            lon: lon,
            speed: speed,
            altitude: altitude,
            timestamp: formattedTimestamp,
            recordedAt: new Date().toISOString(),
            source: 'traccar_ios'
        };

        // Eski truck_routes çift yazma kaldırıldı (CPU ve I/O yükünü önlemek için)
        let docRefId = cleanDeviceId;

        // 2. YENİ SİSTEM (Canlı Takip & Günlük Rota Kaydı)
        try {
            const liveRef = db.collection('live_positions').doc(cleanDeviceId);
            const lastLiveDoc = await liveRef.get();
            const lastLiveData = lastLiveDoc.exists ? lastLiveDoc.data() : null;

            let recentTrail = [];
            if (lastLiveData && Array.isArray(lastLiveData.recentTrail)) {
                recentTrail = lastLiveData.recentTrail;
            }
            recentTrail.push({
                lat: Number(lat.toFixed(5)),
                lon: Number(lon.toFixed(5)),
                speed: Number(speed.toFixed(1)),
                altitude: Number(altitude.toFixed(1)),
                timestamp: formattedTimestamp
            });
            if (recentTrail.length > 100) {
                recentTrail = recentTrail.slice(-100);
            }

            // Günlük rotaya kayıt kontrolü (lastDailyTimestamp'e göre)
            const isStopped = speed <= 2;
            const lastWasStopped = (lastLiveData?.speed || 0) <= 2;
            const lastDailyTime = lastLiveData?.lastDailyTimestamp 
                ? new Date(lastLiveData.lastDailyTimestamp).getTime() 
                : 0;
            const currTime = new Date(formattedTimestamp).getTime();
            const timeDiffSec = (currTime - lastDailyTime) / 1000;

            const lastLat = lastLiveData?.lat || 0;
            const lastLon = lastLiveData?.lon || 0;
            const distDiff = Math.sqrt(Math.pow(lat - lastLat, 2) + Math.pow(lon - lastLon, 2));

            // Yüksek Çözünürlüklü Kesintisiz Telemetri Filtresi:
            // - Dur-kalk geçişleri (aracın durması veya harekete geçmesi): 0 gecikmeyle anında kaydet
            // - Araç dururken: En fazla 60 saniyede bir veya 40m kaymada kaydet
            // - Araç hareket halindeyken: En fazla 3 saniyede bir, ani hız farkında (>=5 km/s) veya ~30m sapmada kaydet
            const shouldRecordToDaily = !lastDailyTime || 
                (isStopped !== lastWasStopped) ||
                (isStopped 
                    ? (timeDiffSec >= 60 || distDiff >= 0.0004) 
                    : (timeDiffSec >= 3 || Math.abs(speed - (lastLiveData?.speed || 0)) >= 5 || distDiff >= 0.0003));

            // 1 Günlük KM Sayacı (Gece 00:00'dan 00:00'a kadar)
            let dailyKm = lastLiveData?.dailyKm || 0;
            const lastDailyDate = lastLiveData?.dailyDate;

            if (lastDailyDate !== dateStr) {
                // Yeni gün başladı (gece 00:00): Sayacı 0'dan başlat
                dailyKm = 0;
            } else if (lastLiveData?.lat && lastLiveData?.lon) {
                const distKm = getHaversineKm(lastLiveData.lat, lastLiveData.lon, lat, lon);
                // 3 metreden büyük ve 5 km'den küçük mantıklı hareketleri kümülatif ekle
                if (distKm > 0.003 && distKm < 5) {
                    dailyKm += distKm;
                }
            }

            // 1. live_positions güncelle
            await liveRef.set({
                deviceId: cleanDeviceId,
                driverId: cleanDeviceId,
                lat: Number(lat.toFixed(5)),
                lon: Number(lon.toFixed(5)),
                speed: Number(speed.toFixed(1)),
                heading: hwHeading,
                ...(hwAcc !== null ? { acc: hwAcc, isIdling: hwIsIdling, stationaryMinutes: hwStationaryMin } : {}),
                altitude: Number(altitude.toFixed(1)),
                timestamp: formattedTimestamp,
                recordedAt: new Date().toISOString(),
                lastDailyTimestamp: shouldRecordToDaily ? formattedTimestamp : (lastLiveData?.lastDailyTimestamp || formattedTimestamp),
                dailyKm: Number(dailyKm.toFixed(1)),
                dailyDate: dateStr,
                recentTrail
            }, { merge: true });

            // 2. daily_routes güncelle
            if (shouldRecordToDaily) {
                const dailyDocId = `${cleanDeviceId}_${dateStr}`;
                const dailyRef = db.collection('daily_routes').doc(dailyDocId);
                await dailyRef.set({
                    deviceId: cleanDeviceId,
                    driverId: cleanDeviceId,
                    date: dateStr,
                    lastTimestamp: formattedTimestamp,
                    updatedAt: new Date().toISOString(),
                    points: admin.firestore.FieldValue.arrayUnion({
                        lat: Number(lat.toFixed(5)),
                        lon: Number(lon.toFixed(5)),
                        speed: Number(speed.toFixed(1)),
                        ...(hwAcc !== null ? { acc: hwAcc } : {}),
                        altitude: Number(altitude.toFixed(1)),
                        timestamp: formattedTimestamp
                    })
                }, { merge: true });
            }
        } catch (syncErr) {
            console.error("live_positions / daily_routes güncelleme hatası:", syncErr);
        }

        return res.status(200).json({ 
            code: 200,
            msg: 'success',
            success: true, 
            message: 'Konum basariyla kaydedildi',
            id: docRefId
        });
    } catch (error) {
        console.error("Konum kaydedilirken hata:", error);
        return res.status(500).json({ error: 'Sunucu hatasi', details: error.message });
    }
}
