module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ success: false, error: 'Method not allowed' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(503).json({ success: false, error: 'Directory is temporarily unavailable', businesses: [] });
  }

  try {
    const response = await fetch(
      `${supabaseUrl}/rest/v1/business_ads?select=id,business_name,category,description,website,logo_url,tier,start_date,end_date&status=eq.active&order=created_at.desc`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
    );
    if (!response.ok) throw new Error('Business directory query failed');
    const businesses = await response.json();
    return res.status(200).json({ success: true, businesses });
  } catch (error) {
    console.error('[Business Directory] Query failed:', error.message);
    return res.status(503).json({ success: false, error: 'Directory is temporarily unavailable', businesses: [] });
  }
};
