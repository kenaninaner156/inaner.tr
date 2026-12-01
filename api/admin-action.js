/* global process, Buffer */
import admin from 'firebase-admin';
import crypto from 'crypto';
import { db, adminAuth as auth } from '../lib/firebaseAdmin.js';
import { requireApprovedUser, setStrictCors } from '../lib/apiAuth.js';
import { saveCompanyGibCredentials } from '../lib/gibSecrets.js';

// Sabit zamanlı özet karşılaştırması (Varsayılan PIN ve Log silme parolası düz metin olarak tutulmaz)
const DEFAULT_VAULT_PIN_SHA256 = '6fa0b9010de4170dbe2153884069668def7b78919fab3284c90d7b591b1f54a5';
const DEFAULT_LOG_CLEAR_SHA256 = '55ac9e33b95ed465a9d878efd69d62c22e67c9fc440f24a792beef1fab011729';
const PIN_ATTEMPTS_MAP = new Map();
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCKOUT_SEC = 60;

function sha256Hex(input = '') {
    return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function timingSafeHexEqual(hexA, hexB) {
    try {
        const bufA = Buffer.from(hexA, 'hex');
        const bufB = Buffer.from(hexB, 'hex');
        if (bufA.length !== bufB.length) return false;
        return crypto.timingSafeEqual(bufA, bufB);
    } catch {
        return false;
    }
}

export default async function handler(req, res) {
    setStrictCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Sadece POST kabul edilir.' });
    }

    const caller = await requireApprovedUser(req, res);
    if (!caller) return;

    const callerUid = caller.uid;
    const callerEmail = caller.email;
    const callerRole = caller.role;
    const callerCompanyId = caller.companyId;

    const { action, payload = {} } = req.body || {};

    if (!action) {
        return res.status(400).json({ error: 'Eylem (action) belirtilmemiş.' });
    }

    // Admin SDK gerektirmeyen güvenli kasa / PIN / GİB şifre aksiyonları (hem yerel hem bulutta çalışır)
    if (action === 'verifyVaultPin') {
        const nowSec = Math.floor(Date.now() / 1000);
        const record = PIN_ATTEMPTS_MAP.get(callerUid) || { count: 0, lockoutUntil: 0 };

        if (record.lockoutUntil > nowSec) {
            const remaining = record.lockoutUntil - nowSec;
            return res.status(429).json({
                success: false,
                locked: true,
                lockoutRemaining: remaining,
                error: `Çok fazla hatalı deneme. ${remaining} saniye bekleyin.`
            });
        }

        const enteredPin = String(payload?.pin || '').trim();
        const expectedHash = process.env.VAULT_PIN ? sha256Hex(process.env.VAULT_PIN.trim()) : DEFAULT_VAULT_PIN_SHA256;
        const enteredHash = sha256Hex(enteredPin);

        if (timingSafeHexEqual(enteredHash, expectedHash)) {
            PIN_ATTEMPTS_MAP.delete(callerUid);
            const expMs = Date.now() + 5 * 60 * 1000;
            const secretSeed = process.env.VAULT_TOKEN_SECRET || expectedHash;
            const sig = crypto.createHmac('sha256', secretSeed).update(`${callerUid}:${expMs}`).digest('hex').slice(0, 32);
            return res.status(200).json({
                success: true,
                expiresAt: expMs,
                unlockToken: `${expMs}.${sig}`
            });
        }

        const nextCount = (record.lockoutUntil && record.lockoutUntil <= nowSec) ? 1 : (record.count + 1);
        if (nextCount >= PIN_MAX_ATTEMPTS) {
            const lockoutUntil = nowSec + PIN_LOCKOUT_SEC;
            PIN_ATTEMPTS_MAP.set(callerUid, { count: nextCount, lockoutUntil });
            return res.status(401).json({
                success: false,
                locked: true,
                lockoutRemaining: PIN_LOCKOUT_SEC,
                remainingAttempts: 0,
                error: `5 kez hatalı girildi! ${PIN_LOCKOUT_SEC} saniye kilitlendi.`
            });
        }

        PIN_ATTEMPTS_MAP.set(callerUid, { count: nextCount, lockoutUntil: 0 });
        return res.status(401).json({
            success: false,
            locked: false,
            remainingAttempts: PIN_MAX_ATTEMPTS - nextCount,
            error: `Hatalı şifre! (Kalan hak: ${PIN_MAX_ATTEMPTS - nextCount})`
        });
    }

    if (action === 'saveGibCredentials') {
        if (!['super_admin', 'company_admin', 'admin'].includes(callerRole)) {
            return res.status(403).json({ error: 'GİB ayarlarını güncellemek için yönetici yetkisi gereklidir.' });
        }
        const targetComp = (callerRole === 'super_admin' && payload?.companyId) ? payload.companyId : callerCompanyId;
        if (!targetComp) {
            return res.status(400).json({ error: 'Şirket kimliği belirlenemedi.' });
        }
        try {
            const result = await saveCompanyGibCredentials(targetComp, {
                gibUsername: payload?.gibUsername,
                gibPassword: payload?.gibPassword,
                gibTestMode: payload?.gibTestMode
            }, caller.idToken);
            return res.status(200).json({ success: true, hasPassword: result.hasPassword });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'GİB kimlik bilgileri kaydedilemedi.' });
        }
    }

    if (action === 'clearAdminLogs') {
        if (!['super_admin', 'company_admin', 'admin'].includes(callerRole)) {
            return res.status(403).json({ error: 'Log temizleme yetkiniz bulunmuyor.' });
        }
        const enteredPwd = String(payload?.password || '');
        const expectedPwdHash = process.env.ADMIN_LOG_CLEAR_PASSWORD
            ? sha256Hex(process.env.ADMIN_LOG_CLEAR_PASSWORD)
            : DEFAULT_LOG_CLEAR_SHA256;

        if (!timingSafeHexEqual(sha256Hex(enteredPwd), expectedPwdHash)) {
            return res.status(401).json({ success: false, error: 'Hatalı güvenlik parolası.' });
        }

        const targetComp = (callerRole === 'super_admin' && payload?.companyId) ? payload.companyId : (callerCompanyId || 'inaner_logistics');
        if (!db) {
            return res.status(200).json({ success: true, deletedCount: 0, localMode: true });
        }

        try {
            const logsSnap = await db.collection('admin_logs').where('companyId', '==', targetComp).limit(500).get();
            let deletedCount = 0;
            if (!logsSnap.empty) {
                const batch = db.batch();
                logsSnap.docs.forEach((d) => {
                    batch.delete(d.ref);
                    deletedCount += 1;
                });
                await batch.commit();
            }
            return res.status(200).json({ success: true, deletedCount });
        } catch (err) {
            return res.status(500).json({ error: 'Loglar silinirken hata oluştu.', details: err.message });
        }
    }

    if (!db || !auth) {
        return res.status(500).json({ error: 'Firebase Admin SDK yapılandırılmamış. Lütfen Vercel panelinden FIREBASE_PRIVATE_KEY ve FIREBASE_CLIENT_EMAIL değerlerini girin.' });
    }

    try {
        switch (action) {
            case 'createUser': {
                // Genel kullanıcı oluşturma (Super Admin veya ilgili Şirketin Yöneticisi)
                const { username, password, role, companyId } = payload;
                if (!username || !password || !role || !companyId) {
                    return res.status(400).json({ error: 'Eksik parametreler: username, password, role ve companyId zorunludur.' });
                }

                const targetCompanyId = companyId;

                // Yetki Denetimi:
                // Super Admin her rolü ve her şirkete kullanıcı oluşturabilir.
                // Company Admin sadece kendi şirketine şoför/user oluşturabilir (başka yöneticiler veya super_admin oluşturamaz).
                if (callerRole !== 'super_admin' && (!['company_admin', 'admin'].includes(callerRole) || callerCompanyId !== targetCompanyId || role === 'company_admin' || role === 'super_admin')) {
                    return res.status(403).json({ error: 'Bu kullanıcıyı oluşturmak veya bu role atamak için yetkiniz yok.' });
                }

                const uname = username.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
                const email = `${uname}@inaner.com`;

                // Firebase Auth kullanıcısı oluştur
                const userRecord = await auth.createUser({
                    email,
                    password,
                    displayName: username
                });

                // approved_users koleksiyonuna UID'yi döküman kimliği yaparak yaz (şifreyi Firestore'a yazmıyoruz)
                await db.collection('approved_users').doc(userRecord.uid).set({
                    username: uname,
                    authEmail: email,
                    role,
                    companyId: targetCompanyId,
                    createdAt: new Date().toISOString(),
                    status: 'approved'
                });

                return res.status(200).json({ success: true, uid: userRecord.uid });
            }

            case 'approveUser': {
                // Bekleyen kullanıcıyı onaylama (Super Admin veya ilgili Şirketin Yöneticisi)
                const { uid, role, assignedCompanyId } = payload;
                if (!uid || !role) {
                    return res.status(400).json({ error: 'Eksik parametreler: uid ve role zorunludur.' });
                }

                // Bekleyen kullanıcıyı Firestore'dan çek
                const pendingDocRef = db.collection('pending_users').doc(uid);
                const pendingSnapshot = await pendingDocRef.get();
                if (!pendingSnapshot.exists) {
                    return res.status(404).json({ error: 'Onaylanacak bekleyen kullanıcı bulunamadı.' });
                }

                const pendingData = pendingSnapshot.data();
                const targetCompanyId = assignedCompanyId || pendingData.companyId || callerCompanyId;

                // Yetki Denetimi: Super Admin değilse kendi şirketi dışına veya yönetici/super_admin rolüne onay veremez
                if (
                    callerRole !== 'super_admin' &&
                    (!['company_admin', 'admin'].includes(callerRole) || callerCompanyId !== targetCompanyId || role === 'super_admin' || role === 'company_admin')
                ) {
                    return res.status(403).json({ error: 'Bu kullanıcıyı onaylamak veya bu rolü atamak için yetkiniz yok.' });
                }

                const email = `${pendingData.username}@inaner.com`;

                // approved_users koleksiyonuna UID ile kaydet
                await db.collection('approved_users').doc(uid).set({
                    username: pendingData.username,
                    firstName: pendingData.firstName || '',
                    lastName: pendingData.lastName || '',
                    fullName: pendingData.fullName || `${pendingData.firstName || ''} ${pendingData.lastName || ''}`.trim() || pendingData.username,
                    authEmail: email,
                    role,
                    companyId: targetCompanyId,
                    approvedAt: new Date().toISOString(),
                    status: 'approved'
                });

                // pending_users'tan sil
                await pendingDocRef.delete();

                return res.status(200).json({ success: true });
            }

            case 'updateUserPassword': {
                // Şifre güncelleme (Super Admin veya ilgili Şirketin Yöneticisi)
                const { uid, newPassword } = payload;
                if (!uid || !newPassword) {
                    return res.status(400).json({ error: 'Eksik parametreler: uid ve newPassword zorunludur.' });
                }

                if (newPassword.length < 6) {
                    return res.status(400).json({ error: 'Şifre en az 6 karakterden oluşmalıdır.' });
                }

                // Hedef kullanıcıyı Firestore'dan bul
                const targetDocRef = db.collection('approved_users').doc(uid);
                const targetSnapshot = await targetDocRef.get();
                if (!targetSnapshot.exists) {
                    return res.status(404).json({ error: 'Hedef kullanıcı bulunamadı.' });
                }

                const targetData = targetSnapshot.data();

                // Yetki Denetimi
                if (callerRole !== 'super_admin' && (!['company_admin', 'admin'].includes(callerRole) || callerCompanyId !== targetData.companyId)) {
                    return res.status(403).json({ error: 'Bu kullanıcının şifresini değiştirmek için yetkiniz yok.' });
                }

                // Firebase Auth şifresini güncelle
                await auth.updateUser(uid, {
                    password: newPassword
                });

                // Firestore'daki şifreyi (varsa) kaldırıyoruz. Güvenlik için şifreleri açık metin olarak Firestore'da tutmuyoruz.
                if (targetData.password !== undefined) {
                    await targetDocRef.update({
                        password: admin.firestore.FieldValue.delete()
                    });
                }

                return res.status(200).json({ success: true });
            }

            case 'deleteUser': {
                // Kullanıcı silme (Super Admin veya ilgili Şirketin Yöneticisi)
                const { uid } = payload;
                if (!uid) {
                    return res.status(400).json({ error: 'Eksik parametreler: uid zorunludur.' });
                }

                // Hedef kullanıcıyı bul
                const targetDocRef = db.collection('approved_users').doc(uid);
                const targetSnapshot = await targetDocRef.get();
                
                // Eğer approved_users içinde yoksa pending_users içinde olabilir
                if (!targetSnapshot.exists) {
                    const pendingDocRef = db.collection('pending_users').doc(uid);
                    const pendingSnapshot = await pendingDocRef.get();

                    if (!pendingSnapshot.exists) {
                        return res.status(404).json({ error: 'Silinecek kullanıcı bulunamadı.' });
                    }

                    const pendingData = pendingSnapshot.data();
                    if (callerRole !== 'super_admin' && (!['company_admin', 'admin'].includes(callerRole) || callerCompanyId !== pendingData.companyId)) {
                        return res.status(403).json({ error: 'Bu kullanıcıyı silmek için yetkiniz yok.' });
                    }

                    // Hem Auth'tan hem pending'den sil
                    await auth.deleteUser(uid);
                    await pendingDocRef.delete();
                    return res.status(200).json({ success: true });
                }

                const targetData = targetSnapshot.data();

                // Yetki Denetimi
                if (callerRole !== 'super_admin' && (!['company_admin', 'admin'].includes(callerRole) || callerCompanyId !== targetData.companyId)) {
                    return res.status(403).json({ error: 'Bu kullanıcıyı silmek için yetkiniz yok.' });
                }

                // Firebase Auth'tan sil
                await auth.deleteUser(uid);

                // Firestore'dan sil
                await targetDocRef.delete();

                return res.status(200).json({ success: true });
            }

            case 'sendPushNotification': {
                // Bildirim Gönderme Eylemi (Yalnızca Super Admin veya ilgili Şirketin Yöneticisi)
                if (callerRole !== 'super_admin' && !['company_admin', 'admin'].includes(callerRole) && callerRole !== 'admin') {
                    return res.status(403).json({ error: 'Bildirim göndermek için yönetici yetkiniz bulunmamaktadır.' });
                }

                const { targetUid, allCompany, title, body, imageUrl, targetTab, vibrationPattern, buttonMode, customNavLabel, buttons, requireAck } = payload;
                
                if (!title || !body) {
                    return res.status(400).json({ error: 'Eksik parametreler: Başlık ve mesaj metni zorunludur.' });
                }

                const targetCompanyId = (callerRole === 'super_admin' && payload.companyId) ? payload.companyId : (callerCompanyId || payload.companyId);
                if (!targetCompanyId) {
                    return res.status(400).json({ error: 'Hata: Şirket kimliği bulunamadı.' });
                }

                let tokens = [];

                if (payload.targetTokens && Array.isArray(payload.targetTokens) && payload.targetTokens.length > 0) {
                    // Kullanıcının seçtiği belirli cihazların FCM tokenları
                    tokens = payload.targetTokens;
                } else if (allCompany) {
                    // Şirketteki tüm onaylı kullanıcıların FCM tokenlarını çek
                    const usersSnapshot = await db.collection('approved_users')
                        .where('companyId', '==', targetCompanyId)
                        .get();
                    
                    usersSnapshot.forEach(doc => {
                        const userData = doc.data();
                        if (userData.fcmTokens && Array.isArray(userData.fcmTokens)) {
                            tokens.push(...userData.fcmTokens);
                        }
                    });
                } else if (targetUid) {
                    // Belirli bir kullanıcının tokenlarını çek
                    const userDoc = await db.collection('approved_users').doc(targetUid).get();
                    if (userDoc.exists) {
                        const userData = userDoc.data();
                        
                        // Yetki Denetimi: Şirket yöneticisi sadece kendi şirketindeki birine gönderebilir
                        if (callerRole !== 'super_admin' && userData.companyId !== targetCompanyId) {
                            return res.status(403).json({ error: 'Bu kullanıcıya bildirim göndermek için yetkiniz yok.' });
                        }

                        if (userData.fcmTokens && Array.isArray(userData.fcmTokens)) {
                            tokens.push(...userData.fcmTokens);
                        }
                    } else {
                        return res.status(404).json({ error: 'Hedef kullanıcı bulunamadı.' });
                    }
                } else {
                    return res.status(400).json({ error: 'Hatalı parametreler: targetTokens, targetUid veya allCompany belirtilmelidir.' });
                }

                // Benzersiz tokenlar
                tokens = [...new Set(tokens)].filter(t => !!t);

                // Dinamik butonlar listesi
                let finalButtons = Array.isArray(buttons) ? buttons : [];
                if (finalButtons.length === 0) {
                    if (buttonMode === 'ack' || buttonMode === 'both' || requireAck) {
                        finalButtons.push({ id: 'btn_ack_app', label: 'Onayladım', icon: 'check', actionType: 'ack_approved', style: 'emerald' });
                        finalButtons.push({ id: 'btn_ack_rej', label: 'Sorun Var', icon: 'x', actionType: 'ack_rejected', style: 'red' });
                    }
                    if ((buttonMode === 'nav' || buttonMode === 'both') && targetTab) {
                        finalButtons.unshift({ id: `btn_nav_${targetTab}`, label: customNavLabel || 'Sayfayı Aç', icon: 'map_pin', actionType: 'navigate', targetTab: targetTab, style: 'indigo' });
                    }
                }

                const isAckNeeded = finalButtons.some(b => b.actionType === 'ack_approved' || b.actionType === 'ack_rejected');

                // Bildirimi Firestore company_notifications koleksiyonuna arşivle
                const notifRecord = {
                    companyId: targetCompanyId,
                    senderUid: callerUid,
                    senderEmail: callerEmail,
                    targetType: allCompany ? 'all' : 'user',
                    targetUid: targetUid || null,
                    title: title.trim(),
                    body: body.trim(),
                    imageUrl: imageUrl ? imageUrl.trim() : null,
                    targetTab: targetTab || 'dashboard',
                    vibrationPattern: vibrationPattern || 'general',
                    buttons: finalButtons,
                    buttonMode: buttonMode || 'custom',
                    customNavLabel: customNavLabel ? customNavLabel.trim() : null,
                    requireAck: isAckNeeded,
                    acknowledgements: {},
                    readBy: [],
                    createdAt: new Date().toISOString()
                };

                const savedNotifDoc = await db.collection('company_notifications').add(notifRecord);

                if (tokens.length === 0) {
                    return res.status(200).json({ 
                        success: true, 
                        message: 'Bildirim arşive kaydedildi fakat şu anda bu şirkette bildirim iznini açmış aktif cihaz bulunamadı.', 
                        sentCount: 0,
                        notificationId: savedNotifDoc.id
                    });
                }

                // Titreşim paterni
                // Push bildirim aksiyon butonları
                const pushActions = [];
                finalButtons.slice(0, 3).forEach(b => {
                    if (b.actionType === 'ack_approved') {
                        pushActions.push({ action: 'ack_approved', title: b.label || 'Onayladım' });
                    } else if (b.actionType === 'ack_rejected') {
                        pushActions.push({ action: 'ack_rejected', title: b.label || 'Sorun Var' });
                    } else if (b.actionType === 'navigate' || b.targetTab) {
                        pushActions.push({ action: `nav_${b.targetTab || 'dashboard'}`, title: b.label || 'Sayfayı Aç' });
                    }
                });

                // Firebase Cloud Messaging üzerinden multicast gönderim
                try {
                    const message = {
                        notification: {
                            title: title.trim(),
                            body: body.trim()
                        },
                        data: {
                            notificationId: savedNotifDoc.id,
                            title: title.trim(),
                            body: body.trim(),
                            targetTab: targetTab || 'detaylar',
                            buttons: JSON.stringify(finalButtons),
                            requireAck: isAckNeeded ? 'true' : 'false',
                            click_action: targetTab ? `/#tab=${targetTab}` : '/'
                        },
                        webpush: {
                            headers: {
                                Urgency: 'high'
                            },
                            notification: {
                                title: title.trim(),
                                body: body.trim(),
                                icon: '/tir-clear.png',
                                badge: '/tir-clear.png',
                                silent: true, // TAMAMEN SESSIZ - TARAYICI VE SISTEM SESI KAPALI
                                tag: `inaner-${savedNotifDoc.id}`, // Tekrarlanan bildirimleri engeller
                                renotify: false,
                                actions: pushActions,
                                data: {
                                    notificationId: savedNotifDoc.id,
                                    targetTab: targetTab || 'detaylar',
                                    buttons: JSON.stringify(finalButtons),
                                    url: targetTab ? `/#tab=${targetTab}` : '/'
                                }
                            },
                            fcmOptions: {
                                link: targetTab ? `/#tab=${targetTab}` : '/'
                            }
                        },
                        apns: {
                            payload: {
                                aps: {
                                    'alert': { title: title.trim(), body: body.trim() },
                                    'badge': 1,
                                    'content-available': 1
                                }
                            }
                        },
                        tokens: tokens
                    };

                    const response = await admin.messaging().sendEachForMulticast(message);
                    
                    // Geçersiz/hatalı tokenları temizleme
                    const invalidTokens = [];
                    response.responses.forEach((resp, idx) => {
                        if (!resp.success) {
                            const errorCode = resp.error?.code;
                            if (errorCode === 'messaging/invalid-registration-token' || errorCode === 'messaging/registration-token-not-registered') {
                                invalidTokens.push(tokens[idx]);
                            }
                        }
                    });

                    if (invalidTokens.length > 0) {
                        const batch = db.batch();
                        const usersSnapshot = await db.collection('approved_users').get();
                        usersSnapshot.forEach(doc => {
                            const data = doc.data();
                            if (data.fcmTokens && Array.isArray(data.fcmTokens)) {
                                const newTokens = data.fcmTokens.filter(t => !invalidTokens.includes(t));
                                if (newTokens.length !== data.fcmTokens.length) {
                                    batch.update(doc.ref, { fcmTokens: newTokens });
                                }
                            }
                        });
                        await batch.commit();
                    }

                    return res.status(200).json({ 
                        success: true, 
                        successCount: response.successCount, 
                        failureCount: response.failureCount,
                        sentCount: response.successCount,
                        notificationId: savedNotifDoc.id
                    });
                } catch (messagingError) {
                    console.error('FCM Multicast gönderim hatası:', messagingError);
                    return res.status(500).json({ error: 'Bildirim gönderilirken bir hata oluştu.', details: messagingError.message });
                }
            }

            case 'acknowledgeNotification': {
                // Şoförün / Personelin bildirimi onaylama veya sorun bildirme eylemi
                const { notificationId, status, note } = payload;
                if (!notificationId || !status) {
                    return res.status(400).json({ error: 'notificationId ve status parametreleri zorunludur.' });
                }

                const notifRef = db.collection('company_notifications').doc(notificationId);
                const notifDoc = await notifRef.get();
                if (!notifDoc.exists) {
                    return res.status(404).json({ error: 'Bildirim kaydı bulunamadı.' });
                }

                const callerDoc = await db.collection('approved_users').doc(callerUid).get();
                const driverName = callerDoc.exists ? (callerDoc.data().username || callerDoc.data().displayName || callerEmail) : callerEmail;

                await notifRef.update({
                    [`acknowledgements.${callerUid}`]: {
                        status: status === 'approved' ? 'approved' : 'rejected',
                        respondedAt: new Date().toISOString(),
                        driverName,
                        note: note || ''
                    },
                    readBy: admin.firestore.FieldValue.arrayUnion(callerUid)
                });

                return res.status(200).json({ success: true, status });
            }

            case 'markNotificationRead': {
                const { notificationId } = payload;
                if (!notificationId) {
                    return res.status(400).json({ error: 'notificationId parametresi zorunludur.' });
                }

                const notifRef = db.collection('company_notifications').doc(notificationId);
                await notifRef.update({
                    readBy: admin.firestore.FieldValue.arrayUnion(callerUid)
                });

                return res.status(200).json({ success: true });
            }

            default:
                return res.status(400).json({ error: `Geçersiz eylem: ${action}` });
        }
    } catch (error) {
        console.error(`Admin islemi sırasında hata (${action}):`, error);
        return res.status(500).json({ error: 'Eylem gerçekleştirilirken sunucu hatası oluştu.', details: error.message });
    }
}
