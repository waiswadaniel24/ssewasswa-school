const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const PRICES = { ORD: 150000, PREM: 300000 };
const MAX_BODY_BYTES = 32768;

function parseMomoSMS(text) {
  const sms = String(text || '').trim();
  if (!sms) return null;
  const amountMatch = sms.match(/UGX\.?\s*([\d,]+)/i);
  const referenceMatch = sms.match(/SSEW-[A-F0-9]{8}/i);
  const amount = amountMatch ? Number.parseInt(amountMatch[1].replace(/,/g, ''), 10) : 0;
  const phoneMatch = sms.match(/\+?256\d{9}|0\d{9}/);
  const network = /airtel/i.test(sms) || /075/i.test(sms) ? 'Airtel' : /mtn/i.test(sms) || /078|077/i.test(sms) ? 'MTN' : 'unknown';
  return { amount, reference: referenceMatch?.[0]?.toUpperCase() || null, senderPhone: phoneMatch?.[0] || null, network };
}

async function readRequestBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function signatureMatches(signature, rawBody, secret) {
  const normalized = String(signature || '').replace(/^sha256=/i, '').trim();
  if (!/^[a-f0-9]{64}$/i.test(normalized)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const supplied = Buffer.from(normalized, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const secret = process.env.SMS_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Payment notification verification is not configured' });

  let rawBody;
  try {
    rawBody = await readRequestBody(req);
  } catch (error) {
    return res.status(error.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400).json({ error: 'Invalid request body' });
  }
  const signature = req.headers['x-sms-signature'] || req.headers['x-signature'] || req.headers['x-webhook-signature'];
  if (!signatureMatches(signature, rawBody, secret)) {
    return res.status(401).json({ error: 'Invalid payment notification signature' });
  }

  let body;
  const rawText = rawBody.toString('utf8');
  try {
    body = JSON.parse(rawText);
  } catch {
    body = { text: rawText };
  }
  const smsText = typeof body === 'string' ? body : body.text || body.message || body.sms || body.body || '';
  const parsed = parseMomoSMS(smsText);
  if (!parsed?.reference || !parsed.amount) {
    return res.status(202).json({ status: 'unmatched', received: true });
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) return res.status(503).json({ error: 'Payment processing is temporarily unavailable' });
  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const { data: pending, error: lookupError } = await supabase
      .from('licenses')
      .select('id, hwid, email, customer_name, tier, payment_reference, is_active, license_key')
      .eq('payment_reference', parsed.reference)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!pending) return res.status(202).json({ status: 'unmatched', received: true });
    if (pending.is_active && pending.license_key) {
      return res.status(200).json({ status: 'already_processed', received: true });
    }

    const expectedAmount = PRICES[pending.tier];
    if (!expectedAmount || parsed.amount !== expectedAmount) {
      return res.status(400).json({ error: 'Payment amount does not match the pending order' });
    }

    const hash = crypto.createHash('sha256').update(pending.hwid).digest('hex').slice(0, 16);
    const licenseKey = `SSEWASSWA-${pending.tier}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${hash}`;
    const { data: activated, error: activationError } = await supabase
      .from('licenses')
      .update({
        license_key: licenseKey,
        is_active: true,
        amount_paid: expectedAmount,
        sms_sender_phone: parsed.senderPhone,
        sms_network: parsed.network,
        activated_at: new Date().toISOString(),
      })
      .eq('id', pending.id)
      .eq('is_active', false)
      .is('license_key', null)
      .select('id')
      .maybeSingle();
    if (activationError) throw activationError;
    if (!activated) return res.status(200).json({ status: 'already_processed', received: true });

    let emailSent = false;
    if (pending.email && process.env.DEV_EMAIL && process.env.GMAIL_APP_PASS) {
      try {
        const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.DEV_EMAIL, pass: process.env.GMAIL_APP_PASS } });
        await transporter.sendMail({
          from: `"Ssewasswa Comforts Technologies" <${process.env.DEV_EMAIL}>`,
          to: pending.email,
          subject: `Your Ssewasswa ERP ${pending.tier === 'PREM' ? 'Premium' : 'Ordinary'} Activation Key`,
          html: `<p>Thank you for your payment, ${escapeHtml(pending.customer_name)}.</p><p>Your activation key:</p><h2 style="font-family:monospace">${licenseKey}</h2><p>Amount paid: UGX ${expectedAmount.toLocaleString()}</p>`,
        });
        emailSent = true;
      } catch (error) {
        console.error('[SMS Payment] License email delivery failed:', error.message);
      }
    }

    return res.status(200).json({ status: 'success', received: true, email_sent: emailSent });
  } catch (error) {
    console.error('[SMS Payment] Processing failed:', error.message);
    return res.status(503).json({ error: 'Could not process payment notification; retry later' });
  }
};

module.exports.config = {
  api: { bodyParser: false },
};
