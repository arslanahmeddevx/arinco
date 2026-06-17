# 📧 Email Sending Tool

A powerful cold email outreach platform with AI-powered lead discovery, autopilot scraping, and Google Sheets integration.

## ✨ Features

- 🤖 **Autopilot Lead Finder** — Automatically crawls websites to find business emails
- 📨 **Cold Email Campaigns** — Send personalized cold emails with spintax support
- 🔥 **Email Warmup** — Built-in SMTP warmup engine to improve deliverability
- 📊 **Google Sheets Sync** — Live sync of leads and email stats to Google Sheets
- 🎯 **SMTP Verification** — Verify emails before sending to reduce bounce rate
- 📈 **Live Dashboard** — Real-time stats: opens, clicks, replies, bounces
- 🔍 **Quick Email Finder** — Find anyone's business email instantly
- 💼 **Deals CRM** — Track leads through pipeline stages

## 🚀 Quick Start

### 1. Clone the repo
```bash
git clone https://github.com/YOUR_USERNAME/email-sending-tool.git
cd email-sending-tool
```

### 2. Install dependencies
```bash
npm install
```

### 3. Install Playwright browsers
```bash
npx playwright install chromium
```

### 4. Setup environment variables
```bash
cp .env.example .env
# Edit .env and fill in your values
```

### 5. Start the server
```bash
node server.js
```

### 6. Open the tool
Visit: **http://localhost:3000**

---

## ⚙️ Environment Variables

| Variable | Description | Required |
|---|---|---|
| `PORT` | Server port (default: 3000) | No |
| `NODE_ENV` | Environment (development/production) | No |
| `SHEET_WEBHOOK_URL` | Google Apps Script Web App URL for sheet sync | Yes (for sheet sync) |
| `JWT_SECRET` | Secret key for JWT tokens | Recommended |

---

## 📊 Google Sheets Integration

To sync leads automatically to Google Sheets:

1. Open [Google Apps Script](https://script.google.com)
2. Create a new project
3. Copy the code from `Google_Apps_Script_UPDATED.js` (see `/docs` or the guide)
4. Deploy as **Web App** → Access: **Anyone**
5. Copy the Web App URL
6. Paste it in `.env` as `SHEET_WEBHOOK_URL`
7. Restart the server

---

## 📁 Project Structure

```
email-sending-tool/
├── server.js          # Main Express server & API routes
├── sender-worker.js   # Background worker: campaigns, scraper, warmup
├── dns-resolver.js    # Custom DNS resolver with timeout protection
├── db.js              # Database schema & initialization
├── public/
│   ├── index.html     # Frontend SPA
│   ├── app.js         # Frontend JavaScript
│   └── style.css      # Styles
├── .env.example       # Environment variables template
└── start-email-tool.bat  # Windows quick-start script
```

---

## 🔧 Tech Stack

- **Backend**: Node.js, Express.js
- **Database**: SQLite (via sqlite3)
- **Email**: Nodemailer (SMTP), ImapFlow (IMAP)
- **Scraping**: Playwright (Chromium), Custom HTTP crawler
- **Frontend**: Vanilla HTML/CSS/JavaScript

---

## 📌 Requirements

- Node.js v18+
- Windows / Linux / macOS
- SMTP email account (Gmail, custom domain, etc.)

---

## ⚠️ Important Notes

- Never commit your `.env` file — it contains passwords
- The `database.sqlite` file contains your leads data — back it up regularly
- Run `node server.js` to keep the tool active

---

## 📄 License

MIT License — Free to use and modify.
