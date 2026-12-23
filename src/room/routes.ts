// MESH: everything in this file is ours. Finds the best way to the group of servers: light packets
// go to every server on every way at the same time, without media and without joining the room.

/** One way to the room: a server, straight or through a TURN. */
export interface Route {
  /** address of the server, as for connect() */
  url: string;
  /** missing: straight */
  relay?: RTCIceServer;
}

/** What a way is like. Loss is a share, 0.01 is 1 %. */
export interface Measured {
  route: Route;
  /** packets the numbers stand on; 0: the way does not work */
  packets: number;
  lossUp: number;
  lossDown: number;
  rttMs: number;
  /** the packets go over TCP: what is lost comes late instead */
  tcp?: boolean;
}

const everyMs = 20;
/** more ways at once would crowd a narrow line: they start slower, and the best of them go on */
const waysAtOnce = 6;
const firstLookMs = 3000;
/** loss is compared in steps of 0.5 points; within one the own server comes first, then the shorter round trip */
export const lossStep = 0.005;
/** ways with a longer round trip do not take part, unless fewer than two are left */
const rttLimitMs = 500;
/** a way that has been silent for that long does not work */
const silentMs = 2000;
const minPackets = 100;
const tcpCheckPackets = 100;

/**
 * How long to look before the next step. Of every percent that is lost about 10 ms of sound a second are
 * missing, so this holds each step to 0.3 s of missing sound.
 */
export const lookForMs = (loss: number, minMs: number, maxMs: number) =>
  Math.min(maxMs, Math.max(minMs, missingSoundMs / loss));
export const missingSoundMs = 300;
/**
 * The exact loss does not matter, only whether there is a way that is clearly better: 5 % against a clean
 * way is seen in 5 s, 2 % in 15 s. A smaller difference is hardly heard and not worth a longer look.
 */
export const shortestMeasureMs = 5000;
export const longestMeasureMs = 15_000;

export const lossOf = (m: Measured) => (m.packets ? Math.max(m.lossUp, m.lossDown) : 1);

export const sameRoute = (a: Route, b: Route) =>
  a.url === b.url && String(a.relay?.urls ?? '') === String(b.relay?.urls ?? '');

/** The ways that take part, best first. TCP takes part only when nothing else works. */
export function rankRoutes(all: Measured[], current: Route): Measured[] {
  const work = all.filter((m) => m.packets >= minPackets);
  const udp = work.filter((m) => !m.tcp);
  const usable = udp.length ? udp : work;
  const near = usable.filter((m) => m.rttMs <= rttLimitMs);
  const step = (m: Measured) => Math.round(lossOf(m) / lossStep);
  const away = (m: Measured) => Number(m.route.url !== current.url);
  return (near.length >= 2 ? near : usable).sort(
    (a, b) => step(a) - step(b) || away(a) - away(b) || a.rttMs - b.rttMs,
  );
}

/** Whether `more` is above `less` by more than chance: three times the spread of the difference. */
export function isMore(more: LossSeen, less: LossSeen) {
  const spread = (l: LossSeen) => (l.packets ? (l.loss * (1 - l.loss)) / l.packets : 0);
  return more.loss - less.loss >= 3 * Math.sqrt(spread(more) + spread(less));
}

export interface LossSeen {
  loss: number;
  packets: number;
}

/** How much less one way loses than another, 0 when it may be chance. */
function gain(now: Measured, best: Measured) {
  const seen = (m: Measured) => ({ loss: lossOf(m), packets: m.packets });
  return isMore(seen(now), seen(best)) ? lossOf(now) - lossOf(best) : 0;
}

/** The way to change to, or nothing when the present one is no worse. */
export function betterRoute(all: Measured[], current: Route): Measured | undefined {
  const [best] = rankRoutes(all, current);
  if (!best || sameRoute(best.route, current)) return undefined;
  const now = all.find((m) => sameRoute(m.route, current));
  if (!now || (now.tcp && !best.tcp)) return best;
  return gain(now, best) >= lossStep ? best : undefined;
}

export interface MeasureOptions {
  /** the least time, then it ends as soon as the answer is clear */
  minMs?: number;
  maxMs?: number;
  /** what is known about the ways from elsewhere */
  adjust?: (all: Measured[]) => Measured[];
}

/** Measures all ways side by side. `current` has to be one of them, or the answer means nothing. */
export async function measureRoutes(
  routes: Route[],
  current: Route,
  token: string,
  options: MeasureOptions = {},
  signal?: AbortSignal,
): Promise<Measured[]> {
  const { minMs = shortestMeasureMs, maxMs = longestMeasureMs, adjust = (all) => all } = options;
  const pace = Math.max(1, routes.length / waysAtOnce) * everyMs;
  const streams = routes.map((route) => new Stream(route, token, pace));
  let chosen = pace === everyMs;
  const started = performance.now();
  try {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      signal?.throwIfAborted();
      const all = adjust(streams.map((s) => s.measured()));
      const time = performance.now() - started;
      if (!chosen && time >= firstLookMs) {
        chosen = true;
        const best = [...all].sort((a, b) => lossOf(a) - lossOf(b) || a.rttMs - b.rttMs);
        const stay = [
          ...best.filter((m) => sameRoute(m.route, current)),
          ...best.filter((m) => !sameRoute(m.route, current) && m.rttMs <= rttLimitMs),
          ...best.filter((m) => !sameRoute(m.route, current) && m.rttMs > rttLimitMs),
        ].slice(0, waysAtOnce);
        streams.forEach((stream, i) =>
          stay.includes(all[i]) ? stream.setPace(everyMs) : stream.close(),
        );
      }
      if (time >= maxMs || (time >= minMs && isClear(all, current))) return all;
    }
  } finally {
    streams.forEach((s) => s.close());
  }
}

/** More packets would not change the answer: nothing to win, or a lead of two steps. */
function isClear(all: Measured[], current: Route) {
  const now = all.find((m) => sameRoute(m.route, current));
  const [best] = rankRoutes(all, current);
  if (!now || !best) return false;
  return lossOf(now) < lossStep / 2 || gain(now, best) >= 2 * lossStep;
}

/** The first server to answer. */
export async function firstToAnswer(urls: string[], timeoutMs = 3000): Promise<string | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return await Promise.any(
      urls.map(async (url) => {
        const res = await fetch(httpUrl(url, '/'), { signal: abort.signal, cache: 'no-store' });
        if (!res.ok) throw new Error(`${res.status}`);
        return url;
      }),
    );
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

function httpUrl(url: string, path: string) {
  const res = new URL(url.replace(/^ws/, 'http'));
  res.pathname = `${res.pathname.replace(/\/$/, '')}${path}`;
  return res.toString();
}

/** Numbered packets to one server on one way. The server answers each and counts what has come. */
class Stream {
  private pc: RTCPeerConnection;

  private channel: RTCDataChannel;

  private timer?: ReturnType<typeof setInterval>;

  private abort = new AbortController();

  private sent = 0;

  private startedAt = 0;

  private answers = 0;

  private answeredAt = 0;

  /** of the answer that knows the most: its number, and how many packets the server had by then */
  private last = { number: -1, came: 0 };

  private rtts: number[] = [];

  private tcp = false;

  constructor(
    private route: Route,
    token: string,
    private pace: number,
  ) {
    this.pc = new RTCPeerConnection(
      route.relay
        ? { iceServers: [route.relay], iceTransportPolicy: 'relay' }
        : { iceServers: [], iceTransportPolicy: 'all' },
    );
    this.channel = this.pc.createDataChannel('measure', {
      negotiated: true,
      id: 0,
      ordered: false,
      maxRetransmits: 0,
    });
    this.channel.binaryType = 'arraybuffer';
    this.channel.onopen = () => {
      this.startedAt = performance.now();
      this.timer = setInterval(() => this.send(), everyMs); // it sends what is due by its pace
    };
    this.channel.onmessage = (e) => this.onAnswer(new DataView(e.data as ArrayBuffer));
    this.open(token).catch(() => {}); // a way that does not work has no packets
  }

  private async open(token: string) {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    const res = await fetch(httpUrl(this.route.url, '/mesh/measure'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(this.pc.localDescription),
      signal: this.abort.signal,
    });
    if (!res.ok) throw new Error(`${res.status}`);
    await this.pc.setRemoteDescription(await res.json());
  }

  setPace(ms: number) {
    this.pace = ms;
    this.startedAt = performance.now() - this.sent * ms;
  }

  private send() {
    // timers of a page in the background come late: what is due goes out, but not in a big burst
    const due = Math.floor((performance.now() - this.startedAt) / this.pace) + 1;
    for (let i = 0; i < 5 && this.sent < due; i++) {
      if (this.channel.readyState !== 'open') return;
      const packet = new DataView(new ArrayBuffer(12));
      packet.setUint32(0, this.sent++);
      packet.setFloat64(4, performance.now());
      this.channel.send(packet.buffer as ArrayBuffer);
    }
    if (this.sent < due - 5) this.startedAt = performance.now() - this.sent * this.pace;
  }

  /** The browser may change to another pair later, so this is asked again and again. */
  private async lookAtTransport() {
    const stats = await this.pc.getStats();
    let pairId: string | undefined;
    stats.forEach((s) => {
      if (s.type === 'transport') pairId = s.selectedCandidatePairId;
    });
    const local = pairId && stats.get(stats.get(pairId)?.localCandidateId);
    if (local) this.tcp = (local.relayProtocol ?? local.protocol) !== 'udp';
  }

  private onAnswer(answer: DataView) {
    const now = performance.now();
    if (this.answers % tcpCheckPackets === 0) this.lookAtTransport().catch(() => {});
    this.answers++;
    this.answeredAt = now;
    this.rtts.push(now - answer.getFloat64(4));
    const came = answer.getUint32(12);
    if (came > this.last.came) this.last = { number: answer.getUint32(0), came };
  }

  /** what was known when it was given up */
  private final?: Measured;

  measured(): Measured {
    if (this.final) return this.final;
    const { route, answers, last } = this;
    const none = { route, packets: 0, lossUp: 1, lossDown: 1, rttMs: Infinity };
    if (!answers || performance.now() - this.answeredAt > silentMs) return none;
    const went = Math.max(last.number + 1, last.came);
    const rtts = [...this.rtts].sort((a, b) => a - b);
    return {
      route,
      packets: went,
      lossUp: 1 - last.came / went,
      lossDown: Math.max(0, 1 - answers / last.came),
      rttMs: rtts[Math.floor(rtts.length / 2)],
      tcp: this.tcp,
    };
  }

  close() {
    this.final = this.measured();
    clearInterval(this.timer);
    this.abort.abort();
    this.channel.close();
    this.pc.close();
  }
}
