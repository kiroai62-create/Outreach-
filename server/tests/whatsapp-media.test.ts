import { EventEmitter } from "node:events";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayServer } from "../src/server.js";
import type { WaSocket, WaSocketFactory } from "../src/whatsapp/manager.js";

const API_KEY = "test-api-key";
const root = { "x-api-key": API_KEY };

class FakeSocket extends EventEmitter implements WaSocket {
  readonly sent: { jid: string; text: string }[] = [];
  user = { id: "919900000001:3@s.whatsapp.net", name: "DevsArun" };
  ev = { on: (event: string, listener: (arg: any) => void) => void this.on(event, listener) };
  async sendMessage(jid: string, content: { text: string }) {
    this.sent.push({ jid, text: content.text });
    return { key: { id: `out-${this.sent.length}` } };
  }
  async sendPresenceUpdate() {}
  async readMessages() {}
  async logout() {}
  end() {}
  receive(message: Record<string, unknown>, from = "919812345678") {
    this.emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: `${from}@s.whatsapp.net`, id: `in-${Math.random()}`, fromMe: false }, pushName: "Ravi", messageTimestamp: Math.floor(Date.now() / 1000), message }],
    });
  }
}

/** Gemini reads media (generateContent) and answers chat (OpenAI-compatible endpoint). */
function stubGemini(description: string, reply: string) {
  const calls: { url: string; body: any }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      const json = url.includes(":generateContent")
        ? { candidates: [{ content: { parts: [{ text: description }] } }] }
        : { choices: [{ message: { content: reply } }] };
      return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

async function connected(options: { download?: (m: any) => Promise<Buffer | undefined> } = {}) {
  const sockets: FakeSocket[] = [];
  const factory: WaSocketFactory = async () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
  const gateway = createGatewayServer({
    apiKey: API_KEY,
    geminiApiKey: "AIzaSyTest-key-123456",
    whatsappSocketFactory: factory,
    whatsappDelayScale: 0,
    whatsappMediaDownloader: options.download ?? (async () => Buffer.from("fake-file-bytes")),
  });
  const http = gateway.httpServer;
  await request(http).put("/v1/agent").set(root).send({ businessName: "DevsArun", about: "Websites, AI calling agents and WhatsApp automation for local businesses." }).expect(200);
  const pending = request(http).post("/v1/whatsapp/connect").set(root).then((r) => r);
  await vi.waitFor(() => expect(sockets.length).toBe(1));
  sockets[0]!.emit("connection.update", { connection: "open" });
  await pending;
  return { gateway, http, socket: sockets[0]! };
}

const systemOf = (calls: { url: string; body: any }[]) => calls.find((c) => c.url.includes("/chat/completions"))!.body.messages[0].content as string;
const lastUserOf = (calls: { url: string; body: any }[]) => {
  const messages = calls.find((c) => c.url.includes("/chat/completions"))!.body.messages as { role: string; content: string }[];
  return messages.filter((m) => m.role === "user").at(-1)!.content;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WhatsApp: the AI reads what customers send", () => {
  it("looks at a photo and answers about what it shows", async () => {
    const { socket } = await connected();
    const calls = stubGemini("A phone screenshot of a website showing the error 'This site can't be reached'.", "Ji, screenshot dekha. Ye domain ka issue lag raha hai.");
    socket.receive({ imageMessage: { mimetype: "image/jpeg", caption: "ye kya error hai?", fileLength: 20_000 } });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));

    const read = calls.find((c) => c.url.includes(":generateContent"))!;
    expect(read.url).toContain("generativelanguage.googleapis.com");
    expect(read.body.contents[0].parts[0].inlineData).toEqual({ mimeType: "image/jpeg", data: Buffer.from("fake-file-bytes").toString("base64") });
    expect(read.body.contents[0].parts[1].text).toContain("ye kya error hai?");
    const said = lastUserOf(calls);
    expect(said).toContain("[Photo bheji] ye kya error hai?");
    expect(said).toContain("This site can't be reached");
    expect(socket.sent[0]!.text).toContain("screenshot dekha");
  });

  it("writes down a voice note so the reply answers what was said", async () => {
    const { socket } = await connected();
    const calls = stubGemini("Mujhe apni dukaan ke liye website banwani hai, kitna kharcha aayega?", "Ji zaroor!");
    socket.receive({ audioMessage: { mimetype: "audio/ogg; codecs=opus", seconds: 6 } });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(calls.find((c) => c.url.includes(":generateContent"))!.body.contents[0].parts[0].inlineData.mimeType).toBe("audio/ogg");
    expect(lastUserOf(calls)).toContain("(Unhone kaha: Mujhe apni dukaan ke liye website banwani hai");
  });

  it("keeps the plain label when the file is too big, unreadable or cannot be downloaded", async () => {
    const { socket } = await connected({ download: async () => { throw new Error("media expired"); } });
    const calls = stubGemini("never used", "Ji, file mil gayi.");
    socket.receive({ documentMessage: { mimetype: "application/pdf", fileName: "quote.pdf", fileLength: 50_000 } });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(calls.some((c) => c.url.includes(":generateContent"))).toBe(false);
    expect(lastUserOf(calls)).toBe("[Document bheja: quote.pdf]");

    socket.receive({ documentMessage: { mimetype: "application/zip", fileName: "site.zip", fileLength: 50_000 } }, "919812345679");
    socket.receive({ videoMessage: { mimetype: "video/mp4", fileLength: 80 * 1024 * 1024 } }, "919812345670");
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    expect(calls.some((c) => c.url.includes(":generateContent"))).toBe(false);
  });

  it("knows the business of a lead from a campaign and asks for a patient, polite tone", async () => {
    const { http, socket } = await connected();
    const csv = ["title,categoryName,address,phone,website", "Raj Sweets,Sweet shop,Boring Road,+91 98765 43210,"].join("\n");
    await request(http).post("/v1/outreach/campaigns?name=Patna&city=Patna").set(root).set("content-type", "text/csv").send(csv).expect(201);
    const calls = stubGemini("unused", "Namaste ji!");
    socket.receive({ conversation: "Haan ji, aapne call kiya tha. Details bhejiye." }, "919876543210");
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const system = systemOf(calls);
    expect(system).toContain("Business name: Raj Sweets");
    expect(system).toContain("Type of business: Sweet shop");
    expect(system).toContain("suggest only the one or two services");
    expect(system).toContain("explain patiently and simply");
    expect(system).toContain("Websites, AI calling agents");

    // Someone who is not on any call list gets no lead section.
    socket.receive({ conversation: "Hello" }, "919811111111");
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    const second = calls.filter((c) => c.url.includes("/chat/completions"))[1]!.body.messages[0].content as string;
    expect(second).not.toContain("was contacted by");
  });
});
