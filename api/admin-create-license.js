const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const ADMIN_USER_ID = '8693c628-8688-410c-816a-c6365bc93337';
const ADMIN_EMAIL = 'waiswadaniel24@gmail.com';
const PRICES = { ORD: 150000, PREM: 300000 };
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function htmlEscape(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) return res.status(503).json({ error: 'License service is not configured' });

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  if (authError || !authData.user) return res.status(401).json({ error: 'Invalid session' });
  const user = authData.user;
  if (!user.email_confirmed_at || (user.id !== ADMIN_USER_ID && user.email?.toLowerCase() !== ADMIN_EMAIL)) {
    return res.status(403).json({ error: 'Not authorized' });
  }

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : req.body || {};
  const hwid = typeof body.hwid === 'string' ? body.hwid.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim().slice(0, 120) : 'Customer';
  const tier = body.tier;
  if (!/^[A-Za-z0-9._:-]{6,160}$/.test(hwid) || !EMAIL_PATTERN.test(email) || email.length > 254 || !PRICES[tier]) {
    return res.status(400).json({ error: 'Valid device ID, email, and tier are required' });
  }

  try {
    const { data: existing, error: lookupError } = await supabase
      .from('licenses')
      .select('id, is_active, license_key')
      .eq('hwid', hwid)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing?.is_active && existing.license_key) {
      return res.status(409).json({ error: 'This device already has an active license' });
    }

    const hash = crypto.createHash('sha256').update(hwid).digest('hex').slice(0, 16);
    const licenseKey = `SSEWASSWA-${tier}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${hash}`;
    const license = {
      hwid,
      email,
      customer_name: customerName || 'Customer',
      tier,
      amount_paid: PRICES[tier],
      is_active: true,
      license_key: licenseKey,
      payment_reference: typeof body.payment_reference === 'string' ? body.payment_reference.slice(0, 120) : `MANUAL-${crypto.randomUUID()}`,
      activated_at: new Date().toISOString(),
    };
    const saveResult = existing
      ? await supabase.from('licenses').update(license).eq('id', existing.id).eq('is_active', false).select('id').maybeSingle()
      : await supabase.from('licenses').insert(license).select('id').single();
    if (saveResult.error) throw saveResult.error;
    if (!saveResult.data) return res.status(409).json({ error: 'License state changed; refresh and try again' });

    let emailSent = false;
    if (process.env.DEV_EMAIL && process.env.GMAIL_APP_PASS) {
      try {
        const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.DEV_EMAIL, pass: process.env.GMAIL_APP_PASS } });
        await transporter.sendMail({
          from: `"Ssewasswa Comforts Technologies" <${process.env.DEV_EMAIL}>`,
          to: email,
          subject: `Your Ssewasswa ERP ${tier === 'PREM' ? 'Premium' : 'Ordinary'} Activation Key`,
          html: `<p>Hello ${htmlEscape(customerName)},</p><p>Your license key is:</p><h2 style="font-family:monospace">${licenseKey}</h2>`,
        });
        emailSent = true;
      } catch (emailError) {
        console.error('[Admin License] Email delivery failed:', emailError.message);
      }
    }

    return res.status(200).json({ status: 'success', license_key: licenseKey, tier, email_sent: emailSent });
  } catch (error) {
    console.error('[Admin License] Creation failed:', error.message);
    return res.status(503).json({ error: 'Could not save the license. Please retry.' });
  }
};
