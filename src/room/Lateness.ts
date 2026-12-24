// MESH: everything in this file is ours. TCP loses nothing that could be counted: what is lost is sent again and
// comes late, and everything behind it waits too. So over TCP the packets that come late count as lost.

/** later than the best time seen on this way by more than that is late: sound waits no longer */
const lateMs = 100;
/** a timer that comes later than that says that the page stood still: whatever comes then tells nothing */
const stoodMs = 50;

export interface Late {
  /** share of the packets that came late or not at all */
  loss: number;
  /** late packets come in runs, so they prove less: as if there were only that many */
  packets: number;
  /** how many it stands on */
  count: number;
  /** how long ago the first of them was sent */
  ms: number;
}

/** Numbered packets that come back from the other end. */
export class Lateness {
  private pings = new Map<number, { at: number; ms?: number }>();

  private bestMs = Infinity;

  private tickedAt?: number;

  /**
   * @param everyMs how often `tick` is called
   * @param keepMs what is older is forgotten
   */
  constructor(
    private everyMs: number,
    private keepMs = Infinity,
  ) {}

  /** To be called with every tick of the timer, before the packets of this tick are sent. */
  tick() {
    const now = performance.now();
    if (this.stood(now)) this.voidOpen();
    this.tickedAt = now;
    for (const [number, ping] of this.pings) {
      if (now - ping.at <= this.keepMs) break;
      this.pings.delete(number);
    }
  }

  sent(number: number) {
    this.pings.set(number, { at: performance.now() });
  }

  answered(number: number) {
    const now = performance.now();
    if (this.stood(now)) {
      this.voidOpen();
      return;
    }
    const ping = this.pings.get(number);
    if (!ping || ping.ms !== undefined) return;
    ping.ms = now - ping.at;
    this.bestMs = Math.min(this.bestMs, ping.ms);
  }

  /** Begins to count anew on the same way. */
  forget() {
    this.pings.clear();
  }

  /** Another way: the best time is another one, too. */
  reset() {
    this.forget();
    this.bestMs = Infinity;
    this.tickedAt = undefined;
  }

  /** Nothing before the first answer. */
  seen(): Late | undefined {
    if (this.bestMs === Infinity) return undefined;
    const now = performance.now();
    const limit = this.bestMs + lateMs;
    let [count, late, runs, first, before] = [0, 0, 0, now, false];
    for (const { at, ms } of this.pings.values()) {
      const isLate = (ms ?? now - at) > limit;
      if (ms === undefined && !isLate) continue; // may still come in time
      if (!count) first = at;
      count++;
      if (isLate) {
        late++;
        if (!before) runs++;
      }
      before = isLate;
    }
    return {
      loss: count ? late / count : 0,
      packets: runs ? (count * runs) / late : count,
      count,
      ms: now - first,
    };
  }

  private stood(now: number) {
    return this.tickedAt !== undefined && now - this.tickedAt > this.everyMs + stoodMs;
  }

  private voidOpen() {
    for (const [number, ping] of this.pings) {
      if (ping.ms === undefined) this.pings.delete(number);
    }
  }
}

/** Whether the connection goes over TCP, straight or to the relay. Unknown while it has none. */
export function usesTcp(stats: RTCStatsReport): boolean | undefined {
  const pair = selectedPair(stats);
  const local = stats.get(pair?.localCandidateId ?? '');
  return local && (local.relayProtocol ?? local.protocol) !== 'udp';
}

/** ms since anything came: sound, picture, data or a report about them. Not every browser says it. */
export function heardMs(stats: RTCStatsReport): number | undefined {
  const pair = selectedPair(stats);
  const at = pair?.lastPacketReceivedTimestamp;
  return at ? Math.max(0, pair.timestamp - at) : undefined;
}

function selectedPair(stats: RTCStatsReport) {
  let pairId: string | undefined;
  let markedPairId: string | undefined;
  stats.forEach((s) => {
    if (s.type === 'transport') {
      pairId = s.selectedCandidatePairId;
    } else if (s.type === 'candidate-pair' && s.selected) {
      markedPairId = s.id; // Firefox
    }
  });
  return stats.get(pairId ?? markedPairId ?? '');
}
