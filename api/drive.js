/* eslint-env node */
/* global process, Buffer */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { Readable } from 'stream';
import { exec } from 'child_process';
import util from 'util';
import net from 'net';
import { requireApprovedUser, setStrictCors, sanitizeRelativePath, resolveSafeLocalPath } from '../lib/apiAuth.js';

const execPromise = util.promisify(exec);

// İzin verilen dosya uzantıları
const ALLOWED_EXTENSIONS = new Set([
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv',
    '.png', '.jpg', '.jpeg', '.webp', '.txt', '.zip', '.rar',
    '.svg', '.mp4', '.json', '.xml'
]);

// Keenetic WebDAV Yapılandırması (Sadece güvenli sunucu ortam değişkenlerinden okunur)
const WEBDAV_CONFIG = {
    url: (process.env.KEENETIC_WEBDAV_URL || '').replace(/\/+$/, ''),
    user: process.env.KEENETIC_WEBDAV_USER || '',
    pass: process.env.KEENETIC_WEBDAV_PASSWORD || ''
};

function getAuthHeader() {
    if (!WEBDAV_CONFIG.user || !WEBDAV_CONFIG.pass) {
        throw new Error('KEENETIC_WEBDAV_USER veya KEENETIC_WEBDAV_PASSWORD ortam değişkeni tanımlanmamış.');
    }
    return 'Basic ' + Buffer.from(`${WEBDAV_CONFIG.user}:${WEBDAV_CONFIG.pass}`).toString('base64');
}

// ── AKILLI AĞ VE LOKAL SÜRÜCÜ YÖNETİMİ ──
let networkDetectionCache = {
    checkedAt: 0,
    isLocal: false,
    driveRoot: null
};

// WebDAV alt klasör öğe sayısı önbelleği (N+1 PROPFIND fırtınasını önler)
const WEBDAV_FOLDER_COUNT_CACHE = new Map();
const FOLDER_COUNT_TTL_MS = 60 * 1000;

async function runWithConcurrency(items, limit, worker) {
    const queue = [...items];
    const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        while (queue.length > 0) {
            const current = queue.shift();
            if (current !== undefined) {
                await worker(current);
            }
        }
    });
    await Promise.all(runners);
}

function testTcpPort(host = '192.168.1.1', port = 445, timeoutMs = 300) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(timeoutMs);
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('timeout', () => {
            socket.destroy();
            resolve(false);
        });
        socket.on('error', () => {
            socket.destroy();
            resolve(false);
        });
        socket.connect(port, host);
    });
}

// Bilinen Ev Ağı IP'leri ve İstemci Tespiti (Ortam değişkeninden okunur)
const HOME_NETWORK_IPS = new Set([
    process.env.HOME_PUBLIC_IP
].filter(Boolean));

function isClientOnHomeNetwork(req) {
    // 1. Kullanıcı açıkça bulut köprüsünü seçtiyse (mode=cloud veya local=0) yerel ağ tespitini kapat
    if (req?.query?.mode === 'cloud' || req?.query?.mode === 'webdav' || req?.query?.local === '0') {
        return false;
    }

    // 2. Kullanıcı açıkça yerel ağı seçtiyse (mode=local veya local=1) yerel ağ modunu aç
    if (req?.query?.mode === 'local' || req?.query?.local === '1' || req?.headers?.['x-is-local'] === '1') {
        return true;
    }

    // 3. Otomatik Tespit: İstemci IP'si bilinen ev Wi-Fi ağı IP'si ise true
    const allHeaders = [
        req?.headers?.['cf-connecting-ip'],
        req?.headers?.['true-client-ip'],
        req?.headers?.['x-forwarded-for'],
        req?.headers?.['x-real-ip'],
        req?.socket?.remoteAddress
    ].filter(Boolean).join(' ');

    for (const homeIp of HOME_NETWORK_IPS) {
        if (allHeaders.includes(homeIp)) return true;
    }
    return false;
}

// Ortam ve Bağlantı Denetimi: Yerel Gigabit Ağ (SMB) mı yoksa WebDAV Bulut Köprüsü mü?
async function resolveDriveContext(req) {
    if (req?.query?.mode === 'webdav' || req?.query?.webdav === '1' || req?.query?.mode === 'cloud' || req?.query?.local === '0') {
        return { useWebDAV: true, driveRoot: null, connectionMode: 'cloud' };
    }
    if (process.env.FORCE_WEBDAV === 'true' || process.env.VERCEL) {
        return { useWebDAV: true, driveRoot: null, connectionMode: 'cloud' };
    }

    const now = Date.now();
    // 20 saniyelik hafif önbellek
    if (now - networkDetectionCache.checkedAt < 20000 && networkDetectionCache.checkedAt > 0) {
        if (networkDetectionCache.isLocal && networkDetectionCache.driveRoot) {
            return { useWebDAV: false, driveRoot: networkDetectionCache.driveRoot, connectionMode: 'local' };
        }
        return { useWebDAV: true, driveRoot: null, connectionMode: 'cloud' };
    }

    // 1. Doğrudan yerel sürücü harfleri (D:\Drive, Z:\Drive vs.)
    const directDrives = ['D:\\Drive', 'D:\\Inaner_Drive', 'Z:\\Drive', 'Z:\\Inaner_Drive'];
    for (const d of directDrives) {
        try {
            if (fs.existsSync(d)) {
                networkDetectionCache = { checkedAt: now, isLocal: true, driveRoot: d };
                return { useWebDAV: false, driveRoot: d, connectionMode: 'local' };
            }
        } catch (_) {}
    }

    // 2. Windows ortamındaysak Keenetic SMB (445) soketini sına (300ms)
    if (process.platform === 'win32') {
        const isLanAvailable = await testTcpPort('192.168.1.1', 445, 300);
        if (isLanAvailable) {
            const uncCandidates = [
                '\\\\192.168.1.1\\INANER_DRIVE\\Drive',
                '\\\\192.168.1.1\\INANER_DRIVE',
                '\\\\192.168.1.1\\Yedekler\\Drive',
                '\\\\192.168.1.1\\Yedekler'
            ];
            for (const unc of uncCandidates) {
                try {
                    if (fs.existsSync(unc)) {
                        networkDetectionCache = { checkedAt: now, isLocal: true, driveRoot: unc };
                        return { useWebDAV: false, driveRoot: unc, connectionMode: 'local' };
                    }
                } catch (_) {}
            }
        }
    }

    // Ağ dışındaysak veya ulaşılamazsa WebDAV bulut köprüsüne geç
    networkDetectionCache = { checkedAt: now, isLocal: false, driveRoot: null };
    return { useWebDAV: true, driveRoot: null, connectionMode: 'cloud' };
}

// Güvenli yerel sürücü kök dizini (Lokal mod için senkron geri dönüş)
function getLocalDriveRoot() {
    if (networkDetectionCache.driveRoot) {
        try {
            if (fs.existsSync(networkDetectionCache.driveRoot)) {
                return networkDetectionCache.driveRoot;
            }
        } catch (_) {}
    }
    const candidateDrives = [
        '\\\\192.168.1.1\\INANER_DRIVE\\Drive',
        '\\\\192.168.1.1\\INANER_DRIVE',
        'D:\\Drive',
        'D:\\Inaner_Drive',
        'Z:\\Drive',
        'Z:\\Inaner_Drive',
        'C:\\Inaner_Drive'
    ];
    for (const d of candidateDrives) {
        try {
            if (fs.existsSync(d)) {
                return d;
            }
        } catch (_) {}
    }
    // Sunucusuz veya salt-okunur ortamlarda (Vercel) asla EROFS hatası vermez
    const fallback = process.platform === 'win32'
        ? path.resolve(process.cwd(), 'drive_storage')
        : '/tmp/drive_storage';
    try {
        if (!fs.existsSync(fallback)) fs.mkdirSync(fallback, { recursive: true });
    } catch (_) {}
    return fallback;
}

function resolveSafePath(driveRoot, relativePath = '') {
    return resolveSafeLocalPath(driveRoot, relativePath);
}

function sanitizeName(name) {
    return String(name || '').replace(/[/\\?%*:|"<>]/g, '_').trim().slice(0, 100);
}

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function getMimeType(ext) {
    const map = {
        '.pdf': 'application/pdf',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.txt': 'text/plain',
        '.zip': 'application/zip',
        '.rar': 'application/x-rar-compressed',
        '.svg': 'image/svg+xml',
        '.json': 'application/json',
        '.xml': 'application/xml',
        '.mp4': 'video/mp4'
    };
    return map[ext] || 'application/octet-stream';
}

// WebDAV HTTP İstemcisi (Path Traversal Korumalı)
async function webdavFetch(subPath, options = {}) {
    if (!WEBDAV_CONFIG.url) {
        throw new Error('KEENETIC_WEBDAV_URL ortam değişkeni tanımlanmamış.');
    }
    const hasTrailingSlash = String(subPath || '').endsWith('/');
    const safeSub = sanitizeRelativePath(subPath);
    const encodedSegments = safeSub
        ? safeSub.split('/').map(seg => encodeURIComponent(seg)).join('/') + (hasTrailingSlash ? '/' : '')
        : '';
    const url = `${WEBDAV_CONFIG.url}/${encodedSegments}`;
    const headers = {
        'Authorization': getAuthHeader(),
        ...(options.headers || {})
    };
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs || 8000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...options,
            headers,
            signal: options.signal || controller.signal
        });
    } finally {
        clearTimeout(timeoutId);
    }
}

// WebDAV XML Parser (PROPFIND yanıtlarını ayrıştırır)
function parseWebdavXml(xml, basePrefix = '/webdav/Drive') {
    const responseRegex = /<D:response>([\s\S]*?)<\/D:response>/g;
    let match;
    const items = [];
    const normBase = basePrefix.endsWith('/') ? basePrefix.slice(0, -1) : basePrefix;

    while ((match = responseRegex.exec(xml)) !== null) {
        const block = match[1];
        const hrefMatch = block.match(/<D:href>(.*?)<\/D:href>/);
        if (!hrefMatch) continue;

        let href = decodeURIComponent(hrefMatch[1]);
        if (href.endsWith('/')) href = href.slice(0, -1);

        // Kök dizinin veya mevcut sorgulanan dizinin kendisini atla
        if (href === normBase || href === normBase + '/' || href === '/webdav' || href === '/webdav/' || href === '') {
            continue;
        }

        const isCollection = /<D:collection\s*\/?>/.test(block) || /<D:getcontenttype>[^<]*directory[^<]*<\/D:getcontenttype>/i.test(block);
        const lengthMatch = block.match(/<D:getcontentlength>(\d+)<\/D:getcontentlength>/);
        const size = lengthMatch ? parseInt(lengthMatch[1], 10) : 0;
        const modifiedMatch = block.match(/<D:getlastmodified[^>]*>(.*?)<\/D:getlastmodified>/);
        const modifiedAt = modifiedMatch ? new Date(modifiedMatch[1]).toISOString() : new Date().toISOString();

        let relPath = href;
        if (href.startsWith(normBase)) {
            relPath = href.slice(normBase.length).replace(/^[/\\]+/, '');
        }

        const name = relPath.split('/').pop() || href.split('/').pop();

        items.push({
            name,
            relativePath: relPath,
            isCollection,
            size,
            modifiedAt
        });
    }

    return items;
}

export default async function handler(req, res) {
    setStrictCors(req, res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    try {
        const action = req.query?.action || req.body?.action || 'list';
        const caller = await requireApprovedUser(req, res, {
            adminOnly: action === 'trigger_sync'
        });
        if (!caller) return;

        const { useWebDAV, driveRoot: dynamicDriveRoot, connectionMode } = await resolveDriveContext(req);
        const driveRoot = useWebDAV ? null : (dynamicDriveRoot || getLocalDriveRoot());

        // ══════════════════════════════════════════════════════
        // 1. STATS: Gerçek Disk Durumu ve Hafıza Bilgisi
        // ══════════════════════════════════════════════════════
        if (action === 'stats') {
            const DEFAULT_USB_TOTAL_BYTES = 466 * 1024 * 1024 * 1024;
            let totalSpaceBytes = DEFAULT_USB_TOTAL_BYTES;
            let usedSpaceBytes = 0;
            let freeSpaceBytes = DEFAULT_USB_TOTAL_BYTES;
            let fileCount = 0;
            let folderCount = 0;

            if (useWebDAV) {
                let quotaParsed = false;
                let visibleDriveBytes = 0;
                try {
                    const quotaXmlBody = `<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:quota-available-bytes/><D:quota-used-bytes/><D:getcontentlength/><D:resourcetype/><D:getlastmodified/></D:prop></D:propfind>`;
                    const driveRes = await webdavFetch('Drive/', {
                        method: 'PROPFIND',
                        headers: { 'Depth': '1', 'Content-Type': 'application/xml' },
                        body: quotaXmlBody
                    });
                    if (driveRes.ok) {
                        const xml = await driveRes.text();
                        const availMatch = xml.match(/<[^:>]*:?quota-available-bytes>(\d+)<\/[^:>]*:?quota-available-bytes>/i);
                        const usedMatch = xml.match(/<[^:>]*:?quota-used-bytes>(\d+)<\/[^:>]*:?quota-used-bytes>/i);
                        if (availMatch && usedMatch) {
                            const availVal = Number(availMatch[1]);
                            const usedVal = Number(usedMatch[1]);
                            if (Number.isFinite(availVal) && Number.isFinite(usedVal) && (availVal + usedVal) > 0) {
                                freeSpaceBytes = availVal;
                                usedSpaceBytes = usedVal;
                                totalSpaceBytes = availVal + usedVal;
                                quotaParsed = true;
                            }
                        }
                        const items = parseWebdavXml(xml, '/webdav/Drive');
                        folderCount = items.filter(i => i.isCollection).length;
                        const fileItems = items.filter(i => !i.isCollection);
                        fileCount = fileItems.length;
                        visibleDriveBytes = fileItems.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
                    }
                } catch (_) {}

                // Modem WebDAV kota etiketi dönmediyse manifest + görünür Drive boyutunu gerçekçi olarak hesapla
                if (!quotaParsed) {
                    let manifestBytes = 0;
                    try {
                        const mRes = await webdavFetch('Backup/latest/manifest.json', { method: 'GET', timeoutMs: 3500 });
                        if (mRes.ok) {
                            const mJson = await mRes.json();
                            manifestBytes = Number(mJson?.stats?.totalBytes || 0);
                        }
                    } catch (_) {}
                    usedSpaceBytes = Math.max(visibleDriveBytes + manifestBytes, visibleDriveBytes);
                    freeSpaceBytes = Math.max(0, totalSpaceBytes - usedSpaceBytes);
                }

                return res.status(200).json({
                    success: true,
                    drivePath: 'Keenetic Bulut Köprüsü (WebDAV)',
                    totalBytes: totalSpaceBytes,
                    usedBytes: usedSpaceBytes,
                    freeBytes: freeSpaceBytes,
                    fileCount,
                    folderCount,
                    totalGB: (totalSpaceBytes / (1024 ** 3)).toFixed(1),
                    usedGB: (usedSpaceBytes / (1024 ** 3)).toFixed(2),
                    freeGB: (freeSpaceBytes / (1024 ** 3)).toFixed(1),
                    usagePercent: totalSpaceBytes > 0 ? Math.max(0.1, (usedSpaceBytes / totalSpaceBytes) * 100).toFixed(1) : '0.0',
                    isWebDav: true,
                    connectionMode: 'cloud',
                    isLocalNetwork: false
                });
            } else {
                let scannedBytes = 0;
                const scanDir = (dir) => {
                    if (!fs.existsSync(dir)) return;
                    try {
                        const entries = fs.readdirSync(dir, { withFileTypes: true });
                        for (const entry of entries) {
                            const full = path.join(dir, entry.name);
                            if (entry.isDirectory()) {
                                folderCount++;
                                scanDir(full);
                            } else if (entry.isFile()) {
                                try {
                                    const stat = fs.statSync(full);
                                    scannedBytes += stat.size;
                                    fileCount++;
                                } catch (_) {}
                            }
                        }
                    } catch (_) {}
                };

                scanDir(driveRoot);

                // Gerçek donanım disk kapasitesini fs.statfsSync ile oku (Node 18.15+)
                let statFsSucceeded = false;
                if (typeof fs.statfsSync === 'function') {
                    try {
                        const fsStats = fs.statfsSync(driveRoot);
                        const bsize = Number(fsStats.bsize || 4096);
                        const total = Number(fsStats.blocks || 0) * bsize;
                        const avail = Number(fsStats.bavail ?? fsStats.bfree ?? 0) * bsize;
                        if (total > 0) {
                            totalSpaceBytes = total;
                            freeSpaceBytes = Math.max(0, avail);
                            usedSpaceBytes = Math.max(0, total - freeSpaceBytes);
                            statFsSucceeded = true;
                        }
                    } catch (_) {}
                }

                if (!statFsSucceeded) {
                    const backupDir = path.join(path.dirname(driveRoot), 'Backup');
                    if (fs.existsSync(backupDir)) {
                        scanDir(backupDir);
                    }
                    usedSpaceBytes = scannedBytes;
                    freeSpaceBytes = Math.max(0, totalSpaceBytes - usedSpaceBytes);
                }

                return res.status(200).json({
                    success: true,
                    drivePath: driveRoot.startsWith('\\\\') ? `Keenetic Yerel Ağ (${driveRoot})` : driveRoot,
                    totalBytes: totalSpaceBytes,
                    usedBytes: usedSpaceBytes,
                    freeBytes: freeSpaceBytes,
                    fileCount,
                    folderCount,
                    totalGB: (totalSpaceBytes / (1024 ** 3)).toFixed(1),
                    usedGB: (usedSpaceBytes / (1024 ** 3)).toFixed(2),
                    freeGB: (freeSpaceBytes / (1024 ** 3)).toFixed(1),
                    usagePercent: totalSpaceBytes > 0 ? ((usedSpaceBytes / totalSpaceBytes) * 100).toFixed(1) : '0.0',
                    isWebDav: false,
                    connectionMode: 'local',
                    isLocalNetwork: true
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 2. LIST: Hiyerarşik Klasör ve Dosya Gezgini
        // ══════════════════════════════════════════════════════
        if (action === 'list') {
            const relPath = sanitizeRelativePath(req.query.path || '');

            if (useWebDAV) {
                const webdavTarget = relPath ? `Drive/${relPath}/` : 'Drive/';
                const basePrefix = relPath ? `/webdav/Drive/${relPath}` : '/webdav/Drive';

                const propRes = await webdavFetch(webdavTarget, {
                    method: 'PROPFIND',
                    headers: { 'Depth': '1', 'Content-Type': 'application/xml' }
                });

                if (!propRes.ok) {
                    return res.status(200).json({
                        success: true,
                        currentPath: relPath,
                        folders: [],
                        files: [],
                        breadcrumbs: [{ name: 'Sürücü', path: '' }],
                        isWebDav: true,
                        connectionMode: 'cloud',
                        isLocalNetwork: false
                    });
                }

                const xml = await propRes.text();
                const rawItems = parseWebdavXml(xml, basePrefix);

                const folders = [];
                const files = [];

                for (const item of rawItems) {
                    if (item.name.startsWith('.') || item.name.startsWith('$')) continue;
                    const itemRelPath = relPath ? `${relPath}/${item.name}` : item.name;
                    const id = crypto.createHash('md5').update(itemRelPath).digest('hex');

                    if (item.isCollection) {
                        folders.push({
                            id,
                            name: item.name,
                            relativePath: itemRelPath,
                            isFolder: true,
                            itemCount: 0,
                            modifiedAt: item.modifiedAt,
                            createdAt: item.modifiedAt
                        });
                    } else {
                        const ext = path.extname(item.name).toLowerCase();
                        files.push({
                            id,
                            name: item.name,
                            relativePath: itemRelPath,
                            isFolder: false,
                            extension: ext,
                            size: item.size,
                            sizeFormatted: formatBytes(item.size),
                            modifiedAt: item.modifiedAt,
                            createdAt: item.modifiedAt
                        });
                    }
                }

                folders.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
                files.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));

                // WebDAV modunda alt klasörlerin öğe sayılarını önbellekli ve kontrollü eşzamanlılıkla (max 4) hesapla
                if (folders.length > 0) {
                    await runWithConcurrency(folders, 4, async (folder) => {
                        const cacheKey = folder.relativePath;
                        const cached = WEBDAV_FOLDER_COUNT_CACHE.get(cacheKey);
                        if (cached && cached.expiresAt > Date.now()) {
                            folder.itemCount = cached.count;
                            return;
                        }
                        try {
                            const subTarget = `Drive/${folder.relativePath}/`;
                            const subRes = await webdavFetch(subTarget, {
                                method: 'PROPFIND',
                                headers: { 'Depth': '1', 'Content-Type': 'application/xml' },
                                timeoutMs: 3000
                            });
                            if (subRes.ok) {
                                const subXml = await subRes.text();
                                const subItems = parseWebdavXml(subXml, `/webdav/Drive/${folder.relativePath}`);
                                folder.itemCount = subItems.length;
                                WEBDAV_FOLDER_COUNT_CACHE.set(cacheKey, {
                                    count: subItems.length,
                                    expiresAt: Date.now() + FOLDER_COUNT_TTL_MS
                                });
                            }
                        } catch (_) {
                            folder.itemCount = 0;
                        }
                    });
                }

                const pathParts = relPath ? relPath.split('/') : [];
                const breadcrumbs = [{ name: 'Sürücü', path: '' }];
                let accumulatedPath = '';
                for (const part of pathParts) {
                    accumulatedPath = accumulatedPath ? `${accumulatedPath}/${part}` : part;
                    breadcrumbs.push({ name: part, path: accumulatedPath });
                }

                return res.status(200).json({
                    success: true,
                    currentPath: relPath,
                    folders,
                    files,
                    breadcrumbs,
                    isWebDav: true,
                    connectionMode: 'cloud',
                    isLocalNetwork: false
                });

            } else {
                const targetDir = resolveSafePath(driveRoot, relPath);

                if (!fs.existsSync(targetDir)) {
                    return res.status(200).json({
                        success: true,
                        currentPath: '',
                        folders: [],
                        files: [],
                        breadcrumbs: []
                    });
                }

                const entries = fs.readdirSync(targetDir, { withFileTypes: true });
                const folders = [];
                const files = [];

                for (const entry of entries) {
                    if (entry.name.startsWith('.') || entry.name.startsWith('$')) continue;

                    const fullPath = path.join(targetDir, entry.name);
                    const itemRelPath = path.relative(driveRoot, fullPath).replace(/\\/g, '/');

                    try {
                        const stat = fs.statSync(fullPath);
                        if (entry.isDirectory()) {
                            let subItemCount = 0;
                            try {
                                subItemCount = fs.readdirSync(fullPath).filter(n => !n.startsWith('.')).length;
                            } catch (_) {}

                            folders.push({
                                id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                                name: entry.name,
                                relativePath: itemRelPath,
                                isFolder: true,
                                itemCount: subItemCount,
                                modifiedAt: stat.mtime.toISOString(),
                                createdAt: stat.birthtime.toISOString()
                            });
                        } else if (entry.isFile()) {
                            const ext = path.extname(entry.name).toLowerCase();
                            files.push({
                                id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                                name: entry.name,
                                relativePath: itemRelPath,
                                isFolder: false,
                                extension: ext,
                                size: stat.size,
                                sizeFormatted: formatBytes(stat.size),
                                modifiedAt: stat.mtime.toISOString(),
                                createdAt: stat.birthtime.toISOString()
                            });
                        }
                    } catch (_) {}
                }

                folders.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
                files.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));

                const cleanNormRel = path.relative(driveRoot, targetDir).replace(/\\/g, '/');
                const pathParts = cleanNormRel ? cleanNormRel.split('/') : [];
                const breadcrumbs = [{ name: 'Sürücü', path: '' }];
                let accumulatedPath = '';
                for (const part of pathParts) {
                    accumulatedPath = accumulatedPath ? `${accumulatedPath}/${part}` : part;
                    breadcrumbs.push({ name: part, path: accumulatedPath });
                }

                return res.status(200).json({
                    success: true,
                    currentPath: cleanNormRel,
                    folders,
                    files,
                    breadcrumbs,
                    isWebDav: false,
                    connectionMode: 'local',
                    isLocalNetwork: true
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 3. MKDIR: Yeni Klasör Oluşturma
        // ══════════════════════════════════════════════════════
        if (action === 'mkdir' && req.method === 'POST') {
            const { path: relPath = '', name } = req.body || {};
            const cleanName = sanitizeName(name);

            if (!cleanName) {
                return res.status(400).json({
                    success: false,
                    error: 'Klasör adı geçerli bir isim içermelidir.',
                    code: 'ERR_INVALID_NAME'
                });
            }

            if (useWebDAV) {
                const cleanRel = sanitizeRelativePath(relPath || '');
                const folderTarget = cleanRel ? `Drive/${cleanRel}/${cleanName}` : `Drive/${cleanName}`;

                const mkRes = await webdavFetch(folderTarget, { method: 'MKCOL' });
                if (mkRes.status === 201 || mkRes.status === 200) {
                    return res.status(200).json({
                        success: true,
                        message: 'Klasör başarıyla oluşturuldu.',
                        folderName: cleanName
                    });
                } else if (mkRes.status === 405 || mkRes.status === 409) {
                    return res.status(409).json({
                        success: false,
                        error: 'Bu konumda aynı isimde bir klasör zaten mevcut.',
                        code: 'ERR_FOLDER_EXISTS'
                    });
                } else {
                    return res.status(500).json({
                        success: false,
                        error: `Klasör oluşturulamadı (HTTP ${mkRes.status})`
                    });
                }
            } else {
                const driveRoot = getLocalDriveRoot();
                const targetParent = resolveSafePath(driveRoot, relPath);
                const newFolderPath = path.join(targetParent, cleanName);

                if (fs.existsSync(newFolderPath)) {
                    return res.status(409).json({
                        success: false,
                        error: 'Bu konumda aynı isimde bir klasör zaten mevcut.',
                        code: 'ERR_FOLDER_EXISTS'
                    });
                }

                fs.mkdirSync(newFolderPath, { recursive: true });

                return res.status(200).json({
                    success: true,
                    message: 'Klasör başarıyla oluşturuldu.',
                    folderName: cleanName
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 4.0 UPLOAD_CHUNK: Parçalı Büyük Dosya Yükleme (Vercel 4.5 MB Gövde Sınırı Aşılmaz)
        // ══════════════════════════════════════════════════════
        if (action === 'upload_chunk' && req.method === 'POST') {
            const { uploadId, chunkIndex, totalChunks, fileName, chunkData, path: relPath = '' } = req.body || {};
            const cleanUploadId = String(uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
            const idx = Number(chunkIndex);
            const total = Number(totalChunks);

            if (!cleanUploadId || !fileName || !chunkData || !Number.isInteger(idx) || !Number.isInteger(total) || idx < 0 || total < 1 || idx >= total) {
                return res.status(400).json({ success: false, error: 'Geçersiz dosya parçası parametreleri.' });
            }

            const ext = path.extname(fileName).toLowerCase();
            if (!ALLOWED_EXTENSIONS.has(ext)) {
                return res.status(400).json({
                    success: false,
                    error: `Bu dosya türü (${ext}) güvenlik nedeniyle desteklenmiyor.`,
                    code: 'ERR_UNSUPPORTED_TYPE'
                });
            }

            const base64Part = chunkData.includes('base64,') ? chunkData.split('base64,')[1] : chunkData;
            const chunkBuffer = Buffer.from(base64Part, 'base64');
            const cleanFileName = sanitizeName(fileName);

            if (useWebDAV) {
                const tmpStageDir = path.join(os.tmpdir(), 'inaner_drive_chunks');
                if (!fs.existsSync(tmpStageDir)) fs.mkdirSync(tmpStageDir, { recursive: true });
                const tmpPartFile = path.join(tmpStageDir, `${cleanUploadId}.part`);

                if (idx === 0 && fs.existsSync(tmpPartFile)) {
                    fs.unlinkSync(tmpPartFile);
                }
                fs.appendFileSync(tmpPartFile, chunkBuffer);

                const currentSize = fs.statSync(tmpPartFile).size;
                if (currentSize > 100 * 1024 * 1024) {
                    try { fs.unlinkSync(tmpPartFile); } catch (_) {}
                    return res.status(413).json({ success: false, error: 'Dosya boyutu 100 MB sınırını aşıyor.', code: 'ERR_MAX_SIZE_100MB' });
                }

                if (idx < total - 1) {
                    return res.status(200).json({ success: true, partial: true, chunkIndex: idx });
                }

                // Son parça ulaştı -> WebDAV hedefine gönder ve geçici dosyayı sil
                const cleanRel = sanitizeRelativePath(relPath || '');
                const fileTarget = cleanRel ? `Drive/${cleanRel}/${cleanFileName}` : `Drive/${cleanFileName}`;
                const fullBuffer = fs.readFileSync(tmpPartFile);
                try { fs.unlinkSync(tmpPartFile); } catch (_) {}

                const putRes = await webdavFetch(fileTarget, {
                    method: 'PUT',
                    headers: { 'Content-Type': getMimeType(ext) },
                    body: fullBuffer,
                    timeoutMs: 60000
                });

                if (putRes.status === 201 || putRes.status === 200 || putRes.status === 204) {
                    WEBDAV_FOLDER_COUNT_CACHE.delete(cleanRel);
                    const itemRelPath = cleanRel ? `${cleanRel}/${cleanFileName}` : cleanFileName;
                    return res.status(200).json({
                        success: true,
                        message: 'Dosya başarıyla yüklendi.',
                        file: {
                            id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                            name: cleanFileName,
                            relativePath: itemRelPath,
                            isFolder: false,
                            extension: ext,
                            size: fullBuffer.length,
                            sizeFormatted: formatBytes(fullBuffer.length),
                            modifiedAt: new Date().toISOString()
                        }
                    });
                }
                return res.status(500).json({ success: false, error: `Dosya WebDAV'a yüklenemedi (HTTP ${putRes.status})`, code: 'ERR_UPLOAD_FAILED' });
            } else {
                const targetDir = resolveSafePath(driveRoot, relPath);
                if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

                const partPath = path.join(targetDir, `.upload_${cleanUploadId}.part`);
                if (idx === 0 && fs.existsSync(partPath)) {
                    fs.unlinkSync(partPath);
                }
                fs.appendFileSync(partPath, chunkBuffer);

                const currentSize = fs.statSync(partPath).size;
                if (currentSize > 100 * 1024 * 1024) {
                    try { fs.unlinkSync(partPath); } catch (_) {}
                    return res.status(413).json({ success: false, error: 'Dosya boyutu 100 MB sınırını aşıyor.', code: 'ERR_MAX_SIZE_100MB' });
                }

                if (idx < total - 1) {
                    return res.status(200).json({ success: true, partial: true, chunkIndex: idx });
                }

                const finalPath = path.join(targetDir, cleanFileName);
                if (fs.existsSync(finalPath)) {
                    fs.unlinkSync(finalPath);
                }
                fs.renameSync(partPath, finalPath);
                const stat = fs.statSync(finalPath);
                const itemRelPath = path.relative(driveRoot, finalPath).replace(/\\/g, '/');

                return res.status(200).json({
                    success: true,
                    message: 'Dosya başarıyla yüklendi.',
                    file: {
                        id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                        name: cleanFileName,
                        relativePath: itemRelPath,
                        isFolder: false,
                        extension: ext,
                        size: stat.size,
                        sizeFormatted: formatBytes(stat.size),
                        modifiedAt: stat.mtime.toISOString()
                    }
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 4. UPLOAD: Dosya Yükleme
        // ══════════════════════════════════════════════════════
        if (action === 'upload' && req.method === 'POST') {
            const { fileName, fileData, path: relPath = '' } = req.body || {};

            if (!fileName || !fileData) {
                return res.status(400).json({
                    success: false,
                    error: 'Dosya adı veya içerik eksik.',
                    code: 'ERR_EMPTY_PAYLOAD'
                });
            }

            const ext = path.extname(fileName).toLowerCase();
            if (!ALLOWED_EXTENSIONS.has(ext)) {
                return res.status(400).json({
                    success: false,
                    error: `Bu dosya türü (${ext}) güvenlik nedeniyle desteklenmiyor.`,
                    code: 'ERR_UNSUPPORTED_TYPE'
                });
            }

            const base64Content = fileData.includes('base64,') ? fileData.split('base64,')[1] : fileData;
            const buffer = Buffer.from(base64Content, 'base64');

            if (buffer.length > 100 * 1024 * 1024) {
                return res.status(413).json({
                    success: false,
                    error: 'Dosya boyutu 100 MB sınırını aşıyor.',
                    code: 'ERR_MAX_SIZE_100MB'
                });
            }

            const cleanFileName = sanitizeName(fileName);

            if (useWebDAV) {
                const cleanRel = sanitizeRelativePath(relPath || '');
                const fileTarget = cleanRel ? `Drive/${cleanRel}/${cleanFileName}` : `Drive/${cleanFileName}`;
                const contentType = getMimeType(ext);

                const putRes = await webdavFetch(fileTarget, {
                    method: 'PUT',
                    headers: { 'Content-Type': contentType },
                    body: buffer
                });

                if (putRes.status === 201 || putRes.status === 200 || putRes.status === 204) {
                    const itemRelPath = cleanRel ? `${cleanRel}/${cleanFileName}` : cleanFileName;
                    return res.status(200).json({
                        success: true,
                        message: 'Dosya başarıyla yüklendi.',
                        file: {
                            id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                            name: cleanFileName,
                            relativePath: itemRelPath,
                            isFolder: false,
                            extension: ext,
                            size: buffer.length,
                            sizeFormatted: formatBytes(buffer.length),
                            modifiedAt: new Date().toISOString()
                        }
                    });
                } else {
                    return res.status(500).json({
                        success: false,
                        error: `Dosya WebDAV'a yüklenemedi (HTTP ${putRes.status})`,
                        code: 'ERR_UPLOAD_FAILED'
                    });
                }
            } else {
                const driveRoot = getLocalDriveRoot();
                const targetDir = resolveSafePath(driveRoot, relPath);
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true });
                }

                const targetFilePath = path.join(targetDir, cleanFileName);
                fs.writeFileSync(targetFilePath, buffer);
                const stat = fs.statSync(targetFilePath);

                const itemRelPath = path.relative(driveRoot, targetFilePath).replace(/\\/g, '/');

                return res.status(200).json({
                    success: true,
                    message: 'Dosya başarıyla yüklendi.',
                    file: {
                        id: crypto.createHash('md5').update(itemRelPath).digest('hex'),
                        name: cleanFileName,
                        relativePath: itemRelPath,
                        isFolder: false,
                        extension: ext,
                        size: stat.size,
                        sizeFormatted: formatBytes(stat.size),
                        modifiedAt: stat.mtime.toISOString()
                    }
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 5. MOVE: Dosya veya Klasörü Başka Klasöre Taşıma
        // ══════════════════════════════════════════════════════
        if (action === 'move' && req.method === 'POST') {
            const { sourcePath, targetPath } = req.body || {};

            if (!sourcePath || targetPath === undefined) {
                return res.status(400).json({
                    success: false,
                    error: 'Kaynak ve hedef yol belirtilmelidir.',
                    code: 'ERR_INVALID_MOVE_PARAMS'
                });
            }

            if (useWebDAV) {
                const cleanSource = sanitizeRelativePath(sourcePath || '');
                const cleanTarget = sanitizeRelativePath(targetPath || '');
                if (!cleanSource) {
                    return res.status(400).json({ success: false, error: 'Kaynak yol geçersiz.' });
                }
                const itemName = cleanSource.split('/').pop();
                const destRel = cleanTarget ? `${cleanTarget}/${itemName}` : itemName;
                const encodedDest = destRel.split('/').map(s => encodeURIComponent(s)).join('/');

                const moveRes = await webdavFetch(`Drive/${cleanSource}`, {
                    method: 'MOVE',
                    headers: {
                        'Destination': `${WEBDAV_CONFIG.url}/Drive/${encodedDest}`,
                        'Overwrite': 'F'
                    }
                });

                if (moveRes.status === 201 || moveRes.status === 200 || moveRes.status === 204) {
                    return res.status(200).json({ success: true, message: 'Öğe başarıyla taşındı.' });
                } else if (moveRes.status === 409 || moveRes.status === 412) {
                    return res.status(409).json({
                        success: false,
                        error: 'Hedef klasörde aynı isimde bir öğe zaten var.',
                        code: 'ERR_DEST_EXISTS'
                    });
                } else {
                    return res.status(500).json({
                        success: false,
                        error: `Taşıma hatası (HTTP ${moveRes.status})`
                    });
                }
            } else {
                const driveRoot = getLocalDriveRoot();
                const sourceFullPath = resolveSafePath(driveRoot, sourcePath);
                const targetParentPath = resolveSafePath(driveRoot, targetPath);

                if (!fs.existsSync(sourceFullPath)) {
                    return res.status(404).json({
                        success: false,
                        error: 'Taşınacak öğe bulunamadı.',
                        code: 'ERR_SOURCE_NOT_FOUND'
                    });
                }

                const itemName = path.basename(sourceFullPath);
                const destFullPath = path.join(targetParentPath, itemName);

                if (sourceFullPath === destFullPath) {
                    return res.status(200).json({ success: true, message: 'Öğe zaten bu konumda.' });
                }

                if (fs.existsSync(destFullPath)) {
                    return res.status(409).json({
                        success: false,
                        error: 'Hedef klasörde aynı isimde bir öğe zaten var.',
                        code: 'ERR_DEST_EXISTS'
                    });
                }

                fs.renameSync(sourceFullPath, destFullPath);

                return res.status(200).json({
                    success: true,
                    message: 'Öğe başarıyla taşındı.'
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 6. RENAME: Yeniden Adlandırma
        // ══════════════════════════════════════════════════════
        if (action === 'rename' && req.method === 'POST') {
            const { path: relPath, newName } = req.body || {};
            const cleanNewName = sanitizeName(newName);

            if (!relPath || !cleanNewName) {
                return res.status(400).json({
                    success: false,
                    error: 'Geçerli bir ad girilmelidir.',
                    code: 'ERR_INVALID_NAME'
                });
            }

            if (useWebDAV) {
                const cleanRel = sanitizeRelativePath(relPath || '');
                if (!cleanRel) {
                    return res.status(403).json({ success: false, error: 'Kök dizin yeniden adlandırılamaz.' });
                }
                const parentDir = cleanRel.includes('/') ? cleanRel.slice(0, cleanRel.lastIndexOf('/')) : '';
                const destRel = parentDir ? `${parentDir}/${cleanNewName}` : cleanNewName;
                const encodedDest = destRel.split('/').map(s => encodeURIComponent(s)).join('/');

                const moveRes = await webdavFetch(`Drive/${cleanRel}`, {
                    method: 'MOVE',
                    headers: {
                        'Destination': `${WEBDAV_CONFIG.url}/Drive/${encodedDest}`,
                        'Overwrite': 'F'
                    }
                });

                if (moveRes.status === 201 || moveRes.status === 200 || moveRes.status === 204) {
                    return res.status(200).json({
                        success: true,
                        message: 'Yeniden adlandırma başarılı.',
                        newName: cleanNewName
                    });
                } else {
                    return res.status(500).json({
                        success: false,
                        error: `Yeniden adlandırılamadı (HTTP ${moveRes.status})`
                    });
                }
            } else {
                const driveRoot = getLocalDriveRoot();
                const currentFullPath = resolveSafePath(driveRoot, relPath);
                if (!fs.existsSync(currentFullPath)) {
                    return res.status(404).json({
                        success: false,
                        error: 'Öğe bulunamadı.',
                        code: 'ERR_NOT_FOUND'
                    });
                }

                const parentDir = path.dirname(currentFullPath);
                const newFullPath = path.join(parentDir, cleanNewName);

                if (fs.existsSync(newFullPath)) {
                    return res.status(409).json({
                        success: false,
                        error: 'Bu isimde bir öğe zaten mevcut.',
                        code: 'ERR_NAME_CONFLICT'
                    });
                }

                fs.renameSync(currentFullPath, newFullPath);

                return res.status(200).json({
                    success: true,
                    message: 'Yeniden adlandırma başarılı.',
                    newName: cleanNewName
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 7. DELETE: Dosya veya Klasör Silme
        // ══════════════════════════════════════════════════════
        if (action === 'delete' && req.method === 'POST') {
            const { path: relPath } = req.body || {};

            if (!relPath) {
                return res.status(400).json({
                    success: false,
                    error: 'Silinecek yol belirtilmedi.',
                    code: 'ERR_NO_PATH'
                });
            }

            if (useWebDAV) {
                const cleanRel = sanitizeRelativePath(relPath || '');
                if (!cleanRel) {
                    return res.status(403).json({
                        success: false,
                        error: 'Kök sürücü silinemez.',
                        code: 'ERR_ROOT_PROTECTED'
                    });
                }

                const delRes = await webdavFetch(`Drive/${cleanRel}`, { method: 'DELETE' });
                if (delRes.status === 200 || delRes.status === 204) {
                    return res.status(200).json({ success: true, message: 'Öğe başarıyla silindi.' });
                } else if (delRes.status === 404) {
                    return res.status(404).json({ success: false, error: 'Öğe bulunamadı.', code: 'ERR_NOT_FOUND' });
                } else {
                    return res.status(500).json({ success: false, error: `Silme işlemi başarısız (HTTP ${delRes.status})` });
                }
            } else {
                const driveRoot = getLocalDriveRoot();
                const targetFullPath = resolveSafePath(driveRoot, relPath);

                if (targetFullPath === path.resolve(driveRoot)) {
                    return res.status(403).json({
                        success: false,
                        error: 'Kök sürücü silinemez.',
                        code: 'ERR_ROOT_PROTECTED'
                    });
                }

                if (!fs.existsSync(targetFullPath)) {
                    return res.status(404).json({
                        success: false,
                        error: 'Silinecek öğe diskte bulunamadı.',
                        code: 'ERR_NOT_FOUND'
                    });
                }

                const stat = fs.statSync(targetFullPath);
                if (stat.isDirectory()) {
                    fs.rmSync(targetFullPath, { recursive: true, force: true });
                } else {
                    fs.unlinkSync(targetFullPath);
                }

                return res.status(200).json({
                    success: true,
                    message: 'Öğe başarıyla silindi.'
                });
            }
        }

        // ══════════════════════════════════════════════════════
        // 8. VIEW & DOWNLOAD: Dosya İndirme veya Önizleme
        // ══════════════════════════════════════════════════════
        if (action === 'view' || action === 'download') {
            const relPath = sanitizeRelativePath(req.query.path || '');
            if (!relPath) {
                return res.status(400).json({ success: false, error: 'Dosya yolu eksik.' });
            }

            if (useWebDAV) {
                const getRes = await webdavFetch(`Drive/${relPath}`, { method: 'GET' });
                if (!getRes.ok) {
                    return res.status(getRes.status).json({ success: false, error: 'Dosya WebDAV üzerinden alınamadı.' });
                }

                const ext = path.extname(relPath).toLowerCase();
                const contentType = getRes.headers.get('content-type') || getMimeType(ext);
                const contentLength = getRes.headers.get('content-length');
                const fileName = path.basename(relPath);

                res.setHeader('Content-Type', contentType);
                if (contentLength) res.setHeader('Content-Length', contentLength);
                res.setHeader('Cache-Control', 'private, max-age=3600');

                if (action === 'download') {
                    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
                } else {
                    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                }

                if (getRes.body && typeof Readable.fromWeb === 'function') {
                    Readable.fromWeb(getRes.body).pipe(res);
                    return;
                }
                const arrayBuffer = await getRes.arrayBuffer();
                const buffer = Buffer.from(arrayBuffer);
                if (typeof res.send === 'function') {
                    return res.send(buffer);
                }
                return res.end(buffer);
            } else {
                const filePath = resolveSafePath(driveRoot, relPath);
                if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
                    return res.status(404).json({ success: false, error: 'Dosya bulunamadı.' });
                }

                const stat = fs.statSync(filePath);
                const ext = path.extname(filePath).toLowerCase();
                const contentType = getMimeType(ext);

                res.setHeader('Content-Type', contentType);
                res.setHeader('Content-Length', stat.size);
                res.setHeader('Cache-Control', 'private, max-age=3600');

                const fileName = path.basename(filePath);
                if (action === 'download') {
                    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
                } else {
                    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                }

                fs.createReadStream(filePath).pipe(res);
                return;
            }
        }

        // ══════════════════════════════════════════════════════
        // 9. SYNC_STATUS: manifest.json Analizi (0 Firebase Read)
        // ══════════════════════════════════════════════════════
        if (action === 'sync_status') {
            let manifest = null;
            let manifestPath = null;

            if (useWebDAV) {
                try {
                    const mRes = await webdavFetch('Backup/latest/manifest.json', { method: 'GET' });
                    if (mRes.ok) {
                        manifest = await mRes.json();
                        manifestPath = 'https://inaner.keenetic.pro/webdav/Backup/latest/manifest.json';
                    }
                } catch (_) {}
            } else {
                const candidateManifests = [
                    '\\\\192.168.1.1\\INANER_DRIVE\\Backup\\latest\\manifest.json',
                    'D:\\Backup\\latest\\manifest.json',
                    'Z:\\Backup\\latest\\manifest.json',
                    'D:\\Inaner_Backups\\latest\\manifest.json',
                    path.resolve(process.cwd(), 'backups', 'latest', 'manifest.json')
                ];

                for (const mPath of candidateManifests) {
                    try {
                        if (fs.existsSync(mPath)) {
                            manifest = JSON.parse(fs.readFileSync(mPath, 'utf-8'));
                            manifestPath = mPath;
                            break;
                        }
                    } catch (_) {}
                }
            }

            const rawCollections = manifest?.stats?.collections || {};
            const parsedCollections = {};

            Object.entries(rawCollections).forEach(([key, val]) => {
                let count = 0;
                if (typeof val === 'number') {
                    count = val;
                } else if (typeof val === 'string') {
                    const match = val.match(/^(\d+)/);
                    count = match ? parseInt(match[1], 10) : 0;
                }
                parsedCollections[key] = count;
            });

            // Şirket bazlı kayıt dağılımı (Yeni manifestlerde doğrudan bulunur; eski manifestlerde yerel all_collections.json'dan türetilir)
            let byCompany = manifest?.stats?.byCompany || null;
            if (!byCompany && !useWebDAV && manifestPath) {
                try {
                    const allColPath = path.join(path.dirname(manifestPath), 'all_collections.json');
                    if (fs.existsSync(allColPath)) {
                        const allCol = JSON.parse(fs.readFileSync(allColPath, 'utf-8'));
                        byCompany = {};
                        for (const [colKey, arr] of Object.entries(allCol)) {
                            if (!Array.isArray(arr)) continue;
                            for (const rec of arr) {
                                if (rec && rec.deleted) continue;
                                const cId = rec?.companyId || (colKey === 'daily_routes' || colKey === 'live_positions' || colKey === 'truck_routes' ? 'inaner_logistics' : null);
                                if (cId) {
                                    if (!byCompany[cId]) byCompany[cId] = {};
                                    byCompany[cId][colKey] = (byCompany[cId][colKey] || 0) + 1;
                                }
                            }
                        }
                    }
                } catch (_) {}
            }

            const realMediaCount = manifest?.stats?.mediaTotal
                ?? (((Number(manifest?.stats?.mediaDownloaded) || 0) + (Number(manifest?.stats?.mediaSkipped) || 0)) || 0);
            const realRoutesMB = manifest?.stats?.dailyRoutesSizeMB || '0.0';
            const realPdfCount = manifest?.stats?.pdfCount ?? 0;

            return res.status(200).json({
                success: true,
                manifestFound: !!manifest,
                manifestPath: useWebDAV ? 'Keenetic Bulut (Backup/latest/manifest.json)' : manifestPath,
                timestamp: manifest?.timestamp || null,
                durationSeconds: manifest?.durationSeconds || null,
                totalRecords: manifest?.stats?.totalRecords || 0,
                backupCollections: parsedCollections,
                byCompany,
                mediaFilesCount: realMediaCount,
                dailyRoutesSizeMB: String(realRoutesMB),
                pdfCount: realPdfCount,
                driveLetter: useWebDAV ? 'Keenetic Bulut' : (fs.existsSync('\\\\192.168.1.1\\INANER_DRIVE\\Backup') ? 'Keenetic USB' : (fs.existsSync('D:\\Backup') ? 'D:' : 'Yerel')),
                isWebDav: useWebDAV
            });
        }

        // ══════════════════════════════════════════════════════
        // 10. TRIGGER_SYNC: Manuel Senkronizasyonu Başlat
        // ══════════════════════════════════════════════════════
        if (action === 'trigger_sync' && req.method === 'POST') {
            if (process.env.VERCEL) {
                return res.status(400).json({
                    success: false,
                    error: 'Tam sistem yedeklemesi güvenlik ve disk erişimi gereği yerel ana bilgisayardan (veya her gece 02:00 zamanlayıcısıyla) yürütülür.'
                });
            }
            try {
                const projectRoot = process.cwd();
                const scriptPath = path.join(projectRoot, 'scripts', 'sync-engine.mjs');

                // Dinamik ve erişilebilir hedef yedek dizini belirle
                let targetBackupDest = '\\\\192.168.1.1\\INANER_DRIVE\\Backup';
                try {
                    if (!fs.existsSync('\\\\192.168.1.1\\INANER_DRIVE')) {
                        const directDrives = ['D:\\Backup', 'Z:\\Backup'];
                        const foundDirect = directDrives.find(d => {
                            try { return fs.existsSync(d) || fs.existsSync(path.dirname(d)); } catch (_) { return false; }
                        });
                        targetBackupDest = foundDirect || path.resolve(projectRoot, 'backups');
                    }
                } catch (_) {
                    targetBackupDest = path.resolve(projectRoot, 'backups');
                }

                const { stdout } = await execPromise(`node "${scriptPath}" --dest="${targetBackupDest}"`, {
                    cwd: projectRoot,
                    timeout: 300000
                });

                return res.status(200).json({
                    success: true,
                    message: 'Yedekleme başarıyla tamamlandı.',
                    output: stdout.slice(-400)
                });
            } catch (err) {
                return res.status(500).json({
                    success: false,
                    error: `Yedekleme hatası: ${err.message}`
                });
            }
        }

        return res.status(400).json({ success: false, error: `Bilinmeyen işlem: ${action}` });

    } catch (err) {
        console.error('İnaner Drive API Hatası:', err);
        return res.status(500).json({ success: false, error: err.message || 'Sunucu hatası oluştu.' });
    }
}
