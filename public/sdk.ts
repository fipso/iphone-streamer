// WebRTC viewer SDK for iphone-streamer.
// Connects to the signaling server, negotiates WebRTC, and exposes
// zoom / lens controls plus incoming video stream + stats as events.

export interface ViewerSdkOptions {
  /** WebSocket signaling URL. Defaults to the current origin (wss:// or ws://). */
  url?: string;
  /** ICE servers for the peer connection. */
  iceServers?: RTCIceServer[];
  /** Automatically reconnect when the signaling socket drops. Defaults to true. */
  autoReconnect?: boolean;
  /** Interval in ms for stats polling. Set to 0 to disable. Defaults to 1000. */
  statsIntervalMs?: number;
  /** App-level WebSocket keepalive interval. Set to 0 to disable. Defaults to 20000. */
  keepaliveMs?: number;
}

export interface ZoomInfo {
  min: number;
  max: number;
  step: number;
  current: number;
  native: boolean;
}

export interface CameraLens {
  index: number;
  label: string;
}

export interface CameraSettings {
  lenses: CameraLens[];
  count: number;
}

export interface VideoStats {
  width?: number;
  height?: number;
  fps?: number;
  bitrateBps?: number;
  codec?: string;
}

export type ViewerEventMap = {
  status: 'connected' | 'disconnected';
  'camera-joined': void;
  'camera-left': void;
  track: MediaStream;
  'zoom-info': ZoomInfo;
  'camera-settings': CameraSettings;
  'connection-state': RTCPeerConnectionState;
  stats: VideoStats;
};

type Listener<T> = (detail: T) => void;

export class ViewerSdk extends EventTarget {
  readonly url: string;
  readonly iceServers: RTCIceServer[];
  readonly statsIntervalMs: number;
  readonly keepaliveMs: number;
  autoReconnect: boolean;
  stream: MediaStream | null = null;

  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastBytes = 0;
  private lastTime = 0;
  private manualDisconnect = false;

  constructor(opts: ViewerSdkOptions = {}) {
    super();
    this.url = opts.url ?? ViewerSdk.defaultUrl();
    this.iceServers = opts.iceServers ?? [{ urls: 'stun:stun.l.google.com:19302' }];
    this.autoReconnect = opts.autoReconnect ?? true;
    this.statsIntervalMs = opts.statsIntervalMs ?? 1000;
    this.keepaliveMs = opts.keepaliveMs ?? 20_000;
  }

  static defaultUrl(): string {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}`;
  }

  /** Subscribe to an event. Returns an unsubscribe function. */
  on<K extends keyof ViewerEventMap>(
    event: K,
    cb: Listener<ViewerEventMap[K]>,
  ): () => void {
    const handler = (e: Event) => cb((e as CustomEvent).detail);
    this.addEventListener(event, handler as EventListener);
    return () => this.removeEventListener(event, handler as EventListener);
  }

  /** Open the signaling socket and start negotiating when the camera joins. */
  connect(): void {
    this.manualDisconnect = false;
    this.openSocket();
  }

  /** Close everything. Disables auto-reconnect. */
  disconnect(): void {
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

  /** Ask the camera to change zoom level. */
  setZoom(level: number): void {
    this.send({ type: 'zoom', level });
  }

  /** Ask the camera to switch to a different physical lens by index. */
  switchLens(index: number): void {
    this.send({ type: 'switch-lens', index });
  }

  private openSocket(): void {
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      this.send({ type: 'register', role: 'viewer' });
      this.emit('status', 'connected');
      this.startKeepalive();
    };

    ws.onmessage = (e) => {
      let msg: any;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      void this.handleMessage(msg);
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

  private send(msg: unknown): void {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private emit<K extends keyof ViewerEventMap>(type: K, detail: ViewerEventMap[K]): void {
    this.dispatchEvent(new CustomEvent(type as string, { detail }));
  }

  private async handleMessage(msg: any): Promise<void> {
    switch (msg.type) {
      case 'peer-joined':
        if (msg.role === 'camera') this.emit('camera-joined', undefined as void);
        break;
      case 'peer-left':
        if (msg.role === 'camera') this.emit('camera-left', undefined as void);
        break;
      case 'offer':
        await this.handleOffer(msg.sdp);
        break;
      case 'ice-candidate':
        await this.handleRemoteCandidate(msg.candidate);
        break;
      case 'zoom-info':
        this.emit('zoom-info', msg as ZoomInfo);
        break;
      case 'camera-settings':
        this.emit('camera-settings', msg as CameraSettings);
        break;
    }
  }

  private async handleOffer(sdp: RTCSessionDescriptionInit): Promise<void> {
    if (this.pc) this.pc.close();

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: 'ice-candidate', candidate: e.candidate });
    };

    pc.ontrack = (e) => {
      this.stream = e.streams[0];
      this.emit('track', this.stream);
      this.startStats();
    };

    pc.onconnectionstatechange = () => {
      this.emit('connection-state', pc.connectionState);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));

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

  private async handleRemoteCandidate(candidate: RTCIceCandidateInit): Promise<void> {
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

  private startStats(): void {
    if (this.statsIntervalMs <= 0) return;
    this.stopStats();
    this.lastBytes = 0;
    this.lastTime = 0;

    this.statsTimer = setInterval(async () => {
      if (!this.pc) return;
      const reports = await this.pc.getStats();
      const out: VideoStats = {};
      reports.forEach((report: any) => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          if (report.frameWidth) out.width = report.frameWidth;
          if (report.frameHeight) out.height = report.frameHeight;
          if (report.framesPerSecond !== undefined) {
            out.fps = Math.round(report.framesPerSecond);
          }

          const now = Date.now();
          const bytes = report.bytesReceived || 0;
          if (this.lastTime > 0) {
            const elapsed = (now - this.lastTime) / 1000;
            out.bitrateBps = ((bytes - this.lastBytes) * 8) / elapsed;
          }
          this.lastBytes = bytes;
          this.lastTime = now;

          if (report.codecId) {
            reports.forEach((s: any) => {
              if (s.id === report.codecId && s.mimeType) {
                out.codec = s.mimeType.replace('video/', '');
              }
            });
          }
        }
      });
      this.emit('stats', out);
    }, this.statsIntervalMs);
  }

  private stopStats(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private startKeepalive(): void {
    if (this.keepaliveMs <= 0) return;
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      this.send({ type: 'ping', t: Date.now() });
    }, this.keepaliveMs);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}
