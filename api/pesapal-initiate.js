const { createClient } = require('@supabase/supabase-js');

const PRICES = { ORD: 150000, PREM: 300000 };
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REFERENCE_PATTERN = /^SSEW-[A-F0-9]{8}$/;
const PESAPAL_API_BASE = process.env.PESAPAL_API_BASE || 'https://pay.pesapal.com/v3';

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : req.body || {};
  const tier = body.tier;
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const hwid = typeof body.hwid === 'string' ? body.hwid.trim() : '';
  const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim().slice(0, 120) : 'Customer';
  const reference = typeof body.reference === 'string' ? body.reference.trim().toUpperCase() : '';
  if (!PRICES[tier] || !EMAIL_PATTERN.test(email) || email.length > 254 || !hwid || !REFERENCE_PATTERN.test(reference)) {
    return res.status(400).json({ error: 'Valid tier, email, device ID, and payment reference are required' });
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(503).json({ error: 'Payment service is not configured' });
  }

  const amount = PRICES[tier];
  const tierName = tier === 'PREM' ? 'Premium' : 'Ordinary';
  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const { data: pending, error: pendingError } = await supabase
      .from('licenses')
      .select('id, hwid, email, customer_name, tier, is_active, license_key')
      .eq('payment_reference', reference)
      .eq('hwid', hwid)
      .eq('email', email)
      .eq('tier', tier)
      .eq('is_active', false)
      .is('license_key', null)
      .maybeSingle();
    if (pendingError) throw pendingError;
    if (!pending) return res.status(409).json({ error: 'Payment reference is invalid or expired. Generate a new reference and retry.' });

    const consumerKey = process.env.PESAPAL_CONSUMER_KEY;
    const consumerSecret = process.env.PESAPAL_CONSUMER_SECRET;
    const notificationId = process.env.PESAPAL_IPN_ID;
    if (!consumerKey || !consumerSecret || !notificationId) {
      return res.status(200).json({
        status: 'manual',
        amount,
        tier: tierName,
        instructions: `Pesapal is unavailable. Pay UGX ${amount.toLocaleString()} using reference ${reference}, then contact support to confirm payment.`,
        whatsapp: 'https://wa.me/256752971118',
      });
    }

    const tokenResponse = await fetch(`${PESAPAL_API_BASE}/api/Auth/RequestToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consumer_key: consumerKey, consumer_secret: consumerSecret }),
    });
    if (!tokenResponse.ok) throw new Error(`Pesapal authentication returned ${tokenResponse.status}`);
    const tokenData = await tokenResponse.json();
    if (!tokenData.token) throw new Error('Pesapal did not return an access token');

    const orderResponse = await fetch(`${PESAPAL_API_BASE}/api/Transactions/SubmitOrderRequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenData.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        id: reference,
        currency: 'UGX',
        amount,
        description: `Ssewasswa ERP ${tierName} Access — annual subscription`,
        callback_url: process.env.PESAPAL_CALLBACK_URL || 'https://ssewasswa-school.pages.dev/welcome',
        notification_id: notificationId,
        billing_address: {
          email_address: email,
          first_name: customerName || 'Customer',
          phone_number: '',
        },
      }),
    });
    if (!orderResponse.ok) throw new Error(`Pesapal order submission returned ${orderResponse.status}`);
    const orderData = await orderResponse.json();
    if (!orderData.redirect_url || !orderData.order_tracking_id) {
      throw new Error('Pesapal did not return a checkout URL and tracking ID');
    }

    return res.status(200).json({
      status: 'pesapal',
      redirect_url: orderData.redirect_url,
      order_tracking_id: orderData.order_tracking_id,
      amount,
      tier: tierName,
    });
  } catch (error) {
    console.error('[Pesapal Initiate] Checkout failed:', error.message);
    return res.status(502).json({ error: 'Could not start secure checkout. Please retry or use manual payment.' });
  }
};
