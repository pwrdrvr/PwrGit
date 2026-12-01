import fc from "fast-check";
import { expect, test, vi } from "vitest";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
vi.mock("electron", () => ({ app: {} }));
import { McpByteTransport } from "./native-mcp-bridge";

// The model describes the consent contract, not the decoder's implementation:
// messages queue until both start and native approval, and closure is terminal.
test("generated consent/start/input/closure histories never dispatch before approval or after closure", async () => {
  await fc.assert(fc.asyncProperty(fc.array(
    fc.constantFrom("start", "initialize", "notify", "approve", "close", "overflow", "send"),
    { minLength: 1, maxLength: 40 }
  ), async (history) => {
    let approve = (): void => undefined;
    const approval = new Promise<void>((resolve) => { approve = resolve; });
    let disconnects = 0;
    let closes = 0;
    const received: JSONRPCMessage[] = [];
    const transport = new McpByteTransport(() => undefined, () => { disconnects++; }, () => approval);
    transport.onmessage = (message) => received.push(message);
    transport.onclose = () => { closes++; };
    const model = { started: false, approved: false, closed: false,
      initialized: false, pending: [] as JSONRPCMessage[], delivered: [] as JSONRPCMessage[] };
    try {
      for (const [id, operation] of history.entries()) {
        if (operation === "start") { model.started = true; await transport.start(); }
        else if (operation === "approve") { model.approved = true; approve(); }
        else if (operation === "close" || operation === "overflow") {
          model.closed = true;
          if (operation === "close") await transport.close();
          else transport.receive(Buffer.alloc(1024 * 1024 + 1, 120));
        } else if (operation === "send") {
          const result = transport.send({ jsonrpc: "2.0", id, result: {} });
          if (model.closed) await expect(result).rejects.toThrow("manually reconnect");
          else await result;
        } else {
          const message = { jsonrpc: "2.0", id, method:
            operation === "initialize" ? "initialize" : "notifications/cancelled" } as const;
          if (!model.closed) model.pending.push(message);
          transport.receive(Buffer.from(JSON.stringify(message) + "\n"));
        }
        if (!model.closed && model.started && model.pending.length > 0) {
          if (!model.initialized && !("method" in model.pending[0] && model.pending[0].method === "initialize"))
            model.closed = true;
          else if (model.approved) {
            model.initialized = true;
            model.delivered.push(...model.pending);
            model.pending = [];
          }
        }
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(received).toEqual(model.delivered);
        expect(transport.controller.signal.aborted).toBe(model.closed);
        expect(disconnects).toBe(model.closed ? 1 : 0);
        expect(closes).toBe(disconnects);
      }
    } finally { approve(); await transport.close(); }
  }));
});

// The write acknowledgement means the OS buffered the bytes. Windows
// discards any unread bytes if the server disconnects the pipe first.
test.each([
  { end: "the host disconnects", hostCloses: true },
  { end: "the drain deadline expires", hostCloses: false }
])(
  "a rejected initialize remains readable until $end",
  async ({ hostCloses }) => {
    vi.useFakeTimers();
    let unread = Buffer.alloc(0);
    const disconnect = vi.fn(() => { unread = Buffer.alloc(0); });
    const authorize = vi.fn(async () => { throw new Error("Unknown relay role"); });
    const received = vi.fn();
    const transport = new McpByteTransport((bytes) => { unread = Buffer.concat([unread, bytes]); }, disconnect, authorize);
    transport.onmessage = received;
    const initialize = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    try {
      await transport.start();
      transport.receive(initialize);
      await vi.advanceTimersByTimeAsync(0);
      expect(unread.toString()).toBe(JSON.stringify({
        jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Unknown relay role" }
      }) + "\n");
      expect(disconnect).not.toHaveBeenCalled();

      // The reply is terminal even when a host keeps the stream open and sends
      // another initialize or invalid frames before reading it.
      transport.receive(initialize);
      transport.receive(Buffer.from("invalid JSON\n"));
      await vi.advanceTimersByTimeAsync(0);
      expect(authorize).toHaveBeenCalledOnce();
      expect(received).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();

      if (hostCloses) {
        await transport.close();
        expect(disconnect).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(transport.controller.signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await transport.close();
      vi.useRealTimers();
    }
  }
);
