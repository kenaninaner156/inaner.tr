import { EInvoiceApi } from 'e-fatura';
import { requireApprovedUser, setStrictCors } from '../lib/apiAuth.js';
import { getCompanyGibCredentials } from '../lib/gibSecrets.js';

export default async function handler(req, res) {
    setStrictCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const caller = await requireApprovedUser(req, res);
    if (!caller) return;

    const startTime = Date.now();
    let api = null;
    try {
        const isCallerAdmin = ['super_admin', 'company_admin', 'admin'].includes(caller.role);
        let username = isCallerAdmin ? (req.body?.gibUsername || req.query?.gibUsername) : undefined;
        let password = isCallerAdmin ? (req.body?.gibPassword || req.query?.gibPassword) : undefined;
        let testMode = req.body?.gibTestMode !== undefined
            ? req.body.gibTestMode
            : (req.query?.gibTestMode !== undefined ? req.query.gibTestMode === 'true' : undefined);

        if (!username || !password) {
            const creds = await getCompanyGibCredentials(caller.companyId || 'inaner_logistics', caller.idToken);
            username = username || creds.gibUsername;
            password = password || creds.gibPassword;
            if (testMode === undefined) testMode = creds.gibTestMode;
        }
        if (testMode === undefined) testMode = false;

        if (!username || !password) {
            return res.json({
                success: true,
                status: 'unconfigured',
                message: 'GİB Giriş Bilgileri Yapılandırılmadı',
                latencyMs: 0,
                testMode: false
            });
        }

        api = new EInvoiceApi();
        api.setCredentials({ username, password });
        api.setTestMode(Boolean(testMode));

        await api.initAccessToken();
        const latencyMs = Date.now() - startTime;

        let healthStatus = 'optimal';
        if (latencyMs > 3500) {
            healthStatus = 'slow';
        }

        return res.json({
            success: true,
            status: healthStatus,
            message: healthStatus === 'optimal' ? 'GİB Servisi Aktif' : 'GİB Servisinde Yoğunluk Var',
            latencyMs,
            testMode: Boolean(testMode),
            lastChecked: new Date().toISOString()
        });
    } catch (err) {
        const latencyMs = Date.now() - startTime;
        return res.json({
            success: false,
            status: 'down',
            message: 'GİB Servisleri Yanıt Vermiyor (Yoğun / Bakımda)',
            error: err.message,
            latencyMs,
            lastChecked: new Date().toISOString()
        });
    } finally {
        if (api) {
            try { await api.logout(); } catch { /* ignore */ }
        }
    }
}
