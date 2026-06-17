const fs = require('fs');
const content = fs.readFileSync('public/app.js', 'utf8');
const lines = content.split('\n');
lines.forEach((line, index) => {
  if (line.includes('API_BASE')) {
    console.log(`${index + 1}: ${line.trim()}`);
  }
});
