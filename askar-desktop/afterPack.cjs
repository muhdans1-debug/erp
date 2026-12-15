const fs = require('fs');
const path = require('path');

/**
 * electron-builder strips node_modules inside extraResources by default.
 * Copy staged-runtime/pos-mvp/node_modules into resources/pos-mvp/node_modules
 * before NSIS compresses the installer so the app runs with zero prerequisites.
 */
exports.default = async function afterPack(context) {
  const srcModules = path.join(context.packager.projectDir, 'staged-runtime', 'pos-mvp', 'node_modules');
  const destModules = path.join(context.appOutDir, 'resources', 'pos-mvp', 'node_modules');
  if (!fs.existsSync(srcModules)) {
    throw new Error(`afterPack: missing staged node_modules at ${srcModules}`);
  }
  console.log(`  • copying production pos-mvp/node_modules -> ${destModules}`);
  fs.cpSync(srcModules, destModules, { recursive: true, dereference: true });
};
