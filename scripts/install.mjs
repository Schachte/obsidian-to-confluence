#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { flags: {}, positionals: [] };
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const [key, ...rest] = token.replace(/^--/, '').split('=');
      const value = rest.length > 0 ? rest.join('=') : argv[i + 1]?.startsWith('--') ? true : argv[++i];
      args.flags[key] = value === undefined ? true : value;
    } else {
      args.positionals.push(token);
    }
  }
  return args;
}

async function findObsidianVaults() {
  const vaults = [];
  const homeDir = os.homedir();

  const commonPaths = [
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Obsidian'),
    path.join(homeDir, 'vaults'),
    homeDir
  ];

  for (const basePath of commonPaths) {
    try {
      if (!fs.existsSync(basePath)) continue;

      const entries = await fsp.readdir(basePath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const vaultPath = path.join(basePath, entry.name);
          const obsidianDir = path.join(vaultPath, '.obsidian');
          if (fs.existsSync(obsidianDir)) {
            vaults.push(vaultPath);
          }
        }
      }
    } catch (err) {
      continue;
    }
  }

  return vaults;
}

async function promptVaultSelection(vaults) {
  if (vaults.length === 0) {
    console.log('[obsidian-install] No Obsidian vaults found automatically.');
    return null;
  }

  console.log('[obsidian-install] Found Obsidian vaults:');
  vaults.forEach((vault, i) => {
    console.log(`  ${i + 1}. ${vault}`);
  });

  if (vaults.length === 1) {
    console.log(`[obsidian-install] Using the only vault found: ${vaults[0]}`);
    return vaults[0];
  }

  return vaults[0];
}

async function readManifest() {
  const manifestPath = path.join(projectRoot, 'manifest.json');
  const raw = await fsp.readFile(manifestPath, 'utf8');
  return JSON.parse(raw);
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function cleanInstall(targetDir) {
  if (fs.existsSync(targetDir)) {
    console.log(`[obsidian-install] Removing existing installation: ${targetDir}`);
    await fsp.rm(targetDir, { recursive: true, force: true });
  }
  await ensureDir(targetDir);
}

async function buildProject() {
  console.log('[obsidian-install] Building project...');
  const { spawn } = await import('node:child_process');

  return new Promise((resolve, reject) => {
    const build = spawn('npm', ['run', 'build'], {
      cwd: projectRoot,
      stdio: 'inherit'
    });

    build.on('close', (code) => {
      if (code === 0) {
        console.log('[obsidian-install] Build completed successfully.');
        resolve();
      } else {
        reject(new Error(`Build failed with exit code ${code}`));
      }
    });

    build.on('error', reject);
  });
}

async function verifyBuildFiles() {
  const distDir = path.join(projectRoot, 'dist');
  const mainJs = path.join(distDir, 'main.js');
  const manifestJson = path.join(projectRoot, 'manifest.json');

  const missing = [];

  if (!fs.existsSync(mainJs)) {
    missing.push('dist/main.js');
  }

  if (!fs.existsSync(manifestJson)) {
    missing.push('manifest.json');
  }

  if (missing.length > 0) {
    throw new Error(`Required files missing: ${missing.join(', ')}. Run 'npm run build' first.`);
  }

  return true;
}

async function copyFileSafe(src, destDir) {
  try {
    await ensureDir(destDir);
    const dest = path.join(destDir, path.basename(src));
    await fsp.copyFile(src, dest);
    console.log(`Copied: ${src} -> ${dest}`);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function copyMany(globLike, destDir) {
  const dir = path.dirname(globLike);
  const base = path.basename(globLike);
  if (!fs.existsSync(dir)) return 0;
  const entries = await fsp.readdir(dir);
  const regex = new RegExp('^' + base.replace(/[.+^${}()|\[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  let count = 0;
  for (const e of entries) {
    if (regex.test(e)) {
      const src = path.join(dir, e);
      const ok = await copyFileSafe(src, destDir);
      if (ok) count++;
    }
  }
  return count;
}

async function main() {
  const { flags } = parseArgs(process.argv);

  console.log('[obsidian-install] Obsidian Confluence Publish Plugin Installer');
  console.log('='.repeat(60));

  let vaultPath = flags.vault || process.env.OBSIDIAN_VAULT;

  if (flags['auto-detect'] || (!vaultPath && !flags.vault)) {
    console.log('[obsidian-install] Auto-detecting Obsidian vaults...');
    const vaults = await findObsidianVaults();
    vaultPath = await promptVaultSelection(vaults);
  }

  if (!vaultPath) {
    console.log('[obsidian-install] No vault provided or found.');
    console.log('  Install options:');
    console.log('    - npm run install:plugin -- --vault "/path/to/Your Vault"');
    console.log('    - npm run install:auto (auto-detect vaults)');
    console.log('    - OBSIDIAN_VAULT="/path/to/Your Vault" npm run install:plugin');
    console.log('    - npm run install:fresh -- --vault "/path/to/Your Vault" (clean install)');
    process.exit(0);
  }

  if (!fs.existsSync(vaultPath)) {
    console.error(`[obsidian-install] Vault path does not exist: ${vaultPath}`);
    process.exit(1);
  }

  const obsidianDir = path.join(vaultPath, '.obsidian');
  if (!fs.existsSync(obsidianDir)) {
    console.error(`[obsidian-install] Not a valid Obsidian vault (missing .obsidian directory): ${vaultPath}`);
    process.exit(1);
  }

  console.log(`[obsidian-install] Target vault: ${vaultPath}`);

  if (flags.fresh || flags.build) {
    await buildProject();
  } else {
    try {
      await verifyBuildFiles();
    } catch (err) {
      console.log(`[obsidian-install] ${err.message}`);
      console.log('[obsidian-install] Auto-building...');
      await buildProject();
    }
  }

  const manifest = await readManifest();
  const pluginId = flags['plugin-id'] || manifest.id;
  if (!pluginId) {
    console.error('[obsidian-install] Could not determine plugin id from manifest.');
    process.exit(1);
  }

  const targetDir = path.join(vaultPath, '.obsidian', 'plugins', pluginId);

  if (flags.fresh) {
    await cleanInstall(targetDir);
  } else {
    await ensureDir(targetDir);
  }

  console.log(`[obsidian-install] Installing plugin "${pluginId}"...`);

  const distDir = path.join(projectRoot, 'dist');
  const mainJs = path.join(distDir, 'main.js');
  const stylesCss = path.join(distDir, 'styles.css');
  const manifestJson = path.join(projectRoot, 'manifest.json');

  let filesInstalled = 0;

  if (await copyFileSafe(manifestJson, targetDir)) {
    filesInstalled++;
  } else {
    console.error('[obsidian-install] Failed to copy manifest.json');
    process.exit(1);
  }

  if (await copyFileSafe(mainJs, targetDir)) {
    filesInstalled++;
  } else {
    console.error('[obsidian-install] Failed to copy main.js. Build may have failed.');
    process.exit(1);
  }

  let cssCount = 0;
  cssCount += (await copyFileSafe(stylesCss, targetDir)) ? 1 : 0;
  if (cssCount === 0) {
    cssCount += await copyMany(path.join(distDir, 'assets', '*.css'), targetDir);
  }
  filesInstalled += cssCount;

  const assetsDir = path.join(distDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    const assetCount = await copyMany(path.join(assetsDir, '*'), targetDir);
    if (assetCount > 0) {
      console.log(`[obsidian-install] Copied ${assetCount} additional asset file(s).`);
      filesInstalled += assetCount;
    }
  }

  const otherFiles = ['README.md', 'LICENSE', 'versions.json'];
  for (const file of otherFiles) {
    const srcPath = path.join(projectRoot, file);
    if (fs.existsSync(srcPath)) {
      if (await copyFileSafe(srcPath, targetDir)) {
        filesInstalled++;
      }
    }
  }

  console.log('='.repeat(60));
  console.log(`[obsidian-install] ✅ Installation completed successfully!`);
  console.log(`[obsidian-install] Plugin: ${manifest.name} v${manifest.version}`);
  console.log(`[obsidian-install] Location: ${targetDir}`);
  console.log(`[obsidian-install] Files installed: ${filesInstalled}`);
  console.log('');
  console.log('🔄 Please restart Obsidian or reload plugins to see the changes.');
  console.log('⚙️  Enable the plugin in Settings > Community plugins');
  console.log('='.repeat(60));
}

main().catch((err) => {
  console.error('');
  console.error('='.repeat(60));
  console.error(`[obsidian-install] ❌ Installation failed:`);
  console.error(`[obsidian-install] ${err.message}`);
  if (process.env.DEBUG) {
    console.error('[obsidian-install] Stack trace:', err.stack);
  }
  console.error('='.repeat(60));
  console.error('💡 Troubleshooting tips:');
  console.error('   - Make sure the vault path is correct');
  console.error('   - Try running: npm run build');
  console.error('   - For clean install: npm run install:fresh -- --vault "/path/to/vault"');
  console.error('   - Set DEBUG=1 for detailed error info');
  console.error('='.repeat(60));
  process.exit(1);
});
