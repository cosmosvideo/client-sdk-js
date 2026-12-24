// MESH: everything in this file is ours. Finds the best way to the group of servers: light packets
// go to some servers on some ways at the same time, without media and without joining the room.
import { Lateness, usesTcp } from './Lateness';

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
  /** the packets go over TCP: "loss" is the share that came late, there and back together */
  tcp?: boolean;
  /** late packets come in runs: as if there were only that many to judge by */
  proof?: number;
  /** the server had no room for one more measurement: this says nothing about the way */
  refused?: boolean;
  /** packets lost in a row: a short break of the line looks like loss on every way at once */
  breaks?: Break[];
}

/** Three or more packets in a row that did not make it. */
export interface Break {
  /** Date.now() when the first packet after it came */
  at: number;
  silentMs: number;
  /** on the way to the server */
  up: number;
  /** answers on the way back */
  down: number;
}

const breakFrom = 3;

const everyMs = 20;
/** loss is compared in steps of 0.5 points; within one the own server comes first, then the shorter round trip */
export const lossStep = 0.005;
/** a way that loses no more than that is clean */
const cleanLoss = 0.01;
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

/** The order in which to try ways, by what was measured before. An unknown way may be a clean one. */
export function orderRoutes(routes: Route[], measured: Measured[], current: Route): Route[] {
  const all = routes.map((route) => {
    const m = measured.find((x) => sameRoute(x.route, route));
    const works = !m || m.packets >= minPackets;
    return {
      route,
      class: !works ? 3 : m?.tcp ? 2 : m && m.rttMs > rttLimitMs ? 1 : 0,
      step: m ? Math.round(lossOf(m) / lossStep) : 0,
      away: Number(route.url !== current.url),
      rttMs: Math.min(m?.rttMs ?? Infinity, Number.MAX_VALUE),
    };
  });
  all.sort((a, b) => a.class - b.class || a.step - b.step || a.away - b.away || a.rttMs - b.rttMs);
  return all.map((a) => a.route);
}

/** Several measurements of one way. A time in which it did not work counts as 100 % lost, a refused one not at all. */
export function average(turns: Measured[]): Measured {
  const answered = turns.filter((m) => !m.refused);
  const all = answered.length ? answered : turns;
  const mean = (of: (m: Measured) => number) => all.reduce((sum, m) => sum + of(m), 0) / all.length;
  return {
    route: all[0].route,
    packets: all.reduce((sum, m) => sum + m.packets, 0),
    lossUp: mean((m) => m.lossUp),
    lossDown: mean((m) => m.lossDown),
    rttMs: Math.min(...all.map((m) => m.rttMs)),
    tcp: all.some((m) => m.tcp),
    breaks: ([] as Break[]).concat(...all.map((m) => m.breaks ?? [])),
    ...(answered.length ? {} : { refused: true }),
  };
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

export const seenOn = (m: Measured): LossSeen => ({
  loss: lossOf(m),
  packets: m.proof ?? m.packets,
});

/** How much less one way loses than another, 0 when it may be chance. */
function gain(now: Measured, best: Measured) {
  return isMore(seenOn(now), seenOn(best)) ? lossOf(now) - lossOf(best) : 0;
}

/** The best way to the own server that is clean and goes over UDP: for who is on TCP. */
export function cleanUdp(all: Measured[], current: Route): Measured | undefined {
  const clean = all.filter(
    (m) => m.route.url === current.url && !m.tcp && lossOf(m) <= cleanLoss && m.rttMs <= rttLimitMs,
  );
  return rankRoutes(clean, current)[0];
}

/** The way to change to, or nothing when the present one is no worse. */
export function betterRoute(all: Measured[], current: Route): Measured | undefined {
  const [best] = rankRoutes(all, current);
  if (!best || sameRoute(best.route, current)) return undefined;
  const now = all.find((m) => sameRoute(m.route, current));
  if (now?.refused) return undefined; // nothing to compare with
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

/**
 * Measures these ways side by side, about 40 kbit/s for each: a few at a time, or a narrow line gets
 * crowded. To choose by the answer, `current` has to be one of them.
 */
export async function measureRoutes(
  routes: Route[],
  current: Route,
  token: string,
  options: MeasureOptions = {},
  signal?: AbortSignal,
): Promise<Measured[]> {
  const { minMs = shortestMeasureMs, maxMs = longestMeasureMs, adjust = (all) => all } = options;
  const streams = routes.map((route) => new Stream(route, token));
  const started = performance.now();
  try {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      signal?.throwIfAborted();
      const all = adjust(streams.map((s) => s.measured()));
      const time = performance.now() - started;
      if (time >= maxMs || (time >= minMs && isClear(all, current))) return all;
    }
  } finally {
    streams.forEach((s) => s.close());
  }
}

/**
 * More packets would hardly change the answer: nothing to win, a lead of two steps, or no way that loses
 * even half as little. What is missed that way is found by the next look, which takes its full time.
 */
function isClear(all: Measured[], current: Route) {
  const now = all.find((m) => sameRoute(m.route, current));
  const [best] = rankRoutes(all, current);
  if (!now || !best) return false;
  if (now.tcp) return !best.tcp || gain(now, best) >= 2 * lossStep; // a clean moment proves nothing
  if (lossOf(now) < lossStep / 2 || gain(now, best) >= 2 * lossStep) return true;
  if (all.some((m) => m.packets > 0 && m.packets < minPackets)) return false; // opened late
  return lossOf(best) > lossOf(now) / 2;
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

  private refused = false;

  private lateness = new Lateness(everyMs);

  constructor(
    private route: Route,
    token: string,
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
      this.timer = setInterval(() => this.send(), everyMs);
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
    this.refused = res.status === 503;
    if (!res.ok) throw new Error(`${res.status}`);
    await this.pc.setRemoteDescription(await res.json());
  }

  private send() {
    this.lateness.tick();
    // timers of a page in the background come late: what is due goes out, but not in a big burst
    const due = Math.floor((performance.now() - this.startedAt) / everyMs) + 1;
    for (let i = 0; i < 5 && this.sent < due; i++) {
      if (this.channel.readyState !== 'open') return;
      const packet = new DataView(new ArrayBuffer(12));
      this.lateness.sent(this.sent);
      packet.setUint32(0, this.sent++);
      packet.setFloat64(4, performance.now());
      this.channel.send(packet.buffer as ArrayBuffer);
    }
    if (this.sent < due - 5) this.startedAt = performance.now() - this.sent * everyMs;
  }

  /** The browser may change to another pair later, so this is asked again and again. */
  private async lookAtTransport() {
    this.tcp = usesTcp(await this.pc.getStats()) ?? this.tcp;
  }

  private onAnswer(answer: DataView) {
    const now = performance.now();
    if (this.answers % tcpCheckPackets === 0) this.lookAtTransport().catch(() => {});
    this.answers++;
    this.answeredAt = now;
    this.rtts.push(now - answer.getFloat64(4));
    this.lateness.answered(answer.getUint32(0));
    const came = answer.getUint32(12);
    this.noteBreak(answer.getUint32(0), came, now);
    if (came > this.last.came) this.last = { number: answer.getUint32(0), came };
  }

  private breaks: Break[] = [];

  private cameAt = 0;

  private noteBreak(number: number, came: number, now: number) {
    const missing = number - this.last.number - 1;
    if (this.last.number >= 0 && missing >= breakFrom) {
      const down = Math.min(missing, Math.max(0, came - this.last.came - 1));
      this.breaks.push({
        at: Date.now(),
        silentMs: Math.round(now - this.cameAt),
        up: missing - down,
        down,
      });
    }
    this.cameAt = now;
  }

  /** what was known when it was given up */
  private final?: Measured;

  measured(): Measured {
    if (this.final) return this.final;
    const { route, answers, last } = this;
    const none: Measured = { route, packets: 0, lossUp: 1, lossDown: 1, rttMs: Infinity };
    if (this.refused) return { ...none, refused: true };
    if (!answers || performance.now() - this.answeredAt > silentMs) return none;
    const went = Math.max(last.number + 1, last.came);
    const rtts = [...this.rtts].sort((a, b) => a - b);
    const rttMs = rtts[Math.floor(rtts.length / 2)];
    if (this.tcp) {
      const late = this.lateness.seen();
      if (!late) return none;
      const { loss, packets, count } = late;
      return {
        route,
        packets: count,
        lossUp: loss,
        lossDown: loss,
        rttMs,
        tcp: true,
        proof: packets,
      };
    }
    return {
      route,
      packets: went,
      lossUp: 1 - last.came / went,
      lossDown: Math.max(0, 1 - answers / last.came),
      rttMs,
      breaks: this.breaks,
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
