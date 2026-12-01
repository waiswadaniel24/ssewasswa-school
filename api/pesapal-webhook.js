const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const PRICES = { ORD: 150000, PREM: 300000 };
const PESAPAL_API_BASE = process.env.PESAPAL_API_BASE || 'https://pay.pesapal.com/v3';

function htmlEscape(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function getPesapalToken() {
  const consumerKey = process.env.PESAPAL_CONSUMER_KEY;
  const consumerSecret = process.env.PESAPAL_CONSUMER_SECRET;
  if (!consumerKey || !consumerSecret) throw new Error('Pesapal credentials are not configured');

  const response = await fetch(`${PESAPAL_API_BASE}/api/Auth/RequestToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ consumer_key: consumerKey, consumer_secret: consumerSecret }),
  });
  if (!response.ok) throw new Error(`Pesapal authentication returned ${response.status}`);
  const data = await response.json();
  if (!data.token) throw new Error('Pesapal did not return an access token');
  return data.token;
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'HEAD') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });

  const query = req.query || {};
  const trackingId = query.OrderTrackingId || query.orderTrackingId || query.order_tracking_id;
  const merchantReference = query.OrderMerchantReference || query.orderMerchantReference || query.merchant_reference;
  if (!trackingId && !merchantReference) {
    return res.status(200).json({ status: 'ok', message: 'Pesapal IPN endpoint is active' });
  }
  if (!trackingId || !merchantReference) {
    return res.status(400).json({ error: 'Incomplete Pesapal notification' });
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(503).json({ error: 'Payment verification is temporarily unavailable' });
  }

  try {
    const token = await getPesapalToken();
    const statusUrl = new URL(`${PESAPAL_API_BASE}/api/Transactions/GetTransactionStatus`);
    statusUrl.searchParams.set('orderTrackingId', String(trackingId));
    const statusResponse = await fetch(statusUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });
    if (!statusResponse.ok) throw new Error(`Pesapal status lookup returned ${statusResponse.status}`);
    const transaction = await statusResponse.json();

    const gatewayReference = transaction.merchant_reference || transaction.order_merchant_reference;
    if (String(gatewayReference || '') !== String(merchantReference)) {
      return res.status(401).json({ error: 'Payment reference did not match the verified transaction' });
    }
    if (Number(transaction.status_code) !== 1) {
      return res.status(200).json({ status: 'pending', received: true });
    }

    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: pending, error: pendingError } = await supabase
      .from('licenses')
      .select('id, hwid, email, customer_name, tier, payment_reference, is_active, license_key')
      .eq('payment_reference', String(merchantReference))
      .maybeSingle();
    if (pendingError) throw pendingError;
    if (!pending) return res.status(202).json({ status: 'unmatched', received: true });
    if (pending.is_active && pending.license_key) {
      return res.status(200).json({ status: 'already_processed', received: true });
    }

    const expectedAmount = PRICES[pending.tier];
    if (!expectedAmount || Number(transaction.amount) !== expectedAmount || transaction.currency !== 'UGX') {
      return res.status(400).json({ error: 'Verified transaction amount or currency does not match the pending order' });
    }

    const hash = crypto.createHash('sha256').update(pending.hwid).digest('hex').slice(0, 16);
    const licenseKey = `SSEWASSWA-${pending.tier}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${hash}`;
    const { data: activated, error: activationError } = await supabase
      .from('licenses')
      .update({
        license_key: licenseKey,
        is_active: true,
        amount_paid: expectedAmount,
        activated_at: new Date().toISOString(),
      })
      .eq('id', pending.id)
      .eq('is_active', false)
      .is('license_key', null)
      .select('id')
      .maybeSingle();
    if (activationError) throw activationError;
    if (!activated) return res.status(200).json({ status: 'already_processed', received: true });

    if (process.env.DEV_EMAIL && process.env.GMAIL_APP_PASS) {
      const tierName = pending.tier === 'PREM' ? 'Premium' : 'Ordinary';
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.DEV_EMAIL, pass: process.env.GMAIL_APP_PASS },
      });
      await transporter.sendMail({
        from: `"Ssewasswa Comforts Technologies" <${process.env.DEV_EMAIL}>`,
        to: pending.email,
        subject: `Your Ssewasswa ERP ${tierName} Activation Key`,
        html: `<h2>Thank you for your subscription, ${htmlEscape(pending.customer_name)}!</h2>
          <p>Your ${tierName} Access activation key is:</p>
          <h1 style="font-family:monospace">${licenseKey}</h1>
          <p>Amount paid: UGX ${expectedAmount.toLocaleString()}</p>
          <p>Download the desktop app from <a href="https://ssewasswa-school.pages.dev">our website</a>.</p>`,
      });
    }

    return res.status(200).json({ status: 'success', received: true });
  } catch (error) {
    console.error('[Pesapal Webhook] Verification failed:', error.message);
    return res.status(503).json({ error: 'Could not verify payment notification; retry later' });
  }
};
