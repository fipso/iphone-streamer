# iPhone → Linux Camera Streamer

Stream your iPhone camera to your Linux PC in the highest possible quality via WebRTC, with remote optical zoom control from your desktop.

## Features

- **High-quality WebRTC streaming** — up to 4K @ 30fps, H.264 hardware-encoded on iPhone
- **Remote zoom control** — slider, presets, keyboard shortcuts, mouse wheel
- **Optical lens switching** — switch between ultra-wide, wide, and telephoto lenses
- **Native zoom support** — uses iOS `MediaStreamTrack` zoom API for smooth optical/hybrid zoom
- **Low latency** — peer-to-peer WebRTC (sub-100ms on local network)
- **Wake lock** — prevents iPhone screen from sleeping
- **Live stats** — resolution, bitrate, FPS, codec displayed in real-time

## Requirements

- **Linux PC**: Node.js 18+ installed
- **iPhone**: iOS 15+ with Safari
- **Network**: Both devices on the same WiFi network

## Quick Start

```bash
# 1. Install dependencies
cd iphone-streamer
npm install

# 2. Start the server
npm start

# 3. The server prints URLs — open them:
#    - On iPhone: http://<your-linux-ip>:8080/camera.html
#    - On Linux:  http://localhost:8080/viewer.html
```

## How It Works

```
┌──────────┐    WebRTC (video)    ┌──────────┐
│  iPhone   │ ──────────────────→ │ Linux PC │
│ (camera)  │ ←────────────────── │ (viewer) │
└──────────┘   WebSocket (zoom)   └──────────┘
       ↕                                ↕
   ┌────────────────────────────────────────┐
   │       Node.js Signaling Server         │
   │         (WebSocket relay)              │
   └────────────────────────────────────────┘
```

1. The **Node.js server** handles WebRTC signaling (offer/answer/ICE exchange) and relays zoom commands
2. The **iPhone page** captures the camera at max resolution, streams via WebRTC, and responds to zoom/lens commands
3. The **Linux viewer** displays the stream and sends zoom/lens control commands back

## Zoom Control

| Control              | Action                        |
|----------------------|-------------------------------|
| Slider               | Drag to set zoom level        |
| Preset buttons       | Jump to 1×, 2×, 3×, 5× etc   |
| `+` / `↑`           | Zoom in                       |
| `-` / `↓`           | Zoom out                      |
| `0`                  | Reset to 1×                   |
| Mouse wheel (video)  | Fine zoom control             |
| `F`                  | Toggle fullscreen             |

## Optical Zoom Notes

**Native zoom** (best quality): On iOS Safari, the `MediaStreamTrack.applyConstraints({ zoom })` API
provides access to the iPhone's optical/hybrid zoom system. This means smooth zoom across
all hardware lenses without switching cameras. If your iPhone + iOS version supports this,
the viewer will show "Native optical/hybrid zoom".

**Lens switching** (fallback): If native zoom isn't available, you can switch between
individual camera lenses (ultra-wide 0.5×, wide 1×, telephoto 2×/3×/5×) for discrete
optical zoom steps. Digital zoom fills gaps between lenses.

## Optimizing Quality

The stream is configured for maximum quality by default:
- **Resolution**: Requests 3840×2160 (4K) — falls back to what the device supports
- **Bitrate**: Target 20 Mbps
- **Codec**: Prefers H.264 (hardware-accelerated on iPhone)
- **Frame rate**: 30 fps

If you experience stuttering, your WiFi may be the bottleneck. Try:
- Using 5 GHz WiFi instead of 2.4 GHz
- Moving closer to the router
- Reducing resolution by editing `camera.html` (change `3840`/`2160` to `1920`/`1080`)

## Troubleshooting

**iPhone can't connect**: Make sure both devices are on the same WiFi network. Check your
Linux firewall allows port 8080 (`sudo ufw allow 8080`).

**Camera permission denied**: iOS requires a user gesture to access the camera. Tap the
"Start Camera" button on the iPhone page.

**Black screen on viewer**: Some browser combinations have WebRTC compatibility issues.
Use Chrome or Firefox on Linux for best results.

**Zoom not working**: Native zoom requires iOS 16+ and a compatible iPhone model.
Try lens switching as an alternative.

## Advanced: HTTPS (Required for Some Networks)

If your iPhone refuses camera access over HTTP (some iOS versions require HTTPS), generate
a self-signed certificate:

```bash
openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes
```

Then modify `server.js` to use HTTPS:
```javascript
const https = require('https');
const fs = require('fs');
const server = https.createServer({
  key: fs.readFileSync('key.pem'),
  cert: fs.readFileSync('cert.pem')
}, app);
```

Accept the self-signed certificate warning on your iPhone when opening the camera page.
