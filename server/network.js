// server/network.js - Network interface discovery & prioritization
const os = require('node:os');

function detectHotspotSource(lowerName, addr) {
  if (addr.startsWith('192.168.137.') || lowerName.includes('hotspot') || lowerName.includes('local area connection*')) {
    return 'pc_hotspot';
  }
  // Common Android mobile hotspot (192.168.43.x / 192.168.42.x) and iPhone Personal Hotspot (172.20.10.x)
  if (addr.startsWith('192.168.43.') || addr.startsWith('192.168.42.') || addr.startsWith('172.20.10.')) {
    return 'phone_hotspot';
  }
  return null;
}

function getNetworkInfo(preferredPort = 5050) {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const [name, netList] of Object.entries(interfaces)) {
    if (!netList) continue;
    for (const net of netList) {
      // Only IPv4, non-internal (not loopback)
      if (net.family !== 'IPv4' || net.internal) continue;

      const lowerName = name.toLowerCase();
      const addr = net.address;

      // Skip obviously useless virtual/tunnel addresses (keep iPhone hotspot 172.20.10.x)
      if (lowerName.includes('vethernet') || lowerName.includes('wsl') || lowerName.includes('hyper-v')) continue;
      if ((addr.startsWith('172.') && !addr.startsWith('172.20.10.')) || addr.startsWith('169.254.')) continue;

      const hotspotSource = detectHotspotSource(lowerName, addr);
      let type = 'lan';
      if (hotspotSource) {
        type = 'hotspot';
      } else if (lowerName.includes('wi-fi') || lowerName.includes('wifi') || lowerName.includes('wireless') || lowerName.includes('wlan')) {
        type = 'wifi';
      } else if (lowerName.includes('ethernet') || lowerName.includes('eth') || lowerName.includes('lan')) {
        type = 'ethernet';
      }

      addresses.push({
        name,
        address: addr,
        type,
        ...(hotspotSource ? { hotspotSource } : {}),
        url: `http://${addr}:${preferredPort}`,
      });
    }
  }

  // Sort: active Hotspot first (whether PC-created or phone-created), Wi-Fi second, Ethernet third, LAN last
  const priority = { hotspot: 1, wifi: 2, ethernet: 3, lan: 4, virtual: 99 };
  addresses.sort((a, b) => (priority[a.type] || 50) - (priority[b.type] || 50));

  // Determine primary IP — prefer Hotspot first, then Wi-Fi
  let primary = addresses[0];
  if (primary && primary.type !== 'hotspot' && primary.type !== 'wifi') {
    const wireless = addresses.find(a => a.type === 'hotspot' || a.type === 'wifi');
    if (wireless) primary = wireless;
  }

  if (!primary) {
    primary = {
      name: 'Loopback',
      address: '127.0.0.1',
      type: 'localhost',
      url: `http://localhost:${preferredPort}`,
    };
  }

  const activeHotspot = addresses.find(a => a.type === 'hotspot') || null;

  return {
    primary,
    all: addresses,
    port: preferredPort,
    hotspot: activeHotspot
      ? {
          active: true,
          source: activeHotspot.hotspotSource || 'hotspot',
          name: activeHotspot.name,
          address: activeHotspot.address,
          url: activeHotspot.url,
        }
      : { active: false, source: null, name: null, address: null, url: null },
  };
}

function isLocalAddress(remoteAddress) {
  if (!remoteAddress || typeof remoteAddress !== 'string') return false;
  const normalized = remoteAddress.replace(/^::ffff:/, '');
  if (normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost') {
    return true;
  }
  const interfaces = os.networkInterfaces();
  for (const netList of Object.values(interfaces)) {
    if (!netList) continue;
    for (const net of netList) {
      if (net.address === normalized) return true;
    }
  }
  return false;
}

module.exports = {
  getNetworkInfo,
  isLocalAddress,
};
