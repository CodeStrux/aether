/** The public portion of an upstream Stellar facilitator signer. */
export interface ChannelSigner {
  readonly address: string;
}

export interface ChannelLease<T extends ChannelSigner> {
  readonly signer: T;
  release(): void;
}

export interface ChannelHealthReader {
  /** Reads an account sequence so a dead/stale Horizon path is visible to health. */
  fetchSequence(address: string): Promise<unknown>;
  /** Reads the account's native XLM balance. */
  fetchNativeBalance(address: string): Promise<string>;
}

export interface ChannelHealth {
  pub: string;
  ok: boolean;
  balanceXlm: string | null;
}

type Channel<T extends ChannelSigner> = {
  signer: T;
  busy: boolean;
  lastReleased: number;
};

/**
 * Instance-local settlement channel scheduler. A lease covers the entire
 * upstream settlement call, including its sequence fetch, and is deliberately
 * never used for verification.
 */
export class ChannelPool<T extends ChannelSigner> {
  private readonly channels: Channel<T>[];
  private readonly waiting: Array<(lease: ChannelLease<T>) => void> = [];
  private clock: number;

  constructor(signers: readonly T[]) {
    if (signers.length === 0) throw new Error("at least one channel signer is required");
    const addresses = new Set(signers.map((signer) => signer.address));
    if (addresses.size !== signers.length) throw new Error("channel signer addresses must be unique");
    this.channels = signers.map((signer, index) => ({
      signer,
      busy: false,
      // Preserve supplied signer order on the initial LRU tie.
      lastReleased: index,
    }));
    // Every first release must sort after every never-used channel.
    this.clock = signers.length;
  }

  get busyCount(): number {
    return this.channels.filter((channel) => channel.busy).length;
  }

  async lease(): Promise<ChannelLease<T>> {
    const channel = this.nextFree();
    if (channel) return this.take(channel);
    return new Promise<ChannelLease<T>>((resolve) => this.waiting.push(resolve));
  }

  /** Reserve one known channel during startup recovery of an in-flight tx. */
  leaseFor(address: string): ChannelLease<T> | undefined {
    const channel = this.channels.find((candidate) => candidate.signer.address === address);
    return channel && !channel.busy ? this.take(channel) : undefined;
  }

  async withLease<R>(work: (signer: T) => Promise<R>): Promise<R> {
    const lease = await this.lease();
    try {
      return await work(lease.signer);
    } finally {
      lease.release();
    }
  }

  /** Execute unqueued work. Verification must not consume a settlement channel. */
  async verify<R>(work: () => Promise<R>): Promise<R> {
    return work();
  }

  async health(reader: ChannelHealthReader): Promise<ChannelHealth[]> {
    return Promise.all(
      this.channels.map(async ({ signer }) => {
        try {
          await reader.fetchSequence(signer.address);
          const balanceXlm = await reader.fetchNativeBalance(signer.address);
          return { pub: signer.address, ok: true, balanceXlm };
        } catch {
          return { pub: signer.address, ok: false, balanceXlm: null };
        }
      }),
    );
  }

  private nextFree(): Channel<T> | undefined {
    return this.channels
      .filter((channel) => !channel.busy)
      .sort((left, right) => left.lastReleased - right.lastReleased)[0];
  }

  private take(channel: Channel<T>): ChannelLease<T> {
    channel.busy = true;
    let released = false;
    return {
      signer: channel.signer,
      release: () => {
        if (released) return;
        released = true;
        channel.busy = false;
        channel.lastReleased = ++this.clock;
        this.dispatch();
      },
    };
  }

  private dispatch(): void {
    while (this.waiting.length > 0) {
      const channel = this.nextFree();
      if (!channel) return;
      this.waiting.shift()!(this.take(channel));
    }
  }
}
