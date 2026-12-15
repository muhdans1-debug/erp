import fs from 'fs';

function scanFile(filePath, patterns) {
  if (!fs.existsSync(filePath)) return { exists: false };
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const matches = [];
  lines.forEach((line, idx) => {
    for (const p of patterns) {
      if (line.match(p)) {
        matches.push({ line: idx + 1, text: line.trim() });
        break;
      }
    }
  });
  return { exists: true, linesCount: lines.length, matches };
}

console.log('=== KHATA BACKEND SCAN ===');
const khataRoutes = scanFile('pos-mvp/routes/khata.js', [
  /fastify\.(get|post|delete|put)\(/,
  /const handle[A-Za-z0-9]+ =/,
  /\/\/ ===/
]);
console.log('pos-mvp/routes/khata.js lines:', khataRoutes.linesCount);
khataRoutes.matches.forEach(m => console.log(`  [${m.line}] ${m.text}`));

console.log('\n=== EDGE API SCAN ===');
const edgeRoutes = scanFile('askar-edge-api/src/routes/khata.ts', [
  /app\.(get|post|delete|put)\(/,
  /const handle[A-Za-z0-9]+ =/,
  /const fetch[A-Za-z0-9]+ =/
]);
console.log('askar-edge-api/src/routes/khata.ts lines:', edgeRoutes.linesCount);
edgeRoutes.matches.forEach(m => console.log(`  [${m.line}] ${m.text}`));
