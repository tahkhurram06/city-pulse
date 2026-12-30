// Tiny static server for local development: node server.js
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/features.js': 'features.js', '/extras.js': 'extras.js', '/data/history.json': 'data/history.json', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const PORT = process.env.PORT || 5173;

http.createServer((req, res) => {
  const file = FILES[req.url.split('?')[0]];
  // The recording only exists after record.js has run
  if (!file || !fs.existsSync(path.join(__dirname, file))) return res.writeHead(404).end('Not found');
  res.writeHead(200, { 'Content-Type': `${TYPES[path.extname(file)]}; charset=utf-8` });
  fs.createReadStream(path.join(__dirname, file)).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
