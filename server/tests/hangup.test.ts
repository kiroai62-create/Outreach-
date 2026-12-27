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
