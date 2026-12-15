import { describe, it, expect } from "@jest/globals";
import { encode, decode } from "@msgpack/msgpack";
import { SodpClient } from "./index.js";

// A WebSocket stand-in: records what the client sends, and lets the test
// play the server.
class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "";
  sent: Array<[number, number, number, any]> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send(b: Uint8Array) { this.sent.push(decode(b) as any); }
  close() { this.drop(); }
  open() { this.readyState = 1; this.onopen?.(); }
  frame(op: number, stream: number, body: unknown) {
    const b = encode([op, stream, 0, body]);
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer });
  }
  drop() { this.readyState = 3; this.onclose?.(); }
  ops(op: number) { return this.sent.filter((f) => f[0] === op).map((f) => f[3]); }
}
(globalThis as any).WebSocket = FakeSocket;

const tick = () => new Promise((r) => setTimeout(r, 0));

async function connect(): Promise<FakeSocket> {
  const ws = FakeSocket.all[FakeSocket.all.length - 1];
  ws.open();
  ws.frame(0x01, 0, { protocol: "sodp", auth: true });
  await tick();
  ws.frame(0x0c, 0, { sub: "u1" });
  return ws;
}

describe("re-subscribing", () => {
  it("watches again a key that was left before a reconnect", async () => {
    FakeSocket.all = [];
    const client = new SodpClient("ws://x/sodp", { token: "t", WebSocket: FakeSocket as any, reconnectDelay: 1, maxReconnectDelay: 1 });
    const first = await connect();

    // A screen watches the key, gets a value, then is left.
    const stop = client.watch("event:1:state", () => {});
    expect(first.ops(0x02)).toEqual([{ state: "event:1:state" }]);
    first.frame(0x03, 10, { state: "event:1:state", version: 3, value: { a: 1 }, initialized: true });
    stop();

    // The connection drops and comes back.
    first.drop();
    await new Promise((r) => setTimeout(r, 600));
    const second = await connect();
    expect(second).not.toBe(first);
    expect(second.ops(0x02)).toEqual([]);
    expect(second.ops(0x0a)).toEqual([]);

    // The screen is opened again: the server must hear about the key,
    // resuming from the version the client holds.
    const seen: unknown[] = [];
    client.watch("event:1:state", (v) => seen.push(v));
    expect(second.ops(0x0a)).toEqual([{ state: "event:1:state", since_version: 3 }]);
    expect(seen).toEqual([{ a: 1 }]);

    // A second watcher on the same connection sends nothing more.
    client.watch("event:1:state", () => {});
    expect(second.ops(0x0a).length + second.ops(0x02).length).toBe(1);
    client.close();
  });

  it("re-subscribes keys still watched on reconnect, once each", async () => {
    FakeSocket.all = [];
    const client = new SodpClient("ws://x/sodp", { token: "t", WebSocket: FakeSocket as any, reconnectDelay: 1, maxReconnectDelay: 1 });
    const first = await connect();
    client.watch("a", () => {});
    client.watch("b", () => {});
    first.drop();
    await new Promise((r) => setTimeout(r, 600));
    const second = await connect();
    expect(second.ops(0x02).map((b: any) => b.state).sort()).toEqual(["a", "b"]);
    client.watch("a", () => {});
    expect(second.ops(0x02).length).toBe(2);
    client.close();
  });
});
