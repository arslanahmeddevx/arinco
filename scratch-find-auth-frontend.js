const fs = require('fs');
const content = fs.readFileSync('public/app.js', 'utf8');
const lines = content.split('\n');

lines.forEach((line, idx) => {
  if (line.includes('token') || line.includes('localStorage') || line.includes('login') || line.includes('auth')) {
    if (line.length < 160) {
      console.log(`${idx + 1}: ${line.trim()}`);
    }
  }
});
