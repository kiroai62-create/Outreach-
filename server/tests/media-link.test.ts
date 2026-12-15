import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { MediaLink } from "../src/agent/media-link.js";

/** A stand-in for the media relay: hands each agent connection to the test. */
async function relay() {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  const sockets: WebSocket[] = [];
  const waiting: ((ws: WebSocket) => void)[] = [];
  wss.on("connection", (ws) => {
    const next = waiting.shift();
    if (next) next(ws);
    else sockets.push(ws);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/v1/calls/c1/media`;
  return {
    url,
    next: () => new Promise<WebSocket>((resolve) => (sockets.length ? resolve(sockets.shift()!) : waiting.push(resolve))),
    close: () => new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      http.close(() => resolve());
    }),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(20);
  }
};

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup) await c();
  cleanup = [];
});

describe("agent media link", () => {
  it("keeps the AI on the call when the phone's audio drops and comes back", async () => {
    const r = await relay();
    cleanup.push(r.close);
    const events: string[] = [];
    const audio: number[] = [];
    const link = new MediaLink({
      url: r.url,
      apiKey: "k",
      onStart: (resumed) => events.push(resumed ? "resumed" : "start"),
      onAudio: (pcm) => audio.push(pcm.length),
      onPause: () => events.push("pause"),
      onGone: (reason) => events.push(`gone:${reason}`),
      graceMs: 3000,
    });
    cleanup.push(async () => link.close());
    link.connect();

    let ws = await r.next();
    ws.send(JSON.stringify({ type: "start" }));
    await until(() => events.includes("start"));
    ws.send(Buffer.alloc(640), { binary: true });
    await until(() => audio.length === 1);
    expect(link.send(Buffer.alloc(640))).toBe(true);

    // The phone's side dropped: the relay says stop, then the phone is back.
    ws.send(JSON.stringify({ type: "stop" }));
    await until(() => events.includes("pause"));
    expect(link.send(Buffer.alloc(640))).toBe(false);
    ws.send(JSON.stringify({ type: "start" }));
    await until(() => events.includes("resumed"));

    // The agent's own socket closes (network blip): the link reconnects by itself.
    ws.terminate();
    await until(() => events.filter((e) => e === "pause").length === 2);
    ws = await r.next();
    ws.send(JSON.stringify({ type: "start" }));
    await until(() => events.filter((e) => e === "resumed").length === 2);
    expect(events.some((e) => e.startsWith("gone"))).toBe(false);
  });

  it("gives up when the phone stays away past the grace time", async () => {
    const r = await relay();
    cleanup.push(r.close);
    const events: string[] = [];
    const link = new MediaLink({
      url: r.url,
      apiKey: "k",
      onStart: () => events.push("start"),
      onAudio: () => {},
      onGone: (reason) => events.push(`gone:${reason}`),
      graceMs: 300,
    });
    cleanup.push(async () => link.close());
    link.connect();
    const ws = await r.next();
    ws.send(JSON.stringify({ type: "start" }));
    await until(() => events.includes("start"));
    ws.send(JSON.stringify({ type: "stop" }));
    await until(() => events.some((e) => e.startsWith("gone")));
    expect(events.at(-1)).toMatch(/did not come back/);
  });

  it("stops when another connection takes the call over", async () => {
    const r = await relay();
    cleanup.push(r.close);
    const events: string[] = [];
    const link = new MediaLink({ url: r.url, apiKey: "k", onStart: () => events.push("start"), onAudio: () => {}, onGone: (reason) => events.push(`gone:${reason}`) });
    cleanup.push(async () => link.close());
    link.connect();
    const ws = await r.next();
    ws.close(4000, "replaced by newer connection");
    await until(() => events.some((e) => e.startsWith("gone")));
    expect(events.at(-1)).toContain("replaced");
  });
});
