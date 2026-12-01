import React, { useState, useContext, useEffect, useCallback } from 'react';
import { X, Smartphone, MapPin, Trash2, Plus, Check, User, Truck, Settings, AlertCircle } from 'lucide-react';
import { doc, setDoc, getDoc, getDocs, collection, deleteDoc } from 'firebase/firestore';
import { db } from '../../services/firebaseConfig';
import { useCompany } from '../../context/CompanyContext';
import { useTruck } from '../../context/TruckContext';
import { DataContext } from '../../context/DataContext';
import { authFetch } from '../../utils/authFetch';
import L from 'leaflet';

export default function MapSettingsModal({ onClose, onStartAddGeofence, onStartEditGeofence, unmappedActiveDeviceIds }) {
  const [activeTab, setActiveTab] = useState('devices'); // 'devices' or 'geofences'

  const modalRef = useCallback(node => {
    if (node) {
      L.DomEvent.disableClickPropagation(node);
      L.DomEvent.disableScrollPropagation(node);
    }
  }, []);

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
      {/* Arka plan */}
      <div className="absolute inset-0 bg-[#0a0c10]/80" onClick={onClose}></div>
      
      {/* Modal Kartı */}
      <div className="relative w-full max-w-md animate-in zoom-in-95 duration-300">
        <div ref={modalRef} className="glass-panel overflow-hidden flex flex-col max-h-[85vh] border border-white/5 shadow-2xl shadow-indigo-500/10">
          
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-5 bg-gradient-to-r from-indigo-500/10 to-transparent border-b border-white/5">
            <div>
              <h2 className="text-lg font-bold text-white flex items-center gap-2 tracking-tight">
                <div className="p-2 bg-indigo-500/20 rounded-lg">
                  <Settings className="text-indigo-400" size={18} />
                </div>
                Harita Ayarları
              </h2>
              <p className="text-xs text-slate-400 mt-1.5 font-medium">Harita davranışlarını ve veri bağlantılarını yönetin.</p>
            </div>
            <button onClick={onClose} className="p-2 hover:bg-white/10 rounded-xl text-slate-400 hover:text-white transition-all">
              <X size={20} />
            </button>
          </div>

          {/* Tabs */}
          <div className="flex border-b border-white/5 px-4 pt-2">
            <button
              onClick={() => setActiveTab('devices')}
              className={`flex-1 pb-3 text-sm font-bold border-b-2 transition-all flex items-center justify-center gap-2 ${activeTab === 'devices' ? 'border-indigo-500 text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
            >
              <Smartphone size={16} /> Cihaz Eşleştirmeleri
            </button>
            <button
              onClick={() => setActiveTab('geofences')}
              className={`flex-1 pb-3 text-sm font-bold border-b-2 transition-all flex items-center justify-center gap-2 ${activeTab === 'geofences' ? 'border-indigo-500 text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
            >
              <MapPin size={16} /> Özel Bölgeler
            </button>
          </div>

          {/* Content */}
          <div className="flex-1 overflow-y-auto p-6 pt-8 custom-scrollbar">
            {activeTab === 'devices' ? (
              <DeviceTab unmappedActiveDeviceIds={unmappedActiveDeviceIds} />
            ) : (
              <GeofenceTab 
                onClose={onClose} 
                onStartAddGeofence={onStartAddGeofence} 
                onStartEditGeofence={onStartEditGeofence} 
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ==========================================
// ==========================================
// TAB 1: CİHAZ EŞLEŞTİRMELERİ
// ==========================================
function DeviceTab({ unmappedActiveDeviceIds }) {
  const { activeCompanyId } = useCompany();
  const { trucks } = useTruck();
  const [deviceMappings, setDeviceMappings] = useState({});
  const [liveDevices, setLiveDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  
  const [mappingDevice, setMappingDevice] = useState(null);
  const [mappingTruckId, setMappingTruckId] = useState('');
  const [mappingDriverName, setMappingDriverName] = useState('');
  const [savingMapping, setSavingMapping] = useState(false);
  const [newDeviceId, setNewDeviceId] = useState('');

  const mappingsDocId = `device_mappings_${activeCompanyId || 'default'}`;

  const loadData = async () => {
    setLoading(true);
    try {
      const [mapSnap, liveSnap] = await Promise.all([
        getDoc(doc(db, 'company_data', mappingsDocId)),
        getDocs(collection(db, 'live_positions'))
      ]);
      if (mapSnap.exists()) {
        setDeviceMappings(mapSnap.data() || {});
      }
      const liveList = [];
      liveSnap.forEach(d => {
        liveList.push({ id: d.id, ...d.data() });
      });
      setLiveDevices(liveList);
    } catch (e) {
      console.error("Cihaz verileri yüklenemedi:", e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [mappingsDocId]);

  const saveMapping = async (deviceId) => {
    if (!deviceId) return;
    setSavingMapping(true);
    try {
      const updated = { ...deviceMappings, [deviceId]: { truckId: mappingTruckId, driverName: mappingDriverName } };
      
      // Eğer ikisi de boşsa eşleştirmeyi sil
      if (!mappingTruckId && !mappingDriverName) {
        delete updated[deviceId];
      }

      await setDoc(doc(db, 'company_data', mappingsDocId), updated);
      setDeviceMappings(updated);
      setMappingDevice(null);
      setMappingTruckId('');
      setMappingDriverName('');
      setNewDeviceId('');
    } catch (err) {
      console.error("Eşleştirme kaydetme hatası:", err);
      alert("Kaydedilirken hata oluştu: " + err.message);
    } finally {
      setSavingMapping(false);
    }
  };

  const deleteDevice = async (deviceId) => {
    if (!window.confirm(`"${deviceId}" cihazını canlı haritadan ve sistemden tamamen silmek istediğinize emin misiniz?`)) return;
    setSavingMapping(true);
    try {
      // 0. Cloudflare Edge D1 ve bellek önbelleğinden sil (3.5 sn sonra geri gelmesini önler)
      await authFetch(`https://inaner.tr/api/save-location?action=delete_device&deviceId=${encodeURIComponent(deviceId)}`, {
        method: 'POST'
      }).catch(() => {});
      // 1. live_positions'dan sil
      await deleteDoc(doc(db, 'live_positions', deviceId)).catch(() => {});
      // 2. device_mappings'den sil
      const updated = { ...deviceMappings };
      delete updated[deviceId];
      await setDoc(doc(db, 'company_data', mappingsDocId), updated);
      setDeviceMappings(updated);
      setLiveDevices(prev => prev.filter(d => d.id !== deviceId));
    } catch (err) {
      console.error("Cihaz silme hatası:", err);
      alert("Cihaz silinirken hata oluştu: " + err.message);
    } finally {
      setSavingMapping(false);
    }
  };

  const allDeviceIds = Array.from(new Set([...Object.keys(deviceMappings), ...liveDevices.map(d => d.id)]));

  if (loading) {
    return <div className="flex justify-center py-10"><div className="w-8 h-8 border-2 border-indigo-500/30 border-t-indigo-500 rounded-full animate-spin" /></div>;
  }

  return (
    <div className="space-y-5 animate-in fade-in duration-300 pt-1">
      
      {/* Keşfedilen Eşleştirilmemiş Cihazlar */}
      {unmappedActiveDeviceIds && unmappedActiveDeviceIds.length > 0 && (
        <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-amber-400 uppercase tracking-wider flex items-center gap-1.5">
              ⚠️ Keşfedilen Cihazlar
            </h4>
            <span className="bg-amber-500/20 text-amber-300 text-[9px] font-bold px-2 py-0.5 rounded-full border border-amber-500/30">
              {unmappedActiveDeviceIds.length} Aktif
            </span>
          </div>
          <p className="text-slate-400 text-xs leading-relaxed">
            Son 24 saat içinde sinyal gönderen ama eşleştirilmemiş cihazlar tespit edildi. Hemen atama yapabilirsiniz:
          </p>
          <div className="space-y-2 pt-1">
            {unmappedActiveDeviceIds.map(id => (
              <div key={id} className="flex justify-between items-center bg-[#0a0c10]/40 rounded-xl px-3 py-2 border border-white/5">
                <span className="text-xs font-mono text-slate-300 font-bold">{id}</span>
                <button
                  onClick={() => {
                    setMappingDevice(id);
                    setMappingTruckId('');
                    setMappingDriverName('');
                    setNewDeviceId(id);
                  }}
                  className="text-[11px] font-bold text-amber-400 hover:text-amber-300 bg-amber-500/10 px-2.5 py-1 rounded-lg border border-amber-500/20 transition-all cursor-pointer"
                >
                  Eşleştir
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Mevcut Eşleştirmeler Başlık */}
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-bold text-slate-300">Kayıtlı GPRS Cihazları</h3>
        <span className="bg-indigo-500/10 text-indigo-400 text-[10px] font-bold px-2 py-0.5 rounded-full border border-indigo-500/20">
          {allDeviceIds.length} Cihaz
        </span>
      </div>

      {/* Mevcut Cihazlar */}
      {allDeviceIds.length === 0 && (
        <div className="flex flex-col items-center justify-center py-8 px-4 text-center border border-dashed border-white/10 rounded-2xl bg-white/[0.01]">
          <div className="w-12 h-12 bg-slate-800/50 rounded-full flex items-center justify-center mb-3">
            <Smartphone size={20} className="text-slate-500" />
          </div>
          <p className="text-slate-400 text-sm font-medium">Kayıtlı cihaz veya canlı GPS sinyali yok.</p>
        </div>
      )}
      
      {allDeviceIds.map(deviceId => {
        const mapped = deviceMappings[deviceId] || {};
        const isEditing = mappingDevice === deviceId;
        const truck = trucks.find(t => t.id === mapped.truckId);
        const liveInfo = liveDevices.find(d => d.id === deviceId);

        return (
          <div key={deviceId} className="group bg-white/[0.02] hover:bg-white/[0.04] border border-white/[0.05] hover:border-indigo-500/30 rounded-2xl p-4 transition-all">
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="font-bold text-slate-200 text-sm group-hover:text-indigo-100 transition-colors flex items-center gap-2">
                  <Smartphone size={14} className="text-indigo-400/70" /> {deviceId}
                  {liveInfo && (
                    <span className="inline-flex items-center gap-1 text-[9px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-1.5 py-0.5 rounded-md font-semibold">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" /> Canlı
                    </span>
                  )}
                </div>
                {liveInfo?.timestamp && (
                  <div className="text-[10px] text-slate-500 mt-0.5 font-mono">
                    Son Sinyal: {new Date(liveInfo.timestamp).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button 
                  onClick={() => {
                    if (isEditing) { setMappingDevice(null); return; }
                    setMappingDevice(deviceId);
                    setMappingTruckId(mapped?.truckId || '');
                    setMappingDriverName(mapped?.driverName || '');
                  }}
                  className="text-xs font-semibold text-indigo-400 hover:text-indigo-300 bg-indigo-500/10 px-2 py-1 rounded-lg transition-colors cursor-pointer"
                >
                  {isEditing ? 'İptal' : 'Düzenle'}
                </button>
                {!isEditing && (
                  <button 
                    onClick={() => deleteDevice(deviceId)} 
                    className="p-1.5 text-slate-500 hover:text-rose-400 hover:bg-rose-400/10 rounded-lg transition-all cursor-pointer" 
                    title="Cihazı Canlı Haritadan ve Sistemden Sil"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
            
            {isEditing ? (
              <div className="space-y-3 mt-4 pt-4 border-t border-white/5">
                <div>
                  <label className="text-xs font-semibold text-slate-400 mb-1 flex items-center gap-1.5"><User size={12}/> Şoför Adı</label>
                  <input value={mappingDriverName} onChange={e=>setMappingDriverName(e.target.value)} placeholder="Örn: Kenan İnaner"
                    className="w-full bg-[#0a0c10] border border-white/10 rounded-xl px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none transition-colors"/>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-400 mb-1 flex items-center gap-1.5"><Truck size={12}/> Tır Seç</label>
                  <select value={mappingTruckId} onChange={e=>setMappingTruckId(e.target.value)}
                    className="w-full bg-[#0a0c10] border border-white/10 rounded-xl px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none transition-colors">
                    <option value="">-- Tır Seç --</option>
                    {trucks.map(t => <option key={t.id} value={t.id}>{t.plate}</option>)}
                  </select>
                </div>
                <button onClick={() => saveMapping(deviceId)} disabled={savingMapping}
                  className="w-full py-2.5 mt-2 bg-indigo-500 hover:bg-indigo-600 disabled:bg-slate-700 text-white text-xs font-bold rounded-xl shadow-lg shadow-indigo-500/25 transition-all flex items-center justify-center gap-2 cursor-pointer">
                  {savingMapping ? <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin"/> : <Check size={14}/>}
                  Kaydet
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 mt-3">
                <span className="flex items-center gap-2 text-xs text-slate-400 font-medium">
                  <User size={12} className="text-slate-500" /> {mapped.driverName || 'Şoför Belirtilmedi'}
                </span>
                <span className="flex items-center gap-2 text-xs text-slate-400 font-medium">
                  <Truck size={12} className="text-slate-500" /> {truck?.plate ? `${truck.plate} (${truck.model || 'Tır'})` : 'Tır Atanmadı'}
                </span>
              </div>
            )}
          </div>
        );
      })}

      {/* Yeni Cihaz Ekleme */}
      <div className="mt-6 border-t border-white/5 pt-6">
        <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider mb-4 flex items-center gap-2">
          <Plus size={14} className="text-indigo-400" /> Yeni Cihaz Manuel Eşleştir
        </h4>
        <div className="space-y-3">
          <input 
            value={newDeviceId} 
            onChange={e => setNewDeviceId(e.target.value)} 
            placeholder="Cihaz ID (Örn: device_123)"
            className="w-full bg-[#0a0c10] border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white focus:border-indigo-500 outline-none transition-colors"
          />
          {newDeviceId && mappingDevice !== newDeviceId && (
            <button 
              onClick={() => {
                setMappingDevice(newDeviceId);
                setMappingTruckId('');
                setMappingDriverName('');
              }}
              className="w-full py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-slate-300 text-xs font-bold transition-all"
            >
              Eşleştirme Ayarlarını Aç
            </button>
          )}
          {mappingDevice === newDeviceId && (
            <div className="space-y-3 p-4 bg-white/[0.02] rounded-2xl border border-indigo-500/30 animate-in fade-in slide-in-from-top-2 duration-300">
              <div>
                <label className="text-xs font-semibold text-slate-400 mb-1 flex items-center gap-1.5"><User size={12}/> Şoför Adı</label>
                <input value={mappingDriverName} onChange={e=>setMappingDriverName(e.target.value)} className="w-full bg-[#0a0c10] border border-white/10 rounded-xl px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none transition-colors"/>
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-400 mb-1 flex items-center gap-1.5"><Truck size={12}/> Tır Seç</label>
                <select value={mappingTruckId} onChange={e=>setMappingTruckId(e.target.value)} className="w-full bg-[#0a0c10] border border-white/10 rounded-xl px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none transition-colors">
                  <option value="">-- Tır Seç --</option>
                  {trucks.map(t => <option key={t.id} value={t.id}>{t.plate}</option>)}
                </select>
              </div>
              <button onClick={() => saveMapping(newDeviceId)} disabled={savingMapping} className="w-full py-2.5 mt-2 bg-indigo-500 hover:bg-indigo-600 disabled:bg-slate-700 text-white text-xs font-bold rounded-xl shadow-lg shadow-indigo-500/25 transition-all flex items-center justify-center gap-2">
                {savingMapping ? <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin"/> : <Check size={14}/>} Kaydet
              </button>
            </div>
          )}
        </div>
      </div>

    </div>
  );
}

// ==========================================
// TAB 2: ÖZEL BÖLGELER (GEOFENCES)
// ==========================================
function GeofenceTab({ onClose, onStartAddGeofence, onStartEditGeofence }) {
  const { geofences, deleteGeofence } = useContext(DataContext);

  return (
    <div className="space-y-6 animate-in fade-in duration-300 pt-1">
      
      {/* Büyük Eylem Butonu */}
      <button
        onClick={() => {
          onClose();
          onStartAddGeofence();
        }}
        className="w-full relative group overflow-hidden rounded-2xl p-[1px] transition-all duration-300 hover:shadow-lg hover:shadow-indigo-500/25 cursor-pointer"
      >
        <div className="absolute inset-0 bg-gradient-to-r from-indigo-500 via-purple-500 to-indigo-500 opacity-70 group-hover:opacity-100 transition-opacity"></div>
        <div className="relative bg-[#0f141e] px-4 py-4 rounded-2xl flex items-center justify-center gap-2 transition-all group-hover:bg-[#141a26]">
          <Plus size={18} className="text-indigo-400 group-hover:text-white transition-colors" />
          <span className="text-xs font-bold text-indigo-100 group-hover:text-white transition-colors">
            Harita Üzerinde Yeni Poligon Çiz
          </span>
        </div>
      </button>

      {/* List */}
      <div className="space-y-3">
        {geofences.map(zone => {
          const isPolygon = Array.isArray(zone.polygon) && zone.polygon.length >= 3;
          return (
            <div key={zone.id} className="group flex items-center justify-between p-4 bg-white/[0.02] hover:bg-white/[0.04] border border-white/[0.05] hover:border-indigo-500/30 rounded-2xl transition-all">
              <div>
                <h3 className="text-sm font-bold text-slate-200 group-hover:text-indigo-100 transition-colors flex items-center gap-2">
                  <MapPin size={14} className="text-indigo-400" />
                  {zone.name}
                </h3>
                <p className="text-[11px] text-slate-500 mt-1 font-medium flex items-center gap-1.5">
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${isPolygon ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' : 'bg-slate-800 text-slate-400'}`}>
                    {isPolygon ? `Poligon (${zone.polygon.length} Köşe)` : 'Daire'}
                  </span>
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => {
                    onClose();
                    onStartEditGeofence(zone);
                  }}
                  className="p-2 text-slate-400 hover:text-indigo-400 hover:bg-indigo-500/10 rounded-xl transition-all cursor-pointer"
                  title="Haritada Düzenle"
                >
                  <Settings size={15} />
                </button>
                <button 
                  onClick={() => {
                    if (window.confirm(`"${zone.name}" bölgesini silmek istediğinize emin misiniz?`)) {
                      deleteGeofence(zone.id, zone.name);
                    }
                  }} 
                  className="p-2 text-slate-500 hover:text-rose-400 hover:bg-rose-400/10 rounded-xl transition-all cursor-pointer" 
                  title="Bölgeyi Sil"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          );
        })}
        {geofences.length === 0 && (
          <div className="flex flex-col items-center justify-center py-8 px-4 text-center border border-dashed border-white/10 rounded-2xl bg-white/[0.01]">
            <div className="w-12 h-12 bg-slate-800/50 rounded-full flex items-center justify-center mb-3">
              <MapPin size={20} className="text-slate-500" />
            </div>
            <p className="text-slate-400 text-sm font-medium">Henüz özel bölge eklemediniz.</p>
            <p className="text-slate-500 text-xs mt-1">Yukarıdaki butona tıklayıp harita üzerinde poligon çizebilirsiniz.</p>
          </div>
        )}
      </div>

    </div>
  );
}
