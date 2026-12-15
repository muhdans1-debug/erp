// scripts/inventory_client_calls.mjs
import fs from 'fs';
import path from 'path';

function getAllFiles(dirPath, arrayOfFiles = []) {
  if (!fs.existsSync(dirPath)) return arrayOfFiles;
  const files = fs.readdirSync(dirPath);

  files.forEach(file => {
    const fullPath = path.join(dirPath, file);
    if (fs.statSync(fullPath).isDirectory()) {
      if (!['node_modules', '.git', 'dist', '.vercel', '.wrangler'].includes(file)) {
        getAllFiles(fullPath, arrayOfFiles);
      }
    } else {
      if (/\.(js|jsx|ts|tsx|mjs)$/.test(file)) {
        arrayOfFiles.push(fullPath);
      }
    }
  });

  return arrayOfFiles;
}

const clientFolders = [
  'pos-mvp/src',
  'askar-khata-pwa/src',
  'askar-admin-dashboard/src'
];

const clientCalls = [];

for (const folder of clientFolders) {
  const files = getAllFiles(folder);
  console.log(`Scanning ${folder}: ${files.length} source files`);

  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8');

    // Regex to match string literals containing /api/
    const apiStrRegex = /['"`]([^'"`]*\/api\/[^'"`]*)['"`]/g;
    let match;
    while ((match = apiStrRegex.exec(content)) !== null) {
      clientCalls.push({
        file: f.replace(/\\/g, '/'),
        rawString: match[1],
        callContext: content.slice(Math.max(0, match.index - 40), Math.min(content.length, match.index + match[1].length + 40)).replace(/\r?\n/g, ' ')
      });
    }

    // Also regex for fetch( or axios or http calls that use template strings or variables
    const fetchRegex = /fetch\s*\(\s*['"`]([^'"`]+)['"`]/g;
    while ((match = fetchRegex.exec(content)) !== null) {
      if (!match[1].includes('/api/')) {
        clientCalls.push({
          file: f.replace(/\\/g, '/'),
          rawString: match[1],
          callContext: 'fetch(' + match[1] + ')'
        });
      }
    }
  }
}

console.log(`Total client endpoint references captured: ${clientCalls.length}`);
fs.writeFileSync('scratch/all_client_calls.json', JSON.stringify(clientCalls, null, 2));
console.log('Saved to scratch/all_client_calls.json');
