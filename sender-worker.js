// Apply global DNS override to bypass buggy local OS DNS resolves
const dnsModule = require('dns');
const { customLookup } = require('./dns-resolver');
dnsModule.lookup = customLookup;

const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { getDb } = require('./db');


// In-memory state to manage timers for active campaigns
const campaignTimers = {};
let isWorkerRunning = false;
let lastScrapeStartTime = 0;
const activeScrapers = {};
let lastP2PWarmupTime = 0;

/**
 * Recursively parses spintax format {option1|option2|option3}
 */
function parseSpintax(text) {
  if (!text) return '';
  const regex = /\{([^{}]+)\}/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const options = match[1].split('|');
    const selected = options[Math.floor(Math.random() * options.length)];
    text = text.replace(match[0], selected);
    regex.lastIndex = 0; // Reset regex search position
  }
  return text;
}

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { dns } = require('./dns-resolver');

/**
 * Fetch a webpage content (handles redirects, timeouts, SSL errors)
 */
function fetchWebpage(url, timeoutMs = 8000, redirectDepth = 0) {
  if (redirectDepth > 4) {
    return Promise.reject(new Error('Too many redirects'));
  }
  
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return Promise.reject(new Error(`Invalid URL: ${url}`));
  }
  
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    
    const req = client.get(url, {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        'Host': parsed.host
      },
      rejectUnauthorized: false, // Ignore SSL certificate warnings
      lookup: customLookup
    }, (res) => {
      // Handle redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let redirectUrl = res.headers.location;
        if (!redirectUrl.startsWith('http')) {
          redirectUrl = `${parsed.protocol}//${parsed.host}${redirectUrl}`;
        }
        try {
          return fetchWebpage(redirectUrl, timeoutMs, redirectDepth + 1).then(resolve).catch(reject);
        } catch (e) {
          return reject(e);
        }
      }
      
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`HTTP Status ${res.statusCode}`));
      }
      
      // Decompress if compressed
      const contentEncoding = res.headers['content-encoding'];
      let stream = res;
      if (contentEncoding === 'gzip') {
        stream = res.pipe(zlib.createGunzip());
      } else if (contentEncoding === 'deflate') {
        stream = res.pipe(zlib.createInflate());
      } else if (contentEncoding === 'br') {
        stream = res.pipe(zlib.createBrotliDecompress());
      }
      
      const chunks = [];
      stream.on('data', (chunk) => { chunks.push(chunk); });
      stream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const html = buffer.toString('utf8');
        
        // 1. Detect Meta Refresh Redirect: <meta http-equiv="refresh" content="0;url=/path">
        const metaRefreshRegex = /<meta[^>]*http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i;
        const metaMatch = html.match(metaRefreshRegex);
        if (metaMatch) {
          let redirectUrl = metaMatch[1].replace(/['"]|&gt;|&lt;/g, '').trim();
          if (!redirectUrl.startsWith('http')) {
            redirectUrl = `${parsed.protocol}//${parsed.host}${redirectUrl.startsWith('/') ? '' : '/'}${redirectUrl}`;
          }
          console.log(`[Redirect] Following Meta Refresh Redirect to: ${redirectUrl}`);
          try {
            return fetchWebpage(redirectUrl, timeoutMs, redirectDepth + 1).then(resolve).catch(reject);
          } catch (e) {
            return reject(e);
          }
        }
        
        // 2. Detect Client-Side JS Redirect (only if the page is very small, < 1500 chars)
        if (html.length < 1500) {
          const jsRedirectRegex = /(?:window|self|top)?\.?location(?:\.href|\.replace)?\s*(?:=\s*|\(\s*)["']([^"']+)["']/i;
          const jsMatch = html.match(jsRedirectRegex);
          if (jsMatch) {
            let redirectUrl = jsMatch[1].trim();
            if (!redirectUrl.startsWith('http')) {
              redirectUrl = `${parsed.protocol}//${parsed.host}${redirectUrl.startsWith('/') ? '' : '/'}${redirectUrl}`;
            }
            console.log(`[Redirect] Following JS Location Redirect to: ${redirectUrl}`);
            try {
              return fetchWebpage(redirectUrl, timeoutMs, redirectDepth + 1).then(resolve).catch(reject);
            } catch (e) {
              return reject(e);
            }
          }
        }
        
        resolve(html);
      });
      stream.on('error', (err) => {
        reject(err);
      });
    });
    
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout'));
    });
    
    req.on('error', (err) => { reject(err); });
  });
}

/**
 * Decodes Cloudflare email obfuscation hex strings
 */
function decodeCloudflareEmail(encodedString) {
  try {
    let email = '';
    const r = parseInt(encodedString.substr(0, 2), 16);
    for (let n = 2; n < encodedString.length; n += 2) {
      const i = parseInt(encodedString.substr(n, 2), 16) ^ r;
      email += String.fromCharCode(i);
    }
    return email;
  } catch (e) {
    return null;
  }
}

/**
 * Scan text for emails, rank them, and return unique emails (decodes Cloudflare protected emails as well)
 */
function extractEmails(html) {
  if (!html) return [];
  const emails = [];
  
  // URL-decode common obfuscation in mailto links (%40 -> @, %2E -> .)
  let cleanHtml = html
    .replace(/%40/gi, '@')
    .replace(/%2e/gi, '.')
    .replace(/%2d/gi, '-')
    .replace(/%5f/gi, '_')
    .replace(/%2b/gi, '+');
  
  // Pre-process bracketed email obfuscation before regex extraction
  // Converts: [at], (at), {at}, [@], (@) → @  |  [dot], (dot), {dot} → .
  cleanHtml = cleanHtml
    .replace(/\s*[\(\[\{]\s*(?:at|@)\s*[\)\]\}]\s*/gi, '@')
    .replace(/\s*[\(\[\{]\s*dot\s*[\)\]\}]\s*/gi, '.');
  
  // 1. Explicit mailto: link extraction (highest priority - most reliable source)
  const mailtoRegex = /mailto:([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,24})/gi;
  let mailtoMatch;
  while ((mailtoMatch = mailtoRegex.exec(cleanHtml)) !== null) {
    emails.push(mailtoMatch[1].toLowerCase().trim());
  }
  
  // 2. Standard email extraction regex with improved TLD length (2 to 24)
  const regex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}/g;
  const matches = cleanHtml.match(regex) || [];
  matches.forEach(e => emails.push(e.toLowerCase().trim()));
  
  // 3. Space-friendly email matching (e.g. info @ domain . com)
  const spaceRegex = /([a-zA-Z0-9._%+-]+)\s*@\s*([a-zA-Z0-9.-]+)\s*\.\s*([a-zA-Z]{2,24})/g;
  let spaceMatch;
  while ((spaceMatch = spaceRegex.exec(cleanHtml)) !== null) {
    const local = spaceMatch[1].trim();
    const dom = spaceMatch[2].trim();
    const tld = spaceMatch[3].trim();
    emails.push(`${local}@${dom}.${tld}`.toLowerCase().trim());
  }
  
  // 4. Obfuscated email parsing (e.g. info [at] domain.com, contact (at) domain.com)
  const obfuscatedPatterns = [
    /([a-zA-Z0-9._%+-]+)\s*[\(\[]\s*at\s*[\)\]]\s*([a-zA-Z0-9.-]+)\s*[\(\[]\s*dot\s*[\)\]]\s*([a-zA-Z]{2,24})/gi,
    /([a-zA-Z0-9._%+-]+)\s+at\s+([a-zA-Z0-9.-]+)\s+dot\s+([a-zA-Z]{2,24})/gi,
    /([a-zA-Z0-9._%+-]+)\s*\[at\]\s*([a-zA-Z0-9.-]+)\s*\[dot\]\s*([a-zA-Z]{2,24})/gi
  ];
  for (const pattern of obfuscatedPatterns) {
    let cfMatch;
    while ((cfMatch = pattern.exec(cleanHtml)) !== null) {
      const decoded = `${cfMatch[1]}@${cfMatch[2]}.${cfMatch[3]}`;
      emails.push(decoded.toLowerCase().trim());
    }
  }
  
  // 5. Cloudflare email obfuscation extraction (data-cfemail="HEX_STRING")
  const cfRegex = /data-cfemail="([a-fA-F0-9]+)"/g;
  let cfMatch;
  while ((cfMatch = cfRegex.exec(cleanHtml)) !== null) {
    const decoded = decodeCloudflareEmail(cfMatch[1]);
    if (decoded) {
      emails.push(decoded.toLowerCase().trim());
    }
  }

  // 6. Cloudflare link email-protection#HEX_STRING
  const cfLinkRegex = /\/email-protection#([a-fA-F0-9]+)/g;
  let cfLinkMatch;
  while ((cfLinkMatch = cfLinkRegex.exec(cleanHtml)) !== null) {
    const decoded = decodeCloudflareEmail(cfLinkMatch[1]);
    if (decoded) {
      emails.push(decoded.toLowerCase().trim());
    }
  }

  // 7. Schema.org structured data email extraction (JSON-LD)
  const jsonLdRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let jsonLdMatch;
  while ((jsonLdMatch = jsonLdRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(jsonLdMatch[1]);
      const extractFromObj = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        if (obj.email) emails.push(obj.email.replace('mailto:', '').toLowerCase().trim());
        if (obj.contactPoint) {
          const pts = Array.isArray(obj.contactPoint) ? obj.contactPoint : [obj.contactPoint];
          pts.forEach(p => { if (p.email) emails.push(p.email.replace('mailto:', '').toLowerCase().trim()); });
        }
        if (Array.isArray(obj)) obj.forEach(extractFromObj);
        if (obj['@graph']) extractFromObj(obj['@graph']);
      };
      extractFromObj(data);
    } catch (e) {}
  }

  // 8. JavaScript string embedded emails (e.g. var email = "info@domain.com")
  const jsStringRegex = /["']([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10})["']/g;
  let jsMatch;
  while ((jsMatch = jsStringRegex.exec(cleanHtml)) !== null) {
    emails.push(jsMatch[1].toLowerCase().trim());
  }
  
  // Filter unique emails and clean up
  const uniqueEmails = [...new Set(emails)]
    .filter(e => {
      const isFile = e.endsWith('.png') || e.endsWith('.jpg') || e.endsWith('.jpeg') || e.endsWith('.gif') || e.endsWith('.svg') || e.endsWith('.js') || e.endsWith('.css');
      return !isFile;
    });
    
  return uniqueEmails;
}

/**
 * Choose the single best email from a list (e.g. info > contact > hello > others)
 */
function pickBestEmail(emails) {
  if (emails.length === 0) return null;
  
  const priorityKeywords = ['info@', 'contact@', 'hello@', 'admin@', 'sales@', 'support@'];
  
  for (const keyword of priorityKeywords) {
    const found = emails.find(e => e.startsWith(keyword));
    if (found) return found;
  }
  
  return emails[0];
}

/**
 * Verify MX Record for domain to check if email server is active
 */
/**
 * Verify MX Record for domain and perform Socket SMTP Handshake (verify email existence)
 */
async function verifyEmailSMTP(email) {
  const domain = email.split('@')[1];
  if (!domain) return { isValid: false, details: 'Invalid email domain' };
  
  return new Promise((resolve) => {
    let resolved = false;
    
    const finish = (isValid, details) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(globalTimeout);
      resolve({ isValid, details });
    };

    // 6-second fail-safe global timeout for fast scraping
    const globalTimeout = setTimeout(() => {
      finish(null, 'SMTP verification total timeout (uncertain)');
    }, 6000);

    dns.resolveMx(domain).then((records) => {
      if (resolved) return;
      if (!records || records.length === 0) {
        return finish(false, 'No MX records');
      }

      const net = require('net');
      records.sort((a, b) => a.priority - b.priority);
      const mxHost = records[0].exchange;
      
      const socket = net.createConnection({ port: 25, host: mxHost, lookup: customLookup });
      socket.setTimeout(4000); // 4s inactivity timeout

      let step = 0;
      let buffer = '';

      const finishWithSocket = (isValid, details) => {
        if (resolved) return;
        console.log(`[SMTP Handshake] ${email} -> ${isValid === null ? 'UNCERTAIN' : (isValid ? 'VALID' : 'INVALID')} (${details})`);
        try { socket.write('QUIT\r\n'); } catch (e) {}
        try { socket.destroy(); } catch (e) {}
        finish(isValid, details);
      };

      socket.on('connect', () => {
        // Connected
      });

      socket.on('data', (data) => {
        if (resolved) {
          try { socket.destroy(); } catch(e) {}
          return;
        }
        buffer += data.toString();
        if (!buffer.endsWith('\n')) return;
        
        const lastLine = buffer.trim().split('\n').pop();
        buffer = '';
        const code = parseInt(lastLine.substring(0, 3));
        
        if (step === 0) {
          if (code === 220) {
            socket.write('HELO uplyncio.com\r\n');
            step = 1;
          } else {
            finishWithSocket(null, `Unexpected greeting: ${code} (uncertain)`);
          }
        } else if (step === 1) {
          if (code === 250) {
            socket.write('MAIL FROM:<verify@uplyncio.com>\r\n');
            step = 2;
          } else {
            finishWithSocket(null, `HELO rejected: ${code} (uncertain)`);
          }
        } else if (step === 2) {
          if (code === 250) {
            socket.write(`RCPT TO:<${email}>\r\n`);
            step = 3;
          } else {
            finishWithSocket(null, `MAIL FROM rejected: ${code} (uncertain)`);
          }
        } else if (step === 3) {
          if (code === 250) {
            finishWithSocket(true, `Recipient accepted: ${code}`);
          } else if (code >= 500 && code < 600) {
            const lowerLine = lastLine.toLowerCase();
            const isIpBlockOrFilter = 
              lowerLine.includes('block') ||
              lowerLine.includes('spam') ||
              lowerLine.includes('rbl') ||
              lowerLine.includes('dnsbl') ||
              lowerLine.includes('blacklist') ||
              lowerLine.includes('denied') ||
              lowerLine.includes('policy') ||
              lowerLine.includes('reputation') ||
              lowerLine.includes('security') ||
              lowerLine.includes('unavailable') ||
              lowerLine.includes('cloudmark') ||
              lowerLine.includes('spamhaus') ||
              lowerLine.includes('barracuda') ||
              lowerLine.includes('mimecast') ||
              lowerLine.includes('proofpoint') ||
              lowerLine.includes('csi') ||
              lowerLine.includes('client host') ||
              lowerLine.includes('refused') ||
              lowerLine.includes('reverse') ||
              lowerLine.includes('rdns') ||
              lowerLine.includes('spf') ||
              lowerLine.includes('spfbl') ||
              lowerLine.includes('abusix') ||
              lowerLine.includes('spamcop') ||
              lowerLine.includes('sorbs') ||
              lowerLine.includes('spamrat') ||
              lowerLine.includes('host') ||
              lowerLine.includes('ip') ||
              lowerLine.includes('banned') ||
              lowerLine.includes('rate') ||
              lowerLine.includes('limit') ||
              lowerLine.includes('protocol error') ||
              lowerLine.includes('getaddrinfo') ||
              lowerLine.includes('enotfound') ||
              lowerLine.includes('econnrefused') ||
              lowerLine.includes('econnreset') ||
              lowerLine.includes('etimedout') ||
              lowerLine.includes('ehostunreach') ||
              lowerLine.includes('enetunreach') ||
              lowerLine.includes('look up') ||
              lowerLine.includes('lookup');

            const isDefinitiveMissing =
              lowerLine.includes('no such user') ||
              lowerLine.includes('user unknown') ||
              lowerLine.includes('mailbox not found') ||
              lowerLine.includes('mailbox does not exist') ||
              lowerLine.includes('invalid recipient') ||
              lowerLine.includes('does not exist') ||
              lowerLine.includes('no such recipient') ||
              lowerLine.includes('recipient address rejected') ||
              lowerLine.includes('disabled') ||
              lowerLine.includes('inactive') ||
              lowerLine.includes('user not found') ||
              lowerLine.includes('no such mailbox') ||
              lowerLine.includes('unknown recipient');
            
            if (isIpBlockOrFilter) {
              finishWithSocket(null, `IP blocked or spam filter: ${lastLine}`);
            } else if (!isDefinitiveMissing) {
              finishWithSocket(null, `Non-definitive error or temporary check failure: ${lastLine}`);
            } else {
              finishWithSocket(false, `Recipient rejected: ${lastLine}`);
            }
          } else {
            finishWithSocket(null, `SMTP temporary/other code: ${code} (uncertain)`);
          }
        }
      });

      socket.on('error', (err) => {
        finishWithSocket(null, `Connection error: ${err.message} (uncertain)`);
      });

      socket.on('timeout', () => {
        finishWithSocket(null, `Connection timeout (uncertain)`);
      });

    }).catch((err) => {
      const isDefinitiveNoMx = err.code === 'ENOTFOUND' || err.code === 'ENODATA';
      if (isDefinitiveNoMx) {
        finish(false, `No MX records: ${err.message}`);
      } else {
        finish(null, `MX resolution temporary error: ${err.message} (uncertain)`);
      }
    });
  });
}

/**
 * Check if the email has already been sent to (delivered or replied) in any campaign
 */
async function isEmailAlreadySent(email, db) {
  if (!email || !email.includes('@')) return false;
  const cleanEmail = email.trim().toLowerCase();
  
  // Check if there is a recipient with status 'sent' or 'replied' in recipients table
  const sent = await db.get(
    "SELECT id FROM recipients WHERE LOWER(email) = ? AND status IN ('sent', 'replied')",
    [cleanEmail]
  );
  return !!sent;
}

/**
 * Check if the sender has exceeded their daily limit or daily warmup limit,
 * resetting their daily counters if the date changes.
 */
async function canSenderSendMore(senderId, db) {
  const sender = await db.get(
    'SELECT sent_today_count, daily_limit, last_reset_date, warmup_active, warmup_limit_current, email FROM senders WHERE id = ?',
    [senderId]
  );
  if (!sender) return false;
  
  const today = new Date().toDateString();
  if (sender.last_reset_date !== today) {
    console.log(`[Limits Engine] Resetting sent_today_count for sender ${sender.email} for the new day (${today})`);
    await db.run(
      'UPDATE senders SET sent_today_count = 0, last_reset_date = ? WHERE id = ?',
      [today, senderId]
    );
    sender.sent_today_count = 0;
  }
  
  const dailyCap = Math.min(sender.daily_limit || 200, 200);
  if (sender.sent_today_count >= dailyCap) {
    console.log(`[Limits Engine] Sender ${sender.email} reached daily limit of ${dailyCap}.`);
    return false;
  }
  
  if (sender.warmup_active === 1) {
    const warmupCap = sender.warmup_limit_current || 10;
    if (sender.sent_today_count >= warmupCap) {
      console.log(`[Limits Engine] Sender ${sender.email} reached daily warmup limit of ${warmupCap}.`);
      return false;
    }
  }
  
  return true;
}

/**
 * Parse plain text body from raw MIME email source
 */
function parseRawEmailBody(sourceBuffer) {
  if (!sourceBuffer) return '';
  const source = sourceBuffer.toString('utf8');
  
  // Find where the headers end. Standard MIME headers end with \r\n\r\n or \n\n.
  const headerEndIndex = source.indexOf('\r\n\r\n');
  const lfEndIndex = source.indexOf('\n\n');
  let bodyStartIndex = -1;
  
  if (headerEndIndex !== -1 && lfEndIndex !== -1) {
    bodyStartIndex = Math.min(headerEndIndex, lfEndIndex);
  } else {
    bodyStartIndex = headerEndIndex !== -1 ? headerEndIndex : lfEndIndex;
  }
  
  if (bodyStartIndex === -1) {
    bodyStartIndex = 0;
  } else {
    bodyStartIndex += (bodyStartIndex === headerEndIndex) ? 4 : 2;
  }
  
  let rawBody = source.substring(bodyStartIndex);
  
  // Check if it's a multipart message. We can look for boundary in headers.
  const headers = source.substring(0, bodyStartIndex);
  const boundaryMatch = headers.match(/boundary="?([^"\s;]+)"?/i);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = rawBody.split('--' + boundary);
    for (const part of parts) {
      if (part.toLowerCase().includes('content-type: text/plain')) {
        // Found plain text part!
        const partHeaderEnd = part.indexOf('\r\n\r\n');
        const partLfEnd = part.indexOf('\n\n');
        let partBodyStart = -1;
        if (partHeaderEnd !== -1 && partLfEnd !== -1) {
          partBodyStart = Math.min(partHeaderEnd, partLfEnd);
        } else {
          partBodyStart = partHeaderEnd !== -1 ? partHeaderEnd : partLfEnd;
        }
        if (partBodyStart !== -1) {
          partBodyStart += (partBodyStart === partHeaderEnd) ? 4 : 2;
          let text = part.substring(partBodyStart).replace(/--\s*$/, '').trim();
          
          // Check if Content-Transfer-Encoding is base64 or quoted-printable
          if (/content-transfer-encoding:\s*base64/i.test(part)) {
            try { text = Buffer.from(text.replace(/\s/g, ''), 'base64').toString('utf8'); } catch(e) {}
          } else if (/content-transfer-encoding:\s*quoted-printable/i.test(part)) {
            text = decodeQuotedPrintable(text);
          }
          return text;
        }
      }
    }
  }
  
  // If not multipart or plain text part not found, just return the raw body
  // Check if headers show quoted-printable
  if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
    rawBody = decodeQuotedPrintable(rawBody);
  } else if (/content-transfer-encoding:\s*base64/i.test(headers)) {
    try { rawBody = Buffer.from(rawBody.replace(/\s/g, ''), 'base64').toString('utf8'); } catch(e) {}
  }
  
  return rawBody.trim();
}

function decodeQuotedPrintable(str) {
  return str
    .replace(/=\r?\n/g, '') // soft line breaks
    .replace(/=([a-fA-F0-9]{2})/g, (match, hex) => {
      return String.fromCharCode(parseInt(hex, 16));
    });
}

/**
 * Sentiment analysis check on email reply body to identify positive responses
 */
function isPositiveReply(replyText) {
  if (!replyText) return false;
  const text = replyText.toLowerCase();
  
  const positiveKeywords = [
    'interested', 'yes', 'sure', 'sounds good', 'pricing', 'rate', 'price',
    'send details', 'ok', 'okay', 'collaboration', 'guest post', 'sponsor',
    'how much', 'cost', 'quote', 'meeting', 'call', 'schedule',
    'calendar', 'zoom', 'google meet', 'skype', 'phone', 'proposal',
    'information', 'details', 'talk', 'discuss'
  ];
  
  const negativeKeywords = [
    'not interested', 'unsubscribe', 'remove', 'stop', 'spam', 'no', 'don\'t',
    'dont', 'never', 'wrong email', 'remove me', 'leave me alone', 'fuck', 'shit',
    'delete'
  ];

  const hasNegative = negativeKeywords.some(keyword => text.includes(keyword));
  if (hasNegative) return false;
  
  const hasPositive = positiveKeywords.some(keyword => text.includes(keyword));
  return hasPositive;
}

/**
 * Nodemailer helper to send auto-reply to positive replies
 */
async function sendAutoReply(senderId, recipientEmail, subject, bodyText, db) {
  const sender = await db.get("SELECT * FROM senders WHERE id = ?", [senderId]);
  if (!sender) return;
  const transporter = createTransporter(sender);
  
  let formattedBody = bodyText;
  if (!/<[a-z][\s\S]*>/i.test(bodyText)) {
    formattedBody = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 25px; color: #334155; line-height: 1.6; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px;">
  <div style="font-size: 15px; color: #334155;">
    ${bodyText.replace(/\r?\n/g, '<br>')}
  </div>
</div>
    `.trim();
  }

  const senderDomain = sender.email.split('@')[1] || 'localhost';
  const cleanMsgId = `<${Date.now()}-${Math.random().toString(36).substr(2, 9)}@${senderDomain}>`;

  const mailOptions = {
    from: `"${sender.name}" <${sender.email}>`,
    to: recipientEmail,
    subject: subject,
    html: formattedBody,
    headers: {
      'Message-ID': cleanMsgId
    }
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[Auto Reply] Successfully sent auto-reply to ${recipientEmail} from ${sender.email}`);
    
    await db.run(`
      UPDATE senders 
      SET sent_count_total = sent_count_total + 1, 
          sent_today_count = COALESCE(sent_today_count, 0) + 1 
      WHERE id = ?
    `, [senderId]);
  } catch (err) {
    console.error(`[Auto Reply] Failed to send email to ${recipientEmail}:`, err.message);
  }
}

/**
 * Creates deal and sends auto-reply in positive replies flow
 */
async function handlePositiveReply(email, replyText, campaignId, db) {
  const campaign = await db.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
  if (!campaign) return;
  
  const existingDeal = await db.get(
    'SELECT id FROM deals WHERE campaign_id = ? AND lead_email = ?',
    [campaignId, email]
  );
  if (existingDeal) return;

  console.log(`[Auto Deals] Creating new deal for Campaign ID ${campaignId}, Lead: ${email}`);
  await db.run(
    `INSERT INTO deals (campaign_id, lead_email, status, notes) VALUES (?, ?, ?, ?)`,
    [campaignId, email, 'interested', `Automatically registered from positive reply: "${replyText.substring(0, 150)}..."`]
  );
  
  if (campaign.auto_deals === 1) {
    let senderId = campaign.assigned_sender_id;
    if (!senderId) {
      const campSender = await db.get('SELECT sender_id FROM campaign_senders WHERE campaign_id = ?', [campaignId]);
      if (campSender) senderId = campSender.sender_id;
    }
    
    if (senderId) {
      const autoReplyText = campaign.campaign_type === 'client_hunting'
        ? `Hi, thanks for your interest! I'd love to schedule a quick call to discuss how we can help you boost your traffic and rankings. What is your availability this week?`
        : `Thanks for reaching out! Let's discuss the partnership opportunity. Can you please share your standard guest posting guidelines and writing requirements?`;
        
      await sendAutoReply(senderId, email, 'Re: Following up', autoReplyText, db);
      
      await db.run(
        `UPDATE deals SET auto_reply_sent = 1, status = 'negotiating' 
         WHERE lead_email = ? AND campaign_id = ?`,
        [email, campaignId]
      );
    }
  }
}

/**
 * Get warmup daily limit based on the warmup day index
 */
function getWarmupLimit(dayNumber) {
  const schedule = [10, 20, 30, 40, 60, 80, 100, 130, 160, 200];
  if (dayNumber <= 0) return 10;
  if (dayNumber > schedule.length) return 200;
  return schedule[dayNumber - 1];
}

/**
 * Scale up daily warmup limits dynamically
 */
async function updateWarmupProgress(senderId, db) {
  const sender = await db.get('SELECT * FROM senders WHERE id = ?', [senderId]);
  if (!sender) return 10;
  
  if (!sender.warmup_active) return sender.daily_limit;
  
  const today = new Date().toDateString();
  if (sender.last_reset_date !== today) {
    const newDay = (sender.warmup_day || 0) + 1;
    const newLimit = getWarmupLimit(newDay);
    
    await db.run(
      `UPDATE senders SET warmup_day = ?, warmup_limit_current = ?, 
       daily_limit = ?, last_reset_date = ? WHERE id = ?`,
      [newDay, newLimit, newLimit, today, senderId]
    );
    return newLimit;
  }
  
  return sender.warmup_limit_current || 10;
}

/**
 * ULTRA-STRICT email filter - blocks all placeholder, fake, and generic invalid patterns
 */
function filterEmails(emailsList) {
  // Extended domain blacklist
  const domainBlacklist = [
    'example.com', 'example.org', 'example.net',
    'w3.org', 'w3schools.com',
    'domain.com', 'yourdomain.com', 'youremail.com', 'email.com',
    'test.com', 'test.org', 'testing.com',
    'wordpress.org', 'wordpress.com',
    'github.com', 'github.io', 'githubusercontent.com',
    'sentry.io', 'bootstrap.com', 'tailwindcss.com',
    'npm.com', 'nodejs.org', 'gravatar.com',
    'google.com', 'googlemail.com', 'microsoft.com',
    'duckduckgo.com', 'cloudflare.com',
    'wixpress.com', 'squarespace.com',
    'mailchimp.com', 'sendgrid.com', 'mailgun.com',
    'noreply.com', 'no-reply.com', 'donotreply.com',
    'placeholder.com', 'sample.com', 'demo.com',
    'company.com', 'business.com', 'website.com',
    'anthropic.com', 'openai.com',
    'mail.com', 'inbox.com', 'email.io'
  ];

  // Placeholder local-parts (exact match or starts-with)
  const localPartBlacklist = [
    'your', 'yourname', 'youremail', 'your.email', 'your.name',
    'john', 'jane', 'johnsmith', 'janesmith',
    'name', 'firstname', 'lastname', 'first', 'last', 'first.last',
    'user', 'username', 'user123',
    'test', 'testing', 'test123', 'testuser',
    'email', 'email123', 'emailaddress',
    'example', 'example123',
    'dummy', 'dummy123',
    'temp', 'temp123', 'temporary',
    'abc', 'abc123', 'abcdef',
    'admin123', 'admin1', 'administrator',
    'noreply', 'no-reply', 'donotreply', 'do-not-reply',
    'newsletter', 'unsubscribe', 'mailer-daemon', 'postmaster',
    'webmaster', 'hostmaster',
    'placeholder', 'sample', 'demo',
    'someone', 'anyone', 'nobody', 'person',
    'hello123', 'hi123',
    'company', 'business', 'organization'
  ];

  // Patterns that suggest placeholder/fake emails (regex)
  const suspiciousPatterns = [
    /^your[_.-]/i,
    /^test[_.-]/i,
    /^user[_.-]/i,
    /^name[_.-]/i,
    /^[a-z]{1,2}[0-9]{1,3}$/i,  // single/double letter + numbers like a1@
    /^[0-9]+$/,                   // purely numeric local part
    /\+[a-z]+bot@/i,             // bot signatures like +claudebot@
    /abuse-contact@/i,
    /privacy@publicdomain/i,
    /[0-9]+x[0-9]+/i,            // layout dimensions e.g. 200x200, 1200x630
    /^[0-9]+x[-_]/i              // retina/resolution suffix e.g. 2x-1, 3x_retina
  ];

  return emailsList.filter(email => {
    if (!email || !email.includes('@')) return false;
    const parts = email.split('@');
    const localPart = parts[0].toLowerCase();
    const emailDomain = parts[1] ? parts[1].toLowerCase() : '';

    if (!emailDomain) return false;

    // Block blacklisted domains
    if (domainBlacklist.some(b => emailDomain === b || emailDomain.endsWith('.' + b))) {
      return false;
    }

    // Block file extensions mistakenly captured
    const isFile = /\.(png|jpg|jpeg|gif|webp|avif|heic|svg|pdf|css|js|woff|woff2|ttf|otf|eot|mp4|mp3|avi|mov|wav|ogg|webm|zip|gz|tar|rar|7z|exe|dmg|iso|ico|xml|json|html|htm|php|asp|aspx|jsp|txt|doc|docx|xls|xlsx|ppt|pptx|csv|bmp|tiff|tif|swf)$/i.test(email);
    if (isFile) return false;

    // Block exact match placeholder local parts
    if (localPartBlacklist.includes(localPart)) return false;

    // Block suspicious regex patterns
    if (suspiciousPatterns.some(re => re.test(email))) return false;

    // Block emails where TLD is suspiciously short or internal-looking
    const tldMatch = emailDomain.match(/\.([a-z]+)$/);
    if (!tldMatch || tldMatch[1].length < 2) return false;

    // Block emails that have less than 2 chars in local part (too short to be real)
    if (localPart.length < 2) return false;

    // Block common image/font CDN paths mistakenly parsed as emails
    if (email.includes('/') || email.includes('\\')) return false;

    return true;
  });
}

/**
 * Helper to rank and prioritize emails
 */
function rankAndSortEmails(emailsList, cleanDomain) {
  const tier1 = [];
  const tier2 = [];
  const tier3 = [];
  const deprioritized = []; // support/help/ticket emails go last

  const genericPrefixes = ['info@', 'contact@', 'hello@', 'sales@', 'admin@', 'marketing@', 'jobs@', 'careers@'];
  const ticketPrefixes = ['support@', 'help@', 'helpdesk@', 'ticket@', 'billing@'];

  for (const email of emailsList) {
    const emailDomain = email.split('@')[1];
    const isQueriedDomain = emailDomain === cleanDomain || emailDomain.endsWith('.' + cleanDomain);
    const isTicket = ticketPrefixes.some(p => email.startsWith(p));

    if (isTicket) {
      deprioritized.push(email); // Push to end
    } else if (isQueriedDomain) {
      tier1.push(email);
    } else {
      const isGeneric = genericPrefixes.some(p => email.startsWith(p));
      if (isGeneric) {
        tier2.push(email);
      } else {
        tier3.push(email);
      }
    }
  }

  // Sort within tiers (prioritize info > contact > hello > sales > admin > marketing)
  const sortTiers = (arr) => {
    const score = (email) => {
      if (email.startsWith('info@')) return 7;
      if (email.startsWith('contact@')) return 6;
      if (email.startsWith('hello@')) return 5;
      if (email.startsWith('sales@')) return 3;
      if (email.startsWith('marketing@')) return 2;
      if (email.startsWith('admin@')) return 1;
      return 0;
    };
    return arr.sort((a, b) => score(b) - score(a));
  };

  return [
    ...sortTiers(tier1),
    ...sortTiers(tier2),
    ...sortTiers(tier3),
    ...deprioritized
  ];
}

/**
 * Helper to verify multiple candidates — batched (max 2 at a time) to prevent TCP socket overload
 */
async function verifyCandidatesMX(candidatesList) {
  const results = [];
  const batchSize = 2; // Max concurrent SMTP connections at once
  for (let i = 0; i < candidatesList.length; i += batchSize) {
    const batch = candidatesList.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(async (email) => {
      const smtpRes = await verifyEmailSMTP(email);
      return { email, isValid: smtpRes.isValid };
    }));
    results.push(...batchResults);
  }
  return results;
}

/**
 * Scans HTML text to discover high-intent deep pages based on specific keywords
 */
function discoverDeepLinksByKeywords(html, cleanDomain, keywords) {
  if (!html) return [];
  // Supports single quotes, double quotes, or unquoted href links with robust spacing
  const regex = /href\s*=\s*["']?([^"'\s>]+)["']?/gi;
  let match;
  const links = [];
  
  while ((match = regex.exec(html)) !== null) {
    let link = match[1].trim();
    if (!link || link.startsWith('#') || link.startsWith('javascript:')) continue;
    const lowerLink = link.toLowerCase();
    const hasKeyword = keywords.some(k => lowerLink.includes(k));
    if (hasKeyword) {
      if (link.startsWith('//')) link = `https:${link}`;
      else if (link.startsWith('/')) link = `https://${cleanDomain}${link}`;
      else if (!link.startsWith('http')) link = `https://${cleanDomain}/${link}`;
      try {
        const parsed = new URL(link);
        if (parsed.hostname === cleanDomain || parsed.hostname.endsWith('.' + cleanDomain)) {
          links.push(link);
        }
      } catch (e) {}
    }
  }
  return [...new Set(links)];
}

// Global State for Search Engine Rate-Limit Bypass Mode
let searchBypassUntil = null;
let searchConsecutiveFailures = 0;

function handleSearchFailure() {
  searchConsecutiveFailures++;
  if (searchConsecutiveFailures >= 3) {
    const bypassMinutes = 5;
    searchBypassUntil = new Date(Date.now() + bypassMinutes * 60000);
    console.log(`[Search Engine Crawl] 🚨 DuckDuckGo/Yahoo consistently failing/timing out. Triggering Search Bypass Mode for ${bypassMinutes} minutes.`);
  }
}

function handleSearchSuccess() {
  searchConsecutiveFailures = 0;
}

/**
 * Programmatic Yahoo and DuckDuckGo HTML Search query sequential fallback
 */
async function crawlSearchEngines(domain) {
  const queries = [
    `"${domain}" contact email`,
    `email "${domain}"`
  ];
  
  console.log(`[Search Engine Crawl] Querying search engines concurrently for: ${domain}...`);
  let foundEmails = [];
  
  try {
    const results = await Promise.all(
      queries.map(async query => {
        const bingUrl = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=10`;
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const yahooUrl = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;
        
        // Query Bing, DDG & Yahoo in parallel
        const [bingHtml, ddgHtml, yahooHtml] = await Promise.all([
          fetchWebpage(bingUrl, 8000).catch(err => {
            if (err.message.includes('Timeout')) handleSearchFailure();
            return '';
          }),
          fetchWebpage(ddgUrl, 8000).catch(err => {
            if (err.message.includes('Timeout')) handleSearchFailure();
            return '';
          }),
          fetchWebpage(yahooUrl, 8000).catch(err => {
            if (err.message.includes('Timeout')) handleSearchFailure();
            return '';
          })
        ]);
        
        const emails = [...extractEmails(bingHtml), ...extractEmails(ddgHtml), ...extractEmails(yahooHtml)];
        if (emails.length > 0) handleSearchSuccess();
        return emails;
      })
    );
    foundEmails = results.flat();
  } catch (err) {
    console.warn(`[Search Engine Crawl] Concurrent search failed for ${domain}:`, err.message);
  }
  
  return [...new Set(foundEmails)];
}

/**
 * Scans HTML for LinkedIn, Twitter/X, and GitHub links
 */
function extractSocialLinks(html) {
  if (!html) return { linkedin: [], twitter: [], github: [], instagram: [] };
  
  const linkedin = [];
  const twitter = [];
  const github = [];
  
  // LinkedIn regex
  const liRegex = /href=["']([^"']*(?:linkedin\.com\/in\/|linkedin\.com\/company\/)[^"']*)["']/gi;
  let match;
  while ((match = liRegex.exec(html)) !== null) {
    let url = match[1].trim();
    if (!url.includes('/sharing') && !url.includes('/share')) {
      linkedin.push(url);
    }
  }
  
  // Twitter/X regex
  const twRegex = /href=["']([^"']*(?:twitter\.com\/|x\.com\/)[^"']*)["']/gi;
  while ((match = twRegex.exec(html)) !== null) {
    let url = match[1].trim();
    if (!url.includes('/share') && !url.includes('/intent') && !url.includes('/widgets')) {
      twitter.push(url);
    }
  }
  
  // GitHub regex
  const ghRegex = /href=["']([^"']*(?:github\.com\/)[^"']*)["']/gi;
  while ((match = ghRegex.exec(html)) !== null) {
    let url = match[1].trim();
    if (!url.includes('/css') && !url.includes('/js') && !url.includes('/images') && !url.includes('/plugins')) {
      github.push(url);
    }
  }
  
  // Instagram regex
  const instagram = [];
  const igRegex = /href=["']([^"']*(?:instagram\.com\/)[^"']*)["']/gi;
  while ((match = igRegex.exec(html)) !== null) {
    let url = match[1].trim();
    if (!url.includes('/embed') && !url.includes('/p/') && !url.includes('/reel/') && !url.includes('/stories/')) {
      instagram.push(url);
    }
  }
  
  return {
    linkedin: [...new Set(linkedin)].slice(0, 3),
    twitter: [...new Set(twitter)].slice(0, 3),
    github: [...new Set(github)].slice(0, 3),
    instagram: [...new Set(instagram)].slice(0, 3)
  };
}

/**
 * Scans HTML for Facebook page links
 */
function extractFacebookLinks(html) {
  if (!html) return [];
  const regex = /href="([^"]*facebook\.com\/[^"]*)"/gi;
  let match;
  const fbLinks = [];
  while ((match = regex.exec(html)) !== null) {
    let url = match[1].trim();
    if (url.includes('/sharer') || url.includes('/share') || url.includes('/plugins') || url.includes('twitter.com')) continue;
    fbLinks.push(url);
  }
  return [...new Set(fbLinks)];
}

/**
 * Searches Yahoo & DDG for Facebook brand emails
 */
async function crawlFacebookEmails(domain, fbLinks) {
  console.log(`[Facebook Check] Extracting FB emails for domain concurrently: ${domain}...`);
  const handles = [];
  fbLinks.forEach(link => {
    try {
      const parsed = new URL(link);
      const pathParts = parsed.pathname.split('/').filter(Boolean);
      if (pathParts.length > 0 && pathParts[0] !== 'pages') {
        handles.push(pathParts[0]);
      } else if (pathParts.length > 1 && pathParts[0] === 'pages') {
        handles.push(pathParts[1]);
      }
    } catch (e) {}
  });

  const uniqueHandles = [...new Set(handles)];
  const queries = [];
  
  uniqueHandles.forEach(handle => {
    queries.push(`site:facebook.com/${handle} email`);
  });

  queries.push(`site:facebook.com "${domain}" email`);

  let foundEmails = [];
  const queriesToRun = queries.slice(0, 3);
  
  try {
    const results = await Promise.all(
      queriesToRun.map(async query => {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const yahooUrl = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;
        
        const [ddgHtml, yahooHtml] = await Promise.all([
          fetchWebpage(ddgUrl, 8000).catch(err => {
            if (err.message.includes('Timeout')) handleSearchFailure();
            return '';
          }),
          fetchWebpage(yahooUrl, 8000).catch(err => {
            if (err.message.includes('Timeout')) handleSearchFailure();
            return '';
          })
        ]);
        
        const emails = [...extractEmails(ddgHtml), ...extractEmails(yahooHtml)];
        if (emails.length > 0) handleSearchSuccess();
        return emails;
      })
    );
    foundEmails = results.flat();
  } catch (err) {
    console.warn(`[Facebook Check] Concurrent FB check failed for ${domain}:`, err.message);
  }

  return [...new Set(foundEmails)];
}

/**
 * Searches for emails via Instagram and LinkedIn social profiles using search engines
 */
async function crawlSocialMediaEmails(domain, socialLinksObj) {
  console.log(`[Social Media Crawl] Searching Instagram + LinkedIn for: ${domain}...`);
  let foundEmails = [];
  
  const queries = [];
  
  // Instagram profile queries
  if (socialLinksObj.instagram && socialLinksObj.instagram.length > 0) {
    socialLinksObj.instagram.forEach(url => {
      try {
        const parsed = new URL(url);
        const handle = parsed.pathname.split('/').filter(Boolean)[0];
        if (handle) {
          queries.push(`site:instagram.com/${handle} email contact`);
        }
      } catch (e) {}
    });
  }
  queries.push(`site:instagram.com "${domain}" email`);
  
  // LinkedIn company queries
  if (socialLinksObj.linkedin && socialLinksObj.linkedin.length > 0) {
    socialLinksObj.linkedin.forEach(url => {
      try {
        const parsed = new URL(url);
        const pathParts = parsed.pathname.split('/').filter(Boolean);
        if (pathParts.length >= 2) {
          queries.push(`site:linkedin.com "${pathParts[1]}" email`);
        }
      } catch (e) {}
    });
  }
  queries.push(`site:linkedin.com "${domain}" email contact`);
  
  const queriesToRun = queries.slice(0, 4);
  
  try {
    const results = await Promise.all(
      queriesToRun.map(async query => {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const yahooUrl = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;
        
        const [ddgHtml, yahooHtml] = await Promise.all([
          fetchWebpage(ddgUrl, 8000).catch(() => ''),
          fetchWebpage(yahooUrl, 8000).catch(() => '')
        ]);
        
        return [...extractEmails(ddgHtml), ...extractEmails(yahooHtml)];
      })
    );
    foundEmails = results.flat();
  } catch (err) {
    console.warn(`[Social Media Crawl] Social media search failed for ${domain}:`, err.message);
  }
  
  return [...new Set(foundEmails)];
}

/**
 * Programmatic Yahoo Search query fallback to pull contact emails from search snippet descriptions
 */
async function searchYahooFallback(domain) {
  return crawlSearchEngines(domain);
}

/**
 * Scans HTML text to discover high-intent deep pages (contact, about, privacy, terms, etc.)
 */
function discoverDeepLinks(html, cleanDomain) {
  return discoverDeepLinksByKeywords(html, cleanDomain, ['contact', 'about', 'support']);
}

/**
 * Scans HTML for employee names using capitalization patterns and blacklists
 */
function extractNamesFromHtml(html) {
  if (!html) return [];
  
  // 1. Remove script, style, head, nav, header, footer, iframe, and other meta elements to avoid false positives
  let text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' '); // Strip HTML tags
  
  // 2. Normalize spaces
  text = text.replace(/\s+/g, ' ');
  
  // 3. Find capitalized word pairs (e.g. John Doe, Sarah Connor)
  const nameRegex = /\b([A-Z][a-zA-Z]{1,14})\s+([A-Z][a-zA-Z]{1,14})\b/g;
  const foundNames = [];
  let match;
  
  // Excluded words/phrases commonly found on websites in capitalized form
  const blacklist = new Set([
    'contact', 'us', 'about', 'services', 'home', 'privacy', 'policy', 'terms', 'conditions',
    'support', 'help', 'blog', 'news', 'faq', 'faqs', 'login', 'signup', 'register',
    'facebook', 'twitter', 'linkedin', 'github', 'instagram', 'youtube', 'pinterest',
    'career', 'careers', 'jobs', 'team', 'members', 'staff', 'employees', 'working',
    'united', 'states', 'kingdom', 'company', 'corporation', 'limited', 'incorporated',
    'lorem', 'ipsum', 'dolor', 'sit', 'amet', 'consectetur', 'adipiscing', 'elit',
    'header', 'footer', 'menu', 'navigation', 'search', 'button', 'select', 'options',
    'view', 'details', 'read', 'more', 'learn', 'click', 'here', 'send', 'message',
    'email', 'phone', 'address', 'rights', 'reserved', 'copyright', 'date', 'time',
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
    'october', 'november', 'december', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
    'saturday', 'sunday', 'next', 'previous', 'first', 'last', 'page', 'site', 'website',
    'english', 'spanish', 'french', 'german', 'chinese', 'japanese', 'russian', 'arabic',
    'logo', 'image', 'photo', 'avatar', 'icon', 'link', 'url', 'href', 'title', 'meta',
    'our', 'the', 'and', 'for', 'you', 'your', 'with', 'this', 'that', 'from', 'have',
    'design', 'developed', 'developer', 'agency', 'creative', 'digital', 'business',
    'marketing', 'sales', 'product', 'project', 'manager', 'director', 'founder', 'ceo'
  ]);
  
  while ((match = nameRegex.exec(text)) !== null) {
    const first = match[1];
    const last = match[2];
    const firstLower = first.toLowerCase();
    const lastLower = last.toLowerCase();
    
    // Skip if either word is in blacklist
    if (blacklist.has(firstLower) || blacklist.has(lastLower)) continue;
    
    // Skip if words are too short or start with lowercase
    if (first.length < 2 || last.length < 2) continue;
    
    foundNames.push({ first: firstLower, last: lastLower, full: `${firstLower} ${lastLower}` });
  }
  
  // Return unique name objects (deduplicated by full name)
  const unique = [];
  const seen = new Set();
  for (const name of foundNames) {
    if (!seen.has(name.full)) {
      seen.add(name.full);
      unique.push(name);
    }
  }
  return unique.slice(0, 10); // Limit to top 10 discovered names
}

/**
 * Generates standard email format permutations based on names and domain
 */
function generateEmailPatterns(names, domain) {
  const candidates = [];
  for (const name of names) {
    const fn = name.first;
    const ln = name.last;
    const fi = fn.charAt(0);
    
    candidates.push(`${fn}@${domain}`);
    candidates.push(`${fn}.${ln}@${domain}`);
    candidates.push(`${fi}${ln}@${domain}`);
    candidates.push(`${ln}@${domain}`);
    
    // Additional common combinations
    candidates.push(`${fn}${ln}@${domain}`);
    candidates.push(`${fn}_${ln}@${domain}`);
  }
  return [...new Set(candidates)];
}

/**
 * Extract phone number from HTML - checks tel: links first, then text patterns
 */
function extractPhone(html) {
  if (!html) return '';
  // Best source: tel: href links (e.g. <a href="tel:+923001234567">)
  const telLink = html.match(/href=["']tel:([+\d][\d\s().\-]{6,18})["']/i);
  if (telLink) {
    const p = telLink[1].replace(/[^+\d]/g, '');
    if (p.length >= 7 && p.length <= 15) return p;
  }
  // Fallback: text near phone/tel/call keywords
  const textPattern = html.match(/(?:phone|telephone|tel|call us|mob|whatsapp)[^\d]{0,10}([+\d][\d\s().\-]{6,18}\d)/i);
  if (textPattern) {
    const p = textPattern[1].replace(/[^+\d]/g, '');
    if (p.length >= 7 && p.length <= 15) return p;
  }
  return '';
}

/**
 * Email Scraper:
 * 8-Step Exhaustive Discovery Pipeline
 * Step 1: Homepage Crawl (Header/Footer)
 * Step 2: Contact Pages Crawl (/contact, /contact-us, etc.)
 * Step 3: Privacy Policy Pages Crawl (/privacy, /privacy-policy, etc.)
 * Step 4: Advertising & Sponsor Pages Crawl (/advertise, /media-kit, etc.)
 * Step 5: Terms & Conditions Pages Crawl (/terms, /tos, etc.)
 * Step 6: Multi-Engine Search Fallback (Yahoo & DuckDuckGo snippets)
 * Step 7: Facebook Social checking & Search (FB links and specific handles)
 * Step 8: MX record prediction (info@domain if MX exists)
 * Returns: { success, email, phone, emailSource }
 */
async function checkDomainDNS(cleanDomain) {
  try {
    const [aRecords, mxRecords] = await Promise.all([
      dns.resolve4(cleanDomain).catch(() => []),
      dns.resolveMx(cleanDomain).catch(() => [])
    ]);
    return {
      hasA: aRecords && aRecords.length > 0,
      hasMX: mxRecords && mxRecords.length > 0
    };
  } catch (err) {
    return { hasA: false, hasMX: false };
  }
}

function compileCandidateDeepUrls(homepageHtml, cleanDomain, workingProtocol = 'https') {
  const keywords = [
    'contact', 'about', 'support', 'help', 'info',
    'privacy', 'policy', 'statement', 'legal', 'gdpr',
    'advertise', 'advertising', 'sponsor', 'sponsorship', 'media-kit', 'press',
    'terms', 'condition', 'tos', 'agreement', 'service',
    'team', 'staff', 'employees', 'people', 'careers', 'jobs', 'meet', 'management', 'leadership'
  ];
  
  const discovered = discoverDeepLinksByKeywords(homepageHtml, cleanDomain, keywords);
  
  // Extract iframe sources as well to scan them for emails!
  const iframeUrls = [];
  if (homepageHtml) {
    const iframeRegex = /<iframe[^>]*src=["']([^"']+)["']/gi;
    let match;
    while ((match = iframeRegex.exec(homepageHtml)) !== null) {
      let src = match[1].trim();
      if (src && !src.startsWith('javascript:') && !src.startsWith('#')) {
        if (src.startsWith('//')) src = `${workingProtocol}:${src}`;
        else if (src.startsWith('/')) src = `${workingProtocol}://${cleanDomain}${src}`;
        else if (!src.startsWith('http')) src = `${workingProtocol}://${cleanDomain}/${src}`;
        try {
          const parsed = new URL(src);
          // Only crawl iframes on same domain or subdomains
          if (parsed.hostname === cleanDomain || parsed.hostname.endsWith('.' + cleanDomain)) {
            iframeUrls.push(src);
          }
        } catch (e) {}
      }
    }
  }
  
  // Common preset URLs to try even if link is not on homepage
  const presets = [
    `${workingProtocol}://${cleanDomain}/contact`,
    `${workingProtocol}://${cleanDomain}/contact-us`,
    `${workingProtocol}://${cleanDomain}/pages/contact`,
    `${workingProtocol}://${cleanDomain}/pages/contact-us`,
    `${workingProtocol}://${cleanDomain}/about`,
    `${workingProtocol}://${cleanDomain}/about-us`,
    `${workingProtocol}://${cleanDomain}/team`,
    `${workingProtocol}://${cleanDomain}/meet-the-team`,
    `${workingProtocol}://${cleanDomain}/our-team`,
    `${workingProtocol}://${cleanDomain}/staff`,
    `${workingProtocol}://${cleanDomain}/careers`,
    `${workingProtocol}://${cleanDomain}/jobs`,
    `${workingProtocol}://${cleanDomain}/support`,
    `${workingProtocol}://${cleanDomain}/help`,
    `${workingProtocol}://support.${cleanDomain}`,
    `${workingProtocol}://help.${cleanDomain}`,
    `${workingProtocol}://${cleanDomain}/privacy`,
    `${workingProtocol}://${cleanDomain}/privacy-policy`,
    `${workingProtocol}://${cleanDomain}/legal`,
    `${workingProtocol}://${cleanDomain}/terms`,
    `${workingProtocol}://${cleanDomain}/terms-of-service`,
    `${workingProtocol}://${cleanDomain}/tos`
  ];
  
  return [...new Set([...discovered, ...iframeUrls, ...presets])].slice(0, 20); // Scan up to 20 candidate URLs
}

/**
 * Scans sitemap.xml for contact/about page candidates
 */
async function fetchSitemapLinks(cleanDomain, workingProtocol = 'https') {
  try {
    const sitemapXml = await fetchWebpage(`${workingProtocol}://${cleanDomain}/sitemap.xml`, 5000);
    if (sitemapXml) {
      const locRegex = /<loc>(https?:\/\/[^<]+)<\/loc>/gi;
      let match;
      const links = [];
      const keywords = ['contact', 'about', 'team', 'support', 'help', 'privacy', 'terms'];
      while ((match = locRegex.exec(sitemapXml)) !== null) {
        const url = match[1].trim();
        const lowerUrl = url.toLowerCase();
        if (keywords.some(k => lowerUrl.includes(k))) {
          links.push(url);
        }
      }
      return [...new Set(links)].slice(0, 5); // Return top 5 relevant links
    }
  } catch (e) {}
  return [];
}

/**
 * Determines the type of scrape error for non-strict website checks
 * Returns a user-friendly status like 'Needs Manual Check (Blocked 403)' or null
 */
function getScrapeErrorType(err, htmlContent = '') {
  const errMsg = (err && err.message) ? err.message.toLowerCase() : '';
  const html = htmlContent ? htmlContent.toLowerCase() : '';
  
  if (html.includes('cloudflare') || html.includes('captcha') || html.includes('ray id') || html.includes('ddos-guard') || html.includes('sucuri') || html.includes('challenge-platform')) {
    return 'Needs Manual Check (Cloudflare/CAPTCHA Block)';
  }
  if (errMsg.includes('status 403') || errMsg.includes('forbidden')) {
    return 'Needs Manual Check (Blocked 403)';
  }
  if (errMsg.includes('status 406') || errMsg.includes('not acceptable')) {
    return 'Needs Manual Check (Blocked 406)';
  }
  if (errMsg.includes('status 429') || errMsg.includes('too many')) {
    return 'Needs Manual Check (Rate Limited)';
  }
  if (errMsg.includes('status 500') || errMsg.includes('status 502') || errMsg.includes('status 503') || errMsg.includes('status 504')) {
    return 'Needs Manual Check (Server Error)';
  }
  if (errMsg.includes('timeout') || errMsg.includes('etimedout')) {
    return 'Needs Manual Check (Timeout)';
  }
  if (errMsg.includes('enotfound') || errMsg.includes('ehostunreach') || errMsg.includes('enetunreach') || errMsg.includes('econnrefused')) {
    return 'Needs Manual Check (Unreachable)';
  }
  return null;
}

/**
 * Smart confidence scoring for email verification
 * Score: Website live +20, Same domain +30, Contact page +25, MX exists +20, Role email +10, Disposable -50
 */
async function calculateConfidenceScore(email, cleanDomain, options = {}) {
  let score = 0;
  const emailDomain = email.split('@')[1].toLowerCase();
  const localPart = email.split('@')[0].toLowerCase();
  
  // 1. Website live (+20)
  if (options.websiteLive) score += 20;
  
  // 2. Same domain (+30)
  if (emailDomain === cleanDomain || emailDomain.endsWith('.' + cleanDomain)) score += 30;
  
  // 3. Contact page found (+25)
  if (options.contactPageFound) score += 25;
  
  // 4. MX record exists (+20)
  try {
    const records = await dns.resolveMx(emailDomain);
    if (records && records.length > 0) score += 20;
  } catch (e) {}
  
  // 5. Role email (+10)
  const rolePrefixes = ['info', 'contact', 'hello', 'sales', 'support', 'admin', 'marketing', 'help', 'helpdesk', 'billing', 'office', 'team', 'jobs', 'careers', 'press', 'media', 'hr', 'inquiry', 'enquiry', 'general'];
  if (rolePrefixes.includes(localPart)) score += 10;
  
  // 6. Disposable email (-50)
  const disposableDomains = [
    'mailinator.com', 'guerrillamail.com', 'tempmail.com', 'throwaway.email',
    'yopmail.com', 'sharklasers.com', 'guerrillamailblock.com', 'grr.la',
    'dispostable.com', 'getairmail.com', 'mohmal.com', 'maildrop.cc',
    'temp-mail.org', 'fakeinbox.com', 'trashmail.com', 'tempail.com',
    'burnermail.io', 'mailnesia.com', 'tempr.email', 'discard.email',
    'getnada.com', 'emailondeck.com', 'mintemail.com', 'tempinbox.com',
    'harakirimail.com', 'jetable.org', 'trashmail.net', 'mailcatch.com',
    'mytemp.email', '10minutemail.com', 'tempmailo.com', 'tempmailaddress.com'
  ];
  if (disposableDomains.includes(emailDomain)) score -= 50;
  
  let rating = 'Low Confidence';
  if (score >= 70) rating = 'High Confidence';
  else if (score >= 45) rating = 'Medium Confidence';
  
  return { score, rating };
}

/**
 * Playwright browser rendering scraper fallback (supports Javascript-rendered content and cf/captcha blocks)
 * Hard-limited to 10s total to prevent event loop blocking
 */
async function scrapeWithBrowser(url) {
  const { chromium } = require('playwright');
  let browser;
  const hardTimeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Playwright hard timeout (10s)')), 10000)
  );
  try {
    const scrapePromise = (async () => {
      browser = await chromium.launch({ 
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
      });
      const page = await browser.newPage();
      page.setDefaultNavigationTimeout(8000);
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 });
      const content = await page.content();
      return content;
    })();
    return await Promise.race([scrapePromise, hardTimeout]);
  } finally {
    if (browser) {
      try { await browser.close(); } catch(e) {}
    }
  }
}

/**
 * Email Scraper:
 * 6-Step Deep Email & Phone Discovery Pipeline with Smart Confidence Scoring
 * Returns: { success, email, phone, emailSource, score, rating, description, isVerified }
 */
async function scrapeAndVerifyDomainEmail(domain) {
  let cleanDomain = domain.replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim().toLowerCase();
  
  activeScrapers[cleanDomain] = 'DNS Check';
  try {
     console.log(`[Scraper] \u{1F680} Beginning 6-Step Deep Discovery Pipeline with Smart Scoring for: ${cleanDomain}`);

    let phone = '';
    let facebookLinks = [];
    let collectedNames = [];
    let socialLinks = { linkedin: [], twitter: [], github: [], facebook: [], instagram: [] };
    let collectedErrors = []; // Track block/timeout errors for non-strict reporting
    let websiteLive = false; // Track if any page was successfully crawled
    let workingProtocol = 'https'; // Track working protocol

    // 1. FAST DNS PRE-CHECK & DEAD DOMAIN BYPASS
    const dnsCheck = await checkDomainDNS(cleanDomain);
    if (!dnsCheck.hasA) {
      console.log(`[Scraper] [Step 1/6] \u274C Domain ${cleanDomain} has no web server (no A record).`);
      return {
        success: false,
        error: 'Domain has no active A record.'
      };
    }
    
    console.log(`[Scraper] [Step 1/6] DNS verification successful for: ${cleanDomain}`);

    // Helper to process, rank, and verify candidates with smart confidence scoring
    async function processDiscoveredEmails(emailsList, sourceUrl = '') {
      const filtered = filterEmails([...new Set(emailsList)]);
      if (filtered.length === 0) return null;

      const ranked = rankAndSortEmails(filtered, cleanDomain);
      
      // Determine if source is a contact/about/support page for scoring
      const lowerSource = sourceUrl.toLowerCase();
      const isContactPage = lowerSource.includes('contact') || lowerSource.includes('about') ||
        lowerSource.includes('support') || lowerSource.includes('help') ||
        lowerSource.includes('team') || lowerSource.includes('staff') ||
        lowerSource.includes('privacy') || lowerSource.includes('terms');
      
      // Check top 5 candidates
      for (const email of ranked.slice(0, 5)) {
        activeScrapers[cleanDomain] = 'SMTP Validation';
        const smtpRes = await verifyEmailSMTP(email);
        
        // Skip if invalid (false) to ensure definitively invalid emails do not proceed
        if (smtpRes.isValid === false) {
          console.log(`[Scraper] ❌ Candidate ${email} definitively invalid: ${smtpRes.details}.`);
          continue;
        }
        
        // Calculate smart confidence score
        const confidence = await calculateConfidenceScore(email, cleanDomain, {
          websiteLive: websiteLive,
          contactPageFound: isContactPage
        });
        
        // Only export if confidence score is >= 20
        if (confidence.score < 20) {
          console.log(`[Scraper] \u26A0\uFE0F Very low confidence email ${email} (Score: ${confidence.score}). Discarding...`);
          continue;
        }
        
        // Determine SMTP status for description
        let smtpStatus = smtpRes.details;
        if (smtpRes.details.includes('Recipient accepted')) {
          smtpStatus = 'SMTP Verified \u2705';
        }
        
        return {
          success: true,
          email,
          score: confidence.score,
          rating: `${confidence.rating} (${confidence.score}%)`,
          description: `${confidence.rating}. ${smtpStatus}.`,
          isVerified: true,
          phone,
          emailSource: sourceUrl ? 'website' : 'search',
          social: socialLinks
        };
      }
      return null;
    }

    // Helper to extract phone, FB links, social links, and employee names from crawled page html
    function updatePhoneAndFB(html) {
      if (!phone) {
        phone = extractPhone(html);
      }
      const fb = extractFacebookLinks(html);
      if (fb.length > 0) {
        facebookLinks = [...new Set([...facebookLinks, ...fb])];
        socialLinks.facebook = [...new Set([...socialLinks.facebook, ...facebookLinks])].slice(0, 5);
      }
      const social = extractSocialLinks(html);
      socialLinks.linkedin = [...new Set([...socialLinks.linkedin, ...social.linkedin])].slice(0, 5);
      socialLinks.twitter = [...new Set([...socialLinks.twitter, ...social.twitter])].slice(0, 5);
      socialLinks.github = [...new Set([...socialLinks.github, ...social.github])].slice(0, 5);
      socialLinks.instagram = [...new Set([...socialLinks.instagram, ...(social.instagram || [])])].slice(0, 5);
      
      const names = extractNamesFromHtml(html);
      if (names.length > 0) {
        collectedNames = [...collectedNames, ...names];
      }
    }

    // ==========================================
    // STEP 2: HOMEPAGE CRAWL (Header/Footer Check)
    // ==========================================
    activeScrapers[cleanDomain] = 'Homepage Crawl';
    console.log(`[Scraper] [Step 2/6] Crawling Homepage of ${cleanDomain}...`);
    let homepageHtml = '';
    try {
      try {
        homepageHtml = await fetchWebpage(`https://${cleanDomain}`, 10000);
        const errType = getScrapeErrorType(null, homepageHtml);
        if (errType) {
          collectedErrors.push(errType);
          homepageHtml = ''; // Clear it to avoid parsing block pages
        } else {
          websiteLive = true;
          workingProtocol = 'https';
        }
      } catch (e) {
        const errType = getScrapeErrorType(e);
        if (errType) collectedErrors.push(errType);
        
        try {
          homepageHtml = await fetchWebpage(`http://${cleanDomain}`, 8000);
          const errType2 = getScrapeErrorType(null, homepageHtml);
          if (errType2) {
            collectedErrors.push(errType2);
            homepageHtml = '';
          } else {
            websiteLive = true;
            workingProtocol = 'http';
          }
        } catch (e2) {
          const errType2 = getScrapeErrorType(e2);
          if (errType2) collectedErrors.push(errType2);
        }
      }
      
      if (homepageHtml) {
        updatePhoneAndFB(homepageHtml);
        const homepageEmails = extractEmails(homepageHtml);
        console.log(`[Scraper] [Step 2/6] Homepage emails extracted:`, homepageEmails);
        let res = await processDiscoveredEmails(homepageEmails, `${workingProtocol}://${cleanDomain}`);
        if (res) return res;

        // Playwright browser scrape fallback for static pages returning no email
        console.log(`[Scraper] [Step 2/6] No emails found on static homepage. Retrying with Playwright browser: ${workingProtocol}://${cleanDomain}...`);
        try {
          const browserHtml = await scrapeWithBrowser(`${workingProtocol}://${cleanDomain}`).catch(() => '');
          if (browserHtml) {
            updatePhoneAndFB(browserHtml);
            const browserEmails = extractEmails(browserHtml);
            console.log(`[Scraper] [Step 2/6] Browser homepage emails extracted:`, browserEmails);
            res = await processDiscoveredEmails(browserEmails, `${workingProtocol}://${cleanDomain}`);
            if (res) return res;
          }
        } catch (e) {
          console.warn(`[Scraper] Playwright homepage scrape failed:`, e.message);
        }
      }

      if (!homepageHtml) {
        // Both static attempts failed/blocked. Try Playwright browser fallback!
        console.log(`[Scraper] [Step 2/6] Static homepage crawls failed/blocked. Trying Playwright browser fallback for: https://${cleanDomain}...`);
        try {
          const browserHtml = await scrapeWithBrowser(`https://${cleanDomain}`).catch(() => '');
          if (browserHtml) {
            websiteLive = true;
            workingProtocol = 'https';
            homepageHtml = browserHtml; // Set homepageHtml so deep URLs can be compiled from it!
            updatePhoneAndFB(browserHtml);
            const browserEmails = extractEmails(browserHtml);
            console.log(`[Scraper] [Step 2/6] Browser fallback emails extracted:`, browserEmails);
            const res = await processDiscoveredEmails(browserEmails, `https://${cleanDomain}`);
            if (res) return res;
          }
        } catch (e) {
          console.warn(`[Scraper] Playwright browser fallback failed for https:`, e.message);
          try {
            console.log(`[Scraper] [Step 2/6] Trying Playwright browser fallback for: http://${cleanDomain}...`);
            const browserHtml = await scrapeWithBrowser(`http://${cleanDomain}`).catch(() => '');
            if (browserHtml) {
              websiteLive = true;
              workingProtocol = 'http';
              homepageHtml = browserHtml;
              updatePhoneAndFB(browserHtml);
              const browserEmails = extractEmails(browserHtml);
              console.log(`[Scraper] [Step 2/6] Browser fallback emails extracted (http):`, browserEmails);
              const res = await processDiscoveredEmails(browserEmails, `http://${cleanDomain}`);
              if (res) return res;
            }
          } catch (e2) {
            console.warn(`[Scraper] Playwright browser fallback failed for http:`, e2.message);
          }
        }
      }
    } catch (err) {
      console.log(`[Scraper] [Step 2/6] Homepage crawl failed for ${cleanDomain}: ${err.message}`);
      const errType = getScrapeErrorType(err);
      if (errType) collectedErrors.push(errType);
    }

    // ==========================================
    // STEP 3: CONCURRENT DEEP PAGES CRAWL
    // ==========================================
    activeScrapers[cleanDomain] = 'Deep crawling';
    console.log(`[Scraper] [Step 3/6] Crawling deep pages concurrently for ${cleanDomain}...`);
    let deepUrls = compileCandidateDeepUrls(homepageHtml, cleanDomain, workingProtocol);
    
    // Try fetching sitemap.xml in parallel to find any other relevant links
    try {
      const sitemapLinks = await fetchSitemapLinks(cleanDomain, workingProtocol);
      if (sitemapLinks.length > 0) {
        console.log(`[Scraper] [Step 3/6] Discovered sitemap links:`, sitemapLinks);
        deepUrls = [...new Set([...deepUrls, ...sitemapLinks])];
      }
    } catch (e) {}

    try {
      const deepResults = await Promise.all(
        deepUrls.map(async url => {
          try {
            const html = await fetchWebpage(url, 8000);
            const errType = getScrapeErrorType(null, html);
            if (errType) {
              collectedErrors.push(errType);
              return null;
            }
            websiteLive = true;
            updatePhoneAndFB(html);
            const emails = extractEmails(html);
            if (emails.length > 0) {
              const res = await processDiscoveredEmails(emails, url);
              if (res) return res;
            }
          } catch (e) {
            const errType = getScrapeErrorType(e);
            if (errType) collectedErrors.push(errType);
          }
          return null;
        })
      );
      const res = deepResults.find(r => r !== null);
      if (res) return res;

      // Playwright browser crawl fallback for top 3 contact/about deep pages if static fails
      const topDeepUrls = deepUrls.filter(url => {
        const lower = url.toLowerCase();
        return lower.includes('contact') || lower.includes('about') || lower.includes('support') || lower.includes('help');
      }).slice(0, 3);

      if (topDeepUrls.length > 0) {
        console.log(`[Scraper] [Step 3/6] No emails found on static deep pages. Trying Playwright browser for top deep pages:`, topDeepUrls);
        for (const url of topDeepUrls) {
          try {
            const browserHtml = await scrapeWithBrowser(url).catch(() => '');
            if (browserHtml) {
              updatePhoneAndFB(browserHtml);
              const browserEmails = extractEmails(browserHtml);
              console.log(`[Scraper] [Step 3/6] Browser deep page emails:`, browserEmails);
              const res = await processDiscoveredEmails(browserEmails, url);
              if (res) return res;
            }
          } catch (e) {
            console.warn(`[Scraper] Playwright deep page scrape failed for ${url}:`, e.message);
          }
        }
      }
    } catch (e) {
      console.warn(`[Scraper] Deep pages concurrent crawl error:`, e.message);
    }

    // ==========================================
    // STEP 4: MULTI-ENGINE SEARCH FALLBACK
    // ==========================================
    if (searchBypassUntil && Date.now() < searchBypassUntil) {
      const remainingSec = Math.round((searchBypassUntil - Date.now()) / 1000);
      console.log(`[Scraper] [Step 4/6] Search Engine Fallback BYPASSED (Active bypass remaining: ${remainingSec}s).`);
    } else {
      if (searchBypassUntil) {
        console.log(`[Scraper] Search Engine Bypass Mode expired. Retrying search engine crawling...`);
        searchBypassUntil = null;
        searchConsecutiveFailures = 0;
      }
      
      activeScrapers[cleanDomain] = 'Search engine fallback';
      console.log(`[Scraper] [Step 4/6] Running Multi-Engine Search Fallback for ${cleanDomain}...`);
      try {
        const searchEmails = await crawlSearchEngines(cleanDomain);
        console.log(`[Scraper] [Step 4/6] Search engine emails extracted:`, searchEmails);
        const res = await processDiscoveredEmails(searchEmails, '');
        if (res) {
          handleSearchSuccess();
          return res;
        }
      } catch (e) {
        console.log(`[Scraper] [Step 4/6] Search fallback failed: ${e.message}`);
      }
    }

    // ==========================================
    // STEP 5: SOCIAL MEDIA CRAWL (Facebook + Instagram + LinkedIn)
    // ==========================================
    if (searchBypassUntil && Date.now() < searchBypassUntil) {
      console.log(`[Scraper] [Step 5/6] Social Media checks BYPASSED.`);
    } else {
      activeScrapers[cleanDomain] = 'Social Media check';
      console.log(`[Scraper] [Step 5/6] Running Social Media checks (Facebook + Instagram + LinkedIn) for ${cleanDomain}...`);
      try {
        const [fbEmails, socialEmails] = await Promise.all([
          crawlFacebookEmails(cleanDomain, facebookLinks).catch(() => []),
          crawlSocialMediaEmails(cleanDomain, socialLinks).catch(() => [])
        ]);
        
        const combinedSocialEmails = [...new Set([...fbEmails, ...socialEmails])];
        console.log(`[Scraper] [Step 5/6] Social media emails extracted:`, combinedSocialEmails);
        const res = await processDiscoveredEmails(combinedSocialEmails, '');
        if (res) {
          handleSearchSuccess();
          return res;
        }
      } catch (e) {
        console.log(`[Scraper] [Step 5/6] Social media checks failed: ${e.message}`);
      }
    }

    // ==========================================
    // STEP 6: PATTERN GUESSING & SMTP VERIFICATION FALLBACK
    // ==========================================
    activeScrapers[cleanDomain] = 'Pattern guessing fallback';
    console.log(`[Scraper] [Step 6/6] Running MX-based email pattern guessing fallback for: ${cleanDomain}...`);
    try {
      const mxRecords = await dns.resolveMx(cleanDomain).catch(() => []);
      if (mxRecords && mxRecords.length > 0) {
        const commonPrefixes = ['info', 'contact', 'hello', 'admin', 'support', 'sales'];
        let candidateGuesses = commonPrefixes.map(p => `${p}@${cleanDomain}`);
        
        if (collectedNames && collectedNames.length > 0) {
          const namePermutations = generateEmailPatterns(collectedNames, cleanDomain);
          candidateGuesses = [...candidateGuesses, ...namePermutations];
        }
        
        candidateGuesses = [...new Set(candidateGuesses)].slice(0, 10); // Max 10 guesses to prevent event loop overload
        console.log(`[Scraper] [Step 6/6] Generated ${candidateGuesses.length} candidate guesses. Verifying via SMTP...`);
        
        for (const guessEmail of candidateGuesses) {
          const smtpRes = await verifyEmailSMTP(guessEmail);
          
          // For guessed/predicted emails, we ONLY accept them if SMTP verification is definitively successful (accepted/250)
          const isDefinitiveSuccess = smtpRes.isValid === true && 
            (smtpRes.details.toLowerCase().includes('accepted') || smtpRes.details.toLowerCase().includes('250'));
            
          if (isDefinitiveSuccess) {
            console.log(`[Scraper] 🎉 Guess verification SUCCESS! Valid email found: ${guessEmail}`);
            const confidence = await calculateConfidenceScore(guessEmail, cleanDomain, {
              websiteLive: websiteLive,
              contactPageFound: false
            });
            return {
              success: true,
              email: guessEmail,
              score: confidence.score,
              rating: `${confidence.rating} (${confidence.score}%)`,
              description: `${confidence.rating}. SMTP Verified Guess ✅.`,
              isVerified: true,
              phone,
              emailSource: 'prediction',
              social: socialLinks
            };
          }
        }
      }
    } catch (e) {
      console.warn(`[Scraper] [Step 6/6] Pattern guessing fallback error:`, e.message);
    }

    // ==========================================
    // FINAL STEP: RESOLUTION
    // ==========================================
    if (!websiteLive && collectedErrors.length > 0) {
      const uniqueErrors = [...new Set(collectedErrors)];
      const errStatus = uniqueErrors.join(', ');
      console.log(`[Scraper] ⚠️ Scrape blocked/failed for ${cleanDomain}: ${errStatus}. Returning Needs Manual Check.`);
      return {
        success: false,
        error: errStatus
      };
    }

    console.log(`[Scraper] ❌ No email discovered for ${cleanDomain}.`);
    return {
      success: false,
      error: 'No email found.'
    };
  } finally {
    delete activeScrapers[cleanDomain];
  }
}

/**
 * Helper to generate random delay between min and max (in milliseconds)
 */
function getRandomDelay(minSeconds, maxSeconds) {
  const min = parseInt(minSeconds) || 15;
  const max = parseInt(maxSeconds) || 45;
  const delaySec = Math.floor(Math.random() * (max - min + 1)) + min;
  return delaySec * 1000;
}

/**
 * Create a nodemailer SMTP transporter for a sender
 */
function createTransporter(sender) {
  return nodemailer.createTransport({
    host: sender.host,
    port: sender.port,
    secure: sender.secure === 1, // true for 465, false for other ports
    auth: {
      user: sender.username,
      pass: sender.password
    },
    tls: {
      // Do not fail on invalid certificates
      rejectUnauthorized: false
    },
    connectionTimeout: 10000, // 10 seconds connection timeout
    greetingTimeout: 10000,   // 10 seconds greeting timeout
    socketTimeout: 20000,     // 20 seconds socket activity timeout
    lookup: customLookup
  });
}

/**
 * Test SMTP connection
 */
async function testSMTPConnection(sender) {
  const transporter = createTransporter(sender);
  try {
    await transporter.verify();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Process a single email sending step for a campaign
 */
async function processCampaignStep(campaignId) {
  const db = await getDb();

  try {
    // 1. Fetch Campaign Details
    const campaign = await db.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
    if (!campaign || campaign.status !== 'active') {
      delete campaignTimers[campaignId];
      return;
    }

    // 2. Fetch all Senders configured for this campaign (or the assigned sender for autopilot)
    let senders;
    if (campaign.assigned_sender_id) {
      senders = await db.all(`
        SELECT * FROM senders 
        WHERE id = ? AND status = 'active'
      `, [campaign.assigned_sender_id]);
    } else {
      senders = await db.all(`
        SELECT s.* FROM senders s
        JOIN campaign_senders cs ON s.id = cs.sender_id
        WHERE cs.campaign_id = ? AND s.status = 'active'
      `, [campaignId]);
    }

    if (senders.length === 0) {
      console.log(`Campaign ${campaignId} has no active senders. Pausing.`);
      await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [campaignId]);
      delete campaignTimers[campaignId];
      return;
    }

    // 3. Filter senders that haven't hit their limits or daily quotas, and aren't locked in 24h cooldown
    const eligibleSenders = [];
    for (const sender of senders) {
      // A. Enforce daily lockout - sender already ran today (cleared at midnight reset)
      if (sender.last_campaign_completed_at) {
        console.log(`[Scheduler] Sender ${sender.email} already completed a campaign today. Locked until next daily cycle.`);
        continue; // Skip this locked sender!
      }

      // Check daily limits and reset counter dynamically using canSenderSendMore
      const allowed = await canSenderSendMore(sender.id, db);
      if (!allowed) {
        continue;
      }

      // Count how many emails this sender has already sent in this campaign
      const sentStats = await db.get(`
        SELECT COUNT(*) as count FROM recipients 
        WHERE campaign_id = ? AND sender_used_id = ? AND status = 'sent'
      `, [campaignId, sender.id]);

      if (sentStats.count < sender.limit_per_campaign) {
        // Store current count so we can use it to choose the sender with the lowest load
        sender.campaignSentCount = sentStats.count;
        eligibleSenders.push(sender);
      }
    }

    if (eligibleSenders.length === 0) {
      // A. Check if all senders are skipped due to daily limit caps
      let allCapped = true;
      for (const sender of senders) {
        const allowed = await canSenderSendMore(sender.id, db);
        if (allowed) {
          allCapped = false;
          break;
        }
      }

      if (allCapped) {
        console.log(`[Scheduler] Senders for Campaign ${campaignId} reached their daily limits. Pausing campaign and starting break.`);
        await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [campaignId]);
        
        const nowISO = new Date().toISOString();
        for (const sender of senders) {
          await db.run("UPDATE senders SET last_campaign_completed_at = ? WHERE id = ?", [nowISO, sender.id]);
          console.log(`[Scheduler] SMTP Sender ID ${sender.id} reached daily cap. Locked for 24 hours.`);
        }
        delete campaignTimers[campaignId];
        return;
      }

      // B. Check if all senders are locked in cooldown
      const allInCooldown = senders.every(sender => {
        return !!sender.last_campaign_completed_at;
      });

      if (allInCooldown) {
        console.log(`[Scheduler] All senders for Campaign ${campaignId} are in 24h cooldown. Pausing campaign.`);
        await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [campaignId]);
        delete campaignTimers[campaignId];
        return;
      }

      // Otherwise, the senders reached their campaign-specific limit (limit_per_campaign), which is a permanent cap for this campaign
      console.log(`Campaign ${campaignId} senders reached their campaign limits. Pausing campaign.`);
      await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [campaignId]);
      
      // Stamp the sender(s) last completed campaign time to trigger the 24-hour lockout!
      const campaignSenders = await db.all("SELECT sender_id FROM campaign_senders WHERE campaign_id = ?", [campaignId]);
      const nowISO = new Date().toISOString();
      for (const cs of campaignSenders) {
        await db.run("UPDATE senders SET last_campaign_completed_at = ? WHERE id = ?", [nowISO, cs.sender_id]);
        console.log(`[Scheduler] SMTP Sender ID ${cs.sender_id} has completed Campaign ID ${campaignId}. Locked for 24 hours.`);
      }

      delete campaignTimers[campaignId];
      return;
    }

    // Sort eligible senders by their current campaign send count (ascending) to implement elegant load-balancing rotation
    eligibleSenders.sort((a, b) => a.campaignSentCount - b.campaignSentCount);
    const selectedSender = eligibleSenders[0];

    // 4. Fetch the next pending recipient
    const recipient = await db.get(`
      SELECT * FROM recipients 
      WHERE campaign_id = ? AND status = 'pending' 
      ORDER BY id ASC LIMIT 1
    `, [campaignId]);

    if (!recipient) {
      console.log(`Campaign ${campaignId} has no more pending recipients. Completing campaign.`);
      await db.run("UPDATE campaigns SET status = 'completed' WHERE id = ?", [campaignId]);

      // Stamp the sender(s) last completed campaign time to trigger the 24-hour lockout!
      const campaignSenders = await db.all("SELECT sender_id FROM campaign_senders WHERE campaign_id = ?", [campaignId]);
      const nowISO = new Date().toISOString();
      for (const cs of campaignSenders) {
        await db.run("UPDATE senders SET last_campaign_completed_at = ? WHERE id = ?", [nowISO, cs.sender_id]);
        console.log(`[Scheduler] SMTP Sender ID ${cs.sender_id} has completed Campaign ID ${campaignId}. Locked for 24 hours.`);
      }

      delete campaignTimers[campaignId];
      return;
    }

    // Exclusion Check: Skip if recipient has unsubscribed
    const isUnsubscribed = await db.get("SELECT id FROM unsubscribed_recipients WHERE email = ?", [recipient.email.trim()]);
    if (isUnsubscribed) {
      console.log(`[Campaign ${campaign.name}] ⛔ SKIPPED: ${recipient.email} has unsubscribed.`);
      await db.run(`
        UPDATE recipients 
        SET status = 'unsubscribed', error_message = ?, sent_at = ?
        WHERE id = ?
      `, ['Recipient has unsubscribed', new Date().toISOString(), recipient.id]);
      
      const delay = 2000; // Quick skip delay
      campaignTimers[campaignId] = setTimeout(() => {
        processCampaignStep(campaignId);
      }, delay);
      return;
    }

    // Exclusion Check: Skip if email was already sent to in any campaign
    const alreadySent = await isEmailAlreadySent(recipient.email, db);
    if (alreadySent) {
      console.log(`[Campaign ${campaign.name}] ⛔ SKIPPED: ${recipient.email} has already received an email in another campaign.`);
      await db.run(`
        UPDATE recipients 
        SET status = 'skipped', error_message = ?, sent_at = ?
        WHERE id = ?
      `, ['Email already sent in another campaign', new Date().toISOString(), recipient.id]);
      
      const delay = 2000; // Quick skip delay
      campaignTimers[campaignId] = setTimeout(() => {
        processCampaignStep(campaignId);
      }, delay);
      return;
    }

    // Scrape & Verify Domain Email if recipient is imported as a domain (does not contain '@')
    let targetEmail = recipient.email.trim();
    if (!targetEmail.includes('@')) {
      console.log(`[Scraper] Recipient entry is a domain: ${targetEmail}. Starting crawl & verify flow...`);
      const scrapResult = await scrapeAndVerifyDomainEmail(targetEmail);
      
      if (scrapResult.success) {
        targetEmail = scrapResult.email;
        console.log(`[Scraper] Success! Domain ${recipient.email} resolved to verified email: ${targetEmail}`);
        // Save the found email in database permanently
        await db.run('UPDATE recipients SET email = ? WHERE id = ?', [targetEmail, recipient.id]);
        recipient.email = targetEmail;
      } else {
        console.log(`[Scraper] Failed for domain ${targetEmail}: ${scrapResult.error}`);
        // Mark recipient as failed and store crawler error reason
        await db.run(`
          UPDATE recipients 
          SET status = 'failed', error_message = ?, sent_at = ?
          WHERE id = ?
        `, [scrapResult.error, new Date().toISOString(), recipient.id]);
        
        // Schedule next campaign step immediately after delay
        const delay = getRandomDelay(campaign.delay_min, campaign.delay_max);
        console.log(`[Campaign ${campaign.name}] Scraper failed. Next check in ${(delay / 1000).toFixed(1)} seconds...`);
        campaignTimers[campaignId] = setTimeout(() => {
          processCampaignStep(campaignId);
        }, delay);
        return;
      }
    }

    // ============================================================
    // PRE-SEND VALIDATION GATE: Block bad emails before sending
    // ============================================================
    const recipientLocal = recipient.email.split('@')[0].toLowerCase();
    const recipientDomain = recipient.email.split('@')[1];

    // A. Block support/ticket/noreply prefixes that generate auto-reply tickets and bounce-backs
    const blockedPrefixes = [
      'support', 'help', 'helpdesk', 'ticket', 'tickets', 'billing',
      'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply',
      'mailer-daemon', 'postmaster', 'hostmaster', 'webmaster',
      'abuse', 'spam', 'unsubscribe', 'newsletter', 'notifications',
      'alerts', 'automated', 'auto', 'system', 'daemon', 'root',
      'bounce', 'bounces', 'feedback', 'fbl'
    ];

    if (blockedPrefixes.includes(recipientLocal)) {
      console.log(`[Campaign ${campaign.name}] ⛔ BLOCKED: ${recipient.email} (${recipientLocal}@ prefix creates auto-replies/tickets). Skipping...`);
      await db.run(`
        UPDATE recipients 
        SET status = 'skipped', error_message = ?, sent_at = ?
        WHERE id = ?
      `, [`Blocked prefix: ${recipientLocal}@ generates auto-replies`, new Date().toISOString(), recipient.id]);
      
      const delay = 2000; // Quick skip
      campaignTimers[campaignId] = setTimeout(() => {
        processCampaignStep(campaignId);
      }, delay);
      return;
    }

    // B. Pre-send SMTP RCPT TO verification - check if mailbox actually exists before sending
    if (recipientDomain) {
      try {
        const preSendCheck = await verifyEmailSMTP(recipient.email);
        
        if (!preSendCheck.isValid && preSendCheck.details.includes('Recipient rejected')) {
          // 550 rejection = mailbox doesn't exist = WILL bounce = skip!
          console.log(`[Campaign ${campaign.name}] ⛔ PRE-SEND REJECTED: ${recipient.email} (${preSendCheck.details}). Skipping to prevent bounce...`);
          await db.run(`
            UPDATE recipients 
            SET status = 'skipped', error_message = ?, sent_at = ?
            WHERE id = ?
          `, [`Pre-send SMTP rejected: ${preSendCheck.details}`, new Date().toISOString(), recipient.id]);
          
          const delay = 2000;
          campaignTimers[campaignId] = setTimeout(() => {
            processCampaignStep(campaignId);
          }, delay);
          return;
        }

        if (!preSendCheck.isValid && preSendCheck.details.includes('No MX records')) {
          console.log(`[Campaign ${campaign.name}] ⛔ PRE-SEND NO MX: ${recipient.email}. Domain has no mail server. Skipping...`);
          await db.run(`
            UPDATE recipients 
            SET status = 'skipped', error_message = ?, sent_at = ?
            WHERE id = ?
          `, [`No MX records for domain`, new Date().toISOString(), recipient.id]);
          
          const delay = 2000;
          campaignTimers[campaignId] = setTimeout(() => {
            processCampaignStep(campaignId);
          }, delay);
          return;
        }

        console.log(`[Campaign ${campaign.name}] ✅ Pre-send check passed for ${recipient.email} (${preSendCheck.details})`);
      } catch (preCheckErr) {
        // If pre-send check itself fails (network/timeout), proceed anyway
        console.log(`[Campaign ${campaign.name}] ⚠️ Pre-send check error for ${recipient.email}: ${preCheckErr.message}. Proceeding with send...`);
      }
    }

    // 5. Fetch all templates configured for this campaign
    const templates = await db.all(`
      SELECT t.* FROM templates t
      JOIN campaign_templates ct ON t.id = ct.template_id
      WHERE ct.campaign_id = ?
    `, [campaignId]);

    if (templates.length === 0) {
      console.log(`Campaign ${campaignId} has no templates. Pausing.`);
      await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [campaignId]);
      delete campaignTimers[campaignId];
      return;
    }

    // Deterministic template rotation using recipient's ID index
    // Fetch how many total recipients have been processed so far to rotate
    const processedStats = await db.get(`
      SELECT COUNT(*) as count FROM recipients 
      WHERE campaign_id = ? AND status != 'pending' AND id < ?
    `, [campaignId, recipient.id]);
    
    const templateIndex = processedStats.count % templates.length;
    const selectedTemplate = templates[templateIndex];

    console.log(`[Campaign ${campaign.name}] Sending to ${recipient.email} using Sender: ${selectedSender.email} and Template: "${selectedTemplate.name}"`);

    // 6. Send the Email using Nodemailer
    const transporter = createTransporter(selectedSender);
    
    // Replace placeholder parameters if any in template (e.g., {{email}})
    let emailSubject = selectedTemplate.subject;
    let emailBody = selectedTemplate.body;
    
    emailSubject = emailSubject.replace(/{{email}}/g, recipient.email);
    emailBody = emailBody.replace(/{{email}}/g, recipient.email);

    // Support dynamic sender details placeholders
    const senderName = selectedSender.name || '';
    const senderEmail = selectedSender.email || '';
    emailSubject = emailSubject
      .replace(/{{sender_name}}/gi, senderName)
      .replace(/{{sender_email}}/gi, senderEmail);
    emailBody = emailBody
      .replace(/{{sender_name}}/gi, senderName)
      .replace(/{{sender_email}}/gi, senderEmail);

    // Support dynamic metadata placeholder replacement (Google Sheets / CSV imports)
    if (recipient.metadata) {
      try {
        const meta = JSON.parse(recipient.metadata);
        for (const key in meta) {
          const value = meta[key];
          // Replace {{key}} case-insensitively
          const regex = new RegExp(`{{${key}}}`, 'gi');
          emailSubject = emailSubject.replace(regex, value || '');
          emailBody = emailBody.replace(regex, value || '');
        }
      } catch (e) {
        console.error(`[Campaign ${campaign.name}] Failed to parse metadata JSON for ${recipient.email}:`, e);
      }
    }

    // Apply Spintax recursive parsing to randomize subject and body text
    emailSubject = parseSpintax(emailSubject);
    emailBody = parseSpintax(emailBody);

    // Automatically convert plain-text newlines (\n) to HTML line breaks (<br>) if template is not already HTML
    let formattedBody = emailBody;
    if (!/<[a-z][\s\S]*>/i.test(emailBody)) {
      formattedBody = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 25px; color: #334155; line-height: 1.6; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
  <div style="font-size: 15px; color: #334155;">
    ${emailBody.replace(/\r?\n/g, '<br>')}
  </div>
</div>
      `.trim();
    }

    // Build the compliancy List-Unsubscribe variables
    const appPort = process.env.PORT || 3000;
    const unsubscribeUrl = `http://localhost:${appPort}/api/unsubscribe?email=${encodeURIComponent(recipient.email)}&campaign_id=${campaignId}`;
    
    // Append standard unsubscribe footer to HTML body
    formattedBody += `<br><br><span style="font-size:11px;color:#999;font-family:sans-serif;display:block;border-top:1px solid #eee;padding-top:10px;margin-top:20px;">If you no longer wish to receive these emails, you can <a href="${unsubscribeUrl}" target="_blank" style="color:#1a73e8;text-decoration:underline;">unsubscribe here</a>.</span>`;

    // Compute compliant Message-ID
    const senderDomain = selectedSender.email.split('@')[1] || 'localhost';
    const cleanMsgId = `<${Date.now()}-${Math.random().toString(36).substr(2, 9)}@${senderDomain}>`;

    const mailOptions = {
      from: `"${selectedSender.name}" <${selectedSender.email}>`,
      to: recipient.email,
      subject: emailSubject,
      html: formattedBody,
      headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'Message-ID': cleanMsgId
      }
    };

    let sendStatus = 'sent';
    let errorMessage = null;

    try {
      await transporter.sendMail(mailOptions);
      console.log(`[Campaign ${campaign.name}] Email sent successfully to ${recipient.email}`);
      
      // Update Sender totals & daily warmup counters
      await db.run(`
        UPDATE senders 
        SET sent_count_total = sent_count_total + 1, 
            sent_today_count = COALESCE(sent_today_count, 0) + 1 
        WHERE id = ?
      `, [selectedSender.id]);
    } catch (sendError) {
      console.error(`[Campaign ${campaign.name}] Send error for ${recipient.email}:`, sendError.message);
      sendStatus = 'failed';
      errorMessage = sendError.message;

      const lowerErr = sendError.message.toLowerCase();
      // A. Check if the error indicates a daily limit exceeded
      const isDailyLimitExceeded = 
        lowerErr.includes('limit exceeded') ||
        lowerErr.includes('daily limit') ||
        lowerErr.includes('sending limit') ||
        lowerErr.includes('daily user sending limit') ||
        lowerErr.includes('550-5.4.5') ||
        lowerErr.includes('550 5.4.5');
      
      if (isDailyLimitExceeded) {
        console.warn(`[Campaign ${campaign.name}] ⚠️ Daily sending limit reached for sender ${selectedSender.email}. Locking account for 24h.`);
        const nowISO = new Date().toISOString();
        await db.run(`
          UPDATE senders 
          SET sent_today_count = COALESCE(daily_limit, 200),
              last_campaign_completed_at = ?
          WHERE id = ?
        `, [nowISO, selectedSender.id]);
      }

      // B. Check if the error indicates bad credentials/authentication failure
      const isAuthError = 
        lowerErr.includes('authentication failed') ||
        lowerErr.includes('invalid login') ||
        lowerErr.includes('535 authentication failed') ||
        lowerErr.includes('credentials') ||
        lowerErr.includes('username and password not accepted');

      if (isAuthError) {
        console.warn(`[Campaign ${campaign.name}] ❌ Authentication failed for sender ${selectedSender.email}. Pausing sender account.`);
        await db.run(`
          UPDATE senders 
          SET status = 'paused'
          WHERE id = ?
        `, [selectedSender.id]);
      }
    }

    // 7. Update recipient status in the DB
    await db.run(`
      UPDATE recipients 
      SET status = ?, error_message = ?, sender_used_id = ?, template_used_id = ?, sent_at = ?, message_id = ?
      WHERE id = ?
    `, [
      sendStatus, 
      errorMessage, 
      selectedSender.id, 
      selectedTemplate.id, 
      new Date().toISOString(), 
      sendStatus === 'sent' ? cleanMsgId : null,
      recipient.id
    ]);

    // Parse domain and sync outreach status back to Google Sheets in real-time
    let domainName = recipient.email;
    if (recipient.email.includes('@')) {
      domainName = recipient.email.split('@')[1];
    }
    if (recipient.metadata) {
      try {
        const meta = JSON.parse(recipient.metadata);
        const metaDomain = meta.domain || meta.website || meta.site || meta.link;
        if (metaDomain) domainName = metaDomain;
      } catch (e) {}
    }
    await triggerGoogleSheetWebhook(db, {
      action: 'email_sent',
      domain: domainName,
      email: recipient.email,
      status: sendStatus
    }, selectedSender.user_id);

    // 8. Schedule the next step for this campaign with randomized delay
    const delay = getRandomDelay(campaign.delay_min, campaign.delay_max);
    console.log(`[Campaign ${campaign.name}] Next mail in ${(delay / 1000).toFixed(1)} seconds...`);
    
    campaignTimers[campaignId] = setTimeout(() => {
      processCampaignStep(campaignId);
    }, delay);

  } catch (error) {
    console.error(`Error in processCampaignStep for campaign ${campaignId}:`, error);
    // On unexpected error, schedule retry in 10 seconds
    campaignTimers[campaignId] = setTimeout(() => {
      processCampaignStep(campaignId);
    }, 10000);
  }
}

/**
 * Start campaign background worker loop
 */
async function startWorker() {
  if (isWorkerRunning) return;
  isWorkerRunning = true;
  console.log('Background Email Campaign Worker started.');

  // Reset orphaned processing scraper queue items back to pending on startup
  try {
    const db = await getDb();
    await db.run("UPDATE domain_scrape_queue SET status = 'pending' WHERE status = 'processing'");
    console.log('[Worker Startup] Successfully reset stuck/orphaned scraper queue items back to pending.');
  } catch (err) {
    console.error('[Worker Startup] Failed to reset processing queue:', err.message);
  }

  // Run initial scheduler check
  checkActiveCampaigns();
  
  // Every 5 seconds, poll database for new active or scheduled campaigns
  setInterval(checkActiveCampaigns, 5000);

  // Every 5 seconds, check autopilot queue and scheduler
  setInterval(checkAutopilotLoops, 5000);
}

let lastWarmupResetDateStr = '';

/**
 * Helper to verify if we are within the allowed daily sending window (start_time to start_time + 8h)
 */
function isWithinSendingWindow(settings) {
  if (!settings || !settings.daily_start_time) return false;
  
  const [startHour, startMin] = settings.daily_start_time.split(':').map(Number);
  if (isNaN(startHour) || isNaN(startMin)) return false;
  
  const now = new Date();
  const currentHour = now.getHours();
  const currentMin = now.getMinutes();
  
  const nowMins = currentHour * 60 + currentMin;
  const startMins = startHour * 60 + startMin;
  const endMins = startMins + 8 * 60; // 8 hours active window
  
  // Handle wrapping around midnight
  if (endMins > 24 * 60) {
    const endMinsWrapped = endMins - 24 * 60;
    return nowMins >= startMins || nowMins < endMinsWrapped;
  }
  
  return nowMins >= startMins && nowMins < endMins;
}

/**
 * Helper to verify if we are within the staggered daily sending window for a specific sender index
 */
function isWithinSenderWindow(settings, senderIndex) {
  if (!settings || !settings.daily_start_time) return false;
  
  const [startHour, startMin] = settings.daily_start_time.split(':').map(Number);
  if (isNaN(startHour) || isNaN(startMin)) return false;
  
  // Stagger each sender by 1 hour (e.g. Sender index 0 at start time, Sender index 1 at start time + 1h, etc.)
  const targetHour = (startHour + senderIndex) % 24;
  
  const now = new Date();
  const currentHour = now.getHours();
  const currentMin = now.getMinutes();
  
  const nowMins = currentHour * 60 + currentMin;
  const startMins = targetHour * 60 + startMin;
  const endMins = startMins + 8 * 60; // 8 hours active window for this sender
  
  // Handle wrapping around midnight
  if (endMins > 24 * 60) {
    const endMinsWrapped = endMins - 24 * 60;
    return nowMins >= startMins || nowMins < endMinsWrapped;
  }
  
  return nowMins >= startMins && nowMins < endMins;
}

/**
 * Poll database for active campaigns and schedule/trigger jobs
 */
async function checkActiveCampaigns() {
  const db = await getDb();
  try {
    const todayStr = new Date().toDateString();
    if (lastWarmupResetDateStr !== todayStr) {
      lastWarmupResetDateStr = todayStr;
      await resetDailyLimitsAndWarmups(db, todayStr);
    }

    // Trigger P2P Warmup cycle every 30 minutes (for 15-20 daily warmup target)
    const now = Date.now();
    if (now - lastP2PWarmupTime > 30 * 60 * 1000) {
      lastP2PWarmupTime = now;
      processP2PWarmup(db).catch(err => console.error('[Warmup Engine] P2P trigger failed:', err));
    }

    const nowISO = new Date().toISOString();

    // A. Check for scheduled campaigns that need to be activated (scheduled_at or daily scheduled_time)
    const scheduled = await db.all(`
      SELECT id, user_id, scheduled_at, scheduled_time FROM campaigns 
      WHERE status = 'scheduled'
    `);

    const nowTime = new Date();
    const hours = String(nowTime.getHours()).padStart(2, '0');
    const minutes = String(nowTime.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${hours}:${minutes}`;

    for (const campaign of scheduled) {
      let shouldActivate = false;
      if (campaign.scheduled_at && campaign.scheduled_at <= nowISO) {
        shouldActivate = true;
      } else if (campaign.scheduled_time && campaign.scheduled_time === currentTimeStr) {
        shouldActivate = true;
      }

      if (shouldActivate) {
        const userSettings = await db.get("SELECT * FROM autopilot_settings WHERE user_id = ?", [campaign.user_id]);
        if (!userSettings || isWithinSendingWindow(userSettings)) {
          console.log(`Activating scheduled campaign ID: ${campaign.id} for User ${campaign.user_id}`);
          await db.run("UPDATE campaigns SET status = 'active' WHERE id = ?", [campaign.id]);
        }
      }
    }

    // B. Fetch all active campaigns
    const allActive = await db.all("SELECT id, user_id, is_autopilot, assigned_sender_id FROM campaigns WHERE status = 'active' ORDER BY id ASC");
    
    const manualActiveCampaignIds = [];
    const autopilotCampaignsByUser = {};
    for (const c of allActive) {
      if (c.is_autopilot === 1) {
        if (!autopilotCampaignsByUser[c.user_id]) {
          autopilotCampaignsByUser[c.user_id] = [];
        }
        autopilotCampaignsByUser[c.user_id].push(c);
      } else {
        manualActiveCampaignIds.push(c.id);
      }
    }

    const finalActiveCampaignIds = [...manualActiveCampaignIds];

    for (const uId in autopilotCampaignsByUser) {
      const userCamps = autopilotCampaignsByUser[uId];
      const userSettings = await db.get("SELECT * FROM autopilot_settings WHERE user_id = ?", [uId]);
      
      const autopilotActive = userSettings && userSettings.active === 1;
      const activeSenders = await db.all("SELECT id FROM senders WHERE status = 'active' AND user_id = ? ORDER BY id ASC", [uId]);
      
      // Enforce global concurrency limit for autopilot campaigns of this user
      const maxConcurrency = userSettings ? (userSettings.max_concurrent_senders || 1) : 1;
      
      // Group user's active autopilot campaigns by assigned_sender_id
      const campaignsBySender = {};
      const uniqueSenderActiveCamps = [];
      
      for (const c of userCamps) {
        if (!campaignsBySender[c.assigned_sender_id]) {
          campaignsBySender[c.assigned_sender_id] = [];
          uniqueSenderActiveCamps.push(c);
        }
        campaignsBySender[c.assigned_sender_id].push(c);
      }
      
      // Enforce sequential campaigns per sender (at most 1 active campaign per sender)
      for (const sId in campaignsBySender) {
        const senderCamps = campaignsBySender[sId];
        if (senderCamps.length > 1) {
          console.log(`[Scheduler] [Sender ${sId}] Enforcing sequential sending. Pausing active campaigns except the first one.`);
          for (let i = 1; i < senderCamps.length; i++) {
            await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [senderCamps[i].id]);
          }
        }
      }
      
      // Enforce max concurrent senders limit globally for this user
      if (uniqueSenderActiveCamps.length > maxConcurrency) {
        console.log(`[Scheduler] [User ${uId}] Enforcing global concurrency limit of ${maxConcurrency}. Pausing excess campaigns.`);
        for (let i = maxConcurrency; i < uniqueSenderActiveCamps.length; i++) {
          await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [uniqueSenderActiveCamps[i].id]);
        }
        uniqueSenderActiveCamps.splice(maxConcurrency);
      }
      
      for (const activeCampaign of uniqueSenderActiveCamps) {
        if (!autopilotActive) {
          console.log(`[Scheduler] Autopilot settings are inactive. Pausing campaign "${activeCampaign.name}".`);
          await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [activeCampaign.id]);
          continue;
        }

        // Enforce daily sending window check for active autopilot campaigns.
        // If we go outside the daily sending window, pause the campaign.
        if (!isWithinSendingWindow(userSettings)) {
          console.log(`[Scheduler] Outside daily sending window. Pausing autopilot campaign "${activeCampaign.name}".`);
          await db.run("UPDATE campaigns SET status = 'paused' WHERE id = ?", [activeCampaign.id]);
          continue;
        }
        
        // Let active autopilot campaigns run until they complete (no staggered window check)
        finalActiveCampaignIds.push(activeCampaign.id);
      }
    }
    
    for (const campaignId of finalActiveCampaignIds) {
      // If no timer is set for this active campaign, start it immediately
      if (!campaignTimers[campaignId]) {
        console.log(`Starting/Resuming active campaign ID: ${campaignId}`);
        // Add a small seed delay to avoid concurrent sqlite lock issues on startup
        campaignTimers[campaignId] = setTimeout(() => {
          processCampaignStep(campaignId);
        }, Math.random() * 2000);
      }
    }

    // C. Clean up memory timers for campaigns that are no longer active in database
    for (const campaignId in campaignTimers) {
      if (!finalActiveCampaignIds.includes(parseInt(campaignId))) {
        console.log(`Stopping worker loop for Campaign ID: ${campaignId}`);
        clearTimeout(campaignTimers[campaignId]);
        delete campaignTimers[campaignId];
      }
    }

  } catch (error) {
    console.error('Error checking active campaigns:', error);
  }
}

/**
 * Manually trigger or restart campaign thread
 */
function triggerCampaign(campaignId) {
  if (campaignTimers[campaignId]) {
    clearTimeout(campaignTimers[campaignId]);
  }
  campaignTimers[campaignId] = setTimeout(() => {
    processCampaignStep(campaignId);
  }, 500);
}

// ==========================================
// AUTOPILOT COORDINATOR LOOPS & HELPERS
// ==========================================
let isAutopilotLoopRunning = false;
let isScrapeQueueRunning = false;
const senderActiveCampaignId = {};
const senderBreakUntil = {};
let lastAutopilotTriggerDateStr = '';

async function checkAutopilotLoops() {
  if (isAutopilotLoopRunning) return;
  isAutopilotLoopRunning = true;

  const db = await getDb();
  try {
    const allSettings = await db.all("SELECT * FROM autopilot_settings WHERE active = 1");
    for (const settings of allSettings) {
      const userId = settings.user_id;

      // 1. Run Background Queue Scraper Step scoped to userId
      await processScrapeQueue(db, userId);

      // 2. Run Auto-Campaign Builder Step scoped to userId
      await buildAutopilotCampaigns(db, settings);

      // 3. Run Scheduler Sequencer Step scoped to userId
      await manageAutopilotScheduler(db, settings);
    }

  } catch (error) {
    console.error('Error in checkAutopilotLoops:', error);
  } finally {
    isAutopilotLoopRunning = false;
  }
}

const CONCURRENCY_LIMIT = 2; // Reduced from 5 — prevents event loop blocking on Windows/single-core
let activeScrapeWorkersCount = 0;

/**
 * Throttled Queue Scraper Engine (Parallel processing, max 5 domains at a time)
 */
async function processScrapeQueue(db, userId) {
  // Launch as many workers as the concurrency limit allows in a single loop tick
  const slotsAvailable = CONCURRENCY_LIMIT - activeScrapeWorkersCount;
  if (slotsAvailable <= 0) return;
  
  try {
    const items = await db.all(
      "SELECT * FROM domain_scrape_queue WHERE status = 'pending' AND user_id = ? ORDER BY id ASC LIMIT ?",
      [userId, slotsAvailable]
    );
    
    if (!items || items.length === 0) return;
    
    for (const item of items) {
      activeScrapeWorkersCount++;
      lastScrapeStartTime = Date.now();
      
      // Instantly mark as processing in DB
      await db.run("UPDATE domain_scrape_queue SET status = 'processing' WHERE id = ?", [item.id]);
      
      scrapeIndividualDomain(db, item).finally(() => {
        activeScrapeWorkersCount--;
      });
    }
    
    console.log(`[Autopilot Scraper] [User ${userId}] Launched ${items.length} concurrent scraper workers (${activeScrapeWorkersCount}/${CONCURRENCY_LIMIT} active)`);
  } catch (err) {
    console.error(`[Autopilot Scraper] [User ${userId}] Error in queue step:`, err);
  }
}

/**
 * Individual asynchronous scraper thread worker
 */
async function scrapeIndividualDomain(db, item) {
  try {
    console.log(`[Autopilot Scraper] [Worker] Scraping domain: ${item.domain} for user ${item.user_id}`);
    const res = await scrapeAndVerifyDomainEmail(item.domain);
    
    if (res.success) {
      await db.run("UPDATE domain_scrape_queue SET status = 'completed', scraped_email = ? WHERE id = ?", [res.email, item.id]);
      
      // Save phone + emailSource + verification status + rating + description + score + social links in metadata
      const metaJson = JSON.stringify({
        domain: item.domain,
        phone: res.phone || '',
        emailSource: res.emailSource || 'website',
        verified: res.isVerified ? 'yes' : 'no',
        score: res.score || 0,
        rating: res.rating || '',
        description: res.description || '',
        linkedin: res.social?.linkedin ? res.social.linkedin.join(', ') : '',
        twitter: res.social?.twitter ? res.social.twitter.join(', ') : '',
        github: res.social?.github ? res.social.github.join(', ') : '',
        facebook: res.social?.facebook ? res.social.facebook.join(', ') : ''
      });

      // Add to verified pool if not already exists
      const exists = await db.get("SELECT id FROM verified_leads_pool WHERE email = ? AND user_id = ?", [res.email, item.user_id]);
      if (!exists) {
        await db.run("INSERT INTO verified_leads_pool (domain, email, metadata, user_id) VALUES (?, ?, ?, ?)", [item.domain, res.email, metaJson, item.user_id]);
        console.log(`[Autopilot Scraper] [User ${item.user_id}] ✅ Added ${res.email} (${res.rating || 'found'}) | Phone: ${res.phone || 'N/A'}`);
      }
      
      // Deliver sync webhook back to Google Sheet
      await triggerGoogleSheetWebhook(db, {
        action: 'email_found',
        domain: item.domain,
        email: res.email,
        phone: res.phone || '',
        emailSource: res.emailSource,
        status: res.isVerified ? 'verified' : 'failed', // Keep verified/failed color coding for old Apps Script compatibility
        description: `${res.rating || ''} - ${res.description || ''}`, // Store in description column!
        linkedin: res.social?.linkedin ? res.social.linkedin.join(', ') : '',
        twitter: res.social?.twitter ? res.social.twitter.join(', ') : '',
        github: res.social?.github ? res.social.github.join(', ') : '',
        facebook: res.social?.facebook ? res.social.facebook.join(', ') : ''
      }, item.user_id);
    } else {
      await db.run("UPDATE domain_scrape_queue SET status = 'failed', error_message = ? WHERE id = ?", [res.error || 'No email found', item.id]);
      console.log(`[Autopilot Scraper] [User ${item.user_id}] ❌ Failed for ${item.domain}: ${res.error}`);
      
      await triggerGoogleSheetWebhook(db, {
        action: 'email_found',
        domain: item.domain,
        email: '-',
        phone: '',
        emailSource: 'none',
        status: 'failed',
        description: res.error || 'No email found'
      }, item.user_id);
    }
  } catch (err) {
    console.error(`[Autopilot Scraper] [User ${item.user_id}] Fatal worker error for ${item.domain}:`, err.message);
    await db.run("UPDATE domain_scrape_queue SET status = 'failed', error_message = ? WHERE id = ?", [err.message, item.id]);
  }
}

/**
 * Package verified leads pool into dynamic campaign batches of 200 rotated across SMTP senders
 */
async function buildAutopilotCampaigns(db, settings) {
  const userId = settings.user_id;
  try {
    while (true) {
      // Check if we have at least batch_size unassigned leads in verified pool
      let countQuery = "SELECT COUNT(*) as count FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ?";
      let countParams = [userId];
      if (settings.exclude_predicted === 1) {
        countQuery = "SELECT COUNT(*) as count FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ? AND (metadata NOT LIKE '%\"emailSource\":\"prediction\"%')";
      }
      const poolCount = await db.get(countQuery, countParams);
      if (poolCount.count < settings.batch_size) {
        break; // Not enough leads left to build another batch
      }

      // Get active senders
      const activeSenders = await db.all("SELECT id, email FROM senders WHERE status = 'active' AND user_id = ?", [userId]);
      if (activeSenders.length === 0) {
        console.log(`[Autopilot Builder] [User ${userId}] No active SMTP senders available to build campaign.`);
        break;
      }

      // Get templates configured
      const templateIds = settings.default_templates ? settings.default_templates.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)) : [];
      let templatesToUse = templateIds;
      if (templatesToUse.length === 0) {
        const user = await db.get("SELECT outreach_type FROM users WHERE id = ?", [userId]);
        const outreachType = user ? user.outreach_type : null;
        const fallbackTemplates = await db.all(
          "SELECT id FROM templates WHERE user_id = ? OR (is_official = 1 AND outreach_type = ?)",
          [userId, outreachType]
        );
        if (fallbackTemplates.length > 0) {
          templatesToUse = fallbackTemplates.map(t => t.id);
        } else {
          console.log(`[Autopilot Builder] [User ${userId}] No templates available to build campaign.`);
          break;
        }
      }

      // Rotate active senders round-robin based on total autopilot campaigns created so far
      const autopilotCount = await db.get("SELECT COUNT(*) as count FROM campaigns WHERE is_autopilot = 1 AND user_id = ?", [userId]);
      const senderIndex = autopilotCount.count % activeSenders.length;
      const selectedSender = activeSenders[senderIndex];

      // Create the autopilot batch campaign
      const campaignName = `Autopilot Batch #${autopilotCount.count + 1}`;
      await db.run('BEGIN TRANSACTION');

      const campaignResult = await db.run(`
        INSERT INTO campaigns (name, delay_min, delay_max, status, is_autopilot, assigned_sender_id, user_id)
        VALUES (?, ?, ?, 'paused', 1, ?, ?)
      `, [campaignName, settings.delay_min, settings.delay_max, selectedSender.id, userId]);
      const campaignId = campaignResult.lastID;

      // Link assigned templates
      for (const tempId of templatesToUse) {
        await db.run("INSERT INTO campaign_templates (campaign_id, template_id) VALUES (?, ?)", [campaignId, tempId]);
      }

      // Link sender to campaign_senders
      await db.run("INSERT INTO campaign_senders (campaign_id, sender_id) VALUES (?, ?)", [campaignId, selectedSender.id]);

      // Move all verified leads to recipients table
      let selectQuery = "SELECT * FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ? ORDER BY id ASC LIMIT ?";
      let selectParams = [userId, settings.batch_size];
      if (settings.exclude_predicted === 1) {
        selectQuery = "SELECT * FROM verified_leads_pool WHERE campaign_id IS NULL AND user_id = ? AND (metadata NOT LIKE '%\"emailSource\":\"prediction\"%') ORDER BY id ASC LIMIT ?";
      }
      const leads = await db.all(selectQuery, selectParams);
      for (const lead of leads) {
        await db.run(`
          INSERT INTO recipients (campaign_id, email, status, metadata)
          VALUES (?, ?, 'pending', ?)
        `, [campaignId, lead.email, lead.metadata]);

        await db.run("UPDATE verified_leads_pool SET campaign_id = ? WHERE id = ?", [campaignId, lead.id]);
      }

      await db.run('COMMIT');
      console.log(`[Autopilot Builder] [User ${userId}] Created campaign "${campaignName}" assigned to ${selectedSender.email} with ${settings.batch_size} leads.`);
    }

  } catch (err) {
    try { await db.run('ROLLBACK'); } catch(e) {}
    console.error(`[Autopilot Builder] [User ${userId}] Error generating campaign:`, err);
  }
}

/**
 * Handle clock checks, trigger parallel daily campaign batches for all senders, and sequence breaks per sender
 */
async function manageAutopilotScheduler(db, settings) {
  const userId = settings.user_id;
  try {
    // 1. Check if autopilot is active
    if (!settings || settings.active !== 1) {
      return;
    }

    // 2. Run background scrape queue
    await processScrapeQueue(db, userId);

    // 3. Run auto-campaign builder
    await buildAutopilotCampaigns(db, settings);

    // 4. Check if we are within the allowed daily sending window (e.g. 1 AM - 9 AM)
    if (!isWithinSendingWindow(settings)) {
      return;
    }

    // 5. Check if we have reached the maximum allowed concurrent active campaigns for this user
    const activeCamps = await db.all(
      "SELECT assigned_sender_id FROM campaigns WHERE status = 'active' AND is_autopilot = 1 AND user_id = ?", [userId]
    );
    const maxConcurrency = settings.max_concurrent_senders || 1;
    if (activeCamps.length >= maxConcurrency) {
      // Maximum concurrent campaigns are already running, wait for them to finish
      return;
    }

    // 6. Get all active senders sorted by id (this determines the sequential order)
    const activeSenders = await db.all(
      "SELECT * FROM senders WHERE status = 'active' AND user_id = ? ORDER BY id ASC", [userId]
    );

    // 7. Find the most recently completed sender today (for 30-min break enforcement)
    let lastCompletedTime = null;
    for (const s of activeSenders) {
      if (s.last_campaign_completed_at) {
        const t = new Date(s.last_campaign_completed_at).getTime();
        if (!lastCompletedTime || t > lastCompletedTime) {
          lastCompletedTime = t;
        }
      }
    }

    // 8. Enforce 30-minute break between sequential sender campaigns
    if (lastCompletedTime) {
      const elapsedMinutes = (Date.now() - lastCompletedTime) / (1000 * 60);
      if (elapsedMinutes < 30) {
        const remaining = Math.ceil(30 - elapsedMinutes);
        console.log(`[Autopilot Scheduler] [User ${userId}] 30-min break active. ${remaining} min remaining before next sender.`);
        return;
      }
    }

    // 9. Find all paused autopilot campaigns for this user with pending recipients
    const pausedCampaigns = await db.all(`
      SELECT c.*,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status IN ('sent', 'replied')) as sent_count,
             (SELECT COUNT(*) FROM recipients WHERE campaign_id = c.id AND status = 'pending') as pending_count
      FROM campaigns c
      WHERE c.is_autopilot = 1 
        AND c.status = 'paused'
        AND c.user_id = ?
        AND pending_count > 0
      ORDER BY c.id ASC
    `, [userId]);

    if (pausedCampaigns.length === 0) {
      return;
    }

    // Prioritize half-completed campaigns (sent_count > 0) over fresh ones (sent_count = 0)
    // Within each group, preserve the original id ASC ordering (oldest first)
    pausedCampaigns.sort((a, b) => {
      const aHalf = a.sent_count > 0 ? 1 : 0;
      const bHalf = b.sent_count > 0 ? 1 : 0;
      if (aHalf !== bHalf) {
        return bHalf - aHalf; // 1 (half-completed) comes before 0 (fresh)
      }
      return a.id - b.id; // Preserve oldest first
    });

    let activeCount = activeCamps.length;
    const activeSenderIds = activeCamps.map(c => c.assigned_sender_id);

    // 10. Process prioritized paused campaigns to activate them up to maxConcurrency
    for (const campaign of pausedCampaigns) {
      if (activeCount >= maxConcurrency) {
        break; // Already at max concurrent active campaigns
      }

      // Check the assigned sender's status
      const sender = await db.get("SELECT * FROM senders WHERE id = ?", [campaign.assigned_sender_id]);
      if (!sender || sender.status !== 'active') {
        continue; // Skip campaign if its sender is deleted or inactive
      }

      const isSenderBusy = activeSenderIds.includes(sender.id);
      const sentToday = sender.sent_today_count || 0;
      const dailyCap = Math.min(sender.daily_limit || 200, 200);
      const isSenderCapped = sentToday >= dailyCap || (sender.warmup_active === 1 && sentToday >= sender.warmup_limit_current);
      const isSenderLocked = !!sender.last_campaign_completed_at || isSenderCapped;

      if (!isSenderBusy && !isSenderLocked) {
        // Activate this campaign!
        await db.run("UPDATE campaigns SET status = 'active' WHERE id = ?", [campaign.id]);
        triggerCampaign(campaign.id);
        
        activeSenderIds.push(sender.id);
        activeCount++;

        const senderIndex = activeSenders.findIndex(s => s.id === sender.id);
        console.log(`[Autopilot Scheduler] [User ${userId}] Activated campaign "${campaign.name}" for sender #${senderIndex + 1} (${sender.email}). Progress was: ${campaign.sent_count} sent.`);
      } else if (isSenderLocked && maxConcurrency === 1) {
        // Strict sequence: If maxConcurrency is 1, and the highest priority campaign (which is oldest paused or half-completed)
        // is blocked because its sender is locked today, we DO NOT want to bypass it and start other campaigns.
        // We strictly block the queue to complete this campaign first!
        console.log(`[Autopilot Scheduler] [User ${userId}] Strict sequence: Campaign "${campaign.name}" is paused but its sender (${sender.email}) is locked today. Waiting for next cycle...`);
        break; // Block further activations!
      }
    }

  } catch (err) {
    console.error(`[Autopilot Scheduler] [User ${userId}] Error in loop:`, err);
  }
}

async function resetDailyLimitsAndWarmups(db, todayStr) {
  try {
    console.log(`[Warmup Engine] Daily quota reset cycle initiated (${todayStr})...`);
    
    // 1. Reset sent_today_count for all senders and update last_reset_date
    const today = new Date().toDateString();
    await db.run('UPDATE senders SET sent_today_count = 0, last_reset_date = ?', [today]);
    console.log('[Warmup Engine] Successfully reset sent_today_count to 0 for all SMTP accounts.');
    
    // 2. Clear campaign completed cooldown locks so they can run their next daily campaign!
    await db.run('UPDATE senders SET last_campaign_completed_at = NULL');
    console.log('[Warmup Engine] Successfully cleared campaign completed cooldowns for the new day.');
    
    // 3. Increment warmup limits for active warmup senders using getWarmupLimit schedule
    const warmupSenders = await db.all("SELECT * FROM senders WHERE warmup_active = 1 AND status = 'active'");
    for (const s of warmupSenders) {
      if (s.warmup_last_increment_date !== todayStr) {
        const newDay = (s.warmup_day || 0) + 1;
        const newLimit = getWarmupLimit(newDay);
        await db.run(`
          UPDATE senders 
          SET warmup_day = ?, warmup_limit_current = ?, daily_limit = ?, warmup_last_increment_date = ?
          WHERE id = ?
        `, [newDay, newLimit, newLimit, todayStr, s.id]);
        console.log(`[Warmup Engine] Sender ${s.email} limit scaled up to day ${newDay} (limit: ${newLimit}) for the new day.`);
      }
    }
  } catch (err) {
    console.error('[Warmup Engine] Error resetting daily limits:', err);
  }
}

async function auditSenderDeliverability(senderId) {
  const db = await getDb();
  const sender = await db.get("SELECT * FROM senders WHERE id = ?", [senderId]);
  if (!sender) return { success: false, error: 'Sender not found' };

  const emailDomain = sender.email.split('@')[1];
  if (!emailDomain) return { success: false, error: 'Invalid email domain' };

  console.log(`[Deliverability Audit] Starting SPF/DKIM/DMARC/Blacklist audit for domain: ${emailDomain} and host: ${sender.host}...`);

  const results = {
    spf: { status: 'MISSING', records: [] },
    dmarc: { status: 'MISSING', records: [] },
    dkim: { status: 'MISSING', records: [] },
    blacklist: { status: 'CLEAN', checked_ip: null, listed_on: [] }
  };

  // 1. Check SPF TXT Records
  try {
    const txtRecords = await dns.resolveTxt(emailDomain);
    const spfRecords = txtRecords.flat().filter(r => r.startsWith('v=spf1'));
    if (spfRecords.length > 0) {
      results.spf.status = 'VALID';
      results.spf.records = spfRecords;
    }
  } catch (err) {
    console.warn(`[Deliverability Audit] SPF check failed for ${emailDomain}:`, err.message);
  }

  // 2. Check DMARC TXT Records
  try {
    const dmarcRecords = await dns.resolveTxt(`_dmarc.${emailDomain}`);
    const verifiedDmarc = dmarcRecords.flat().filter(r => r.startsWith('v=DMARC1'));
    if (verifiedDmarc.length > 0) {
      results.dmarc.status = 'VALID';
      results.dmarc.records = verifiedDmarc;
    }
  } catch (err) {
    console.warn(`[Deliverability Audit] DMARC check failed for _dmarc.${emailDomain}:`, err.message);
  }

  // 3. Check DKIM TXT Records (default, mail, google, k1, smtp selectors)
  const selectors = ['default', 'mail', 'google', 'k1', 'smtp'];
  for (const sel of selectors) {
    try {
      const dkimRecords = await dns.resolveTxt(`${sel}._domainkey.${emailDomain}`);
      const verifiedDkim = dkimRecords.flat().filter(r => r.startsWith('v=DKIM1') || r.includes('p='));
      if (verifiedDkim.length > 0) {
        results.dkim.status = 'VALID';
        results.dkim.records = verifiedDkim;
        results.dkim.selector_found = sel;
        break; // Stop at first valid selector match
      }
    } catch (e) {}
  }

  // 4. DNSBL (Blacklist) Check via Reversed SMTP host IP
  try {
    const ips = await dns.resolve4(sender.host);
    if (ips && ips.length > 0) {
      const ip = ips[0];
      results.blacklist.checked_ip = ip;
      
      const reversedIp = ip.split('.').reverse().join('.');
      const blacklistServers = [
        { name: 'Spamhaus', zone: 'zen.spamhaus.org' },
        { name: 'Barracuda', zone: 'b.barracudacentral.org' },
        { name: 'Sorbs', zone: 'dnsbl.sorbs.net' }
      ];

      const blacklistPromises = blacklistServers.map(async (srv) => {
        try {
          const checkHost = `${reversedIp}.${srv.zone}`;
          const blacklistRes = await dns.resolve4(checkHost);
          if (blacklistRes && blacklistRes.length > 0) {
            return srv.name;
          }
        } catch (e) {
          // Clean/Not listed resolves to NXDOMAIN error
        }
        return null;
      });

      const blacklistHits = (await Promise.all(blacklistPromises)).filter(Boolean);
      if (blacklistHits.length > 0) {
        results.blacklist.status = 'BLACKLISTED';
        results.blacklist.listed_on = blacklistHits;
      }
    }
  } catch (err) {
    console.warn(`[Deliverability Audit] DNSBL check failed for ${sender.host}:`, err.message);
  }

  // Save audit results to database
  const auditResultJson = JSON.stringify(results);
  const nowISO = new Date().toISOString();
  await db.run(`
    UPDATE senders 
    SET last_audit_result = ?, last_campaign_completed_at = COALESCE(last_campaign_completed_at, ?)
    WHERE id = ?
  `, [auditResultJson, nowISO, senderId]);

  console.log(`[Deliverability Audit] Audit completed for ${emailDomain}: SPF(${results.spf.status}), DMARC(${results.dmarc.status}), DKIM(${results.dkim.status}), Blacklist(${results.blacklist.status})`);
  return { success: true, results };
}

/**
 * Robust async webhook delivery helper to sync leads and sent statuses back to Google Sheet Apps Script Web App
 */
async function triggerGoogleSheetWebhook(db, payload, userId) {
  try {
    if (!userId) return;
    const settings = await db.get("SELECT gsheet_webhook_url FROM autopilot_settings WHERE user_id = ?", [userId]);
    if (!settings || !settings.gsheet_webhook_url || !settings.gsheet_webhook_url.trim()) {
      return;
    }

    const webhookUrl = settings.gsheet_webhook_url.trim();
    console.log(`[Google Sheet Sync] [User ${userId}] Delivering payload to Apps Script for domain: ${payload.domain || payload.email} | Action: ${payload.action}`);

    // Standard HTTP client calls
    const parsedUrl = new URL(webhookUrl);
    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      }
    };

    const reqLib = webhookUrl.startsWith('https') ? https : http;
    const req = reqLib.request(options, (res) => {
      // Follow Google Apps Script 302/307 redirects to googleusercontent
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const redirectUrl = res.headers.location;
        const parsedRedirect = new URL(redirectUrl);
        const redirectOptions = {
          hostname: parsedRedirect.hostname,
          path: parsedRedirect.pathname + parsedRedirect.search,
          method: 'GET'
        };
        const redirectReq = reqLib.request(redirectOptions);
        redirectReq.on('error', (re) => {
          console.warn('[Google Sheet Sync] Webhook redirect GET failed:', re.message);
        });
        redirectReq.end();
        return;
      }
    });

    req.on('error', (err) => {
      console.warn('[Google Sheet Sync] Webhook request failed:', err.message);
    });

    req.write(JSON.stringify(payload));
    req.end();
  } catch (err) {
    console.warn('[Google Sheet Sync] Webhook execution error:', err.message);
  }
}

// ==========================================
// P2P WARMUP ENGINE
// ==========================================

const systemSeedInboxes = [
  'warmup-seed1@aerosend.net',
  'warmup-seed2@aerosend.net',
  'warmup-seed3@aerosend.net',
  'warmup-seed4@aerosend.net',
  'warmup-seed5@aerosend.net'
];

const warmupTemplates = [
  {
    subject: '[WARMUP] {Quick question|Checking in|Follow up} {regarding|about} {our project|the schedule|the proposal}',
    body: '{Hi|Hello|Hey} {there|friend|colleague},\n\n{Hope you are having a great week.|Just following up on our chat from yesterday.|I wanted to share this update with you.}\n\n{Could we schedule a brief call {tomorrow|this afternoon}?|Please review the attached documents and let me know your thoughts.|I think we should proceed with the new plan.}\n\n{Best regards|Thanks|Sincerely},\n{{sender_name}}'
  },
  {
    subject: '[WARMUP] {Feedback needed|Ideas|Notes} on {the latest design|the draft proposal|the new features}',
    body: '{Hi|Hello|Hey} {{recipient_name}},\n\n{Do you have a few minutes to look at this?|I just finished the first draft of the roadmap.|Here are my notes from the meeting.}\n\n{Let me know if this aligns with your expectations.|I would love to get your feedback on this.{ Let\'s chat soon.}|Let\'s touch base on Monday to finalize.}\n\n{Best|Regards|Talk soon},\n{{sender_name}}'
  },
  {
    subject: '[WARMUP] {Inviting you|Join us} for {a quick discussion|a project update|coffee next week}',
    body: '{Hello|Hi|Hey} {{recipient_name}},\n\n{I hope this message finds you well.|Hope your day is going well.|Just checking in.}\n\n{Are you free for a 10-minute syncing call next week?|I want to make sure we are aligned on the deliverables.|Let\'s catch up soon to discuss progress.}\n\n{Thanks|Warmly|Best},\n{{sender_name}}'
  }
];

const warmupReplyTemplates = [
  '{Hi|Hello|Hey} {{sender_name}},\n\n{Thanks for the update.|Got your email, thank you.|Appreciate you sending this over.}\n\n{I will review the details and get back to you shortly.|Monday afternoon works perfectly for a quick sync.|That sounds good to me. Let\'s proceed.}\n\n{Best|Regards|Talk soon},\n{{recipient_name}}',
  '{Hi|Hello|Hey} {{sender_name}},\n\n{I\'ve received this.|Thanks for letting me know.}\n\n{I am currently in meetings, but will check this out later.{ Speak to you soon.}}|Let\'s align on this on our call.{ Talk soon.}}\n\n{Best regards|Sincerely|Thanks},\n{{recipient_name}}'
];

/**
 * Derives IMAP configuration from SMTP settings
 */
function getImapConfig(sender) {
  const smtpHost = sender.host.toLowerCase();
  let imapHost = smtpHost;
  
  if (smtpHost.includes('gmail.com')) {
    imapHost = 'imap.gmail.com';
  } else if (smtpHost.includes('office365.com') || smtpHost.includes('outlook.com')) {
    imapHost = 'outlook.office365.com';
  } else if (smtpHost.includes('yahoo.com')) {
    imapHost = 'imap.mail.yahoo.com';
  } else {
    // For custom hosts, try to replace smtp with imap, or use mail.
    if (smtpHost.startsWith('smtp.')) {
      imapHost = smtpHost.replace('smtp.', 'imap.');
    } else if (smtpHost.startsWith('mail.')) {
      imapHost = smtpHost;
    } else {
      imapHost = 'imap.' + smtpHost;
    }
  }
  
  return {
    host: imapHost,
    port: 993, // standard secure IMAP port
    secure: true,
    user: sender.username,
    password: sender.password
  };
}

/**
 * Connects to the sender's IMAP server, moves warmup emails out of Spam to Inbox,
 * marks them as Seen, and logs them in the database for automatic replies.
 */
async function processImapSyncForSender(db, sender) {
  const imapConfig = getImapConfig(sender);
  console.log(`[Warmup Engine] [IMAP Sync] Starting sync for ${sender.email}...`);
  
  const client = new ImapFlow({
    host: imapConfig.host,
    port: imapConfig.port,
    secure: imapConfig.secure,
    auth: {
      user: imapConfig.user,
      pass: imapConfig.password
    },
    tls: {
      rejectUnauthorized: false
    },
    logger: false,
    lookup: customLookup
  });

  client.on('error', err => {
    console.error(`[Warmup Engine] [IMAP Client Error] for ${sender.email}:`, err.message);
  });

  try {
    await client.connect();
    console.log(`[Warmup Engine] [IMAP Sync] Connected to ${sender.email}`);

    // 1. Check Spam / Junk Mailbox
    const mailboxes = await client.list();
    const spamMailbox = mailboxes.find(m => m.specialUse === '\\Junk' || m.specialUse === '\\Spam' || /spam|junk/i.test(m.path));
    
    if (spamMailbox) {
      console.log(`[Warmup Engine] [IMAP Sync] Checking Spam mailbox: ${spamMailbox.path} for ${sender.email}`);
      let spamLock = await client.getMailboxLock(spamMailbox.path);
      try {
        await client.mailboxOpen(spamMailbox.path);
        const spamUids = await client.search({ subject: '[WARMUP]' });
        if (spamUids && spamUids.length > 0) {
          console.log(`[Warmup Engine] [IMAP Sync] Found ${spamUids.length} warmup emails in SPAM folder for ${sender.email}. Moving to INBOX...`);
          await client.messageMove(spamUids, 'INBOX');
        }
      } catch (err) {
        console.warn(`[Warmup Engine] [IMAP Sync] Error processing Spam folder for ${sender.email}:`, err.message);
      } finally {
        spamLock.release();
      }
    }

    // 2. Process INBOX for unseen emails (warmup and potential prospect replies)
    let inboxLock = await client.getMailboxLock('INBOX');
    try {
      await client.mailboxOpen('INBOX');
      const unseenUids = await client.search({ seen: false });
      if (unseenUids && unseenUids.length > 0) {
        console.log(`[IMAP Sync] Found ${unseenUids.length} unseen emails in INBOX for ${sender.email}`);
        
        const range = unseenUids.join(',');
        const fetchedMessages = [];
        for await (const msg of client.fetch(range, { envelope: true })) {
          if (msg && msg.envelope) {
            fetchedMessages.push({
              uid: msg.uid.toString(),
              envelope: msg.envelope
            });
          }
        }
        
        for (const msg of fetchedMessages) {
          const msgUid = msg.uid;
          try {
            const msgId = msg.envelope.messageId;
            const subject = msg.envelope.subject || '';
            const fromEmail = (msg.envelope.from && msg.envelope.from.length > 0) ? msg.envelope.from[0].address : '';
            
            if (msgId && fromEmail) {
              const upperSubject = subject.toUpperCase();
              
              // A. Check if it is a warmup email
              if (upperSubject.includes('[WARMUP]')) {
                // Mark as read (seen)
                await client.messageFlagsAdd(msgUid, ['\\Seen']);
                console.log(`[Warmup Engine] [IMAP Sync] Marked Warmup UID ${msgUid} from ${fromEmail} as read.`);
                
                // Add to database if it doesn't exist
                const exists = await db.get("SELECT id FROM warmup_history WHERE message_id = ?", [msgId]);
                if (!exists) {
                  const isReply = subject.toLowerCase().startsWith('re:') ? 1 : 0;
                  await db.run(
                    "INSERT INTO warmup_history (sender_email, recipient_email, subject, message_id, is_reply) VALUES (?, ?, ?, ?, ?)",
                    [fromEmail, sender.email, subject, msgId, isReply]
                  );
                  console.log(`[Warmup Engine] [IMAP Sync] Registered incoming warmup mail: ${fromEmail} -> ${sender.email} (${subject})`);
                }
              } else {
                // B. It is a potential prospect reply!
                const inReplyTo = msg.envelope.inReplyTo || '';
                let recipient = null;
                
                if (inReplyTo) {
                  // Match by Message-ID first (most precise)
                  recipient = await db.get(
                    "SELECT * FROM recipients WHERE status = 'sent' AND message_id = ?",
                    [inReplyTo]
                  );
                }
                
                if (!recipient && fromEmail) {
                  // Match by From address
                  recipient = await db.get(
                    "SELECT * FROM recipients WHERE status = 'sent' AND LOWER(email) = LOWER(?)",
                    [fromEmail.trim()]
                  );
                }
                
                if (recipient) {
                  // Update database recipient status to 'replied'
                  await db.run("UPDATE recipients SET status = 'replied' WHERE id = ?", [recipient.id]);
                  console.log(`[Campaign Sync] [IMAP Reply] Detected reply from ${fromEmail} for Campaign ID ${recipient.campaign_id}. Updated recipient ID ${recipient.id} to replied.`);
                  
                  // Run sentiment analysis on the reply body text
                  let replyBodyText = '';
                  try {
                    const msgSource = await client.fetchOne(msgUid, { source: true });
                    if (msgSource && msgSource.source) {
                      replyBodyText = parseRawEmailBody(msgSource.source);
                    }
                  } catch (fetchErr) {
                    console.warn(`[IMAP Sync] Failed to fetch message source for UID ${msgUid}:`, fetchErr.message);
                  }
                  const isPositive = isPositiveReply(replyBodyText);
                  console.log(`[Campaign Sync] Reply from ${fromEmail} - Sentiment Analysis: ${isPositive ? 'POSITIVE' : 'NEGATIVE/NEUTRAL'}`);
                  
                  if (isPositive) {
                    await handlePositiveReply(fromEmail, replyBodyText, recipient.campaign_id, db);
                  }

                  // Determine domain name for the webhook
                  let domainName = recipient.email;
                  if (recipient.email.includes('@')) {
                    domainName = recipient.email.split('@')[1];
                  }
                  if (recipient.metadata) {
                    try {
                      const meta = JSON.parse(recipient.metadata);
                      const metaDomain = meta.domain || meta.website || meta.site || meta.link;
                      if (metaDomain) domainName = metaDomain;
                    } catch (e) {}
                  }
                  
                  // Trigger webhook to update status in Google Sheet
                  await triggerGoogleSheetWebhook(db, {
                    action: 'email_replied',
                    domain: domainName,
                    email: recipient.email,
                    status: 'replied'
                  }, sender.user_id);
                }
              }
            }
          } catch (e) {
            console.warn(`[IMAP Sync] Error parsing message UID ${msgUid} for ${sender.email}:`, e.message);
          }
        }
      }
    } catch (err) {
      console.warn(`[IMAP Sync] Error processing INBOX for ${sender.email}:`, err.message);
    } finally {
      inboxLock.release();
    }

    await client.logout();
    console.log(`[Warmup Engine] [IMAP Sync] Completed sync for ${sender.email}`);
  } catch (err) {
    console.warn(`[Warmup Engine] [IMAP Sync] Connection/Authentication failed for ${sender.email}:`, err.message);
  }
}

/**
 * Executes a single automated P2P Warmup cycle across all active warmup accounts
 */
async function processP2PWarmup(db) {
  try {
    console.log('[Warmup Engine] Processing P2P Warmup cycle...');
    
    // Fetch all active senders to run IMAP sync for replies
    const allActiveSenders = await db.all("SELECT * FROM senders WHERE status = 'active'");
    
    // Run IMAP sync for all active senders first to capture prospect replies and warmup emails
    for (const sender of allActiveSenders) {
      await processImapSyncForSender(db, sender).catch(err => {
        console.error(`[Warmup Engine] IMAP sync failed for ${sender.email}:`, err.message);
      });
    }

    // Filter senders with warmup_active = 1 for warmup SMTP sends/replies
    const senders = allActiveSenders.filter(s => s.warmup_active === 1);
    if (senders.length === 0) {
      console.log('[Warmup Engine] No active warmup senders found. Skipping P2P warmup SMTP send/reply.');
      return;
    }

    // 1. Process Auto-Replies (incoming/outgoing warmup emails that need replies in the thread)
    // We select is_reply = 0, 1, 3, 5. 
    // - 0 (initial send) -> needs reply (will be level 1)
    // - 1 (reply level 1) -> needs reply (will be level 3)
    // - 3 (reply level 2) -> needs reply (will be level 5)
    // - 5 (reply level 3) -> terminate conversation (no SMTP send, just mark is_reply = 2)
    const oneMinAgo = new Date(Date.now() - 1 * 60 * 1000).toISOString();
    const pendingReplies = await db.all(
      "SELECT * FROM warmup_history WHERE is_reply IN (0, 1, 3, 5) AND sent_at < ? ORDER BY id ASC LIMIT 5",
      [oneMinAgo]
    );

    for (const item of pendingReplies) {
      if (item.is_reply === 5) {
        // Conversation has reached max turns (4 messages total). Terminate thread.
        console.log(`[Warmup Engine] Conversation thread completed. Archiving Message-ID: ${item.message_id}`);
        await db.run("UPDATE warmup_history SET is_reply = 2 WHERE id = ?", [item.id]);
        continue;
      }

      // Find if the recipient of the last email is one of our active senders (to execute the next reply)
      const recipientSender = senders.find(s => s.email.toLowerCase() === item.recipient_email.toLowerCase());
      if (recipientSender) {
        // Enforce warmup daily limits based on warmup history (independent of outreach campaigns count)
        const todayStart = new Date();
        todayStart.setHours(0,0,0,0);
        const todayStartStr = todayStart.toISOString();
        const warmupSentToday = await db.get(
          "SELECT COUNT(*) as count FROM warmup_history WHERE sender_email = ? AND sent_at >= ?",
          [recipientSender.email, todayStartStr]
        );

        if (warmupSentToday.count >= recipientSender.warmup_limit_current || warmupSentToday.count >= 100) {
          console.log(`[Warmup Engine] [Reply] Skipping reply from ${recipientSender.email} because it reached its warmup daily limit of ${recipientSender.warmup_limit_current}.`);
          continue;
        }
        // Find details of the person we are replying to
        const originalSender = senders.find(s => s.email.toLowerCase() === item.sender_email.toLowerCase());
        const originalSenderName = originalSender ? originalSender.name : 'Team';

        const rawReplyText = warmupReplyTemplates[Math.floor(Math.random() * warmupReplyTemplates.length)];
        let replyBody = rawReplyText
          .replace(/{{sender_name}}/gi, originalSenderName)
          .replace(/{{recipient_name}}/gi, recipientSender.name);
        replyBody = parseSpintax(replyBody);

        // Prepend Re: if not present
        let replySubject = item.subject;
        if (!replySubject.toLowerCase().startsWith('re:')) {
          replySubject = `Re: ${replySubject}`;
        }
        
        const transporter = createTransporter(recipientSender);
        const replyMessageId = `<reply-${Date.now()}-${Math.random().toString(36).substr(2,9)}@${recipientSender.email.split('@')[1]}>`;
        
        const mailOptions = {
          from: `"${recipientSender.name}" <${recipientSender.email}>`,
          to: item.sender_email,
          subject: replySubject,
          html: replyBody.replace(/\n/g, '<br>'),
          headers: {
            'In-Reply-To': item.message_id,
            'References': item.message_id,
            'X-Email-Sender-Warmup': 'true',
            'X-Warmup-Service': 'true',
            'Message-ID': replyMessageId
          }
        };

        try {
          await transporter.sendMail(mailOptions);
          
          let nextIsReply = 1;
          if (item.is_reply === 0) nextIsReply = 1;
          else if (item.is_reply === 1) nextIsReply = 3;
          else if (item.is_reply === 3) nextIsReply = 5;

          console.log(`[Warmup Engine] [Reply Turn ${nextIsReply}] Sent reply from ${recipientSender.email} to ${item.sender_email}`);
          
          // Log reply in history and update original to mark as replied (is_reply = 2)
          await db.run(
            "INSERT INTO warmup_history (sender_email, recipient_email, subject, message_id, is_reply, reply_to_message_id) VALUES (?, ?, ?, ?, ?, ?)",
            [recipientSender.email, item.sender_email, replySubject, replyMessageId, nextIsReply, item.message_id]
          );
          await db.run("UPDATE warmup_history SET is_reply = 2 WHERE id = ?", [item.id]);

          // Update sender totals
          await db.run(`
            UPDATE senders 
            SET sent_count_total = sent_count_total + 1, 
                sent_today_count = COALESCE(sent_today_count, 0) + 1 
            WHERE id = ?
          `, [recipientSender.id]);
        } catch (e) {
          console.warn(`[Warmup Engine] [Reply] Failed to send reply from ${recipientSender.email} to ${item.sender_email}:`, e.message);
          
          const lowerErr = e.message.toLowerCase();
          const isDailyLimitExceeded = 
            lowerErr.includes('limit exceeded') ||
            lowerErr.includes('daily limit') ||
            lowerErr.includes('sending limit') ||
            lowerErr.includes('daily user sending limit') ||
            lowerErr.includes('550-5.4.5') ||
            lowerErr.includes('550 5.4.5');
          
          if (isDailyLimitExceeded) {
            console.warn(`[Warmup Engine] [Reply] ⚠️ Daily sending limit reached for sender ${recipientSender.email}. Locking account for 24h.`);
            const nowISO = new Date().toISOString();
            await db.run(`
              UPDATE senders 
              SET sent_today_count = COALESCE(daily_limit, 200),
                  last_campaign_completed_at = ?
              WHERE id = ?
            `, [nowISO, recipientSender.id]);
          }

          const isAuthError = 
            lowerErr.includes('authentication failed') ||
            lowerErr.includes('invalid login') ||
            lowerErr.includes('535 authentication failed') ||
            lowerErr.includes('credentials') ||
            lowerErr.includes('username and password not accepted');

          if (isAuthError) {
            console.warn(`[Warmup Engine] [Reply] ❌ Authentication failed for sender ${recipientSender.email}. Pausing sender account.`);
            await db.run(`
              UPDATE senders 
              SET status = 'paused'
              WHERE id = ?
            `, [recipientSender.id]);
          }
        }
        
        // Wait a bit between sends
        await new Promise(r => setTimeout(r, 2000));
      } else {
        // If recipient is a system seed (not controlled by us), we don't reply under-the-hood.
        // We can just mark it as resolved (is_reply = 2) so we don't keep polling it.
        await db.run("UPDATE warmup_history SET is_reply = 2 WHERE id = ?", [item.id]);
      }
    }

    // 2. Dispatch New Warmup Emails (Smart volume targeting: 15-20 warmup mails per sender per day)
    for (const sender of senders) {
      const todayStart = new Date();
      todayStart.setHours(0,0,0,0);
      const todayStartStr = todayStart.toISOString();
      const warmupSentToday = await db.get(
        "SELECT COUNT(*) as count FROM warmup_history WHERE sender_email = ? AND sent_at >= ?",
        [sender.email, todayStartStr]
      );

      const hardCap = Math.min(sender.warmup_limit_current, 100);
      if (warmupSentToday.count >= hardCap) {
        continue; // Reached limit
      }

      // Smart volume targeting: aim for 15-20 warmup emails per day
      // Calculate how many emails this cycle should send to stay on track
      const DAILY_WARMUP_TARGET = Math.min(20, hardCap); // Target 20 per day (or hard cap if lower)
      const DAILY_WARMUP_MIN = Math.min(15, hardCap);     // Minimum 15 per day
      const currentHour = new Date().getHours();
      const remainingHours = Math.max(1, 24 - currentHour); // hours left in the day
      const remainingNeeded = Math.max(0, DAILY_WARMUP_MIN - warmupSentToday.count);
      // Cycles remaining (2 cycles per hour since we run every 30min)
      const cyclesRemaining = remainingHours * 2;
      // How many to send this cycle to stay on pace
      const paceTarget = Math.ceil(remainingNeeded / cyclesRemaining);
      // Send at least 1 per cycle if we're behind, with some randomness for natural patterns
      const sendThisCycle = Math.max(paceTarget, warmupSentToday.count < DAILY_WARMUP_TARGET ? 1 : 0);
      
      if (sendThisCycle <= 0) {
        continue; // Already met target for today
      }

      // Send multiple warmup emails this cycle if needed to catch up
      for (let wi = 0; wi < sendThisCycle; wi++) {
        // Re-check limit after each send
        const recheckCount = await db.get(
          "SELECT COUNT(*) as count FROM warmup_history WHERE sender_email = ? AND sent_at >= ?",
          [sender.email, todayStartStr]
        );
        if (recheckCount.count >= hardCap) break;

      // Choose a target: either another active warmup sender (P2P) OR one of the custom seed inboxes
      let targetEmail = '';
      let targetName = 'Friend';

      const eligiblePeers = senders.filter(s => s.id !== sender.id);
      
      // Load custom seeds
      const settings = await db.get("SELECT warmup_seeds FROM autopilot_settings WHERE user_id = ?", [sender.user_id]);
      let customSeeds = [];
      if (settings && settings.warmup_seeds) {
        customSeeds = settings.warmup_seeds
          .split(',')
          .map(s => s.trim())
          .filter(s => s.includes('@'));
      }

      if (eligiblePeers.length > 0 && (customSeeds.length === 0 || Math.random() > 0.4)) {
        // 60% chance to pick another user account (P2P), 40% chance to pick custom seed
        const chosenPeer = eligiblePeers[Math.floor(Math.random() * eligiblePeers.length)];
        targetEmail = chosenPeer.email;
        targetName = chosenPeer.name;
      } else if (customSeeds.length > 0) {
        // Pick custom seed
        targetEmail = customSeeds[Math.floor(Math.random() * customSeeds.length)];
        targetName = 'Colleague';
      } else {
        console.warn(`[Warmup Engine] Sender ${sender.email} has no eligible peer senders or custom warmup seeds configured. Skipping warmup send.`);
        continue;
      }

      // Compile random template
      const temp = warmupTemplates[Math.floor(Math.random() * warmupTemplates.length)];
      let subject = temp.subject
        .replace(/{{recipient_name}}/gi, targetName)
        .replace(/{{sender_name}}/gi, sender.name);
      subject = parseSpintax(subject);

      let body = temp.body
        .replace(/{{recipient_name}}/gi, targetName)
        .replace(/{{sender_name}}/gi, sender.name);
      body = parseSpintax(body);

      const transporter = createTransporter(sender);
      const messageId = `<warmup-${Date.now()}-${Math.random().toString(36).substr(2,9)}@${sender.email.split('@')[1]}>`;

      const mailOptions = {
        from: `"${sender.name}" <${sender.email}>`,
        to: targetEmail,
        subject: subject,
        html: body.replace(/\n/g, '<br>'),
        headers: {
          'X-Email-Sender-Warmup': 'true',
          'X-Warmup-Service': 'true',
          'Message-ID': messageId
        }
      };

      try {
        await transporter.sendMail(mailOptions);
        console.log(`[Warmup Engine] [Outbound] Sent warmup from ${sender.email} to ${targetEmail}`);
        
        // Log in history
        await db.run(
          "INSERT INTO warmup_history (sender_email, recipient_email, subject, message_id, is_reply) VALUES (?, ?, ?, ?, 0)",
          [sender.email, targetEmail, subject, messageId]
        );

        // Update sender totals
        await db.run(`
          UPDATE senders 
          SET sent_count_total = sent_count_total + 1, 
              sent_today_count = COALESCE(sent_today_count, 0) + 1 
          WHERE id = ?
        `, [sender.id]);
      } catch (err) {
        console.warn(`[Warmup Engine] [Outbound] Failed to send from ${sender.email} to ${targetEmail}:`, err.message);
        
        const lowerErr = err.message.toLowerCase();
        const isDailyLimitExceeded = 
          lowerErr.includes('limit exceeded') ||
          lowerErr.includes('daily limit') ||
          lowerErr.includes('sending limit') ||
          lowerErr.includes('daily user sending limit') ||
          lowerErr.includes('550-5.4.5') ||
          lowerErr.includes('550 5.4.5');
        
        if (isDailyLimitExceeded) {
          console.warn(`[Warmup Engine] [Outbound] ⚠️ Daily sending limit reached for sender ${sender.email}. Locking account for 24h.`);
          const nowISO = new Date().toISOString();
          await db.run(`
            UPDATE senders 
            SET sent_today_count = COALESCE(daily_limit, 200),
                last_campaign_completed_at = ?
            WHERE id = ?
          `, [nowISO, sender.id]);
        }

        const isAuthError = 
          lowerErr.includes('authentication failed') ||
          lowerErr.includes('invalid login') ||
          lowerErr.includes('535 authentication failed') ||
          lowerErr.includes('credentials') ||
          lowerErr.includes('username and password not accepted');

        if (isAuthError) {
          console.warn(`[Warmup Engine] [Outbound] ❌ Authentication failed for sender ${sender.email}. Pausing sender account.`);
          await db.run(`
            UPDATE senders 
            SET status = 'paused'
            WHERE id = ?
          `, [sender.id]);
        }
      }

        // Wait between sends (randomized 3-8 seconds for natural appearance)
        await new Promise(r => setTimeout(r, 3000 + Math.random() * 5000));
      } // end inner warmup send loop
    }

  } catch (err) {
    console.error('[Warmup Engine] Fatal error in processP2PWarmup:', err);
  }
}

function getActiveScrapers() {
  return Object.keys(activeScrapers).map(domain => ({
    domain,
    step: activeScrapers[domain] || 'Processing'
  }));
}

module.exports = {
  startWorker,
  testSMTPConnection,
  triggerCampaign,
  scrapeAndVerifyDomainEmail,
  auditSenderDeliverability,
  getActiveScrapers,
  processP2PWarmup
};
