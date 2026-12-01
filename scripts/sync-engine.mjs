/**
 * İnaner Logistics - Akıllı Senkron Yedekleme Motoru (Smart Sync Engine)
 * 
 * Bu motor:
 * 1. Firebase Firestore üzerindeki 23+ koleksiyonu otomatik olarak çeker ve JSON olarak arşivler.
 * 2. Firestore içerisindeki tüm Cloudinary (görsel/PDF) ve harici belge bağlantılarını tarar.
 * 3. Yerel diskte bulunmayan yeni belgeleri/PDF'leri artımlı (incremental) olarak indirir.
 * 4. Verileri Keenetic modeme bağlı USB diske (veya yerel depolama alanına) tarihli olarak yazar.
 * 5. İnternetsiz ortamda bile çalışabilen Çevrimdışı Görüntüleyiciyi (Offline Viewer) günceller.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// .env dosyasını oku ve ortam değişkenlerine yükle
function loadEnv() {
    const envPaths = [
        path.join(PROJECT_ROOT, '.env'),
        path.join(PROJECT_ROOT, '.env.local'),
        path.join(PROJECT_ROOT, '.env.production')
    ];
    for (const p of envPaths) {
        if (fs.existsSync(p)) {
            const content = fs.readFileSync(p, 'utf-8');
            for (const line of content.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const eqIdx = trimmed.indexOf('=');
                if (eqIdx !== -1) {
                    const key = trimmed.substring(0, eqIdx).trim();
                    let val = trimmed.substring(eqIdx + 1).trim();
                    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                        val = val.substring(1, val.length - 1);
                    }
                    if (!process.env[key]) {
                        process.env[key] = val;
                    }
                }
            }
        }
    }
}
loadEnv();

// Koleksiyon Listesi (Eksiksiz 28 Koleksiyon)
const COLLECTIONS = [
    'companies',
    'trips',
    'fuel',
    'maintenance',
    'maintenance_folders',
    'payments',
    'penalties',
    'invoices',
    'loans',
    'open_debts',
    'payouts',
    'spare_parts',
    'mechanics',
    'shopping_list',
    'geofences',
    'manual_splits',
    'manual_merges',
    'manual_deletes',
    'custom_route_names',
    'company_data',
    'trucks',
    'vehicle_daily_stats',
    'company_notifications',
    'personnel',
    'approved_users',
    'pending_users',
    'admin_logs',
    'live_positions',
    'daily_routes',
    'truck_routes'
];

// Hedef Dizin Belirleme
function resolveBackupDirectory() {
    // 1. Komut satırı argümanı: --dest="..."
    const destArg = process.argv.find(a => a.startsWith('--dest='));
    if (destArg) {
        const raw = destArg.split('=')[1].replace(/"/g, '').trim();
        try {
            const parsedRoot = path.parse(raw).root;
            // Eğer belirtilen hedef disk kökü sistemde gerçekten varsa
            if (!parsedRoot || fs.existsSync(parsedRoot) || raw.startsWith('\\\\')) {
                return raw;
            }
        } catch (_) {}
    }

    // 2. Ortam değişkeni
    if (process.env.BACKUP_DEST_DIR) {
        return path.resolve(process.env.BACKUP_DEST_DIR);
    }

    // 3. Keenetic SMB paylaşımı (Doğrudan modeme bağlı USB disk)
    const uncBackup = '\\\\192.168.1.1\\INANER_DRIVE\\Backup';
    try {
        if (fs.existsSync('\\\\192.168.1.1\\INANER_DRIVE')) {
            if (!fs.existsSync(uncBackup)) fs.mkdirSync(uncBackup, { recursive: true });
            return uncBackup;
        }
    } catch (_) {}

    // 4. Olası ağ sürücüleri (D:, Z:, Y:, X: üzerinde Backup kontrolü)
    const candidateDrives = ['D:\\', 'Z:\\', 'Y:\\', 'X:\\', 'W:\\'];
    for (const drive of candidateDrives) {
        try {
            if (fs.existsSync(drive)) {
                const backupTarget = path.join(drive, 'Backup');
                if (fs.existsSync(backupTarget)) return backupTarget;
                const legacyTarget = path.join(drive, 'Inaner_Backups');
                if (fs.existsSync(legacyTarget)) return legacyTarget;
                return backupTarget;
            }
        } catch (_) {}
    }

    // 5. Varsayılan yerel klasör
    return path.join(PROJECT_ROOT, 'backups');
}

// Güvenli dosya indirme (Native fetch + stream)
async function downloadFile(url, destPath) {
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': 'Inaner-Backup-Engine/2.0' }
        });
        if (!res.ok) {
            return { success: false, error: `HTTP ${res.status} ${res.statusText}` };
        }
        const dir = path.dirname(destPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const buffer = await res.arrayBuffer();
        fs.writeFileSync(destPath, Buffer.from(buffer));
        return { success: true, size: buffer.byteLength };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

// Nesne içindeki Cloudinary ve belge URL'lerini recursive tara
function extractMediaUrls(obj, found = []) {
    if (!obj || typeof obj !== 'object') return found;

    if (Array.isArray(obj)) {
        for (const item of obj) {
            extractMediaUrls(item, found);
        }
        return found;
    }

    for (const [key, val] of Object.entries(obj)) {
        if (typeof val === 'string') {
            if (val.startsWith('http://') || val.startsWith('https://')) {
                const lower = val.toLowerCase();
                const isCloudinary = lower.includes('cloudinary.com') || lower.includes('res.cloudinary');
                const isDoc = lower.endsWith('.pdf') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp');
                if (isCloudinary || isDoc) {
                    found.push({ field: key, url: val });
                }
            }
        } else if (typeof val === 'object') {
            extractMediaUrls(val, found);
        }
    }
    return found;
}

// Ana Senkronizasyon Akışı
async function runSync() {
    const startTime = Date.now();
    console.log("==================================================");
    console.log("  INANER LOGISTICS - SMART SYNC & BACKUP ENGINE   ");
    console.log("==================================================");

    const baseDest = resolveBackupDirectory();
    const timestampStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dateDayStr = new Date().toISOString().slice(0, 10);

    const latestDir = path.join(baseDest, 'latest');
    const snapshotDir = path.join(baseDest, 'snapshots', timestampStr);
    const mediaDir = path.join(baseDest, 'media');

    console.log(`Hedef Dizin : ${baseDest}`);
    console.log(`Zaman Damgası: ${timestampStr}`);
    console.log(`Medya Havuzu : ${mediaDir}`);
    console.log("--------------------------------------------------");

    // Dizinleri oluştur
    [latestDir, snapshotDir, mediaDir].forEach(d => {
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    });

    // 1. Firebase Bağlantısı Kur (Admin SDK, REST API + Token Refresh, veya Client SDK)
    let db = null;
    let authMode = 'NONE';
    let restToken = null;
    const apiKey = process.env.VITE_FIREBASE_API_KEY || "AIzaSyDZBOiVMPCQEiGxvJ1SIbFIxpfr1xIHoYo";
    const projectId = process.env.VITE_FIREBASE_PROJECT_ID || "v2-tir";

    // A. Service Account Denetimi
    const serviceAccountPaths = [
        path.join(PROJECT_ROOT, 'serviceAccountKey.json'),
        path.join(PROJECT_ROOT, 'service-account.json'),
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH
    ].filter(Boolean);

    for (const saPath of serviceAccountPaths) {
        if (fs.existsSync(saPath)) {
            try {
                const admin = (await import('firebase-admin')).default;
                const sa = JSON.parse(fs.readFileSync(saPath, 'utf-8'));
                if (!admin.apps.length) {
                    admin.initializeApp({ credential: admin.credential.cert(sa) });
                }
                db = admin.firestore();
                authMode = 'SERVICE_ACCOUNT';
                console.log(`Kimlik Doğrulama: Admin SDK (Service Account: ${path.basename(saPath)})`);
                break;
            } catch (e) {
                console.warn(`Admin SDK yüklenemedi: ${e.message}`);
            }
        }
    }

    // B. Token Refresh & REST API (Windows DPAPI Şifreli Kasa + Ortam Değişkeni Desteği)
    if (!db) {
        let refreshToken = (process.env.FIREBASE_BACKUP_REFRESH_TOKEN || '').trim();
        const vaultDir = path.join(process.env.LOCALAPPDATA || process.env.USERPROFILE || PROJECT_ROOT, 'InanerLogistics', 'secrets');
        const dpapiTokenPath = path.join(vaultDir, 'refresh_token.dpapi');
        const legacyRefreshPath = path.join(PROJECT_ROOT, 'firebase_refresh_token.txt');
        const legacyAccessPath = path.join(PROJECT_ROOT, 'firebase_access_token.txt');

        // 1. Düz metin firebase_refresh_token.txt varsa Windows DPAPI ile şifreli kullanıcı kasasına taşı
        if (!refreshToken && process.platform === 'win32' && fs.existsSync(legacyRefreshPath)) {
            try {
                const rawLegacy = fs.readFileSync(legacyRefreshPath, 'utf8').trim();
                if (rawLegacy) {
                    fs.mkdirSync(vaultDir, { recursive: true });
                    execFileSync('powershell.exe', [
                        '-NoProfile',
                        '-NonInteractive',
                        '-Command',
                        `$plain = [System.IO.File]::ReadAllText('${legacyRefreshPath.replace(/'/g, "''")}').Trim(); $sec = ConvertTo-SecureString $plain -AsPlainText -Force; $enc = ConvertFrom-SecureString $sec; [System.IO.File]::WriteAllText('${dpapiTokenPath.replace(/'/g, "''")}', $enc)`
                    ], { stdio: 'ignore' });

                    const verifyDecrypted = execFileSync('powershell.exe', [
                        '-NoProfile',
                        '-NonInteractive',
                        '-Command',
                        `$enc = [System.IO.File]::ReadAllText('${dpapiTokenPath.replace(/'/g, "''")}').Trim(); $sec = ConvertTo-SecureString $enc; [System.Runtime.InteropServices.Marshal]::PtrToStringAuto([System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))`
                    ], { encoding: 'utf8' }).trim();

                    if (verifyDecrypted === rawLegacy) {
                        refreshToken = verifyDecrypted;
                        try { fs.unlinkSync(legacyRefreshPath); } catch (_) {}
                        try { if (fs.existsSync(legacyAccessPath)) fs.unlinkSync(legacyAccessPath); } catch (_) {}
                        console.log('Güvenlik: Düz metin yenileme anahtarı Windows DPAPI şifreli kasasına taşındı.');
                    }
                }
            } catch (_) {
                // Taşıma başarısız olursa mevcut dosyadan okumaya devam et
            }
        }

        // 2. DPAPI şifreli kasadan oku
        if (!refreshToken && process.platform === 'win32' && fs.existsSync(dpapiTokenPath)) {
            try {
                refreshToken = execFileSync('powershell.exe', [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    `$enc = [System.IO.File]::ReadAllText('${dpapiTokenPath.replace(/'/g, "''")}').Trim(); $sec = ConvertTo-SecureString $enc; [System.Runtime.InteropServices.Marshal]::PtrToStringAuto([System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))`
                ], { encoding: 'utf8' }).trim();
            } catch (e) {
                console.warn(`DPAPI anahtar çözme uyarısı: ${e.message}`);
            }
        }

        // 3. Yedek: Hala düz metin dosya mevcutsa oku
        if (!refreshToken && fs.existsSync(legacyRefreshPath)) {
            refreshToken = fs.readFileSync(legacyRefreshPath, 'utf8').trim();
        }

        if (refreshToken) {
            try {
                const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
                });
                if (res.ok) {
                    const tokenData = await res.json();
                    restToken = tokenData.id_token || tokenData.access_token;
                    // Geçici access_token diske düz metin yazılmaz; yalnızca RAM üzerinde tutulur
                    try { if (fs.existsSync(legacyAccessPath)) fs.unlinkSync(legacyAccessPath); } catch (_) {}
                    authMode = 'REST_API_TOKEN_REFRESH_DPAPI';
                    console.log(`Kimlik Doğrulama: SecureToken API Yenilendi (Şifreli Kasa Oturumu)`);
                } else {
                    console.warn(`SecureToken yenileme yanıtı: HTTP ${res.status}`);
                }
            } catch (e) {
                console.warn(`SecureToken yenileme hatası: ${e.message}`);
            }
        }
    }

    // C. Client SDK Fallback
    if (!db && !restToken) {
        const { initializeApp } = await import('firebase/app');
        const { getFirestore } = await import('firebase/firestore');
        const { getAuth, signInWithEmailAndPassword } = await import('firebase/auth');

        const firebaseConfig = {
            apiKey: apiKey,
            authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN || "v2-tir.firebaseapp.com",
            projectId: projectId,
            storageBucket: process.env.VITE_FIREBASE_STORAGE_BUCKET || "v2-tir.firebasestorage.app",
            messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "1000600529147",
            appId: process.env.VITE_FIREBASE_APP_ID || "1:1000600529147:web:526e80325687dc052e285e"
        };

        const app = initializeApp(firebaseConfig, `backup-app-${Date.now()}`);
        db = getFirestore(app);
        const auth = getAuth(app);

        const email = process.env.BACKUP_AUTH_EMAIL || 'kenan@inaner.com';
        const password = process.env.BACKUP_AUTH_PASSWORD;

        if (password) {
            try {
                await signInWithEmailAndPassword(auth, email, password);
                authMode = `CLIENT_AUTH (${email})`;
                console.log(`Kimlik Doğrulama: Firebase Auth Başarılı (${email})`);
            } catch (err) {
                authMode = `CLIENT_UNAUTH (${err.message})`;
                console.warn(`Uyarı: Firebase Auth oturumu açılamadı: ${err.message}`);
            }
        } else {
            authMode = 'CLIENT_UNAUTH (Şifre tanımlanmadı)';
            console.log("Bilgi: BACKUP_AUTH_PASSWORD tanımlanmadı, kural izinleri dahilinde okunacak.");
        }
    }

    console.log("--------------------------------------------------");
    console.log("1. Veritabanı Koleksiyonları Çekiliyor...");

    const allData = {};
    const mediaQueue = [];
    const stats = {
        collections: {},
        byCompany: {},
        totalRecords: 0,
        mediaTotal: 0,
        mediaDownloaded: 0,
        mediaSkipped: 0,
        mediaFailed: 0,
        pdfCount: 0,
        dailyRoutesSizeMB: '0.0',
        totalBytes: 0
    };

// Firestore REST Value Decoder
function decodeFirestoreValue(val) {
    if (!val || typeof val !== 'object') return val;
    if ('stringValue' in val) return val.stringValue;
    if ('integerValue' in val) return parseInt(val.integerValue, 10);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('booleanValue' in val) return Boolean(val.booleanValue);
    if ('timestampValue' in val) return val.timestampValue;
    if ('nullValue' in val) return null;
    if ('mapValue' in val) {
        const res = {};
        const fields = val.mapValue?.fields || {};
        for (const [k, v] of Object.entries(fields)) {
            res[k] = decodeFirestoreValue(v);
        }
        return res;
    }
    if ('arrayValue' in val) {
        return (val.arrayValue?.values || []).map(decodeFirestoreValue);
    }
    return val;
}

// Firestore REST Pagination Fetcher
async function fetchCollectionViaRest(projectId, colName, token, maxLimit = 0) {
    let docs = [];
    let pageToken = '';
    do {
        const pageSize = maxLimit > 0 ? Math.min(maxLimit - docs.length, 300) : 300;
        let url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${colName}?pageSize=${pageSize}`;
        if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
        
        const headers = {};
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
        
        const res = await fetch(url, { headers });
        if (!res.ok) {
            if (res.status === 404) {
                return []; // Koleksiyon henuz yoksa bos liste
            }
            const err = await res.text();
            throw new Error(`HTTP ${res.status}: ${err.slice(0, 100)}`);
        }
        const data = await res.json();
        if (data.documents) {
            for (const doc of data.documents) {
                const id = doc.name.split('/').pop();
                const fields = doc.fields || {};
                const clean = { id };
                for (const [k, v] of Object.entries(fields)) {
                    clean[k] = decodeFirestoreValue(v);
                }
                docs.push(clean);
                if (maxLimit > 0 && docs.length >= maxLimit) {
                    return docs;
                }
            }
        }
        pageToken = data.nextPageToken || '';
        if (maxLimit > 0 && docs.length >= maxLimit) break;
    } while (pageToken);
    return docs;
}

// Firestore REST StructuredQuery ile En Güncel Kayıtları Çekme (Tarih sıralı artımlı telemetri için)
async function fetchRecentViaStructuredQuery(projectId, colName, orderField, limitCount, token) {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const body = {
        structuredQuery: {
            from: [{ collectionId: colName }],
            orderBy: [{ field: { fieldPath: orderField }, direction: 'DESCENDING' }],
            limit: limitCount
        }
    };

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
    });

    if (!res.ok) {
        // Alan indeksi yoksa standart çekime geri dön
        return fetchCollectionViaRest(projectId, colName, token, limitCount);
    }

    const rows = await res.json();
    const docs = [];
    if (Array.isArray(rows)) {
        for (const row of rows) {
            if (!row.document) continue;
            const id = row.document.name.split('/').pop();
            const fields = row.document.fields || {};
            const clean = { id };
            for (const [k, v] of Object.entries(fields)) {
                clean[k] = decodeFirestoreValue(v);
            }
            docs.push(clean);
        }
    }
    return docs;
}

// Çevrimdışı çalışma için indirilen bulut medya bağlantılarını yerel /media/... yoluna dönüştür
function rewriteMediaUrlsForOffline(node, urlMap) {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') {
        return urlMap.get(node) || node;
    }
    if (Array.isArray(node)) {
        return node.map(item => rewriteMediaUrlsForOffline(item, urlMap));
    }
    if (typeof node === 'object') {
        const copy = {};
        for (const [k, v] of Object.entries(node)) {
            copy[k] = rewriteMediaUrlsForOffline(v, urlMap);
        }
        return copy;
    }
    return node;
}

// Yerel mevcut yedek verisini guvenle oku (Veri kaybini onleme ve inkremental birlestirme)
function loadLocalCollection(baseDir, colName) {
    const candidates = [
        path.join(baseDir, 'latest', 'database', `${colName}.json`),
        path.join(baseDir, 'latest', `${colName}.json`)
    ];
    for (const p of candidates) {
        if (fs.existsSync(p)) {
            try {
                const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
                if (Array.isArray(data) && data.length > 0) return data;
            } catch { /* empty */ }
        }
    }
    // Eger latest icinde bos ise, snapshots icindeki en son gecerli yedegi tara
    const snapshotsDir = path.join(baseDir, 'snapshots');
    if (fs.existsSync(snapshotsDir)) {
        try {
            const dirs = fs.readdirSync(snapshotsDir).sort().reverse();
            for (const d of dirs) {
                const snapFile = path.join(snapshotsDir, d, 'database', `${colName}.json`);
                if (fs.existsSync(snapFile)) {
                    try {
                        const data = JSON.parse(fs.readFileSync(snapFile, 'utf-8'));
                        if (Array.isArray(data) && data.length > 0) return data;
                    } catch { /* empty */ }
                }
            }
        } catch { /* empty */ }
    }
    return [];
}

    const isFullSync = process.argv.includes('--full') || process.argv.includes('--full-sync');
    let quotaExceeded = false;
    let totalReadsThisRun = 0;
    const MAX_SAFE_READS = 2500;

    // Koleksiyonlari tara
    for (const colName of COLLECTIONS) {
        process.stdout.write(`- [${colName.padEnd(22)}] `);
        const existingDocs = loadLocalCollection(baseDest, colName);

        // Kota asimi tespit edildiyse kalanlari sorgulama, yerel yedegi koru
        if (quotaExceeded || totalReadsThisRun >= MAX_SAFE_READS) {
            allData[colName] = existingDocs;
            stats.collections[colName] = `${existingDocs.length} (Yerel Korundu)`;
            console.log(`ATLANDI (Kota Korumasi: ${existingDocs.length} yerel kayit korundu)`);
            continue;
        }

        try {
            let docs = [];
            // Buyuk tarihsel telemetri koleksiyonlari icin ZAMAN SIRALI (en yeni kayitlar) akilli artimli cekim
            const telemetryConfig = {
                daily_routes: { field: 'updatedAt', limit: 60 },
                vehicle_daily_stats: { field: 'date', limit: 60 },
                truck_routes: { field: 'timestamp', limit: 200 }
            };
            const teleCfg = telemetryConfig[colName];
            const useIncrementalMerge = Boolean(teleCfg && existingDocs.length > 0 && !isFullSync);

            if (useIncrementalMerge) {
                if (restToken) {
                    docs = await fetchRecentViaStructuredQuery(projectId, colName, teleCfg.field, teleCfg.limit, restToken);
                } else if (authMode === 'SERVICE_ACCOUNT') {
                    const snap = await db.collection(colName).orderBy(teleCfg.field, 'desc').limit(teleCfg.limit).get();
                    snap.forEach(d => docs.push({ id: d.id, ...d.data() }));
                } else {
                    const { collection, getDocs, limit, orderBy, query } = await import('firebase/firestore');
                    const snap = await getDocs(query(collection(db, colName), orderBy(teleCfg.field, 'desc'), limit(teleCfg.limit)));
                    snap.forEach(d => docs.push({ id: d.id, ...d.data() }));
                }
            } else {
                // Standart koleksiyonlar: Tam anlık görüntü çekilir (Silinen kayıtlar yedekten de temizlenir)
                if (authMode === 'SERVICE_ACCOUNT') {
                    const snap = await db.collection(colName).get();
                    snap.forEach(d => docs.push({ id: d.id, ...d.data() }));
                } else if (restToken) {
                    docs = await fetchCollectionViaRest(projectId, colName, restToken);
                } else {
                    const { collection, getDocs } = await import('firebase/firestore');
                    const snap = await getDocs(collection(db, colName));
                    snap.forEach(d => docs.push({ id: d.id, ...d.data() }));
                }
            }

            totalReadsThisRun += docs.length;

            let finalDocs = [];
            if (useIncrementalMerge) {
                // Sadece tarihsel GPS/telemetri koleksiyonlarında yerel geçmiş ile yeni günler birleştirilir
                const docMap = new Map();
                existingDocs.forEach(d => { if (d.id) docMap.set(d.id, d); });
                docs.forEach(d => { if (d.id) docMap.set(d.id, d); });
                finalDocs = Array.from(docMap.values());
            } else {
                // Tam çekilen koleksiyonlarda canlı veritabanı birebir yansıtılır (silinen kayıtlar hortlamaz)
                finalDocs = docs;
            }

            allData[colName] = finalDocs;
            stats.collections[colName] = finalDocs.length;
            stats.totalRecords += finalDocs.length;

            // Şirket bazlı gerçek kayıt dağılımını hesapla (Drive Senkron Matrisi için)
            for (const rec of finalDocs) {
                if (rec && rec.deleted) continue;
                const cId = rec?.companyId || (colName === 'daily_routes' || colName === 'live_positions' || colName === 'truck_routes' ? 'inaner_logistics' : null);
                if (cId) {
                    if (!stats.byCompany[cId]) stats.byCompany[cId] = {};
                    stats.byCompany[cId][colName] = (stats.byCompany[cId][colName] || 0) + 1;
                }
            }

            // Medya URL'lerini cikar (tüm aktif kayıtlardan yerel eşleştirme üretmek için finalDocs taranır)
            const foundUrls = extractMediaUrls(finalDocs);
            foundUrls.forEach(item => {
                mediaQueue.push({ collection: colName, ...item });
            });

            console.log(`OK (${String(finalDocs.length).padStart(4)} kayit, ${docs.length} okunan)`);
        } catch (err) {
            const errStr = String(err?.message || err);
            const isQuota = errStr.includes('429') || errStr.includes('Quota') || errStr.includes('RESOURCE_EXHAUSTED');
            if (isQuota) {
                quotaExceeded = true;
                console.log(`KOTA ASIMI (HTTP 429) -> Onceki ${existingDocs.length} yerel kayit guvenle korundu`);
            } else {
                console.log(`HATA (${errStr.slice(0, 45)}) -> Onceki ${existingDocs.length} yerel kayit korundu`);
            }
            // Hata olsa bile mevcut yedegi ASLA bosaltma!
            allData[colName] = existingDocs;
            stats.collections[colName] = `${existingDocs.length} (Hata Sonrasi Korundu)`;
        }
    }

    // Toplam gecerli kayit sayisini hesapla
    stats.totalRecords = Object.values(allData).reduce((acc, curr) => acc + (Array.isArray(curr) ? curr.length : 0), 0);

    // Veritabanı JSON dosyalarını kaydet
    const databaseSnapshotDir = path.join(snapshotDir, 'database');
    const databaseLatestDir = path.join(latestDir, 'database');
    [databaseSnapshotDir, databaseLatestDir].forEach(d => {
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    });

    for (const [colName, records] of Object.entries(allData)) {
        const jsonContent = JSON.stringify(records, null, 2);
        fs.writeFileSync(path.join(databaseSnapshotDir, `${colName}.json`), jsonContent);
        fs.writeFileSync(path.join(databaseLatestDir, `${colName}.json`), jsonContent);
    }
    // Tek parça konsolide veritabanı yedeği
    const consolidatedJson = JSON.stringify(allData, null, 2);
    fs.writeFileSync(path.join(snapshotDir, 'all_collections.json'), consolidatedJson);
    fs.writeFileSync(path.join(latestDir, 'all_collections.json'), consolidatedJson);

    console.log("--------------------------------------------------");
    console.log(`2. Medya & PDF Arşivi Taranıyor (${mediaQueue.length} bağlantı bulundu)...`);

    // Benzersiz medya listesi (Deduplication)
    const uniqueMedia = new Map();
    for (const item of mediaQueue) {
        if (!uniqueMedia.has(item.url)) {
            uniqueMedia.set(item.url, item);
        }
    }

    stats.mediaTotal = uniqueMedia.size;
    console.log(`   Benzersiz Dosya Sayısı: ${stats.mediaTotal}`);

    // Bulut URL -> Yerel Çevrimdışı Medya Yolu eşleme tablosu
    const offlineMediaUrlMap = new Map();

    // Medya indirme dizin yapısı
    for (const [url, item] of uniqueMedia.entries()) {
        try {
            const urlObj = new URL(url);
            let ext = path.extname(urlObj.pathname) || '.jpg';
            if (!ext.startsWith('.')) ext = '.' + ext;
            if (url.includes('/raw/upload/') && !ext) ext = '.pdf';
            if (ext.toLowerCase() === '.pdf') stats.pdfCount++;

            // Hash bazlı deterministik güvenli dosya adı
            const urlHash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);
            const originalName = path.basename(urlObj.pathname).replace(/[^a-zA-Z0-9._-]/g, '_');
            const safeFileName = `${urlHash}_${originalName.length > 30 ? originalName.slice(-30) : originalName}`;
            
            const categoryFolder = path.join(mediaDir, item.collection);
            const filePath = path.join(categoryFolder, safeFileName);
            const localWebMediaPath = `/media/${item.collection}/${safeFileName}`;

            // Dosya zaten varsa ve boyutu > 0 ise atla (İnkremental)
            if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
                stats.mediaSkipped++;
                offlineMediaUrlMap.set(url, localWebMediaPath);
                continue;
            }

            process.stdout.write(`   + İndiriliyor: [${item.collection}] ${originalName.slice(0, 25)}... `);
            const dl = await downloadFile(url, filePath);
            if (dl.success) {
                stats.mediaDownloaded++;
                stats.totalBytes += dl.size;
                offlineMediaUrlMap.set(url, localWebMediaPath);
                console.log(`OK (${(dl.size / 1024).toFixed(1)} KB)`);
            } else {
                stats.mediaFailed++;
                console.log(`HATA (${dl.error})`);
            }
        } catch {
            stats.mediaFailed++;
        }
    }

    // Gerçek daily_routes dosya boyutunu ve gömülü PDF sayısını hesapla
    try {
        const drPath = path.join(databaseLatestDir, 'daily_routes.json');
        if (fs.existsSync(drPath)) {
            stats.dailyRoutesSizeMB = (fs.statSync(drPath).size / (1024 * 1024)).toFixed(1);
        }
        for (const inv of (allData.invoices || [])) {
            if (Array.isArray(inv.files)) {
                stats.pdfCount += inv.files.length;
            }
        }
    } catch { /* ignore */ }

    console.log("--------------------------------------------------");
    console.log("3. Çevrimdışı Görüntüleyici (Offline Dashboard) Güncelleniyor...");

    // Manifest ve Özet Verisi
    const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
    const manifest = {
        version: "2.0.0",
        system: "Inaner Logistics",
        timestamp: new Date().toISOString(),
        durationSeconds: Number(durationSec),
        authMode: authMode,
        backupLocation: baseDest,
        stats: stats
    };

    fs.writeFileSync(path.join(latestDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const syncMeta = {
        lastSyncTimestamp: new Date().toISOString(),
        durationSeconds: Number(durationSec),
        authMode: authMode,
        quotaExceeded: quotaExceeded,
        totalRecords: stats.totalRecords,
        collections: stats.collections,
        byCompany: stats.byCompany
    };
    fs.writeFileSync(path.join(latestDir, 'last_sync.json'), JSON.stringify(syncMeta, null, 2));

    // 4. Çevrimdışı Bellek Dosyası (offline-data.js) Oluştur — Bulut URL'lerini yerel /media/... yollarına yönlendirir
    const offlineDataClone = rewriteMediaUrlsForOffline(allData, offlineMediaUrlMap);
    const offlineConsolidatedJson = JSON.stringify(offlineDataClone);
    const offlineJsContent = `window.__INANER_OFFLINE_DB__ = ${offlineConsolidatedJson};\nwindow.__INANER_OFFLINE_MANIFEST__ = ${JSON.stringify(manifest)};\nconsole.log("[İnaner.tr] Çevrimdışı veritabanı başarıyla belleğe yüklendi.");\n`;
    fs.writeFileSync(path.join(latestDir, 'offline-data.js'), offlineJsContent);
    fs.writeFileSync(path.join(snapshotDir, 'offline-data.js'), offlineJsContent);

    // Bağımsız Kurtarma Masasını (offline-viewer.html) her zaman latest/index.html ve Backup/index.html olarak yaz
    const viewerHtmlSource = path.join(__dirname, 'offline-viewer.html');
    if (fs.existsSync(viewerHtmlSource)) {
        fs.copyFileSync(viewerHtmlSource, path.join(baseDest, 'index.html'));
        fs.copyFileSync(viewerHtmlSource, path.join(latestDir, 'index.html'));
    }

    // 5. Orijinal React Web Sitesini (dist) Sürücüye Dağıt (.webapp Gizli Sistem Klasörü)
    const distDir = path.join(PROJECT_ROOT, 'dist');
    const distIndexHtml = path.join(distDir, 'index.html');

    if (fs.existsSync(distIndexHtml)) {
        console.log("--------------------------------------------------");
        console.log("4. Orijinal Web Sitesi Sürücüye Dağıtılıyor (dist -> Backup/.webapp)...");

        const copyDirRecursive = (src, dest) => {
            if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
            const entries = fs.readdirSync(src, { withFileTypes: true });
            for (const entry of entries) {
                const srcPath = path.join(src, entry.name);
                const destPath = path.join(dest, entry.name);
                if (entry.isDirectory()) {
                    copyDirRecursive(srcPath, destPath);
                } else {
                    fs.copyFileSync(srcPath, destPath);
                }
            }
        };

        const webAppDir = path.join(baseDest, '.webapp');
        // Eski derlemelerden kalan ölü hash'li JS/CSS paketlerini temizle (USB disk şişmesini önler)
        const webAppAssetsDir = path.join(webAppDir, 'assets');
        if (fs.existsSync(webAppAssetsDir)) {
            try { fs.rmSync(webAppAssetsDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }

        copyDirRecursive(distDir, webAppDir);
        fs.writeFileSync(path.join(webAppDir, 'offline-data.js'), offlineJsContent);

        let htmlContent = fs.readFileSync(distIndexHtml, 'utf-8');
        if (!htmlContent.includes('offline-data.js')) {
            htmlContent = htmlContent.replace('<head>', '<head>\n    <script src="./offline-data.js"></script>');
        }

        fs.writeFileSync(path.join(webAppDir, 'index.html'), htmlContent);

        const serverMjsSrc = path.join(__dirname, 'server.mjs');
        const startSilentSrc = path.join(__dirname, 'start_silent.vbs');
        if (fs.existsSync(serverMjsSrc)) {
            fs.copyFileSync(serverMjsSrc, path.join(webAppDir, 'server.mjs'));
        }
        if (fs.existsSync(startSilentSrc)) {
            fs.copyFileSync(startSilentSrc, path.join(webAppDir, 'start_silent.vbs'));
        }

        console.log(`   [OK] Orijinal React Web Arayüzü ${webAppDir} gizli sistem klasörüne kuruldu.`);
    }

    // 6. Eski Snapshot'ları Temizle (Disk Tasarrufu: En son 3 snapshot tutulur)
    pruneOldSnapshots(path.join(baseDest, 'snapshots'), 3);

    console.log("==================================================");
    console.log("           SENKRONİZASYON TAMAMLANDI              ");
    console.log("==================================================");
    console.log(`Kayıt Toplamı    : ${stats.totalRecords}`);
    console.log(`İndirilen Medya  : ${stats.mediaDownloaded} yeni dosya`);
    console.log(`Atlanan (Mevcut) : ${stats.mediaSkipped} dosya`);
    console.log(`Hatalı Medya     : ${stats.mediaFailed}`);
    console.log(`Toplam Süre      : ${durationSec} saniye`);
    console.log(`Yedek Konumu     : ${baseDest}`);
    console.log(`Görüntüleyici    : file:///${path.join(baseDest, 'index.html').replace(/\\/g, '/')}`);
    console.log("==================================================");
}

// Eski snapshotları otomatik temizle (en fazla maxKeep adet tut)
function pruneOldSnapshots(snapshotsDir, maxKeep = 3) {
    if (!fs.existsSync(snapshotsDir)) return;
    try {
        const dirs = fs.readdirSync(snapshotsDir)
            .filter(d => fs.statSync(path.join(snapshotsDir, d)).isDirectory())
            .sort();
        if (dirs.length > maxKeep) {
            const toDelete = dirs.slice(0, dirs.length - maxKeep);
            for (const d of toDelete) {
                const target = path.join(snapshotsDir, d);
                fs.rmSync(target, { recursive: true, force: true });
                console.log(`   [Temizlik] Eski snapshot silindi: ${d}`);
            }
        }
    } catch (e) {
        console.warn(`   [Temizlik Uyarısı] Snapshot temizlenemedi: ${e.message}`);
    }
}

runSync().catch(err => {
    console.error("Kritik Yedekleme Hatası:", err);
    process.exit(1);
});
