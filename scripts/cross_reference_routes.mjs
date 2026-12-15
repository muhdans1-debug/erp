// scripts/cross_reference_routes.mjs
import fs from 'fs';

const { posRoutes, edgeRoutes } = JSON.parse(fs.readFileSync('scratch/all_backend_routes.json', 'utf8'));
const clientCalls = JSON.parse(fs.readFileSync('scratch/all_client_calls.json', 'utf8'));

// Helper to convert route to a regex pattern
function routeToPattern(routePath) {
  let clean = routePath.split('?')[0].trim();
  // Escape regex special chars except : and *
  let regexStr = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/:[a-zA-Z0-9_]+/g, '/[^/]+')
    .replace(/\*/g, '.*');
  return new RegExp(`^${regexStr}$`);
}

function cleanClientPath(raw) {
  let sub = raw;
  const apiIdx = sub.indexOf('/api/');
  if (apiIdx !== -1) {
    sub = sub.slice(apiIdx);
  } else {
    // If it doesn't have /api/, check if it starts with /
    const slashIdx = sub.indexOf('/');
    if (slashIdx !== -1) sub = sub.slice(slashIdx);
  }

  // Remove query params
  sub = sub.split('?')[0];
  // Replace ${...} or {{...}} with placeholder
  sub = sub.replace(/\$\{.*?\}/g, 'TEST_VAL');
  sub = sub.replace(/\{\{.*?\}\}/g, 'TEST_VAL');
  // Clean trailing punctuation or brackets if regex caught trailing syntax
  sub = sub.replace(/[\)\;\,\'\"\`]+$/, '').trim();
  return sub;
}

// Map of unique declared routes
const declaredPos = new Map();
posRoutes.forEach(r => {
  const key = `${r.method} ${r.path}`;
  if (!declaredPos.has(key)) {
    declaredPos.set(key, { ...r, pattern: routeToPattern(r.path), callers: [] });
  }
});

const declaredEdge = new Map();
edgeRoutes.forEach(r => {
  let fullPath = r.path;
  if (r.file.includes('routes/sales.ts') && !fullPath.startsWith('/api/sales')) fullPath = '/api/sales' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/products.ts') && !fullPath.startsWith('/api/products')) fullPath = '/api/products' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/khata.ts') && !fullPath.startsWith('/api/khata') && !fullPath.startsWith('/api/customers')) fullPath = '/api/khata' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/shifts.ts') && !fullPath.startsWith('/api/shifts')) fullPath = '/api/shifts' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/reports.ts') && !fullPath.startsWith('/api/reports')) fullPath = '/api/reports' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/stores.ts') && !fullPath.startsWith('/api/stores')) fullPath = '/api/stores' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/procurement.ts') && !fullPath.startsWith('/api/procurement')) fullPath = '/api/procurement' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/hardware.ts') && !fullPath.startsWith('/api/hardware')) fullPath = '/api/hardware' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/resilience.ts') && !fullPath.startsWith('/api/resilience')) fullPath = '/api/resilience' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/images.ts') && !fullPath.startsWith('/api/images')) fullPath = '/api/images' + (fullPath === '/' ? '' : fullPath);
  else if (r.file.includes('routes/whatsapp.ts') && !fullPath.startsWith('/api/whatsapp')) fullPath = '/api/whatsapp' + (fullPath === '/' ? '' : fullPath);

  const key = `${r.method} ${fullPath}`;
  if (!declaredEdge.has(key)) {
    declaredEdge.set(key, { ...r, fullPath, pattern: routeToPattern(fullPath), callers: [] });
  }
});

// Check client calls
const unmatchedClientCalls = [];
const matchedClientCalls = [];

for (const call of clientCalls) {
  const cleaned = cleanClientPath(call.rawString);
  let matchedPos = false;
  let matchedEdge = false;

  for (const [key, route] of declaredPos.entries()) {
    if (route.pattern.test(cleaned)) {
      route.callers.push(call);
      matchedPos = true;
    }
  }

  for (const [key, route] of declaredEdge.entries()) {
    if (route.pattern.test(cleaned)) {
      route.callers.push(call);
      matchedEdge = true;
    }
  }

  if (matchedPos || matchedEdge) {
    matchedClientCalls.push({ ...call, cleanedPath: cleaned, matchedPos, matchedEdge });
  } else {
    unmatchedClientCalls.push({ ...call, cleanedPath: cleaned });
  }
}

// Compile stats
const activePosRoutes = [];
const unusedPosRoutes = [];
declaredPos.forEach((val, key) => {
  if (val.callers.length > 0) activePosRoutes.push(val);
  else unusedPosRoutes.push(val);
});

const activeEdgeRoutes = [];
const unusedEdgeRoutes = [];
declaredEdge.forEach((val, key) => {
  if (val.callers.length > 0) activeEdgeRoutes.push(val);
  else unusedEdgeRoutes.push(val);
});

const summary = {
  totalDeclaredPos: declaredPos.size,
  activePos: activePosRoutes.length,
  unusedPos: unusedPosRoutes.length,
  totalDeclaredEdge: declaredEdge.size,
  activeEdge: activeEdgeRoutes.length,
  unusedEdge: unusedEdgeRoutes.length,
  totalClientCalls: clientCalls.length,
  matchedClientCalls: matchedClientCalls.length,
  unmatchedClientCalls: unmatchedClientCalls.length
};

console.log('=== ROUTE ANALYSIS SUMMARY (REFINED) ===');
console.log(summary);

// Group unused routes by category/file
const unusedPosByFile = {};
unusedPosRoutes.forEach(r => {
  unusedPosByFile[r.file] = (unusedPosByFile[r.file] || 0) + 1;
});

const unusedEdgeByFile = {};
unusedEdgeRoutes.forEach(r => {
  unusedEdgeByFile[r.file] = (unusedEdgeByFile[r.file] || 0) + 1;
});

console.log('\nUnused POS Routes by File:', unusedPosByFile);
console.log('\nUnused Edge Routes by File:', unusedEdgeByFile);

fs.writeFileSync('scratch/route_analysis_results.json', JSON.stringify({
  summary,
  unusedPosByFile,
  unusedEdgeByFile,
  activePosRoutes: activePosRoutes.map(r => ({ method: r.method, path: r.path, file: r.file, callersCount: r.callers.length })),
  unusedPosRoutes: unusedPosRoutes.map(r => ({ method: r.method, path: r.path, file: r.file })),
  activeEdgeRoutes: activeEdgeRoutes.map(r => ({ method: r.method, path: r.fullPath || r.path, file: r.file, callersCount: r.callers.length })),
  unusedEdgeRoutes: unusedEdgeRoutes.map(r => ({ method: r.method, path: r.fullPath || r.path, file: r.file })),
  unmatchedClientCalls: unmatchedClientCalls
}, null, 2));

console.log('Saved detailed results to scratch/route_analysis_results.json');
