/**
 * İnaner Logistics - Felaket Kurtarma & Geri Yükleme Motoru (Disaster Restore Engine)
 *
 * Kullanım Örnekleri:
 * node scripts/restore-engine.mjs --dry-run
 * node scripts/restore-engine.mjs --source="D:/Backup/latest/all_collections.json" --to-csv
 * node scripts/restore-engine.mjs --restore-firebase
 */

/* global process */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function loadEnv() {
    const envPaths = [
        path.join(PROJECT_ROOT, '.env'),
        path.join(PROJECT_ROOT, '.env.local'),
        path.join(PROJECT_ROOT, '.env.production')
    ];
    for (const p of envPaths) {
        if (!fs.existsSync(p)) continue;
        const content = fs.readFileSync(p, 'utf-8');
        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (!process.env[key]) process.env[key] = val;
        }
    }
}
loadEnv();

const isDryRun = process.argv.includes('--dry-run');
const toCsv = process.argv.includes('--to-csv');
const restoreFirebase = process.argv.includes('--restore-firebase');

const sourceArg = process.argv.find(a => a.startsWith('--source='));
let sourceFile = sourceArg ? path.resolve(sourceArg.split('=')[1].replace(/"/g, '')) : null;

if (!sourceFile) {
    const defaultCandidates = [
        '\\\\192.168.1.1\\INANER_DRIVE\\Backup\\latest\\all_collections.json',
        'D:\\Backup\\latest\\all_collections.json',
        'Z:\\Backup\\latest\\all_collections.json',
        path.join(PROJECT_ROOT, 'backups', 'latest', 'all_collections.json'),
        path.join(PROJECT_ROOT, 'backups', 'all_collections.json'),
        path.join(PROJECT_ROOT, 'firebase_backup.json')
    ];
    for (const cand of defaultCandidates) {
        try {
            if (fs.existsSync(cand) && fs.statSync(cand).size > 10) {
                sourceFile = cand;
                break;
            }
        } catch { /* ignore */ }
    }
}

function encodeFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) return { integerValue: '0' };
        return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (Array.isArray(val)) {
        return { arrayValue: { values: val.map(encodeFirestoreValue) } };
    }
    if (typeof val === 'object') {
        const fields = {};
        for (const [k, v] of Object.entries(val)) {
            if (v !== undefined) fields[k] = encodeFirestoreValue(v);
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
}

async function resolveRestAdminToken(apiKey) {
    let refreshToken = (process.env.FIREBASE_BACKUP_REFRESH_TOKEN || '').trim();
    const vaultPath = path.join(process.env.LOCALAPPDATA || process.env.USERPROFILE || PROJECT_ROOT, 'InanerLogistics', 'secrets', 'refresh_token.dpapi');
    const legacyPath = path.join(PROJECT_ROOT, 'firebase_refresh_token.txt');

    if (!refreshToken && process.platform === 'win32' && fs.existsSync(vaultPath)) {
        try {
            refreshToken = execFileSync('powershell.exe', [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `$enc = [System.IO.File]::ReadAllText('${vaultPath.replace(/'/g, "''")}').Trim(); $sec = ConvertTo-SecureString $enc; [System.Runtime.InteropServices.Marshal]::PtrToStringAuto([System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))`
            ], { encoding: 'utf8' }).trim();
        } catch { /* ignore */ }
    }
    if (!refreshToken && fs.existsSync(legacyPath)) {
        refreshToken = fs.readFileSync(legacyPath, 'utf8').trim();
    }
    if (!refreshToken || !apiKey) return null;

    const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.id_token || data.access_token || null;
}

async function runRestore() {
    console.log("==================================================");
    console.log("    INANER LOGISTICS - DISASTER RESTORE ENGINE    ");
    console.log("==================================================");

    if (!sourceFile || !fs.existsSync(sourceFile)) {
        console.error("Hata: Geçerli bir yedek kaynak dosyası bulunamadı.");
        console.log("Lütfen parametre belirtin: node scripts/restore-engine.mjs --source=\"path/to/all_collections.json\"");
        process.exit(1);
    }

    console.log(`Kaynak Dosya : ${sourceFile}`);
    console.log(`Dosya Boyutu : ${(fs.statSync(sourceFile).size / 1024).toFixed(2)} KB`);
    console.log("--------------------------------------------------");

    let backupData = {};
    try {
        const rawJson = fs.readFileSync(sourceFile, 'utf-8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(rawJson);
        backupData = parsed?.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : parsed;
    } catch (e) {
        console.error("JSON okuma hatası:", e.message);
        process.exit(1);
    }

    const collections = Object.keys(backupData);
    let totalDocs = 0;
    console.log("Yedek İçeriği Analiz Ediliyor:");
    for (const col of collections) {
        const count = Array.isArray(backupData[col]) ? backupData[col].length : 0;
        totalDocs += count;
        console.log(`- [${col.padEnd(24)}] : ${String(count).padStart(5)} kayıt`);
    }
    console.log("--------------------------------------------------");
    console.log(`Toplam Koleksiyon: ${collections.length} | Toplam Kayıt: ${totalDocs}`);

    if (toCsv) {
        console.log("\n--> CSV Formatına Dönüştürülüyor...");
        const exportCsvDir = path.join(path.dirname(sourceFile), 'csv_exports');
        if (!fs.existsSync(exportCsvDir)) fs.mkdirSync(exportCsvDir, { recursive: true });

        for (const col of collections) {
            const list = backupData[col];
            if (!Array.isArray(list) || list.length === 0) continue;

            const headers = Array.from(new Set(list.flatMap(item => Object.keys(item))));
            const csvRows = [headers.map(h => `"${h}"`).join(',')];

            for (const item of list) {
                const row = headers.map(h => {
                    let val = item[h];
                    if (val === undefined || val === null) return '""';
                    if (typeof val === 'object') val = JSON.stringify(val);
                    return `"${String(val).replace(/"/g, '""')}"`;
                });
                csvRows.push(row.join(','));
            }

            const csvPath = path.join(exportCsvDir, `${col}.csv`);
            fs.writeFileSync(csvPath, '\uFEFF' + csvRows.join('\r\n'), 'utf-8');
            console.log(`  [OK] ${col}.csv oluşturuldu (${list.length} satır)`);
        }
        console.log(`Tüm CSV dosyaları hazır: ${exportCsvDir}`);
    }

    if (restoreFirebase && !isDryRun) {
        console.log("\n--> Firebase Veritabanına Geri Yükleme Başlatılıyor...");
        const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'v2-tir';
        const apiKey = process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '';

        let adminDb = null;
        const saCandidates = [
            path.join(PROJECT_ROOT, 'serviceAccountKey.json'),
            path.join(PROJECT_ROOT, 'service-account.json'),
            process.env.FIREBASE_SERVICE_ACCOUNT_PATH
        ].filter(Boolean);

        for (const saPath of saCandidates) {
            if (fs.existsSync(saPath)) {
                const admin = (await import('firebase-admin')).default;
                const sa = JSON.parse(fs.readFileSync(saPath, 'utf-8'));
                if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
                adminDb = admin.firestore();
                console.log("Kimlik Doğrulama: Firebase Admin SDK (Service Account)");
                break;
            }
        }

        let restToken = null;
        if (!adminDb) {
            restToken = await resolveRestAdminToken(apiKey);
            if (!restToken) {
                console.error("Hata: Geri yükleme için Service Account veya geçerli DPAPI/Refresh Token oturumu bulunamadı.");
                process.exit(1);
            }
            console.log("Kimlik Doğrulama: Firestore REST Batch Commit (Şifreli Kasa Oturumu)");
        }

        for (const col of collections) {
            const docs = backupData[col];
            if (!Array.isArray(docs) || docs.length === 0) continue;

            console.log(`  + [${col}] yükleniyor (${docs.length} kayıt)...`);

            if (adminDb) {
                for (let i = 0; i < docs.length; i += 400) {
                    const batch = adminDb.batch();
                    const slice = docs.slice(i, i + 400);
                    for (const docData of slice) {
                        const docId = docData.id || docData.docRefId;
                        const cleanData = { ...docData };
                        delete cleanData.id;
                        delete cleanData.docRefId;
                        const ref = docId ? adminDb.collection(col).doc(String(docId)) : adminDb.collection(col).doc();
                        batch.set(ref, cleanData, { merge: true });
                    }
                    await batch.commit();
                }
            } else {
                const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`;
                for (let i = 0; i < docs.length; i += 200) {
                    const slice = docs.slice(i, i + 200);
                    const writes = slice.map((docData, idx) => {
                        const docId = String(docData.id || docData.docRefId || `restored_${Date.now()}_${idx}`);
                        const cleanData = { ...docData };
                        delete cleanData.id;
                        delete cleanData.docRefId;
                        const fields = {};
                        for (const [k, v] of Object.entries(cleanData)) {
                            if (v !== undefined) fields[k] = encodeFirestoreValue(v);
                        }
                        return {
                            update: {
                                name: `projects/${projectId}/databases/(default)/documents/${col}/${docId}`,
                                fields
                            }
                        };
                    });

                    const cRes = await fetch(commitUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${restToken}`
                        },
                        body: JSON.stringify({ writes })
                    });
                    if (!cRes.ok) {
                        const errBody = await cRes.text();
                        throw new Error(`[${col}] REST commit hatası (${cRes.status}): ${errBody.slice(0, 180)}`);
                    }
                }
            }
            console.log(`    [OK] [${col}] başarıyla geri yüklendi.`);
        }
        console.log("\n[OK] Firebase Geri Yükleme Tamamlandı.");
    } else if (isDryRun) {
        console.log("\n[DRY RUN] Bütünlük testi başarılı. Hiçbir veritabanına yazma yapılmadı.");
    }
}

runRestore().catch(e => {
    console.error("Geri yükleme hatası:", e);
    process.exit(1);
});
