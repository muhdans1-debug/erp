// scripts/inventory_routes.mjs
import fs from 'fs';
import path from 'path';

// Helper to extract routes from Fastify / Express / Hono files
function extractRoutesFromContent(filePath, content) {
  const routes = [];
  
  // Patterns for Fastify: fastify.get('/url', ...), fastify.post(...), fastify.route({ method: ..., url: ... })
  // Patterns for Hono: router.get('/url', ...), app.get('/url', ...), app.route(...)
  const methodRegex = /(?:fastify|app|router|salesRouter|productsRouter|khataRouter|shiftsRouter|reportsRouter|storesRouter|procurementRouter|hardwareRouter|resilienceRouter|imagesRouter|whatsappRouter)\.(get|post|put|delete|patch|options|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  
  let match;
  while ((match = methodRegex.exec(content)) !== null) {
    routes.push({
      file: filePath,
      method: match[1].toUpperCase(),
      path: match[2]
    });
  }

  // Also check for fastify.route({ method: 'GET', url: '/...' })
  const routeObjRegex = /fastify\.route\s*\(\s*\{[^}]*method:\s*['"`]([^'"`]+)['"`][^}]*url:\s*['"`]([^'"`]+)['"`]/g;
  while ((match = routeObjRegex.exec(content)) !== null) {
    routes.push({
      file: filePath,
      method: match[1].toUpperCase(),
      path: match[2]
    });
  }

  return routes;
}

const posBackendFiles = [
  'pos-mvp/server.js',
  'pos-mvp/routes/sales.js',
  'pos-mvp/routes/products.js',
  'pos-mvp/routes/khata.js',
  'pos-mvp/routes/hardware.js',
  'pos-mvp/routes/shifts.js',
  'pos-mvp/routes/reports.js',
  'pos-mvp/routes/procurement.js',
  'pos-mvp/routes/resilience.js',
  'pos-mvp/routes/whatsapp.js'
];

const edgeBackendFiles = [
  'askar-edge-api/src/index.ts',
  'askar-edge-api/src/routes/sales.ts',
  'askar-edge-api/src/routes/products.ts',
  'askar-edge-api/src/routes/khata.ts',
  'askar-edge-api/src/routes/shifts.ts',
  'askar-edge-api/src/routes/reports.ts',
  'askar-edge-api/src/routes/stores.ts',
  'askar-edge-api/src/routes/procurement.ts',
  'askar-edge-api/src/routes/hardware.ts',
  'askar-edge-api/src/routes/resilience.ts',
  'askar-edge-api/src/routes/images.ts',
  'askar-edge-api/src/routes/whatsapp.ts'
];

console.log('=== EXTRACTING POS MVP BACKEND ROUTES ===');
const posRoutes = [];
for (const f of posBackendFiles) {
  if (fs.existsSync(f)) {
    const content = fs.readFileSync(f, 'utf8');
    const r = extractRoutesFromContent(f, content);
    console.log(`[${f}]: found ${r.length} route declarations`);
    posRoutes.push(...r);
  }
}
console.log(`Total POS MVP Routes: ${posRoutes.length}`);

console.log('\n=== EXTRACTING CLOUDFLARE EDGE API ROUTES ===');
const edgeRoutes = [];
for (const f of edgeBackendFiles) {
  if (fs.existsSync(f)) {
    const content = fs.readFileSync(f, 'utf8');
    const r = extractRoutesFromContent(f, content);
    console.log(`[${f}]: found ${r.length} route declarations`);
    edgeRoutes.push(...r);
  }
}
console.log(`Total Edge API Routes: ${edgeRoutes.length}`);

fs.writeFileSync('scratch/all_backend_routes.json', JSON.stringify({ posRoutes, edgeRoutes }, null, 2));
console.log('Wrote to scratch/all_backend_routes.json');
