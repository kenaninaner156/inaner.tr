import React, { createContext, useState, useEffect, useCallback, useMemo } from 'react';
import { db, auth } from '../services/firebaseConfig';
import { collection, onSnapshot, addDoc, doc, getDoc, updateDoc, deleteDoc, query, setDoc, getDocs, writeBatch, where, deleteField, orderBy, limit } from 'firebase/firestore';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { useCompany } from './CompanyContext';
import { useTruck } from './TruckContext';
import { lockPinSession } from '../utils/pinSession';
import { getGuardedUserConfig, findUserOwnTruck, clearGuardCooldowns } from '../utils/userTruckGuard';
import { initAuthSessionCookieSync } from '../utils/authFetch';
// eslint-disable-next-line react-refresh/only-export-components
export const DataContext = createContext();

export const DataProvider = ({ children }) => {
    const { activeCompanyId } = useCompany();
    const { activeTruckId, setActiveTruckId, trucks } = useTruck();

    useEffect(() => {
        initAuthSessionCookieSync();
    }, []);

    // Göksel veya Mert giriş yaptığında kendi aracını otomatik seç
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const pendingTag = localStorage.getItem('tir_pending_user_truck_tag');
        if (pendingTag && Array.isArray(trucks) && trucks.length > 0) {
            const matched = trucks.find(t => (t.plate || '').toUpperCase().includes(pendingTag))
                || trucks.find(t => (t.id || '').toLowerCase().includes(pendingTag.toLowerCase()));
            if (matched) {
                setActiveTruckId(matched.id);
                localStorage.removeItem('tir_pending_user_truck_tag');
            }
        }
    }, [trucks, setActiveTruckId]);

    const [trips, setTrips] = useState([]);
    const [allCompanyTrips, setAllCompanyTrips] = useState([]);
    const [fuelRecords, setFuelRecords] = useState([]);
    const [allCompanyFuelRecords, setAllCompanyFuelRecords] = useState([]);
    const [maintenanceRecords, setMaintenanceRecords] = useState([]);
    const [allCompanyMaintenance, setAllCompanyMaintenance] = useState([]);
    const [paymentRecords, setPaymentRecords] = useState([]);
    const [allCompanyPayments, setAllCompanyPayments] = useState([]);
    const [maintenanceFolders, setMaintenanceFolders] = useState([]);
    const [allCompanyFolders, setAllCompanyFolders] = useState([]);
    const [adminLog, setAdminLog] = useState([]);
    const [pendingUsers, setPendingUsers] = useState([]);
    const [approvedUsers, setApprovedUsers] = useState([]);
    const [docs, setDocs] = useState({});
    const [penalties, setPenalties] = useState([]);
    const [allCompanyPenalties, setAllCompanyPenalties] = useState([]);
    const [invoices, setInvoices] = useState([]);
    const [shoppingItems, setShoppingItems] = useState([]);
    const [allCompanyShopping, setAllCompanyShopping] = useState([]);
    const [geofences, setGeofences] = useState([]);
    const [manualSplits, setManualSplits] = useState([]);
    const [manualMerges, setManualMerges] = useState([]);
    const [manualDeletes, setManualDeletes] = useState([]);
    const [customRouteNames, setCustomRouteNames] = useState({});
    const [payouts, setPayouts] = useState([]);
    const [allCompanyPayouts, setAllCompanyPayouts] = useState([]);
    const [premiums, setPremiums] = useState([]);
    const [companyNotifications, setCompanyNotifications] = useState([]);
    const [personnelList, setPersonnelList] = useState([]);

    const [vehicleInfo, setVehicleInfo] = useState({
        plate: '06 FTN 692', trailerPlate: '06 ABC 123', driverName: 'Ahmet Şoför',
        model: 'İveco Stralis 460', insuranceDate: '2026-12-31', inspectionDate: '2026-10-15'
    });
    const [drivers, setDrivers] = useState([]);
    const [dailyNotes, setDailyNotes] = useState({});
    const [spareParts, setSpareParts] = useState([]);
    const [sparePartCategories, setSparePartCategories] = useState(['Yağ', 'Filtre', 'Kayış', 'Balata', 'Aydınlatma', 'Lastik', 'Genel']);
    const [maintenanceTypes, setMaintenanceTypes] = useState(['Periyodik Bakım', 'Lastik', 'Motor', 'Fren', 'Şanzıman', 'Elektrik', 'Kaporta', 'Diğer']);
    const [periodicMaintenanceItems, setPeriodicMaintenanceItems] = useState([
        { id: '1', name: 'Motor Yağı', intervalKm: 40000, warningKm: 2000 },
        { id: '2', name: 'Şanzıman Yağı', intervalKm: 80000, warningKm: 5000 },
        { id: '3', name: 'Hava Filtresi', intervalKm: 20000, warningKm: 1000 }
    ]);
    const [mechanics, setMechanics] = useState([]);
    const [routes, setRoutes] = useState([]);
    const [savedTrackingRoutes, setSavedTrackingRoutes] = useState([]);
    const [routeHistory, setRouteHistory] = useState({});
    const [draftInvoice, setDraftInvoice] = useState(null);
    const [invoiceGroupingMode, setInvoiceGroupingMode] = useState('consolidated');
    const [onlineUsers, setOnlineUsers] = useState([]);
    const [isDataLoading, setIsDataLoading] = useState(true);
    const [dataError, setDataError] = useState(null);

    const [currentSession, setCurrentSession] = useState(() => {
        // Çevrimdışı / USB Disk Modunda Otomatik Super Admin Başlat
        if (typeof window !== 'undefined' && (window.__INANER_OFFLINE_DB__ || window.location.protocol === 'file:' || window.location.port === '3456')) {
            return {
                username: 'kenan',
                uid: 'offline_super_admin',
                role: 'super_admin',
                ip: '127.0.0.1 (USB)',
                device: 'İnaner.tr Donanım Sürücüsü (D:)',
                location: 'Yerel Kurtarma Masası',
                isOfflineMode: true,
                companyId: 'inaner_logistics',
                sessionStart: new Date().toISOString()
            };
        }

        const token = localStorage.getItem('tir_auth_kenan_v1');
        const user = localStorage.getItem('tir_current_user');
        const uid = localStorage.getItem('tir_current_uid');
        const role = localStorage.getItem('tir_current_role') || 'user';
        const ip = localStorage.getItem('tir_current_ip') || 'Bilinmiyor';
        const device = localStorage.getItem('tir_current_device') || 'PC';
        const location = localStorage.getItem('tir_current_location') || 'Bilinmiyor';
        const rawDevice = localStorage.getItem('tir_current_rawDevice') || 'Bilinmiyor';
        const screen = localStorage.getItem('tir_current_screen') || 'Bilinmiyor';
        const cores = localStorage.getItem('tir_current_cores') || 'Bilinmiyor';
        const tz = localStorage.getItem('tir_current_tz') || 'Bilinmiyor';
        const lang = localStorage.getItem('tir_current_lang') || 'Bilinmiyor';
        const isKnownDevice = localStorage.getItem('tir_current_isKnownDevice') === 'true';
        const vpnRisk = localStorage.getItem('tir_current_vpnRisk') === 'true';
        const incognitoRisk = localStorage.getItem('tir_current_incognitoRisk') === 'true';
        const sessionStart = localStorage.getItem('tir_session_start');
        
        let presenceId = localStorage.getItem('tir_presence_id');
        if (token && user && !presenceId) {
            presenceId = Math.random().toString(36).substring(2, 11);
            localStorage.setItem('tir_presence_id', presenceId);
            if (!sessionStart) localStorage.setItem('tir_session_start', new Date().toISOString());
        }

        if (token && user) return { username: user, uid, role, ip, device, location, rawDevice, screen, cores, tz, lang, isKnownDevice, vpnRisk, incognitoRisk, presenceId, sessionStart: sessionStart || new Date().toISOString() };
        return null;
    });

    const loginSession = async (user) => {
        localStorage.setItem('tir_current_user', user.username);
        if (user.uid) localStorage.setItem('tir_current_uid', user.uid);
        localStorage.setItem('tir_current_role', user.role || 'user');
        if (user.ip) localStorage.setItem('tir_current_ip', user.ip);
        if (user.device) localStorage.setItem('tir_current_device', user.device);
        if (user.location) localStorage.setItem('tir_current_location', user.location);
        if (user.rawDevice) localStorage.setItem('tir_current_rawDevice', user.rawDevice);
        if (user.screen) localStorage.setItem('tir_current_screen', user.screen);
        if (user.cores) localStorage.setItem('tir_current_cores', user.cores);
        if (user.tz) localStorage.setItem('tir_current_tz', user.tz);
        if (user.lang) localStorage.setItem('tir_current_lang', user.lang);
        localStorage.setItem('tir_current_isKnownDevice', user.isKnownDevice);
        localStorage.setItem('tir_current_vpnRisk', user.vpnRisk);
        localStorage.setItem('tir_current_incognitoRisk', user.incognitoRisk);

        if (user.companyId) {
            localStorage.setItem('tir_current_company', user.companyId);
        } else if (user.username === 'kenan') {
            localStorage.setItem('tir_current_company', 'inaner_logistics'); // fallback for super_admin
        }
        localStorage.setItem('tir_auth_kenan_v1', 'temp_token'); // Mock auth token
        const newPresenceId = Math.random().toString(36).substring(2, 11);
        const newSessionStart = new Date().toISOString();
        localStorage.setItem('tir_presence_id', newPresenceId);
        localStorage.setItem('tir_session_start', newSessionStart);
        setCurrentSession({ username: user.username, uid: user.uid, role: user.role || 'user', ip: user.ip, device: user.device, location: user.location, rawDevice: user.rawDevice, screen: user.screen, cores: user.cores, tz: user.tz, lang: user.lang, isKnownDevice: user.isKnownDevice, vpnRisk: user.vpnRisk, incognitoRisk: user.incognitoRisk, presenceId: newPresenceId, sessionStart: newSessionStart });

        // Göksel veya Mert giriş yaptığında kendi plakasına otomatik geç
        clearGuardCooldowns();
        const guardCfg = getGuardedUserConfig(user);
        if (guardCfg) {
            localStorage.setItem('tir_pending_user_truck_tag', guardCfg.expectedPlateTag);
            const ownTruck = findUserOwnTruck(trucks, guardCfg);
            if (ownTruck) {
                setActiveTruckId(ownTruck.id);
                localStorage.removeItem('tir_pending_user_truck_tag');
            } else if (guardCfg.expectedDefaultTruckId) {
                setActiveTruckId(guardCfg.expectedDefaultTruckId);
            }
        }

        const userKey = user.username === 'kenan' ? 'admin' : user.username;
        await addLog('KULLANICI_GIRIS', `${userKey} sisteme giriş yaptı`, { ip: user.ip || 'Bilinmiyor', device: user.device || 'Bilinmiyor', location: user.location || 'Bilinmiyor', rawDevice: user.rawDevice || 'Bilinmiyor' }, userKey);
    };

    const logoutSession = async () => {
        const userToLogOut = currentSession;

        try {
            await signOut(auth);
        } catch(e) {}

        lockPinSession();
        clearGuardCooldowns();

        // Hemen state ve localStorage temizliği yaparak anında UI geçişini sağla (bekleme/animasyon sarkmasını önler)
        localStorage.removeItem('tir_auth_kenan_v1');
        localStorage.removeItem('tir_current_user');
        localStorage.removeItem('tir_current_uid');
        localStorage.removeItem('tir_current_role');
        localStorage.removeItem('tir_current_ip');
        localStorage.removeItem('tir_current_device');
        localStorage.removeItem('tir_current_location');
        localStorage.removeItem('tir_current_rawDevice');
        localStorage.removeItem('tir_current_screen');
        localStorage.removeItem('tir_current_cores');
        localStorage.removeItem('tir_current_tz');
        localStorage.removeItem('tir_current_lang');
        localStorage.removeItem('tir_current_isKnownDevice');
        localStorage.removeItem('tir_current_vpnRisk');
        localStorage.removeItem('tir_current_incognitoRisk');
        localStorage.removeItem('tir_presence_id');
        localStorage.removeItem('tir_session_start');
        setCurrentSession(null);

        // Firebase loglama ve online presence silme işlemlerini arka planda asenkron yap
        if (userToLogOut?.username) {
            const userKey = userToLogOut.username === 'kenan' ? 'admin' : userToLogOut.username;
            addLog('KULLANICI_CIKIS', `${userKey} sistemden çıkış yaptı`, null, userKey).catch(() => {});
            
            if (userToLogOut.presenceId) {
                deleteDoc(doc(db, 'presence', `${userToLogOut.username}_${userToLogOut.presenceId}`)).catch(() => {});
            }
        }
    };

    // Firebase Auth State Listener
    useEffect(() => {
        const unsubscribe = onAuthStateChanged(auth, (user) => {
            if (!user) {
                // If Firebase Auth says we are logged out, but local storage thinks we are logged in, clear it.
                if (localStorage.getItem('tir_current_user')) {
                    logoutSession();
                }
            }
        });
        return () => unsubscribe();
    }, []);

    // Firebase Listener Setup
    useEffect(() => {
        // ─── ÇEVRİMDIŞI / USB DİSK MODUNDA VERİLERİ DİREKT YEREL BELLEKTEN YÜKLE ───
        if (typeof window !== 'undefined' && window.__INANER_OFFLINE_DB__) {
            const offDb = window.__INANER_OFFLINE_DB__;
            const sortData = (data) => [...(data || [])].sort((a, b) => {
                const dateDiff = new Date(b.date || 0) - new Date(a.date || 0);
                if (dateDiff !== 0) return dateDiff;
                return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
            });

            // 1. Trips (Şirket İzolasyonu + Aktif Araç Filtresi)
            const compTrips = (offDb.trips || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedTrips = sortData(compTrips);
            setAllCompanyTrips(sortedTrips);
            setTrips(sortedTrips.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 2. Fuel (Şirket İzolasyonu + Aktif Araç Filtresi)
            const compFuel = (offDb.fuel || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedFuel = sortData(compFuel);
            setAllCompanyFuelRecords(sortedFuel);
            setFuelRecords(sortedFuel.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 3. Maintenance (Şirket İzolasyonu + Aktif Araç Filtresi)
            const compMaint = (offDb.maintenance || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedMaint = sortData(compMaint);
            setAllCompanyMaintenance(sortedMaint);
            setMaintenanceRecords(sortedMaint.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 4. Payments (Vergi & SGK - Şirket İzolasyonu + Aktif Araç Filtresi)
            const compPayments = (offDb.payments || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedPayments = sortData(compPayments);
            setAllCompanyPayments(sortedPayments);
            setPaymentRecords(sortedPayments.filter(d => !activeTruckId || d.truckId === activeTruckId || !d.truckId || d.category === 'SGK & Vergi' || d.subCategory === 'sgk'));

            // 5. Penalties (Şirket İzolasyonu + Aktif Araç Filtresi)
            const compPenalties = (offDb.penalties || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedPenalties = sortData(compPenalties);
            setAllCompanyPenalties(sortedPenalties);
            setPenalties(sortedPenalties.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 6. Maintenance Folders
            const compFolders = (offDb.maintenance_folders || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedFolders = compFolders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            setAllCompanyFolders(sortedFolders);
            setMaintenanceFolders(sortedFolders.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 7. Invoices (Şirket İzolasyonu)
            const compInvoices = (offDb.invoices || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            setInvoices(compInvoices.sort((a, b) => {
                const endDiff = new Date(b.endDate || 0) - new Date(a.endDate || 0);
                if (endDiff !== 0) return endDiff;
                const startDiff = new Date(b.startDate || 0) - new Date(a.startDate || 0);
                if (startDiff !== 0) return startDiff;
                return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
            }));

            // 8. Payouts (Şirket İzolasyonu + Aktif Araç Filtresi)
            const compPayouts = (offDb.payouts || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId) && !d.deleted);
            const sortedPayouts = compPayouts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            setAllCompanyPayouts(sortedPayouts);
            setPayouts(sortedPayouts.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 9. Spare Parts & Mechanics
            const compSpare = (offDb.spare_parts || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId);
            setSpareParts(compSpare.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));

            const compMech = (offDb.mechanics || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId);
            setMechanics(compMech);

            // 10. Shopping List
            const compShop = (offDb.shopping_list || []).filter(d => (!activeCompanyId || d.companyId === activeCompanyId));
            const sortedShop = compShop.sort((a, b) => (a.order || 0) - (b.order || 0));
            setAllCompanyShopping(sortedShop);
            setShoppingItems(sortedShop.filter(d => !activeTruckId || d.truckId === activeTruckId));

            // 11. Geofences & Splits / Merges / Deletes
            const compGeo = (offDb.geofences || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId);
            setGeofences(compGeo);

            setManualSplits((offDb.manual_splits || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId).map(d => d.timestamp));
            setManualMerges((offDb.manual_merges || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId).map(d => d.timestamp));
            setManualDeletes((offDb.manual_deletes || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId).map(d => d.timestamp));

            const customRouteMap = {};
            (offDb.custom_route_names || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId).forEach(d => {
                customRouteMap[d.timestamp] = d.name;
            });
            setCustomRouteNames(customRouteMap);

            // 12. Personnel List
            const compPersonnel = (offDb.personnel || []).filter(d => !activeCompanyId || d.companyId === activeCompanyId);
            compPersonnel.sort((a, b) => (a.fullName || '').localeCompare(b.fullName || '', 'tr'));
            if (compPersonnel.length > 0) setPersonnelList(compPersonnel);

            // 13. Company Data & System Settings
            const cDataMap = {};
            if (offDb.company_data && Array.isArray(offDb.company_data)) {
                offDb.company_data.forEach(d => { cDataMap[d.id] = d; });
            }

            // Docs
            if (activeCompanyId && activeTruckId) {
                const docsDoc = cDataMap[`${activeCompanyId}_${activeTruckId}_docs`];
                setDocs(docsDoc || {});
            } else {
                setDocs({});
            }

            // Info & Defaults
            const infoDoc = cDataMap[activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`];
            if (infoDoc) {
                if (infoDoc.vehicleInfo) setVehicleInfo(prev => ({ ...prev, ...infoDoc.vehicleInfo }));
                if (infoDoc.defaultInvoiceGroupingMode) setInvoiceGroupingMode(infoDoc.defaultInvoiceGroupingMode);
                if (infoDoc.personnelList && Array.isArray(infoDoc.personnelList)) setPersonnelList(infoDoc.personnelList);
                if (infoDoc.drivers) setDrivers(infoDoc.drivers);
                if (infoDoc.dailyNotes) setDailyNotes(infoDoc.dailyNotes);
                if (infoDoc.sparePartCategories) setSparePartCategories(infoDoc.sparePartCategories);
                if (infoDoc.maintenanceTypes) setMaintenanceTypes(infoDoc.maintenanceTypes);
                if (infoDoc.periodicMaintenanceItems) setPeriodicMaintenanceItems(infoDoc.periodicMaintenanceItems);
                if (infoDoc.premiums) setPremiums(infoDoc.premiums);
                if (infoDoc.routeHistory) setRouteHistory(infoDoc.routeHistory);
            }

            // Draft Invoice
            if (activeCompanyId && activeTruckId) {
                const draftDoc = cDataMap[`${activeCompanyId}_${activeTruckId}_draft`];
                setDraftInvoice(draftDoc?.draftInvoice || null);
            }

            // Commercial Routes
            const routesDoc = cDataMap[`${activeCompanyId}_routes`];
            if (routesDoc && Array.isArray(routesDoc.routes)) {
                setRoutes(routesDoc.routes);
            } else if (activeCompanyId && activeTruckId) {
                const truckRoutesDoc = cDataMap[`${activeCompanyId}_${activeTruckId}_routes`];
                if (truckRoutesDoc && Array.isArray(truckRoutesDoc.routes)) {
                    setRoutes(truckRoutesDoc.routes);
                }
            }

            // Saved Tracking Routes
            const trackingRoutesDoc = cDataMap[`saved_tracking_routes_${activeCompanyId}`];
            if (trackingRoutesDoc && trackingRoutesDoc.routes) {
                setSavedTrackingRoutes(trackingRoutesDoc.routes);
            }

            setIsDataLoading(false);
            setDataError(null);
            return;
        }

        // Only establish Firestore snapshot listeners if we have an active, authenticated user session
        if (!currentSession?.username || !activeCompanyId) {
            setIsDataLoading(false);
            return;
        }

        // RESET DATA STATES ON COMPANY CHANGE (Isolation)
        setTrips([]);
        setAllCompanyTrips([]);
        setFuelRecords([]);
        setAllCompanyFuelRecords([]);
        setMaintenanceRecords([]);
        setAllCompanyMaintenance([]);
        setPaymentRecords([]);
        setAllCompanyPayments([]);
        setMaintenanceFolders([]);
        setAllCompanyFolders([]);
        setAdminLog([]);
        setPendingUsers([]);
        setApprovedUsers([]);
        setPenalties([]);
        setAllCompanyPenalties([]);
        setInvoices([]);
        setShoppingItems([]);
        setAllCompanyShopping([]);
        setSpareParts([]);
        setMechanics([]);
        setGeofences([]);
        setManualSplits([]);
        setManualMerges([]);
        setManualDeletes([]);
        setCustomRouteNames({});
        setDocs({});
        setPayouts([]);
        setAllCompanyPayouts([]);
        setPremiums([]);
        
        // Defaults for non-existing company docs
        const isInaner = activeCompanyId === 'inaner_logistics';
        setSparePartCategories(['Yağ', 'Filtre', 'Kayış', 'Balata', 'Aydınlatma', 'Lastik', 'Genel']);
        setMaintenanceTypes(['Periyodik Bakım', 'Lastik', 'Motor', 'Fren', 'Şanzıman', 'Elektrik', 'Kaporta', 'Diğer']);
        setPeriodicMaintenanceItems(isInaner ? [
            { id: '1', name: 'Motor Yağı', intervalKm: 40000, warningKm: 2000 },
            { id: '2', name: 'Şanzıman Yağı', intervalKm: 80000, warningKm: 5000 },
            { id: '3', name: 'Hava Filtresi', intervalKm: 20000, warningKm: 1000 }
        ] : []); // Other companies start fresh or with empty templates

        // Önbellekten Hızlı Başlatma (Cache-First: 0ms Açılış & Kota Koruma)
        const cacheKey = `inaner_cache_${activeCompanyId}`;
        let hasCache = false;
        try {
            const rawCache = localStorage.getItem(cacheKey);
            if (rawCache) {
                const parsed = JSON.parse(rawCache);
                if (parsed && typeof parsed === 'object') {
                    if (Array.isArray(parsed.trips) && parsed.trips.length > 0) {
                        setAllCompanyTrips(parsed.trips);
                        setTrips(parsed.trips.filter(d => !activeTruckId || d.truckId === activeTruckId));
                        hasCache = true;
                    }
                    if (Array.isArray(parsed.fuel)) {
                        setAllCompanyFuelRecords(parsed.fuel);
                        setFuelRecords(parsed.fuel.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                    if (Array.isArray(parsed.maintenance)) {
                        setAllCompanyMaintenance(parsed.maintenance);
                        setMaintenanceRecords(parsed.maintenance.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                    if (Array.isArray(parsed.payments)) {
                        setAllCompanyPayments(parsed.payments);
                        setPaymentRecords(parsed.payments.filter(d => !activeTruckId || d.truckId === activeTruckId || !d.truckId || d.category === 'SGK & Vergi' || d.subCategory === 'sgk'));
                    }
                    if (Array.isArray(parsed.penalties)) {
                        setAllCompanyPenalties(parsed.penalties);
                        setPenalties(parsed.penalties.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                    if (Array.isArray(parsed.invoices)) setInvoices(parsed.invoices);
                    if (Array.isArray(parsed.folders)) {
                        setAllCompanyFolders(parsed.folders);
                        setMaintenanceFolders(parsed.folders.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                    if (Array.isArray(parsed.payouts)) {
                        setAllCompanyPayouts(parsed.payouts);
                        setPayouts(parsed.payouts.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                    if (Array.isArray(parsed.shopping)) {
                        setAllCompanyShopping(parsed.shopping);
                        setShoppingItems(parsed.shopping.filter(d => !activeTruckId || d.truckId === activeTruckId));
                    }
                }
            }
        } catch (e) {
            console.warn("Önbellek okuma atlandı:", e);
        }

        setIsDataLoading(!hasCache);

        const safetyTimer = setTimeout(() => {
            setIsDataLoading(false);
        }, 2000);

        const unsubs = [];
        const isAdminSession = currentSession?.role === 'super_admin' || currentSession?.role === 'company_admin' || currentSession?.role === 'admin';

        setDataError(null);

        // Önbelleğe debounced yazma fonksiyonu (kota ve performans koruması)
        const saveCacheDebounced = (() => {
            let timer = null;
            return (chunk) => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    try {
                        const existingRaw = localStorage.getItem(cacheKey);
                        const existing = existingRaw ? JSON.parse(existingRaw) : {};
                        localStorage.setItem(cacheKey, JSON.stringify({ ...existing, ...chunk }));
                    } catch (_) {}
                }, 1000);
            };
        })();

        const handleSnapError = (colName) => (error) => {
            console.warn(`[Firestore] ${colName} dinleme uyarısı (Önbellek korundu):`, error?.message || error);
            setIsDataLoading(false);
        };

        // Helper function for sorting by date and createdAt
        const sortData = (data) => data.sort((a, b) => {
            const dateDiff = new Date(b.date) - new Date(a.date);
            if (dateDiff !== 0) return dateDiff;
            return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
        });

        // 1. Trips config
        unsubs.push(onSnapshot(query(collection(db, 'trips'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const allTripsData = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const sorted = sortData([...allTripsData]);
            setAllCompanyTrips(sorted);
            saveCacheDebounced({ trips: sorted });
        }, handleSnapError('trips')));

        // 2. Fuel config
        unsubs.push(onSnapshot(query(collection(db, 'fuel'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const allFuelData = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const sorted = sortData([...allFuelData]);
            setAllCompanyFuelRecords(sorted);
            saveCacheDebounced({ fuel: sorted });
        }, handleSnapError('fuel')));

        // 3. Maintenance config
        unsubs.push(onSnapshot(query(collection(db, 'maintenance'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const sorted = sortData(data);
            setAllCompanyMaintenance(sorted);
            saveCacheDebounced({ maintenance: sorted });
        }, handleSnapError('maintenance')));

        // 4. Payments config
        unsubs.push(onSnapshot(query(collection(db, 'payments'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const sorted = sortData(data);
            setAllCompanyPayments(sorted);
            saveCacheDebounced({ payments: sorted });
        }, handleSnapError('payments')));

        // 5. Penalties config
        unsubs.push(onSnapshot(query(collection(db, 'penalties'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const sorted = sortData(data);
            setAllCompanyPenalties(sorted);
            saveCacheDebounced({ penalties: sorted });
        }, handleSnapError('penalties')));

        // 6. Maintenance Folders config
        unsubs.push(onSnapshot(query(collection(db, 'maintenance_folders'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .sort((a, b) => {
                    const endDiff = new Date(b.endDate || 0) - new Date(a.endDate || 0);
                    if (endDiff !== 0) return endDiff;
                    const startDiff = new Date(b.startDate || 0) - new Date(a.startDate || 0);
                    if (startDiff !== 0) return startDiff;
                    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                });
            setAllCompanyFolders(data);
            saveCacheDebounced({ folders: data });
        }, handleSnapError('maintenance_folders')));

        // 7. AdminLogs config (Admin Only)
        if (isAdminSession) {
            unsubs.push(onSnapshot(query(
                collection(db, 'admin_logs'), 
                where('companyId', '==', activeCompanyId),
                orderBy('timestamp', 'desc'),
                limit(100)
            ), (snapshot) => {
                const data = snapshot.docs.map(docSnap => {
                    const raw = docSnap.data();
                    if (raw.action === 'FATURA_SIL_ENGELLENDI' && raw.meta?.table) {
                        const cleanMeta = { ...raw.meta };
                        delete cleanMeta.table;
                        delete cleanMeta.id;
                        return { ...raw, action: 'FATURA_KORUMA_ENGELI', meta: cleanMeta, id: docSnap.id };
                    }
                    return { ...raw, id: docSnap.id };
                }).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                setAdminLog(data);
            }));
        } else {
            setAdminLog([]);
        }

        // 8. Invoices config
        unsubs.push(onSnapshot(query(collection(db, 'invoices'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .filter(d => !d.deleted)
                .sort((a, b) => {
                    const endDiff = new Date(b.endDate || 0) - new Date(a.endDate || 0);
                    if (endDiff !== 0) return endDiff;
                    const startDiff = new Date(b.startDate || 0) - new Date(a.startDate || 0);
                    if (startDiff !== 0) return startDiff;
                    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                });
            setInvoices(data);
        }));

        // 8.5 Payouts config
        unsubs.push(onSnapshot(query(collection(db, 'payouts'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .sort((a, b) => {
                    const endDiff = new Date(b.endDate || 0) - new Date(a.endDate || 0);
                    if (endDiff !== 0) return endDiff;
                    const startDiff = new Date(b.startDate || 0) - new Date(a.startDate || 0);
                    if (startDiff !== 0) return startDiff;
                    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                });
            setAllCompanyPayouts(data);
        }));

        // 9. Users config (Admin Only)
        if (isAdminSession) {
            unsubs.push(onSnapshot(query(collection(db, 'pending_users'), where('companyId', '==', activeCompanyId)), (snapshot) => {
                setPendingUsers(snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id })));
            }));
        } else {
            setPendingUsers([]);
        }

        unsubs.push(onSnapshot(query(collection(db, 'approved_users'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const list = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            setApprovedUsers(list);
            const myDoc = list.find(u => (currentSession?.uid && u.id === currentSession.uid) || (currentSession?.username && u.username?.toLowerCase() === currentSession.username.toLowerCase()));
            if (myDoc && myDoc.role && myDoc.role !== currentSession?.role) {
                localStorage.setItem('tir_current_role', myDoc.role);
                setCurrentSession(prev => prev ? { ...prev, role: myDoc.role } : prev);
            }
        }));

        // 10. Spare Parts config
        unsubs.push(onSnapshot(query(collection(db, 'spare_parts'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .filter(d => !d.deleted)
                .sort((a, b) => {
                    const endDiff = new Date(b.endDate || 0) - new Date(a.endDate || 0);
                    if (endDiff !== 0) return endDiff;
                    const startDiff = new Date(b.startDate || 0) - new Date(a.startDate || 0);
                    if (startDiff !== 0) return startDiff;
                    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
                });
            setSpareParts(data);
        }));

        // 11. Mechanics config
        unsubs.push(onSnapshot(query(collection(db, 'mechanics'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .filter(d => !d.deleted);
            setMechanics(data);
        }));

        // 11.5 Shopping List config
        unsubs.push(onSnapshot(query(collection(db, 'shopping_list'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                .sort((a, b) => (a.order || 0) - (b.order || 0));
            setAllCompanyShopping(data);
        }));

        // 11.6 Geofences config
        unsubs.push(onSnapshot(query(collection(db, 'geofences'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            setGeofences(data);
        }));

        // 11.7 Manual Splits config
        unsubs.push(onSnapshot(query(collection(db, 'manual_splits'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => doc.data().timestamp);
            setManualSplits(data);
        }));

        // 11.8 Manual Merges config
        unsubs.push(onSnapshot(query(collection(db, 'manual_merges'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => doc.data().timestamp);
            setManualMerges(data);
        }));

        // 11.9 Manual Deletes config
        unsubs.push(onSnapshot(query(collection(db, 'manual_deletes'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => doc.data().timestamp);
            setManualDeletes(data);
        }));

        // 11.8 Custom Route Names
        unsubs.push(onSnapshot(query(collection(db, 'custom_route_names'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const map = {};
            snapshot.docs.forEach(doc => {
                map[doc.data().timestamp] = doc.data().name;
            });
            setCustomRouteNames(map);
        }));

        // 11.9 Company Notifications config
        const targetNotifCompany = activeCompanyId || currentSession?.companyId || 'inaner_logistics';
        const allowedNotifTargets = Array.from(new Set([targetNotifCompany, 'all']));
        unsubs.push(onSnapshot(query(collection(db, 'company_notifications'), where('companyId', 'in', allowedNotifTargets)), (snapshot) => {
            const list = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            const seen = new Set();
            const unique = [];
            list.forEach(item => {
                if (!seen.has(item.id)) {
                    seen.add(item.id);
                    unique.push(item);
                }
            });
            unique.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            setCompanyNotifications(unique);
        }, (err) => {
            console.warn('company_notifications in-query subscription error:', err);
            unsubs.push(onSnapshot(collection(db, 'company_notifications'), (snap) => {
                const list = snap.docs.map(doc => ({ ...doc.data(), id: doc.id }))
                    .filter(d => !d.companyId || d.companyId === targetNotifCompany || d.companyId === 'inaner_logistics' || d.companyId === 'all');
                list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
                setCompanyNotifications(list);
            }, (e2) => console.warn('fallback company_notifications error:', e2)));
        }));

        // 11.10 Personnel config (Birincil kaynak: personnel koleksiyonu; eski company_data/info ile ezilmez)
        let hasCollectionPersonnel = false;
        unsubs.push(onSnapshot(query(collection(db, 'personnel'), where('companyId', '==', activeCompanyId)), (snapshot) => {
            const data = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
            data.sort((a, b) => (a.fullName || '').localeCompare(b.fullName || '', 'tr'));
            if (data.length > 0) {
                hasCollectionPersonnel = true;
                setPersonnelList(data);
            } else {
                hasCollectionPersonnel = false;
            }
        }, (err) => {
            console.warn('Personnel collection listener info (company_data fallback active):', err?.message || err);
        }));

        // 13. System Info and Defaults config
        unsubs.push(onSnapshot(doc(db, 'company_data', activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`), (docSnapshot) => {
            if (docSnapshot.exists()) {
                const data = docSnapshot.data();
                if (data.vehicleInfo) setVehicleInfo(prev => ({ ...prev, ...data.vehicleInfo }));
                if (data.defaultInvoiceGroupingMode) setInvoiceGroupingMode(data.defaultInvoiceGroupingMode);

                if (!hasCollectionPersonnel && data.personnelList && Array.isArray(data.personnelList)) {
                    setPersonnelList(data.personnelList);
                }

                if (data.drivers) setDrivers(data.drivers);
                else setDrivers([]);
 
                if (data.dailyNotes) setDailyNotes(data.dailyNotes);
                else setDailyNotes({});

                if (data.sparePartCategories && data.sparePartCategories.length > 0) {
                    setSparePartCategories(data.sparePartCategories);
                } else {
                    setSparePartCategories(['Yağ', 'Filtre', 'Kayış', 'Balata', 'Aydınlatma', 'Lastik', 'Genel']);
                }

                if (data.maintenanceTypes && data.maintenanceTypes.length > 0) {
                    setMaintenanceTypes(data.maintenanceTypes);
                } else {
                    setMaintenanceTypes(['Periyodik Bakım', 'Lastik', 'Motor', 'Fren', 'Şanzıman', 'Elektrik', 'Kaporta', 'Diğer']);
                }

                if (data.periodicMaintenanceItems !== undefined) {
                    setPeriodicMaintenanceItems(data.periodicMaintenanceItems);
                } else {
                    const isInaner = activeCompanyId === 'inaner_logistics';
                    setPeriodicMaintenanceItems(isInaner ? [
                        { id: '1', name: 'Motor Yağı', intervalKm: 40000, warningKm: 2000 },
                        { id: '2', name: 'Şanzıman Yağı', intervalKm: 80000, warningKm: 5000 },
                        { id: '3', name: 'Hava Filtresi', intervalKm: 20000, warningKm: 1000 }
                    ] : []);
                }

                if (data.premiums !== undefined) {
                    setPremiums(data.premiums);
                } else {
                    setPremiums([
                        { id: 'prim_kisa', name: 'Kısa Yol Primi', type: 'fixed', amount: 300 },
                        { id: 'prim_uzun', name: 'Uzun Yol Primi', type: 'fixed', amount: 600 }
                    ]);
                }

                if (data.routeHistory) {
                    setRouteHistory(data.routeHistory);
                } else {
                    setRouteHistory({});
                }
            } else {
                setRouteHistory({});
                const isInaner = activeCompanyId === 'inaner_logistics';
                setDrivers([]);
                setSparePartCategories(['Yağ', 'Filtre', 'Kayış', 'Balata', 'Aydınlatma', 'Lastik', 'Genel']);
                setMaintenanceTypes(['Periyodik Bakım', 'Lastik', 'Motor', 'Fren', 'Şanzıman', 'Elektrik', 'Kaporta', 'Diğer']);
                setPeriodicMaintenanceItems(isInaner ? [
                    { id: '1', name: 'Motor Yağı', intervalKm: 40000, warningKm: 2000 },
                    { id: '2', name: 'Şanzıman Yağı', intervalKm: 80000, warningKm: 5000 },
                    { id: '3', name: 'Hava Filtresi', intervalKm: 20000, warningKm: 1000 }
                ] : []);
                setPremiums([
                    { id: 'prim_kisa', name: 'Kısa Yol Primi', type: 'fixed', amount: 300 },
                    { id: 'prim_uzun', name: 'Uzun Yol Primi', type: 'fixed', amount: 600 }
                ]);
                setDraftInvoice(null);
            }
            setDataError(null);
            setIsDataLoading(false); // Finished loading essential config
        }, (error) => {
            console.error("Firebase Listener Error:", error);
            if (error.code === 'permission-denied') {
                setDataError("Veritabanı erişim izni reddedildi. Yetkiniz olmayan bir sayfaya erişmeye çalışıyor olabilirsiniz. Lütfen sistem yöneticinizle iletişime geçin.");
            } else {
                setDataError("Sunucu bağlantısında bir sorun oluştu. Lütfen bağlantınızı kontrol edip tekrar deneyin.");
            }
            setIsDataLoading(false);
        }));

        // 13.5. Commercial Routes config (Şirket Geneli Ortak Güzergah Hafızası)
        if (activeCompanyId) {
            unsubs.push(onSnapshot(doc(db, 'company_data', `${activeCompanyId}_routes`), async (docSnapshot) => {
                if (docSnapshot.exists() && Array.isArray(docSnapshot.data().routes) && docSnapshot.data().routes.length > 0) {
                    setRoutes(docSnapshot.data().routes);
                } else {
                    // Şirket düzeyinde henüz rota dökümanı yoksa veya boşsa, mevcut araç dökümanlarını tara ve aktar
                    let fallbackRoutes = [];
                    if (Array.isArray(trucks) && trucks.length > 0) {
                        for (const t of trucks) {
                            if (t.id) {
                                try {
                                    const otherTruckSnap = await getDoc(doc(db, 'company_data', `${activeCompanyId}_${t.id}_routes`));
                                    if (otherTruckSnap.exists() && Array.isArray(otherTruckSnap.data().routes) && otherTruckSnap.data().routes.length > 0) {
                                        fallbackRoutes = otherTruckSnap.data().routes;
                                        break;
                                    }
                                } catch (e) {
                                    console.warn("Diğer araç rota kontrolü:", e);
                                }
                            }
                        }
                    }

                    if (fallbackRoutes.length > 0) {
                        setRoutes(fallbackRoutes);
                        try {
                            await setDoc(doc(db, 'company_data', `${activeCompanyId}_routes`), { routes: fallbackRoutes }, { merge: true });
                        } catch (err) {
                            console.error("Ortak rota senkronizasyon hatası:", err);
                        }
                    } else {
                        setRoutes([]);
                    }
                }
            }));
        } else {
            setRoutes([]);
        }

        // 13.6. Saved Tracking Routes (Company-Wide)
        if (activeCompanyId) {
            unsubs.push(onSnapshot(doc(db, 'company_data', `saved_tracking_routes_${activeCompanyId}`), (docSnapshot) => {
                if (docSnapshot.exists() && docSnapshot.data().routes) {
                    setSavedTrackingRoutes(docSnapshot.data().routes);
                } else {
                    setSavedTrackingRoutes([]);
                }
            }));
        } else {
            setSavedTrackingRoutes([]);
        }

        // 14. Presence config (Yalnızca Yönetici oturumlarında dinlenir - kota tasarrufu)
        if (isAdminSession) {
            unsubs.push(onSnapshot(collection(db, 'presence'), (snapshot) => {
                const now = new Date();
                const active = snapshot.docs
                    .map(doc => ({ ...doc.data(), id: doc.id }))
                    .filter(u => {
                        const last = new Date(u.lastActive);
                        return (now - last) < 10 * 60 * 1000;
                    });
                setOnlineUsers(active);
            }));
        } else {
            setOnlineUsers([]);
        }

        return () => {
            clearTimeout(safetyTimer);
            unsubs.forEach(unsub => unsub());
        };
    }, [currentSession?.username, activeCompanyId]);

    // ─── AKTİF ARAÇ FİLTRELEME (İZOLE VE HIZLI GÜNCELLEME) ───
    useEffect(() => {
        setTrips(allCompanyTrips.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyTrips]);

    useEffect(() => {
        setFuelRecords(allCompanyFuelRecords.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyFuelRecords]);

    useEffect(() => {
        setMaintenanceRecords(allCompanyMaintenance.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyMaintenance]);

    useEffect(() => {
        setPaymentRecords(allCompanyPayments.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId || !d.truckId || d.category === 'SGK & Vergi' || d.subCategory === 'sgk')));
    }, [activeTruckId, allCompanyPayments]);

    useEffect(() => {
        setPenalties(allCompanyPenalties.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyPenalties]);

    useEffect(() => {
        setMaintenanceFolders(allCompanyFolders.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyFolders]);

    useEffect(() => {
        setPayouts(allCompanyPayouts.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyPayouts]);

    useEffect(() => {
        setShoppingItems(allCompanyShopping.filter(d => !d.deleted && (!activeTruckId || d.truckId === activeTruckId)));
    }, [activeTruckId, allCompanyShopping]);

    // ─── AKTİF ARAÇ DÖKÜMANLARI (YALNIZCA 2 TEKİL BELGE DİNLENİR: DOCS & DRAFT) ───
    useEffect(() => {
        if (typeof window !== 'undefined' && window.__INANER_OFFLINE_DB__) {
            const offDb = window.__INANER_OFFLINE_DB__;
            const cDataMap = {};
            if (offDb.company_data && Array.isArray(offDb.company_data)) {
                offDb.company_data.forEach(d => { cDataMap[d.id] = d; });
            }
            if (activeCompanyId && activeTruckId) {
                setDocs(cDataMap[`${activeCompanyId}_${activeTruckId}_docs`] || {});
                const draftDoc = cDataMap[`${activeCompanyId}_${activeTruckId}_draft`];
                setDraftInvoice(draftDoc?.draftInvoice || null);
            } else {
                setDocs({});
                setDraftInvoice(null);
            }
            return;
        }

        if (!currentSession?.username || !activeCompanyId || !activeTruckId) {
            setDocs({});
            setDraftInvoice(null);
            return;
        }

        const unsubs = [];
        unsubs.push(onSnapshot(doc(db, 'company_data', `${activeCompanyId}_${activeTruckId}_docs`), (docSnapshot) => {
            if (docSnapshot.exists()) {
                setDocs(docSnapshot.data() || {});
            } else {
                setDocs({});
            }
        }));

        unsubs.push(onSnapshot(doc(db, 'company_data', `${activeCompanyId}_${activeTruckId}_draft`), (docSnapshot) => {
            if (docSnapshot.exists() && docSnapshot.data().draftInvoice) {
                setDraftInvoice(docSnapshot.data().draftInvoice);
            } else {
                setDraftInvoice(null);
            }
        }));

        return () => {
            unsubs.forEach(unsub => unsub());
        };
    }, [currentSession?.username, activeCompanyId, activeTruckId]);

    // Heartbeat Effect
    useEffect(() => {
        if (!currentSession?.username || !currentSession?.presenceId) return;

        const updatePresence = async () => {
            try {
                const presenceDoc = doc(db, 'presence', `${currentSession.username}_${currentSession.presenceId}`);
                await setDoc(presenceDoc, {
                    username: currentSession.username,
                    role: currentSession.role || 'user',
                    lastActive: new Date().toISOString(),
                    ip: currentSession.ip || 'Bilinmiyor',
                    device: currentSession.device || 'PC',
                    location: currentSession.location || 'Bilinmiyor',
                    rawDevice: currentSession.rawDevice || 'Bilinmiyor',
                    screen: currentSession.screen || 'Bilinmiyor',
                    cores: currentSession.cores || 'Bilinmiyor',
                    tz: currentSession.tz || 'Bilinmiyor',
                    lang: currentSession.lang || 'Bilinmiyor',
                    isKnownDevice: !!currentSession.isKnownDevice,
                    vpnRisk: !!currentSession.vpnRisk,
                    incognitoRisk: !!currentSession.incognitoRisk,
                    sessionStart: currentSession.sessionStart || new Date().toISOString()
                }, { merge: true });
            } catch { /* empty */ }
        };

        updatePresence();
        const timer = setInterval(updatePresence, 300000); // 5 dakikada bir guncelle (kota optimizasyonu)

        const handleUnload = () => {
            // Tarayıcı kapanırken olabildiğince hızlı silmeye çalış
            if (currentSession?.username && currentSession?.presenceId) {
                const presenceDoc = doc(db, 'presence', `${currentSession.username}_${currentSession.presenceId}`);
                deleteDoc(presenceDoc).catch(() => {});
            }
        };
        window.addEventListener('beforeunload', handleUnload);

        return () => {
            clearInterval(timer);
            window.removeEventListener('beforeunload', handleUnload);
        };
    }, [currentSession?.username, currentSession?.presenceId]);

    // Firebase'e veri yazan Admin Log
    const addLog = async (action, detail, meta = null, overrideUser = null) => {
        const user = overrideUser || localStorage.getItem('tir_current_user') || 'kenan';
        const entry = { timestamp: new Date().toISOString(), action, detail, user, meta, companyId: activeCompanyId };
        try {
            await addDoc(collection(db, 'admin_logs'), entry);
        } catch { /* empty */ }
    };

    const addTrip = async (trip) => {
        await addDoc(collection(db, 'trips'), {
            ...trip,
            companyId: activeCompanyId,
            truckId: activeTruckId,
            deleted: false,
            createdAt: new Date().toISOString()
        });
        addLog('SEFER_EKLE', `${trip.from} → ${trip.to} | ${trip.tonnage}t`);
    };

    const deleteTrip = async (id) => {
        const trip = trips.find(t => t.id === id);
        if (trip) {
            await updateDoc(doc(db, 'trips', id), { deleted: true });
            addLog('SEFER_SİL', `${trip.from} → ${trip.to} | ${trip.date}`, { table: 'trips', id, record: trip });
        }
    };

    const editTrip = async (id, updates) => {
        const trip = trips.find(t => t.id === id);
        await updateDoc(doc(db, 'trips', id), updates);
        let detail = 'Sefer güncellendi';
        if (trip) {
            const parts = [];
            if (updates.price !== undefined && updates.price !== trip.price) parts.push(`Tutar: ${Number(trip.price).toLocaleString('tr-TR')} ₺ → ${Number(updates.price).toLocaleString('tr-TR')} ₺`);
            if (updates.from !== undefined || updates.to !== undefined) parts.push(`Güzergah: ${updates.from || trip.from} → ${updates.to || trip.to}`);
            if (updates.tonnage !== undefined && updates.tonnage !== trip.tonnage) parts.push(`Tonaj: ${trip.tonnage}t → ${updates.tonnage}t`);
            detail = `${trip.from || ''} → ${trip.to || ''} seferi: ${parts.length > 0 ? parts.join(' | ') : 'Düzenlendi'}`;
        }
        addLog('SEFER_DUZENLE', detail, { table: 'trips', id, before: trip ? { from: trip.from, to: trip.to, price: trip.price, tonnage: trip.tonnage, date: trip.date } : null, after: updates });
    };

    const addFuel = async (record) => {
        await addDoc(collection(db, 'fuel'), {
            ...record,
            companyId: activeCompanyId,
            truckId: activeTruckId,
            deleted: false,
            createdAt: new Date().toISOString()
        });
        addLog('MAZOT_EKLE', `${record.station} | ${record.liters}L`);
    };

    const deleteFuel = async (id) => {
        const rec = fuelRecords.find(r => r.id === id);
        if (rec) {
            await updateDoc(doc(db, 'fuel', id), { deleted: true });
            addLog('MAZOT_SİL', `${rec.station} | ${rec.date}`, { table: 'fuel', id, record: rec });
        }
    };

    const editFuel = async (id, updates) => {
        const rec = fuelRecords.find(r => r.id === id);
        await updateDoc(doc(db, 'fuel', id), updates);
        let detail = 'Mazot fişi güncellendi';
        if (rec) {
            const parts = [];
            if (updates.price !== undefined && updates.price !== rec.price) parts.push(`Tutar: ${Number(rec.price).toLocaleString('tr-TR')} ₺ → ${Number(updates.price).toLocaleString('tr-TR')} ₺`);
            if (updates.liters !== undefined && updates.liters !== rec.liters) parts.push(`Litre: ${rec.liters}L → ${updates.liters}L`);
            if (updates.station && updates.station !== rec.station) parts.push(`İstasyon: ${updates.station}`);
            detail = `${rec.station || 'İstasyon'}: ${parts.length > 0 ? parts.join(' | ') : 'Düzenlendi'}`;
        }
        addLog('MAZOT_DUZENLE', detail, { table: 'fuel', id, before: rec ? { station: rec.station, liters: rec.liters, price: rec.price, date: rec.date } : null, after: updates });
    };

    const addMaintenance = async (record) => {
        await addDoc(collection(db, 'maintenance'), {
            ...record,
            companyId: activeCompanyId,
            truckId: activeTruckId,
            deleted: false,
            createdAt: new Date().toISOString()
        });
        addLog('BAKIM_EKLE', `${record.type} | ₺${record.cost}`);
    };

    const deleteMaintenance = async (id) => {
        const rec = maintenanceRecords.find(r => r.id === id);
        if (rec) {
            await updateDoc(doc(db, 'maintenance', id), { deleted: true });
            addLog('BAKIM_SİL', `${rec.type} | ${rec.date}`, { table: 'maintenance', id, record: rec });
        }
    };

    const updateMaintenance = async (id, updatedFields) => {
        const rec = maintenanceRecords.find(r => r.id === id);
        await updateDoc(doc(db, 'maintenance', id), updatedFields);
        let detail = updatedFields.description || 'Bakım güncellendi';
        if (rec && updatedFields.cost !== undefined && updatedFields.cost !== rec.cost) {
            detail = `${rec.type || 'Bakım'}: ${Number(rec.cost).toLocaleString('tr-TR')} ₺ → ${Number(updatedFields.cost).toLocaleString('tr-TR')} ₺`;
        }
        addLog('BAKIM_GUNCELLE', detail, { table: 'maintenance', id, before: rec ? { type: rec.type, cost: rec.cost, description: rec.description, date: rec.date } : null, after: updatedFields });
    };

    const addPayment = async (record) => {
        await addDoc(collection(db, 'payments'), {
            ...record,
            companyId: activeCompanyId,
            truckId: record.truckId !== undefined ? record.truckId : activeTruckId,
            deleted: false,
            createdAt: new Date().toISOString()
        });
        addLog('ODEME_EKLE', `${record.type} | ₺${record.amount}`);
    };

    const deletePayment = async (id) => {
        const rec = paymentRecords.find(r => r.id === id);
        if (rec) {
            await updateDoc(doc(db, 'payments', id), { deleted: true });
            addLog('ODEME_SIL', `${rec.type} | ₺${rec.amount} | ${rec.date}`, { table: 'payments', id, record: rec });
        }
    };

    const updatePayment = async (id, updatedFields) => {
        const rec = paymentRecords.find(r => r.id === id);
        await updateDoc(doc(db, 'payments', id), updatedFields);
        let detail = updatedFields.description || 'Ödeme güncellendi';
        if (rec && updatedFields.amount !== undefined && updatedFields.amount !== rec.amount) {
            detail = `${rec.type || 'Ödeme'}: ${Number(rec.amount).toLocaleString('tr-TR')} ₺ → ${Number(updatedFields.amount).toLocaleString('tr-TR')} ₺ (${updatedFields.description || rec.description || ''})`;
        }
        addLog('ODEME_GUNCELLE', detail, { table: 'payments', id, before: rec ? { type: rec.type, amount: rec.amount, description: rec.description, date: rec.date } : null, after: updatedFields });
    };

    const updateVehicleInfo = async (newInfo) => {
        const nextInfo = { ...vehicleInfo, ...newInfo };
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { vehicleInfo: nextInfo }, { merge: true });
        addLog('ARAC_GUNCELLE', 'Araç bilgileri güncellendi');
    };

    const updateDrivers = async (newDrivers) => {
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { drivers: newDrivers }, { merge: true });
    };

    const updatePeriodicMaintenanceItems = async (newItems) => {
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { periodicMaintenanceItems: newItems }, { merge: true });
        addLog('SABLON_GUNCELLE', 'Periyodik bakım şablonları güncellendi');
    };

    const updateMaintenanceTypes = async (newTypes) => {
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { maintenanceTypes: newTypes }, { merge: true });
        addLog('BAKIM_TIPLERI_GUNCELLE', 'Bakım türleri güncellendi');
    };
 
    const updateDailyNote = async (dateStr, noteText) => {
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        
        if (noteText && noteText.trim()) {
            await setDoc(doc(db, 'company_data', docId), { dailyNotes: { [dateStr]: noteText.trim() } }, { merge: true });
        } else {
            await setDoc(doc(db, 'company_data', docId), { dailyNotes: { [dateStr]: deleteField() } }, { merge: true });
        }
        
        addLog('NOT_GUNCELLE', `${dateStr} tarihli operasyon notu güncellendi`);
    };

    const addSparePartCategory = async (newCategory) => {
        if (!sparePartCategories.includes(newCategory)) {
            const newCats = [...sparePartCategories, newCategory];
            const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
            await setDoc(doc(db, 'company_data', docId), { sparePartCategories: newCats }, { merge: true });
            addLog('KATEGORI_EKLE', 'Yeni stok kategorisi eklendi');
        }
    };

    const addSparePart = async (part) => {
        try {
            await addDoc(collection(db, 'spare_parts'), { ...part, companyId: activeCompanyId, createdAt: new Date().toISOString() });
            addLog('STOK_EKLE', `${part.name} stoğa eklendi`);
        } catch { /* empty */ }
    };

    const updateSparePart = async (id, part) => {
        try {
            await updateDoc(doc(db, 'spare_parts', id), part);
            addLog('STOK_GUNCELLE', `${part.name} stoğu güncellendi`);
        } catch { /* empty */ }
    };

    const deleteSparePart = async (id, partName) => {
        try {
            const part = spareParts.find(p => p.id === id);
            await updateDoc(doc(db, 'spare_parts', id), { deleted: true });
            addLog('STOK_SIL', `${partName || part?.name || 'Parça'} stoktan silindi`, { table: 'spare_parts', id, record: part });
        } catch { /* empty */ }
    };

    const addMechanic = async (mechanic) => {
        await addDoc(collection(db, 'mechanics'), { ...mechanic, companyId: activeCompanyId, createdAt: new Date().toISOString() });
        addLog('TAMIRCI_EKLE', `${mechanic.name || mechanic.shopName}`);
    };

    const deleteMechanic = async (id, name) => {
        try {
            const mech = mechanics.find(m => m.id === id);
            await updateDoc(doc(db, 'mechanics', id), { deleted: true });
            addLog('TAMIRCI_SIL', name || mech?.name || 'Tamirci', { table: 'mechanics', id, record: mech });
        } catch { /* empty */ }
    };

    const updateMechanic = async (id, updatedFields) => {
        const mech = mechanics.find(m => m.id === id);
        await updateDoc(doc(db, 'mechanics', id), updatedFields);
        addLog('TAMIRCI_GUNCELLE', updatedFields.name || updatedFields.shopName || 'Tamirci', { table: 'mechanics', id, before: mech, after: updatedFields });
    };

    const addMaintenanceFolder = async (folder) => {
        await addDoc(collection(db, 'maintenance_folders'), { ...folder, companyId: activeCompanyId, truckId: activeTruckId, createdAt: new Date().toISOString() });
        addLog('KLASOR_EKLE', `${folder.name} klasörü oluşturuldu`);
    };

    const updateMaintenanceFolder = async (id, data) => {
        await updateDoc(doc(db, 'maintenance_folders', id), data);
    };

    const deleteMaintenanceFolder = async (id, folderName) => {
        try {
            const folder = (maintenanceFolders || []).find(f => f.id === id);
            await updateDoc(doc(db, 'maintenance_folders', id), { deleted: true });
            addLog('KLASOR_SİL', `${folderName || folder?.name || 'Klasör'} klasörü silindi`, { table: 'maintenance_folders', id, record: folder });
        } catch { /* empty */ }
    };

    const getCompanyRoutesDocId = () => `${activeCompanyId}_routes`;
    const getTruckRoutesDocId = () => activeTruckId ? `${activeCompanyId}_${activeTruckId}_routes` : null;

    const addRoute = async (route) => {
        const nextRoutes = [{ ...route, id: Date.now() }, ...routes];
        await setDoc(doc(db, 'company_data', getCompanyRoutesDocId()), { routes: nextRoutes }, { merge: true });
        if (getTruckRoutesDocId()) {
            try {
                await setDoc(doc(db, 'company_data', getTruckRoutesDocId()), { routes: nextRoutes }, { merge: true });
            } catch (err) {
                console.warn("Truck routes sync fallback:", err);
            }
        }
        addLog('ROTA_EKLE', `${route.from} → ${route.to}`);
    };

    const deleteRoute = async (id) => {
        const nextRoutes = routes.filter(r => r.id !== id);
        await setDoc(doc(db, 'company_data', getCompanyRoutesDocId()), { routes: nextRoutes }, { merge: true });
        if (getTruckRoutesDocId()) {
            try {
                await setDoc(doc(db, 'company_data', getTruckRoutesDocId()), { routes: nextRoutes }, { merge: true });
            } catch (err) {
                console.warn("Truck routes sync fallback:", err);
            }
        }
        addLog('ROTA_SIL', `Rota silindi`);
    };

    const updateRoute = async (id, updatedFields) => {
        const nextRoutes = routes.map(r => r.id === id ? { ...r, ...updatedFields } : r);
        await setDoc(doc(db, 'company_data', getCompanyRoutesDocId()), { routes: nextRoutes }, { merge: true });
        if (getTruckRoutesDocId()) {
            try {
                await setDoc(doc(db, 'company_data', getTruckRoutesDocId()), { routes: nextRoutes }, { merge: true });
            } catch (err) {
                console.warn("Truck routes sync fallback:", err);
            }
        }
        addLog('ROTA_GUNCELLE', `Rota güncellendi`);
    };

    const updateRoutePrice = async (routeId, price) => {
        const nextRoutes = routes.map(r => r.id === routeId ? { ...r, lastPrice: price } : r);
        await setDoc(doc(db, 'company_data', getCompanyRoutesDocId()), { routes: nextRoutes }, { merge: true });
        if (getTruckRoutesDocId()) {
            try {
                await setDoc(doc(db, 'company_data', getTruckRoutesDocId()), { routes: nextRoutes }, { merge: true });
            } catch (err) {
                console.warn("Truck routes sync fallback:", err);
            }
        }
    };

    const getSavedTrackingRoutesDocId = () => `saved_tracking_routes_${activeCompanyId}`;

    const addSavedTrackingRoute = async (route) => {
        const nextRoutes = [{ ...route, id: Date.now() }, ...savedTrackingRoutes];
        await setDoc(doc(db, 'company_data', getSavedTrackingRoutesDocId()), { routes: nextRoutes }, { merge: true });
        addLog('ROTA_KAYDET', `${route.name || 'İsimsiz Rota'}`);
    };

    const deleteSavedTrackingRoute = async (id) => {
        const nextRoutes = savedTrackingRoutes.filter(r => r.id !== id);
        await setDoc(doc(db, 'company_data', getSavedTrackingRoutesDocId()), { routes: nextRoutes }, { merge: true });
        addLog('KAYITLI_ROTA_SIL', `Rota silindi`);
    };

    const updateSavedTrackingRoute = async (id, updates) => {
        const nextRoutes = savedTrackingRoutes.map(r => r.id === id ? { ...r, ...updates } : r);
        await setDoc(doc(db, 'company_data', getSavedTrackingRoutesDocId()), { routes: nextRoutes }, { merge: true });
        addLog('KAYITLI_ROTA_GUNCELLE', `${updates.name || 'Rota guncellendi'}`);
    };

    const saveDraftInvoice = async (draft) => {
        if (!activeCompanyId || !activeTruckId) return;
        const docId = `${activeCompanyId}_${activeTruckId}_draft`;
        await setDoc(doc(db, 'company_data', docId), { draftInvoice: draft }, { merge: true });
    };

    const clearDraftInvoice = async () => {
        if (!activeCompanyId || !activeTruckId) return;
        const docId = `${activeCompanyId}_${activeTruckId}_draft`;
        await setDoc(doc(db, 'company_data', docId), { draftInvoice: null }, { merge: true });
    };

    // Rota Birim Fiyat Hafızasını Firebase'e Kaydetme
    const saveRouteHistory = async (newHistory) => {
        if (!activeCompanyId) return;
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { routeHistory: newHistory }, { merge: true });
        try {
            localStorage.setItem(`route_history_${activeCompanyId || 'default'}`, JSON.stringify(newHistory));
        } catch (e) { /* empty */ }
    };

    // Otomatik Geçiş: Mevcut PC'deki localStorage rota geçmişini tek seferde Firebase'e aktar
    useEffect(() => {
        if (!activeCompanyId) return;
        try {
            const stored = localStorage.getItem(`route_history_${activeCompanyId || 'default'}`);
            if (stored) {
                const localHistory = JSON.parse(stored);
                if (localHistory && typeof localHistory === 'object' && Object.keys(localHistory).length > 0) {
                    const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
                    const hasNewKeys = Object.keys(localHistory).some(k => !routeHistory || !routeHistory[k]);
                    if (hasNewKeys || !routeHistory || Object.keys(routeHistory).length === 0) {
                        const merged = { ...localHistory, ...(routeHistory || {}) };
                        setDoc(doc(db, 'company_data', docId), { routeHistory: merged }, { merge: true }).catch(console.error);
                    }
                }
            }
        } catch (e) {
            console.error("Rota geçmişi Firebase'e aktarılırken hata:", e);
        }
    }, [activeCompanyId, routeHistory]);

    const registerUser = async (userData) => {
        const entry = { ...userData, status: 'pending', requestedAt: new Date().toISOString(), companyId: activeCompanyId };
        await addDoc(collection(db, 'pending_users'), entry);
        return entry;
    };

    const callAdminApi = async (action, payload) => {
        const currentUser = auth.currentUser;
        if (!currentUser) throw new Error("İşlem yapmak için oturum açmış olmanız gerekmektedir.");
        const token = await currentUser.getIdToken(true);
        
        const response = await fetch('/api/admin-action', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ action, payload })
        });

        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            throw new Error("API geçersiz yanıt döndürdü (HTML/Text). Yerel geliştirme ortamında çalışırken lütfen 'npx vercel dev' komutu ile başlattığınızdan emin olun.");
        }

        if (!response.ok) {
            const errData = await response.json();
            throw new Error(errData.error || `Sunucu hatası: ${response.status}`);
        }
        return await response.json();
    };

    const approveUser = async (userId, role = 'şoför', assignedCompanyId = null) => {
        const finalCompanyId = assignedCompanyId || activeCompanyId;
        const user = pendingUsers.find(u => u.id === userId);
        try {
            await callAdminApi('approveUser', { uid: userId, role, assignedCompanyId: finalCompanyId });
            addLog('KULLANICI_ONAYLA', `${user?.username || 'Kullanıcı'} adlı kullanıcı '${role}' yetkisiyle onaylandı`);
        } catch (error) {
            console.warn("API ile onaylama başarısız oldu, doğrudan veritabanı üzerinden deneniyor...", error);
            try {
                const pendingDocRef = doc(db, 'pending_users', userId);
                const pendingSnap = await getDoc(pendingDocRef);
                if (!pendingSnap.exists) {
                    throw new Error("Onaylanacak bekleyen kullanıcı bulunamadı.");
                }
                const pendingData = pendingSnap.data();
                const email = `${pendingData.username}@inaner.com`;

                await setDoc(doc(db, 'approved_users', userId), {
                    username: pendingData.username,
                    firstName: pendingData.firstName || '',
                    lastName: pendingData.lastName || '',
                    fullName: pendingData.fullName || `${pendingData.firstName || ''} ${pendingData.lastName || ''}`.trim() || pendingData.username,
                    authEmail: email,
                    role,
                    companyId: finalCompanyId,
                    approvedAt: new Date().toISOString(),
                    status: 'approved'
                });

                await deleteDoc(pendingDocRef);
                addLog('KULLANICI_ONAYLA', `${user?.username || 'Kullanıcı'} adlı kullanıcı '${role}' yetkisiyle onaylandı (Yerel veritabanı üzerinden)`);
            } catch (fallbackError) {
                console.error("Doğrudan onaylama da başarısız oldu:", fallbackError);
                alert("Kullanıcı onaylanırken hata oluştu: " + error.message);
            }
        }
    };

    const addApprovedUser = async (userData) => {
        try {
            const finalCompanyId = userData.companyId || activeCompanyId;
            const result = await callAdminApi('createUser', {
                username: userData.username,
                password: userData.password,
                role: userData.role,
                companyId: finalCompanyId
            });
            addLog('KULLANICI_EKLE', `${userData.username} kullanıcısı manuel olarak '${userData.role}' yetkisiyle eklendi`);
            return { ...userData, id: result.uid, status: 'approved', companyId: finalCompanyId, approvedAt: new Date().toISOString() };
        } catch (error) {
            console.error("Kullanıcı eklenirken hata:", error);
            alert("Kullanıcı eklenirken hata oluştu: " + error.message);
            throw error;
        }
    };

    const editUser = async (userId, updates) => {
        try {
            if (updates.password) {
                await callAdminApi('updateUserPassword', { uid: userId, newPassword: updates.password });
            }
            
            const cleanUpdates = { ...updates };
            delete cleanUpdates.password;
            
            if (Object.keys(cleanUpdates).length > 0) {
                await updateDoc(doc(db, 'approved_users', userId), cleanUpdates);
            }
            addLog('KULLANICI_DUZENLE', `Kullanıcı güncellendi: ${updates.username || 'Kullanıcı'}`);
        } catch (error) {
            console.error("Kullanıcı güncellenirken hata:", error);
            alert("Kullanıcı güncellenirken hata oluştu: " + error.message);
        }
    };

    const rejectUser = async (userId) => {
        const user = pendingUsers.find(u => u.id === userId);
        try {
            await callAdminApi('deleteUser', { uid: userId });
            addLog('KULLANICI_RED', `${user?.username || 'Kullanıcı'} başvurusu reddedildi`);
        } catch (error) {
            console.warn("API ile reddetme başarısız oldu, doğrudan veritabanı üzerinden deneniyor...", error);
            try {
                await deleteDoc(doc(db, 'pending_users', userId));
                addLog('KULLANICI_RED', `${user?.username || 'Kullanıcı'} başvurusu reddedildi (Yerel veritabanı üzerinden)`);
            } catch (fallbackError) {
                console.error("Doğrudan reddetme da başarısız oldu:", fallbackError);
                alert("Kullanıcı reddedilirken hata oluştu: " + error.message);
            }
        }
    };

    const deleteUser = async (userId) => {
        try {
            await callAdminApi('deleteUser', { uid: userId });
            addLog('KULLANICI_SIL', `Kullanıcı silindi`, { table: 'approved_users', id: userId });
        } catch (error) {
            console.warn("API ile silme başarısız oldu, doğrudan veritabanı üzerinden deneniyor...", error);
            try {
                await deleteDoc(doc(db, 'approved_users', userId));
                addLog('KULLANICI_SIL', `Kullanıcı silindi (Yerel veritabanı üzerinden)`);
            } catch (fallbackError) {
                console.error("Doğrudan silme da başarısız oldu:", fallbackError);
                alert("Kullanıcı silinirken hata oluştu: " + error.message);
                throw fallbackError;
            }
        }
    };

    const updateDocs = async (newDocs) => {
        if (!activeCompanyId || !activeTruckId) return;
        const docId = `${activeCompanyId}_${activeTruckId}_docs`;
        await setDoc(doc(db, 'company_data', docId), newDocs, { merge: true });
        addLog('BELGE_GUNCELLE', 'Belgeler/Ceza Listesi güncellendi');
    };

    const deleteDocField = async (fieldKey) => {
        if (!activeCompanyId || !activeTruckId) return;
        const docId = `${activeCompanyId}_${activeTruckId}_docs`;
        await updateDoc(doc(db, 'company_data', docId), {
            [fieldKey]: deleteField()
        });
        addLog('BELGE_SIL', 'Belge kaydı silindi');
    };

    const addPenalty = async (penalty) => {
        await addDoc(collection(db, 'penalties'), { ...penalty, companyId: activeCompanyId, truckId: activeTruckId, deleted: false });
        addLog('CEZA_EKLE', `${penalty.type} | ₺${penalty.amount}`);
    };

    const updatePenalty = async (id, updates) => {
        if (!id) return;
        const cleanUpdates = { ...updates };
        delete cleanUpdates.id;
        await updateDoc(doc(db, 'penalties', id), cleanUpdates);
        addLog('CEZA_DUZENLE', `${updates.type || 'Ceza'} | ₺${updates.amount || 0}`, { table: 'penalties', id });
    };

    const deletePenalty = async (id) => {
        const p = penalties.find(r => r.id === id);
        if (p) {
            await updateDoc(doc(db, 'penalties', id), { deleted: true });
            addLog('CEZA_SİL', `${p.type} | ₺${p.amount}`, { table: 'penalties', id, record: p });
        }
    };

    const togglePenaltyPaid = async (id, currentStatus) => {
        await updateDoc(doc(db, 'penalties', id), { paid: !currentStatus });
        addLog('CEZA_DURUM', `Ceza durumu güncellendi (Ödendi: ${!currentStatus})`);
    };

    // Invoices CRUD
    const addInvoice = async (invoice) => {
        const payload = {
            ...invoice,
            companyId: activeCompanyId,
            truckId: invoice.isConsolidated ? null : (invoice.truckId || activeTruckId),
            truckIds: invoice.truckIds || (activeTruckId ? [activeTruckId] : []),
            isConsolidated: !!invoice.isConsolidated,
            plates: invoice.plates || [],
            deleted: false,
            createdAt: new Date().toISOString()
        };
        const docRef = await addDoc(collection(db, 'invoices'), payload);
        const tripCount = Array.isArray(invoice.trips) ? invoice.trips.length : 0;
        const tonnageVal = Number(invoice.totalTonnage || 0).toFixed(2);
        const totalVal = Number(invoice.grandTotal || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const platesStr = Array.isArray(invoice.plates) && invoice.plates.length > 0 ? invoice.plates.join(', ') : 'Belirtilmedi';
        const periodStr = `${invoice.startDate || '-'} – ${invoice.endDate || '-'}`;
        addLog(
            'FATURA_OLUSTUR',
            `${invoice.docId || 'Fatura'} (${periodStr}) kesildi ve onaylandı | ${tripCount} Sefer • ${tonnageVal} Ton • Tutar: ₺${totalVal} • Araç: ${platesStr}`,
            {
                table: 'invoices',
                id: docRef.id,
                docId: invoice.docId || docRef.id,
                period: periodStr,
                tripCount,
                totalTonnage: `${tonnageVal} Ton`,
                grandTotal: `₺${totalVal}`,
                plates: platesStr,
                isConsolidated: payload.isConsolidated ? 'Konsolide' : 'Tek Araç'
            }
        );
        return docRef.id;
    };

    const updateInvoice = async (id, updatedFields) => {
        const inv = invoices.find(i => i.id === id);
        await updateDoc(doc(db, 'invoices', id), updatedFields);
        const periodStr = inv ? `${inv.startDate || '-'} – ${inv.endDate || '-'}` : '-';
        const docCode = inv?.docId || id;
        const changedKeys = Object.keys(updatedFields || {}).join(', ');
        addLog(
            'FATURA_GUNCELLE',
            `${docCode} (${periodStr}) faturası güncellendi | Değişen alanlar: ${changedKeys}`,
            {
                table: 'invoices',
                id,
                docId: docCode,
                period: periodStr,
                before: inv ? {
                    docId: inv.docId || id,
                    period: periodStr,
                    grandTotal: inv.grandTotal ?? 0,
                    gibStatus: inv.gibStatus || 'Taslak Bekliyor',
                    note: inv.note || ''
                } : null,
                after: updatedFields
            }
        );
    };

    const deleteInvoice = async (id) => {
        const invToDelete = invoices.find(inv => inv.id === id);
        const isOfficial = invToDelete && (invToDelete.gibStatus === 'Signed' || invToDelete.gibStatus === 'Approved' || invToDelete.signed === true);
        if (isOfficial) {
            const periodStr = `${invToDelete.startDate || '-'} – ${invToDelete.endDate || '-'}`;
            const tripCount = Array.isArray(invToDelete.trips) ? invToDelete.trips.length : 0;
            const tonnageVal = Number(invToDelete.totalTonnage || 0).toFixed(2);
            const totalVal = Number(invToDelete.grandTotal || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            addLog(
                'FATURA_KORUMA_ENGELI',
                `${invToDelete.docId || id} (${periodStr}) Resmi Onaylı faturasını silme girişimi engellendi | ${tripCount} Sefer • ${tonnageVal} Ton • Tutar: ₺${totalVal}`,
                {
                    docId: invToDelete.docId || id,
                    period: periodStr,
                    tripCount,
                    totalTonnage: `${tonnageVal} Ton`,
                    grandTotal: `₺${totalVal}`,
                    gibStatus: 'Resmi Onaylı'
                }
            );
            throw new Error('Bu fatura E-Arşiv üzerinde Resmi Onaylı olduğu için silinemez.');
        }

        if (invToDelete && Array.isArray(invToDelete.trips) && invToDelete.trips.length > 0) {
            try {
                const batch = writeBatch(db);
                invToDelete.trips.forEach(trip => {
                    if (trip.id) {
                        const tripRef = doc(db, 'trips', trip.id);
                        batch.update(tripRef, { status: 'Fatura Bekliyor' });
                    }
                });
                await batch.commit();
            } catch (err) {
                console.error("Seferler geri alınırken hata:", err);
            }
        }
        await updateDoc(doc(db, 'invoices', id), { deleted: true });
        const periodStr = invToDelete ? `${invToDelete.startDate || '-'} – ${invToDelete.endDate || '-'}` : '-';
        const tripCount = Array.isArray(invToDelete?.trips) ? invToDelete.trips.length : 0;
        const tonnageVal = Number(invToDelete?.totalTonnage || 0).toFixed(2);
        const totalVal = Number(invToDelete?.grandTotal || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const platesStr = Array.isArray(invToDelete?.plates) && invToDelete.plates.length > 0 ? invToDelete.plates.join(', ') : 'Belirtilmedi';
        addLog(
            'FATURA_SIL',
            `${invToDelete?.docId || id} (${periodStr}) faturası silindi ve ${tripCount} sefer 'Fatura Bekliyor' durumuna geri alındı | ${tonnageVal} Ton • Tutar: ₺${totalVal} • Araç: ${platesStr}`,
            {
                table: 'invoices',
                id,
                docId: invToDelete?.docId || id,
                period: periodStr,
                tripCount,
                totalTonnage: `${tonnageVal} Ton`,
                grandTotal: `₺${totalVal}`,
                plates: platesStr,
                record: invToDelete
            }
        );
    };

    // Payouts CRUD
    const addPayout = async (payout) => {
        await addDoc(collection(db, 'payouts'), { ...payout, companyId: activeCompanyId, truckId: activeTruckId, deleted: false, createdAt: new Date().toISOString() });
        addLog('ODEME_PIRIM_ONAY', `${payout.startDate} - ${payout.endDate} periyodu için Prim Hak Edişi onaylandı. Şoför: ${payout.driverName}`);
    };

    const updatePayout = async (id, updatedFields) => {
        const p = payouts.find(x => x.id === id);
        await updateDoc(doc(db, 'payouts', id), updatedFields);
        addLog('ODEME_PIRIM_GUNCELLE', `Prim hakediş kaydı güncellendi.`, { table: 'payouts', id, before: p, after: updatedFields });
    };

    const deletePayout = async (id) => {
        const p = payouts.find(x => x.id === id);
        await updateDoc(doc(db, 'payouts', id), { deleted: true });
        addLog('ODEME_PIRIM_SIL', `Prim hakediş kaydı silindi`, { table: 'payouts', id, record: p });
    };

    // Premiums CRUD
    const updatePremiums = async (newPremiums) => {
        const docId = activeCompanyId === 'inaner_logistics' ? 'info' : `${activeCompanyId}_info`;
        await setDoc(doc(db, 'company_data', docId), { premiums: newPremiums }, { merge: true });
        addLog('PRIM_SABLON_GUNCELLE', 'Prim şablonları güncellendi');
    };

    const clearLog = async () => {
        setAdminLog([]);
        try {
            await addLog('LOG_TEMIZLE', 'Admin logları temizlendi');
        } catch { /* empty */ }
    };

    const TABLE_COLLECTION_MAP = {
        'trips': 'trips', 'Trips': 'trips',
        'fuel': 'fuel', 'Fuel': 'fuel',
        'maintenance': 'maintenance', 'Maintenance': 'maintenance',
        'payments': 'payments', 'Payments': 'payments',
        'invoices': 'invoices', 'Invoices': 'invoices',
        'penalties': 'penalties', 'Penalties': 'penalties',
        'spare_parts': 'spare_parts', 'SpareParts': 'spare_parts',
        'mechanics': 'mechanics', 'Mechanics': 'mechanics',
        'maintenance_folders': 'maintenance_folders', 'MaintenanceFolders': 'maintenance_folders',
        'loans': 'loans', 'Loans': 'loans',
        'open_debts': 'open_debts', 'OpenDebts': 'open_debts',
        'payouts': 'payouts', 'Payouts': 'payouts',
        'shopping_list': 'shopping_list'
    };

    // Evrensel Geri Yükleme (Silinmiş Kaydı Kurtar)
    const restoreData = async (table, id, backupRecord = null) => {
        const collName = TABLE_COLLECTION_MAP[table] || (table ? table.toLowerCase() : null);
        if (!collName || !id) return false;
        try {
            const docRef = doc(db, collName, id);
            const docSnap = await getDoc(docRef);
            if (docSnap.exists()) {
                await updateDoc(docRef, { deleted: false, restoredAt: new Date().toISOString() });
            } else if (backupRecord && typeof backupRecord === 'object') {
                await setDoc(docRef, { ...backupRecord, deleted: false, restoredAt: new Date().toISOString() });
            } else {
                throw new Error("Geri yüklenecek kayıt bulunamadı.");
            }
            addLog('GERI_YUKLE', `${table} tablosundan veri geri yüklendi`, { table: collName, id });
            return true;
        } catch (err) {
            console.error("Geri yükleme hatası:", err);
            return false;
        }
    };

    // Evrensel Düzenleme Geri Alma (Önceki Haline Döndür)
    const rollbackEdit = async (table, id, beforeData) => {
        if (!beforeData || typeof beforeData !== 'object') {
            throw new Error("Geri döndürülecek önceki veri bulunamadı.");
        }
        const collName = TABLE_COLLECTION_MAP[table] || (table ? table.toLowerCase() : null);
        if (!collName || !id) return false;
        try {
            const docRef = doc(db, collName, id);
            await updateDoc(docRef, { ...beforeData, updatedAt: new Date().toISOString() });
            addLog('GERI_ALINDI', `${table} tablosundaki düzenleme önceki haline döndürüldü`, { table: collName, id, restoredValues: beforeData });
            return true;
        } catch (err) {
            console.error("Düzenleme geri alma hatası:", err);
            return false;
        }
    };

    const updateTruckImage = async (truckId, imageUrl) => {
        if (!truckId) return;
        try {
            await updateDoc(doc(db, 'trucks', truckId), { imageUrl });
            addLog('ARAC_RESIM_GUNCELLE', 'Araç profil resmi güncellendi');
        } catch { /* empty */ }
    };

    // Kullanıcıya Özel Profil Fotoğrafı Güncelleme
    const updateUserProfileImage = async (imageUrl) => {
        const cleanUrl = imageUrl || null;
        const usernameLower = (currentSession?.username || '').toLowerCase().trim();
        const uid = currentSession?.uid || auth.currentUser?.uid || null;

        if (typeof window !== 'undefined' && usernameLower) {
            if (cleanUrl) {
                localStorage.setItem(`tir_user_avatar_${usernameLower}`, cleanUrl);
            } else {
                localStorage.removeItem(`tir_user_avatar_${usernameLower}`);
            }
        }

        setCurrentSession(prev => prev ? { ...prev, photoURL: cleanUrl } : prev);

        const matchedUser = (approvedUsers || []).find(u =>
            (uid && u.id === uid) ||
            (usernameLower && (u.username || '').toLowerCase().trim() === usernameLower)
        );
        const targetDocId = matchedUser?.id || (uid && uid !== 'offline_super_admin' ? uid : null);

        if (targetDocId) {
            setApprovedUsers(prev => (prev || []).map(u =>
                u.id === targetDocId ? { ...u, photoURL: cleanUrl, avatarUrl: cleanUrl, imageUrl: cleanUrl } : u
            ));
            try {
                await setDoc(doc(db, 'approved_users', targetDocId), {
                    photoURL: cleanUrl,
                    avatarUrl: cleanUrl,
                    imageUrl: cleanUrl,
                    updatedAt: new Date().toISOString()
                }, { merge: true });
                addLog('PROFIL_RESIM_GUNCELLE', `${currentSession?.username || 'Kullanıcı'} profil fotoğrafını güncelledi`);
            } catch (err) {
                console.warn('Kullanıcı profil resmi güncellenirken hata:', err);
            }
        }
    };

    // Shopping List CRUD
    const addShoppingItem = async (item) => {
        const order = shoppingItems.length > 0 ? Math.max(...shoppingItems.map(i => i.order || 0)) + 1 : 0;
        await addDoc(collection(db, 'shopping_list'), {
            ...item,
            order,
            companyId: activeCompanyId,
            truckId: activeTruckId,
            createdAt: new Date().toISOString()
        });
        addLog('ALINACAK_EKLE', `${item.name} listeye eklendi`);
    };

    const updateShoppingItem = async (id, updates) => {
        await updateDoc(doc(db, 'shopping_list', id), updates);
        addLog('ALINACAK_GUNCELLE', `${updates.name || 'Ürün'} güncellendi`);
    };

    const deleteShoppingItem = async (id, name) => {
        await deleteDoc(doc(db, 'shopping_list', id));
        addLog('ALINACAK_SIL', `${name} listeden silindi`);
    };

    const updateShoppingItemsOrder = async (newOrderItems) => {
        const batch = writeBatch(db);
        newOrderItems.forEach((item, index) => {
            const itemRef = doc(db, 'shopping_list', item.id);
            batch.update(itemRef, { order: index });
        });
        await batch.commit();
        setShoppingItems(newOrderItems); // Optimistic update
    };

    // Geofences
    const addGeofence = async (geofence) => {
        if (!activeCompanyId) return;
        await addDoc(collection(db, 'geofences'), {
            ...geofence,
            companyId: activeCompanyId,
            createdAt: new Date().toISOString()
        });
        addLog('ISLEM_EKLE', `${geofence.name} adlı özel bölge eklendi`);
    };

    const updateGeofence = async (id, updatedData) => {
        if (!id) return;
        await updateDoc(doc(db, 'geofences', id), {
            ...updatedData,
            updatedAt: new Date().toISOString()
        });
        addLog('ISLEM_GUNCELLE', `${updatedData.name || 'Özel bölge'} güncellendi`);
    };

    const deleteGeofence = async (id, name) => {
        await deleteDoc(doc(db, 'geofences', id));
        addLog('ISLEM_SIL', `${name} adlı özel bölge silindi`);
    };

    // Manual Splits
    const addManualSplit = async (timestamp, truckId) => {
        if (!activeCompanyId) return;
        await addDoc(collection(db, 'manual_splits'), {
            timestamp,
            truckId,
            companyId: activeCompanyId,
            createdAt: new Date().toISOString()
        });
        addLog('ISLEM_EKLE', 'Manuel rota bölme noktası eklendi');
    };

    // Manual Merges
    const addManualMerge = async (timestamp, truckId) => {
        if (!activeCompanyId) return;
        await addDoc(collection(db, 'manual_merges'), {
            timestamp,
            truckId,
            companyId: activeCompanyId,
            createdAt: new Date().toISOString()
        });
        addLog('ISLEM_EKLE', 'Manuel rota birleştirme noktası eklendi');
    };

    // Manual Deletes
    const addManualDelete = async (timestamp, truckId) => {
        if (!activeCompanyId) return;
        await addDoc(collection(db, 'manual_deletes'), {
            timestamp,
            truckId,
            companyId: activeCompanyId,
            createdAt: new Date().toISOString()
        });
        addLog('ISLEM_SİL', 'Manuel rota silme işlemi yapıldı');
    };

    // Custom Route Names
    const setCustomRouteName = async (timestamp, name) => {
        if (!activeCompanyId) return;
        const q = query(collection(db, 'custom_route_names'), where('timestamp', '==', timestamp), where('companyId', '==', activeCompanyId));
        const snap = await getDocs(q);
        if (!snap.empty) {
            await updateDoc(doc(db, 'custom_route_names', snap.docs[0].id), { name });
        } else {
            await addDoc(collection(db, 'custom_route_names'), {
                timestamp,
                name,
                companyId: activeCompanyId
            });
        }
    };

    const acknowledgeNotification = useCallback(async (notificationId, status, note = '') => {
        return callAdminApi('acknowledgeNotification', { notificationId, status, note });
    }, [callAdminApi]);

    const markNotificationAsRead = useCallback(async (notificationId) => {
        return callAdminApi('markNotificationRead', { notificationId });
    }, [callAdminApi]);

    const deleteCompanyNotification = useCallback(async (notificationId) => {
        try {
            await deleteDoc(doc(db, 'company_notifications', notificationId));
            return { success: true };
        } catch (e) {
            console.error('Error deleting company notification:', e);
            throw e;
        }
    }, []);

    const clearAllCompanyNotifications = useCallback(async (notificationIds = []) => {
        try {
            const batch = writeBatch(db);
            const idsToDelete = notificationIds.length > 0 ? notificationIds : (companyNotifications || []).map(n => n.id);
            idsToDelete.forEach(id => {
                if (id) batch.delete(doc(db, 'company_notifications', id));
            });
            await batch.commit();
            return { success: true };
        } catch (e) {
            console.error('Error clearing all company notifications:', e);
            throw e;
        }
    }, [companyNotifications]);

    const addPersonnel = useCallback(async (data) => {
        const targetCompanyId = activeCompanyId || (typeof window !== 'undefined' && localStorage.getItem('tir_current_company')) || 'inaner_logistics';
        const cleanData = JSON.parse(JSON.stringify(data));
        const newId = Date.now().toString() + '_' + Math.random().toString(36).substring(2, 7);
        const newRecord = {
            id: newId,
            ...cleanData,
            companyId: targetCompanyId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };

        // 1. Try writing to top-level 'personnel' collection
        try {
            const docRef = await addDoc(collection(db, 'personnel'), newRecord);
            newRecord.id = docRef.id;
        } catch (colErr) {
            console.warn('Collection personnel write skipped, persisting to company_data:', colErr?.message || colErr);
        }

        // 2. Always persist to company_data info document (which is guaranteed permitted by cloud rules)
        try {
            const docId = targetCompanyId === 'inaner_logistics' ? 'info' : `${targetCompanyId}_info`;
            const infoRef = doc(db, 'company_data', docId);
            const docSnap = await getDoc(infoRef);
            let currentList = [];
            if (docSnap.exists() && Array.isArray(docSnap.data().personnelList)) {
                currentList = docSnap.data().personnelList;
            } else {
                currentList = personnelList || [];
            }
            const updated = [newRecord, ...currentList.filter(p => p.id !== newRecord.id)];
            await setDoc(infoRef, { personnelList: updated }, { merge: true });
            setPersonnelList(updated);
        } catch (companyDataErr) {
            console.warn('company_data personnel save error:', companyDataErr);
            setPersonnelList(prev => [newRecord, ...(prev || []).filter(p => p.id !== newRecord.id)]);
        }

        addLog('PERSONEL_EKLE', `${newRecord.name || newRecord.fullName || 'Yeni Personel'} eklendi`, { table: 'personnel', id: newRecord.id });
        return newRecord;
    }, [activeCompanyId, personnelList]);

    const updatePersonnel = useCallback(async (id, data) => {
        const targetCompanyId = activeCompanyId || (typeof window !== 'undefined' && localStorage.getItem('tir_current_company')) || 'inaner_logistics';
        const cleanData = JSON.parse(JSON.stringify(data));
        const prevPerson = (personnelList || []).find(p => p.id === id);

        // 1. Try update collection
        try {
            await updateDoc(doc(db, 'personnel', id), {
                ...cleanData,
                updatedAt: new Date().toISOString(),
            });
        } catch (colErr) {
            console.warn('Collection personnel update skipped:', colErr?.message || colErr);
        }

        // 2. Persist to company_data
        try {
            const docId = targetCompanyId === 'inaner_logistics' ? 'info' : `${targetCompanyId}_info`;
            const infoRef = doc(db, 'company_data', docId);
            const docSnap = await getDoc(infoRef);
            let currentList = [];
            if (docSnap.exists() && Array.isArray(docSnap.data().personnelList)) {
                currentList = docSnap.data().personnelList;
            } else {
                currentList = personnelList || [];
            }
            const updated = currentList.map(p => p.id === id ? { ...p, ...cleanData, updatedAt: new Date().toISOString() } : p);
            await setDoc(infoRef, { personnelList: updated }, { merge: true });
            setPersonnelList(updated);
        } catch (companyDataErr) {
            console.warn('company_data personnel update error:', companyDataErr);
            setPersonnelList(prev => (prev || []).map(p => p.id === id ? { ...p, ...cleanData } : p));
        }

        addLog('PERSONEL_GUNCELLE', `${cleanData.name || prevPerson?.name || 'Personel'} güncellendi`, { table: 'personnel', id, before: prevPerson, after: cleanData });
        return { success: true };
    }, [activeCompanyId, personnelList]);

    const deletePersonnel = useCallback(async (id) => {
        const targetCompanyId = activeCompanyId || (typeof window !== 'undefined' && localStorage.getItem('tir_current_company')) || 'inaner_logistics';
        const prevPerson = (personnelList || []).find(p => p.id === id);

        // 1. Try delete from collection
        try {
            await deleteDoc(doc(db, 'personnel', id));
        } catch (colErr) {
            console.warn('Collection personnel delete skipped:', colErr?.message || colErr);
        }

        // 2. Persist to company_data
        try {
            const docId = targetCompanyId === 'inaner_logistics' ? 'info' : `${targetCompanyId}_info`;
            const infoRef = doc(db, 'company_data', docId);
            const docSnap = await getDoc(infoRef);
            let currentList = [];
            if (docSnap.exists() && Array.isArray(docSnap.data().personnelList)) {
                currentList = docSnap.data().personnelList;
            } else {
                currentList = personnelList || [];
            }
            const updated = currentList.filter(p => p.id !== id);
            await setDoc(infoRef, { personnelList: updated }, { merge: true });
            setPersonnelList(updated);
        } catch (companyDataErr) {
            console.warn('company_data personnel delete error:', companyDataErr);
            setPersonnelList(prev => (prev || []).filter(p => p.id !== id));
        }

        addLog('PERSONEL_SIL', `${prevPerson?.name || 'Personel'} kaydı silindi`, { table: 'personnel', id, record: prevPerson });
        return { success: true };
    }, [activeCompanyId, personnelList]);

    const refreshUsers = useCallback(() => { }, []);

    // Unified drivers list: merge manual drivers + approved şöför users + active personnel drivers
    const allDrivers = useMemo(() => {
        const userDrivers = (approvedUsers || [])
            .filter(u => u.role === 'şoför' || u.role === 'user' || u.isDriver || u.username === 'mert')
            .map(u => ({ id: u.id, name: u.fullName || u.username, phone: '', isSystem: true }));
        const personnelDrivers = (personnelList || [])
            .filter(p => p.employmentStatus === 'active' && (!p.role || p.role.includes('driver')))
            .map(p => ({ id: p.id, name: p.fullName, phone: p.phone || '', tc: p.tcNo || '', isPersonnel: true }));
        const existingNames = new Set([...userDrivers.map(u => (u.name || '').toLowerCase()), ...personnelDrivers.map(p => (p.name || '').toLowerCase())]);
        // eslint-disable-next-line react-hooks/purity
        const manualDrivers = (drivers || [])
            .filter(d => !existingNames.has((d.name || '').toLowerCase()))
            .map(d => ({ ...d, id: d.id || `manual_${Math.random().toString(36).substr(2, 9)}`, isSystem: false }));
        return [...personnelDrivers, ...userDrivers, ...manualDrivers];
    }, [approvedUsers, drivers, personnelList]);

    // Şirket hafızasındaki tüm mazot istasyonu ve geofence konumları (Tüm araçlar arası ortak eşleşme)
    const allCompanyStations = useMemo(() => {
        const stationSet = new Set();
        (allCompanyFuelRecords || []).forEach(r => {
            if (!r.deleted && r.station && typeof r.station === 'string') {
                const trimmed = r.station.trim();
                if (trimmed) stationSet.add(trimmed);
            }
        });
        (geofences || []).forEach(g => {
            if (g.name && typeof g.name === 'string') {
                const trimmed = g.name.trim();
                if (trimmed) stationSet.add(trimmed);
            }
        });
        return Array.from(stationSet);
    }, [allCompanyFuelRecords, geofences]);

    return (
        <DataContext.Provider value={{
            trips, addTrip, deleteTrip, editTrip, allCompanyTrips,
            fuelRecords, addFuel, deleteFuel, editFuel, allCompanyFuelRecords, allCompanyStations,
            maintenanceRecords, addMaintenance, deleteMaintenance, updateMaintenance, allCompanyMaintenance,
            paymentRecords, addPayment, deletePayment, updatePayment, allCompanyPayments,
            vehicleInfo, updateVehicleInfo,
            mechanics, addMechanic, deleteMechanic, updateMechanic,
            maintenanceFolders, addMaintenanceFolder, updateMaintenanceFolder, deleteMaintenanceFolder, allCompanyFolders,
            routes, addRoute, deleteRoute, updateRoutePrice,
            savedTrackingRoutes, addSavedTrackingRoute, deleteSavedTrackingRoute, updateSavedTrackingRoute,
            adminLog, addLog, clearLog, restoreData, rollbackEdit,
            currentSession, loginSession, logoutSession, callAdminApi,
            pendingUsers, approvedUsers, registerUser, approveUser, rejectUser, editUser, refreshUsers, addApprovedUser, deleteUser,
            drivers, allDrivers, updateDrivers,
            docs, updateDocs, deleteDocField,
            spareParts, addSparePart, updateSparePart, deleteSparePart,
            sparePartCategories, addSparePartCategory,
            periodicMaintenanceItems, updatePeriodicMaintenanceItems,
            maintenanceTypes, updateMaintenanceTypes,
            penalties, addPenalty, updatePenalty, deletePenalty, togglePenaltyPaid, allCompanyPenalties,
            invoices, addInvoice, updateInvoice, deleteInvoice,
            invoiceGroupingMode, setInvoiceGroupingMode,
            updateRoute,
            payouts, addPayout, deletePayout, updatePayout,
            premiums, updatePremiums,
            draftInvoice, saveDraftInvoice, clearDraftInvoice,
            routeHistory, saveRouteHistory,
            onlineUsers,
            shoppingItems, addShoppingItem, updateShoppingItem, deleteShoppingItem, updateShoppingItemsOrder,
            updateTruckImage, updateUserProfileImage,
            isDataLoading, dataError,
            geofences, addGeofence, updateGeofence, deleteGeofence,
            dailyNotes, updateDailyNote,
            manualSplits, addManualSplit,
            manualMerges, addManualMerge,
            manualDeletes, addManualDelete,
            customRouteNames, setCustomRouteName,
            companyNotifications, acknowledgeNotification, markNotificationAsRead,
            deleteCompanyNotification, clearAllCompanyNotifications,
            personnelList, addPersonnel, updatePersonnel, deletePersonnel
        }}>
            {children}
        </DataContext.Provider>
    );
};
