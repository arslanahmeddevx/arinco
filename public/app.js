// API Base URL (Relative path to work seamlessly in both local & hosted environments)
const API_BASE = window.location.origin;

// Globally intercept fetch to attach JWT token to all /api/ requests
const originalFetch = window.originalFetch || window.fetch;
if (!window.originalFetch) {
  window.originalFetch = originalFetch;
}

window.fetch = async function (url, options = {}) {
  const token = localStorage.getItem('aerosend_token');
  
  if (url.includes('/api/') && !url.includes('/api/auth/register') && !url.includes('/api/auth/login') && !url.includes('/api/unsubscribe')) {
    options.headers = options.headers || {};
    if (token) {
      options.headers['Authorization'] = `Bearer ${token}`;
    }
  }
  
  const response = await originalFetch(url, options);
  
  if (url.includes('/api/') && (response.status === 401 || response.status === 403)) {
    if (!url.includes('/api/auth/me')) {
      logout();
    }
  }
  
  return response;
};

// State management
let activeTab = 'dashboard';
let senders = [];
let templates = [];
let campaigns = [];
let googleSheetRows = []; // Cache for fetched Google Sheets CSV rows
let finderBulkResults = []; // Cache for Bulk Scraper
let finderSheetResults = []; // Cache for Google Sheets Scraper
let bulkScrapingActive = false; // Is bulk scraping running?
let sheetScrapingActive = false; // Is sheet scraping running?
let dashboardPollInterval = null;
let currentCampaignLogId = null;
let campaignLogPollInterval = null;
let autopilotPollInterval = null;
let campaignsPollInterval = null;
let selectedMonitorCampaignId = null;

// DOM Elements
const navItems = document.querySelectorAll('.nav-item');
const tabViews = document.querySelectorAll('.tab-view');
const pageTitle = document.getElementById('page-title');
const pageSubtitle = document.getElementById('page-subtitle');
const toastEl = document.getElementById('toast');
let currentUserData = null; // Global user state for profile dropdown

// Auth and Onboarding check
async function checkAuthAndProfile() {
  const token = localStorage.getItem('aerosend_token');
  const authContainer = document.getElementById('auth-container');
  const onboardingContainer = document.getElementById('onboarding-container');

  if (!token) {
    authContainer.classList.remove('hidden');
    onboardingContainer.classList.add('hidden');
    return false;
  }

  try {
    const res = await originalFetch(`${API_BASE}/api/auth/me`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) {
      logout();
      return false;
    }
    
    const user = await res.json();
    currentUserData = user;
    document.getElementById('user-display-name').innerText = user.name;
    const initials = user.name.substring(0, 2).toUpperCase();
    document.getElementById('avatar-circle').innerText = initials;
    // Populate profile dropdown with user data
    const ddAvatar = document.getElementById('dropdown-avatar');
    const ddName = document.getElementById('dropdown-user-name');
    const ddEmail = document.getElementById('dropdown-user-email');
    const ddPlanBadge = document.getElementById('dropdown-plan-badge');
    const ddPlanLabel = document.getElementById('dropdown-plan-label');
    if (ddAvatar) ddAvatar.innerText = initials;
    if (ddName) ddName.innerText = user.name;
    if (ddEmail) ddEmail.innerText = user.email;
    const plan = user.plan || 'free';
    if (ddPlanBadge) {
      ddPlanBadge.innerText = plan.toUpperCase();
      ddPlanBadge.className = 'plan-badge ' + (plan === 'pro' ? 'pro' : plan === 'enterprise' ? 'enterprise' : '');
    }
    if (ddPlanLabel) {
      const planNames = { free: 'Free Plan', pro: 'Pro Plan', enterprise: 'Enterprise' };
      ddPlanLabel.innerText = planNames[plan] || 'Free Plan';
    }
    
    authContainer.classList.add('hidden');
    
    if (user.outreach_type === null) {
      onboardingContainer.classList.remove('hidden');
      return false;
    } else {
      onboardingContainer.classList.add('hidden');
      return true;
    }
  } catch (err) {
    logout();
    return false;
  }
}

function logout() {
  localStorage.removeItem('aerosend_token');
  document.getElementById('user-display-name').innerText = 'Guest';
  document.getElementById('avatar-circle').innerText = 'G';
  document.getElementById('auth-container').classList.remove('hidden');
  document.getElementById('onboarding-container').classList.add('hidden');
  stopLiveStatsSSE();
  if (dashboardPollInterval) clearInterval(dashboardPollInterval);
  if (autopilotPollInterval) clearInterval(autopilotPollInterval);
  if (campaignsPollInterval) clearInterval(campaignsPollInterval);
  if (window.endGuidedTour) window.endGuidedTour();
}

function setupAuthEventListeners() {
  const loginForm = document.getElementById('login-form');
  const signupForm = document.getElementById('signup-form');
  const btnLogout = document.getElementById('btn-logout');
  
  const goToSignup = document.getElementById('go-to-signup');
  const goToLogin = document.getElementById('go-to-login');
  
  goToSignup.addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById('login-section').classList.add('hidden');
    document.getElementById('signup-section').classList.remove('hidden');
    document.getElementById('forgot-password-section').classList.add('hidden');
  });
  
  goToLogin.addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById('signup-section').classList.add('hidden');
    document.getElementById('login-section').classList.remove('hidden');
    document.getElementById('forgot-password-section').classList.add('hidden');
  });

  const goToForgot = document.getElementById('go-to-forgot');
  const goToLoginFromForgot = document.getElementById('go-to-login-from-forgot');
  const forgotForm = document.getElementById('forgot-password-form');

  if (goToForgot) {
    goToForgot.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('login-section').classList.add('hidden');
      document.getElementById('signup-section').classList.add('hidden');
      document.getElementById('forgot-password-section').classList.remove('hidden');
    });
  }

  if (goToLoginFromForgot) {
    goToLoginFromForgot.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('forgot-password-section').classList.add('hidden');
      document.getElementById('signup-section').classList.add('hidden');
      document.getElementById('login-section').classList.remove('hidden');
    });
  }

  if (forgotForm) {
    forgotForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('forgot-email').value;
      const verification = document.getElementById('forgot-verification').value;
      const new_password = document.getElementById('forgot-new-password').value;

      try {
        const res = await originalFetch(`${API_BASE}/api/auth/forgot-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, verification, new_password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Reset failed.');

        showToast('Password reset successfully! Please sign in.');
        
        // Clear inputs and redirect
        document.getElementById('forgot-email').value = '';
        document.getElementById('forgot-verification').value = '';
        document.getElementById('forgot-new-password').value = '';

        document.getElementById('forgot-password-section').classList.add('hidden');
        document.getElementById('login-section').classList.remove('hidden');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
  
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    
    try {
      const res = await originalFetch(`${API_BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Login failed.');
      
      localStorage.setItem('aerosend_token', data.token);
      showToast('Logged in successfully!');
      
      const authPassed = await checkAuthAndProfile();
      if (authPassed) {
        loadAllData();
        switchTab('dashboard');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  signupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('signup-name').value;
    const email = document.getElementById('signup-email').value;
    const password = document.getElementById('signup-password').value;
    
    try {
      const res = await originalFetch(`${API_BASE}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Signup failed.');
      
      localStorage.setItem('aerosend_token', data.token);
      localStorage.setItem('aerosend_tour_completed', 'false');
      showToast('Account registered successfully!');
      
      await checkAuthAndProfile();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  btnLogout.addEventListener('click', () => {
    logout();
    showToast('Logged out successfully.');
  });

  // Onboarding choices
  let selectedOutreachType = null;
  const choiceVendor = document.getElementById('choice-vendor');
  const choiceClient = document.getElementById('choice-client');
  const btnSubmitOnboarding = document.getElementById('btn-submit-onboarding');

  choiceVendor.addEventListener('click', () => {
    selectedOutreachType = 'vendor';
    choiceVendor.classList.add('selected');
    choiceClient.classList.remove('selected');
    btnSubmitOnboarding.removeAttribute('disabled');
  });

  choiceClient.addEventListener('click', () => {
    selectedOutreachType = 'client';
    choiceClient.classList.add('selected');
    choiceVendor.classList.remove('selected');
    btnSubmitOnboarding.removeAttribute('disabled');
  });

  btnSubmitOnboarding.addEventListener('click', async () => {
    if (!selectedOutreachType) return;
    try {
      const res = await fetch(`${API_BASE}/api/users/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outreach_type: selectedOutreachType })
      });
      if (!res.ok) throw new Error('Onboarding failed.');
      showToast('Outreach custom templates loaded successfully!');
      document.getElementById('onboarding-container').classList.add('hidden');
      
      const authPassed = await checkAuthAndProfile();
      if (authPassed) {
        loadAllData();
        switchTab('dashboard');
        startGuidedTour();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// Initialize App
document.addEventListener('DOMContentLoaded', async () => {
  setupNavigation();
  setupAuthEventListeners();
  setupEventListeners();

  // First run auth check
  const authenticated = await checkAuthAndProfile();
  if (authenticated) {
    loadAllData();

    // Check if the user needs to take the tour
    const tourCompleted = localStorage.getItem('aerosend_tour_completed');
    if (tourCompleted === 'false') {
      switchTab('dashboard');
      startGuidedTour();
    } else {
      const lastActiveTab = localStorage.getItem('aerosend_active_tab') || 'dashboard';
      switchTab(lastActiveTab);
    }
  }

  // Tick lockout countdowns every second
  setInterval(tickLockoutClocks, 1000);
});

// Toast notification helper
function showToast(message, type = 'success') {
  toastEl.innerText = message;
  toastEl.className = `toast visible ${type}`;
  
  setTimeout(() => {
    toastEl.classList.remove('visible');
  }, 4000);
}

// Navigation / Tabs Controller
function setupNavigation() {
  navItems.forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const tab = item.getAttribute('data-tab');
      switchTab(tab);
    });
  });
}

function switchTab(tabId) {
  activeTab = tabId;
  localStorage.setItem('aerosend_active_tab', tabId);
  
  // Update sidebar active classes
  navItems.forEach(item => {
    if (item.getAttribute('data-tab') === tabId) {
      item.classList.add('active');
    } else {
      item.classList.remove('active');
    }
  });

  // Switch tab views
  tabViews.forEach(view => {
    if (view.id === `tab-${tabId}`) {
      view.classList.add('active');
    } else {
      view.classList.remove('active');
    }
  });

  // Update dynamic headers
  const headerTitles = {
    dashboard: { title: 'Dashboard Overview', sub: 'Real-time statistics and active bulk mail operations.' },
    campaigns: { title: 'Outreach Campaigns', sub: 'Configure rotation rules and set timer delays.' },
    senders: { title: 'SMTP Senders', sub: 'Configure multiple SMTP email credentials for rotation.' },
    templates: { title: 'Email Templates', sub: 'Create multiple email body variants to avoid spam filters.' },
    finder: { title: 'B2B Email Finder', sub: 'Instantly extract verified contact emails from domain websites.' },
    autopilot: { title: 'Autopilot Outreach Pipeline', sub: 'Set up autonomous lead discovery and drip campaign schedules.' },
    deals: { title: 'CRM Deals Board', sub: 'Track interested prospect replies and auto-reply negotiations.' }
  };

  pageTitle.innerText = headerTitles[tabId].title;
  pageSubtitle.innerText = headerTitles[tabId].sub;

  // Perform view-specific reloads
  if (tabId === 'dashboard') {
    loadDashboardStats();
    startLiveStatsSSE();
  } else {
    stopLiveStatsSSE();
  }
  
  if (tabId === 'deals') {
    loadDeals();
  } else if (tabId === 'senders') {
    loadSenders();
  } else if (tabId === 'templates') {
    loadTemplates();
  } else if (tabId === 'campaigns') {
    loadCampaigns();
    hideCampaignWizard();
    if (campaignsPollInterval) clearInterval(campaignsPollInterval);
    campaignsPollInterval = setInterval(loadCampaigns, 4000);
  } else if (tabId === 'finder') {
    document.getElementById('quick-finder-domain').value = '';
    document.getElementById('quick-finder-result').classList.add('hidden');
    switchFinderSubTab('single');
  } else if (tabId === 'autopilot') {
    loadAutopilotDashboard();
    if (autopilotPollInterval) clearInterval(autopilotPollInterval);
    autopilotPollInterval = setInterval(() => loadAutopilotDashboard(true), 3000);
  }

  // Clear Autopilot polling if navigating away
  if (tabId !== 'autopilot' && autopilotPollInterval) {
    clearInterval(autopilotPollInterval);
    autopilotPollInterval = null;
  }

  // Clear Campaigns polling if navigating away
  if (tabId !== 'campaigns' && campaignsPollInterval) {
    clearInterval(campaignsPollInterval);
    campaignsPollInterval = null;
  }
}

function switchFinderSubTab(subId) {
  // Toggle navigation buttons
  const subNavButtons = document.querySelectorAll('.sub-nav-btn');
  subNavButtons.forEach(btn => {
    if (btn.getAttribute('data-sub') === subId) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });

  // Toggle sub-panels
  const subPanels = document.querySelectorAll('.finder-sub-panel');
  subPanels.forEach(panel => {
    if (panel.id === `finder-sub-${subId}`) {
      panel.classList.remove('hidden');
    } else {
      panel.classList.add('hidden');
    }
  });
}

// Load senders, templates, and campaigns together
async function loadAllData() {
  await Promise.all([
    loadSenders(),
    loadTemplates(),
    loadCampaigns()
  ]);
}

// ==========================================
async function initDashboardStats() {
  loadDashboardStats();
}

async function loadDashboardStats() {
  try {
    const res = await fetch(`${API_BASE}/api/stats`);
    if (!res.ok) throw new Error('Failed to fetch statistics');
    const data = await res.json();
    updateDashboardUIWithStats(data);
  } catch (error) {
    console.error('Error loading stats:', error);
  }
}

function updateDashboardUIWithStats(data) {
  // Update numbers
  document.getElementById('stats-total-sent').innerText = data.emails_sent;
  document.getElementById('stats-active-senders').innerText = data.senders_active;
  document.getElementById('stats-active-campaigns').innerText = data.campaigns_active;
  document.getElementById('stats-failed-sends').innerText = data.emails_failed;
  document.getElementById('stats-total-replied').innerText = data.emails_replied || 0;

  // Live Campaign Monitoring Workspace
  const tabsBar = document.getElementById('monitor-campaign-tabs');
  const workspace = document.getElementById('monitor-workspace');
  const emptyState = document.getElementById('monitor-empty-state');

  if (!data.campaigns || data.campaigns.length === 0) {
    if (tabsBar) tabsBar.innerHTML = `<p class="empty-selection-msg" style="margin: 0; font-size: 0.85rem; color: var(--text-muted); font-style: italic;">No active or completed campaigns found.</p>`;
    if (workspace) workspace.classList.add('hidden');
    if (emptyState) emptyState.classList.remove('hidden');
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');
  if (workspace) workspace.classList.remove('hidden');

  // Auto-select first active or latest campaign if none selected
  const campaignIds = data.campaigns.map(c => c.id);
  if (!selectedMonitorCampaignId || !campaignIds.includes(selectedMonitorCampaignId)) {
    const active = data.campaigns.find(c => c.status === 'active');
    selectedMonitorCampaignId = active ? active.id : data.campaigns[0].id;
  }

  // Render clickable tab pills
  if (tabsBar) {
    tabsBar.innerHTML = data.campaigns.map(c => {
      const isSelected = c.id === selectedMonitorCampaignId;
      const activeClass = isSelected ? 'active' : '';
      
      let statusDot = '<span class="status-indicator" style="background-color: var(--text-muted); width: 8px; height: 8px; border-radius: 50%; display: inline-block;"></span>';
      if (c.status === 'active') {
        statusDot = '<span class="status-indicator online" style="background-color: var(--success); width: 8px; height: 8px; border-radius: 50%; display: inline-block; box-shadow: 0 0 8px var(--success-glow);"></span>';
      } else if (c.status === 'completed') {
        statusDot = '<span style="color: var(--success); font-weight: bold; font-size: 0.85rem;">✓</span>';
      } else if (c.status === 'paused') {
        statusDot = '<span class="status-indicator" style="background-color: var(--warning); width: 8px; height: 8px; border-radius: 50%; display: inline-block;"></span>';
      } else if (c.status === 'scheduled') {
        statusDot = '<span class="status-indicator" style="background-color: #3b82f6; width: 8px; height: 8px; border-radius: 50%; display: inline-block;"></span>';
      }

      const typeLabel = c.is_autopilot === 1 ? '⚡ Auto' : (c.has_metadata > 0 ? '📄 Sheet' : '🔗 Direct');
      const typeColor = c.is_autopilot === 1 ? '#8b5cf6' : (c.has_metadata > 0 ? '#10b981' : '#3b82f6');

      return `
        <button type="button" class="campaign-tab-btn ${isSelected ? 'active' : ''}" onclick="selectMonitorCampaign(${c.id})">
          ${statusDot}
          <span class="campaign-tab-name">${c.name}</span>
          <span class="campaign-tab-badge" style="color: ${typeColor};">${typeLabel}</span>
        </button>
      `;
    }).join('');
  }

  // Render Stats & Progress for selected Campaign
  const activeCamp = data.campaigns.find(c => c.id === selectedMonitorCampaignId);
  if (activeCamp) {
    const processed = activeCamp.sent_recipients + activeCamp.failed_recipients;
    const progressPercent = activeCamp.total_recipients > 0 ? Math.round((processed / activeCamp.total_recipients) * 100) : 0;

    document.getElementById('monitor-progress-text').innerHTML = `Progress: <strong>${processed} / ${activeCamp.total_recipients}</strong> emails processed`;
    document.getElementById('monitor-progress-percent').innerText = `${progressPercent}%`;
    document.getElementById('monitor-progress-bar').style.width = `${progressPercent}%`;

    document.getElementById('monitor-stat-pending').innerText = activeCamp.pending_recipients;
    document.getElementById('monitor-stat-sent').innerText = activeCamp.sent_recipients;
    document.getElementById('monitor-stat-failed').innerText = activeCamp.failed_recipients;
    document.getElementById('monitor-stat-replied').innerText = activeCamp.replied_recipients || 0;

    // Filter recent logs for this campaign in the local pushed stats
    const campaignLogs = (data.logs || []).filter(log => log.campaign_id === selectedMonitorCampaignId);

    const monitorLogsContainer = document.getElementById('monitor-logs');
    if (monitorLogsContainer) {
      if (campaignLogs.length === 0) {
        monitorLogsContainer.innerHTML = `<div class="empty-log-state">No email delivery entries available yet. Launch or resume this campaign to start...</div>`;
      } else {
        monitorLogsContainer.innerHTML = campaignLogs.map(log => {
          const timeStr = new Date(log.sent_at).toLocaleTimeString();
          const statusClass = log.status === 'sent' ? 'sent' : 'failed';
          const statusText = log.status === 'sent' ? 'SENT SUCCESSFULLY' : 'FAILED';
          
          return `
            <div class="log-item ${statusClass}">
              <span class="log-timestamp">[${timeStr}]</span>
              <span class="log-content">
                To: <strong>${log.email}</strong> 
                via <strong>${log.sender_email || 'SMTP'}</strong> (Template: "${log.template_name || 'default'}"). 
                Status: <strong>${statusText}</strong>
                ${log.error_message ? `<span class="log-error">Error details: ${log.error_message}</span>` : ''}
              </span>
            </div>
          `;
        }).join('');
      }
    }
  }
}

function selectMonitorCampaign(id) {
  selectedMonitorCampaignId = id;
  loadDashboardStats();
}

let liveStatsEventSource = null;

function startLiveStatsSSE() {
  if (liveStatsEventSource) {
    liveStatsEventSource.close();
    liveStatsEventSource = null;
  }

  const token = localStorage.getItem('aerosend_token');
  if (!token) return;

  liveStatsEventSource = new EventSource(`${API_BASE}/api/live-stats?token=${token}`);

  liveStatsEventSource.onmessage = function (event) {
    try {
      const data = JSON.parse(event.data);
      updateDashboardUIWithStats(data);
    } catch (e) {
      console.error('[SSE Parse Error]', e);
    }
  };

  liveStatsEventSource.onerror = function (err) {
    console.warn('[SSE Connection Error], falling back to polling.');
    liveStatsEventSource.close();
    liveStatsEventSource = null;
    
    // Fallback to traditional polling if SSE fails
    if (dashboardPollInterval) clearInterval(dashboardPollInterval);
    dashboardPollInterval = setInterval(loadDashboardStats, 4000);
  };
}

function stopLiveStatsSSE() {
  if (liveStatsEventSource) {
    liveStatsEventSource.close();
    liveStatsEventSource = null;
  }
}

// ==========================================
// 6. CRM DEALS BOARD CONTROLLER
// ==========================================
async function loadDeals() {
  try {
    const res = await fetch(`${API_BASE}/api/deals`);
    if (!res.ok) throw new Error();
    const deals = await res.json();
    renderDeals(deals);
  } catch (error) {
    showToast('Failed to load deals.', 'error');
  }
}

function renderDeals(deals) {
  const statuses = ['interested', 'negotiating', 'closed', 'rejected'];
  
  // Initialize containers & count badges
  statuses.forEach(status => {
    const container = document.getElementById(`deals-list-${status}`);
    const badge = document.getElementById(`deal-count-${status}`);
    if (container) container.innerHTML = '';
    if (badge) badge.innerText = '0';
  });

  const filteredDeals = deals || [];
  
  // Group deals by status
  const grouped = {
    interested: [],
    negotiating: [],
    closed: [],
    rejected: []
  };

  filteredDeals.forEach(deal => {
    if (grouped[deal.status]) {
      grouped[deal.status].push(deal);
    } else {
      grouped.interested.push(deal); // fallback
    }
  });

  // Render cards
  statuses.forEach(status => {
    const container = document.getElementById(`deals-list-${status}`);
    const badge = document.getElementById(`deal-count-${status}`);
    const list = grouped[status];
    
    if (badge) badge.innerText = list.length;
    
    if (!container) return;

    if (list.length === 0) {
      container.innerHTML = `<p style="text-align: center; color: var(--text-muted); font-size: 0.8rem; font-style: italic; padding: 1rem 0;">No items</p>`;
      return;
    }

    container.innerHTML = list.map(deal => {
      const dateStr = new Date(deal.created_at).toLocaleDateString();
      
      // Select dropdown choices for status update
      const statusOptions = statuses.map(s => {
        const selected = s === deal.status ? 'selected' : '';
        const labels = { interested: 'Interested', negotiating: 'Negotiating', closed: 'Closed Won', rejected: 'Rejected' };
        return `<option value="${s}" ${selected}>${labels[s]}</option>`;
      }).join('');

      return `
        <div class="deal-card" style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: 12px; padding: 1rem; display: flex; flex-direction: column; gap: 0.75rem; transition: var(--transition-fast);">
          <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 0.5rem;">
            <strong style="color: #fff; font-size: 0.85rem; word-break: break-all;">${deal.lead_email}</strong>
            <span style="font-size: 0.7rem; color: var(--text-muted); font-weight: 500;">${dateStr}</span>
          </div>
          
          <div style="font-size: 0.75rem; color: var(--text-secondary);">
            Campaign: <strong style="color: var(--primary);">${deal.campaign_name || 'Autopilot'}</strong>
          </div>

          ${deal.notes ? `
            <div style="font-size: 0.75rem; color: var(--text-muted); background: rgba(0,0,0,0.1); padding: 0.5rem; border-radius: 6px; line-height: 1.35; max-height: 80px; overflow-y: auto;">
              ${deal.notes}
            </div>
          ` : ''}

          <!-- Deal Value Input -->
          <div style="display: flex; align-items: center; gap: 0.5rem; border-top: 1px solid rgba(255,255,255,0.03); padding-top: 0.5rem;">
            <span style="font-size: 0.75rem; color: var(--text-secondary);">Value:</span>
            <input type="number" class="deal-value-input" value="${deal.deal_value || ''}" placeholder="Value ($)" onchange="updateDeal(${deal.id}, 'deal_value', this.value)" style="padding: 0.25rem 0.5rem; font-size: 0.75rem; background: rgba(0,0,0,0.2); border: 1px solid var(--border-color); border-radius: 6px; width: 70px; color: #fff; height: auto;">
            
            <span style="font-size: 0.75rem; color: var(--text-secondary); margin-left: auto;">Status:</span>
            <select class="deal-status-select" onchange="updateDeal(${deal.id}, 'status', this.value)" style="padding: 0.25rem 0.5rem; font-size: 0.75rem; background: rgba(0,0,0,0.2); border: 1px solid var(--border-color); border-radius: 6px; color: #fff; width: auto; height: auto; cursor: pointer;">
              ${statusOptions}
            </select>
          </div>

          <!-- Add Note area -->
          <div style="display: flex; gap: 0.35rem; align-items: center;">
            <input type="text" placeholder="Add note..." class="deal-note-input" style="flex-grow: 1; padding: 0.25rem 0.5rem; font-size: 0.75rem; background: rgba(0,0,0,0.2); border: 1px solid var(--border-color); border-radius: 6px; color: #fff; height: auto;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="addDealNote(${deal.id}, this)" style="padding: 0.25rem 0.5rem; font-size: 0.75rem; height: auto;">Add</button>
          </div>
        </div>
      `;
    }).join('');
  });
}

async function updateDeal(dealId, field, value) {
  try {
    const payload = {};
    payload[field] = value;

    const res = await fetch(`${API_BASE}/api/deals/${dealId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error();
    showToast('Deal updated.');
    loadDeals();
  } catch (e) {
    showToast('Failed to update deal.', 'error');
  }
}

async function addDealNote(dealId, buttonEl) {
  const input = buttonEl.previousElementSibling;
  const noteText = input.value.trim();
  if (!noteText) return;

  try {
    // Fetch current notes first
    const dealsRes = await fetch(`${API_BASE}/api/deals`);
    const deals = await dealsRes.json();
    const currentDeal = deals.find(d => d.id === dealId);
    
    let newNotes = noteText;
    if (currentDeal && currentDeal.notes) {
      newNotes = currentDeal.notes + `\n[${new Date().toLocaleDateString()}] ${noteText}`;
    } else {
      newNotes = `[${new Date().toLocaleDateString()}] ${noteText}`;
    }

    const res = await fetch(`${API_BASE}/api/deals/${dealId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: newNotes })
    });
    if (!res.ok) throw new Error();
    input.value = '';
    showToast('Note added.');
    loadDeals();
  } catch (e) {
    showToast('Failed to add note.', 'error');
  }
}

window.updateDeal = updateDeal;
window.addDealNote = addDealNote;

// ==========================================
// 2. SMTP SENDERS CONTROLLER
// ==========================================
async function loadSenders() {
  try {
    let autopilotSettings = null;
    try {
      const resSettings = await fetch(`${API_BASE}/api/autopilot/settings`);
      if (resSettings.ok) {
        const settingsData = await resSettings.json();
        autopilotSettings = settingsData.settings;
      }
    } catch (e) {
      console.warn('Failed to load autopilot settings for senders staggered schedule:', e);
    }

    const res = await fetch(`${API_BASE}/api/senders`);
    if (!res.ok) throw new Error();
    senders = await res.json();
    renderSenders(autopilotSettings);
  } catch (error) {
    showToast('Failed to load SMTP senders.', 'error');
  }
}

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

function renderSenders(autopilotSettings = null) {
  const container = document.getElementById('senders-list');
  if (senders.length === 0) {
    container.innerHTML = `<p class="empty-grid-msg">No SMTP Senders configured yet. Setup a sender to start.</p>`;
    return;
  }

  container.innerHTML = senders.map(sender => {
    const statusClass = sender.status === 'active' ? 'status-verified' : 'status-unverified';
    
    // Parse Deliverability Audit
    let auditHtml = '';
    if (sender.last_audit_result) {
      try {
        const audit = JSON.parse(sender.last_audit_result);
        const scoreColor = audit.score >= 80 ? '#10b981' : audit.score >= 50 ? '#f59e0b' : '#ef4444';
        const mxStatusClass = audit.mx?.valid ? 'badge-success' : 'badge-danger';
        const spfStatusClass = audit.spf?.valid ? 'badge-success' : 'badge-danger';
        const dkimStatusClass = audit.dkim?.valid ? 'badge-success' : 'badge-danger';
        const dmarcStatusClass = audit.dmarc?.valid ? 'badge-success' : 'badge-danger';
        
        auditHtml = `
          <div class="audit-badge-container" style="margin-top: 0.5rem; display: flex; flex-direction: column; gap: 0.25rem;">
            <div style="display: flex; justify-content: space-between; align-items: center;">
              <span class="audit-mini-badge" style="background: ${scoreColor}15; color: ${scoreColor}; font-weight: 700;">Score: ${audit.score}/100</span>
              <span style="font-size: 0.7rem; color: var(--text-muted);" onclick="runSenderAudit(${sender.id}, this)">🔄 Retest</span>
            </div>
            <div class="audit-details-row" style="display: flex; gap: 0.35rem; font-size: 0.65rem; margin-top: 0.1rem;">
              <span class="audit-check-tag ${mxStatusClass}">MX</span>
              <span class="audit-check-tag ${spfStatusClass}">SPF</span>
              <span class="audit-check-tag ${dkimStatusClass}">DKIM</span>
              <span class="audit-check-tag ${dmarcStatusClass}">DMARC</span>
            </div>
          </div>
        `;
      } catch (e) {
        console.error('Error parsing last_audit_result for sender', sender.id, e);
      }
    } else {
      auditHtml = `
        <div class="audit-badge-container" style="margin-top: 0.5rem;">
          <span class="audit-mini-badge warning" style="cursor: pointer;" onclick="runSenderAudit(${sender.id}, this)">Health Check Pending</span>
        </div>
      `;
    }

    // Parse Lockdown Clock & Schedule
    let lockoutHtml = '';
    let scheduleHtml = '';
    
    if (autopilotSettings && autopilotSettings.active === 1 && sender.status === 'active') {
      const [startHour, startMin] = (autopilotSettings.daily_start_time || '01:00').split(':').map(Number);
      const now = new Date();
      
      // Calculate next daily start time (e.g. tomorrow's 1:00 AM)
      let nextStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), startHour, startMin, 0);
      if (now >= nextStart) {
        nextStart.setDate(nextStart.getDate() + 1);
      }
      
      const maxConcurrency = autopilotSettings.max_concurrent_senders || 1;
      
      if (sender.last_campaign_completed_at) {
        // Sender has already completed their campaign today, locked until next daily cycle (tomorrow 1 AM)
        const diffMs = nextStart.getTime() - now.getTime();
        const diffHours = Math.floor(diffMs / (3600 * 1000));
        const diffMins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));
        const diffSecs = Math.floor((diffMs % (60 * 1000)) / 1000);
        
        lockoutHtml = `
          <div class="sender-lockout-banner" data-expires="${nextStart.getTime()}" style="margin-top: 0.75rem;">
            <span>🔒 Lockout: Next Daily Cycle</span>
            <span class="sender-lockout-clock">${String(diffHours).padStart(2, '0')}:${String(diffMins).padStart(2, '0')}:${String(diffSecs).padStart(2, '0')}</span>
          </div>
        `;
      } else {
        // Sender is eligible to run
        const isWindowActive = isWithinSendingWindow(autopilotSettings);
        
        if (!isWindowActive) {
          // Outside daily sending window
          // Find the active, unlocked senders list to see who is first in sequence
          const activeSendersList = senders.filter(s => s.status === 'active' && !s.last_campaign_completed_at).sort((a,b) => a.id - b.id);
          const senderIndex = activeSendersList.findIndex(s => s.id === sender.id);
          
          if (senderIndex >= 0 && senderIndex < maxConcurrency) {
            // First in sequence starts exactly at 1:00 AM tomorrow
            const diffMs = nextStart.getTime() - now.getTime();
            const diffHours = Math.floor(diffMs / (3600 * 1000));
            const diffMins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));
            const diffSecs = Math.floor((diffMs % (60 * 1000)) / 1000);
            const targetTimeStr = `${String(startHour).padStart(2, '0')}:${String(startMin).padStart(2, '0')}`;
            
            scheduleHtml = `
              <div class="sender-schedule-banner" data-expires="${nextStart.getTime()}" style="margin-top: 0.75rem; background: rgba(139, 92, 246, 0.08); border: 1px solid rgba(139, 92, 246, 0.15); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                <span>⏰ Next Send: <strong style="color: var(--primary);">${targetTimeStr} (Tomorrow)</strong></span>
                <span class="sender-schedule-clock" style="font-family: monospace; font-weight: 700; color: #10b981;">${String(diffHours).padStart(2, '0')}:${String(diffMins).padStart(2, '0')}:${String(diffSecs).padStart(2, '0')}</span>
              </div>
            `;
          } else if (senderIndex >= maxConcurrency) {
            // Further in sequence are queued to run after previous completes
            const prevSender = activeSendersList[senderIndex - 1];
            scheduleHtml = `
              <div class="sender-schedule-banner" style="margin-top: 0.75rem; background: rgba(255, 255, 255, 0.02); border: 1px solid rgba(255, 255, 255, 0.08); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                <span>⏰ Next Send: <strong style="color: var(--text-secondary);">Queued (Sequence #${senderIndex + 1})</strong></span>
                <span style="font-size: 0.75rem; color: var(--text-muted);" title="Starts after prior campaigns finish">Queued</span>
              </div>
            `;
          }
        } else {
          // Inside sending window, sequential order!
          const activeSendersList = senders.filter(s => s.status === 'active' && !s.last_campaign_completed_at).sort((a,b) => a.id - b.id);
          const senderIndex = activeSendersList.findIndex(s => s.id === sender.id);
          
          if (sender.active_campaign_count > 0) {
            scheduleHtml = `
              <div class="sender-schedule-banner" style="margin-top: 0.75rem; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.15); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                <span>⏰ Next Send: <strong style="color: #10b981;">Ready / Sending</strong></span>
                <span class="sender-schedule-clock" style="font-family: monospace; font-weight: 700; color: #10b981;">Active</span>
              </div>
            `;
          } else if (senderIndex >= 0 && senderIndex < maxConcurrency) {
            // Find if there is an active 30-min break
            let lastCompletedTime = null;
            for (const s of senders) {
              if (s.last_campaign_completed_at) {
                const t = new Date(s.last_campaign_completed_at).getTime();
                if (!lastCompletedTime || t > lastCompletedTime) {
                  lastCompletedTime = t;
                }
              }
            }
            
            let breakExpiry = 0;
            if (lastCompletedTime) {
              const elapsed = now.getTime() - lastCompletedTime;
              if (elapsed < 30 * 60 * 1000) {
                breakExpiry = lastCompletedTime + 30 * 60 * 1000;
              }
            }
            
            // Only show "Break Active" countdown for the FIRST idle sender in the concurrency list.
            const idleSenders = activeSendersList.filter(s => !(s.active_campaign_count > 0));
            const isFirstIdle = idleSenders.length > 0 && idleSenders[0].id === sender.id;
            
            if (breakExpiry > 0 && isFirstIdle) {
              const diffMs = breakExpiry - now.getTime();
              const diffHours = Math.floor(diffMs / (3600 * 1000));
              const diffMins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));
              const diffSecs = Math.floor((diffMs % (60 * 1000)) / 1000);
              
              scheduleHtml = `
                <div class="sender-schedule-banner" data-expires="${breakExpiry}" style="margin-top: 0.75rem; background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.15); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                  <span>⏰ Next Send: <strong style="color: #f59e0b;">Break Active</strong></span>
                  <span class="sender-schedule-clock" style="font-family: monospace; font-weight: 700; color: #f59e0b;">${String(diffHours).padStart(2, '0')}:${String(diffMins).padStart(2, '0')}:${String(diffSecs).padStart(2, '0')}</span>
                </div>
              `;
            } else {
              scheduleHtml = `
                <div class="sender-schedule-banner" style="margin-top: 0.75rem; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.15); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                  <span>⏰ Next Send: <strong style="color: #10b981;">Ready / Sending</strong></span>
                  <span class="sender-schedule-clock" style="font-family: monospace; font-weight: 700; color: #10b981;">Active</span>
                </div>
              `;
            }
          } else {
            scheduleHtml = `
              <div class="sender-schedule-banner" style="margin-top: 0.75rem; background: rgba(255, 255, 255, 0.02); border: 1px solid rgba(255, 255, 255, 0.08); padding: 0.5rem; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
                <span>⏰ Next Send: <strong style="color: var(--text-secondary);">Waiting in Queue</strong></span>
                <span style="font-size: 0.75rem; color: var(--text-muted);">Queued</span>
              </div>
            `;
          }
        }
      }
    }

    // Warmup Status Block with Progress Bar
    const warmupBadgeClass = sender.warmup_active === 1 ? 'active' : 'inactive';
    const warmupBadgeText = sender.warmup_active === 1 ? 'Warmup Active' : 'Warmup Off';
    const warmupSentToday = sender.warmup_sent_today || 0;
    const warmupDailyTarget = Math.min(20, sender.warmup_limit_current || 20);
    const warmupPct = Math.min(100, Math.round((warmupSentToday / warmupDailyTarget) * 100));
    const warmupBarColor = warmupPct >= 100 ? '#10b981' : warmupPct >= 50 ? '#f59e0b' : '#8b5cf6';

    let warmupProgressHtml = '';
    if (sender.warmup_active === 1) {
      warmupProgressHtml = `
        <div style="margin-top: 0.5rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.72rem; color: var(--text-secondary); margin-bottom: 0.25rem;">
            <span>📨 Today: <strong style="color: var(--text-primary);">${warmupSentToday}</strong> / ${warmupDailyTarget}</span>
            <span style="font-weight: 700; color: ${warmupBarColor};">${warmupPct}%</span>
          </div>
          <div style="width: 100%; height: 6px; background: rgba(255,255,255,0.06); border-radius: 3px; overflow: hidden;">
            <div style="width: ${warmupPct}%; height: 100%; background: ${warmupBarColor}; border-radius: 3px; transition: width 0.5s ease;"></div>
          </div>
        </div>
      `;
    }

    const warmupHtml = `
      <div class="sender-warmup-status-box" style="margin-top: 0.75rem;">
        <div>
          <span class="warmup-indicator-badge ${warmupBadgeClass}">${warmupBadgeText}</span>
          ${sender.warmup_active === 1 ? `<span style="margin-left: 0.35rem; color: var(--text-secondary); font-weight:700;">Limit: ${sender.warmup_limit_current} (+${sender.warmup_increment_daily}/d)</span>` : ''}
        </div>
        <button class="btn-card-action" onclick="openWarmupModal(${sender.id}, ${sender.warmup_active}, ${sender.warmup_limit_current}, ${sender.warmup_increment_daily})" style="padding: 0.25rem 0.5rem; height: auto; font-size: 0.7rem; border-radius: 6px; background: rgba(255,255,255,0.03);" title="Configure Warmup settings" type="button">
          ⚙ Config
        </button>
      </div>
      ${warmupProgressHtml}
    `;


    return `
      <div class="sender-card">
        <div class="card-header">
          <div class="card-title">
            <h3>${sender.name}</h3>
            <span class="card-subtitle">${sender.email}</span>
          </div>
          <span class="card-badge ${statusClass}">${sender.status}</span>
        </div>
        <div class="card-body" style="padding-top: 0.75rem; padding-bottom: 0.75rem;">
          <p><strong>Host:</strong> ${sender.host}:${sender.port}</p>
          <p><strong>Secure Connection:</strong> ${sender.secure === 1 ? 'SSL/TLS (Secure)' : 'Non-SSL'}</p>
          ${auditHtml}
          ${lockoutHtml}
          ${scheduleHtml}
          ${warmupHtml}
        </div>
        <div class="card-meta-row">
          <div class="meta-item">
            <span class="meta-label">Daily Limit</span>
            <span class="meta-value">${sender.daily_limit || 200}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Sent Today</span>
            <span class="meta-value" style="color: #f59e0b;">${sender.sent_today_count || 0}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Total Sent</span>
            <span class="meta-value">${sender.sent_count_total}</span>
          </div>
        </div>
        <div class="card-actions">
          <button class="btn btn-secondary btn-sm" onclick="runSenderAudit(${sender.id}, this)" style="padding: 0.4rem 0.85rem; font-size: 0.75rem; display: flex; align-items: center; gap: 0.25rem;">
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
            Audit Health
          </button>
          <button class="btn-card-action" onclick="toggleSenderStatus(${sender.id}, '${sender.status}')" title="Toggle Active Status">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
          </button>
          <button class="btn-card-action delete" onclick="deleteSender(${sender.id})" title="Delete SMTP Account">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

async function deleteSender(id) {
  if (!confirm('Are you sure you want to delete this SMTP account?')) return;
  try {
    const res = await fetch(`${API_BASE}/api/senders/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    showToast('SMTP Sender account deleted.');
    loadSenders();
  } catch (error) {
    showToast('Failed to delete sender account.', 'error');
  }
}

async function toggleSenderStatus(id, currentStatus) {
  const newStatus = currentStatus === 'active' ? 'inactive' : 'active';
  try {
    const res = await fetch(`${API_BASE}/api/senders/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    if (!res.ok) throw new Error();
    showToast(`Sender status updated to ${newStatus}.`);
    loadSenders();
  } catch (error) {
    showToast('Failed to update sender status.', 'error');
  }
}

// ==========================================
// 3. EMAIL TEMPLATES CONTROLLER
// ==========================================
async function loadTemplates() {
  try {
    const res = await fetch(`${API_BASE}/api/templates`);
    if (!res.ok) throw new Error();
    templates = await res.json();
    renderTemplates();
  } catch (error) {
    showToast('Failed to load email templates.', 'error');
  }
}

function renderTemplates() {
  const container = document.getElementById('templates-list');
  if (templates.length === 0) {
    container.innerHTML = `<p class="empty-grid-msg">No templates created yet. Setup a template to start.</p>`;
    return;
  }

  container.innerHTML = templates.map(template => {
    // Strip HTML for card body preview
    const cleanBody = template.body.replace(/<\/?[^>]+(>|$)/g, "").substring(0, 120);
    const isOfficial = template.is_official === 1;
    const badgeHtml = isOfficial ? `<span class="badge badge-official" style="margin-left: 0.5rem; font-size: 0.65rem; padding: 0.15rem 0.4rem; vertical-align: middle;">Official</span>` : '';
    const actionsHtml = isOfficial ? `
      <span style="font-size: 0.75rem; color: var(--text-muted); font-style: italic; padding: 0.5rem 0;">Read-Only Locked</span>
    ` : `
      <button class="btn-card-action" onclick="editTemplate(${template.id})" title="Edit Template">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
      </button>
      <button class="btn-card-action delete" onclick="deleteTemplate(${template.id})" title="Delete Template">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
      </button>
    `;

    return `
      <div class="template-card">
        <div class="card-header" style="flex-direction: column; align-items: stretch; gap: 0.25rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; width: 100%;">
            <h3 style="margin: 0; font-size: 1.1rem; color: #fff;">${template.name}</h3>
            ${badgeHtml}
          </div>
          <span class="card-subtitle" style="margin-top: 0.25rem;">Subject: ${template.subject}</span>
        </div>
        <div class="card-body">
          <p class="template-preview">${cleanBody}...</p>
        </div>
        <div class="card-actions" style="justify-content: flex-end; width: 100%; border-top: 1px solid var(--border-color); padding-top: 0.75rem; margin-top: 0.75rem;">
          ${actionsHtml}
        </div>
      </div>
    `;
  }).join('');
}

async function deleteTemplate(id) {
  if (!confirm('Are you sure you want to delete this email template?')) return;
  try {
    const res = await fetch(`${API_BASE}/api/templates/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    showToast('Template deleted.');
    loadTemplates();
  } catch (error) {
    showToast('Failed to delete email template.', 'error');
  }
}

function editTemplate(id) {
  const t = templates.find(temp => temp.id === id);
  if (!t) return;

  document.getElementById('template-id').value = t.id;
  document.getElementById('template-name').value = t.name;
  document.getElementById('template-subject').value = t.subject;
  document.getElementById('template-body').value = t.body;

  document.getElementById('template-form-title').innerText = 'Edit Email Template';
  document.getElementById('template-form-panel').classList.remove('hidden');
  
  // Trigger spam risk audit immediately
  analyzeTemplateSpam();

  // Scroll to template form
  document.getElementById('template-form-panel').scrollIntoView({ behavior: 'smooth' });
}

// ==========================================
// 4. CAMPAIGNS CONTROLLER
// ==========================================
async function loadCampaigns() {
  try {
    const res = await fetch(`${API_BASE}/api/campaigns`);
    if (!res.ok) throw new Error();
    campaigns = await res.json();
    renderCampaigns();
  } catch (error) {
    showToast('Failed to load campaigns.', 'error');
  }
}

function renderCampaigns() {
  const container = document.getElementById('campaigns-grid');
  if (campaigns.length === 0) {
    container.innerHTML = `<p class="empty-grid-msg">No campaigns created yet. Click "Create Campaign" to start.</p>`;
    return;
  }

  container.innerHTML = campaigns.map(c => {
    // Calculate progress percentage
    const processed = c.sent_recipients + c.failed_recipients;
    const progressPercent = c.total_recipients > 0 ? Math.round((processed / c.total_recipients) * 100) : 0;
    
    // Status Badge
    let statusClass = 'draft';
    if (c.status === 'active') statusClass = 'active';
    else if (c.status === 'paused') statusClass = 'paused';
    else if (c.status === 'completed') statusClass = 'completed';
    else if (c.status === 'scheduled') statusClass = 'scheduled';

    const isRunningOrPaused = ['active', 'paused'].includes(c.status);

    return `
      <div class="campaign-card ${c.status === 'active' ? 'active-running' : ''}">
        <div class="card-header">
          <div class="card-title" style="width: calc(100% - 110px);">
            <h3>${c.name}</h3>
            <span class="card-subtitle">Delay: ${c.delay_min}-${c.delay_max}s</span>
            <span class="card-subtitle" style="display: block; margin-top: 0.25rem; font-weight: 600; color: var(--primary); word-break: break-all; font-size: 0.75rem;">From: ${c.sender_emails || 'SMTP Rotation'}</span>
          </div>
          <span class="campaign-badge ${statusClass}">${c.status}</span>
        </div>
        
        <div class="card-body">
          <div class="campaign-progress-container">
            <div class="progress-header">
              <span>Progress</span>
              <span>${progressPercent}%</span>
            </div>
            <div class="progress-bar-bg">
              <div class="progress-bar-fill" style="width: ${progressPercent}%"></div>
            </div>
          </div>
        </div>

        <div class="card-meta-row">
          <div class="meta-item">
            <span class="meta-label">Pending</span>
            <span class="meta-value">${c.pending_recipients}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Sent</span>
            <span class="meta-value text-green">${c.sent_recipients}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Failed</span>
            <span class="meta-value text-red">${c.failed_recipients}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">Replies</span>
            <span class="meta-value" style="color: #f59e0b; font-weight: 700;">${c.replied_recipients || 0}</span>
          </div>
        </div>

        <div class="card-actions" style="display: flex; gap: 0.5rem; align-items: center; justify-content: flex-end; width: 100%;">
          <!-- Export Verified Sheet -->
          <button class="btn-card-action" onclick="exportCampaignSheet(${c.id})" title="Download Verified Campaign Sheet (CSV)" style="margin-right: auto;">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </button>

          <!-- Logs button -->
          <button class="btn-card-action" onclick="openCampaignLogsModal(${c.id})" title="View Live Campaign Logs">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
          </button>
          
          <!-- Pause/Stop/Resume Actions -->
          ${c.status === 'active' ? `
            <button class="btn btn-warning btn-sm" onclick="toggleCampaignStatus(${c.id}, 'active')" style="font-size: 0.75rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.3rem; height: auto; font-weight: 700; border-radius: 8px;" title="Pause Campaign">
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg> Pause
            </button>
            <button class="btn btn-danger btn-sm" onclick="stopCampaign(${c.id})" style="font-size: 0.75rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.3rem; height: auto; font-weight: 700; border-radius: 8px;" title="Stop Campaign">
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/></svg> Stop
            </button>
          ` : ''}
          ${c.status === 'paused' ? `
            <button class="btn btn-primary btn-sm" onclick="toggleCampaignStatus(${c.id}, 'paused')" style="font-size: 0.75rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.3rem; height: auto; font-weight: 700; border-radius: 8px;" title="Resume Campaign">
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg> Resume
            </button>
          ` : ''}
          ${c.status === 'scheduled' ? `
            <button class="btn btn-danger btn-sm" onclick="stopCampaign(${c.id})" style="font-size: 0.75rem; padding: 0.45rem 0.85rem; display: inline-flex; align-items: center; gap: 0.3rem; height: auto; font-weight: 700; border-radius: 8px;" title="Stop Scheduled Campaign">
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/></svg> Stop
            </button>
          ` : ''}

 
          <!-- Delete -->
          <button class="btn-card-action delete" onclick="deleteCampaign(${c.id})" title="Delete Campaign">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function exportCampaignSheet(id) {
  window.open(`${API_BASE}/api/campaigns/${id}/export`, '_blank');
  showToast('Downloading verified campaign sheet CSV...');
}

async function deleteCampaign(id) {
  if (!confirm('Are you sure you want to delete this campaign? This will remove all its progress history.')) return;
  try {
    const res = await fetch(`${API_BASE}/api/campaigns/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    showToast('Campaign deleted.');
    loadCampaigns();
  } catch (error) {
    showToast('Failed to delete campaign.', 'error');
  }
}

async function toggleCampaignStatus(id, currentStatus) {
  const newStatus = currentStatus === 'active' ? 'paused' : 'active';
  try {
    const res = await fetch(`${API_BASE}/api/campaigns/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    showToast(`Campaign status updated to ${newStatus}.`);
    loadCampaigns();
  } catch (error) {
    showToast(error.message || 'Failed to update campaign status.', 'error');
  }
}

async function stopCampaign(id) {
  try {
    const res = await fetch(`${API_BASE}/api/campaigns/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    showToast('Campaign stopped successfully.');
    loadCampaigns();
  } catch (error) {
    showToast(error.message || 'Failed to stop campaign.', 'error');
  }
}

// Campaign Specific Logs Modal Stream
async function openCampaignLogsModal(campaignId) {
  currentCampaignLogId = campaignId;
  const modal = document.getElementById('campaign-logs-modal');
  modal.classList.remove('hidden');
  
  // Render logs immediately
  await loadCampaignLogs();
  
  // Set polling interval for live logs updating while modal is open
  campaignLogPollInterval = setInterval(loadCampaignLogs, 2500);
}

function closeCampaignLogsModal() {
  document.getElementById('campaign-logs-modal').classList.add('hidden');
  clearInterval(campaignLogPollInterval);
  campaignLogPollInterval = null;
  currentCampaignLogId = null;
}

async function loadCampaignLogs() {
  if (!currentCampaignLogId) return;

  try {
    // 1. Fetch Stats & Details
    const detailsRes = await fetch(`${API_BASE}/api/campaigns/${currentCampaignLogId}`);
    if (!detailsRes.ok) throw new Error();
    const details = await detailsRes.json();
    
    document.getElementById('modal-campaign-title').innerText = details.campaign.name;
    document.getElementById('modal-stat-pending').innerText = details.campaign.pending_recipients;
    document.getElementById('modal-stat-sent').innerText = details.campaign.sent_recipients;
    document.getElementById('modal-stat-failed').innerText = details.campaign.failed_recipients;

    // 2. Fetch specific logs
    const logsRes = await fetch(`${API_BASE}/api/campaigns/${currentCampaignLogId}/logs`);
    if (!logsRes.ok) throw new Error();
    const logs = await logsRes.json();

    const container = document.getElementById('modal-logs-box');
    if (logs.length === 0) {
      container.innerHTML = `<div class="empty-log-state">No email delivery entries yet. Wait a few moments as the queue begins...</div>`;
      return;
    }

    container.innerHTML = logs.map(log => {
      const timeStr = new Date(log.sent_at).toLocaleTimeString();
      const statusClass = log.status === 'sent' ? 'sent' : 'failed';
      const statusText = log.status === 'sent' ? 'SENT SUCCESSFULLY' : 'FAILED';
      
      return `
        <div class="log-item ${statusClass}">
          <span class="log-timestamp">[${timeStr}]</span>
          <span class="log-content">
            To: <strong>${log.email}</strong> 
            via <strong>${log.sender_email || 'SMTP'}</strong> (Template: "${log.template_name || 'default'}"). 
            Status: <strong>${statusText}</strong>
            ${log.error_message ? `<span class="log-error">Error: ${log.error_message}</span>` : ''}
          </span>
        </div>
      `;
    }).join('');

  } catch (error) {
    console.error('Error loading campaign logs:', error);
  }
}

// ==========================================
// 5. EVENT LISTENERS SETUP & WIZARDS
// ==========================================
function setupEventListeners() {
  // Wizard Launch triggers
  document.getElementById('btn-show-campaign-wizard').addEventListener('click', showCampaignWizard);
  document.getElementById('btn-close-campaign-wizard').addEventListener('click', hideCampaignWizard);

  document.getElementById('btn-show-sender-form').addEventListener('click', () => {
    document.getElementById('sender-form').reset();
    document.getElementById('sender-form-panel').classList.remove('hidden');
  });
  document.getElementById('btn-close-sender-form').addEventListener('click', () => {
    document.getElementById('sender-form-panel').classList.add('hidden');
  });

  document.getElementById('btn-show-template-form').addEventListener('click', () => {
    document.getElementById('template-id').value = '';
    document.getElementById('template-form-title').innerText = 'Create Email Template';
    document.getElementById('template-form').reset();
    document.getElementById('template-form-panel').classList.remove('hidden');
  });
  document.getElementById('btn-close-template-form').addEventListener('click', () => {
    document.getElementById('template-form-panel').classList.add('hidden');
  });

  // Modal close triggers
  document.getElementById('btn-close-modal').addEventListener('click', closeCampaignLogsModal);
  document.getElementById('close-modal-overlay').addEventListener('click', closeCampaignLogsModal);

  // Google Sheets import type radio toggle listeners
  const importRadios = document.querySelectorAll('input[name="recipient-import-type"]');
  importRadios.forEach(radio => {
    radio.addEventListener('change', (e) => {
      const val = e.target.value;
      const manualContainer = document.getElementById('manual-recipients-container');
      const gsheetContainer = document.getElementById('gsheet-recipients-container');
      
      if (val === 'manual') {
        manualContainer.classList.remove('hidden');
        gsheetContainer.classList.add('hidden');
        document.getElementById('recipients-list').required = true;
      } else {
        manualContainer.classList.add('hidden');
        gsheetContainer.classList.remove('hidden');
        document.getElementById('recipients-list').required = false;
      }
    });
  });

  // Fetch Google Sheets Data
  const btnFetch = document.getElementById('btn-fetch-gsheet');
  btnFetch.addEventListener('click', async () => {
    const sheetUrl = document.getElementById('gsheet-url').value;
    if (!sheetUrl) {
      showToast('Please enter a Google Sheet link.', 'error');
      return;
    }

    btnFetch.disabled = true;
    btnFetch.innerText = 'Connecting...';
    
    try {
      const res = await fetch(`${API_BASE}/api/campaigns/import-sheet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sheetUrl })
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error);

      googleSheetRows = data.rows;
      
      // Update UI Panel status
      const statusPanel = document.getElementById('sheet-status-panel');
      const statusText = document.getElementById('sheet-status-text');
      
      statusPanel.classList.remove('hidden');
      statusText.innerHTML = `
        <strong>Total records:</strong> ${data.total_rows} rows loaded successfully.<br>
        <strong>Headers detected:</strong> ${data.columns.join(', ')}.<br>
        <strong>Primary Email column:</strong> "${data.detected_email_column}".
      `;
      
      showToast(`Sheet imported successfully with ${data.total_rows} rows!`);
    } catch (err) {
      showToast(err.message || 'Failed to import sheet.', 'error');
      googleSheetRows = [];
      document.getElementById('sheet-status-panel').classList.add('hidden');
    } finally {
      btnFetch.disabled = false;
      btnFetch.innerText = 'Fetch Sheet Data';
    }
  });

  // Dedicated Quick Email Finder
  const btnQuickFind = document.getElementById('btn-quick-find');
  const quickFinderResult = document.getElementById('quick-finder-result');
  
  btnQuickFind.addEventListener('click', async () => {
    const domain = document.getElementById('quick-finder-domain').value.trim();
    if (!domain) {
      showToast('Please enter a domain name.', 'error');
      return;
    }
    
    btnQuickFind.disabled = true;
    btnQuickFind.innerText = 'Crawling Website...';
    quickFinderResult.classList.add('hidden');
    
    try {
      const res = await fetch(`${API_BASE}/api/tools/quick-find`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain })
      });
      const data = await res.json();
      
      quickFinderResult.classList.remove('hidden');
      
      if (data.success) {
        quickFinderResult.innerHTML = `
          <div style="display: flex; flex-direction: column; gap: 0.75rem;">
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); padding-bottom: 0.75rem; margin-bottom: 0.25rem;">
              <h4 style="color: var(--success); display: flex; align-items: center; gap: 0.5rem; font-size: 1.05rem;">
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
                Email Address Found!
              </h4>
              <span class="badge" style="font-size: 0.7rem; font-weight: 700; background: rgba(16, 185, 129, 0.15); color: var(--success); border: 1px solid rgba(16, 185, 129, 0.25);">
                MX Records Verified
              </span>
            </div>
            <div style="display: flex; align-items: center; justify-content: space-between; background: rgba(255,255,255,0.02); padding: 0.75rem 1.25rem; border-radius: 12px; border: 1px solid var(--border-color);">
              <span style="font-size: 1.15rem; font-weight: 700; color: #fff; font-family: monospace; letter-spacing: -0.01em;">${data.email}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-quick-email" style="padding: 0.5rem 1rem;">Copy Email</button>
            </div>
          </div>
        `;
        
        // Bind Copy Email action
        document.getElementById('btn-copy-quick-email').addEventListener('click', () => {
          navigator.clipboard.writeText(data.email);
          showToast('Email address copied to clipboard!');
        });
        
        showToast('Email address found and verified successfully!');
      } else {
        quickFinderResult.innerHTML = `
          <div style="display: flex; flex-direction: column; gap: 0.5rem;">
            <h4 style="color: var(--danger); display: flex; align-items: center; gap: 0.5rem; font-size: 1.05rem;">
              <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
              Crawl/Verify Failed
            </h4>
            <p style="font-size: 0.9rem; color: var(--text-secondary); line-height: 1.4;">${data.error || 'No contact email addresses could be scraped from this domain name.'}</p>
          </div>
        `;
        showToast(data.error || 'Failed to crawl website.', 'error');
      }
    } catch (err) {
      showToast('Error connecting to scraper engine.', 'error');
      quickFinderResult.classList.remove('hidden');
      quickFinderResult.innerHTML = `
        <p style="color: var(--danger); font-size: 0.9rem;">Scraper engine connection timeout. Please verify that domain has active website.</p>
      `;
    } finally {
      btnQuickFind.disabled = false;
      btnQuickFind.innerText = 'Find & Verify Email';
    }
  });

  // Toggle sub-tabs inside Email Finder view
  const finderSubNavButtons = document.querySelectorAll('.sub-nav-btn');
  finderSubNavButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const subId = btn.getAttribute('data-sub');
      switchFinderSubTab(subId);
    });
  });

  // Bulk Scraper Start/Stop/Download Listeners
  const btnBulkFind = document.getElementById('btn-bulk-find');
  const btnBulkStop = document.getElementById('btn-bulk-stop');
  const btnBulkDownload = document.getElementById('btn-bulk-download-csv');

  btnBulkFind.addEventListener('click', async () => {
    if (bulkScrapingActive) return;
    const domainsText = document.getElementById('bulk-finder-domains').value;
    const domains = domainsText.split(/[\n,]/)
      .map(d => d.trim().replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim())
      .filter(d => d.length > 0 && d.includes('.'));

    if (domains.length === 0) {
      showToast('Please enter at least one valid domain.', 'error');
      return;
    }

    bulkScrapingActive = true;
    finderBulkResults = [];
    
    // UI updates
    btnBulkFind.disabled = true;
    btnBulkFind.innerText = 'Crawling...';
    btnBulkStop.style.display = 'inline-flex';
    btnBulkStop.disabled = false;
    btnBulkDownload.disabled = true;

    document.getElementById('bulk-progress-panel').classList.remove('hidden');
    document.getElementById('bulk-results-panel').classList.remove('hidden');
    
    const tbody = document.getElementById('bulk-results-tbody');
    tbody.innerHTML = '';

    // Stats
    document.getElementById('bulk-stat-total').innerText = domains.length;
    document.getElementById('bulk-stat-found').innerText = '0';
    document.getElementById('bulk-stat-failed').innerText = '0';
    
    let processed = 0;
    let foundCount = 0;
    let failedCount = 0;

    async function crawlWorker(domain, index) {
      if (!bulkScrapingActive) return;

      // Highlight processing state in table
      const rowId = `bulk-row-${index}`;
      tbody.insertAdjacentHTML('beforeend', `
        <tr id="${rowId}">
          <td style="padding: 0.75rem 1rem; color: #fff; font-family: monospace;">${domain}</td>
          <td class="email-cell" style="padding: 0.75rem 1rem; color: var(--text-muted); font-style: italic;">Crawling website...</td>
          <td class="mx-cell" style="padding: 0.75rem 1rem; text-align: center; color: var(--text-muted); font-style: italic;">-</td>
        </tr>
      `);
      const rowEl = document.getElementById(rowId);
      if (rowEl) {
        rowEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }

      try {
        const res = await fetch(`${API_BASE}/api/tools/quick-find`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ domain })
        });
        const data = await res.json();

        if (!bulkScrapingActive) return;

        if (data.success) {
          foundCount++;
          document.getElementById('bulk-stat-found').innerText = foundCount;
          rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--success); font-weight: 700; font-family: monospace;">${data.email}</span>`;
          rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-valid">VALID</span>`;
          finderBulkResults.push({ domain, email: data.email, mx: 'VALID', status: 'SUCCESS' });
        } else {
          failedCount++;
          document.getElementById('bulk-stat-failed').innerText = failedCount;
          rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--text-muted); font-size: 0.8rem;">${data.error || 'No email found'}</span>`;
          rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-invalid">INVALID</span>`;
          finderBulkResults.push({ domain, email: '-', mx: 'INVALID', status: 'FAILED' });
        }
      } catch (err) {
        if (!bulkScrapingActive) return;
        failedCount++;
        document.getElementById('bulk-stat-failed').innerText = failedCount;
        rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--danger); font-size: 0.8rem;">Timeout/SSL Error</span>`;
        rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-invalid">INVALID</span>`;
        finderBulkResults.push({ domain, email: '-', mx: 'INVALID', status: 'TIMEOUT' });
      }

      processed++;
      const percent = Math.round((processed / domains.length) * 100);
      document.getElementById('bulk-progress-bar').style.width = `${percent}%`;
      document.getElementById('bulk-progress-text').innerText = `Processing: ${processed} / ${domains.length} domains (${percent}%)`;
      document.getElementById('bulk-progress-percent').innerText = `${percent}%`;
    }

    let currentIndex = 0;
    async function runNextCrawl() {
      if (currentIndex >= domains.length || !bulkScrapingActive) return;
      const domain = domains[currentIndex];
      const index = currentIndex;
      currentIndex++;
      await crawlWorker(domain, index);
      await runNextCrawl();
    }

    // Start sequential scraper (1 at a time to prevent local network saturation and DNS blocks)
    const promises = [];
    const concurrency = Math.min(1, domains.length);
    for (let i = 0; i < concurrency; i++) {
      promises.push(runNextCrawl());
    }
    await Promise.all(promises);

    // Reset buttons
    bulkScrapingActive = false;
    btnBulkFind.disabled = false;
    btnBulkFind.innerText = 'Start Bulk Crawl';
    btnBulkStop.style.display = 'none';
    btnBulkDownload.disabled = finderBulkResults.length === 0;
    
    showToast(`Bulk crawl completed. Processed ${processed} domains!`);
  });

  btnBulkStop.addEventListener('click', () => {
    bulkScrapingActive = false;
    btnBulkStop.disabled = true;
    btnBulkStop.innerText = 'Stopping...';
  });

  btnBulkDownload.addEventListener('click', () => {
    downloadCSV(finderBulkResults, 'aerosend-bulk-leads.csv');
  });

  // Google Sheets Finder start/download listeners
  const btnGSheetFinderFetch = document.getElementById('btn-gsheet-finder-fetch');
  const btnGSheetFinderDownload = document.getElementById('btn-gsheet-finder-download-csv');

  btnGSheetFinderFetch.addEventListener('click', async () => {
    if (sheetScrapingActive) return;
    const sheetUrl = document.getElementById('gsheet-finder-url').value;
    if (!sheetUrl) {
      showToast('Please enter a Google Sheet link.', 'error');
      return;
    }

    sheetScrapingActive = true;
    finderSheetResults = [];
    
    btnGSheetFinderFetch.disabled = true;
    btnGSheetFinderFetch.innerText = 'Connecting...';
    btnGSheetFinderDownload.disabled = true;

    const statusPanel = document.getElementById('gsheet-finder-status');
    statusPanel.classList.remove('hidden');
    statusPanel.innerHTML = `<p style="font-size: 0.9rem; color: var(--text-secondary);">Connecting to Google Cloud sheets and parsing CSV rows...</p>`;

    try {
      const res = await fetch(`${API_BASE}/api/campaigns/import-sheet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sheetUrl })
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error);

      const rows = data.rows;
      if (!rows || rows.length === 0) {
        throw new Error('No rows found in this sheet.');
      }

      // Look for domain column automatically
      const headers = data.columns;
      const domainHeader = headers.find(h => h.includes('domain') || h.includes('website') || h.includes('site') || h.includes('link'));
      
      const targetHeader = domainHeader || headers[0];
      
      statusPanel.innerHTML = `
        <h4 style="font-size: 0.95rem; color: var(--success); display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.25rem;">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          Connected Successfully!
        </h4>
        <p style="font-size: 0.85rem; color: var(--text-secondary);">
          Loaded <strong>${data.total_rows}</strong> records. Target Domain Column: <strong>"${targetHeader}"</strong>.
        </p>
      `;
      showToast(`Fetched ${data.total_rows} rows from sheet. Starting crawler...`);

      // Setup Progress UI
      document.getElementById('gsheet-finder-progress-panel').classList.remove('hidden');
      document.getElementById('gsheet-finder-results-panel').classList.remove('hidden');
      
      const tbody = document.getElementById('gsheet-finder-results-tbody');
      tbody.innerHTML = '';

      document.getElementById('gsheet-finder-stat-total').innerText = rows.length;
      document.getElementById('gsheet-finder-stat-found').innerText = '0';
      document.getElementById('gsheet-finder-stat-failed').innerText = '0';

      let processed = 0;
      let foundCount = 0;
      let failedCount = 0;

      async function sheetWorker(row, index) {
        if (!sheetScrapingActive) return;

        const domainVal = (row[targetHeader] || '').trim();
        const cleanDomain = domainVal.replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim();

        if (!cleanDomain || !cleanDomain.includes('.')) {
          // Skip empty or invalid rows
          processed++;
          return;
        }

        // Highlight processing state in table
        const rowId = `gsheet-row-${index}`;
        tbody.insertAdjacentHTML('beforeend', `
          <tr id="${rowId}">
            <td style="padding: 0.75rem 1rem; color: #fff; font-family: monospace;">${cleanDomain}</td>
            <td class="email-cell" style="padding: 0.75rem 1rem; color: var(--text-muted); font-style: italic;">Crawling website...</td>
            <td class="mx-cell" style="padding: 0.75rem 1rem; text-align: center; color: var(--text-muted); font-style: italic;">-</td>
          </tr>
        `);
        const rowEl = document.getElementById(rowId);
        if (rowEl) {
          rowEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        try {
          const crawlRes = await fetch(`${API_BASE}/api/tools/quick-find`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ domain: cleanDomain })
          });
          const crawlData = await crawlRes.json();

          if (!sheetScrapingActive) return;

          if (crawlData.success) {
            foundCount++;
            document.getElementById('gsheet-finder-stat-found').innerText = foundCount;
            rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--success); font-weight: 700; font-family: monospace;">${crawlData.email}</span>`;
            rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-valid">VALID</span>`;
            finderSheetResults.push({ domain: cleanDomain, email: crawlData.email, mx: 'VALID', status: 'SUCCESS' });
          } else {
            failedCount++;
            document.getElementById('gsheet-finder-stat-failed').innerText = failedCount;
            rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--text-muted); font-size: 0.8rem;">${crawlData.error || 'No email found'}</span>`;
            rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-invalid">INVALID</span>`;
            finderSheetResults.push({ domain: cleanDomain, email: '-', mx: 'INVALID', status: 'FAILED' });
          }
        } catch (err) {
          if (!sheetScrapingActive) return;
          failedCount++;
          document.getElementById('gsheet-finder-stat-failed').innerText = failedCount;
          rowEl.querySelector('.email-cell').innerHTML = `<span style="color: var(--danger); font-size: 0.8rem;">Timeout/SSL Error</span>`;
          rowEl.querySelector('.mx-cell').innerHTML = `<span class="badge-mx-invalid">INVALID</span>`;
          finderSheetResults.push({ domain: cleanDomain, email: '-', mx: 'INVALID', status: 'TIMEOUT' });
        }

        processed++;
        const percent = Math.round((processed / rows.length) * 100);
        document.getElementById('gsheet-finder-progress-bar').style.width = `${percent}%`;
        document.getElementById('gsheet-finder-progress-text').innerText = `Processing: ${processed} / ${rows.length} rows (${percent}%)`;
        document.getElementById('gsheet-finder-progress-percent').innerText = `${percent}%`;
      }

      let currentIndex = 0;
      async function runNextSheetRow() {
        if (currentIndex >= rows.length || !sheetScrapingActive) return;
        const row = rows[currentIndex];
        const index = currentIndex;
        currentIndex++;
        await sheetWorker(row, index);
        await runNextSheetRow();
      }

      // Start sequential sheet scraper (1 at a time to prevent local network saturation and DNS blocks)
      const promises = [];
      const concurrency = Math.min(1, rows.length);
      for (let i = 0; i < concurrency; i++) {
        promises.push(runNextSheetRow());
      }
      await Promise.all(promises);

      showToast(`Google Sheets crawl completed. Scraped ${processed} domains!`);

    } catch (err) {
      statusPanel.innerHTML = `<p style="font-size: 0.9rem; color: var(--danger);">Import Error: ${err.message}</p>`;
      showToast(err.message || 'Error connecting to Google Sheets.', 'error');
    } finally {
      sheetScrapingActive = false;
      btnGSheetFinderFetch.disabled = false;
      btnGSheetFinderFetch.innerText = 'Connect & Crawl';
      btnGSheetFinderDownload.disabled = finderSheetResults.length === 0;
    }
  });

  btnGSheetFinderDownload.addEventListener('click', () => {
    downloadCSV(finderSheetResults, 'aerosend-sheets-leads.csv');
  });

  // Form Submissions
  setupSMTPForm();
  setupTemplateForm();
  setupCampaignForm();
  setupAutopilotEventListeners();
  setupWarmupModalForm();

  // Wire spam analyzer inputs
  const templateSubjectEl = document.getElementById('template-subject');
  const templateBodyEl = document.getElementById('template-body');
  if (templateSubjectEl && templateBodyEl) {
    templateSubjectEl.addEventListener('input', analyzeTemplateSpam);
    templateBodyEl.addEventListener('input', analyzeTemplateSpam);
  }
}

function showCampaignWizard() {
  const senderContainer = document.getElementById('wizard-senders-list');
  const templateContainer = document.getElementById('wizard-templates-list');

  // Fill Senders checklist
  if (senders.length === 0) {
    senderContainer.innerHTML = `<p class="empty-selection-msg">No SMTP Senders available. Please add senders first.</p>`;
  } else {
    senderContainer.innerHTML = senders.map(s => `
      <label class="checkbox-item">
        <input type="checkbox" name="wizard-senders" value="${s.id}">
        <span>${s.name} (${s.email})</span>
      </label>
    `).join('');
  }

  // Fill Templates checklist
  if (templates.length === 0) {
    templateContainer.innerHTML = `<p class="empty-selection-msg">No templates available. Please create templates first.</p>`;
  } else {
    templateContainer.innerHTML = templates.map(t => `
      <label class="checkbox-item">
        <input type="checkbox" name="wizard-templates" value="${t.id}">
        <span>${t.name} (Subject: ${t.subject})</span>
      </label>
    `).join('');
  }

  // Reset import UI state
  googleSheetRows = [];
  document.getElementById('sheet-status-panel').classList.add('hidden');
  document.getElementById('manual-recipients-container').classList.remove('hidden');
  document.getElementById('gsheet-recipients-container').classList.add('hidden');
  document.getElementById('recipients-list').required = true;
  document.querySelector('input[name="recipient-import-type"][value="manual"]').checked = true;

  document.getElementById('campaign-form').reset();
  document.getElementById('campaign-wizard-panel').classList.remove('hidden');
  document.getElementById('campaign-wizard-panel').scrollIntoView({ behavior: 'smooth' });
}

function hideCampaignWizard() {
  document.getElementById('campaign-wizard-panel').classList.add('hidden');
  googleSheetRows = [];
}

// Submitting SMTP settings
function setupSMTPForm() {
  const form = document.getElementById('sender-form');
  const btnTest = document.getElementById('btn-test-smtp');
  const testSpinner = btnTest.querySelector('.test-spinner');

  // Test SMTP connection click
  btnTest.addEventListener('click', async () => {
    const host = document.getElementById('smtp-host').value;
    const port = document.getElementById('smtp-port').value;
    const username = document.getElementById('smtp-user').value;
    const password = document.getElementById('smtp-pass').value;
    const secure = document.getElementById('smtp-secure').checked;

    if (!host || !port || !username || !password) {
      showToast('Please fill all connection fields first.', 'error');
      return;
    }

    btnTest.disabled = true;
    testSpinner.classList.remove('hidden');

    try {
      const res = await fetch(`${API_BASE}/api/senders/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host, port, username, password, secure })
      });
      const data = await res.json();
      
      if (res.ok) {
        showToast('SMTP Connection verified successfully!');
      } else {
        showToast(`SMTP Fail: ${data.error}`, 'error');
      }
    } catch (err) {
      showToast('Error testing connection.', 'error');
    } finally {
      btnTest.disabled = false;
      testSpinner.classList.add('hidden');
    }
  });

  // Submit SMTP account setup
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('sender-name').value;
    const email = document.getElementById('sender-email').value;
    const host = document.getElementById('smtp-host').value;
    const port = document.getElementById('smtp-port').value;
    const username = document.getElementById('smtp-user').value;
    const password = document.getElementById('smtp-pass').value;
    const secure = document.getElementById('smtp-secure').checked;
    const limit_per_campaign = document.getElementById('sender-limit').value;
    const daily_limit = document.getElementById('sender-daily-limit').value;

    try {
      const res = await fetch(`${API_BASE}/api/senders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, host, port, username, password, secure, limit_per_campaign, daily_limit })
      });
      
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast('SMTP Sender account saved successfully!');
      form.reset();
      document.getElementById('sender-form-panel').classList.add('hidden');
      loadSenders();
    } catch (err) {
      showToast(err.message || 'Error saving sender account.', 'error');
    }
  });
}

// Submitting template settings
function setupTemplateForm() {
  const form = document.getElementById('template-form');
  
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('template-id').value;
    const name = document.getElementById('template-name').value;
    const subject = document.getElementById('template-subject').value;
    const body = document.getElementById('template-body').value;

    const method = id ? 'PUT' : 'POST';
    const endpoint = id ? `${API_BASE}/api/templates/${id}` : `${API_BASE}/api/templates`;

    try {
      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, subject, body })
      });
      
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast(`Email template ${id ? 'updated' : 'saved'} successfully!`);
      form.reset();
      document.getElementById('template-form-panel').classList.add('hidden');
      loadTemplates();
    } catch (err) {
      showToast(err.message || 'Error saving template.', 'error');
    }
  });
}

// Submitting Campaign Creator Form
function setupCampaignForm() {
  const form = document.getElementById('campaign-form');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('campaign-name').value;
    const delay_min = document.getElementById('delay-min').value;
    const delay_max = document.getElementById('delay-max').value;
    const limit = document.getElementById('campaign-sender-limit').value;
    const scheduled_at = document.getElementById('schedule-time').value;
    const scheduled_time = document.getElementById('campaign-scheduled-time').value;
    const auto_deals = document.getElementById('campaign-auto-deals').checked;

    // Senders checkboxes
    const senderBoxes = document.querySelectorAll('input[name="wizard-senders"]:checked');
    const selectedSenders = Array.from(senderBoxes).map(b => parseInt(b.value));

    // Templates checkboxes
    const templateBoxes = document.querySelectorAll('input[name="wizard-templates"]:checked');
    const selectedTemplates = Array.from(templateBoxes).map(b => parseInt(b.value));

    if (selectedSenders.length === 0) {
      showToast('Please select at least one sender email.', 'error');
      return;
    }

    if (selectedTemplates.length === 0) {
      showToast('Please select at least one template.', 'error');
      return;
    }

    // Determine import method payload
    const importType = document.querySelector('input[name="recipient-import-type"]:checked').value;
    let recipientsPayload = null;

    if (importType === 'manual') {
      recipientsPayload = document.getElementById('recipients-list').value;
      if (!recipientsPayload.trim()) {
        showToast('Please enter recipient emails.', 'error');
        return;
      }
    } else {
      if (googleSheetRows.length === 0) {
        showToast('Please fetch Google Sheet data successfully first!', 'error');
        return;
      }
      recipientsPayload = googleSheetRows;
    }

    try {
      const res = await fetch(`${API_BASE}/api/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          delay_min,
          delay_max,
          senders: selectedSenders,
          templates: selectedTemplates,
          recipients: recipientsPayload,
          scheduled_at,
          scheduled_time,
          auto_deals
        })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast('Campaign successfully initialized!');
      form.reset();
      hideCampaignWizard();
      loadCampaigns();
      
      // Navigate to Campaigns list tab
      switchTab('campaigns');
    } catch (err) {
      showToast(err.message || 'Error creating campaign.', 'error');
    }
  });
}

// CSV download helper function
function downloadCSV(dataArray, filename) {
  if (!dataArray || dataArray.length === 0) return;
  
  const headers = ['Domain', 'Scraped Email', 'MX Record Valid', 'Crawl Status'];
  const csvRows = [headers.join(',')];
  
  for (const item of dataArray) {
    const row = [
      `"${item.domain}"`,
      `"${item.email}"`,
      `"${item.mx}"`,
      `"${item.status}"`
    ];
    csvRows.push(row.join(','));
  }
  
  const csvContent = csvRows.join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// ==========================================
// AUTOPILOT PIPELINE FRONTEND CONTROLLER
// ==========================================

async function loadAutopilotDashboard(isPolling = false) {
  try {
    // Ensure templates are loaded to avoid race condition
    if (templates.length === 0) {
      const templatesRes = await fetch(`${API_BASE}/api/templates`);
      if (templatesRes.ok) {
        templates = await templatesRes.json();
      }
    }

    const res = await fetch(`${API_BASE}/api/autopilot/settings`);
    if (!res.ok) throw new Error();
    const data = await res.json();

    const { settings, stats, campaigns: autopilotCampaigns, recent_scrapes, active_scrapes } = data;

    // 1. Update stats elements
    document.getElementById('auto-queue-pending').innerText = stats.queue_pending;
    document.getElementById('auto-pool-total').innerText = stats.pool_total;
    document.getElementById('auto-pool-unassigned').innerText = stats.pool_unassigned;
    document.getElementById('auto-queue-failed').innerText = stats.queue_failed;

    // 2. Update toggle state
    const toggle = document.getElementById('autopilot-toggle');
    const label = document.getElementById('autopilot-switch-label');
    const badge = document.querySelector('.pulse-badge-sidebar');

    toggle.checked = settings.active === 1;
    if (settings.active === 1) {
      label.innerText = 'AUTOPILOT ACTIVE';
      label.style.color = 'var(--primary)';
      if (badge) badge.classList.add('active');
    } else {
      label.innerText = 'AUTOPILOT INACTIVE';
      label.style.color = 'var(--text-secondary)';
      if (badge) badge.classList.remove('active');
    }

    // 3. Render default values in settings form only if not active user edits
    if (!isPolling && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
      document.getElementById('auto-start-time').value = settings.daily_start_time || '01:00';
      document.getElementById('auto-concurrent-senders').value = settings.max_concurrent_senders || 1;
      document.getElementById('auto-batch-size').value = settings.batch_size || 200;
      document.getElementById('auto-delay-min').value = settings.delay_min || 15;
      document.getElementById('auto-delay-max').value = settings.delay_max || 25;
      document.getElementById('auto-break-minutes').value = settings.break_minutes || 15;
      document.getElementById('auto-gsheet-webhook').value = settings.gsheet_webhook_url || '';
      document.getElementById('auto-warmup-seeds').value = settings.warmup_seeds || '';
      document.getElementById('auto-exclude-predicted').checked = settings.exclude_predicted === 1;
    }

    // 4. Render templates checklist in settings form
    if (!isPolling) {
      renderAutopilotTemplatesChecklist(settings.default_templates);
    }

    // 5. Render Timeline Sequence
    renderAutopilotTimeline(autopilotCampaigns);

    // 6. Render Live Scraper Activity Feed
    renderAutopilotScraperLogs(recent_scrapes);

    // 7. Render Concurrency Engine Threads Status
    renderScraperThreads(active_scrapes);

  } catch (error) {
    console.error('Error loading autopilot status:', error);
  }
}

function renderScraperThreads(activeScrapes) {
  const container = document.getElementById('scraper-threads-container');
  if (!container) return;

  const maxThreads = 5;
  let html = '';

  for (let i = 0; i < maxThreads; i++) {
    const activeScrape = activeScrapes && activeScrapes[i];
    if (activeScrape) {
      html += `
        <div class="thread-item">
          <div class="thread-info">
            <span class="thread-id">Thread #${i + 1}</span>
            <span class="thread-domain" title="${activeScrape.domain}">${activeScrape.domain}</span>
          </div>
          <div class="thread-status">
            <span class="thread-status-text active">${activeScrape.step}</span>
            <span class="thread-pulse-indicator active"></span>
          </div>
        </div>
      `;
    } else {
      html += `
        <div class="thread-item" style="opacity: 0.5;">
          <div class="thread-info">
            <span class="thread-id">Thread #${i + 1}</span>
            <span class="thread-domain">Waiting...</span>
          </div>
          <div class="thread-status">
            <span class="thread-status-text idle">Idle</span>
            <span class="thread-pulse-indicator idle"></span>
          </div>
        </div>
      `;
    }
  }

  container.innerHTML = html;
}

function renderAutopilotScraperLogs(recentScrapes) {
  const container = document.getElementById('auto-scraper-logs');
  if (!container) return;

  if (!recentScrapes || recentScrapes.length === 0) {
    container.innerHTML = `<div class="empty-log-state" style="font-family: var(--font-family); font-size: 0.85rem;">Waiting for domains to be processed from queue...</div>`;
    return;
  }

  container.innerHTML = recentScrapes.map(item => {
    let statusClass = 'pending';
    let statusText = 'PROCESSING';
    let logColor = 'var(--text-secondary)';
    
    if (item.status === 'completed') {
      statusClass = 'sent';
      statusText = 'VERIFIED';
      logColor = 'var(--success)';
    } else if (item.status === 'failed') {
      statusClass = 'failed';
      statusText = 'FAILED';
      logColor = 'var(--danger)';
    }

    return `
      <div class="log-item ${statusClass}" style="padding: 0.65rem 0.85rem; font-size: 0.8rem; margin: 0; display: flex; flex-direction: column; gap: 0.25rem; border-left-width: 3px; border-radius: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; width: 100%; gap: 1rem;">
          <span style="font-family: monospace; color: #fff; font-weight: 700; word-break: break-all;">🔍 ${item.domain}</span>
          <span class="badge" style="font-size: 0.6rem; padding: 0.15rem 0.4rem; font-weight: 700; background: rgba(255,255,255,0.03); color: ${logColor}; border: 1px solid rgba(255,255,255,0.05);">${statusText}</span>
        </div>
        <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.15rem; line-height: 1.3;">
          ${item.status === 'completed' 
            ? `Discovered active mailbox: <strong style="color: var(--success); font-family: monospace;">${item.scraped_email}</strong>` 
            : `Crawl Status: <span style="color: var(--text-muted); font-style: italic;">${item.error_message || 'No email found'}</span>`}
        </div>
      </div>
    `;
  }).join('');
}

function renderAutopilotTemplatesChecklist(selectedString) {
  const container = document.getElementById('auto-templates-checklist');
  if (templates.length === 0) {
    container.innerHTML = `<p class="empty-selection-msg">No templates available. Please create templates first.</p>`;
    return;
  }

  const selectedIds = selectedString ? selectedString.split(',') : [];

  container.innerHTML = templates.map(t => {
    const isChecked = selectedIds.includes(String(t.id)) ? 'checked' : '';
    return `
      <label class="checkbox-item">
        <input type="checkbox" name="auto-templates" value="${t.id}" ${isChecked}>
        <span>${t.name} (Subject: ${t.subject})</span>
      </label>
    `;
  }).join('');
}

function renderAutopilotTimeline(autopilotCampaigns) {
  const container = document.getElementById('auto-timeline-container');
  if (!autopilotCampaigns || autopilotCampaigns.length === 0) {
    container.innerHTML = `
      <div class="empty-log-state" style="padding: 2rem 0;">
        No autopilot campaigns generated yet. Submit domains to crawl to trigger automatic batch generation.
      </div>
    `;
    return;
  }

  container.innerHTML = autopilotCampaigns.map((c, index) => {
    // Determine status classes
    let statusClass = 'pending';
    let statusText = 'Queued';
    let iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;

    if (c.status === 'active') {
      statusClass = 'active';
      statusText = 'SENDING ACTIVE';
      iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="spin-icon" style="color: var(--primary);"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
    } else if (c.status === 'completed') {
      statusClass = 'completed';
      statusText = 'COMPLETED';
      iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="color: var(--success);"><polyline points="20 6 9 17 4 12"/></svg>`;
    } else if (c.status === 'paused' && index === 0) {
      statusClass = 'cooldown';
      statusText = 'BREAK COOLDOWN';
      iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="color: var(--warning);"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;
    }

    const processed = c.sent_recipients + c.failed_recipients;
    const progressPercent = c.total_recipients > 0 ? Math.round((processed / c.total_recipients) * 100) : 0;

    return `
      <div class="timeline-item ${statusClass}">
        <div class="timeline-icon">
          ${iconSvg}
        </div>
        <div class="timeline-content">
          <div class="timeline-header" style="display: flex; justify-content: space-between; align-items: center; width: 100%;">
            <h4>${c.name}</h4>
            <div style="display: flex; align-items: center; gap: 0.4rem;">
              <span class="timeline-status ${statusClass === 'active' ? 'text-green' : (statusClass === 'cooldown' ? 'text-yellow' : '')}" style="font-size: 0.65rem; font-weight: 700; text-transform: uppercase;">${statusText}</span>
              ${c.status === 'active' ? `
                <button class="btn btn-warning btn-sm" onclick="toggleCampaignStatus(${c.id}, 'active')" style="padding: 0.2rem 0.5rem; font-size: 0.7rem; height: auto; border-radius: 6px; font-weight: 700; display: inline-flex; align-items: center; gap: 0.15rem;" type="button">
                  Pause
                </button>
                <button class="btn btn-danger btn-sm" onclick="stopCampaign(${c.id})" style="padding: 0.2rem 0.5rem; font-size: 0.7rem; height: auto; border-radius: 6px; font-weight: 700; display: inline-flex; align-items: center; gap: 0.15rem;" type="button">
                  Stop
                </button>
              ` : ''}
              ${c.status === 'paused' ? `
                <button class="btn btn-primary btn-sm" onclick="toggleCampaignStatus(${c.id}, 'paused')" style="padding: 0.2rem 0.5rem; font-size: 0.7rem; height: auto; border-radius: 6px; font-weight: 700; display: inline-flex; align-items: center; gap: 0.15rem;" type="button">
                  Resume
                </button>
              ` : ''}
              ${c.status === 'scheduled' ? `
                <button class="btn btn-danger btn-sm" onclick="stopCampaign(${c.id})" style="padding: 0.2rem 0.5rem; font-size: 0.7rem; height: auto; border-radius: 6px; font-weight: 700; display: inline-flex; align-items: center; gap: 0.15rem;" type="button">
                  Stop
                </button>
              ` : ''}
              ${c.id ? `<button class="btn btn-secondary btn-sm" onclick="openCampaignLogsModal(${c.id})" style="padding: 0.2rem 0.5rem; font-size: 0.7rem; height: auto; border-radius: 6px; background: rgba(255,255,255,0.05); font-weight: 600; border: 1px solid rgba(255,255,255,0.08);" type="button">Logs</button>` : ''}
            </div>
          </div>
          <div class="timeline-body">
            <p><strong>Sender:</strong> ${c.sender_emails || 'SMTP Rotation'}</p>
            <p><strong>Recipients:</strong> ${c.total_recipients} verified leads</p>
            <p><strong>Progress:</strong> ${progressPercent}% (${processed}/${c.total_recipients} sent)</p>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function setupAutopilotEventListeners() {
  // 1. Radio Feed Type switches
  const feedRadios = document.querySelectorAll('input[name="auto-feed-type"]');
  feedRadios.forEach(radio => {
    radio.addEventListener('change', (e) => {
      const val = e.target.value;
      const manualContainer = document.getElementById('auto-feed-manual-container');
      const gsheetContainer = document.getElementById('auto-feed-gsheet-container');
      
      if (val === 'manual') {
        manualContainer.classList.remove('hidden');
        gsheetContainer.classList.add('hidden');
      } else {
        manualContainer.classList.add('hidden');
        gsheetContainer.classList.remove('hidden');
      }
    });
  });

  // 2. Feed Submit button
  const btnFeedSubmit = document.getElementById('btn-auto-feed-submit');
  btnFeedSubmit.addEventListener('click', async () => {
    const feedType = document.querySelector('input[name="auto-feed-type"]:checked').value;
    const payload = {};

    if (feedType === 'manual') {
      const domainsText = document.getElementById('auto-feed-domains').value;
      if (!domainsText.trim()) {
        showToast('Please enter domains list first.', 'error');
        return;
      }
      payload.domains = domainsText;
    } else {
      const sheetUrl = document.getElementById('auto-feed-gsheet-url').value;
      if (!sheetUrl.trim()) {
        showToast('Please enter Google Sheet shared link first.', 'error');
        return;
      }
      payload.sheetUrl = sheetUrl;
    }

    btnFeedSubmit.disabled = true;
    btnFeedSubmit.innerText = 'Submitting...';

    try {
      const res = await fetch(`${API_BASE}/api/autopilot/feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      
      const contentType = res.headers.get('content-type');
      let data = {};
      if (contentType && contentType.includes('application/json')) {
        data = await res.json();
      } else {
        const text = await res.text();
        throw new Error(text || `Server error (${res.status})`);
      }
      
      if (!res.ok) throw new Error(data.error || 'Server error');

      showToast(`Submitted successfully! Imported ${data.new_imported} new domains.`);
      
      // Clear forms
      document.getElementById('auto-feed-domains').value = '';
      document.getElementById('auto-feed-gsheet-url').value = '';
      loadAutopilotDashboard();

    } catch (err) {
      showToast(err.message || 'Failed to submit domains to queue.', 'error');
    } finally {
      btnFeedSubmit.disabled = false;
      btnFeedSubmit.innerText = 'Submit Domains to Scraper';
    }
  });

  // 3. Autopilot Toggle Switch
  const toggle = document.getElementById('autopilot-toggle');
  toggle.addEventListener('change', async () => {
    const isActive = toggle.checked ? 1 : 0;
    
    // Optimistic UI updates
    const label = document.getElementById('autopilot-switch-label');
    const badge = document.querySelector('.pulse-badge-sidebar');
    if (isActive === 1) {
      label.innerText = 'AUTOPILOT ACTIVE';
      label.style.color = 'var(--primary)';
      if (badge) badge.classList.add('active');
    } else {
      label.innerText = 'AUTOPILOT INACTIVE';
      label.style.color = 'var(--text-secondary)';
      if (badge) badge.classList.remove('active');
    }

    try {
      const res = await fetch(`${API_BASE}/api/autopilot/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: isActive })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast(`Autopilot pipeline has been ${isActive === 1 ? 'activated' : 'paused'}!`);
      loadAutopilotDashboard();

    } catch (err) {
      showToast(err.message || 'Failed to update Autopilot state.', 'error');
      // Revert checkbox
      toggle.checked = !toggle.checked;
    }
  });

  // 4. Settings Form submit
  const formSettings = document.getElementById('autopilot-settings-form');
  formSettings.addEventListener('submit', async (e) => {
    e.preventDefault();

    const daily_start_time = document.getElementById('auto-start-time').value;
    const max_concurrent_senders = parseInt(document.getElementById('auto-concurrent-senders').value) || 1;
    const batch_size = document.getElementById('auto-batch-size').value;
    const delay_min = document.getElementById('auto-delay-min').value;
    const delay_max = document.getElementById('auto-delay-max').value;
    const break_minutes = document.getElementById('auto-break-minutes').value;
    const gsheet_webhook_url = document.getElementById('auto-gsheet-webhook').value.trim();
    const warmup_seeds = document.getElementById('auto-warmup-seeds').value.trim();
    const exclude_predicted = document.getElementById('auto-exclude-predicted').checked ? 1 : 0;

    const checkedTemplates = document.querySelectorAll('input[name="auto-templates"]:checked');
    const default_templates = Array.from(checkedTemplates).map(cb => parseInt(cb.value));

    try {
      const res = await fetch(`${API_BASE}/api/autopilot/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          daily_start_time,
          max_concurrent_senders,
          batch_size,
          delay_min,
          delay_max,
          break_minutes,
          default_templates,
          gsheet_webhook_url,
          warmup_seeds,
          exclude_predicted
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast('Autopilot configuration settings saved successfully!');
      loadAutopilotDashboard();

    } catch (err) {
      showToast(err.message || 'Failed to save Autopilot settings.', 'error');
    }
  });

  // 5. Maintenance buttons
  const btnRetryFailed = document.getElementById('btn-auto-retry-failed');
  btnRetryFailed.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to retry all failed scraped domain leads?')) return;
    try {
      const res = await fetch(`${API_BASE}/api/autopilot/reset-queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retry_failed' })
      });
      const data = await res.json();
      if (!res.ok) throw new Error();

      showToast(data.message);
      loadAutopilotDashboard();

    } catch (err) {
      showToast('Failed to reset failed scrapes.', 'error');
    }
  });

  const btnClearQueue = document.getElementById('btn-auto-clear-queue');
  btnClearQueue.addEventListener('click', async () => {
    if (!confirm('WARNING: Are you sure you want to completely clear the domains queue and unassigned pool? This will delete all pending leads.')) return;
    try {
      const res = await fetch(`${API_BASE}/api/autopilot/reset-queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear_all' })
      });
      const data = await res.json();
      if (!res.ok) throw new Error();

      showToast(data.message);
      loadAutopilotDashboard();

    } catch (err) {
      showToast('Failed to clear queue.', 'error');
    }
  });

  // 6. Select All / Clear All Autopilot Templates Actions
  const btnSelectAll = document.getElementById('btn-auto-templates-select-all');
  if (btnSelectAll) {
    btnSelectAll.addEventListener('click', () => {
      const checkboxes = document.querySelectorAll('input[name="auto-templates"]');
      checkboxes.forEach(cb => cb.checked = true);
    });
  }

  const btnClearAll = document.getElementById('btn-auto-templates-clear');
  if (btnClearAll) {
    btnClearAll.addEventListener('click', () => {
      const checkboxes = document.querySelectorAll('input[name="auto-templates"]');
      checkboxes.forEach(cb => cb.checked = false);
    });
  }
}

// ==========================================
// SMTP AUDIT, WARMUP, & SPAM ANALYZER SUITE
// ==========================================

const SPAM_TRIGGER_WORDS = [
  'free', 'guaranteed', 'earn money', '100% free', 'make money', 'fast cash', 'income',
  'winner', 'prize', 'gift card', 'risk free', 'no fees', 'unlimited', 'act now',
  'buy now', 'cancel anytime', 'double your', 'get paid', 'investment', 'special promotion',
  'urgent', 'immediate action', 'millions', 'save big', 'be your own boss', 'opportunity'
];

async function runSenderAudit(id, btnEl) {
  event?.stopPropagation(); // Prevent card clicks if any
  const originalHtml = btnEl.innerHTML;
  btnEl.disabled = true;
  btnEl.innerHTML = `
    <span class="test-spinner" style="width: 12px; height: 12px; margin-right: 0.25rem;"></span>
    Checking...
  `;

  try {
    const res = await fetch(`${API_BASE}/api/senders/${id}/audit`, {
      method: 'POST'
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast('Deliverability health check completed successfully!');
      loadSenders();
    } else {
      showToast(`Health check failed: ${data.error || 'Unknown error'}`, 'error');
    }
  } catch (err) {
    console.error('Audit error:', err);
    showToast('Failed to run SMTP deliverability health check.', 'error');
  } finally {
    btnEl.disabled = false;
    btnEl.innerHTML = originalHtml;
  }
}

function openWarmupModal(id, active, currentLimit, dailyIncrement) {
  event?.stopPropagation();
  document.getElementById('warmup-sender-id').value = id;
  document.getElementById('warmup-active-toggle').checked = active === 1;
  document.getElementById('warmup-limit-current').value = currentLimit || 10;
  document.getElementById('warmup-increment-daily').value = dailyIncrement || 5;

  const modal = document.getElementById('warmup-modal');
  modal.classList.remove('hidden');
}

function closeWarmupModal() {
  document.getElementById('warmup-modal').classList.add('hidden');
}

function setupWarmupModalForm() {
  const form = document.getElementById('warmup-settings-form');
  if (!form) return;
  
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('warmup-sender-id').value;
    const active = document.getElementById('warmup-active-toggle').checked;
    const currentLimit = document.getElementById('warmup-limit-current').value;
    const dailyIncrement = document.getElementById('warmup-increment-daily').value;

    try {
      const res = await fetch(`${API_BASE}/api/senders/${id}/warmup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          warmup_active: active ? 1 : 0,
          warmup_limit_current: parseInt(currentLimit),
          warmup_increment_daily: parseInt(dailyIncrement)
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      showToast('Sender warmup configuration updated successfully!');
      closeWarmupModal();
      loadSenders();
    } catch (err) {
      showToast(err.message || 'Failed to save warmup rules.', 'error');
    }
  });

  // Wire close buttons
  document.getElementById('btn-close-warmup-modal').addEventListener('click', closeWarmupModal);
  document.getElementById('close-warmup-overlay').addEventListener('click', closeWarmupModal);
}

function tickLockoutClocks() {
  const clocks = document.querySelectorAll('.sender-lockout-banner');
  clocks.forEach(banner => {
    const expiresMs = parseInt(banner.getAttribute('data-expires'));
    const now = Date.now();
    
    if (now >= expiresMs) {
      // Lockdown expired! Reload senders to refresh card state
      banner.remove();
      loadSenders();
    } else {
      const diffMs = expiresMs - now;
      const diffHours = Math.floor(diffMs / (3600 * 1000));
      const diffMins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));
      const diffSecs = Math.floor((diffMs % (60 * 1000)) / 1000);
      
      const clockEl = banner.querySelector('.sender-lockout-clock');
      if (clockEl) {
        clockEl.innerText = `${String(diffHours).padStart(2, '0')}:${String(diffMins).padStart(2, '0')}:${String(diffSecs).padStart(2, '0')}`;
      }
    }
  });

  const scheduleClocks = document.querySelectorAll('.sender-schedule-banner');
  scheduleClocks.forEach(banner => {
    const expiresMs = parseInt(banner.getAttribute('data-expires'));
    const now = Date.now();
    
    if (now >= expiresMs) {
      // Time to send! Reload senders to refresh schedule time
      loadSenders();
    } else {
      const diffMs = expiresMs - now;
      const diffHours = Math.floor(diffMs / (3600 * 1000));
      const diffMins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));
      const diffSecs = Math.floor((diffMs % (60 * 1000)) / 1000);
      
      const clockEl = banner.querySelector('.sender-schedule-clock');
      if (clockEl) {
        clockEl.innerText = `${String(diffHours).padStart(2, '0')}:${String(diffMins).padStart(2, '0')}:${String(diffSecs).padStart(2, '0')}`;
      }
    }
  });
}

function analyzeTemplateSpam() {
  const subjectEl = document.getElementById('template-subject');
  const bodyEl = document.getElementById('template-body');
  if (!subjectEl || !bodyEl) return;

  const subject = subjectEl.value.toLowerCase();
  const body = bodyEl.value.toLowerCase();
  const fullText = subject + ' ' + body;

  if (!subject.trim() && !body.trim()) {
    // Reset state
    document.getElementById('spam-risk-badge').className = 'badge';
    document.getElementById('spam-risk-badge').innerText = 'PENDING';
    document.getElementById('spam-gauge-value').innerText = '0%';
    document.getElementById('spam-gauge-title').innerText = 'Enter Content';
    document.getElementById('spam-gauge-desc').innerText = 'Subject & body analyzed in real-time.';
    document.querySelector('.spam-gauge-wrapper').className = 'spam-gauge-wrapper';
    document.getElementById('spam-flagged-list').innerHTML = `<span style="font-style: italic; color: var(--text-muted);">None detected yet.</span>`;
    
    // Reset checklist classes
    document.getElementById('check-spam-words').className = '';
    document.getElementById('check-spam-words').querySelector('.bullet').innerText = '⚠';
    document.getElementById('check-spam-words').querySelector('.bullet').style.color = '';
    document.getElementById('check-subject-length').className = '';
    document.getElementById('check-subject-length').querySelector('.bullet').innerText = '⚠';
    document.getElementById('check-subject-length').querySelector('.bullet').style.color = '';
    document.getElementById('check-personalization').className = '';
    document.getElementById('check-personalization').querySelector('.bullet').innerText = '⚠';
    document.getElementById('check-personalization').querySelector('.bullet').style.color = '';
    document.getElementById('check-body-length').className = '';
    document.getElementById('check-body-length').querySelector('.bullet').innerText = '⚠';
    document.getElementById('check-body-length').querySelector('.bullet').style.color = '';
    return;
  }

  // 1. Scan for spam words
  const foundWords = [];
  SPAM_TRIGGER_WORDS.forEach(word => {
    if (fullText.includes(word)) {
      foundWords.push(word);
    }
  });

  // 2. Checklist checks
  const matchesCount = foundWords.length;
  const isSpamWordsOk = matchesCount < 3;
  const isSubjectLengthOk = subjectEl.value.length > 0 && subjectEl.value.length <= 60;
  const isPersonalized = fullText.includes('{{email}}');
  const isBodyLengthOk = bodyEl.value.length >= 100;

  // Update Checklist UI
  const updateCheckEl = (id, isOk) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (isOk) {
      el.className = 'passed';
      const bullet = el.querySelector('.bullet');
      if (bullet) {
        bullet.innerText = '✓';
        bullet.style.color = 'var(--success)';
      }
    } else {
      el.className = '';
      const bullet = el.querySelector('.bullet');
      if (bullet) {
        bullet.innerText = '⚠';
        bullet.style.color = 'var(--warning)';
      }
    }
  };

  updateCheckEl('check-spam-words', isSpamWordsOk);
  updateCheckEl('check-subject-length', isSubjectLengthOk);
  updateCheckEl('check-personalization', isPersonalized);
  updateCheckEl('check-body-length', isBodyLengthOk);

  // Calculate score
  let score = 0;
  score += Math.min(matchesCount * 15, 45);
  if (!isSubjectLengthOk) score += 15;
  if (!isPersonalized) score += 20;
  if (!isBodyLengthOk) score += 20;

  // Update spam gauge circular UI
  const gaugeWrapper = document.querySelector('.spam-gauge-wrapper');
  const gaugeVal = document.getElementById('spam-gauge-value');
  const gaugeTitle = document.getElementById('spam-gauge-title');
  const gaugeDesc = document.getElementById('spam-gauge-desc');
  const badge = document.getElementById('spam-risk-badge');

  if (gaugeVal) gaugeVal.innerText = `${score}%`;

  if (score <= 25) {
    if (gaugeWrapper) gaugeWrapper.className = 'spam-gauge-wrapper safe';
    if (gaugeTitle) gaugeTitle.innerText = 'Excellent';
    if (gaugeDesc) gaugeDesc.innerText = 'Very low risk of hitting spam filters.';
    if (badge) {
      badge.className = 'badge badge-active';
      badge.innerText = 'SAFE';
      badge.style.background = 'rgba(16, 185, 129, 0.15)';
      badge.style.color = 'var(--success)';
      badge.style.borderColor = 'rgba(16, 185, 129, 0.25)';
    }
  } else if (score <= 60) {
    if (gaugeWrapper) gaugeWrapper.className = 'spam-gauge-wrapper warn';
    if (gaugeTitle) gaugeTitle.innerText = 'Moderate Risk';
    if (gaugeDesc) gaugeDesc.innerText = 'Optimize content to improve placement.';
    if (badge) {
      badge.className = 'badge';
      badge.innerText = 'MODERATE';
      badge.style.background = 'rgba(245, 158, 11, 0.15)';
      badge.style.color = 'var(--warning)';
      badge.style.borderColor = 'rgba(245, 158, 11, 0.25)';
    }
  } else {
    if (gaugeWrapper) gaugeWrapper.className = 'spam-gauge-wrapper danger';
    if (gaugeTitle) gaugeTitle.innerText = 'High Risk';
    if (gaugeDesc) gaugeDesc.innerText = 'High chance of triggering inbox spam filters.';
    if (badge) {
      badge.className = 'badge';
      badge.innerText = 'SPAM RISK';
      badge.style.background = 'rgba(239, 68, 68, 0.15)';
      badge.style.color = 'var(--danger)';
      badge.style.borderColor = 'rgba(239, 68, 68, 0.25)';
    }
  }

  // Update spam trigger words list
  const listEl = document.getElementById('spam-flagged-list');
  if (listEl) {
    if (foundWords.length === 0) {
      listEl.innerHTML = `<span style="font-style: italic; color: var(--text-muted);">None detected yet.</span>`;
    } else {
      listEl.innerHTML = foundWords.map(word => `<span class="spam-badge-word" style="margin-right:0.35rem; margin-bottom:0.35rem;">${word}</span>`).join('');
    }
  }
}

// ==========================================
// GUIDED INTERACTIVE TOOL TOUR SYSTEM
// ==========================================
let currentTourStep = 0;
const tourSteps = [
  {
    selector: '.sidebar a[data-tab="dashboard"]',
    title: 'Dashboard Overview',
    description: 'Yahan se aap apne total sent emails, active senders, active campaigns aur live logs monitor kar sakte hain.',
    placement: 'right',
    tab: 'dashboard'
  },
  {
    selector: '.sidebar a[data-tab="finder"]',
    title: 'Email Finder',
    description: 'Domain names ya websites se targeted lead emails scrape karne aur un ke mail server ko double-check verification karne ke liye is tab ka use karein.',
    placement: 'right',
    tab: 'finder'
  },
  {
    selector: '.sidebar a[data-tab="autopilot"]',
    title: 'Autopilot Control',
    description: 'Autopilot me aap direct rotation rules, delays (15s-40s), sequence breaks, aur Google Sheets webhook url configure kar sakte hain.',
    placement: 'right',
    tab: 'autopilot'
  },
  {
    selector: '.sidebar a[data-tab="senders"]',
    title: 'SMTP Senders',
    description: 'Apne outreach emails rotate karne ke liye maximum 10 SMTP senders add karein aur automatic daily warmup limit set karein.',
    placement: 'right',
    tab: 'senders'
  },
  {
    selector: '.sidebar a[data-tab="templates"]',
    title: 'Email Templates',
    description: 'Pre-seeded official templates (outreach select ke mutabik) check karne aur apne templates add karne ke liye is option par jayein.',
    placement: 'right',
    tab: 'templates'
  },
  {
    selector: '#btn-logout',
    title: 'Logout & Session',
    description: 'Tool se logout karne ke liye ya session end karne ke liye yahan button click karein.',
    placement: 'right'
  }
];

function startGuidedTour() {
  currentTourStep = 0;
  localStorage.setItem('aerosend_tour_completed', 'false');
  
  // Create spotlight element if not exists
  let spotlight = document.getElementById('tour-spotlight');
  if (!spotlight) {
    spotlight = document.createElement('div');
    spotlight.id = 'tour-spotlight';
    spotlight.className = 'tour-spotlight';
    document.body.appendChild(spotlight);
  }
  
  // Create tooltip card if not exists
  let tooltip = document.getElementById('tour-tooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.id = 'tour-tooltip';
    tooltip.className = 'tour-tooltip';
    document.body.appendChild(tooltip);
  }
  
  showTourStep();
}

function showTourStep() {
  const step = tourSteps[currentTourStep];
  if (!step) {
    endGuidedTour();
    return;
  }
  
  if (step.tab) {
    switchTab(step.tab);
  }
  
  // Wait short delay for layout to update before positioning
  setTimeout(() => {
    const element = document.querySelector(step.selector);
    const spotlight = document.getElementById('tour-spotlight');
    const tooltip = document.getElementById('tour-tooltip');
    
    if (!element || !spotlight || !tooltip) {
      // If element not found, proceed to next step
      nextTourStep();
      return;
    }
    
    const rect = element.getBoundingClientRect();
    
    // Position spotlight with 6px padding
    const padding = 6;
    spotlight.style.top = `${rect.top - padding}px`;
    spotlight.style.left = `${rect.left - padding}px`;
    spotlight.style.width = `${rect.width + padding * 2}px`;
    spotlight.style.height = `${rect.height + padding * 2}px`;
    
    // Build tooltip layout
    tooltip.innerHTML = `
      <div class="tour-tooltip-header">
        <span class="tour-tooltip-title">${step.title}</span>
        <button class="tour-tooltip-close" onclick="endGuidedTour()">✕</button>
      </div>
      <div class="tour-tooltip-body">${step.description}</div>
      <div class="tour-tooltip-footer">
        <span class="tour-tooltip-progress">Step ${currentTourStep + 1} of ${tourSteps.length}</span>
        <div class="tour-tooltip-actions">
          <button class="tour-tooltip-btn tour-tooltip-btn-skip" onclick="endGuidedTour()">Skip Tour</button>
          <button class="tour-tooltip-btn tour-tooltip-btn-next" onclick="nextTourStep()">
            ${currentTourStep === tourSteps.length - 1 ? 'Finish' : 'Next'}
          </button>
        </div>
      </div>
    `;
    
    tooltip.classList.add('visible');
    
    // Position tooltip card relative to spotlight bounds
    positionTooltip(tooltip, rect, step.placement);
  }, 250);
}

function positionTooltip(tooltip, rect, placement) {
  const gap = 12;
  let top = 0;
  let left = 0;
  
  const tooltipWidth = tooltip.offsetWidth || 320;
  const tooltipHeight = tooltip.offsetHeight || 150;
  
  if (placement === 'right') {
    left = rect.right + gap;
    top = rect.top + (rect.height - tooltipHeight) / 2;
  } else if (placement === 'left') {
    left = rect.left - tooltipWidth - gap;
    top = rect.top + (rect.height - tooltipHeight) / 2;
  } else if (placement === 'top') {
    left = rect.left + (rect.width - tooltipWidth) / 2;
    top = rect.top - tooltipHeight - gap;
  } else if (placement === 'bottom') {
    left = rect.left + (rect.width - tooltipWidth) / 2;
    top = rect.bottom + gap;
  }
  
  // Viewport containment boundary checks
  const padding = 16;
  if (left < padding) left = padding;
  if (left + tooltipWidth > window.innerWidth - padding) {
    left = window.innerWidth - tooltipWidth - padding;
  }
  if (top < padding) top = padding;
  if (top + tooltipHeight > window.innerHeight - padding) {
    top = window.innerHeight - tooltipHeight - padding;
  }
  
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function nextTourStep() {
  currentTourStep++;
  if (currentTourStep >= tourSteps.length) {
    endGuidedTour();
  } else {
    showTourStep();
  }
}

function endGuidedTour() {
  localStorage.setItem('aerosend_tour_completed', 'true');
  
  const spotlight = document.getElementById('tour-spotlight');
  if (spotlight) spotlight.remove();
  
  const tooltip = document.getElementById('tour-tooltip');
  if (tooltip) tooltip.remove();
  
  // Return back to dashboard tab
  switchTab('dashboard');
}

// Bind tour functions to global window object so onclick attributes in templates can invoke them
window.startGuidedTour = startGuidedTour;
window.endGuidedTour = endGuidedTour;
window.nextTourStep = nextTourStep;

// Bind profile dropdown and modal functions to window object
window.toggleProfileDropdown = toggleProfileDropdown;
window.openEditProfileModal = openEditProfileModal;
window.closeEditProfileModal = closeEditProfileModal;
window.saveProfileChanges = saveProfileChanges;
window.openChangePasswordModal = openChangePasswordModal;
window.closeChangePasswordModal = closeChangePasswordModal;
window.saveNewPassword = saveNewPassword;
window.openUpgradePlanModal = openUpgradePlanModal;
window.closeUpgradePlanModal = closeUpgradePlanModal;
window.selectPlan = selectPlan;
window.openNotificationSettings = openNotificationSettings;
window.openAccountActivity = openAccountActivity;

// ==========================================
// PROFILE DROPDOWN MENU FUNCTIONS
// ==========================================
function toggleProfileDropdown() {
  const dropdown = document.getElementById('profile-dropdown');
  if (!dropdown) return;
  dropdown.classList.toggle('visible');
}

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
  const dropdown = document.getElementById('profile-dropdown');
  const avatar = document.getElementById('avatar-circle');
  if (!dropdown || !avatar) return;
  if (!dropdown.contains(e.target) && !avatar.contains(e.target)) {
    dropdown.classList.remove('visible');
  }
});

// Close dropdown on Escape key
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const dropdown = document.getElementById('profile-dropdown');
    if (dropdown) dropdown.classList.remove('visible');
    closeEditProfileModal();
    closeChangePasswordModal();
    closeUpgradePlanModal();
  }
});

// Edit Profile Modal
function openEditProfileModal() {
  document.getElementById('profile-dropdown').classList.remove('visible');
  if (currentUserData) {
    document.getElementById('edit-profile-name').value = currentUserData.name || '';
    document.getElementById('edit-profile-email').value = currentUserData.email || '';
    const joinedDate = currentUserData.created_at ? new Date(currentUserData.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : 'N/A';
    document.getElementById('edit-profile-joined').value = joinedDate;
  }
  document.getElementById('edit-profile-modal').classList.remove('hidden');
}

function closeEditProfileModal() {
  const modal = document.getElementById('edit-profile-modal');
  if (modal) modal.classList.add('hidden');
}

async function saveProfileChanges() {
  const name = document.getElementById('edit-profile-name').value.trim();
  const email = document.getElementById('edit-profile-email').value.trim();
  if (!name || !email) {
    showToast('Name and email are required.', 'error');
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update profile.');
    showToast('Profile updated successfully!');
    currentUserData = data.user;
    // Update all UI elements with new user data
    document.getElementById('user-display-name').innerText = data.user.name;
    const initials = data.user.name.substring(0, 2).toUpperCase();
    document.getElementById('avatar-circle').innerText = initials;
    document.getElementById('dropdown-avatar').innerText = initials;
    document.getElementById('dropdown-user-name').innerText = data.user.name;
    document.getElementById('dropdown-user-email').innerText = data.user.email;
    closeEditProfileModal();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Change Password Modal
function openChangePasswordModal() {
  document.getElementById('profile-dropdown').classList.remove('visible');
  document.getElementById('current-password').value = '';
  document.getElementById('new-password').value = '';
  document.getElementById('confirm-new-password').value = '';
  document.getElementById('change-password-modal').classList.remove('hidden');
}

function closeChangePasswordModal() {
  const modal = document.getElementById('change-password-modal');
  if (modal) modal.classList.add('hidden');
}

async function saveNewPassword() {
  const currentPass = document.getElementById('current-password').value;
  const newPass = document.getElementById('new-password').value;
  const confirmPass = document.getElementById('confirm-new-password').value;
  
  if (!currentPass || !newPass || !confirmPass) {
    showToast('All password fields are required.', 'error');
    return;
  }
  if (newPass !== confirmPass) {
    showToast('New passwords do not match.', 'error');
    return;
  }
  if (newPass.length < 6) {
    showToast('New password must be at least 6 characters.', 'error');
    return;
  }
  
  try {
    const res = await fetch(`${API_BASE}/api/change-password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password: currentPass, new_password: newPass })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to change password.');
    showToast('Password changed successfully!');
    closeChangePasswordModal();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Upgrade Plan Modal
function openUpgradePlanModal() {
  document.getElementById('profile-dropdown').classList.remove('visible');
  const modal = document.getElementById('upgrade-plan-modal');
  if (!modal) return;
  
  // Highlight current plan
  const plan = (currentUserData && currentUserData.plan) || 'free';
  document.querySelectorAll('.pricing-card').forEach(card => {
    card.classList.remove('current-plan');
  });
  const currentCard = document.getElementById('plan-card-' + plan);
  if (currentCard) {
    currentCard.classList.add('current-plan');
    const btn = currentCard.querySelector('.pricing-btn');
    if (btn) {
      btn.disabled = true;
      btn.innerText = 'Current Plan';
      btn.className = 'btn btn-secondary btn-sm pricing-btn';
    }
  }
  
  modal.classList.remove('hidden');
}

function closeUpgradePlanModal() {
  const modal = document.getElementById('upgrade-plan-modal');
  if (modal) modal.classList.add('hidden');
}

function selectPlan(planName) {
  showToast(`Upgrade to ${planName.charAt(0).toUpperCase() + planName.slice(1)} plan — Contact support to proceed.`, 'info');
  closeUpgradePlanModal();
}

// Notification Settings (placeholder)
function openNotificationSettings() {
  document.getElementById('profile-dropdown').classList.remove('visible');
  showToast('Notification settings coming soon!', 'info');
}

// Account Activity (placeholder)
function openAccountActivity() {
  document.getElementById('profile-dropdown').classList.remove('visible');
  showToast('Account activity log coming soon!', 'info');
}
