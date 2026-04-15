// WebRTC viewer SDK for iphone-streamer.
// Connects to the signaling server, negotiates WebRTC, and exposes
// zoom / lens controls plus incoming video stream + stats as events.

export class ViewerSdk extends EventTarget {
  constructor(opts = {}) {
    super();
    this.url = opts.url ?? ViewerSdk.defaultUrl();
    this.iceServers = opts.iceServers ?? [{ urls: 'stun:stun.l.google.com:19302' }];
    this.autoReconnect = opts.autoReconnect ?? true;
    this.statsIntervalMs = opts.statsIntervalMs ?? 1000;
    this.keepaliveMs = opts.keepaliveMs ?? 20_000;

    this.stream = null;
    this.ws = null;
    this.pc = null;
    this.pendingCandidates = [];
    this.statsTimer = null;
    this.keepaliveTimer = null;
    this.lastBytes = 0;
    this.lastTime = 0;
    this.manualDisconnect = false;
  }

  static defaultUrl() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}`;
  }

  on(event, cb) {
    const handler = (e) => cb(e.detail);
    this.addEventListener(event, handler);
    return () => this.removeEventListener(event, handler);
  }

  connect() {
    this.manualDisconnect = false;
    this.openSocket();
  }

  disconnect() {
    this.manualDisconnect = true;
    this.autoReconnect = false;
    this.stopStats();
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  setZoom(level) {
    this.send({ type: 'zoom', level });
  }

  switchLens(index) {
    this.send({ type: 'switch-lens', index });
  }

  openSocket() {
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      this.send({ type: 'register', role: 'viewer' });
      this.emit('status', 'connected');
      this.startKeepalive();
    };

    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      this.handleMessage(msg);
    };

    ws.onclose = () => {
      this.emit('status', 'disconnected');
      this.stopStats();
      this.stopKeepalive();
      if (this.autoReconnect && !this.manualDisconnect) {
        setTimeout(() => this.openSocket(), 2000);
      }
    };

    ws.onerror = () => ws.close();
  }

  send(msg) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async handleMessage(msg) {
    switch (msg.type) {
      case 'peer-joined':
        if (msg.role === 'camera') this.emit('camera-joined');
        break;
      case 'peer-left':
        if (msg.role === 'camera') this.emit('camera-left');
        break;
      case 'offer':
        await this.handleOffer(msg.sdp);
        break;
      case 'ice-candidate':
        await this.handleRemoteCandidate(msg.candidate);
        break;
      case 'zoom-info':
        this.emit('zoom-info', msg);
        break;
      case 'camera-settings':
        this.emit('camera-settings', msg);
        break;
    }
  }

  async handleOffer(sdp) {
    if (this.pc) this.pc.close();

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: 'ice-candidate', candidate: e.candidate });
    };

    pc.ontrack = (e) => {
      this.stream = e.streams[0];
      this.emit('track', this.stream);
    };

    pc.onconnectionstatechange = () => {
      this.emit('connection-state', pc.connectionState);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    // Start stats polling immediately so the debug overlay works even if
    // ICE never completes and ontrack never fires.
    this.startStats();

    for (const c of this.pendingCandidates) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(c));
      } catch (err) {
        console.warn('flushed addIceCandidate failed', err);
      }
    }
    this.pendingCandidates = [];

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.send({ type: 'answer', sdp: answer });
  }

  async handleRemoteCandidate(candidate) {
    if (this.pc && this.pc.remoteDescription) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('addIceCandidate failed', err);
      }
    } else {
      this.pendingCandidates.push(candidate);
    }
  }

  startStats() {
    if (this.statsIntervalMs <= 0) return;
    this.stopStats();
    this.lastBytes = 0;
    this.lastTime = 0;

    this.statsTimer = setInterval(async () => {
      if (!this.pc) return;
      const reports = await this.pc.getStats();
      const out = {
        iceState: this.pc.iceConnectionState,
        connState: this.pc.connectionState,
      };
      // Selected candidate pair
      const fmtAddr = (a, p) => (a && a.includes(':') ? `[${a}]:${p}` : `${a}:${p}`);
      reports.forEach((report) => {
        if (report.type === 'candidate-pair' && (report.selected || report.nominated) && report.state === 'succeeded') {
          const local = reports.get(report.localCandidateId);
          const remote = reports.get(report.remoteCandidateId);
          if (local && remote) {
            out.selectedPair = `${local.candidateType} ${fmtAddr(local.address, local.port)} ↔ ${remote.candidateType} ${fmtAddr(remote.address, remote.port)}`;
          }
        }
      });
      reports.forEach((report) => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          if (report.frameWidth) out.width = report.frameWidth;
          if (report.frameHeight) out.height = report.frameHeight;
          if (report.framesPerSecond !== undefined) {
            out.fps = Math.round(report.framesPerSecond);
          }
          out.framesReceived = report.framesReceived;
          out.framesDecoded = report.framesDecoded;
          out.framesDropped = report.framesDropped;
          out.keyFramesDecoded = report.keyFramesDecoded;
          out.packetsReceived = report.packetsReceived;
          out.packetsLost = report.packetsLost;
          out.pliCount = report.pliCount;
          out.firCount = report.firCount;
          out.nackCount = report.nackCount;
          out.decoderImplementation = report.decoderImplementation;

          const now = Date.now();
          const bytes = report.bytesReceived || 0;
          if (this.lastTime > 0) {
            const elapsed = (now - this.lastTime) / 1000;
            out.bitrateBps = ((bytes - this.lastBytes) * 8) / elapsed;
          }
          this.lastBytes = bytes;
          this.lastTime = now;

          if (report.codecId) {
            reports.forEach((s) => {
              if (s.id === report.codecId && s.mimeType) {
                out.codec = s.mimeType.replace('video/', '');
                if (s.sdpFmtpLine) out.codecFmtp = s.sdpFmtpLine;
              }
            });
          }
        }
      });
      this.emit('stats', out);
    }, this.statsIntervalMs);
  }

  stopStats() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  startKeepalive() {
    if (this.keepaliveMs <= 0) return;
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      this.send({ type: 'ping', t: Date.now() });
    }, this.keepaliveMs);
  }

  stopKeepalive() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}
