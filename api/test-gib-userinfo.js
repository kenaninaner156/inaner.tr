import { EInvoiceApi } from 'e-fatura';
import { requireApprovedUser, setStrictCors } from '../lib/apiAuth.js';
import { getCompanyGibCredentials } from '../lib/gibSecrets.js';

export default async function handler(req, res) {
    setStrictCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const caller = await requireApprovedUser(req, res, { adminOnly: true });
    if (!caller) return;

    let api = null;
    try {
        const creds = await getCompanyGibCredentials(caller.companyId || 'inaner_logistics', caller.idToken);
        if (!creds.gibUsername || !creds.gibPassword) {
            return res.status(400).json({ success: false, error: 'GİB kimlik bilgileri yapılandırılmamış.' });
        }

        api = new EInvoiceApi();
        const originalSendRequest = api.sendRequest;
        api.sendRequest = async function (url, params, config) {
            if (params && params.assoscmd === 'anologin' && this.username && this.username.length < 10) {
                params.assoscmd = 'login';
            }
            return originalSendRequest.call(this, url, params, config);
        };

        api.setCredentials({ username: creds.gibUsername, password: creds.gibPassword });
        api.setTestMode(creds.gibTestMode || false);

        await api.initAccessToken();
        const userInfo = await api.getUserInformation();
        try { await api.logout(); } catch { /* ignore */ }
        api = null;
        return res.json({ success: true, userInfo });
    } catch (err) {
        if (api) {
            try { await api.logout(); } catch { /* ignore */ }
            api = null;
        }
        return res.status(500).json({ success: false, error: err.message });
    }
}
