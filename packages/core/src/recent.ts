// Shares recent chain reads between visitors. The public node limits how fast one address may read, and many people look at
// the same drops, so each value is read once and handed to everyone who asks for it within a short time.
// Decisions that change something never use this: they read the chain, and the contract checks them again.

export class Recent<T> {
    private readonly known = new Map<string, { value: T; at: number }>();
    private readonly reading = new Map<string, Promise<T>>();
    private readonly queue: (() => void)[] = [];
    private active = 0;

    /**
     * @param read reads one value from the chain
     * @param staleMs how long a value may still be shown while a newer one is being read, or while the node does not answer
     * @param atOnce how many reads may run at the same time
     */
    constructor(
        private readonly read: (key: string) => Promise<T>,
        private readonly staleMs = 10 * 60_000,
        private readonly atOnce = 4,
    ) {}

    /** At most `maxAgeMs` old; an older value only when the node does not answer. */
    async get(key: string, maxAgeMs: number): Promise<T> {
        const k = this.known.get(key);
        const age = k ? Date.now() - k.at : Infinity;
        if (k && age <= maxAgeMs) return k.value;
        try {
            return await this.refresh(key);
        } catch (e) {
            if (k && age <= this.staleMs) return k.value;
            throw e;
        }
    }

    /** The value known now, refreshed in the background once it is older than `maxAgeMs`; waits only when nothing usable is known. */
    async glance(key: string, maxAgeMs: number): Promise<T> {
        const k = this.known.get(key);
        const age = k ? Date.now() - k.at : Infinity;
        if (!k || age > this.staleMs) return this.refresh(key);
        if (age > maxAgeMs) this.refresh(key).catch(() => undefined);
        return k.value;
    }

    private refresh(key: string): Promise<T> {
        const running = this.reading.get(key);
        if (running) return running;
        const job = this.turn(async () => {
            const at = Date.now(); // the value is as old as the moment the read began
            const value = await this.read(key);
            this.known.set(key, { value, at });
            return value;
        }).finally(() => this.reading.delete(key));
        this.reading.set(key, job);
        return job;
    }

    private async turn<R>(fn: () => Promise<R>): Promise<R> {
        if (this.active >= this.atOnce) await new Promise<void>((go) => this.queue.push(go));
        else this.active += 1;
        try {
            return await fn();
        } finally {
            const next = this.queue.shift();
            if (next) next(); // hands its place on
            else this.active -= 1;
        }
    }
}
