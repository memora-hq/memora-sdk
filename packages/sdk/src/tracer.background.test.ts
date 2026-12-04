/**
 * Background recording: events never hold up the agent. They are written in
 * order behind it, and flush() waits for whatever is still in flight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Memora, type PendingEvent, type RecordingFailure } from "./tracer.js";

interface Sent {
  eventType: string;
  parentIds: string[];
  id: string;
}

/** fetch that holds every write until release() is called, so tests can see what is pending. */
function installGatedFetch(options: { failTypes?: string[] } = {}) {
  const sent: Sent[] = [];
  const gates: Array<() => void> = [];
  let counter = 0;
  let open = false;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { payload?: { event_type?: string; parent_ids?: string[] } };
    const id = `mem_${++counter}`;
    const eventType = body.payload?.event_type ?? "";
    sent.push({ eventType, parentIds: body.payload?.parent_ids ?? [], id });
    if (!open) await new Promise<void>((resolve) => gates.push(resolve));
    if (options.failTypes?.includes(eventType)) {
      return { ok: false, statusText: "Bad Gateway", json: async () => ({ error: `synthetic failure for ${eventType}` }) } as Response;
    }
    return { ok: true, json: async () => ({ memory_id: id, event_id: "e".repeat(64), payload_hash: "ph", cid_ciphertext: "c" }) } as Response;
  }));
  return {
    sent,
    release() { open = true; gates.splice(0).forEach((g) => g()); },
    pending: () => gates.length,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("background recording", () => {
  let failures: RecordingFailure[];
  let memora: Memora;

  beforeEach(() => {
    failures = [];
    memora = new Memora({ agentId: "agent-1", apiKey: "k", onRecordingError: (f) => failures.push(f) });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("trace.event returns before the server has answered", async () => {
    const net = installGatedFetch();
    let returned = false;
    const run = memora.trace("run-1", async (trace) => {
      await trace.event("step", { n: 1 });
      returned = true;
    });
    await run;
    expect(returned).toBe(true);
    expect(net.pending()).toBeGreaterThan(0); // the write is still in flight
    net.release();
    await memora.flush();
  });

  it("trace() returns the function's result without waiting for its events", async () => {
    const net = installGatedFetch();
    await expect(memora.trace("run-1", async () => 42)).resolves.toBe(42);
    net.release();
    expect(await memora.flush()).toEqual({ recorded: 2, failed: [] });
  });

  it("keeps events in order and chained to the previous one", async () => {
    const net = installGatedFetch();
    net.release();
    await memora.trace("run-1", async (trace) => {
      await trace.event("a");
      await trace.event("b");
    });
    await memora.flush();
    expect(net.sent.map((s) => s.eventType)).toEqual(["run_started", "a", "b", "run_completed"]);
    for (let i = 1; i < net.sent.length; i++) expect(net.sent[i].parentIds).toEqual([net.sent[i - 1].id]);
  });

  it("gives each event a receipt promise that resolves once it is recorded", async () => {
    const net = installGatedFetch();
    net.release();
    let pending: PendingEvent | undefined;
    await memora.trace("run-1", async (trace) => { pending = await trace.event("a"); });
    const receipt = await pending!.receipt;
    expect(receipt.event_id).toBe("mem_2");
    expect(receipt.payload_hash).toBe("ph");
  });

  it("reports a failed event to onRecordingError and flush(), without its payload", async () => {
    const net = installGatedFetch({ failTypes: ["secret_step"] });
    net.release();
    await memora.trace("run-1", async (trace) => { await trace.event("secret_step", { password: "hunter2" }); });
    const result = await memora.flush();
    expect(result.recorded).toBe(2);
    expect(result.failed.map((f) => [f.runId, f.type])).toEqual([["run-1", "secret_step"]]);
    expect(failures.map((f) => f.type)).toEqual(["secret_step"]);
    expect(JSON.stringify(failures)).not.toContain("hunter2");
  });

  it("links the event after a failure to the last one that was recorded", async () => {
    const net = installGatedFetch({ failTypes: ["b"] });
    net.release();
    await memora.trace("run-1", async (trace) => {
      await trace.event("a");
      await trace.event("b");
      await trace.event("c");
    });
    await memora.flush();
    const byType = Object.fromEntries(net.sent.map((s) => [s.eventType, s]));
    expect(byType.c.parentIds).toEqual([byType.a.id]);
  });

  it("keeps lifecycle events best-effort: their failures are not reported", async () => {
    const net = installGatedFetch({ failTypes: ["run_started", "run_completed"] });
    net.release();
    await memora.trace("run-1", async () => "ok");
    expect((await memora.flush()).failed).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("flush() covers several runs and resets its counts", async () => {
    const net = installGatedFetch();
    await Promise.all([memora.trace("r1", async () => 1), memora.trace("r2", async () => 2)]);
    net.release();
    expect(await memora.flush()).toEqual({ recorded: 4, failed: [] });
    expect(await memora.flush()).toEqual({ recorded: 0, failed: [] });
  });

  it("logs a failure when no onRecordingError is configured", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const quiet = new Memora({ agentId: "agent-1", apiKey: "k" });
    const net = installGatedFetch({ failTypes: ["a"] });
    net.release();
    await quiet.trace("run-9", async (trace) => { await trace.event("a", { secret: "s3cret" }); });
    await quiet.flush();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).toContain("run-9");
    expect(String(warn.mock.calls[0])).not.toContain("s3cret");
    warn.mockRestore();
  });
});

describe("waiting when asked to", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("event(..., { wait: true }) waits for the server and returns the receipt", async () => {
    const net = installGatedFetch();
    const memora = new Memora({ agentId: "agent-1", apiKey: "k" });
    let receipt: { event_id: string } | undefined;
    const run = memora.trace("run-1", async (trace) => {
      receipt = await trace.event("a", {}, { wait: true });
    });
    await settle();
    net.release();
    await run;
    expect(receipt?.event_id).toBe("mem_2");
  });

  it("event(..., { wait: true }) throws on failure, as before, and is not also reported", async () => {
    const net = installGatedFetch({ failTypes: ["a"] });
    net.release();
    const failures: RecordingFailure[] = [];
    const memora = new Memora({ agentId: "agent-1", apiKey: "k", onRecordingError: (f) => failures.push(f) });
    await expect(memora.trace("run-1", async (trace) => {
      await trace.event("a", {}, { wait: true });
    })).rejects.toThrow(/synthetic failure for a/);
    await memora.flush();
    expect(failures).toEqual([]);
  });

  it("trace(..., { wait: true }) resolves only after every event is recorded", async () => {
    const net = installGatedFetch();
    const memora = new Memora({ agentId: "agent-1", apiKey: "k" });
    let done = false;
    const run = memora.trace("run-1", async (trace) => { await trace.event("a"); }, { wait: true })
      .then(() => { done = true; });
    await settle();
    expect(done).toBe(false);
    net.release();
    await run;
    expect(done).toBe(true);
    expect(net.sent).toHaveLength(3);
  });
});

describe("wrap() and tool() in the background", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("return the wrapped function's result without waiting for events", async () => {
    const net = installGatedFetch();
    const memora = new Memora({ agentId: "agent-1", apiKey: "k" });
    await expect(memora.wrap("wf", async (x: number) => x * 2)(21)).resolves.toBe(42);
    await expect(memora.tool("t", async (x: number) => x + 1)(1)).resolves.toBe(2);
    net.release();
    expect((await memora.flush()).failed).toEqual([]);
  });
});
