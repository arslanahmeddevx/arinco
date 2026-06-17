const { getDb } = require('./db.js');

async function main() {
  const db = await getDb();
  const senders = await db.all('SELECT id, email, limit_per_campaign, daily_limit, sent_today_count, last_campaign_completed_at FROM senders');
  console.log('=== Senders Limits ===');
  console.log(senders);
  
  const campaigns = await db.all('SELECT id, name, status, assigned_sender_id FROM campaigns ORDER BY id DESC LIMIT 5');
  console.log('=== Campaigns Status ===');
  console.log(campaigns);
}

main().catch(console.error);
