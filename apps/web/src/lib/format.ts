// Display formatting shared by every page.

export const shortHash = (h: string, head = 8, tail = 6) => (h.length <= head + tail + 1 ? h : `${h.slice(0, head)}...${h.slice(-tail)}`);

/** Atomic token units to a decimal string: ("12500000", 6) -> "12.50". Keeps at least two decimals. */
export function formatAmount(atomic: string | number | bigint | undefined, decimals: number): string {
    if (atomic === undefined || atomic === '') return '-';
    let v: bigint;
    try {
        v = BigInt(atomic);
    } catch {
        return String(atomic);
    }
    const neg = v < 0n;
    if (neg) v = -v;
    const unit = 10n ** BigInt(decimals);
    const whole = v / unit;
    let frac = (v % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
    if (frac.length < 2 && decimals >= 2) frac = frac.padEnd(2, '0');
    return `${neg ? '-' : ''}${whole.toLocaleString('en-GB')}${frac ? `.${frac}` : ''}`;
}

/** Decimal string to atomic units, or undefined if it has more decimals than the token allows. */
export function toAtomic(decimal: string, decimals: number): string | undefined {
    const m = decimal.trim().match(/^(\d+)(?:\.(\d*))?$/);
    if (!m || m[1] === undefined) return undefined;
    const frac = m[2] ?? '';
    if (frac.length > decimals) return undefined;
    return (BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString();
}

const dateTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
const dateOnly = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' });

export function formatDateTime(iso: string | Date | undefined | null): string {
    if (!iso) return '-';
    const d = iso instanceof Date ? iso : new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : dateTime.format(d);
}

const exact = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });

/** Date and time to the second, for comparing block times with the entry close. */
export function formatTimeExact(d: Date): string {
    return Number.isNaN(d.getTime()) ? String(d) : exact.format(d);
}

export function formatDate(iso: string | undefined | null): string {
    if (!iso) return '-';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : dateOnly.format(d);
}

export function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '-';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return [h ? `${h} h` : '', m ? `${m} min` : '', s ? `${s} s` : ''].filter(Boolean).join(' ');
}

/** Concordium schema Duration JSON, for example "1h 30m" or "45s". */
export function schemaDuration(seconds: number): string {
    const d = Math.floor(seconds / 86_400);
    const h = Math.floor((seconds % 86_400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    const parts = [d ? `${d}d` : '', h ? `${h}h` : '', m ? `${m}m` : '', s ? `${s}s` : ''].filter(Boolean);
    return parts.length ? parts.join(' ') : '0s';
}

export function relativeTime(target: number, now = Date.now()): string {
    const diff = Math.round((target - now) / 1000);
    const abs = Math.abs(diff);
    const unit = abs < 90 ? `${abs} s` : abs < 5400 ? `${Math.round(abs / 60)} min` : abs < 172_800 ? `${Math.round(abs / 3600)} h` : `${Math.round(abs / 86_400)} days`;
    return diff >= 0 ? `in ${unit}` : `${unit} ago`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;
