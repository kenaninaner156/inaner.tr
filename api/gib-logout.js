import { requireApprovedUser, setStrictCors } from '../lib/apiAuth.js';
import { getCompanyGibCredentials } from '../lib/gibSecrets.js';
import { EInvoiceApi } from 'e-fatura';

export default async function handler(req, res) {
    setStrictCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Sadece POST kabul edilir.' });
    }

    const caller = await requireApprovedUser(req, res, { adminOnly: true });
    if (!caller) return;

    const callerCompanyId = caller.companyId;
    if (!callerCompanyId) {
        return res.status(403).json({ error: 'Bağlı olduğunuz bir şirket bulunamadı.' });
    }

    let api = null;
    try {
        const { gibUsername, gibPassword, gibTestMode = true } = await getCompanyGibCredentials(callerCompanyId, caller.idToken);

        if (!gibUsername || !gibPassword) {
            return res.status(400).json({ error: 'GİB portal giriş bilgileri (kullanıcı adı ve şifre) tanımlı değil.' });
        }

        api = new EInvoiceApi();
        api.setCredentials({ username: gibUsername, password: gibPassword });
        api.setTestMode(Boolean(gibTestMode));

        try {
            await api.initAccessToken();
        } catch (loginErr) {
            // Oturum askıda olsa bile mevcut nesne üzerinden doğrudan logout denemesi yap
            try { await api.logout(); } catch { /* ignore */ }
            throw loginErr;
        }

        // Yanıt gönderilmeden ÖNCE GİB oturumunun kesin olarak sonlandırılmasını bekle (Serverless donma koruması)
        await api.logout();
        api = null;

        return res.status(200).json({
            success: true,
            message: 'GİB portal oturumu başarıyla sonlandırıldı.'
        });
    } catch (err) {
        console.error('GİB Oturum kapatma hatası:', err);

        if (api) {
            try { await api.logout(); } catch { /* ignore */ }
        }

        let errorMessage = err.message || 'GİB oturumu sonlandırılırken hata oluştu.';
        if (err.response && err.response.data) {
            const data = err.response.data;
            const messages = data.messages || [];

            const hasMultipleLoginMsg = messages.some((msg) => {
                const textStr = typeof msg === 'string' ? msg : (msg && (msg.msg || msg.text)) || '';
                return (
                    textStr.toLowerCase().includes('birden fazla') ||
                    textStr.toLowerCase().includes('ayni anda') ||
                    textStr.toLowerCase().includes('aynı anda') ||
                    textStr.toLowerCase().includes('oturum')
                );
            });

            if (hasMultipleLoginMsg) {
                errorMessage = 'GİB e-Arşiv sisteminde başka bir cihazda/tarayıcıda açık oturum algılandı. Diğer oturumu kapatıp 1-2 dakika bekledikten sonra tekrar deneyin.';
            } else if (messages.length > 0) {
                errorMessage = messages.map((m) => (typeof m === 'string' ? m : (m.msg || m.text))).join(' ');
            }
        }

        return res.status(500).json({ error: errorMessage });
    }
}
