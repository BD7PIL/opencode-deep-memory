/**
 * probeAgent unit coverage (the direct tests lived in the deleted
 * consolidation-guard.test.ts; probeAgent is still the context_compress spawn
 * precheck, so its contract must stay locked): true / false / null across the
 * agent.list face, the app.agents alias, string/object lists, throwing or
 * empty payloads.
 */
import { describe, it, expect } from "vitest";
import { probeAgent } from "../../src/shared/agent-probe.js";

describe("probeAgent", () => {
  it("finds ids in object lists via the agent.list face", async () => {
    const client = { agent: { list: async () => ({ data: [{ id: "build" }, { id: "general" }] }) } };
    await expect(probeAgent(client, "general")).resolves.toBe(true);
    await expect(probeAgent(client, "foreman")).resolves.toBe(false);
  });

  it("also accepts plain string lists and the app.agents alias face", async () => {
    await expect(probeAgent({ agent: { list: async () => ({ data: ["general"] }) } }, "general")).resolves.toBe(true);
    await expect(probeAgent({ app: { agents: async () => [{ id: "general" }] } }, "general")).resolves.toBe(true);
    await expect(probeAgent({ app: { agents: async () => ({ data: ["other"] }) } }, "general")).resolves.toBe(false);
  });

  it("never blocks on uncertainty: no face, throwing face, or empty payload → null", async () => {
    await expect(probeAgent({}, "general")).resolves.toBeNull();
    await expect(probeAgent({ agent: { list: async () => { throw new Error("boom"); } } }, "general")).resolves.toBeNull();
    await expect(probeAgent({ agent: { list: async () => ({ data: [] }) } }, "general")).resolves.toBeNull();
    await expect(probeAgent({ agent: { list: async () => ({ data: [{ nope: 1 }] }) } }, "general")).resolves.toBeNull();
    await expect(probeAgent(undefined, "general")).resolves.toBeNull();
  });

  it("falls back to the next face when the first throws", async () => {
    const client = {
      agent: { list: async () => { throw new Error("broken"); } },
      app: { agents: async () => ({ data: [{ id: "general" }] }) },
    };
    await expect(probeAgent(client, "general")).resolves.toBe(true);
  });
});
