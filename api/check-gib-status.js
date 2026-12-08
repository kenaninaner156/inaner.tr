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

        // GİB oturumu açmadan portal erişilebilirliğini ve gecikmesini ölç (aktif oturum çakışmasını önler)
        const baseUrl = testMode
            ? 'https://earsivportaltest.efatura.gov.tr'
            : 'https://earsivportal.efatura.gov.tr';
        const probeUrl = `${baseUrl}/intragiris.html`;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6500);
        let probeRes;
        try {
            probeRes = await fetch(probeUrl, { method: 'HEAD', signal: controller.signal });
            if (probeRes.status === 405) {
                probeRes = await fetch(probeUrl, { method: 'GET', signal: controller.signal });
            }
        } finally {
            clearTimeout(timeoutId);
        }

        if (!probeRes.ok) {
            throw new Error(`GİB portal HTTP ${probeRes.status}`);
        }

        const latencyMs = Date.now() - startTime;
        const healthStatus = latencyMs > 3500 ? 'slow' : 'optimal';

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
    }
}
