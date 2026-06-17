require('dotenv').config();
// Apply global DNS override to bypass buggy local OS DNS resolves
const dnsModule = require('dns');
const { customLookup } = require('./dns-resolver');
dnsModule.lookup = customLookup;

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION AT:', promise, 'REASON:', reason);
});
const { initDb, getDb } = require('./db');
const { startWorker, testSMTPConnection, triggerCampaign, scrapeAndVerifyDomainEmail, auditSenderDeliverability, getActiveScrapers } = require('./sender-worker');

const app = express();
const PORT = process.env.PORT || 3000;

// JWT Token Secret
const JWT_SECRET = process.env.JWT_SECRET || 'aerosend-super-secret-key-12345';

// ==========================================
// CRYPTOGRAPHY & AUTH HELPERS (ZERO DEPS)
// ==========================================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedPassword) {
  if (!storedPassword || !storedPassword.includes(':')) return false;
  const [salt, originalHash] = storedPassword.split(':');
  const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
  return hash === originalHash;
}

function generateToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60) })).toString('base64url'); // 30 days expiration
  const signature = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, signature] = parts;
    const calculatedSignature = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
    if (signature !== calculatedSignature) return null;
    const decodedBody = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (decodedBody.exp && Math.floor(Date.now() / 1000) > decodedBody.exp) {
      return null; // Expired
    }
    return decodedBody;
  } catch (err) {
    return null;
  }
}

function authenticateToken(req, res, next) {
  let token = req.query.token;
  if (!token) {
    const authHeader = req.headers['authorization'];
    token = authHeader && authHeader.split(' ')[1];
  }
  if (!token) return res.status(401).json({ error: 'Access token required.' });

  const payload = verifyToken(token);
  if (!payload) return res.status(403).json({ error: 'Invalid or expired token.' });

  req.userId = payload.userId;
  next();
}

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Initialize database
let db;
(async () => {
  try {
    db = await initDb();
    // Start background queue processing worker
    await startWorker();
  } catch (error) {
    console.error('Failed to initialize database or start background worker:', error);
    process.exit(1);
  }
})();

// ==========================================
// AUTH & ONBOARDING API ENDPOINTS
// ==========================================
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }

  try {
    const hashedPassword = hashPassword(password);
    const result = await db.run(`
      INSERT INTO users (name, email, password, outreach_type)
      VALUES (?, ?, ?, NULL)
    `, [name, email.toLowerCase().trim(), hashedPassword]);

    const userId = result.lastID;

    // Initialize default autopilot settings for this user
    await db.run(`
      INSERT INTO autopilot_settings (active, daily_start_time, delay_min, delay_max, break_minutes, batch_size, default_templates, gsheet_webhook_url, max_concurrent_senders, user_id)
      VALUES (0, '01:00', 15, 40, 30, 200, '', NULL, 1, ?)
    `, [userId]);

    const token = generateToken({ userId });
    res.status(201).json({
      token,
      user: { id: userId, name, email: email.toLowerCase().trim(), outreach_type: null }
    });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed: users.email')) {
      return res.status(400).json({ error: 'A user with this email address already exists.' });
    }
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  try {
    const user = await db.get('SELECT * FROM users WHERE email = ?', [email.toLowerCase().trim()]);
    if (!user || !verifyPassword(password, user.password)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = generateToken({ userId: user.id });
    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email, outreach_type: user.outreach_type }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  const { email, verification, new_password } = req.body;
  if (!email || !verification || !new_password) {
    return res.status(400).json({ error: 'Email, verification details, and new password are all required.' });
  }
  if (new_password.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }

  try {
    const user = await db.get('SELECT * FROM users WHERE email = ?', [email.toLowerCase().trim()]);
    if (!user) {
      return res.status(400).json({ error: 'No account found with this email address.' });
    }

    // Verify identity: match either Full Name or any configured SMTP Sender Email
    const nameMatch = user.name.toLowerCase().trim() === verification.toLowerCase().trim();
    
    const senders = await db.all('SELECT email FROM senders WHERE user_id = ?', [user.id]);
    const smtpMatch = senders.some(s => s.email.toLowerCase().trim() === verification.toLowerCase().trim());

    if (!nameMatch && !smtpMatch) {
      return res.status(400).json({ error: 'Verification failed. Please enter your correct Full Name or one of your configured SMTP Sender emails.' });
    }

    const hashed = hashPassword(new_password);
    await db.run('UPDATE users SET password = ? WHERE id = ?', [hashed, user.id]);

    res.json({ success: true, message: 'Password reset successfully. You can now log in.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const user = await db.get('SELECT id, name, email, outreach_type, plan, created_at FROM users WHERE id = ?', [req.userId]);
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/users/onboarding', authenticateToken, async (req, res) => {
  const { outreach_type } = req.body;
  if (!['vendor', 'client'].includes(outreach_type)) {
    return res.status(400).json({ error: 'Outreach type must be either vendor or client.' });
  }

  try {
    await db.run('UPDATE users SET outreach_type = ? WHERE id = ?', [outreach_type, req.userId]);
    res.json({ success: true, outreach_type });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// SECURE PROTECTED ROUTER (SCOPED BY user_id)
// ==========================================
const protectedRouter = express.Router();
protectedRouter.use(authenticateToken);

// ==========================================
// PROFILE & PASSWORD APIs
// ==========================================

// Profile: Update user name/email
protectedRouter.put('/profile', async (req, res) => {
  const { name, email } = req.body;
  try {
    if (name) {
      await db.run('UPDATE users SET name = ? WHERE id = ?', [name, req.userId]);
    }
    if (email) {
      await db.run('UPDATE users SET email = ? WHERE id = ?', [email.toLowerCase().trim(), req.userId]);
    }
    const user = await db.get('SELECT id, name, email, outreach_type, plan, created_at FROM users WHERE id = ?', [req.userId]);
    res.json({ success: true, user });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint')) {
      return res.status(400).json({ error: 'This email address is already in use.' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Profile: Change password
protectedRouter.put('/change-password', async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Current and new password are both required.' });
  }
  if (new_password.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }
  try {
    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.userId]);
    if (!user || !verifyPassword(current_password, user.password)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const hashedNew = hashPassword(new_password);
    await db.run('UPDATE users SET password = ? WHERE id = ?', [hashedNew, req.userId]);
    res.json({ success: true, message: 'Password changed successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// SYSTEM OVERVIEW STATS API
// ==========================================
protectedRouter.get('/stats', async (req, res) => {
  try {
    const totalSenders = await db.get("SELECT COUNT(*) as count FROM senders WHERE status = 'active' AND user_id = ?", [req.userId]);
    const activeCampaigns = await db.get("SELECT COUNT(*) as count FROM campaigns WHERE status = 'active' AND user_id = ?", [req.userId]);
    const totalSent = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status IN ('sent', 'replied') AND c.user_id = ?", [req.userId]);
    const totalFailed = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'failed' AND c.user_id = ?", [req.userId]);
    const totalPending = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'pending' AND c.user_id = ?", [req.userId]);
    const totalReplied = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'replied' AND c.user_id = ?", [req.userId]);
    
    // Fetch recent campaigns to display in the Dashboard Live Monitor
    const allCampaigns = await db.all(`
      SELECT c.*,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id) as total_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'replied') as replied_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'failed') as failed_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND metadata IS NOT NULL) as has_metadata
      FROM campaigns c
      WHERE c.user_id = ?
      ORDER BY c.status = 'active' DESC, c.created_at DESC
      LIMIT 10
    `, [req.userId]);

    // Live logs (recent 30 sends/failures across all campaigns for this user)
    const recentLogs = await db.all(`
      SELECT r.*, c.name as campaign_name, s.email as sender_email, t.name as template_name
      FROM recipients r
      JOIN campaigns c ON r.campaign_id = c.id
      LEFT JOIN senders s ON r.sender_used_id = s.id
      LEFT JOIN templates t ON r.template_used_id = t.id
      WHERE r.status != 'pending' AND c.user_id = ?
      ORDER BY r.sent_at DESC
      LIMIT 30
    `, [req.userId]);

    res.json({
      senders_active: totalSenders.count,
      campaigns_active: activeCampaigns.count,
      emails_sent: totalSent.count,
      emails_failed: totalFailed.count,
      emails_pending: totalPending.count,
      emails_replied: totalReplied.count,
      campaigns: allCampaigns,
      logs: recentLogs
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// SENDERS (SMTP ACCOUNTS) APIs
// ==========================================
protectedRouter.get('/senders', async (req, res) => {
  try {
    const senders = await db.all("SELECT id, name, email, host, port, secure, limit_per_campaign, daily_limit, sent_count_total, sent_today_count, status, warmup_active, warmup_limit_current, warmup_increment_daily, warmup_last_increment_date, last_campaign_completed_at, last_audit_result, (SELECT COUNT(*) FROM campaigns WHERE assigned_sender_id = senders.id AND status = 'active') as active_campaign_count FROM senders WHERE user_id = ?", [req.userId]);
    
    // Enrich each sender with today's warmup send count from warmup_history
    const todayStart = new Date();
    todayStart.setHours(0,0,0,0);
    const todayStartStr = todayStart.toISOString();
    
    for (const sender of senders) {
      const warmupStats = await db.get(
        "SELECT COUNT(*) as count FROM warmup_history WHERE sender_email = ? AND sent_at >= ?",
        [sender.email, todayStartStr]
      );
      sender.warmup_sent_today = warmupStats ? warmupStats.count : 0;
    }
    
    res.json(senders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.post('/senders', async (req, res) => {
  const { name, email, host, port, username, password, secure, limit_per_campaign, daily_limit } = req.body;
  if (!name || !email || !host || !port || !username || !password) {
    return res.status(400).json({ error: 'All fields (name, email, host, port, username, password) are required.' });
  }

  try {
    // Limit Check: Max 10 Senders per user
    const countRes = await db.get("SELECT COUNT(*) as count FROM senders WHERE user_id = ?", [req.userId]);
    if (countRes.count >= 10) {
      return res.status(400).json({ error: 'Maximum limit of 10 SMTP sender accounts reached.' });
    }

    const finalDailyLimit = Math.min(parseInt(daily_limit) || 200, 200);

    const result = await db.run(`
      INSERT INTO senders (name, email, host, port, username, password, secure, limit_per_campaign, daily_limit, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [name, email, host, parseInt(port), username, password, secure ? 1 : 0, parseInt(limit_per_campaign) || 200, finalDailyLimit, req.userId]);
    
    res.status(201).json({ id: result.lastID, message: 'SMTP Sender account added successfully.' });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed: senders.email')) {
      return res.status(400).json({ error: 'A sender with this email address already exists.' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Edit sender SMTP details
protectedRouter.put('/senders/:id', async (req, res) => {
  const { name, email, host, port, username, password, secure, limit_per_campaign, daily_limit, status } = req.body;
  const { id } = req.params;

  try {
    const existing = await db.get('SELECT * FROM senders WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!existing) {
      return res.status(404).json({ error: 'Sender not found.' });
    }

    const updatedPass = password || existing.password;
    const updatedDailyLimit = daily_limit !== undefined ? Math.min(parseInt(daily_limit) || 200, 200) : existing.daily_limit;

    await db.run(`
      UPDATE senders 
      SET name = ?, email = ?, host = ?, port = ?, username = ?, password = ?, secure = ?, limit_per_campaign = ?, daily_limit = ?, status = ?
      WHERE id = ? AND user_id = ?
    `, [
      name || existing.name,
      email || existing.email,
      host || existing.host,
      port !== undefined ? parseInt(port) : existing.port,
      username || existing.username,
      updatedPass,
      secure !== undefined ? (secure ? 1 : 0) : existing.secure,
      limit_per_campaign !== undefined ? parseInt(limit_per_campaign) : existing.limit_per_campaign,
      updatedDailyLimit,
      status || existing.status,
      id,
      req.userId
    ]);

    res.json({ message: 'Sender details updated successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.post('/senders/test', async (req, res) => {
  const { host, port, username, password, secure } = req.body;
  if (!host || !port || !username || !password) {
    return res.status(400).json({ error: 'Connection fields (host, port, username, password) are required.' });
  }

  const result = await testSMTPConnection({
    host,
    port: parseInt(port),
    username,
    password,
    secure: secure ? 1 : 0
  });

  if (result.success) {
    res.json({ success: true, message: 'SMTP connection verified successfully!' });
  } else {
    res.status(400).json({ success: false, error: result.error });
  }
});

protectedRouter.delete('/senders/:id', async (req, res) => {
  try {
    const result = await db.run("DELETE FROM senders WHERE id = ? AND user_id = ?", [req.params.id, req.userId]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Sender not found.' });
    }
    res.json({ message: 'Sender deleted successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Trigger deliverability audit (SPF, DKIM, DMARC, DNSBL blacklist checks)
protectedRouter.post('/senders/:id/audit', async (req, res) => {
  const { id } = req.params;
  try {
    const sender = await db.get("SELECT id FROM senders WHERE id = ? AND user_id = ?", [id, req.userId]);
    if (!sender) {
      return res.status(404).json({ error: 'Sender not found.' });
    }

    const result = await auditSenderDeliverability(parseInt(id));
    if (result.success) {
      res.json(result);
    } else {
      res.status(400).json(result);
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update warmup configuration settings for a sender
protectedRouter.post('/senders/:id/warmup', async (req, res) => {
  const { id } = req.params;
  const { warmup_active, warmup_limit_current, warmup_increment_daily } = req.body;
  try {
    const existing = await db.get('SELECT * FROM senders WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!existing) {
      return res.status(404).json({ error: 'Sender not found.' });
    }

    await db.run(`
      UPDATE senders
      SET warmup_active = ?,
          warmup_limit_current = ?,
          warmup_increment_daily = ?
      WHERE id = ? AND user_id = ?
    `, [
      warmup_active !== undefined ? (warmup_active ? 1 : 0) : existing.warmup_active,
      warmup_limit_current !== undefined ? parseInt(warmup_limit_current) : existing.warmup_limit_current,
      warmup_increment_daily !== undefined ? parseInt(warmup_increment_daily) : existing.warmup_increment_daily,
      id,
      req.userId
    ]);

    res.json({ success: true, message: 'Sender warmup configuration updated successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// EMAIL TEMPLATES APIs
// ==========================================
protectedRouter.get('/templates', async (req, res) => {
  try {
    // Scoped template fetch: custom templates + official templates matching user's outreach type
    const templates = await db.all(`
      SELECT * FROM templates 
      WHERE user_id = ? 
         OR (is_official = 1 AND outreach_type = (SELECT outreach_type FROM users WHERE id = ?))
    `, [req.userId, req.userId]);
    res.json(templates);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.post('/templates', async (req, res) => {
  const { name, subject, body } = req.body;
  if (!name || !subject || !body) {
    return res.status(400).json({ error: 'Template name, subject, and body content are required.' });
  }

  try {
    const result = await db.run("INSERT INTO templates (name, subject, body, user_id) VALUES (?, ?, ?, ?)", [name, subject, body, req.userId]);
    res.status(201).json({ id: result.lastID, name, subject, body });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.put('/templates/:id', async (req, res) => {
  const { name, subject, body } = req.body;
  try {
    const existing = await db.get('SELECT * FROM templates WHERE id = ?', [req.params.id]);
    if (!existing) {
      return res.status(404).json({ error: 'Template not found.' });
    }

    if (existing.is_official === 1) {
      return res.status(403).json({ error: 'Official templates cannot be modified.' });
    }

    if (existing.user_id !== req.userId) {
      return res.status(403).json({ error: 'Unauthorized template modification.' });
    }

    await db.run(
      "UPDATE templates SET name = ?, subject = ?, body = ? WHERE id = ?",
      [name || existing.name, subject || existing.subject, body || existing.body, req.params.id]
    );

    res.json({ message: 'Template updated successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.delete('/templates/:id', async (req, res) => {
  try {
    const existing = await db.get('SELECT * FROM templates WHERE id = ?', [req.params.id]);
    if (!existing) {
      return res.status(404).json({ error: 'Template not found.' });
    }

    if (existing.is_official === 1) {
      return res.status(403).json({ error: 'Official templates cannot be deleted.' });
    }

    if (existing.user_id !== req.userId) {
      return res.status(403).json({ error: 'Unauthorized template deletion.' });
    }

    await db.run("DELETE FROM templates WHERE id = ?", [req.params.id]);
    res.json({ message: 'Template deleted successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// GOOGLE SHEETS / CSV IMPORT HELPERS
// ==========================================
const https = require('https');
const http = require('http');

function fetchUrlContent(url, redirectDepth = 0) {
  if (redirectDepth > 5) {
    return Promise.reject(new Error('Too many redirects'));
  }
  
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(new Error(`Invalid URL: ${url}`));
    }
    
    const client = parsed.protocol === 'https:' ? https : http;
    const reqOptions = {
      lookup: customLookup,
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8'
      }
    };
    
    let resolved = false;
    
    const req = client.get(url, reqOptions, (res) => {
      // Support all 3xx redirects (301, 302, 303, 307, 308)
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let redirectUrl = res.headers.location;
        if (!redirectUrl.startsWith('http')) {
          redirectUrl = new URL(redirectUrl, url).href;
        }
        resolved = true;
        return fetchUrlContent(redirectUrl, redirectDepth + 1).then(resolve).catch(reject);
      }
      
      if (res.statusCode < 200 || res.statusCode >= 300) {
        resolved = true;
        return reject(new Error(`Failed to fetch sheet. HTTP Status: ${res.statusCode}`));
      }
      
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (!resolved) {
          resolved = true;
          resolve(data);
        }
      });
      
      res.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      });
    });
    
    req.on('timeout', () => {
      req.destroy();
      if (!resolved) {
        resolved = true;
        reject(new Error('Request timed out while fetching sheet'));
      }
    });
    
    req.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });
  });
}

function parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

function parseCSV(csvText) {
  const lines = csvText.split(/\r?\n/).filter(line => line.trim() !== '');
  if (lines.length === 0) return [];
  
  const headers = parseCSVLine(lines[0]).map(h => h.trim().toLowerCase().replace(/^"|"$/g, ''));
  const rows = [];
  
  for (let i = 1; i < lines.length; i++) {
    const values = parseCSVLine(lines[i]);
    if (values.length === 0 || (values.length === 1 && values[0].trim() === '')) continue;
    
    const row = {};
    headers.forEach((header, index) => {
      if (header) {
        let val = values[index] ? values[index].trim() : '';
        val = val.replace(/^"|"$/g, '');
        row[header] = val;
      }
    });
    rows.push(row);
  }
  return rows;
}

protectedRouter.post('/campaigns/import-sheet', async (req, res) => {
  let { sheetUrl } = req.body;
  if (!sheetUrl) {
    return res.status(400).json({ error: 'Google Sheet URL is required.' });
  }

  try {
    // Transform edit share links to CSV format export
    const sheetIdMatch = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (sheetIdMatch) {
      const sheetId = sheetIdMatch[1];
      sheetUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
    }

    console.log('Fetching Google Sheet CSV from:', sheetUrl);
    const csvContent = await fetchUrlContent(sheetUrl);
    const parsedRows = parseCSV(csvContent);

    if (parsedRows.length === 0) {
      return res.status(400).json({ error: 'No data found in Google Sheet. Make sure the first row has headers.' });
    }

    const headers = Object.keys(parsedRows[0]);
    const emailHeader = headers.find(h => h.includes('email') || h.includes('mail'));
    const domainHeader = headers.find(h => h.includes('domain') || h.includes('website'));
    
    if (!emailHeader && !domainHeader) {
      return res.status(400).json({ 
        error: 'No email or domain column found. The sheet must contain a header containing "email", "mail", "domain", or "website".',
        detected_columns: headers
      });
    }

    const primaryTargetColumn = emailHeader || domainHeader;

    res.json({
      success: true,
      total_rows: parsedRows.length,
      detected_email_column: primaryTargetColumn,
      is_domain_only: !emailHeader,
      columns: headers,
      preview: parsedRows.slice(0, 5),
      rows: parsedRows
    });

  } catch (error) {
    console.error('Google Sheet Import Error:', error);
    res.status(500).json({ error: `Failed to import Google Sheet: ${error.message}. Make sure standard sharing settings are set to 'Anyone with link can view'.` });
  }
});

// ==========================================
// CAMPAIGNS & RECIPIENTS APIs
// ==========================================
protectedRouter.get('/campaigns', async (req, res) => {
  try {
    const campaigns = await db.all(`
      SELECT c.*,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id) as total_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'replied') as replied_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'failed') as failed_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_recipients,
             COALESCE(
               (
                 SELECT GROUP_CONCAT(s.email, ', ') 
                 FROM campaign_senders cs 
                 JOIN senders s ON cs.sender_id = s.id 
                 WHERE cs.campaign_id = c.id
               ),
               (SELECT email FROM senders WHERE id = c.assigned_sender_id)
             ) as sender_emails
      FROM campaigns c
      WHERE c.user_id = ?
      ORDER BY c.created_at DESC
    `, [req.userId]);
    res.json(campaigns);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

protectedRouter.post('/campaigns', async (req, res) => {
  const { name, delay_min, delay_max, senders, templates, recipients, scheduled_at, scheduled_time, auto_deals } = req.body;
  
  if (!name || !senders || senders.length === 0 || !templates || templates.length === 0 || !recipients || recipients.length === 0) {
    return res.status(400).json({ error: 'Name, senders list, templates list, and recipients list are required.' });
  }

  try {
    // Validation Check: verify all senders belong to user
    const senderIds = senders.map(Number);
    const validSenders = await db.all(
      `SELECT id FROM senders WHERE id IN (${senderIds.map(() => '?').join(',')}) AND user_id = ?`,
      [...senderIds, req.userId]
    );
    if (validSenders.length !== senderIds.length) {
      return res.status(400).json({ error: 'One or more selected senders are invalid or belong to another account.' });
    }

    // Validation Check: verify all templates belong to user or are official
    const templateIds = templates.map(Number);
    const user = await db.get("SELECT outreach_type FROM users WHERE id = ?", [req.userId]);
    const outreachType = user ? user.outreach_type : null;
    const validTemplates = await db.all(
      `SELECT id FROM templates WHERE id IN (${templateIds.map(() => '?').join(',')}) AND (user_id = ? OR (is_official = 1 AND outreach_type = ?))`,
      [...templateIds, req.userId, outreachType]
    );
    if (validTemplates.length !== templateIds.length) {
      return res.status(400).json({ error: 'One or more selected templates are invalid or belong to another account.' });
    }

    const isScheduled = (!!scheduled_at && new Date(scheduled_at) > new Date()) || !!scheduled_time;
    const status = isScheduled ? 'scheduled' : 'active';
    const formattedSchedule = (scheduled_at && new Date(scheduled_at) > new Date()) ? new Date(scheduled_at).toISOString() : null;

    await db.run('BEGIN TRANSACTION');

    // 1. Create Campaign
    const campaignResult = await db.run(`
      INSERT INTO campaigns (name, delay_min, delay_max, status, scheduled_at, scheduled_time, auto_deals, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      name, 
      parseInt(delay_min) || 15, 
      parseInt(delay_max) || 45, 
      status, 
      formattedSchedule, 
      scheduled_time || null, 
      auto_deals ? 1 : 0, 
      req.userId
    ]);
    
    const campaignId = campaignResult.lastID;

    // 2. Link Senders
    for (const senderId of senders) {
      await db.run("INSERT INTO campaign_senders (campaign_id, sender_id) VALUES (?, ?)", [campaignId, senderId]);
    }

    // 3. Link Templates
    for (const templateId of templates) {
      await db.run("INSERT INTO campaign_templates (campaign_id, template_id) VALUES (?, ?)", [campaignId, templateId]);
    }

    // 4. Add Recipients to queue (Supports dynamic arrays of key-value objects & raw domains)
    let recipientsList = [];
    if (Array.isArray(recipients)) {
      recipientsList = recipients.map(r => {
        if (typeof r === 'object' && r !== null) {
          const emailKey = Object.keys(r).find(k => k.toLowerCase().includes('email') || k.toLowerCase().includes('mail'));
          const domainKey = Object.keys(r).find(k => k.toLowerCase().includes('domain') || k.toLowerCase().includes('website'));
          
          let emailVal = '';
          let primaryKey = '';
          
          if (emailKey) {
            emailVal = r[emailKey].trim();
            primaryKey = emailKey;
          } else if (domainKey) {
            emailVal = r[domainKey].trim();
            primaryKey = domainKey;
          }
          
          // Keep all other columns as metadata
          const metadata = { ...r };
          if (primaryKey) delete metadata[primaryKey];
          
          return {
            email: emailVal,
            metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
          };
        } else if (typeof r === 'string') {
          return { email: r.trim(), metadata: null };
        }
        return null;
      }).filter(r => r && r.email && (r.email.includes('@') || r.email.includes('.')));
    } else if (typeof recipients === 'string') {
      recipientsList = recipients
        .split(/[\n,]/)
        .map(e => e.trim())
        .filter(e => e && (e.includes('@') || e.includes('.')))
        .map(email => ({ email, metadata: null }));
    }

    for (const r of recipientsList) {
      await db.run(`
        INSERT INTO recipients (campaign_id, email, status, metadata) 
        VALUES (?, ?, 'pending', ?)
      `, [campaignId, r.email, r.metadata]);
    }

    await db.run('COMMIT');

    if (status === 'active') {
      triggerCampaign(campaignId);
    }

    res.status(201).json({ campaignId, message: 'Campaign created successfully.' });

  } catch (error) {
    try { await db.run('ROLLBACK'); } catch (e) {}
    res.status(500).json({ error: error.message });
  }
});

// Update campaign status (Pause / Resume)
protectedRouter.post('/campaigns/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body; // 'active' (resume) or 'paused'

  if (!['active', 'paused'].includes(status)) {
    return res.status(400).json({ error: 'Status must be active or paused.' });
  }

  try {
    const campaign = await db.get('SELECT * FROM campaigns WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const pendingCount = await db.get("SELECT COUNT(*) as count FROM recipients WHERE campaign_id = ? AND status = 'pending'", [id]);
    if ((campaign.status === 'completed' || campaign.status === 'failed') && pendingCount.count === 0) {
      return res.status(400).json({ error: 'Cannot alter status of completed campaigns with no pending leads.' });
    }

    await db.run('UPDATE campaigns SET status = ? WHERE id = ?', [status, id]);

    if (status === 'active') {
      triggerCampaign(parseInt(id));
    }

    res.json({ message: `Campaign status updated to ${status}.` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Schedule campaign
protectedRouter.post('/campaigns/:id/schedule', async (req, res) => {
  const { id } = req.params;
  const { scheduled_at, scheduled_time } = req.body;

  try {
    const campaign = await db.get('SELECT * FROM campaigns WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    await db.run(
      'UPDATE campaigns SET status = ?, scheduled_at = ?, scheduled_time = ? WHERE id = ?',
      ['scheduled', scheduled_at || null, scheduled_time || null, id]
    );

    res.json({ success: true, message: `Campaign scheduled successfully.` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /deals
protectedRouter.get('/deals', async (req, res) => {
  try {
    const deals = await db.all(`
      SELECT d.*, c.name as campaign_name 
      FROM deals d
      JOIN campaigns c ON d.campaign_id = c.id
      WHERE c.user_id = ?
      ORDER BY d.created_at DESC
    `, [req.userId]);
    res.json(deals);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /deals/:id
protectedRouter.put('/deals/:id', async (req, res) => {
  const { id } = req.params;
  const { status, deal_value, notes } = req.body;

  try {
    const deal = await db.get(`
      SELECT d.id FROM deals d
      JOIN campaigns c ON d.campaign_id = c.id
      WHERE d.id = ? AND c.user_id = ?
    `, [id, req.userId]);

    if (!deal) {
      return res.status(404).json({ error: 'Deal not found.' });
    }

    const updates = [];
    const params = [];

    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }
    if (deal_value !== undefined) {
      updates.push('deal_value = ?');
      params.push(deal_value);
    }
    if (notes !== undefined) {
      updates.push('notes = ?');
      params.push(notes);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    params.push(id);
    await db.run(`UPDATE deals SET ${updates.join(', ')} WHERE id = ?`, params);
    
    const updated = await db.get('SELECT * FROM deals WHERE id = ?', [id]);
    res.json({ success: true, deal: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// SSE Live Stats Endpoint
protectedRouter.get('/live-stats', async (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });

  const sendStats = async () => {
    try {
      const totalSenders = await db.get("SELECT COUNT(*) as count FROM senders WHERE status = 'active' AND user_id = ?", [req.userId]);
      const activeCampaigns = await db.get("SELECT COUNT(*) as count FROM campaigns WHERE status = 'active' AND user_id = ?", [req.userId]);
      const totalSent = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status IN ('sent', 'replied') AND c.user_id = ?", [req.userId]);
      const totalFailed = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'failed' AND c.user_id = ?", [req.userId]);
      const totalPending = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'pending' AND c.user_id = ?", [req.userId]);
      const totalReplied = await db.get("SELECT COUNT(*) as count FROM recipients r JOIN campaigns c ON r.campaign_id = c.id WHERE r.status = 'replied' AND c.user_id = ?", [req.userId]);
      
      const allCampaigns = await db.all(`
        SELECT c.*,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id) as total_recipients,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_recipients,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'replied') as replied_recipients,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'failed') as failed_recipients,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_recipients,
               (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND metadata IS NOT NULL) as has_metadata
        FROM campaigns c
        WHERE c.user_id = ?
        ORDER BY c.status = 'active' DESC, c.created_at DESC
        LIMIT 10
      `, [req.userId]);

      const recentLogs = await db.all(`
        SELECT r.*, c.name as campaign_name, s.email as sender_email, t.name as template_name
        FROM recipients r
        JOIN campaigns c ON r.campaign_id = c.id
        LEFT JOIN senders s ON r.sender_used_id = s.id
        LEFT JOIN templates t ON r.template_used_id = t.id
        WHERE r.status != 'pending' AND c.user_id = ?
        ORDER BY r.sent_at DESC
        LIMIT 30
      `, [req.userId]);

      const stats = {
        senders_active: totalSenders.count,
        campaigns_active: activeCampaigns.count,
        emails_sent: totalSent.count,
        emails_failed: totalFailed.count,
        emails_pending: totalPending.count,
        emails_replied: totalReplied.count,
        campaigns: allCampaigns,
        logs: recentLogs
      };

      res.write(`data: ${JSON.stringify(stats)}\n\n`);
    } catch (e) {
      console.error('[SSE Error]', e.message);
    }
  };

  await sendStats();

  const intervalId = setInterval(sendStats, 3000);

  req.on('close', () => {
    clearInterval(intervalId);
    res.end();
  });
});

// Get campaign stats, links, and detailed queue details
protectedRouter.get('/campaigns/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const campaign = await db.get(`
      SELECT c.*,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id) as total_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'replied') as replied_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'failed') as failed_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_recipients
      FROM campaigns c
      WHERE c.id = ? AND c.user_id = ?
    `, [id, req.userId]);

    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const senders = await db.all(`
      SELECT s.id, s.name, s.email FROM senders s
      JOIN campaign_senders cs ON s.id = cs.sender_id
      WHERE cs.campaign_id = ?
    `, [id]);

    const templates = await db.all(`
      SELECT t.id, t.name, t.subject FROM templates t
      JOIN campaign_templates ct ON t.id = ct.template_id
      WHERE ct.campaign_id = ?
    `, [id]);

    res.json({ campaign, senders, templates });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get recent log items for a specific campaign
protectedRouter.get('/campaigns/:id/logs', async (req, res) => {
  const { id } = req.params;
  try {
    const campaign = await db.get('SELECT id FROM campaigns WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const logs = await db.all(`
      SELECT r.*, s.email as sender_email, t.name as template_name
      FROM recipients r
      LEFT JOIN senders s ON r.sender_used_id = s.id
      LEFT JOIN templates t ON r.template_used_id = t.id
      WHERE r.campaign_id = ? AND r.status != 'pending'
      ORDER BY r.sent_at DESC
    `, [id]);
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete Campaign (cascades recipients, connections)
protectedRouter.delete('/campaigns/:id', async (req, res) => {
  try {
    const campaign = await db.get('SELECT id FROM campaigns WHERE id = ? AND user_id = ?', [req.params.id, req.userId]);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    await db.run("DELETE FROM campaigns WHERE id = ?", [req.params.id]);
    res.json({ message: 'Campaign deleted successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Export Campaign Recipients with original Google Sheet metadata & resolved emails
protectedRouter.get('/campaigns/:id/export', async (req, res) => {
  const { id } = req.params;
  try {
    const campaign = await db.get('SELECT * FROM campaigns WHERE id = ? AND user_id = ?', [id, req.userId]);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const recipients = await db.all('SELECT * FROM recipients WHERE campaign_id = ?', [id]);

    if (recipients.length === 0) {
      return res.status(400).json({ error: 'No recipients found to export.' });
    }

    // Reconstruct original Google Sheet headers from metadata dynamically
    let sampleMeta = recipients.find(r => r.metadata);
    let metaKeys = [];
    if (sampleMeta) {
      try {
        const parsed = JSON.parse(sampleMeta.metadata);
        metaKeys = Object.keys(parsed);
      } catch (e) {}
    }

    // Dynamic headers: original sheet columns + sending results
    const finalHeaders = [...metaKeys, 'Status', 'Verified Email', 'Sent At', 'Error Details'];
    const csvRows = [finalHeaders.join(',')];

    for (const r of recipients) {
      const row = [];
      let meta = {};
      if (r.metadata) {
        try { meta = JSON.parse(r.metadata); } catch(e) {}
      }

      // Fill in metadata columns
      for (const key of metaKeys) {
        let val = meta[key] || '';
        val = String(val).replace(/"/g, '""');
        row.push(`"${val}"`);
      }

      // Fill in outreach sending status columns
      row.push(`"${r.status}"`);
      row.push(`"${r.email}"`);
      row.push(`"${r.sent_at || ''}"`);
      row.push(`"${(r.error_message || '').replace(/"/g, '""')}"`);

      csvRows.push(row.join(','));
    }

    const csvContent = csvRows.join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="aerosend-campaign-${campaign.id}-export.csv"`);
    res.send(csvContent);

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// DEDICATED QUICK EMAIL FINDER TOOL API
// ==========================================
protectedRouter.post('/tools/quick-find', async (req, res) => {
  const { domain } = req.body;
  if (!domain) {
    return res.status(400).json({ error: 'Domain name is required.' });
  }

  try {
    console.log(`[Quick Finder] Manual request to scrape & verify domain: ${domain}`);
    const result = await scrapeAndVerifyDomainEmail(domain);
    res.json(result);
  } catch (error) {
    console.error('[Quick Finder] Scrape error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// B2B EMAIL FINDER AUTOPILOT APIs
// ==========================================
protectedRouter.get('/autopilot/settings', async (req, res) => {
  try {
    let settings = await db.get('SELECT * FROM autopilot_settings WHERE user_id = ?', [req.userId]);
    if (!settings) {
      // Create defaults on-the-fly if missing
      await db.run(`
        INSERT INTO autopilot_settings (active, daily_start_time, delay_min, delay_max, break_minutes, batch_size, default_templates, gsheet_webhook_url, max_concurrent_senders, warmup_seeds, user_id)
        VALUES (0, '01:00', 15, 40, 30, 200, '', NULL, 1, NULL, ?)
      `, [req.userId]);
      settings = await db.get('SELECT * FROM autopilot_settings WHERE user_id = ?', [req.userId]);
    }
    
    // Stats (Scoped to user_id)
    const totalQueue = await db.get('SELECT COUNT(*) as count FROM domain_scrape_queue WHERE user_id = ?', [req.userId]);
    const pendingScrapes = await db.get("SELECT COUNT(*) as count FROM domain_scrape_queue WHERE status = 'pending' AND user_id = ?", [req.userId]);
    const processingScrapes = await db.get("SELECT COUNT(*) as count FROM domain_scrape_queue WHERE status = 'processing' AND user_id = ?", [req.userId]);
    const completedScrapes = await db.get("SELECT COUNT(*) as count FROM domain_scrape_queue WHERE status = 'completed' AND user_id = ?", [req.userId]);
    const failedScrapes = await db.get("SELECT COUNT(*) as count FROM domain_scrape_queue WHERE status = 'failed' AND user_id = ?", [req.userId]);
    
    const totalPool = await db.get('SELECT COUNT(*) as count FROM verified_leads_pool WHERE user_id = ?', [req.userId]);
    const unassignedLeads = await db.get('SELECT COUNT(*) as count FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ?', [req.userId]);
    
    // Recent domain scrapes list (Scoped to user_id)
    const recentScrapes = await db.all(`
      SELECT id, domain, status, scraped_email, error_message, created_at
      FROM domain_scrape_queue
      WHERE user_id = ? AND status IN ('completed', 'failed')
      ORDER BY id DESC
      LIMIT 15
    `, [req.userId]);

    // Autopilot Campaigns List (Scoped to user_id)
    const autopilotCampaigns = await db.all(`
      SELECT c.*, s.email as sender_email,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id) as total_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'replied') as replied_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'failed') as failed_recipients,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_recipients
      FROM campaigns c
      LEFT JOIN senders s ON c.assigned_sender_id = s.id
      WHERE c.is_autopilot = 1 AND c.user_id = ?
      ORDER BY c.id DESC
      LIMIT 15
    `, [req.userId]);

    res.json({
      settings,
      stats: {
        queue_total: totalQueue.count,
        queue_pending: pendingScrapes.count,
        queue_processing: processingScrapes.count,
        queue_completed: completedScrapes.count,
        queue_failed: failedScrapes.count,
        pool_total: totalPool.count,
        pool_unassigned: unassignedLeads.count
      },
      campaigns: autopilotCampaigns,
      recent_scrapes: recentScrapes,
      active_scrapes: getActiveScrapers()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update settings
protectedRouter.post('/autopilot/settings', async (req, res) => {
  const { active, daily_start_time, delay_min, delay_max, break_minutes, batch_size, default_templates, gsheet_webhook_url, max_concurrent_senders, warmup_seeds, exclude_predicted } = req.body;
  
  try {
    const existing = await db.get('SELECT * FROM autopilot_settings WHERE user_id = ?', [req.userId]);
    if (!existing) {
      return res.status(404).json({ error: 'Settings not found.' });
    }

    const updatedActive = active !== undefined ? parseInt(active) : existing.active;
    const updatedTime = daily_start_time !== undefined ? daily_start_time : existing.daily_start_time;
    const updatedDelayMin = delay_min !== undefined ? parseInt(delay_min) : existing.delay_min;
    const updatedDelayMax = delay_max !== undefined ? parseInt(delay_max) : existing.delay_max;
    const updatedBreak = break_minutes !== undefined ? parseInt(break_minutes) : existing.break_minutes;
    const updatedBatch = batch_size !== undefined ? parseInt(batch_size) : existing.batch_size;
    const updatedTemplates = default_templates !== undefined 
      ? (Array.isArray(default_templates) ? default_templates.join(',') : default_templates) 
      : existing.default_templates;
    const updatedWebhook = gsheet_webhook_url !== undefined ? gsheet_webhook_url : existing.gsheet_webhook_url;
    const updatedConcurrency = max_concurrent_senders !== undefined ? parseInt(max_concurrent_senders) : (existing.max_concurrent_senders || 1);
    const updatedWarmupSeeds = warmup_seeds !== undefined ? warmup_seeds : existing.warmup_seeds;
    const updatedExcludePredicted = exclude_predicted !== undefined ? (exclude_predicted ? 1 : 0) : (existing.exclude_predicted || 0);

    await db.run(`
      UPDATE autopilot_settings 
      SET active = ?, daily_start_time = ?, delay_min = ?, delay_max = ?, break_minutes = ?, batch_size = ?, default_templates = ?, gsheet_webhook_url = ?, max_concurrent_senders = ?, warmup_seeds = ?, exclude_predicted = ?
      WHERE user_id = ?
    `, [updatedActive, updatedTime, updatedDelayMin, updatedDelayMax, updatedBreak, updatedBatch, updatedTemplates, updatedWebhook, updatedConcurrency, updatedWarmupSeeds, updatedExcludePredicted, req.userId]);

    res.json({ success: true, message: 'Autopilot settings updated successfully.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Feed domains into queue (Sheet URL or Raw domain copy-pasted text list)
protectedRouter.post('/autopilot/feed', async (req, res) => {
  const { sheetUrl, domains } = req.body;
  
  let domainList = [];

  try {
    if (sheetUrl) {
      // Fetch Google Sheet
      let url = sheetUrl;
      const sheetIdMatch = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
      if (sheetIdMatch) {
        url = `https://docs.google.com/spreadsheets/d/${sheetIdMatch[1]}/export?format=csv`;
      }
      
      console.log(`[Autopilot Feed] Connecting & fetching sheet CSV: ${url}`);
      const csvContent = await fetchUrlContent(url);
      const parsedRows = parseCSV(csvContent);
      
      if (parsedRows.length > 0) {
        const headers = Object.keys(parsedRows[0]);
        const domainHeader = headers.find(h => h.includes('domain') || h.includes('website') || h.includes('site') || h.includes('link'));
        const targetCol = domainHeader || headers[0];
        
        domainList = parsedRows
          .map(row => (row[targetCol] || '').trim().replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim().toLowerCase())
          .filter(d => d && d.includes('.') && d.length > 3);
      }
    } else if (domains) {
      domainList = domains
        .split(/[\n,]/)
        .map(d => d.trim().replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim().toLowerCase())
        .filter(d => d && d.includes('.') && d.length > 3);
    }

    if (domainList.length === 0) {
      return res.status(400).json({ error: 'No valid domain records found to submit.' });
    }

    // Deduplicate
    const uniqueDomains = [...new Set(domainList)];

    // Insert domains into queue (Scoped to user_id)
    await db.run('BEGIN TRANSACTION');
    let imported = 0;
    for (const dom of uniqueDomains) {
      const result = await db.run("INSERT OR IGNORE INTO domain_scrape_queue (domain, status, user_id) VALUES (?, 'pending', ?)", [dom, req.userId]);
      if (result.changes > 0) {
        imported++;
      }
    }
    await db.run('COMMIT');

    res.json({ success: true, total_submitted: uniqueDomains.length, new_imported: imported });

  } catch (err) {
    try { await db.run('ROLLBACK'); } catch(e) {}
    console.error('[Autopilot Feed] Error submitting list:', err);
    res.status(500).json({ error: err.message });
  }
});

// Reset or clear queue
protectedRouter.post('/autopilot/reset-queue', async (req, res) => {
  const { action } = req.body; // 'clear_all' or 'retry_failed'
  
  try {
    if (action === 'clear_all') {
      await db.run('DELETE FROM domain_scrape_queue WHERE user_id = ?', [req.userId]);
      await db.run('DELETE FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ?', [req.userId]);
      return res.json({ success: true, message: 'All pending domains queue and verified pool cleared successfully.' });
    } else if (action === 'retry_failed') {
      const result = await db.run("UPDATE domain_scrape_queue SET status = 'pending', error_message = NULL WHERE status = 'failed' AND user_id = ?", [req.userId]);
      return res.json({ success: true, message: `Successfully reset ${result.changes} failed scrape leads back to pending.` });
    } else {
      return res.status(400).json({ error: 'Invalid reset action.' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mount the protected router
app.use('/api', protectedRouter);

// ==========================================
// UNSUBSCRIBE API ENDPOINTS (PUBLIC)
// ==========================================

// GET unsubscribe confirmation page (friendly UI)
app.get('/api/unsubscribe', async (req, res) => {
  const { email, campaign_id } = req.query;
  if (!email) {
    return res.status(400).send('Email parameter is required.');
  }

  const cleanEmail = email.trim();
  const campaignIdVal = campaign_id ? parseInt(campaign_id) : null;

  try {
    // Determine user_id from the campaign
    let campaignUserId = 1; // Default fallback
    if (campaignIdVal) {
      const campaign = await db.get("SELECT user_id FROM campaigns WHERE id = ?", [campaignIdVal]);
      if (campaign) {
        campaignUserId = campaign.user_id;
      }
    }

    // Insert into exclusion table
    await db.run('INSERT OR IGNORE INTO unsubscribed_recipients (email, campaign_id, user_id) VALUES (?, ?, ?)', [cleanEmail, campaignIdVal, campaignUserId]);
    
    // Render beautiful dark-themed HTML response page
    const htmlResponse = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Unsubscribed Successfully</title>
        <style>
          body {
            background-color: #0f172a;
            color: #f8fafc;
            font-family: 'Segoe UI', Roboto, sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            height: 100vh;
            margin: 0;
          }
          .card {
            background-color: #1e293b;
            padding: 2.5rem;
            border-radius: 12px;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1);
            text-align: center;
            max-width: 400px;
            width: 90%;
            border: 1px solid #334155;
          }
          .icon {
            font-size: 3rem;
            color: #ef4444;
            margin-bottom: 1.5rem;
          }
          h1 {
            font-size: 1.5rem;
            margin: 0 0 0.75rem 0;
            font-weight: 700;
          }
          p {
            color: #94a3b8;
            font-size: 0.95rem;
            line-height: 1.5;
            margin: 0 0 1.5rem 0;
          }
          .email-box {
            background-color: #0f172a;
            padding: 0.75rem;
            border-radius: 6px;
            font-family: monospace;
            font-size: 0.9rem;
            color: #38bdf8;
            word-break: break-all;
            border: 1px solid #334155;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="icon">✓</div>
          <h1>Unsubscribed Successfully</h1>
          <p>You have been removed from our marketing mailing list. You will no longer receive campaigns sent to this email address:</p>
          <div class="email-box">${cleanEmail}</div>
        </div>
      </body>
      </html>
    `;
    res.send(htmlResponse);
  } catch (error) {
    res.status(500).send(`Error processing unsubscribe request: ${error.message}`);
  }
});

// POST unsubscribe endpoint (for 1-click mail client unsubscribe automation)
app.post('/api/unsubscribe', async (req, res) => {
  const { email, campaign_id } = req.body;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email parameter is required.' });
  }

  const cleanEmail = email.trim();
  const campaignIdVal = campaign_id ? parseInt(campaign_id) : null;

  try {
    let campaignUserId = 1;
    if (campaignIdVal) {
      const campaign = await db.get("SELECT user_id FROM campaigns WHERE id = ?", [campaignIdVal]);
      if (campaign) {
        campaignUserId = campaign.user_id;
      }
    }

    await db.run('INSERT OR IGNORE INTO unsubscribed_recipients (email, campaign_id, user_id) VALUES (?, ?, ?)', [cleanEmail, campaignIdVal, campaignUserId]);
    res.json({ success: true, message: `Successfully unsubscribed email: ${cleanEmail}` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// START SERVER
// ==========================================
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
