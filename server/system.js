// server/system.js - Windows native integrations (Explorer, Bluetooth, Hotspot)
const { exec, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config.js');

function openDownloadsFolder(targetPath = null) {
  let pathToOpen = config.downloadsDir;
  if (typeof targetPath === 'string' && targetPath.trim()) {
    const resolved = path.resolve(targetPath);
    if (fs.existsSync(resolved)) {
      pathToOpen = resolved;
    }
  }

  if (pathToOpen === config.downloadsDir && !fs.existsSync(pathToOpen)) {
    fs.mkdirSync(pathToOpen, { recursive: true });
  }

  if (process.platform === 'win32') {
    // Use spawn with argument array (no shell) to prevent command injection
    const args = fs.existsSync(pathToOpen) && fs.statSync(pathToOpen).isFile()
      ? ['/select,', pathToOpen]
      : [pathToOpen];
    const proc = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
    });
    proc.on('error', () => {});
    proc.unref();
    return true;
  }
  return false;
}

function launchBluetoothTransfer() {
  if (process.platform === 'win32') {
    const fsquirtPath = 'C:\\Windows\\System32\\fsquirt.exe';
    if (fs.existsSync(fsquirtPath)) {
      // Detached spawn so it runs independently
      const proc = spawn(fsquirtPath, [], {
        detached: true,
        stdio: 'ignore',
      });
      proc.unref();
      return { success: true, message: 'Windows Bluetooth Transfer Wizard launched.' };
    }
  }
  return { success: false, message: 'fsquirt.exe not found or non-Windows system.' };
}

function openHotspotSettings() {
  if (process.platform === 'win32') {
    exec('start ms-settings:network-mobilehotspot');
    return { success: true };
  }
  return { success: false, message: 'Only supported on Windows.' };
}

function openBluetoothSettings() {
  if (process.platform === 'win32') {
    exec('start ms-settings:bluetooth');
    return { success: true };
  }
  return { success: false, message: 'Only supported on Windows.' };
}

function setDownloadsDirectory(newPath) {
  if (!newPath || typeof newPath !== 'string' || !newPath.trim()) return false;
  try {
    const resolved = path.resolve(newPath.trim());
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      return false;
    }
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    // Verify directory is writable
    fs.accessSync(resolved, fs.constants.W_OK);
    config.downloadsDir = resolved;
    return true;
  } catch (err) {
    console.error('Failed to change downloads dir:', err);
    return false;
  }
}

module.exports = {
  openDownloadsFolder,
  launchBluetoothTransfer,
  openHotspotSettings,
  openBluetoothSettings,
  setDownloadsDirectory,
};
