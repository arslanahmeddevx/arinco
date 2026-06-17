const fs = require('fs');
const content = fs.readFileSync('sender-worker.js', 'utf8');
const lines = content.split('\n');

lines.forEach((line, idx) => {
  if (line.includes("status = 'paused'") || line.includes('status = "paused"') || line.includes('UPDATE campaigns SET status =')) {
    if (line.length < 165) {
      console.log(`${idx + 1}: ${line.trim()}`);
    }
  }
});
