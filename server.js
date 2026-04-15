const express = require('express');
const https = require('https');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const path = require('path');
const os = require('os');
const forge = require('node-forge');

const app = express();

const CERT_DIR = path.join(__dirname, '.certs');
const CA_CERT_PATH = path.join(CERT_DIR, 'ca.pem');
const CA_KEY_PATH = path.join(CERT_DIR, 'ca-key.pem');
const CERT_PATH = path.join(CERT_DIR, 'cert.pem');
const KEY_PATH = path.join(CERT_DIR, 'key.pem');

function currentLanIps() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
}

function randomSerial() {
  // 16 hex chars → positive 64-bit serial
  return '00' + forge.util.bytesToHex(forge.random.getBytesSync(8));
}

function createRootCa() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  // Roots are allowed to be long-lived; Apple's 398-day rule applies only to server leafs.
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);

  const attrs = [
    { name: 'commonName', value: 'iphone-streamer Root CA' },
    { name: 'organizationName', value: 'iphone-streamer' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs); // self-signed
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function createLeaf(ca, ips) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  // ≤398 days for Apple / browser compatibility.
  cert.validity.notAfter.setDate(cert.validity.notBefore.getDate() + 397);

  cert.setSubject([{ name: 'commonName', value: 'iphone-streamer.local' }]);
  cert.setIssuer(ca.cert.subject.attributes);

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: 'iphone-streamer.local' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
    {
      name: 'authorityKeyIdentifier',
      authorityCertIssuer: true,
      serialNumber: ca.cert.serialNumber,
    },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function writePems({ ca, leaf }) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(CA_CERT_PATH, forge.pki.certificateToPem(ca.cert));
  fs.writeFileSync(CA_KEY_PATH, forge.pki.privateKeyToPem(ca.key));
  fs.writeFileSync(CERT_PATH, forge.pki.certificateToPem(leaf.cert));
  fs.writeFileSync(KEY_PATH, forge.pki.privateKeyToPem(leaf.key));
}

function loadExistingCa() {
  if (!fs.existsSync(CA_CERT_PATH) || !fs.existsSync(CA_KEY_PATH)) return null;
  return {
    cert: forge.pki.certificateFromPem(fs.readFileSync(CA_CERT_PATH, 'utf8')),
    key: forge.pki.privateKeyFromPem(fs.readFileSync(CA_KEY_PATH, 'utf8')),
  };
}

function certCoversCurrentIps(certPem) {
  const ips = currentLanIps();
  if (ips.length === 0) return true;
  const txt = certPem.toString();
  return ips.every((ip) => txt.includes(ip));
}

function loadOrCreateCert() {
  const ips = currentLanIps();
  let ca = loadExistingCa();

  // Reuse the existing CA if possible — otherwise every restart would invalidate
  // the trust the user already installed on their iPhone.
  if (!ca) {
    console.log('[cert] generating new root CA');
    ca = createRootCa();
  }

  // If the leaf already exists and still covers every current LAN IP, reuse it.
  if (fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH)) {
    const leafPem = fs.readFileSync(CERT_PATH);
    if (certCoversCurrentIps(leafPem)) {
      return {
        cert: leafPem + fs.readFileSync(CA_CERT_PATH),
        key: fs.readFileSync(KEY_PATH),
      };
    }
    console.log('[cert] LAN IP changed — regenerating leaf cert');
  }

  const leaf = createLeaf(ca, ips);
  writePems({ ca, leaf });
  console.log(`[cert] leaf covers: ${ips.join(', ') || '(no LAN IPs)'}`);

  // Serve leaf + CA as a chain so clients that already trust the CA validate cleanly.
  return {
    cert: forge.pki.certificateToPem(leaf.cert) + forge.pki.certificateToPem(ca.cert),
    key: forge.pki.privateKeyToPem(leaf.key),
  };
}

const server = https.createServer(loadOrCreateCert(), app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 8443;

app.use(express.static(path.join(__dirname, 'public')));

// Serve the root CA for manual trust install on iOS / other devices.
// iOS Safari recognises application/x-x509-ca-cert and triggers the profile install flow.
app.get('/cert.crt', (req, res) => {
  res.setHeader('Content-Type', 'application/x-x509-ca-cert');
  res.setHeader('Content-Disposition', 'attachment; filename="iphone-streamer-ca.crt"');
  res.sendFile(CA_CERT_PATH);
});

// Track connected clients
const clients = { camera: null, viewer: null };

// Heartbeat: kill any socket that stops answering pings so iOS Safari tabs
// which silently drop the connection get cleaned up and can reconnect fresh.
const HEARTBEAT_MS = 25_000;
function heartbeat() { this.isAlive = true; }
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      return ws.terminate();
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeatInterval));

// Pick the best LAN-facing IPv4 for rewriting loopback clients (viewer on
// same machine as server). Skips Docker bridges (172.16/12), Tailscale /
// CGNAT (100.64/10) and link-local.
function preferredLanIp() {
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal && n.address);
  const isDockerBridge = (a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a);
  const isCgnat = (a) => a.startsWith('100.');
  const isLinkLocal = (a) => a.startsWith('169.254.');
  const good = ips.filter(
    (n) => !isDockerBridge(n.address) && !isCgnat(n.address) && !isLinkLocal(n.address)
  );
  return (good[0] || ips[0] || {}).address;
}

// Strip IPv4-in-IPv6 prefix and substitute a real LAN IP for loopback clients.
// Without this, a viewer running in a browser on the same host as the server
// connects from 127.0.0.1; rewriting mDNS candidates to 127.0.0.1 makes the
// iPhone try to reach its own loopback → no media flow.
function normalizeIp(addr) {
  if (!addr) return addr;
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '127.0.0.1' || addr === '::1') {
    const lan = preferredLanIp();
    if (lan) return lan;
  }
  return addr;
}

// Browsers on iOS (and Chrome when mic/camera perms aren't granted to the origin)
// obfuscate LAN IPs in ICE candidates as `<uuid>.local` mDNS hostnames. On a Linux
// viewer without avahi/nss-mdns, those names can't be resolved → ICE fails. Since
// we know the client's real LAN IP from its WebSocket TCP peer address, we rewrite
// `.local` host candidates in transit.
function rewriteMdnsCandidate(candidate, senderIp) {
  if (!candidate || !senderIp) return candidate;
  const line = candidate.candidate;
  if (!line || !/\.local\b/i.test(line)) return candidate;

  const parts = line.split(' ');
  if (parts.length < 8) return candidate;
  if (!/\.local$/i.test(parts[4])) return candidate;

  parts[4] = senderIp;
  const rewritten = parts.join(' ');
  console.log(`[ice] rewrote mDNS ${candidate.candidate} → ${rewritten}`);
  return { ...candidate, candidate: rewritten, address: senderIp };
}

// On dual-stack networks, ICE may pick an IPv6 path that completes STUN but
// silently drops RTP (ISP IPv6 firewall, MTU issues, asymmetric routing).
// We saw this on iPhone 11 Pro Max: ICE "connected" via public IPv6 but 0 media
// bytes arrived. Filtering out IPv6 candidates forces both sides onto IPv4 LAN.
function isIpv6Candidate(candidate) {
  if (!candidate || !candidate.candidate) return false;
  const parts = candidate.candidate.split(' ');
  if (parts.length < 5) return false;
  const addr = parts[4];
  // IPv6 if it contains a colon (IPv4 uses dots only). Skip mDNS .local names.
  return addr.includes(':') && !/\.local$/i.test(addr);
}

wss.on('connection', (ws, req) => {
  let role = null;
  ws.isAlive = true;
  const rawIp = req.socket && req.socket.remoteAddress;
  ws.peerIp = normalizeIp(rawIp);
  console.log(`[ws] connection from ${rawIp}${ws.peerIp !== rawIp ? ` → ${ws.peerIp}` : ''}`);
  ws.on('pong', heartbeat);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'register':
        role = msg.role; // 'camera' or 'viewer'
        clients[role] = ws;
        console.log(`[+] ${role} connected`);

        // Notify the other peer
        const peer = role === 'camera' ? clients.viewer : clients.camera;
        if (peer && peer.readyState === 1) {
          peer.send(JSON.stringify({ type: 'peer-joined', role }));
          ws.send(JSON.stringify({ type: 'peer-joined', role: role === 'camera' ? 'viewer' : 'camera' }));
        }
        break;

      case 'offer':
      case 'answer':
        // Forward signaling messages to the other peer
        {
          const target = role === 'camera' ? clients.viewer : clients.camera;
          if (target && target.readyState === 1) {
            target.send(JSON.stringify(msg));
          }
        }
        break;

      case 'ice-candidate':
        {
          const target = role === 'camera' ? clients.viewer : clients.camera;
          if (target && target.readyState === 1) {
            if (isIpv6Candidate(msg.candidate)) {
              console.log(`[ice] dropping IPv6 candidate from ${role}: ${msg.candidate.candidate}`);
              break;
            }
            const rewritten = rewriteMdnsCandidate(msg.candidate, ws.peerIp);
            target.send(JSON.stringify({ ...msg, candidate: rewritten }));
          }
        }
        break;

      case 'zoom':
        // Forward zoom commands from viewer to camera
        if (clients.camera && clients.camera.readyState === 1) {
          clients.camera.send(JSON.stringify(msg));
        }
        break;

      case 'zoom-info':
        // Forward zoom capabilities from camera to viewer
        if (clients.viewer && clients.viewer.readyState === 1) {
          clients.viewer.send(JSON.stringify(msg));
        }
        break;

      case 'switch-lens':
        // Forward lens switch commands from viewer to camera
        if (clients.camera && clients.camera.readyState === 1) {
          clients.camera.send(JSON.stringify(msg));
        }
        break;

      case 'camera-settings':
        // Forward camera settings/capabilities from camera to viewer
        if (clients.viewer && clients.viewer.readyState === 1) {
          clients.viewer.send(JSON.stringify(msg));
        }
        break;

      case 'ping':
        // App-level keepalive. Swallow it; protocol-level pings handle the real liveness check.
        break;

      default:
        // Forward any other messages to the other peer
        const other = role === 'camera' ? clients.viewer : clients.camera;
        if (other && other.readyState === 1) {
          other.send(JSON.stringify(msg));
        }
    }
  });

  ws.on('close', () => {
    if (role) {
      console.log(`[-] ${role} disconnected`);
      clients[role] = null;
      // Notify the other peer
      const peer = role === 'camera' ? clients.viewer : clients.camera;
      if (peer && peer.readyState === 1) {
        peer.send(JSON.stringify({ type: 'peer-left', role }));
      }
    }
  });
});

// Get local IP addresses for easy access
function getLocalIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ iface: name, address: net.address });
      }
    }
  }
  return ips;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n' + '='.repeat(60));
  console.log('  iPhone → Linux Camera Streamer');
  console.log('='.repeat(60));
  console.log(`\n  Server running on port ${PORT}\n`);

  const ips = getLocalIPs();
  if (ips.length > 0) {
    console.log('  Open on your iPhone (same WiFi network):');
    ips.forEach(({ iface, address }) => {
      console.log(`    https://${address}:${PORT}/camera.html  (${iface})`);
    });
    console.log('\n  Open on this Linux PC:');
    console.log(`    https://localhost:${PORT}/viewer.html`);
  } else {
    console.log(`  Camera (iPhone): https://<your-ip>:${PORT}/camera.html`);
    console.log(`  Viewer (Linux):  https://localhost:${PORT}/viewer.html`);
  }
  console.log('\n  Note: self-signed cert — accept the warning in Safari once.');

  console.log('\n' + '='.repeat(60) + '\n');
});
