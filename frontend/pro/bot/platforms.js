import { db } from './db.js';

// The list the mini app shows. Kept for 30 seconds so a busy channel does not hit the database every time.
let cache = { at: 0, data: [] };

export async function listPlatforms() {
  if (Date.now() - cache.at > 30000) {
    const { data, error } = await db()
      .from('eb_platforms')
      .select('id,name,logo_url,link,bonus,tagline,color,is_verified,last_tested,test_note')
      .eq('is_active', true)
      .order('is_verified', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) throw error;
    cache = { at: Date.now(), data };
  }
  return cache.data;
}
