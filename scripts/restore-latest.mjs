/* global process */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function resolveBackupBase() {
    const candidates = [
        '\\\\192.168.1.1\\INANER_DRIVE\\Backup',
        'D:\\Backup',
        'Z:\\Backup',
        path.join(PROJECT_ROOT, 'backups')
    ];
    for (const dir of candidates) {
        try {
            if (fs.existsSync(dir)) return dir;
        } catch { /* ignore */ }
    }
    return null;
}

const baseBackup = resolveBackupBase();
if (!baseBackup) {
    console.error('Hata: Yedek sürücüsü (Keenetic USB, D:\\Backup veya yerel backups) bulunamadı.');
    process.exit(1);
}

const requestedSnap = process.argv.find(a => a.startsWith('--snapshot='))?.split('=')[1]?.replace(/"/g, '');
const snapshotsRoot = path.join(baseBackup, 'snapshots');
if (!fs.existsSync(snapshotsRoot)) {
    console.error(`Hata: Snapshot dizini bulunamadı: ${snapshotsRoot}`);
    process.exit(1);
}

const allSnapshots = fs.readdirSync(snapshotsRoot)
    .map(name => path.join(snapshotsRoot, name))
    .filter(full => {
        try {
            return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'all_collections.json'));
        } catch {
            return false;
        }
    })
    .sort()
    .reverse();

const snapDir = requestedSnap ? path.join(snapshotsRoot, requestedSnap) : allSnapshots[0];
if (!snapDir || !fs.existsSync(snapDir)) {
    console.error('Hata: Geri yüklenecek geçerli bir snapshot bulunamadı.');
    process.exit(1);
}

const srcOfflineData = path.join(snapDir, 'offline-data.js');
const srcAllCollections = path.join(snapDir, 'all_collections.json');
const srcManifest = path.join(snapDir, 'manifest.json');

console.log('Seçilen güncel snapshot:', snapDir);

const latestDir = path.join(baseBackup, 'latest');
const webAppDir = path.join(baseBackup, '.webapp');
if (!fs.existsSync(latestDir)) fs.mkdirSync(latestDir, { recursive: true });

if (fs.existsSync(srcOfflineData)) {
    fs.copyFileSync(srcOfflineData, path.join(latestDir, 'offline-data.js'));
    fs.copyFileSync(srcOfflineData, path.join(baseBackup, 'offline-data.js'));
    if (fs.existsSync(webAppDir)) {
        fs.copyFileSync(srcOfflineData, path.join(webAppDir, 'offline-data.js'));
    }
    console.log('[OK] offline-data.js tüm hedeflere geri yüklendi.');
}

if (fs.existsSync(srcAllCollections)) {
    fs.copyFileSync(srcAllCollections, path.join(latestDir, 'all_collections.json'));
    console.log('[OK] latest/all_collections.json geri yüklendi.');
}

if (fs.existsSync(srcManifest)) {
    fs.copyFileSync(srcManifest, path.join(latestDir, 'manifest.json'));
    console.log('[OK] latest/manifest.json geri yüklendi.');
}

console.log('[OK] Yerel snapshot geri yükleme işlemi tamamlandı.');
