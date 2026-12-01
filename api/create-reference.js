const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const TIERS = {
  ORD: { amount: 150000 },
  PREM: { amount: 300000 },
};
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HWID_PATTERN = /^[A-Za-z0-9._:-]{6,160}$/;

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : req.body || {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const tier = body.tier;
  const hwid = typeof body.hwid === 'string' ? body.hwid.trim() : '';
  const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim().slice(0, 120) : '';

  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  if (!TIERS[tier]) return res.status(400).json({ error: 'Invalid subscription tier' });
  if (!HWID_PATTERN.test(hwid)) return res.status(400).json({ error: 'A valid device ID is required' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(503).json({ error: 'Payment registration is temporarily unavailable' });
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const reference = `SSEW-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  try {
    const { data: existing, error: lookupError } = await supabase
      .from('licenses')
      .select('id, is_active, license_key')
      .eq('hwid', hwid)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing?.is_active || existing?.license_key) {
      return res.status(409).json({ error: 'This device already has a license. Contact support for renewal.' });
    }

    const pending = {
      hwid,
      email,
      customer_name: customerName || 'Customer',
      tier,
      amount_paid: 0,
      is_active: false,
      license_key: null,
      payment_reference: reference,
      created_at: new Date().toISOString(),
    };
    const result = existing
      ? await supabase.from('licenses').update(pending).eq('id', existing.id).eq('is_active', false).select('id').maybeSingle()
      : await supabase.from('licenses').insert(pending).select('id').single();
    if (result.error) throw result.error;
    if (!result.data) return res.status(409).json({ error: 'Could not reserve this device for payment. Please try again.' });

    const amount = TIERS[tier].amount;
    return res.status(201).json({
      success: true,
      reference,
      amount,
      tier,
      mtn_number: '0789736737',
      airtel_number: '0752971118',
      instructions: `Pay UGX ${amount.toLocaleString()} to MTN 0789736737 or Airtel 0752971118. Use ${reference} as the payment reference.`,
    });
  } catch (error) {
    console.error('[create-reference] Pending payment creation failed:', error.message);
    return res.status(503).json({ error: 'Could not create a payment reference. Please try again.' });
  }
};
