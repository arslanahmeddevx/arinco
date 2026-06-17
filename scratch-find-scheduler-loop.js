const fs = require('fs');
const content = fs.readFileSync('sender-worker.js', 'utf8');
const lines = content.split('\n');

lines.forEach((line, idx) => {
  if (line.includes('manageAutopilotScheduler') || line.includes('checkActiveCampaigns')) {
    console.log(`${idx + 1}: ${line.trim()}`);
  }
});
