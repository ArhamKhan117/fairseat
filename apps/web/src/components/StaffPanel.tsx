// Door staff for the organiser: sign once with the organiser account, then make a link per gate or person. Each link opens the
// scanner for one event only, expires with it, and can be withdrawn. The access code is shown once and never stored here.
import QRCode from 'qrcode';
import { useEffect, useMemo, useState } from 'react';
import { useFeed } from '../app/AppShell';
import { ApiError, boxOffice, lastCall, sellerByCode, type StaffLink } from '../lib/api';
import { config } from '../lib/config';
import { organiserSessionMessage, staffLink, type SellerCode } from '../lib/doorpass';
import { formatDateTime } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { useWallet } from '../lib/useWallet';
import { sameAccount, signText } from '../lib/wallet';
import { Icon } from './Icon';
import { CopyButton, Empty, ErrorNotice, Loading, Notice } from './ui';
import { WalletBlock } from './WalletBlock';

type Session = Partial<Record<SellerCode, string>>;
type Row = { key: string; eventId: string; label: string; expires: string; admitted: number; ids: Partial<Record<SellerCode, string>> };
type Made = { link: string; qr: string; label: string; event: string };

// Kept while this page is open only: a reload asks for a new signature.
let kept: { codes: Session; until: number } | undefined;

export function StaffPanel() {
    const feed = useFeed();
    const { session: wallet } = useWallet();
    const health = useAsync(() => boxOffice.health(), []);
    const payTo = health.data?.payTo;
    const [isOrganiser, setIsOrganiser] = useState<boolean>();
    useEffect(() => {
        let live = true;
        setIsOrganiser(undefined);
        if (wallet && payTo) void sameAccount(wallet.account, payTo).then((same) => live && setIsOrganiser(same));
        return () => {
            live = false;
        };
    }, [wallet, payTo]);
    const [codes, setCodes] = useState<Session | undefined>(() => (kept && kept.until > Date.now() ? kept.codes : undefined));
    const [rows, setRows] = useState<Row[]>();
    const [busy, setBusy] = useState<string>();
    const [error, setError] = useState<unknown>();
    const [made, setMade] = useState<Made>();
    const [eventId, setEventId] = useState('');
    const [label, setLabel] = useState('');

    /** Events that are not over, with the sellers that list a drop for them. */
    const events = useMemo(() => {
        const all = new Map<string, { id: string; name: string; starts: string; sellers: Set<SellerCode> }>();
        for (const d of feed.data?.drops ?? []) {
            const e = d.terms.event;
            if (Date.parse(e.ends) <= Date.now()) continue;
            const seen = all.get(e.id) ?? { id: e.id, name: e.name, starts: e.starts, sellers: new Set<SellerCode>() };
            seen.sellers.add(d.seller === 'last call' ? 'l' : 'b');
            all.set(e.id, seen);
        }
        return [...all.values()].sort((a, b) => a.starts.localeCompare(b.starts));
    }, [feed.data]);
    const nameOf = (id: string) => events.find((e) => e.id === id)?.name ?? id;

    const failed = (e: unknown) => {
        if (e instanceof ApiError && e.code === 'ORGANISER_SIGN_IN') {
            kept = undefined;
            setCodes(undefined);
        }
        setError(e);
    };

    async function load(using: Session) {
        const merged = new Map<string, Row>();
        for (const [s, code] of Object.entries(using) as [SellerCode, string][]) {
            for (const r of (await sellerByCode[s].staff(code)) as StaffLink[]) {
                const key = `${r.eventId}|${r.label}`;
                const row = merged.get(key) ?? { key, eventId: r.eventId, label: r.label, expires: r.expires, admitted: 0, ids: {} };
                row.ids[s] = r.id;
                row.admitted += r.admitted;
                merged.set(key, row);
            }
        }
        setRows([...merged.values()]);
    }
    useEffect(() => {
        if (codes) void load(codes).catch(failed);
    }, [codes]);

    async function signIn() {
        if (!wallet) return;
        setBusy('sign');
        setError(undefined);
        try {
            const message = organiserSessionMessage([new URL(config.boxOfficeUrl).host, new URL(config.lastCallUrl).host], Date.now());
            const signature = await signText(wallet, message);
            const [b, l] = await Promise.all([boxOffice.organiserSession(message, signature), lastCall.organiserSession(message, signature)]);
            kept = { codes: { b: b.code, l: l.code }, until: Math.min(Date.parse(b.expires), Date.parse(l.expires)) };
            setCodes(kept.codes);
        } catch (e) {
            failed(e);
        } finally {
            setBusy(undefined);
        }
    }

    async function invite() {
        const event = events.find((e) => e.id === (eventId || events[0]?.id));
        if (!codes || !event) return;
        setBusy('invite');
        setError(undefined);
        setMade(undefined);
        const done: [SellerCode, StaffLink & { code: string }][] = [];
        try {
            for (const s of event.sellers) done.push([s, await sellerByCode[s].inviteStaff(codes[s]!, event.id, label.trim())]);
            const link = staffLink(window.location.origin, { event: event.id, codes: Object.fromEntries(done.map(([s, r]) => [s, r.code])) });
            setMade({ link, qr: await QRCode.toString(link, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0b0c0e', light: '#ffffff' } }), label: label.trim(), event: event.name });
            setLabel('');
            await load(codes);
        } catch (e) {
            // A link that works at one seller only would confuse the gate, so a half-made one is taken back.
            if (done.length < event.sellers.size) for (const [s, r] of done) await sellerByCode[s].withdrawStaff(codes[s]!, r.id).catch(() => undefined);
            failed(e);
        } finally {
            setBusy(undefined);
        }
    }

    async function withdraw(row: Row) {
        if (!codes) return;
        setBusy(row.key);
        setError(undefined);
        try {
            for (const [s, id] of Object.entries(row.ids) as [SellerCode, string][]) await sellerByCode[s].withdrawStaff(codes[s]!, id);
            setMade(undefined);
            await load(codes);
        } catch (e) {
            failed(e);
        } finally {
            setBusy(undefined);
        }
    }

    return (
        <section className="card stack">
            <div className="card-head" style={{ marginBottom: 0 }}>
                <h2>Door staff</h2>
            </div>
            <p className="muted small">
                Make a link for each gate or person. It opens the scanner on their phone for one event, stops working when the event ends, and you can withdraw it at any time.
            </p>
            {!!error && <ErrorNotice error={error} />}
            {!codes ? (
                <>
                    <WalletBlock purpose="Sign in with the organiser account to manage door staff." expectedAccount={payTo} accountMatches={isOrganiser} mobile />
                    {isOrganiser && wallet?.onTestnet && (
                        <div>
                            <button type="button" className="btn btn-primary" onClick={() => void signIn()} disabled={busy === 'sign'}>
                                <Icon name={busy === 'sign' ? 'spinner' : 'shield'} />
                                {busy === 'sign' ? 'Waiting for your signature...' : 'Sign in as the organiser'}
                            </button>
                        </div>
                    )}
                </>
            ) : (
                <>
                    {events.length === 0 ? (
                        <Empty title="No coming events" icon="door">
                            <p>Create a drop first; its event then shows here.</p>
                        </Empty>
                    ) : (
                        <form
                            className="staff-form"
                            onSubmit={(ev) => {
                                ev.preventDefault();
                                void invite();
                            }}
                        >
                            <label className="field">
                                <span className="field-label">Event</span>
                                <select value={eventId || events[0]!.id} onChange={(ev) => setEventId(ev.target.value)}>
                                    {events.map((e) => (
                                        <option key={e.id} value={e.id}>
                                            {e.name}, {formatDateTime(e.starts)}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label className="field">
                                <span className="field-label">Gate or person</span>
                                <input type="text" value={label} onChange={(ev) => setLabel(ev.target.value)} placeholder="Gate A" maxLength={40} required />
                            </label>
                            <button type="submit" className="btn btn-primary" disabled={busy === 'invite' || !label.trim()}>
                                <Icon name={busy === 'invite' ? 'spinner' : 'plus'} /> Make link
                            </button>
                        </form>
                    )}
                    {made && (
                        <Notice tone="ok" title={`Staff link for ${made.label}`}>
                            <div className="staff-made">
                                <div className="qr-frame" role="img" aria-label="Staff link QR code" dangerouslySetInnerHTML={{ __html: made.qr }} />
                                <div className="stack">
                                    <span>Scan it with the staff phone, or send the link. It is shown only now; make a new one if it gets lost.</span>
                                    <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 4 }}>
                                        <div className="challenge-text staff-link">{made.link}</div>
                                        <CopyButton value={made.link} label="Copy staff link" />
                                    </div>
                                </div>
                            </div>
                        </Notice>
                    )}
                    {!rows ? (
                        <Loading label="Loading staff links..." />
                    ) : (
                        rows.length > 0 && (
                            <ul className="staff-list">
                                {rows.map((r) => (
                                    <li key={r.key}>
                                        <div>
                                            <b>{r.label}</b>
                                            <span className="muted small">
                                                {nameOf(r.eventId)}, until {formatDateTime(r.expires)}
                                            </span>
                                        </div>
                                        <span className="small">{r.admitted} admitted</span>
                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void withdraw(r)} disabled={busy === r.key} aria-label={`Withdraw ${r.label}`}>
                                            <Icon name={busy === r.key ? 'spinner' : 'x'} /> Withdraw
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )
                    )}
                </>
            )}
        </section>
    );
}
