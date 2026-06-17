const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const path = require('path');

const dbPath = path.join(__dirname, 'database.sqlite');

async function getDb() {
  const db = await open({
    filename: dbPath,
    driver: sqlite3.Database
  });
  // Enable WAL journal mode and 30s busy timeout for concurrent threads safety
  try {
    await db.run('PRAGMA journal_mode = WAL');
    await db.run('PRAGMA busy_timeout = 30000');
  } catch (e) {
    console.warn('[DB] Failed to configure SQLite WAL and busy timeout pragmas:', e.message);
  }
  return db;
}

const officialTemplates = [
  // 5 Client Outreach Templates (Guest Posting / Link Building Services)
  {
    name: "Client GP: Boost Rankings with Guest Posts",
    subject: "Increase {{domain}}'s organic search traffic",
    body: "Hi,\n\nI was reviewing {{domain}}'s SEO performance and noticed that a few of your main competitors are outranking you for high-value keywords. They are doing this by acquiring niche-relevant backlinks.\n\nWe specialize in publishing guest posts and inserting links on real, high-traffic websites in your industry. This naturally improves your Google rankings and organic search traffic.\n\nWould you be interested in seeing a curated list of high-authority websites where we can secure articles and links for {{domain}}?\n\nBest regards,\n{{sender_name}}",
    outreach_type: "client"
  },
  {
    name: "Client GP: Premium Guest Post Inventory",
    subject: "Premium guest post sites list for {{domain}}",
    body: "Hello,\n\nWe manage a list of over 5,000 real websites (not link networks) across various niches like Tech, Business, Finance, Fashion, and Health.\n\nBecause we buy in bulk, we get heavily discounted rates from site owners, allowing us to place guest posts and links for your site at very affordable prices.\n\nIf you are looking to build authority for {{domain}}, reply to this email with your target niche, and I'll send over a spreadsheet of matching sites along with their traffic metrics and pricing.\n\nRegards,\n{{sender_name}}",
    outreach_type: "client"
  },
  {
    name: "Client GP: Competitor Backlink Audit",
    subject: "Competitor link gap analysis for {{domain}}",
    body: "Hi,\n\nI ran a quick SEO backlink audit on {{domain}} and identified a \"link gap\" between you and your top three search competitors.\n\nThey have links from several high-authority blogs that you are missing, which is why they are capturing most of the Google search traffic.\n\nWe can help you place links on those exact same blogs (or similar ones) to bridge this gap and recover your rankings.\n\nLet me know if I should send you the free competitor backlink gap report?\n\nThanks,\n{{sender_name}}",
    outreach_type: "client"
  },
  {
    name: "Client GP: SEO Case Study",
    subject: "How we grew organic traffic by 120% (Case Study)",
    body: "Hello,\n\nI thought you'd find this interesting. We recently helped a website in your industry increase its organic traffic by 120% in just 90 days.\n\nWe did this solely through high-quality guest posting on relevant blogs with real traffic. No spam, no PBNs—just clean, manual blogger outreach.\n\nI have compiled the exact strategy and list of sites we used into a short PDF.\n\nWould you like me to email you a copy of this case study?\n\nSincerely,\n{{sender_name}}",
    outreach_type: "client"
  },
  {
    name: "Client GP: Free Custom Strategy & Site List",
    subject: "Quick question about {{domain}}'s link building",
    body: "Hi,\n\nInstead of a generic sales pitch, I'd love to suggest 3 high-authority websites that are a perfect match for {{domain}}'s niche.\n\nWe can publish guest posts on these sites for you, including in-content backlinks pointing to your target pages.\n\nAre you open to a quick look at these site recommendations and their traffic stats? Just reply to this email and I'll send them over.\n\nWarm regards,\n{{sender_name}}",
    outreach_type: "client"
  },

  // 5 Vendor Outreach Templates (Negotiating Guest Post & Link Insertion Rates)
  {
    name: "Vendor GP: Guest Post & Link Insertion Inquiry",
    subject: "Guest posting / link insertion on {{domain}}",
    body: "Hi,\n\nI was checking out your website {{domain}} and really like the quality of your content.\n\nI'm interested in publishing a guest post or inserting a link into one of your existing articles.\n\nCould you please let me know if you accept sponsored collaborations, and what your rates are for guest posts and link insertions?\n\nLooking forward to your response.\n\nBest regards,\n{{sender_name}}",
    outreach_type: "vendor"
  },
  {
    name: "Vendor GP: Follow Up - Price Check",
    subject: "Re: Guest posting / link insertion on {{domain}}",
    body: "Hi,\n\nHope you're having a great week.\n\nI'm following up on my previous email regarding guest posting options on {{domain}}.\n\nCould you please share your pricing and guidelines for guest posts or link insertions?\n\nThanks,\n{{sender_name}}",
    outreach_type: "vendor"
  },
  {
    name: "Vendor GP: Budget Negotiation ($15 - $30)",
    subject: "Re: Guest posting / link insertion on {{domain}}",
    body: "Hi,\n\nThank you for sharing your rates. Your site looks great, but that price is slightly above our allocated budget for {{domain}}.\n\nDepending on the site's metrics (traffic/DA), we typically work within a budget of $10 to $30 (max $40 for very high authority sites) per post.\n\nWould you be open to a rate between $15 and $30 for a quick deal? If this price works, we can send you regular orders since we manage multiple clients.\n\nLet me know if we can proceed with this.\n\nBest,\n{{sender_name}}",
    outreach_type: "vendor"
  },
  {
    name: "Vendor GP: Bulk Partnership Offer",
    subject: "Re: Guest posting / link insertion on {{domain}}",
    body: "Hi,\n\nJust following up on my negotiation offer.\n\nWe are finalizing our outreach list for this month. If you can agree to a rate around $15 - $25 per placement, we can guarantee consistent, monthly guest posts and link orders for {{domain}}.\n\nWe pay promptly via PayPal or Payoneer as soon as the post/link is live.\n\nLet me know if this works for you.\n\nBest regards,\n{{sender_name}}",
    outreach_type: "vendor"
  },
  {
    name: "Vendor GP: Direct Deal Proposal",
    subject: "Collab / Guest post pricing on {{domain}}",
    body: "Hi,\n\nI'm looking to publish a guest post on {{domain}} this week. We have high-quality, relevant content ready to go.\n\nOur standard budget for this domain tier is $15 - $20.\n\nIf you accept this rate, please let me know and I will send over the article outline and pitch immediately.\n\nThanks,\n{{sender_name}}",
    outreach_type: "vendor"
  }
];

async function initDb() {
  const db = await getDb();
  
  // Enable foreign keys
  await db.run('PRAGMA foreign_keys = ON');

  // Users table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      outreach_type TEXT DEFAULT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Senders table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS senders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      secure INTEGER DEFAULT 0,
      limit_per_campaign INTEGER DEFAULT 200,
      sent_count_total INTEGER DEFAULT 0,
      sent_today_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      warmup_active INTEGER DEFAULT 0,
      warmup_limit_current INTEGER DEFAULT 10,
      warmup_increment_daily INTEGER DEFAULT 5,
      warmup_last_increment_date TEXT,
      last_campaign_completed_at TEXT,
      last_audit_result TEXT,
      daily_limit INTEGER DEFAULT 200,
      user_id INTEGER DEFAULT 1,
      last_reset_date TEXT,
      warmup_day INTEGER DEFAULT 0
    )
  `);

  // Run schema migration safely in case database already exists
  try { await db.exec('ALTER TABLE senders ADD COLUMN warmup_active INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN warmup_limit_current INTEGER DEFAULT 10'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN warmup_increment_daily INTEGER DEFAULT 5'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN warmup_last_increment_date TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN last_campaign_completed_at TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN last_audit_result TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN sent_today_count INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN daily_limit INTEGER DEFAULT 200'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN last_reset_date TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE senders ADD COLUMN warmup_day INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE autopilot_settings ADD COLUMN gsheet_webhook_url TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE autopilot_settings ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}
  try { await db.exec('ALTER TABLE autopilot_settings ADD COLUMN max_concurrent_senders INTEGER DEFAULT 1'); } catch (e) {}
  try { await db.exec('ALTER TABLE autopilot_settings ADD COLUMN warmup_seeds TEXT'); } catch (e) {}
  try { await db.exec('ALTER TABLE users ADD COLUMN plan TEXT DEFAULT \'free\''); } catch (e) {}

  // Templates table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      is_official INTEGER DEFAULT 0,
      outreach_type TEXT DEFAULT NULL,
      user_id INTEGER DEFAULT 1
    )
  `);
  try { await db.exec('ALTER TABLE templates ADD COLUMN is_official INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE templates ADD COLUMN outreach_type TEXT DEFAULT NULL'); } catch (e) {}
  try { await db.exec('ALTER TABLE templates ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}

  // Campaigns table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      delay_min INTEGER DEFAULT 15,
      delay_max INTEGER DEFAULT 45,
      status TEXT DEFAULT 'draft', -- draft, scheduled, active, paused, completed, failed
      scheduled_at TEXT, -- ISO string
      is_autopilot INTEGER DEFAULT 0,
      assigned_sender_id INTEGER DEFAULT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER DEFAULT 1,
      campaign_type TEXT DEFAULT 'client_hunting',
      auto_deals INTEGER DEFAULT 0,
      scheduled_time TEXT
    )
  `);

  // Run schema migration safely
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN is_autopilot INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN assigned_sender_id INTEGER DEFAULT NULL'); } catch (e) {}
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN campaign_type TEXT DEFAULT \'client_hunting\''); } catch (e) {}
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN auto_deals INTEGER DEFAULT 0'); } catch (e) {}
  try { await db.exec('ALTER TABLE campaigns ADD COLUMN scheduled_time TEXT'); } catch (e) {}

  // Campaign Senders junction table (for rotation)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS campaign_senders (
      campaign_id INTEGER,
      sender_id INTEGER,
      PRIMARY KEY (campaign_id, sender_id),
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_id) REFERENCES senders(id) ON DELETE CASCADE
    )
  `);

  // Campaign Templates junction table (for rotation)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS campaign_templates (
      campaign_id INTEGER,
      template_id INTEGER,
      PRIMARY KEY (campaign_id, template_id),
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (template_id) REFERENCES templates(id) ON DELETE CASCADE
    )
  `);

  // Recipients queue table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER,
      email TEXT NOT NULL,
      status TEXT DEFAULT 'pending', -- pending, sent, failed
      error_message TEXT,
      sender_used_id INTEGER,
      template_used_id INTEGER,
      sent_at TEXT,
      metadata TEXT, -- JSON string for custom placeholders (e.g. domain, name)
      message_id TEXT,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_used_id) REFERENCES senders(id) ON DELETE SET NULL,
      FOREIGN KEY (template_used_id) REFERENCES templates(id) ON DELETE SET NULL
    )
  `);
  try { await db.exec('ALTER TABLE recipients ADD COLUMN message_id TEXT'); } catch (e) {}

  // Autopilot settings
  await db.exec(`
    CREATE TABLE IF NOT EXISTS autopilot_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      active INTEGER DEFAULT 0, -- 0 = inactive, 1 = active
      daily_start_time TEXT DEFAULT '01:00',
      delay_min INTEGER DEFAULT 15,
      delay_max INTEGER DEFAULT 40,
      break_minutes INTEGER DEFAULT 30,
      batch_size INTEGER DEFAULT 200,
      default_templates TEXT, -- Comma-separated template IDs
      gsheet_webhook_url TEXT,
      max_concurrent_senders INTEGER DEFAULT 1,
      warmup_seeds TEXT,
      exclude_predicted INTEGER DEFAULT 0,
      user_id INTEGER DEFAULT 1
    )
  `);
  try { await db.exec('ALTER TABLE autopilot_settings ADD COLUMN exclude_predicted INTEGER DEFAULT 0'); } catch (e) {}

  // Pre-populate settings row 1 if not exists
  const settingsCount = await db.get('SELECT COUNT(*) as count FROM autopilot_settings');
  if (settingsCount.count === 0) {
    await db.run(`
      INSERT INTO autopilot_settings (id, active, daily_start_time, delay_min, delay_max, break_minutes, batch_size, default_templates, gsheet_webhook_url, max_concurrent_senders, warmup_seeds, exclude_predicted, user_id)
      VALUES (1, 0, '01:00', 15, 40, 30, 200, '', NULL, 1, NULL, 0, 1)
    `);
  }

  // Domain Scraper Queue
  await db.exec(`
    CREATE TABLE IF NOT EXISTS domain_scrape_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      domain TEXT NOT NULL UNIQUE,
      status TEXT DEFAULT 'pending', -- pending, processing, completed, failed
      scraped_email TEXT,
      error_message TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER DEFAULT 1
    )
  `);
  try { await db.exec('ALTER TABLE domain_scrape_queue ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}

  // Verified Leads Pool
  await db.exec(`
    CREATE TABLE IF NOT EXISTS verified_leads_pool (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      domain TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      metadata TEXT,
      campaign_id INTEGER, -- Assigned campaign ID (NULL if fresh)
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER DEFAULT 1
    )
  `);
  try { await db.exec('ALTER TABLE verified_leads_pool ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}

  // Unsubscribed Recipients exclusion table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS unsubscribed_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      campaign_id INTEGER,
      unsubscribed_at TEXT DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER DEFAULT 1
    )
  `);
  try { await db.exec('ALTER TABLE unsubscribed_recipients ADD COLUMN user_id INTEGER DEFAULT 1'); } catch (e) {}

  // Warmup History transaction table to coordinate P2P auto-replies
  await db.exec(`
    CREATE TABLE IF NOT EXISTS warmup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_email TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      message_id TEXT NOT NULL,
      is_reply INTEGER DEFAULT 0,
      reply_to_message_id TEXT,
      sent_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Deals table to track interested leads
  await db.exec(`
    CREATE TABLE IF NOT EXISTS deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER,
      lead_email TEXT,
      status TEXT DEFAULT 'pending', -- pending, interested, negotiating, closed, rejected
      auto_reply_sent INTEGER DEFAULT 0,
      deal_value TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )
  `);

  // Seeding: Always refresh official templates to match current version (5 Vendor, 5 Client)
  console.log('[Seeding] Refreshing official outreach templates (5 Vendor, 5 Client)...');
  await db.run("DELETE FROM templates WHERE is_official = 1");
  for (const temp of officialTemplates) {
    await db.run(
      "INSERT INTO templates (name, subject, body, is_official, outreach_type, user_id) VALUES (?, ?, ?, 1, ?, NULL)",
      [temp.name, temp.subject, temp.body, temp.outreach_type]
    );
  }
  console.log('[Seeding] Seeding completed successfully.');

  // One-time update of default parameters was removed to prevent overwriting user configuration on startup.

  console.log('Database initialized successfully at:', dbPath);
  return db;
}

// If run directly, run initialization
if (require.main === module) {
  initDb().catch(err => {
    console.error('Database initialization failed:', err);
    process.exit(1);
  });
}

module.exports = {
  getDb,
  initDb
};
