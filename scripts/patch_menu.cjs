// Inserts the SSX submenu into the live "02. Menu" file without discarding live edits.
// Usage: node patch_menu.cjs <live-menu-file> <output-file>
// Exit 0 = output written (patched or already present); exit 1 = structure not recognised.
const fs = require('fs');
const [src, out] = process.argv.slice(2);
const text = fs.readFileSync(src, 'utf8');
const LINE = "if (typeof ssxBuildMenu_ === 'function') bridgeMenu.addSubMenu(ssxBuildMenu_(ui));";

if (text.includes('ssxBuildMenu_')) { fs.writeFileSync(out, text); console.log('    menu already has the SSX submenu'); process.exit(0); }

// Expect exactly one "ui.createMenu('...Shopify-Striven Bridge')" chain ending in ".addToUi();"
const re = /(\n([ \t]*))ui\.createMenu\((['"])([^'"]*Shopify-Striven Bridge)\3\)([\s\S]*?)\.addToUi\(\);/g;
const matches = [...text.matchAll(re)];
if (matches.length !== 1) { console.error('    expected one Shopify-Striven Bridge menu chain, found ' + matches.length); process.exit(1); }
const m = matches[0];
const indent = m[2];
const chain = m[5].replace(/\s+$/, '');
if (/ssx|bridgeMenu/.test(chain) || /\bconst bridgeMenu\b/.test(text)) { console.error('    unexpected existing bridgeMenu name'); process.exit(1); }
const replacement = m[1] + 'const bridgeMenu = ui.createMenu(' + m[3] + m[4] + m[3] + ')' + chain + ';\n\n' +
  indent + '// Sync Engine (SSX) submenu — present only once sync_engine/ files are installed.\n' +
  indent + LINE + '\n\n' + indent + 'bridgeMenu.addToUi();';
const patched = text.slice(0, m.index) + replacement + text.slice(m.index + m[0].length);
new Function(patched); // syntax check: throws on a broken result
fs.writeFileSync(out, patched);
console.log('    menu patched (live edits preserved)');
