const { getDb } = require('./db.js');

async function main() {
  const db = await getDb();
  const settings = await db.get('SELECT * FROM autopilot_settings WHERE user_id = 1');
  console.log('=== Autopilot Settings ===');
  console.log(settings);
}

main().catch(console.error);
