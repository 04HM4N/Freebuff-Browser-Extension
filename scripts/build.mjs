// Builds installable extension folders and .zip archives for each browser.
//   dist/chrome/   dist/firefox/   dist/orion/
//   dist/freebuff-browser-<target>-<version>.zip
// The Chrome build also loads unpacked in Edge; the Orion build is what you
// import on iOS (zip or folder via the Files app).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZip } from './png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const DIST_DIR = path.join(ROOT, 'dist');

const TARGETS = [
  { id: 'chrome', manifest: 'manifest.chrome.json', label: 'Chrome / Edge (load unpacked)' },
  { id: 'firefox', manifest: 'manifest.firefox.json', label: 'Firefox (about:debugging)' },
  { id: 'orion', manifest: 'manifest.orion.json', label: 'Orion on iOS (import zip or folder)' },
];

function readPkg() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

function collect(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(abs, rel));
    else if (entry.isFile()) out.push({ rel, abs });
  }
  return out;
}

function copyInto(targetDir) {
  const sources = [path.join(EXT_DIR, 'src'), path.join(EXT_DIR, 'icons')];
  for (const source of sources) {
    if (!fs.existsSync(source)) continue;
    const base = path.basename(source);
    for (const file of collect(source)) {
      const destination = path.join(targetDir, base, file.rel);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(file.abs, destination);
    }
  }
}

function main() {
  const pkg = readPkg();
  fs.mkdirSync(DIST_DIR, { recursive: true });

  for (const target of TARGETS) {
    const manifestPath = path.join(EXT_DIR, target.manifest);
    if (!fs.existsSync(manifestPath)) {
      console.error(`missing ${target.manifest}`);
      process.exitCode = 1;
      continue;
    }

    const targetDir = path.join(DIST_DIR, target.id);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    copyInto(targetDir);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.version = pkg.version;
    fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    const entries = collect(targetDir).map((file) => ({
      name: file.rel,
      data: fs.readFileSync(file.abs),
    }));
    const zipPath = path.join(DIST_DIR, `freebuff-browser-${target.id}-${pkg.version}.zip`);
    fs.writeFileSync(zipPath, createZip(entries));

    const size = (fs.statSync(zipPath).size / 1024).toFixed(1);
    console.log(`${target.id.padEnd(8)} → dist/${target.id}/  (${entries.length} files)`);
    console.log(`           → dist/${path.basename(zipPath)}  ${size} KB   ${target.label}`);
  }

  console.log('\nLoad it:');
  console.log('  Chrome   chrome://extensions → Developer mode → Load unpacked → dist/chrome');
  console.log('  Firefox  about:debugging#/runtime/this-firefox → Load Temporary Add-on → dist/firefox/manifest.json');
  console.log('  Orion    import dist/freebuff-browser-orion-<version>.zip (or the dist/orion folder)');
}

main();
