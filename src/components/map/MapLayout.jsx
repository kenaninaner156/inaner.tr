import React, { useState, useEffect, useMemo, useRef, useContext, useCallback } from 'react';
import { MapContainer, TileLayer, Polygon, useMap, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { collection, onSnapshot, query, orderBy, where, doc, getDoc } from 'firebase/firestore';
import { db } from '../../services/firebaseConfig';
import { MapPin, History, Bookmark, Layers, Settings, Menu, CloudRain } from 'lucide-react';
import { motion } from 'framer-motion'; // eslint-disable-line no-unused-vars
import L from 'leaflet';

import { useTruck } from '../../context/TruckContext';
import { useCompany } from '../../context/CompanyContext';
import { DataContext } from '../../context/DataContext';
import { groupIntoSessions, getPointTime, haversineKm } from '../../utils/mapUtils';
import { fetchCameraTelemetry } from '../../services/cameraService';
import { authFetch } from '../../utils/authFetch';

import LiveTracking from './LiveTracking';
import RouteHistory from './RouteHistory';
import SavedRoutes from './SavedRoutes';
import MapSettingsModal from './MapSettingsModal';
import { InteractiveGeofenceMapLayer, InteractiveGeofencePanel } from './InteractiveGeofence';

// ── Canlı Yağış Radarı Hook ──
function useRainViewerRadar() {
  const [radarPath, setRadarPath] = useState(null);

  useEffect(() => {
    let isMounted = true;
    const fetchRadar = async () => {
      try {
        const res = await fetch('https://api.rainviewer.com/public/weather-maps.json');
        if (!res.ok) return;
        const data = await res.json();
        const past = data?.radar?.past;
        if (past && past.length > 0 && isMounted) {
          setRadarPath(past[past.length - 1].path);
        }
      } catch (err) {
        console.warn('Yağış radarı yüklenemedi:', err);
      }
    };

    fetchRadar();
    const interval = setInterval(fetchRadar, 5 * 60 * 1000);
    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, []);

  return radarPath;
}

// Map ref setter - MapContainer içinde çalışır
function MapRefSetter({ mapRef }) {
  const map = useMap();
  useEffect(() => { 
    mapRef.current = map; 
    // Harita ilk yüklendiğinde ve container scale animasyonu bittiğinde boyutu düzgün hesaplasın
    const timer = setTimeout(() => {
      map.invalidateSize({ animate: true });
    }, 1000);
    return () => clearTimeout(timer);
  }, [map, mapRef]);
  return null;
}

function MapClickHandler({ pickingLocation, onLocationPicked }) {
  useMapEvents({
    click(e) {
      if (pickingLocation) {
        onLocationPicked(e.latlng);
      }
    }
  });
  return null;
}

// Sekme geçişlerinde ve ilk veri yüklenişinde haritayı pürüzsüzce odaklayan bileşen
function MapCameraSync({ activeTab, sessionsByDriver }) {
  const map = useMap();
  const prevTabRef = useRef(activeTab);
  const didInitialFocusRef = useRef(false);

  useEffect(() => {
    // Sadece sekme değiştiğinde veya sayfa ilk açılışında tek sefer çalışır
    const isTabChange = prevTabRef.current !== activeTab;
    if (!isTabChange && didInitialFocusRef.current) return;

    // Canlı takip açıkken kamera kontrolünü LiveTracking bileşeni üstlenir
    if (activeTab === 'live') {
      if (didInitialFocusRef.current) return;
      const activeLocations = Object.entries(sessionsByDriver || {})
        .filter(([, sessions]) => sessions && sessions.length > 0)
        .map(([, sessions]) => {
          const lp = sessions[sessions.length - 1];
          const lastPoint = lp[lp.length - 1];
          return lastPoint ? [lastPoint.lat, lastPoint.lon] : null;
        }).filter(p => p && !isNaN(p[0]) && !isNaN(p[1]));

      if (activeLocations.length > 0) {
        didInitialFocusRef.current = true;
        if (activeLocations.length === 1) {
          map.setView(activeLocations[0], 14, { animate: true, duration: 0.8 });
        } else {
          map.fitBounds(L.latLngBounds(activeLocations), { padding: [100, 100], maxZoom: 13, animate: true, duration: 0.8 });
        }
      }
    }
    prevTabRef.current = activeTab;
  }, [activeTab, sessionsByDriver, map]);

  return null;
}

const getTurkeyTodayStr = () => {
  const now = new Date();
  const trTime = new Date(now.getTime() + (3 * 60 * 60 * 1000));
  return trTime.toISOString().slice(0, 10);
};

let globalLocations = [];
const globalListeners = new Set();
let globalLoading = true;
let lastCompanyId = null;
let cleanupTimeout = null;

let edgePollerInterval = null;
let latestCameraHw = null;
let lastCameraHwFetchAt = 0;
let cameraHwFetching = false;
let cameraLiveTrail = []; // Göksel için yalnızca JC182 GPS noktalarından oluşan ileri yönlü saf iz
let lastAppendedCamGpsTime = '';
let isCameraTrailSeeded = false;

const seedCameraTrailFromTrackHistory = async () => {
  if (isCameraTrailSeeded) return;
  isCameraTrailSeeded = true;
  try {
    const todayStr = getTurkeyTodayStr();
    const res = await authFetch(`/api/camera-stream?action=track_history&driverId=Göksel&date=${todayStr}&_t=${Date.now()}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data?.success && Array.isArray(data.points) && data.points.length > 0) {
      const sorted = [...data.points].sort((a, b) => getPointTime(a) - getPointTime(b));
      cameraLiveTrail = sorted.slice(-1000);
      if (sorted.length > 0) {
        const last = sorted[sorted.length - 1];
        lastAppendedCamGpsTime = String(last.timestamp || '');
      }
    }
  } catch (_) {
    // sessiz geç
  }
};

// Telefon (Traccar) noktaları küsuratlı rakım (ör. 1142.4888) ve >7 ondalık basamak üretir; JC182 altitude=0 gönderir
const isPhoneGpsTrailPoint = (pt) => {
  if (!pt) return true;
  const alt = Number(pt.altitude || 0);
  if (alt !== 0) return true;
  const latDec = String(pt.lat ?? '').split('.')[1] || '';
  const lonDec = String(pt.lon ?? '').split('.')[1] || '';
  return latDec.length > 7 || lonDec.length > 7;
};

const refreshCameraHardwareGps = async () => {
  if (cameraHwFetching) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  cameraHwFetching = true;
  lastCameraHwFetchAt = Date.now();
  try {
    const hw = await fetchCameraTelemetry('Göksel', true);
    if (hw && Number.isFinite(Number(hw.lat)) && Number.isFinite(Number(hw.lon))) {
      const nextLat = Number(hw.lat);
      const nextLon = Number(hw.lon);
      const gpsKey = String(hw.gpsTime || hw.gpsTimeIso || '');

      // Sadece yeni uydu zaman damgası geldiğinde (veya ilk noktada) saf kamera izine ekle — asla geri sıçrama yapmaz
      if (gpsKey && gpsKey !== lastAppendedCamGpsTime) {
        const prevPt = cameraLiveTrail[cameraLiveTrail.length - 1];
        const fixMs = hw.gpsTimeIso ? new Date(hw.gpsTimeIso).getTime() : Date.now();
        const prevMs = prevPt ? getPointTime(prevPt) : 0;

        if (!prevPt || fixMs >= prevMs) {
          const jumpKm = prevPt ? haversineKm(prevPt.lat, prevPt.lon, nextLat, nextLon) : 999;
          if (prevPt && jumpKm > 5.0) {
            cameraLiveTrail = [];
          }
          if (!prevPt || jumpKm >= 0.004) {
            cameraLiveTrail.push({
              lat: nextLat,
              lon: nextLon,
              speed: (Number(hw.speed) || 0) / 1.852,
              altitude: 0,
              heading: Number(hw.heading) || 0,
              acc: hw.acc ?? null,
              timestamp: new Date(Number.isFinite(fixMs) ? fixMs : Date.now()).toISOString(),
            });
            if (cameraLiveTrail.length > 1000) {
              cameraLiveTrail = cameraLiveTrail.slice(-1000);
            }
          }
          lastAppendedCamGpsTime = gpsKey;
        }
      }
      latestCameraHw = hw;
    }
  } catch {
    // sessiz geç
  } finally {
    cameraHwFetching = false;
  }
};

const pollEdgeLive = async (companyId) => {
  if (typeof document !== 'undefined' && document.hidden) return;
  try {
    const nowMs = Date.now();
    if (!isCameraTrailSeeded) {
      void seedCameraTrailFromTrackHistory();
    }

    if (!latestCameraHw && !cameraHwFetching) {
      await refreshCameraHardwareGps();
    } else if (nowMs - lastCameraHwFetchAt >= 3500 && !cameraHwFetching) {
      refreshCameraHardwareGps();
    }

    const res = await authFetch(`https://inaner.tr/api/save-location?action=get_live&_t=${nowMs}`, {
      cache: 'no-store'
    });
    const data = res.ok ? await res.json() : { success: true, vehicles: [] };
    const rawVehicles = Array.isArray(data?.vehicles) ? [...data.vehicles] : [];

    // Göksel için yalnızca JC182 kamera donanımı GPS + Kontak (ACC) otoritesidir (telefon noktaları tamamen dışlanır)
    if (latestCameraHw && Number.isFinite(Number(latestCameraHw.lat)) && Number.isFinite(Number(latestCameraHw.lon))) {
      const hwLat = Number(latestCameraHw.lat);
      const hwLon = Number(latestCameraHw.lon);
      const hwSpeedKnots = (Number(latestCameraHw.speed) || 0) / 1.852;
      const hwFixIso = latestCameraHw.timestampIso || latestCameraHw.gpsTimeIso;
      const hwFixMs = hwFixIso ? new Date(hwFixIso).getTime() : nowMs;
      const hwTs = new Date(Number.isFinite(hwFixMs) ? hwFixMs : nowMs).toISOString();
      const hwStatus = latestCameraHw.hwStatus || latestCameraHw.status || '';
      const isMovingHw = Boolean(latestCameraHw.isMoving || hwStatus === 'MOVE' || Number(latestCameraHw.speed) >= 2);

      const gokselIdx = rawVehicles.findIndex((v) => {
        const vid = String(v.deviceId || v.driverId || v.id || '').trim();
        return vid === 'Göksel' || vid === 'Goksel' || vid === '869058070168628';
      });

      // Aktif kamera noktasından daha ileride/sonra tarihli hiçbir iz noktası bırakma
      const cleanTrail = cameraLiveTrail.filter(
        (pt) =>
          getPointTime(pt) < hwFixMs - 200 &&
          haversineKm(Number(pt.lat), Number(pt.lon), hwLat, hwLon) >= 0.003
      );

      if (gokselIdx >= 0) {
        const curVeh = rawVehicles[gokselIdx];
        rawVehicles[gokselIdx] = {
          ...curVeh,
          id: 'Göksel',
          deviceId: 'Göksel',
          driverId: 'Göksel',
          lat: hwLat,
          lon: hwLon,
          speed: hwSpeedKnots,
          altitude: 0,
          heading: Number(latestCameraHw.heading) || 0,
          acc: latestCameraHw.acc,
          hwStatus,
          isMovingHw,
          isIdling: Boolean(latestCameraHw.isIdling),
          stationaryMinutes: latestCameraHw.stationaryMinutes ?? null,
          timestamp: hwTs,
          updatedAt: hwTs,
          recentTrail: cleanTrail,
        };
      } else {
        rawVehicles.push({
          id: 'Göksel',
          deviceId: 'Göksel',
          driverId: 'Göksel',
          companyId: null,
          lat: hwLat,
          lon: hwLon,
          speed: hwSpeedKnots,
          altitude: 0,
          heading: Number(latestCameraHw.heading) || 0,
          acc: latestCameraHw.acc,
          hwStatus,
          isMovingHw,
          isIdling: Boolean(latestCameraHw.isIdling),
          stationaryMinutes: latestCameraHw.stationaryMinutes ?? null,
          timestamp: hwTs,
          updatedAt: hwTs,
          dailyKm: 0,
          recentTrail: [],
        });
      }
    }

    if (rawVehicles.length > 0) {
      const filtered = companyId
        ? rawVehicles.filter(d => !d.companyId || d.companyId === companyId)
        : rawVehicles;

      const unrolledLocations = [];
      filtered.forEach(veh => {
        const dId = veh.deviceId || veh.driverId || veh.id;
        // 1. Son viraj noktaları (recentTrail)
        if (Array.isArray(veh.recentTrail) && veh.recentTrail.length > 0) {
          veh.recentTrail.forEach(pt => {
            unrolledLocations.push({
              driverId: dId,
              deviceId: dId,
              companyId: veh.companyId || companyId,
              lat: pt.lat,
              lon: pt.lon,
              speed: pt.speed || 0,
              altitude: pt.altitude || 0,
              heading: pt.heading || veh.heading || 0,
              acc: pt.acc ?? null,
              timestamp: pt.timestamp,
              createdAt: pt.timestamp,
              ignition: pt.acc !== undefined && pt.acc !== null ? Boolean(pt.acc) : (pt.speed || 0) > 2
            });
          });
        }
        // 2. Anlık en son nokta
        if (veh.lat && veh.lon) {
          unrolledLocations.push({
            driverId: dId,
            deviceId: dId,
            companyId: veh.companyId || companyId,
            lat: veh.lat,
            lon: veh.lon,
            speed: veh.speed || 0,
            altitude: veh.altitude || 0,
            heading: veh.heading || 0,
            acc: veh.acc ?? null,
            hwStatus: veh.hwStatus || '',
            isMovingHw: Boolean(veh.isMovingHw),
            isIdling: Boolean(veh.isIdling),
            stationaryMinutes: veh.stationaryMinutes ?? null,
            timestamp: veh.updatedAt || veh.timestamp || new Date().toISOString(),
            createdAt: veh.updatedAt || veh.timestamp || new Date().toISOString(),
            ignition: veh.acc !== undefined && veh.acc !== null ? Boolean(veh.acc) : (veh.speed || 0) > 2,
            dailyKm: typeof veh.dailyKm === 'number' ? veh.dailyKm : undefined
          });
        }
      });

      if (unrolledLocations.length > 0) {
        globalLocations = unrolledLocations;
        globalLoading = false;
        try {
          localStorage.setItem('cached_live_locations', JSON.stringify(unrolledLocations));
        } catch (_) {}
        globalListeners.forEach(l => l.onUpdate(unrolledLocations, false));
      }
    }
  } catch (_) {
    // Ağ kopması durumunda sessiz kal
  }
};

const subscribeToLiveLocations = (companyId, onUpdate, onError) => {
  if (cleanupTimeout) {
    clearTimeout(cleanupTimeout);
    cleanupTimeout = null;
  }

  // 1. Çevrimdışı / USB Disk Modu Desteği (window.__INANER_OFFLINE_DB__)
  if (typeof window !== 'undefined' && (window.__INANER_OFFLINE_DB__ || window.location.protocol === 'file:' || window.location.port === '3456')) {
    const offDb = window.__INANER_OFFLINE_DB__ || {};
    const allVehicles = offDb.live_positions || [];
    const todayStr = getTurkeyTodayStr();
    const dailyRoutes = offDb.daily_routes || [];

    const filtered = companyId
      ? allVehicles.filter(d => !d.companyId || d.companyId === companyId)
      : allVehicles;

    const unrolledLocations = [];
    filtered.forEach((veh) => {
      const dId = veh.deviceId || veh.driverId || veh.id;
      const routeDoc = dailyRoutes.find(r => r.id === `${dId}_${todayStr}`) || dailyRoutes.find(r => r.id && r.id.startsWith(dId));
      const points = routeDoc?.points;

      if (Array.isArray(points) && points.length > 0) {
        points.forEach(pt => {
          unrolledLocations.push({
            driverId: dId,
            deviceId: dId,
            companyId: veh.companyId || companyId,
            lat: pt.lat,
            lon: pt.lon,
            speed: pt.speed || 0,
            timestamp: pt.timestamp || pt.time || veh.updatedAt || veh.timestamp,
            createdAt: pt.timestamp || pt.time || veh.updatedAt || veh.timestamp,
            ignition: pt.ignition !== undefined ? pt.ignition : (veh.ignition || false)
          });
        });
      } else if (veh.lat && veh.lon) {
        unrolledLocations.push({
          driverId: dId,
          deviceId: dId,
          companyId: veh.companyId || companyId,
          lat: veh.lat,
          lon: veh.lon,
          speed: veh.speed || 0,
          timestamp: veh.updatedAt || veh.timestamp || Date.now(),
          createdAt: veh.updatedAt || veh.timestamp || Date.now(),
          ignition: veh.ignition || false
        });
      }
    });

    globalLocations = unrolledLocations;
    globalLoading = false;
    onUpdate(unrolledLocations, false);
    return () => {};
  }

  // 2. Canlı Mod: Tamamen Cloudflare Edge (Sıfır Firestore Kotası)
  if (lastCompanyId !== companyId) {
    if (edgePollerInterval) {
      clearInterval(edgePollerInterval);
      edgePollerInterval = null;
    }
    globalLocations = [];
    globalLoading = true;
    lastCompanyId = companyId;
  }

  const listener = { onUpdate, onError };
  globalListeners.add(listener);

  // Önbellekteki verileri anında gönder (yükleme gecikmesini sıfırlar)
  if (globalLocations.length > 0) {
    onUpdate(globalLocations, false);
  } else {
    try {
      const cached = localStorage.getItem('cached_live_locations');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          onUpdate(parsed, false);
        }
      }
    } catch (_) {}
  }

  // Cloudflare Edge Canlı Akışını Başlat (Sıfır Firestore Kotası, 3.5 saniyede bir optimize edilmiş akış)
  if (!edgePollerInterval) {
    pollEdgeLive(companyId);
    edgePollerInterval = setInterval(() => pollEdgeLive(companyId), 3500);
  }

  // Sekme arka plana geçtiğinde gereksiz yoklamaları durdurarak kotaları koru
  const handleVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      if (edgePollerInterval) {
        clearInterval(edgePollerInterval);
        edgePollerInterval = null;
      }
    } else {
      if (!edgePollerInterval && globalListeners.size > 0) {
        pollEdgeLive(companyId);
        edgePollerInterval = setInterval(() => pollEdgeLive(companyId), 3500);
      }
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return () => {
    globalListeners.delete(listener);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    // Haritadan tamamen çıkıldığında kota tasarrufu için 3 dakikalık bekleme süresi
    if (globalListeners.size === 0) {
      cleanupTimeout = setTimeout(() => {
        if (globalListeners.size === 0) {
          if (edgePollerInterval) {
            clearInterval(edgePollerInterval);
            edgePollerInterval = null;
          }
          globalLoading = true;
          globalLocations = [];
          lastCompanyId = null;
        }
      }, 3 * 60 * 1000); // 3 dakika
    }
  };
};

export default function MapLayout({ onReady, onOpenMenu, isMobile }) {
  const { trucks } = useTruck();
  const { activeCompanyId } = useCompany();
  const { geofences, manualSplits, addGeofence, updateGeofence } = useContext(DataContext);
  
  const [activeTab, setActiveTab] = useState('live');
  const [mapStyle, setMapStyle] = useState(() => {
    const saved = localStorage.getItem('mapStyle');
    if (saved === 'traffic') return 'traffic';
    return 'satellite';
  });

  // ── Canlı Yağış Katmanı State ──
  const [showWeather, setShowWeather] = useState(() => localStorage.getItem('map_show_weather') === 'true');
  const [showLayerMenu, setShowLayerMenu] = useState(false);
  const radarPath = useRainViewerRadar();

  useEffect(() => {
    localStorage.setItem('mapStyle', mapStyle);
  }, [mapStyle]);

  useEffect(() => {
    localStorage.setItem('map_show_weather', showWeather);
  }, [showWeather]);

  // Sistem işaretçi imleci ile birebir aynı fiziksel piksel boyutunu korumak için DPI ölçeklemesi
  useEffect(() => {
    const syncCursorDpi = () => {
      const dpr = window.devicePixelRatio || 1;
      const hotX = Math.round(9 / dpr);
      const cursorValue = `-webkit-image-set(url('/middle-finger.cur') ${dpr}x), -webkit-image-set(url('/middle-finger.png') ${dpr}x) ${hotX} 0, url('/middle-finger.cur'), url('/middle-finger.png') 9 0, pointer`;
      document.documentElement.style.setProperty('--map-pointer-cursor', cursorValue);
    };
    syncCursorDpi();
    window.addEventListener('resize', syncCursorDpi);
    return () => {
      window.removeEventListener('resize', syncCursorDpi);
      document.documentElement.style.removeProperty('--map-pointer-cursor');
    };
  }, []);

  // Geofence listesini Cloudflare D1 veritabanına otomatik senkronize et
  useEffect(() => {
    if (Array.isArray(geofences) && geofences.length > 0) {
      authFetch('https://inaner.tr/api/save-location?action=sync_geofences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geofences })
      }).catch(() => {});
    }
  }, [geofences]);
  
  const [locations, setLocations] = useState([]);
  const [, setLoading] = useState(true);
  const [isQuotaExceeded, setIsQuotaExceeded] = useState(false);
  const [deviceMappings, setDeviceMappings] = useState({});
  // Her zaman tek bir günü yükle: kota tasarrufu için en iyi yaklaşım
  const todayStr = new Date().toISOString().slice(0, 10);
  const [historyDate, setHistoryDate] = useState(todayStr); // "YYYY-MM-DD"
  const [showMapSettings, setShowMapSettings] = useState(false);
  const [selectedHistoryDriver, setSelectedHistoryDriver] = useState(null);
  
  const [isEditingGeofence, setIsEditingGeofence] = useState(false);
  const [draftZone, setDraftZone] = useState({ id: null, polygon: [], name: '' });

  const mapRef = useRef(null);

  // Harita butona tıklandıktan sonra yükleniyor, animasyonun başlaması için 50ms yeterli
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsMounted(true), 50);
    return () => clearTimeout(timer);
  }, []);

  const handleSaveGeofence = async (zone) => {
    const name = (zone.name || '').trim();
    const rawPolygon = zone.polygon || [];
    if (!name || rawPolygon.length < 3) return;

    // Firestore uyumlu { lat, lon } array'ine dönüştür (nested array hatasını önler)
    const formattedPolygon = rawPolygon.map(p => ({
      lat: Number(p.lat !== undefined ? p.lat : p[0]),
      lon: Number(p.lon !== undefined ? p.lon : p[1])
    }));

    const avgLat = formattedPolygon.reduce((acc, p) => acc + p.lat, 0) / formattedPolygon.length;
    const avgLon = formattedPolygon.reduce((acc, p) => acc + p.lon, 0) / formattedPolygon.length;

    const payload = {
      name,
      polygon: formattedPolygon,
      lat: avgLat,
      lon: avgLon,
      radiusKm: 1
    };

    if (zone.id) {
      await updateGeofence(zone.id, payload);
    } else {
      await addGeofence(payload);
    }
    setIsEditingGeofence(false);
    setShowMapSettings(true);
  };

  useEffect(() => {
    const unsubscribe = subscribeToLiveLocations(
      activeCompanyId,
      (data, isLoading) => {
        setLocations(data);
        setLoading(isLoading);
        if (!isLoading) {
          onReady?.();
          // Başarılı veri geldi, kota aşımı yok
          setIsQuotaExceeded(false);
        }
      },
      (error) => {
        console.warn('Harita verisi yüklenirken uyarı:', error?.message || error);
        setLoading(false);
        // Firebase 429 kota aşımı: araçları yanlış offline gösterme
        if (error?.code === 'resource-exhausted' || error?.message?.includes('429') || error?.message?.toLowerCase().includes('quota')) {
          setIsQuotaExceeded(true);
        }
      }
    );
    return () => unsubscribe();
  }, [activeCompanyId]);

  useEffect(() => {
    // 1. Çevrimdışı / Bellek Kontrolü (window.__INANER_OFFLINE_DB__)
    const isOfflineMode = typeof window !== 'undefined' && (window.__INANER_OFFLINE_DB__ || window.location.protocol === 'file:' || window.location.port === '3456');
    const mappingsDocId = `device_mappings_${activeCompanyId || 'default'}`;

    if (isOfflineMode && window.__INANER_OFFLINE_DB__?.company_data) {
      const compData = window.__INANER_OFFLINE_DB__.company_data;
      const targetDoc = compData.find(d => d.id === mappingsDocId) || 
                        compData.find(d => d.id === 'device_mappings_inaner_logistics') ||
                        compData.find(d => d.id === 'device_mappings');
      if (targetDoc) {
        const { id, ...mappings } = targetDoc;
        setDeviceMappings(mappings);
        return;
      }
    }

    // 2. Canlı Firestore Dinleyicisi
    try {
      const unsubscribe = onSnapshot(doc(db, 'company_data', mappingsDocId), (s) => {
        if (s.exists()) {
          setDeviceMappings(s.data());
        } else {
          setDeviceMappings({});
        }
      }, (err) => {
        console.warn('device_mappings okuma uyarısı:', err?.message || err);
        if (window.__INANER_OFFLINE_DB__?.company_data) {
          const compData = window.__INANER_OFFLINE_DB__.company_data;
          const targetDoc = compData.find(d => d.id === mappingsDocId) || 
                            compData.find(d => d.id === 'device_mappings_inaner_logistics') ||
                            compData.find(d => d.id === 'device_mappings');
          if (targetDoc) {
            const { id, ...mappings } = targetDoc;
            setDeviceMappings(mappings);
          }
        }
      });
      return () => unsubscribe();
    } catch (e) {
      console.warn('device_mappings dinleyici başlatılamadı:', e);
    }
  }, [activeCompanyId]);

  // ── sessionsByDriver (Canlı Takip) ─────────────────────────────────────
  const sessionsByDriver = useMemo(() => {
    const byDriver = {};
    locations.forEach(loc => {
      const dId = loc.driverId || loc.deviceId || 'Bilinmeyen';
      if (!byDriver[dId]) byDriver[dId] = [];
      byDriver[dId].push(loc);
    });

    const result = {};
    const splitTimestamps = Array.isArray(manualSplits) ? manualSplits : [];
    Object.keys(byDriver).forEach(dId => {
      const driverPoints = byDriver[dId];
      driverPoints.sort((a, b) => getPointTime(a) - getPointTime(b));
      const deviceSplits = Array.isArray(manualSplits) ? splitTimestamps : (manualSplits?.[dId] || []);
      result[dId] = groupIntoSessions(driverPoints, 30, geofences, deviceSplits);
    });

    return result;
  }, [locations, geofences, manualSplits]);

  const unmappedActiveDeviceIds = useMemo(() => {
    return Object.keys(sessionsByDriver).filter(id => !deviceMappings[id] && id !== 'Bilinmeyen');
  }, [sessionsByDriver, deviceMappings]);

  // ── Harita Tabanları (Kristal Netliğinde Orijinal ESRI Uydu & Canlı Trafik) ──
  const mapUrls = {
    satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    traffic: 'https://mt{s}.google.com/vt/lyrs=y,traffic&hl=tr&x={x}&y={y}&z={z}',
  };

  const tabs = [
    { id: 'live',     label: 'Canlı Takip',     icon: MapPin, theme: 'bg-gradient-to-r from-emerald-600 to-emerald-500 border-emerald-400/40 shadow-[0_0_20px_rgba(16,185,129,0.35)]', hoverText: 'group-hover:text-emerald-400' },
    { id: 'history',  label: 'Rota Takibi',      icon: History, theme: 'bg-gradient-to-r from-orange-600 to-amber-500 border-orange-400/40 shadow-[0_0_20px_rgba(249,115,22,0.35)]', hoverText: 'group-hover:text-orange-400' },
    { id: 'saved',    label: 'Kayıtlı Rotalar',  icon: Bookmark, theme: 'bg-gradient-to-r from-indigo-600 to-violet-500 border-indigo-400/40 shadow-[0_0_20px_rgba(99,102,241,0.35)]', hoverText: 'group-hover:text-indigo-400' },
  ];

  const navBarCallbackRef = useCallback(node => {
    if (node) {
      L.DomEvent.disableClickPropagation(node);
      L.DomEvent.disableScrollPropagation(node);
    }
  }, []);

  return (
    <div 
      data-map-module 
      className="relative w-full h-[100dvh] md:h-screen overflow-hidden flex flex-col select-none bg-[#07090e]"
    >
      {/* ── ÜST YÜZEN KONTROL PANELİ (ORİJİNAL MERKEZLİ TASARIM - BİR TIK AŞAĞIDA) ── */}
      <div 
        ref={navBarCallbackRef} 
        className="absolute left-1/2 -translate-x-1/2 z-[2000] pointer-events-auto w-[96%] sm:w-11/12 max-w-2xl"
        style={{
          top: 'calc(var(--safe-top, 0px) + 1.25rem)'
        }}
      >
        <div className="flex bg-[#0D1219] p-1 sm:p-1.5 rounded-2xl shadow-xl w-full border border-white/10 items-center select-none gap-0.5 sm:gap-1 ring-1 ring-black/40">
          {/* Mobile & iPad Menu Button (Hamburger) */}
          {onOpenMenu && (
            <button
              onClick={onOpenMenu}
              className="p-2 lg:hidden rounded-xl text-slate-300 hover:text-white hover:bg-white/[0.08] active:scale-95 transition-all duration-200 flex items-center justify-center shrink-0 cursor-pointer"
              title="Menüyü Aç"
            >
              <Menu size={18} />
            </button>
          )}

          <div className="flex flex-1 gap-0.5 sm:gap-1">
            {tabs.map(tab => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative flex-1 flex items-center justify-center gap-1 sm:gap-1.5 py-2 px-1 sm:px-2 rounded-xl text-xs transition-all duration-300 group outline-none ${
                    isActive ? 'text-white font-semibold' : 'text-slate-400 font-medium hover:text-slate-200'
                  }`}
                >
                  {!isActive && (
                    <div className="absolute inset-0 bg-white/0 group-hover:bg-white/[0.04] rounded-xl transition-colors duration-300" />
                  )}
                  {isActive && (
                    <motion.div
                      layoutId="map-active-pill"
                      className={`absolute inset-0 rounded-xl border ${tab.theme}`}
                      style={{ zIndex: 0 }}
                      initial={false}
                      transition={{ type: 'spring', stiffness: 400, damping: 32, mass: 0.8 }}
                    />
                  )}
                  <Icon
                    size={14}
                    className={`relative z-10 transition-colors duration-300 shrink-0 ${
                      isActive ? 'text-white' : `text-slate-400 ${tab.hoverText}`
                    }`}
                  />
                  <span className={`relative z-10 text-[11px] sm:text-xs truncate ${isActive ? 'inline' : 'hidden sm:inline'}`}>
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="w-px h-5 bg-white/10 mx-0.5 sm:mx-1 flex-shrink-0" />
          <div className="flex items-center gap-0.5 pr-0.5 shrink-0">
            <button
              onClick={() => setShowMapSettings(true)}
              className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/[0.08] active:scale-95 transition-all duration-200"
              title="Harita Ayarları"
            >
              <Settings size={16} />
            </button>
            <div className="relative">
              <button
                onClick={() => setShowLayerMenu(v => !v)}
                className={`p-2 rounded-xl transition-all duration-200 ${showLayerMenu || showWeather ? 'text-white bg-white/10' : 'text-slate-400 hover:text-white hover:bg-white/[0.08]'}`}
                title="Katmanlar"
              >
                <Layers size={16} />
              </button>
              {showLayerMenu && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setShowLayerMenu(false)} />
                  <div className="absolute right-0 top-full mt-2 w-40 bg-[#0D1219] border border-white/10 rounded-2xl p-1.5 shadow-2xl z-20 flex flex-col gap-1">
                    {[
                      { id: 'satellite',  name: 'Uydu' },
                      { id: 'traffic',    name: 'Canlı Trafik' },
                    ].map(s => (
                      <button
                        key={s.id}
                        onClick={() => { setMapStyle(s.id); }}
                        className={`w-full text-left px-3 py-2 text-xs rounded-xl transition-colors ${
                          mapStyle === s.id
                            ? 'bg-emerald-500/20 text-emerald-400 font-semibold'
                            : 'text-slate-400 hover:bg-white/[0.06] hover:text-white'
                        }`}
                      >
                        {s.name}
                      </button>
                    ))}

                    <div className="w-full h-px bg-white/[0.06] my-0.5" />

                    {/* Canlı Yağış Katmanı Toggle Switch */}
                    <div 
                      onClick={() => setShowWeather(v => !v)}
                      className="flex items-center justify-between px-3 py-2 rounded-xl hover:bg-white/[0.06] cursor-pointer transition-colors select-none"
                    >
                      <div className="flex items-center gap-2">
                        <CloudRain size={14} className={showWeather ? 'text-sky-400' : 'text-slate-500'} />
                        <span className={`text-xs font-medium ${showWeather ? 'text-slate-100' : 'text-slate-400'}`}>
                          Yağış
                        </span>
                      </div>
                      
                      <div className={`w-8 h-4 rounded-full transition-colors relative p-0.5 ${showWeather ? 'bg-sky-500' : 'bg-slate-800'}`}>
                        <div className={`w-3 h-3 rounded-full bg-white transition-transform ${showWeather ? 'translate-x-4' : 'translate-x-0'}`} />
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── HARİTA ALANI ── */}
      <div className="flex-1 relative bg-[#07090e]">
        {isMounted ? (
          <MapContainer 
            center={[39.9334, 32.8597]} 
            zoom={6} 
            className="w-full h-full z-0" 
            zoomControl={false}
            attributionControl={false}
            preferCanvas={true}
          >
            <MapRefSetter mapRef={mapRef} />
            <MapClickHandler pickingLocation={draftZone.lat === null} onLocationPicked={(ll) => setDraftZone(prev => ({ ...prev, lat: ll.lat, lon: ll.lng }))} />
            <MapCameraSync activeTab={activeTab} sessionsByDriver={sessionsByDriver} deviceMappings={deviceMappings} />

            {/* Temel Harita Tabanı (Orijinal ESRI Uydu veya Canlı Trafik) */}
            <TileLayer
              key={mapStyle}
              url={mapUrls[mapStyle] || mapUrls.satellite}
              subdomains={mapStyle === 'traffic' ? ['0', '1', '2', '3'] : ['a', 'b', 'c', 'd']}
              maxZoom={20}
              maxNativeZoom={mapStyle === 'satellite' ? 18 : 20}
              keepBuffer={4}
            />

            {/* Canlı Yağış Radarı */}
            {showWeather && radarPath && (
              <TileLayer
                key={radarPath}
                url={`https://tilecache.rainviewer.com${radarPath}/256/{z}/{x}/{y}/2/1_1.png`}
                opacity={0.65}
                zIndex={450}
                maxZoom={20}
                maxNativeZoom={7}
                keepBuffer={4}
              />
            )}

            <LiveTracking
              isVisible={activeTab === 'live' && !isEditingGeofence}
              sessionsByDriver={sessionsByDriver}
              deviceMappings={deviceMappings}
              trucks={trucks}
              setActiveTab={setActiveTab}
              setSelectedHistoryDriver={setSelectedHistoryDriver}
              isMobile={isMobile}
              hidePolylines={mapStyle === 'traffic'}
            />
            <RouteHistory
              isVisible={activeTab === 'history'}
              onClose={() => setActiveTab('live')}
              deviceMappings={deviceMappings}
              trucks={trucks}
              historyDate={historyDate}
              setHistoryDate={setHistoryDate}
              liveLocations={locations}
              activeCompanyId={activeCompanyId}
              selectedDriver={selectedHistoryDriver}
              setSelectedDriver={setSelectedHistoryDriver}
              isMobile={isMobile}
            />
            <SavedRoutes
              isVisible={activeTab === 'saved'}
            />

            {isEditingGeofence && (
              <InteractiveGeofenceMapLayer draftZone={draftZone} setDraftZone={setDraftZone} />
            )}
          </MapContainer>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center bg-[#0B0E14]">
             <div className="w-8 h-8 border-2 border-indigo-500/20 border-t-indigo-500 rounded-full animate-spin" />
          </div>
        )}
      </div>

      {isEditingGeofence && (
        <InteractiveGeofencePanel 
          draftZone={draftZone} 
          setDraftZone={setDraftZone} 
          onSave={handleSaveGeofence} 
          onCancel={() => { setIsEditingGeofence(false); setShowMapSettings(true); }}
        />
      )}

      {showMapSettings && !isEditingGeofence && (
        <MapSettingsModal 
          onClose={() => setShowMapSettings(false)}
          onStartAddGeofence={() => {
            setShowMapSettings(false);
            setDraftZone({ id: null, polygon: [], name: '' });
            setIsEditingGeofence(true);
          }}
          onStartEditGeofence={(zone) => {
            setShowMapSettings(false);
            const polygon = Array.isArray(zone.polygon) && zone.polygon.length >= 3
              ? zone.polygon.map(p => ({
                  lat: Number(p.lat !== undefined ? p.lat : p[0]),
                  lon: Number(p.lon !== undefined ? p.lon : p[1])
                }))
              : (zone.lat && zone.lon ? [
                  { lat: zone.lat + 0.003, lon: zone.lon - 0.003 },
                  { lat: zone.lat + 0.003, lon: zone.lon + 0.003 },
                  { lat: zone.lat - 0.003, lon: zone.lon + 0.003 },
                  { lat: zone.lat - 0.003, lon: zone.lon - 0.003 }
                ] : []);
            setDraftZone({
              id: zone.id,
              name: zone.name,
              polygon
            });
            setIsEditingGeofence(true);
          }}
          unmappedActiveDeviceIds={unmappedActiveDeviceIds}
        />
      )}
    </div>
  );
}
