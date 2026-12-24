// MESH: everything in this file is ours. Finds a server that takes people now: a WebSocket is opened to every
// server, and the first that says it is ready gets the client. The others stay open until sound and picture
// work, so when the first one fails the next is there already.
import type { HeldSocket } from '../api/HeldSocket';
import type { ConnectionError } from './errors';

/** a group of servers has that long before the next one may be taken */
export const groupMs = 1000;
/** servers that have not opened by then do not answer */
const openMs = 5000;

export class ServerSearch {
  private sockets = new Map<string, HeldSocket>();

  private waiting = new Set<() => void>();

  private startedAt?: number;

  /** changes with stop() */
  private run = 0;

  constructor(private open: (url: string, onChange: () => void) => HeldSocket) {}

  /** ms since the first question */
  get tookMs() {
    return Math.round(performance.now() - (this.startedAt ?? performance.now()));
  }

  /**
   * The first server that is ready, of the first group if one of them is in time. It stays open here, see
   * take(). Nothing: none is, or `signal` has ended it.
   */
  async next(groups: string[][], signal?: AbortSignal): Promise<HeldSocket | undefined> {
    this.startedAt ??= performance.now();
    this.forget('closed');
    const all = ([] as string[]).concat(...groups);
    let startedAt = performance.now();
    const { run } = this;
    while (!signal?.aborted && run === this.run) {
      for (const url of all) {
        if (!this.sockets.has(url)) {
          startedAt = performance.now(); // the first time, or reopen()
          this.sockets.set(url, this.open(url, this.wake));
        }
      }
      const waited = performance.now() - startedAt;
      let until = openMs;
      for (const [i, group] of groups.entries()) {
        const sockets = group.map((url) => this.sockets.get(url)!);
        const ready = sockets
          .filter((s) => s.state === 'ready')
          .sort((a, b) => a.readyAt - b.readyAt);
        if (ready.length) return ready[0];
        if (i < groups.length - 1 && sockets.some((s) => s.state === 'opening')) {
          const turn = groupMs * (i + 1);
          if (waited < turn) {
            until = turn;
            break;
          }
        }
      }
      if (waited >= openMs || all.every((url) => this.sockets.get(url)!.state === 'closed')) break;
      await this.change(until - waited, signal);
    }
    if (run === this.run) this.forget('opening');
    return undefined;
  }

  /** This one is used now, stop() leaves it open. */
  take(socket: HeldSocket) {
    this.sockets.delete(socket.url);
  }

  /** Whether that server may still take us. */
  isOpen(url: string) {
    const socket = this.sockets.get(url);
    return !!socket && socket.state !== 'closed';
  }

  /** Why, when no server has taken us because of the token. */
  get refusal(): ConnectionError | undefined {
    const all = [...this.sockets.values()].map((s) => s.refusal);
    return all.find((r) => r?.status === 401 || r?.status === 403 || r?.status === 404);
  }

  /** The network is back: what was sent before is lost, and the browser would wait before it tries again. */
  reopen() {
    this.forget('opening');
    this.forget('closed');
    this.wake();
  }

  /** Sound and picture work, or the room is left. */
  stop() {
    const all = [...this.sockets.values()];
    this.sockets.clear();
    this.run++;
    this.startedAt = undefined;
    all.forEach((s) => s.close());
    this.wake();
  }

  private forget(state: HeldSocket['state']) {
    for (const [url, socket] of [...this.sockets]) {
      if (socket.state !== state) continue;
      this.sockets.delete(url);
      if (state !== 'closed') socket.close('it does not answer');
    }
  }

  private wake = () => {
    const all = [...this.waiting];
    this.waiting.clear();
    all.forEach((go) => go());
  };

  private async change(ms: number, signal?: AbortSignal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.waiting.add(resolve);
      timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    clearTimeout(timer);
  }
}
