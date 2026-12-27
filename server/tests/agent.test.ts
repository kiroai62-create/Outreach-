import request from "supertest";
import { describe, expect, it } from "vitest";
import { Resampler } from "../src/agent/gemini-call-agent.js";
import { createGatewayServer } from "../src/server.js";

const API_KEY = "test-api-key";

describe("Resampler", () => {
  it("converts 24 kHz to 16 kHz with continuous output across chunks", () => {
    const resampler = new Resampler(24000, 16000);
    const ramp = Int16Array.from({ length: 2400 }, (_, i) => i);
    const chunks = [ramp.subarray(0, 1000), ramp.subarray(1000, 1777), ramp.subarray(1777)];
    const out = chunks.flatMap((chunk) => {
      const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      return [...new Int16Array(new Uint8Array(resampler.process(buffer)).buffer)];
    });
    expect(out.length).toBeGreaterThanOrEqual(1599);
    expect(out.length).toBeLessThanOrEqual(1601);
    // A linear ramp stays a ramp with slope 1.5 after 24k -> 16k (steps of 1 or 2 after rounding).
    for (let i = 2; i < out.length; i++) expect([1, 2]).toContain(out[i]! - out[i - 1]!);
    expect((out.at(-1)! - out[1]!) / (out.length - 2)).toBeCloseTo(1.5, 2);
  });
});

describe("AI assistant API", () => {
  it("exposes settings and refuses to take over without a Gemini key", async () => {
    const { httpServer, state } = createGatewayServer({ apiKey: API_KEY });
    const auth = { "x-api-key": API_KEY };

    const info = await request(httpServer).get("/v1/agent").set(auth);
    expect(info.body).toMatchObject({ configured: false, settings: { autoAnswer: false } });

    const updated = await request(httpServer)
      .put("/v1/agent")
      .set(auth)
      .send({ autoAnswer: true, ownerName: "Manu K" });
    expect(updated.body.settings).toMatchObject({ autoAnswer: true, ownerName: "Manu K" });
    expect((await request(httpServer).put("/v1/agent").set(auth).send({ autoAnswer: "yes" })).status).toBe(400);

    state.upsertDevice({ id: "p1" });
    const call = state.createOutgoingCall({ deviceId: "p1", to: "199" });
    const takeOver = await request(httpServer).post(`/v1/calls/${call.id}/agent`).set(auth);
    expect(takeOver.status).toBe(409);
    expect((await request(httpServer).get(`/v1/calls/${call.id}/agent`).set(auth)).body).toMatchObject({
      status: "off",
      transcript: [],
    });
    expect((await request(httpServer).get("/v1/agent/messages").set(auth)).body).toEqual({ messages: [] });
  });
});

describe("no caller is lost", () => {
  const fakeAgent = (lines: { role: "caller" | "agent"; text: string }[], message?: unknown) => ({
    status: "live",
    transcript: lines.map((l) => ({ ...l, at: new Date().toISOString() })),
    message,
    stop() {},
  });

  it("saves what the caller said when the call ends before the AI took their details", async () => {
    const gateway = createGatewayServer({ apiKey: API_KEY });
    gateway.agents.updateSettings({ mode: "receptionist", businessName: "DevsArun" });
    gateway.state.upsertDevice({ id: "p1" });
    const call = gateway.state.createOutgoingCall({ deviceId: "p1", to: "+919812345678" });
    const agents = (gateway.agents as unknown as { agents: Map<string, unknown> }).agents;
    agents.set(call.id, fakeAgent([
      { role: "agent", text: "Namaste! DevsArun mein aapka swagat hai." },
      { role: "caller", text: "Mujhe apne clinic ke liye website chahiye." },
    ]));
    gateway.agents.release(call.id);
    const saved = gateway.agents.getMessage(call.id);
    expect(saved).toMatchObject({ remoteNumber: "+919812345678", business: "DevsArun", reason: expect.stringContaining("clinic ke liye website") });

    // Released twice (several events): still one message.
    agents.set(call.id, fakeAgent([{ role: "caller", text: "again" }]));
    gateway.agents.release(call.id);
    expect(gateway.agents.getMessage(call.id)!.reason).toContain("clinic ke liye website");
  });

  it("does nothing when the caller never spoke or the AI already saved a message", async () => {
    const gateway = createGatewayServer({ apiKey: API_KEY });
    gateway.state.upsertDevice({ id: "p1" });
    const silent = gateway.state.createOutgoingCall({ deviceId: "p1", to: "+919812345679" });
    const agents = (gateway.agents as unknown as { agents: Map<string, unknown> }).agents;
    agents.set(silent.id, fakeAgent([{ role: "agent", text: "Hello ji, kya aap meri awaaz sun pa rahe hain?" }]));
    gateway.agents.release(silent.id);
    expect(gateway.agents.getMessage(silent.id)).toBeUndefined();

    const taken = gateway.state.createOutgoingCall({ deviceId: "p1", to: "+919812345670" });
    agents.set(taken.id, fakeAgent([{ role: "caller", text: "Ravi bol raha hoon" }], { callId: taken.id, reason: "x" }));
    gateway.agents.release(taken.id);
    expect(gateway.agents.getMessage(taken.id)).toBeUndefined();
  });
});
