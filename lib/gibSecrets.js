/* global process */
import { db } from './firebaseAdmin.js';

function getProjectId() {
    return (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'v2-tir').trim();
}

function parseSimpleFields(fields = {}) {
    const out = {};
    for (const [k, v] of Object.entries(fields)) {
        if (v.stringValue !== undefined) out[k] = v.stringValue;
        else if (v.booleanValue !== undefined) out[k] = v.booleanValue;
        else if (v.integerValue !== undefined) out[k] = Number(v.integerValue);
        else if (v.doubleValue !== undefined) out[k] = Number(v.doubleValue);
        else if (v.nullValue !== undefined) out[k] = null;
    }
    return out;
}

function toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    return { stringValue: String(val) };
}

async function restGetDoc(collectionName, docId, idToken) {
    if (!idToken) return null;
    const projectId = getProjectId();
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
    const res = await fetch(url, {
        headers: { Authorization: `Bearer ${idToken}` }
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.fields ? parseSimpleFields(json.fields) : null;
}

async function restPatchDoc(collectionName, docId, payload, idToken) {
    if (!idToken) throw new Error('Oturum anahtarı eksik.');
    const projectId = getProjectId();
    const keys = Object.keys(payload);
    const mask = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}?${mask}`;
    const fields = {};
    for (const [k, v] of Object.entries(payload)) {
        fields[k] = toFirestoreValue(v);
    }
    const res = await fetch(url, {
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ fields })
    });
    if (!res.ok) {
        const errTxt = await res.text();
        throw new Error(`Gizli kasa güncellenemedi: ${errTxt}`);
    }
}

/**
 * Şirketin GİB giriş bilgilerini izole kasadan (`company_secrets/{companyId}`) okur.
 * Henüz taşınmamış eski veriler varsa `company_data/{docId}` üzerinden şeffaf yedekleme yapar ve kasaya taşır.
 */
export async function getCompanyGibCredentials(companyId = 'inaner_logistics', callerIdToken = null) {
    const cleanCompanyId = companyId || 'inaner_logistics';
    const legacyDocId = cleanCompanyId === 'inaner_logistics' ? 'info' : `${cleanCompanyId}_info`;

    let secretData = null;
    let publicData = null;

    if (db) {
        const [secretSnap, publicSnap] = await Promise.all([
            db.collection('company_secrets').doc(cleanCompanyId).get(),
            db.collection('company_data').doc(legacyDocId).get()
        ]);
        if (secretSnap.exists) secretData = secretSnap.data();
        if (publicSnap.exists) publicData = publicSnap.data();
    } else if (callerIdToken) {
        [secretData, publicData] = await Promise.all([
            restGetDoc('company_secrets', cleanCompanyId, callerIdToken),
            restGetDoc('company_data', legacyDocId, callerIdToken)
        ]);
    }

    const gibUsername = secretData?.gibUsername || publicData?.gibUsername || '';
    const gibPassword = secretData?.gibPassword || publicData?.gibPassword || '';
    const gibTestMode = secretData?.gibTestMode ?? publicData?.gibTestMode ?? false;

    // Eski düz metin şifre company_data içinde kalmışsa otomatik olarak company_secrets kasasına taşı
    if (!secretData?.gibPassword && publicData?.gibPassword) {
        try {
            await saveCompanyGibCredentials(cleanCompanyId, {
                gibUsername,
                gibPassword: publicData.gibPassword,
                gibTestMode
            }, callerIdToken);
        } catch {
            // Sessiz devam et; okuma zaten başarılı
        }
    }

    return {
        gibUsername,
        gibPassword,
        gibTestMode: Boolean(gibTestMode),
        hasPassword: Boolean(gibPassword)
    };
}

/**
 * GİB şifresini tarayıcıların genel okuma yaptığı `company_data` yerine izole `company_secrets/{companyId}` kasasına yazar
 * ve `company_data` üzerindeki eski düz metin `gibPassword` alanını temizler.
 */
export async function saveCompanyGibCredentials(companyId = 'inaner_logistics', { gibUsername, gibPassword, gibTestMode }, callerIdToken = null) {
    const cleanCompanyId = companyId || 'inaner_logistics';
    const legacyDocId = cleanCompanyId === 'inaner_logistics' ? 'info' : `${cleanCompanyId}_info`;
    const nowIso = new Date().toISOString();

    if (db) {
        const secretPayload = {
            companyId: cleanCompanyId,
            updatedAt: nowIso
        };
        if (gibUsername !== undefined) secretPayload.gibUsername = String(gibUsername).trim();
        if (gibPassword !== undefined && String(gibPassword).trim() !== '') {
            secretPayload.gibPassword = String(gibPassword).trim();
        }
        if (gibTestMode !== undefined) secretPayload.gibTestMode = Boolean(gibTestMode);

        await db.collection('company_secrets').doc(cleanCompanyId).set(secretPayload, { merge: true });

        const currentSecret = await db.collection('company_secrets').doc(cleanCompanyId).get();
        const hasPassword = Boolean(currentSecret.exists && currentSecret.data()?.gibPassword);

        const adminModule = await import('firebase-admin');
        await db.collection('company_data').doc(legacyDocId).set({
            gibHasPassword: hasPassword,
            gibPassword: adminModule.default.firestore.FieldValue.delete()
        }, { merge: true });

        return { hasPassword };
    }

    // REST Fallback (Yerel Geliştirme)
    const existingSecret = await restGetDoc('company_secrets', cleanCompanyId, callerIdToken);
    const finalPassword = (gibPassword !== undefined && String(gibPassword).trim() !== '')
        ? String(gibPassword).trim()
        : (existingSecret?.gibPassword || '');

    await restPatchDoc('company_secrets', cleanCompanyId, {
        companyId: cleanCompanyId,
        gibUsername: gibUsername !== undefined ? String(gibUsername).trim() : (existingSecret?.gibUsername || ''),
        gibPassword: finalPassword,
        gibTestMode: gibTestMode !== undefined ? Boolean(gibTestMode) : Boolean(existingSecret?.gibTestMode),
        updatedAt: nowIso
    }, callerIdToken);

    await restPatchDoc('company_data', legacyDocId, {
        gibHasPassword: Boolean(finalPassword),
        gibPassword: ''
    }, callerIdToken);

    return { hasPassword: Boolean(finalPassword) };
}
