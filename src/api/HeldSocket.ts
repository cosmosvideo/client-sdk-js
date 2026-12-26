// MESH: everything in this file is ours. A WebSocket to a server that has seen the token and says whether it
// can take people. Nobody has joined yet: that happens when the join request goes over it. So a client opens
// one to every server at the same time and joins on the one that is ready first.
//
//   server → "ready", or it closes with 4000 + the HTTP status and the reason
//   client → "ping" each second, server → "pong", also after the join: silence for 3 s is a break
//   client → the join request, and from there on it is the signal connection as always. Until its first answer
//            the server does not read, so silence means nothing: the time for the attempt is the limit
import { ConnectionError } from '../room/errors';
import CriticalTimers from '../room/timers';
import type { NonSharedUint8Array } from '../type-polyfills/non-shared-typed-arrays';
import { type WebSocketConnection, WebSocketStream } from './WebSocketStream';
import { createRtcUrl } from './utils';

const pingEveryMs = 1000;
/** nothing has come from the server for so long: the line or the server is dead */
const silentMs = 3000;
/** private WebSocket codes begin here */
const refusedCode = 4000;

type Message = ArrayBuffer | string;

export class HeldSocket {
  readonly ws: WebSocketStream<Message>;

  state: 'opening' | 'ready' | 'closed' = 'opening';

  readyAt = 0;

  /** why the server does not take this client */
  refusal?: ConnectionError;

  private writer?: WritableStreamDefaultWriter<Message>;

  private pinging?: ReturnType<typeof setInterval>;

  private heardAt = 0;

  private tickedAt = 0;

  private joining = false;

  private signal!: ReadableStreamDefaultController<Message>;

  private readonly readable = new ReadableStream<Message>({
    start: (controller) => {
      this.signal = controller;
    },
  });

  constructor(
    /** address of the server, as for connect() */
    readonly url: string,
    token: string,
    private onChange: () => void,
  ) {
    const params = new URLSearchParams({ access_token: token, hold: '1' });
    this.ws = new WebSocketStream<Message>(createRtcUrl(url, params).toString());
    this.ws.closed.then(
      ({ closeCode = 0, reason = '' }) => {
        if (closeCode >= refusedCode + 400) {
          this.refusal = refusalOf(closeCode - refusedCode, reason);
        }
        this.ended();
      },
      () => this.ended(),
    );
    this.read().catch((error) => {
      this.ended();
      try {
        this.signal.error(error);
      } catch {
        // it has ended already
      }
    });
  }

  /** Joins: what comes from now on is for the reader of this connection. */
  join(request: Uint8Array): WebSocketConnection<Message> {
    this.joining = true;
    const write = (chunk: Message) => this.writer!.write(chunk);
    write((request as NonSharedUint8Array).slice().buffer).catch(() => {}); // the reader hears of it
    return {
      readable: this.readable,
      writable: new WritableStream<Message>({ write }),
      protocol: '',
      extensions: '',
    };
  }

  close(reason = 'another server was ready first') {
    this.ended();
    this.ws.close({ closeCode: 1000, reason });
  }

  private async read() {
    const { readable, writable } = await this.ws.opened;
    this.writer = writable.getWriter();
    const reader = readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      this.heardAt = performance.now();
      if (typeof value !== 'string') {
        this.joining = false;
        this.signal.enqueue(value);
      } else if (value === 'ready' && this.state === 'opening') {
        this.state = 'ready';
        this.readyAt = performance.now();
        this.tickedAt = this.readyAt;
        this.pinging = CriticalTimers.setInterval(() => this.ping(), pingEveryMs);
        this.onChange();
      } else if (value !== 'pong') {
        this.signal.enqueue(value); // an answer to a question of the client, see permissions.ts
      }
    }
    this.signal.close();
  }

  private ping() {
    const now = performance.now();
    // the computer slept, or the page did: the server has had no chance to answer
    if (this.joining || now - this.tickedAt > 2 * pingEveryMs) this.heardAt = now;
    this.tickedAt = now;
    if (now - this.heardAt > silentMs) {
      // the browser would tell the reader only after it has said goodbye to a server that does not answer
      this.signal.error(new Error('the server is silent'));
      this.close('the server is silent');
      return;
    }
    this.writer?.write('ping').catch(() => {});
  }

  private ended() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    CriticalTimers.clearInterval(this.pinging);
    this.onChange();
  }
}

function refusalOf(status: number, reason: string) {
  if (status === 401 || status === 403 || reason.includes('requested room does not exist')) {
    return ConnectionError.notAllowed(reason, status);
  }
  return ConnectionError.serverUnreachable(reason, status);
}
