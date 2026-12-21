import { WebSocket, type RawData } from "ws";

/**
 * An AI agent's connection to a call's audio (/v1/calls/:id/media). The phone's side of the call
 * audio can drop for a moment (Wi-Fi hiccup, the phone's audio helper restarting): the relay then
 * says "stop", or the socket closes. Ending the AI there would leave the caller in silence for
 * the rest of the call, so the link waits for the phone to come back and reconnects itself.
 * Only when the phone stays away longer than `graceMs` does it give up.
 */
export interface MediaLinkOptions {
  url: string;
  apiKey: string;
  /** The phone's audio is flowing (first time, and again after every drop). */
  onStart(resumed: boolean): void;
  onAudio(pcm: Buffer): void;
  /** The phone's audio stopped for now; the link is trying to get it back. */
  onPause?(): void;
  /** The phone did not come back in time, or the link was closed by the far end for good. */
  onGone(reason: string): void;
  graceMs?: number;
  log?(message: string): void;
}

const RECONNECT_MS = 1_000;
const DEFAULT_GRACE_MS = 25_000;

export class MediaLink {
  private ws?: WebSocket;
  private closed = false;
  private started = false;
  private live = false;
  private lostAt?: number;
  private graceTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;

  constructor(private readonly options: MediaLinkOptions) {}

  get isLive(): boolean {
    return this.live && this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    if (this.closed) return;
    this.options.log?.(`MediaLink connecting to ${this.options.url}`);
    const ws = new WebSocket(this.options.url, { headers: { "x-api-key": this.options.apiKey } });
    this.ws = ws;
    ws.on("message", (data: RawData, isBinary) => {
      if (this.ws !== ws) return;
      if (isBinary) {
        if (this.live) this.options.onAudio(data as Buffer);
        return;
      }
      let control: { type?: string } = {};
      try {
        control = JSON.parse(data.toString()) as { type?: string };
      } catch {
        return;
      }
      this.options.log?.(`MediaLink received control message: ${control.type}`);
      if (control.type === "start") this.onStart();
      if (control.type === "stop") this.lost("phone audio stopped");
    });
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.options.log?.(`MediaLink WebSocket opened, readyState=${ws.readyState}`);
    });
    ws.on("close", (code) => {
      if (this.ws !== ws || this.closed) return;
      // 4000: a newer connection for the same call took over (another agent on this call).
      if (code === 4000) {
        this.give(`replaced by another connection`);
        return;
      }
      this.lost(`media socket closed (${code})`);
      this.scheduleReconnect();
    });
    ws.on("error", (error) => {
      if (this.ws !== ws || this.closed) return;
      this.options.log?.(`media socket error: ${error.message}`);
      // "close" follows and reconnects.
    });
  }

  send(frame: Buffer): boolean {
    if (!this.isLive) return false;
    this.ws!.send(frame, { binary: true });
    return true;
  }

  sendControl(message: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.live = false;
    clearTimeout(this.graceTimer);
    clearTimeout(this.retryTimer);
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }

  private onStart(): void {
    const resumed = this.started;
    this.started = true;
    this.live = true;
    this.options.log?.(`MediaLink onStart: live=${this.live}, wsReadyState=${this.ws?.readyState}, resumed=${resumed}`);
    if (this.lostAt !== undefined) this.options.log?.(`phone audio back after ${Date.now() - this.lostAt} ms`);
    this.lostAt = undefined;
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.options.onStart(resumed);
  }

  private lost(reason: string): void {
    if (this.closed) return;
    const wasLive = this.live;
    this.live = false;
    if (this.lostAt === undefined) {
      this.lostAt = Date.now();
      this.options.log?.(`${reason}; waiting for the phone`);
    }
    if (wasLive) this.options.onPause?.();
    if (!this.graceTimer) {
      this.graceTimer = setTimeout(() => this.give(`phone audio did not come back in ${Math.round((this.options.graceMs ?? DEFAULT_GRACE_MS) / 1000)} s`), this.options.graceMs ?? DEFAULT_GRACE_MS);
      this.graceTimer.unref?.();
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), RECONNECT_MS);
    this.retryTimer.unref?.();
  }

  private give(reason: string): void {
    if (this.closed) return;
    this.close();
    this.options.onGone(reason);
  }
}
