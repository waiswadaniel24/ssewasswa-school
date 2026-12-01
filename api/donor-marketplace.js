module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ success: false, error: 'Method not allowed' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(503).json({ success: false, error: 'Directory is temporarily unavailable', donors: [], institutions: [] });
  }

  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const baseUrl = `${supabaseUrl}/rest/v1`;
  try {
    const [donorsResponse, institutionsResponse] = await Promise.all([
      fetch(`${baseUrl}/donors?select=id,donor_name,organization,interest_areas,verified&verified=eq.true&order=created_at.desc&limit=20`, { headers }),
      fetch(`${baseUrl}/donor_institutions?select=id,institution_name,type,location,needs,description,tier,verified&status=eq.active&verified=eq.true&order=created_at.desc&limit=12`, { headers }),
    ]);
    if (!donorsResponse.ok || !institutionsResponse.ok) {
      throw new Error('Directory query failed');
    }
    const [donors, institutions] = await Promise.all([donorsResponse.json(), institutionsResponse.json()]);
    return res.status(200).json({ success: true, donors, institutions });
  } catch (error) {
    console.error('[Donor Marketplace] Directory query failed:', error.message);
    return res.status(503).json({ success: false, error: 'Directory is temporarily unavailable', donors: [], institutions: [] });
  }
};
