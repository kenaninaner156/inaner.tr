/* global process */
// Tracksolid Pro (Jimi JC182) geçmiş kayıtlarından yalnızca sesi çeker.
// Ölçüm sonucu: cihaz aynı anda tek geçmiş oturumu sürdürür (yeni oturum eskisini keser) ve
// akışı gerçek zamanlı (1x) verir; hızlı ileri sarma parametreleri etkisizdir.
// Bu yüzden varsayılan paralellik 1'dir. 1'den büyük değerler parçaları eksik bırakır.
//
// Kullanım:
//   node scripts/fetch-camera-audio.mjs --date=2026-11-06 --from=08:00 --out=C:\Users\kenan\Documents\Kenan\kamera_ses
//
// Kimlik bilgileri .env dosyasından okunur: TRACKSOLID_USER_ID, TRACKSOLID_USER_PWD_MD5 (veya TRACKSOLID_USER_PWD), TRACKSOLID_IMEI

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const API = 'https://eu.tracksolidpro.com';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnv() {
  const env = { ...process.env };
  const file = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  })
);

const env = loadEnv();
const ACCOUNT = env.TRACKSOLID_USER_ID;
const PWD_MD5 =
  env.TRACKSOLID_USER_PWD_MD5 ||
  (env.TRACKSOLID_USER_PWD ? crypto.createHash('md5').update(env.TRACKSOLID_USER_PWD).digest('hex') : null);
const IMEI = args.imei || env.TRACKSOLID_IMEI;
const DATE = args.date || new Date().toISOString().slice(0, 10);
const FROM = (args.from || '00:00').padEnd(5, '0');
const TO = args.to || '23:59';
const CONC = Math.max(1, Number(args.conc || 1));
const OUT = path.resolve(args.out || path.join(__dirname, '..', '..', 'kamera_ses'), DATE);
const IDLE_MS = 25000;
const MAX_ATTEMPTS = 3;

if (!ACCOUNT || !PWD_MD5 || !IMEI) {
  console.error('Eksik ayar: TRACKSOLID_USER_ID, TRACKSOLID_USER_PWD(_MD5), TRACKSOLID_IMEI (.env)');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login() {
  const res = await fetch(`${API}/v3/new/homepage/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCOUNT, password: PWD_MD5, language: 'tr', validCode: '', nodeId: '' }),
  });
  const data = await res.json();
  if (!data?.data?.token) throw new Error(data?.msg || 'Giriş başarısız');
  return data.data.token;
}

async function listSegments(token) {
  const instructionId = 'ins_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const headers = { 'Content-Type': 'application/json', Authorization: token };
  await fetch(`${API}/v3/new/newVideo/historyVideo/getHistoryVideoListToSendIns`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      channel: 1, dateTime: DATE, imei: IMEI, platform: 'web',
      alarmFlag: 0, resourceType: 0, codeType: 0, storageType: 0, instructionId,
    }),
  });
  for (let i = 0; i < 15; i++) {
    await sleep(1500);
    const r = await fetch(`${API}/v3/new/newVideo/historyVideo/getHistoryVideoListRoundRobin/${instructionId}`, {
      headers: { Authorization: token },
    });
    const j = await r.json();
    if (j?.code === 10000 && Array.isArray(j.data)) return j.data;
  }
  throw new Error('Kayıt listesi cihazdan alınamadı');
}

async function getStreamUrl(token, beginTime, endTime) {
  const r = await fetch(`${API}/v3/new/newVideo/historyVideo/getPullStreamUrl`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({
      channel: 1, imei: IMEI, resourceType: 1, codeType: 2, storageType: 0,
      playMethod: 0, forwardRewind: 0,
      instructionId: 'ins_' + Math.random().toString(36).slice(2) + Date.now(),
      platform: 'web', beginTime, endTime,
    }),
  });
  const j = await r.json();
  return j?.data?.historyVideoStreamUrl || null;
}

// FLV içinden AAC paketlerini ayıklar, ADTS başlığı ekler.
function createDemuxer() {
  let buf = Buffer.alloc(0);
  let headerSkipped = false;
  const cfg = { profile: 1, freq: 11, ch: 1 };
  const frames = [];
  let frameCount = 0;

  const adts = (len) => {
    const fl = 7 + len;
    const h = Buffer.alloc(7);
    h[0] = 0xff;
    h[1] = 0xf1;
    h[2] = ((cfg.profile & 3) << 6) | ((cfg.freq & 15) << 2) | ((cfg.ch >> 2) & 1);
    h[3] = ((cfg.ch & 3) << 6) | ((fl >> 11) & 3);
    h[4] = (fl >> 3) & 0xff;
    h[5] = ((fl & 7) << 5) | 0x1f;
    h[6] = 0xfc;
    return h;
  };

  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      if (!headerSkipped) {
        if (buf.length < 13) return;
        buf = buf.subarray(13);
        headerSkipped = true;
      }
      let off = 0;
      while (off + 11 <= buf.length) {
        const type = buf[off];
        const size = (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
        const total = 11 + size + 4;
        if (off + total > buf.length) break;
        if (type === 8 && size > 2 && ((buf[off + 11] >> 4) & 0xf) === 10) {
          const pktType = buf[off + 12];
          const payload = buf.subarray(off + 13, off + 11 + size);
          if (pktType === 0 && payload.length >= 2) {
            cfg.profile = ((payload[0] >> 3) & 0x1f) - 1;
            cfg.freq = ((payload[0] & 7) << 1) | ((payload[1] >> 7) & 1);
            cfg.ch = (payload[1] >> 3) & 0xf;
          } else if (pktType === 1) {
            frames.push(adts(payload.length), Buffer.from(payload));
            frameCount++;
          }
        }
        off += total;
      }
      if (off > 0) buf = buf.subarray(off);
    },
    result() {
      const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
      const rate = rates[cfg.freq] || 8000;
      return { data: Buffer.concat(frames), seconds: (frameCount * 1024) / rate, frameCount };
    },
  };
}

async function pullAudio(url) {
  const ac = new AbortController();
  let idle;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ac.abort(), IDLE_MS);
  };
  const dm = createDemuxer();
  let bytes = 0;
  let error = null;
  arm();
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      bytes += value.length;
      dm.push(value);
    }
  } catch (e) {
    error = e;
  }
  clearTimeout(idle);
  return { ...dm.result(), bytes, error };
}

const segSeconds = (s) => (new Date(s.endTime.replace(' ', 'T')) - new Date(s.beginTime.replace(' ', 'T'))) / 1000;
const tag = (s) => s.beginTime.slice(11, 19).replace(/:/g, '');

async function fetchSegment(token, seg) {
  const file = path.join(OUT, `seg_${tag(seg)}.aac`);
  // Aralığın başlangıcından önceye taşan parçada yalnızca istenen kısmı iste
  const begin = seg.beginTime < `${DATE} ${FROM}:00` ? `${DATE} ${FROM}:00` : seg.beginTime;
  const want = (new Date(seg.endTime.replace(' ', 'T')) - new Date(begin.replace(' ', 'T'))) / 1000;
  let best = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const url = await getStreamUrl(token, begin, seg.endTime);
    if (!url) {
      await sleep(2000);
      continue;
    }
    const r = await pullAudio(url);
    if (!best || r.seconds > best.seconds) best = r;
    if (best.seconds >= want * 0.9) break;
    await sleep(1500);
  }
  if (best && best.data.length) fs.writeFileSync(file, best.data);
  return { seg, file, seconds: best?.seconds || 0, want, bytes: best?.bytes || 0 };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const token = await login();
  const all = await listSegments(token);
  const lo = `${DATE} ${FROM}:00`;
  const hi = `${DATE} ${TO}:59`;
  const segs = all
    .filter((s) => s.endTime > lo && s.beginTime < hi)
    .sort((a, b) => a.beginTime.localeCompare(b.beginTime));
  const totalSec = segs.reduce((a, s) => a + segSeconds(s), 0);
  console.log(`${segs.length} segment, ${(totalSec / 60).toFixed(0)} dk kayıt, ${CONC} paralel akış`);
  console.log(`Çıktı: ${OUT}`);

  const t0 = Date.now();
  const results = new Array(segs.length);
  let next = 0;
  let done = 0;
  let totalBytes = 0;

  const worker = async () => {
    while (next < segs.length) {
      const i = next++;
      try {
        results[i] = await fetchSegment(token, segs[i]);
      } catch (e) {
        results[i] = { seg: segs[i], seconds: 0, want: segSeconds(segs[i]), bytes: 0, error: e.message };
      }
      done++;
      totalBytes += results[i].bytes;
      const sec = (Date.now() - t0) / 1000;
      console.log(
        `[${done}/${segs.length}] ${segs[i].beginTime.slice(11, 19)} ses=${results[i].seconds.toFixed(0)}/${results[i].want.toFixed(0)}sn ` +
          `| geçen ${sec.toFixed(0)}sn | ${(totalBytes / 1048576 / sec).toFixed(2)} MB/sn`
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, segs.length) }, worker));

  // Zaman sırasına göre tek dosyada birleştir (ADTS kareleri doğrudan eklenebilir)
  const parts = results.filter((r) => r && r.seconds > 0 && fs.existsSync(r.file));
  if (parts.length) {
    const first = tag(parts[0].seg).slice(0, 4);
    const last = parts[parts.length - 1].seg.endTime.slice(11, 16).replace(':', '');
    const merged = path.join(OUT, `ses_${DATE}_${first}-${last}.aac`);
    fs.writeFileSync(merged, Buffer.concat(parts.map((r) => fs.readFileSync(r.file))));
    const mb = fs.statSync(merged).size / 1048576;
    console.log(`\nBirleşik dosya: ${merged} (${mb.toFixed(1)} MB)`);
  }
  const weak = results.filter((r) => !r || r.seconds < r.want * 0.9);
  if (weak.length) {
    console.log(`Eksik/kısa segment: ${weak.map((r) => r.seg.beginTime.slice(11, 19)).join(', ')}`);
  }
  console.log(`Toplam süre: ${((Date.now() - t0) / 1000 / 60).toFixed(1)} dk`);
}

main().catch((e) => {
  console.error('Hata:', e.message);
  process.exit(1);
});
