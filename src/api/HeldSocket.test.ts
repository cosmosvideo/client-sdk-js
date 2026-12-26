import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionErrorReason } from '../room/errors';
import { HeldSocket } from './HeldSocket';

/** what the browser's WebSocket does, driven by the test */
class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;

  static OPEN = 1;

  static CLOSING = 2;

  static CLOSED = 3;

  static last: FakeWebSocket;

  readyState = 0;

  protocol = '';

  extensions = '';

  sent: (string | ArrayBuffer)[] = [];

  onopen?: () => void;

  onmessage?: (e: { data: unknown }) => void;

  onerror?: (e: Event) => void;

  onclose?: (e: CloseEvent) => void;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.last = this;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  says(data: unknown) {
    this.onmessage?.({ data });
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code = 1006, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    // this environment calls `onclose` too
    this.dispatchEvent(
      Object.assign(new Event('close'), { code, reason, wasClean: code !== 1006 }),
    );
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('HeldSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function ready() {
    const changed = vi.fn();
    const socket = new HeldSocket('wss://eu.test', 'token', changed);
    const ws = FakeWebSocket.last;
    ws.open();
    await settle();
    expect(socket.state).toBe('opening'); // open means nothing yet
    ws.says('ready');
    await settle();
    expect(socket.state).toBe('ready');
    expect(changed).toHaveBeenCalledTimes(1);
    return { socket, ws, changed };
  }

  it('asks without a join request', async () => {
    const { ws } = await ready();
    expect(ws.url).toBe('wss://eu.test/rtc/v1?access_token=token&hold=1');
    expect(ws.sent).toEqual([]);
  });

  it('gives only signal messages to who has joined, and pings on', async () => {
    const { socket, ws } = await ready();
    const connection = socket.join(new Uint8Array([1, 2, 3]));
    await settle();
    expect(new Uint8Array(ws.sent[0] as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    ws.says('pong');
    ws.says(new Uint8Array([4]).buffer);
    const { value } = await connection.readable.getReader().read();
    expect(new Uint8Array(value as ArrayBuffer)).toEqual(new Uint8Array([4]));
    await connection.writable.getWriter().write(new Uint8Array([5]).buffer);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.sent.slice(2)).toEqual(['ping']);
  });

  it('gives an answer about the permissions to who has joined', async () => {
    const { socket, ws } = await ready();
    const reader = socket.join(new Uint8Array([1])).readable.getReader();
    ws.says('pong');
    ws.says('{"permissions":null}');
    expect((await reader.read()).value).toBe('{"permissions":null}');
  });

  it('is closed when nothing comes for 3 s, but not because the computer slept', async () => {
    const { socket, ws } = await ready();
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      ws.says('pong');
    }
    const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60_000);
    await vi.advanceTimersByTimeAsync(1000);
    now.mockRestore();
    expect(socket.state).toBe('ready');
    ws.says('pong');
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.state).toBe('closed');
  });

  it('ends the signal connection at once when the server is silent, before the browser does', async () => {
    const { socket, ws } = await ready();
    const reader = socket.join(new Uint8Array([1])).readable.getReader();
    ws.says(new Uint8Array([2]).buffer); // it has joined
    await reader.read();
    ws.close = vi.fn(); // a dead machine does not answer the goodbye
    const ended = vi.fn();
    reader.read().catch(ended);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ended).toHaveBeenCalledWith(new Error('the server is silent'));
    expect(ws.close).toHaveBeenCalled();
  });

  it('waits for a server that needs long for the join, and hears again when it has answered', async () => {
    const { socket, ws } = await ready();
    const reader = socket.join(new Uint8Array([1])).readable.getReader();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(socket.state).toBe('ready'); // the time for the attempt is the limit, not this
    ws.says(new Uint8Array([2]).buffer);
    expect(new Uint8Array((await reader.read()).value as ArrayBuffer)).toEqual(new Uint8Array([2]));
    await vi.advanceTimersByTimeAsync(3000);
    expect(socket.state).toBe('ready');
    reader.read().catch(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.state).toBe('closed');
  });

  it.each([
    [4401, ConnectionErrorReason.NotAllowed, 401],
    [4503, ConnectionErrorReason.ServerUnreachable, 503],
  ])('knows why it was refused: %i', async (code, reason, status) => {
    const socket = new HeldSocket('wss://eu.test', 'token', () => {});
    FakeWebSocket.last.open();
    FakeWebSocket.last.close(code, 'because');
    await settle();
    expect(socket.state).toBe('closed');
    expect(socket.refusal).toMatchObject({ reason, status, message: 'because' });
  });

  it('is closed when it does not open', async () => {
    const socket = new HeldSocket('wss://eu.test', 'token', () => {});
    FakeWebSocket.last.close();
    await settle();
    expect(socket.state).toBe('closed');
    expect(socket.refusal).toBeUndefined();
  });
});
