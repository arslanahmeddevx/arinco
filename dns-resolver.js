const dnsModule = require('dns');

// Capture native OS lookup function immediately on import to prevent infinite loops when monkeypatched
const originalLookup = dnsModule.lookup;

const dns = new dnsModule.promises.Resolver();
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (e) {
  console.warn('[DNS] Failed to set custom DNS servers:', e.message);
}

const dnsCache = {};
const recursionCounter = {};

function customLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  
  const cacheKey = hostname.toLowerCase().trim();
  
  // Loop detection
  recursionCounter[cacheKey] = (recursionCounter[cacheKey] || 0) + 1;
  if (recursionCounter[cacheKey] > 5) {
    console.error(`🚨 [DNS Resolver] Recursion detected for hostname: ${hostname}`);
    recursionCounter[cacheKey] = 0;
    const err = new Error('DNS recursion prevented');
    err.code = 'ENOTFOUND';
    callback(err);
    return;
  }
  
  const originalCallback = callback;
  let finished = false;
  
  const timeoutId = setTimeout(() => {
    if (finished) return;
    finished = true;
    console.warn(`⚠️ [DNS Resolver] Timeout resolving ${hostname}`);
    recursionCounter[cacheKey] = Math.max(0, (recursionCounter[cacheKey] || 1) - 1);
    const err = new Error('DNS Timeout');
    err.code = 'ENOTFOUND';
    if (originalCallback) originalCallback(err);
  }, 4000); // 4 seconds timeout

  callback = (err, address, family) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeoutId);
    recursionCounter[cacheKey] = Math.max(0, (recursionCounter[cacheKey] || 1) - 1);
    if (originalCallback) {
      originalCallback(err, address, family);
    }
  };
  
  if (dnsCache[cacheKey]) {
    const cached = dnsCache[cacheKey];
    if (Date.now() < cached.expire) {
      if (options.all) {
        callback(null, cached.addresses.map(addr => ({ address: addr, family: cached.family || 4 })));
      } else {
        callback(null, cached.addresses[0], cached.family || 4);
      }
      return;
    }
  }
  
  const lookupOptions = { ...options };
  const family = lookupOptions.family || 4;
  
  // Identify if hostname is an IP address
  const isIP = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) || hostname.includes(':');
  
  // For local/special hostnames or raw IP addresses, bypass public DNS and call native OS lookup
  if (
    isIP ||
    hostname.toLowerCase() === 'localhost' ||
    !hostname.includes('.') ||
    hostname.toLowerCase().endsWith('.local')
  ) {
    originalLookup(hostname, lookupOptions, callback);
    return;
  }
  
  // Try resolving public hostname via public DNS first (resolve4/resolve6) to bypass OS resolver hangs
  const resolvePromise = family === 6 
    ? dns.resolve6(hostname) 
    : dns.resolve4(hostname);
    
  resolvePromise
    .then((ips) => {
      if (ips && ips.length > 0) {
        // Cache successful lookup
        dnsCache[cacheKey] = {
          addresses: ips,
          family: family,
          expire: Date.now() + 120000 // 2 minutes cache
        };
        
        if (options.all) {
          callback(null, ips.map(addr => ({ address: addr, family })));
        } else {
          callback(null, ips[0], family);
        }
      } else {
        // Fallback to OS lookup if resolution succeeded but returned empty list
        originalLookup(hostname, lookupOptions, callback);
      }
    })
    .catch((err) => {
      // Fallback to OS lookup if public DNS fails
      originalLookup(hostname, lookupOptions, callback);
    });
}

module.exports = {
  customLookup,
  dns
};
