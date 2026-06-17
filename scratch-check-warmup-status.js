const { getDb } = require('./db.js');

async function main() {
  const db = await getDb();
  const senders = await db.all('SELECT id, email, warmup_active, warmup_limit_current, daily_limit, sent_today_count FROM senders');
  console.log('=== Senders Warmup status ===');
  console.log(senders);
}

main().catch(console.error);
