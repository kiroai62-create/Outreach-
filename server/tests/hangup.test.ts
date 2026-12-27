import { describe, expect, it, vi } from "vitest";
import { GeminiCallAgent } from "../src/agent/gemini-call-agent.js";

/** The agent without a Live connection: tools and transcripts are driven by hand. */
function agent() {
  const onHangup = vi.fn();
  const cues: string[] = [];
  const a = new GeminiCallAgent({
    callId: "c1", remoteNumber: "+919999999999", mediaUrl: "ws://x", apiKey: "k", voice: "Kore",
    ownerName: "Arun", about: "", mode: "receptionist", businessName: "DevsArun",
    geminiApiKey: "g", model: "m", onMessage: () => undefined, onHangup, onEnded: () => undefined,
  } as never);
  const raw = a as unknown as {
    runTool(name: string, args: Record<string, unknown>): Promise<string>;
    onGemini(message: unknown): void;
    session: unknown;
  };
  raw.session = { sendClientContent: (c: { turns: { parts: { text: string }[] }[] }) => cues.push(c.turns[0]!.parts[0]!.text) };
  const heard = (text: string) => raw.onGemini({ serverContent: { inputTranscription: { text } } });
  return { a, raw, onHangup, cues, heard };
}

describe("hang-up after the goodbye", () => {
  it("hangs up even when the agent is stopped before the goodbye finished", async () => {
    const { a, raw, onHangup } = agent();
    await raw.runTool("end_call", {});
    expect(onHangup).not.toHaveBeenCalled();
    a.stop();
    expect(onHangup).toHaveBeenCalledTimes(1);
  });

  it("stays on the call when the caller asks something after the goodbye, not when they say bye", async () => {
    vi.useFakeTimers();
    try {
      const { raw, onHangup, cues, heard } = agent();
      await raw.runTool("end_call", {});
      heard("Arun kaun hai?");
      expect(cues.at(-1)).toContain("still talking");
      vi.advanceTimersByTime(10_000);
      expect(onHangup).not.toHaveBeenCalled();

      await raw.runTool("end_call", {});
      heard("धन्यवाद जी");
      vi.advanceTimersByTime(10_000);
      expect(onHangup).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("caller cannot hear the AI", () => {
  const line = (role: "caller" | "agent", text: string) => ({ role, text, at: "" });
  it("spots complaints and repeated hellos, not a normal talk", async () => {
    const { callerCannotHear } = await import("../src/agent/gemini-call-agent.js");
    expect(callerCannotHear([line("caller", "Tumhari awaaz nahi aa rahi hai. Hello.")])).toBe(true);
    expect(callerCannotHear([line("caller", "आपकी आवाज़ नहीं आ रही है")])).toBe(true);
    expect(callerCannotHear([line("caller", "Hello."), line("agent", "Ji?"), line("caller", "Hallo.")])).toBe(true);
    expect(callerCannotHear([line("caller", "Hello."), line("agent", "Namaste"), line("caller", "मुझे एक ऐप बनवानी है।")])).toBe(false);
    expect(callerCannotHear([line("caller", "Hello.")])).toBe(false);
  });
});
