// The fan's own view: the drops their agents entered, their place in each draw, and their tickets.
// The fan's account signs a short message (no transaction); the box office returns only that account's entries.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { WalletBlock } from '../components/WalletBlock';
import { Empty, ErrorNotice, Facts, Hash, Notice, Pill, type Tone } from '../components/ui';
import { boxOffice, fans, type FanEntry, type FanTicket, type FanView } from '../lib/api';
import { config } from '../lib/config';
import { explorer, txHashFromUrl } from '../lib/explorer';
import { formatAmount, formatDateTime, plural } from '../lib/format';
import { pick, unwrap } from '../lib/normalise';
import { useAsync } from '../lib/useAsync';
import { useTitle } from '../lib/useTitle';
import { useWallet } from '../lib/useWallet';
import { sendRegisterData, signText } from '../lib/wallet';
import { utf8 } from '../lib/bytes';

type Phase = { step: 'idle' } | { step: 'signing' } | { step: 'loading' } | { step: 'done'; view: FanView } | { step: 'error'; error: unknown };

const STATE: Record<string, { label: string; tone: Tone }> = {
    Valid: { label: 'Valid', tone: 'ok' },
    Admitted: { label: 'Admitted', tone: 'info' },
    Returned: { label: 'Returned', tone: 'neutral' },
    Revoked: { label: 'Revoked', tone: 'bad' },
    Cancelled: { label: 'Drop cancelled', tone: 'bad' },
};
const REFUND: Record<string, { label: string; tone: Tone } | undefined> = {
    Due: { label: 'Refund due', tone: 'warn' },
    Refunded: { label: 'Refunded', tone: 'ok' },
};

export function FanPage() {
    useTitle('Your tickets');
    const { session } = useWallet();
    const [phase, setPhase] = useState<Phase>({ step: 'idle' });
    // The drops contract, to link ticket credentials (holder keys) to CCDExplorer.
    const health = useAsync(() => (config.dropsContract ? Promise.resolve(undefined) : boxOffice.health()), []);
    const contract = config.dropsContract ?? (health.data?.contract ? { index: BigInt(health.data.contract), subindex: 0n } : undefined);

    async function show() {
        if (!session) return;
        setPhase({ step: 'signing' });
        try {
            const message = `fairseat/fan-view/v1|${session.account}|${Date.now()}`;
            const signature = await signText(session, message);
            setPhase({ step: 'loading' });
            setPhase({ step: 'done', view: await fans.view(session.account, message, signature) });
        } catch (error) {
            setPhase({ step: 'error', error });
        }
    }

    const ready = !!session && session.onTestnet;
    const busy = phase.step === 'signing' || phase.step === 'loading';
    const view = phase.step === 'done' ? phase.view : undefined;
    // The view belongs to the account that signed it; a different account in the wallet needs a new signature.
    const stale = !!view && !!session && view.account !== session.account;

    return (
        <div className="wrap narrow">
            <div className="page-head">
                <span className="eyebrow">Your tickets</span>
                <h1>Your entries and tickets</h1>
                <p className="lead">See the drops your agents entered for you, your place in each draw, and your tickets.</p>
                <p className="muted small">
                    Your agent holds the ticket keys. Before the match, ask it to put your ticket on your phone; staff scan it at the door. This page shows only what your own account signs for, and never anything about other
                    fans.
                </p>
            </div>

            <div className="card stack">
                <h3>Sign in with your wallet</h3>
                <p className="muted small">Your wallet signs a short message with your account. It is not a transaction and costs nothing.</p>
                <WalletBlock purpose="Use the account that owns your agent." mobile />
                {session && (
                    <div className="row">
                        <button type="button" className="btn btn-primary" disabled={!ready || busy} onClick={() => void show()}>
                            <Icon name={busy ? 'spinner' : 'ticket'} />
                            {phase.step === 'signing' ? `Approve the signature in ${session.kind === 'mobile' ? 'the mobile wallet' : 'the wallet'}...` : phase.step === 'loading' ? 'Loading your entries...' : view ? 'Refresh' : 'Show my entries and tickets'}
                        </button>
                    </div>
                )}
                {phase.step === 'error' && <ErrorNotice error={phase.error} title="Your entries could not be shown" />}
            </div>

            {stale && (
                <div style={{ marginTop: 16 }}>
                    <Notice tone="warn" title="The wallet switched accounts">
                        These entries belong to the account that signed. Press Refresh to sign with the account now selected.
                    </Notice>
                </div>
            )}

            {view && (
                <section className="section">
                    <div className="section-head">
                        <h2>{view.entries.length ? plural(view.entries.length, 'entry', 'entries') : 'Entries'}</h2>
                        <Hash value={view.account} href={explorer.account(view.account)} head={6} tail={4} />
                    </div>
                    {view.entries.length === 0 ? (
                        <div className="card">
                            <Empty title="No entries for this account yet" icon="ticket">
                                <p>Once your agent enters a drop for you, it appears here with your place in the draw and your tickets.</p>
                            </Empty>
                        </div>
                    ) : (
                        <div className="steps">
                            <Mandates entries={view.entries} onRevoked={show} />
                            {[...view.entries]
                                .sort((a, b) => Number(a.dropId) - Number(b.dropId))
                                .map((e) => (
                                    <EntryCard key={`${e.dropId}-${e.agentToken}`} e={e} contract={contract} />
                                ))}
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}

/**
 * The mandates the fan's agents act under, with a way to withdraw one: a register-data transaction from the fan's own account,
 * {"fairseat":"revoke/v1","mandate":<hash>}, which every seller checks before an entry or a purchase.
 */
function Mandates({ entries, onRevoked }: { entries: FanEntry[]; onRevoked: () => void }) {
    const { session } = useWallet();
    const [busy, setBusy] = useState<string>();
    const [error, setError] = useState<unknown>();
    const byHash = new Map<string, { agents: Set<number>; revoked: boolean }>();
    for (const e of entries) {
        if (!e.mandateHash) continue;
        const m = byHash.get(e.mandateHash) ?? { agents: new Set<number>(), revoked: !!e.mandateRevoked };
        m.agents.add(e.agentToken);
        byHash.set(e.mandateHash, m);
    }
    if (!byHash.size) return null;
    async function revoke(hash: string) {
        if (!session) return;
        setBusy(hash);
        setError(undefined);
        try {
            await sendRegisterData(session, utf8(JSON.stringify({ fairseat: 'revoke/v1', mandate: hash })));
            onRevoked();
        } catch (err) {
            setError(err);
        } finally {
            setBusy(undefined);
        }
    }
    return (
        <div className="card stack">
            <h3>Your mandates</h3>
            <p className="small muted">The limits your agents act under. Revoking one is a transaction from your own account; sellers refuse any entry or purchase under it from then on.</p>
            {[...byHash].map(([hash, m]) => (
                <div key={hash} className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="row" style={{ gap: 8 }}>
                        <Hash value={hash} head={8} tail={6} />
                        <span className="small muted">agent {[...m.agents].map((a) => `#${a}`).join(', ')}</span>
                    </span>
                    {m.revoked ? (
                        <Pill tone="neutral">Revoked</Pill>
                    ) : (
                        <button type="button" className="btn btn-secondary btn-sm" disabled={!session || busy === hash} onClick={() => void revoke(hash)}>
                            {busy === hash ? 'Waiting for the wallet...' : 'Revoke'}
                        </button>
                    )}
                </div>
            ))}
            {!!error && <ErrorNotice error={error} title="The revocation was not sent" />}
        </div>
    );
}

const n = (v: unknown) => {
    const x = Number(unwrap(v));
    return Number.isFinite(x) ? x : undefined;
};

function EntryCard({ e, contract }: { e: FanEntry; contract?: { index: bigint; subindex: bigint } }) {
    const rank = n(pick(e.entry, 'rank'));
    const allocated = n(pick(e.entry, 'allocated'));
    const bought = n(pick(e.entry, 'bought'));
    const returned = n(pick(e.entry, 'returned'));
    const openReservation = pick(e.entry, 'open_reservation');
    const drawn = rank !== undefined;
    const enterTx = txHashFromUrl(e.enterTx);
    const cancelled = e.tickets.some((t) => t.state === 'Cancelled');
    const status: { label: string; tone: Tone } = cancelled
        ? { label: 'Drop cancelled', tone: 'bad' }
        : !e.entry
          ? { label: 'Status not available', tone: 'neutral' }
          : !drawn
            ? { label: 'Waiting for the draw', tone: 'info' }
            : (allocated ?? 0) > 0
              ? { label: `${plural(allocated ?? 0, 'seat')} allocated`, tone: 'ok' }
              : { label: 'On the waitlist', tone: 'neutral' };
    return (
        <div className="card stack">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                    <Link to={`/drops/${e.dropId}`} className="title" style={{ color: 'var(--ink)', textDecoration: 'none', fontSize: 17, fontWeight: 650 }}>
                        {e.event.name}
                    </Link>
                    <span className="small muted">
                        {e.event.venue} - {formatDateTime(e.event.starts)} - drop {e.dropId}
                    </span>
                </div>
                <Pill tone={status.tone}>{status.label}</Pill>
            </div>
            <Facts
                items={[
                    {
                        label: 'Entered by',
                        value: (
                            <span className="row" style={{ gap: 8 }}>
                                <span>Agent #{e.agentToken}</span>
                                {enterTx && <Hash value={enterTx} href={explorer.tx(enterTx)} head={6} tail={4} copy={false} />}
                            </span>
                        ),
                    },
                    { label: 'Asked for', value: plural(e.quantity, 'ticket') },
                    { label: 'Place in the draw', value: drawn ? `${rank! + 1}` : <span className="muted">after entries close</span> },
                    {
                        label: 'Allocated, bought, returned',
                        value: e.entry ? `${allocated ?? 0} allocated, ${bought ?? 0} bought, ${returned ?? 0} returned` : <span className="muted">-</span>,
                    },
                    { label: 'Open reservation', value: `#${String(openReservation)}`, hidden: openReservation === undefined || openReservation === null },
                ]}
            />
            {e.tickets.length > 0 && (
                <div className="stack">
                    <h3>Tickets</h3>
                    <div className="table-wrap">
                        <table className="data">
                            <thead>
                                <tr>
                                    <th>Ticket</th>
                                    <th>Tier</th>
                                    <th>State</th>
                                    <th>Credential</th>
                                </tr>
                            </thead>
                            <tbody>
                                {e.tickets.map((t) => (
                                    <TicketRow key={t.holderKey} t={t} contract={contract} />
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
            <div className="row">
                <Link className="btn btn-secondary btn-sm" to={`/drops/${e.dropId}`}>
                    Drop page and draw
                </Link>
                <Link className="btn btn-ghost btn-sm" to={`/reconcile/${e.dropId}`}>
                    Reconcile this drop
                </Link>
            </div>
        </div>
    );
}

function TicketRow({ t, contract }: { t: FanTicket; contract?: { index: bigint; subindex: bigint } }) {
    const state = t.state ? (STATE[t.state] ?? { label: t.state, tone: 'neutral' as Tone }) : { label: 'Unknown', tone: 'neutral' as Tone };
    const refund = t.refund ? REFUND[t.refund] : undefined;
    const face = t.attributes.faceValueCents;
    return (
        <tr>
            <td className="mono">{t.ticketNo}</td>
            <td>
                {String(t.attributes.tier ?? '-')}
                {face !== undefined && <span className="muted">, face value {formatAmount(String(face), 2)}</span>}
            </td>
            <td style={{ whiteSpace: 'normal' }}>
                <span className="row" style={{ gap: 6 }}>
                    <Pill tone={state.tone}>{state.label}</Pill>
                    {refund && <Pill tone={refund.tone}>{refund.label}</Pill>}
                </span>
            </td>
            <td>
                <Hash value={t.holderKey} href={contract ? explorer.instance(contract.index, contract.subindex) : undefined} head={6} tail={4} copy={false} />
            </td>
        </tr>
    );
}
