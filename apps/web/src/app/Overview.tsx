// Dashboard overview: totals across both sellers, seats per drop, the share sold, the registered agents with their
// live badge verdicts, and what needs attention. Every figure comes from the sellers' feed, the services or the
// Agent Registry; nothing here is invented or cached.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import { ErrorNotice, Loading } from '../components/ui';
import { badgeChecks, registry, type BadgeVerdict } from '../lib/api';
import { config } from '../lib/config';
import { isSynthetic, loadHealth, totals, type FeedDrop, type ServiceHealth } from '../lib/feed';
import { formatDateTime, plural, relativeTime } from '../lib/format';
import { useTitle } from '../lib/useTitle';
import { useWallet } from '../lib/useWallet';
import { useConnectDialog, useFeed } from './AppShell';
import { DropRow } from './Drops';

type SellerFilter = 'all' | 'box office' | 'last call';

export function OverviewPage() {
    useTitle('Overview');
    const feed = useFeed();
    const { session } = useWallet();
    const openConnect = useConnectDialog();
    const [filter, setFilter] = useState<SellerFilter>('all');
    const [health, setHealth] = useState<ServiceHealth[]>();
    useEffect(() => {
        void loadHealth().then(setHealth);
    }, []);
    // Scale-test drops (synthetic entries, not fans) stay on the Drops page but out of the overview's figures and chart.
    const all = (feed.data?.drops ?? []).filter((d) => !isSynthetic(d));
    const drops = filter === 'all' ? all : all.filter((d) => d.seller === filter);
    const t = totals(drops);

    return (
        <div className="wrap" style={{ maxWidth: 1280 }}>
            {!session && (
                <section className="signin" aria-label="Sign in">
                    <div>
                        <h2>Connect your wallet to see your own tickets</h2>
                        <p>Drops, draws, payments and agents are public. Your entries, tickets and mandate need your wallet, on Concordium testnet.</p>
                    </div>
                    <button type="button" className="btn btn-primary" onClick={openConnect}>
                        <Icon name="wallet" /> Connect wallet
                    </button>
                </section>
            )}

            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
                <p className="eyebrow">Drops across both sellers</p>
                <div className="seg" role="group" aria-label="Seller">
                    {(['all', 'box office', 'last call'] as SellerFilter[]).map((f) => (
                        <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                            {f === 'all' ? 'All' : f === 'box office' ? 'Box office' : 'Last call'}
                        </button>
                    ))}
                </div>
            </div>

            {feed.status === 'loading' && !feed.data && <Loading label="Reading the drops from both sellers..." />}
            {feed.data?.failed.map((f) => (
                <div key={f.seller} style={{ marginBottom: 14 }}>
                    <ErrorNotice
                        error={f.error}
                        title={`The ${f.seller === 'last call' ? 'last-call seller' : f.seller} could not be read`}
                        action={feed.data!.failed.length === 1 ? <span className="small">The figures below count only the other seller's drops.</span> : undefined}
                    />
                </div>
            ))}

            {feed.data && feed.data.failed.length === 2 && (
                <div className="ov-lower" style={{ marginTop: 0 }}>
                    <AgentsPanel />
                </div>
            )}

            {feed.data && feed.data.failed.length < 2 && (
                <>
                    <div className="ov-grid">
                        <div className="ov-kpis">
                            <Kpi label="Drops" value={t.drops} sub={`${t.drawn} drawn${(feed.data?.drops ?? []).some(isSynthetic) ? ', scale tests aside' : ''}`} />
                            <Kpi label="Entries" value={t.entries} sub="one per identity document" />
                            <Kpi label="Seats sold" value={t.sold} sub={`of ${t.seats} seats`} good={t.seats > 0 && t.sold === t.seats} />
                            <Kpi label="Refunds" value={t.refundsRecorded} sub={t.refundsDue ? `${t.refundsDue} due` : 'none due'} good={t.refundsDue === 0} />
                        </div>
                        <SeatsChart drops={drops} />
                        <LiveNow totals={t} drops={drops} health={health} />
                    </div>

                    <div className="ov-lower">
                        <AgentsPanel />
                        <Attention drops={all} health={health} />
                    </div>

                    <section className="ov-panel" style={{ marginTop: 16 }}>
                        <div className="panel-head">
                            <span className="panel-title">Recent drops</span>
                            <Link to="/drops" className="btn btn-ghost btn-sm">
                                All drops <Icon name="arrow" />
                            </Link>
                        </div>
                        <div className="drop-rows">
                            {drops.length === 0 ? (
                                <p className="muted small" style={{ padding: 18 }}>
                                    No drops listed yet. Create one from <Link to="/organiser">the organiser console</Link>.
                                </p>
                            ) : (
                                [...drops]
                                    .reverse()
                                    .slice(0, 5)
                                    .map((d) => <DropRow key={`${d.seller}-${d.id}`} d={d} />)
                            )}
                        </div>
                    </section>
                </>
            )}
        </div>
    );
}

function Kpi({ label, value, sub, good }: { label: string; value: number; sub: string; good?: boolean }) {
    return (
        <div className="ov-kpi">
            <span className="label">{label}</span>
            <span className="value">{value.toLocaleString('en-GB')}</span>
            <span className="sub">{good ? <b>{sub}</b> : sub}</span>
        </div>
    );
}

/** One column per drop: a tick per seat, sold seats in ink and unsold ones in grey. */
function SeatsChart({ drops }: { drops: FeedDrop[] }) {
    const shown = drops.slice(-14);
    const maxSeats = Math.max(1, ...shown.map((d) => d.terms.supply));
    return (
        <div className="ov-chart">
            <div className="panel-head">
                <span className="panel-title">Seats per drop</span>
                <div className="legend" aria-hidden="true">
                    <span>
                        <i className="seg-sold" /> Sold
                    </span>
                    <span>
                        <i className="seg-left" /> Unsold
                    </span>
                </div>
            </div>
            {shown.length === 0 ? (
                <p className="muted small" style={{ marginTop: 18 }}>
                    No drops to chart yet.
                </p>
            ) : (
                <div className="bars" role="list" aria-label="Seats sold per drop">
                    {shown.map((d) => {
                        const sold = d.stats.sold ?? 0;
                        // About 24 ticks for the largest drop: several ticks per seat for small drops, several seats per tick for large ones.
                        const perSeat = maxSeats <= 24 ? Math.max(1, Math.floor(24 / maxSeats)) : 1 / Math.ceil(maxSeats / 24);
                        const n = Math.max(1, Math.round(d.terms.supply * perSeat));
                        const soldTicks = Math.round(sold * perSeat);
                        const height = `${(d.terms.supply / maxSeats) * 100}%`;
                        return (
                            <Link key={`${d.seller}-${d.id}`} to={`/drops/${d.id}`} className="bars-col" role="listitem" aria-label={`Drop ${d.id}: ${sold} of ${plural(d.terms.supply, 'seat', 'seats')} sold, ${plural(d.stats.entries ?? 0, 'entry', 'entries')}`}>
                                <span className="bars-tip" aria-hidden="true">
                                    <b>Drop {d.id}</b>
                                    <span>{d.terms.event.name}</span>
                                    <span>
                                        {sold} of {d.terms.supply} sold, {plural(d.stats.entries ?? 0, 'entry', 'entries')}
                                    </span>
                                </span>
                                <span className="bars-stack" style={{ height }}>
                                    {Array.from({ length: n }, (_, i) => (
                                        <i key={i} className={i < soldTicks ? 'seg-sold' : 'seg-left'} />
                                    ))}
                                </span>
                                <span className="bars-label">
                                    {d.seller === 'last call' ? 'L' : 'D'}
                                    {d.id}
                                </span>
                            </Link>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

/** The share of all listed seats sold, as a half gauge. */
function LiveNow({ totals: t, drops, health }: { totals: ReturnType<typeof totals>; drops: FeedDrop[]; health?: ServiceHealth[] }) {
    const share = t.seats ? t.sold / t.seats : 0;
    const R = 80;
    const C = Math.PI * R;
    const open = drops.filter((d) => Date.now() < Date.parse(d.terms.entry.closes) && d.chain.status !== 'Cancelled').length;
    const up = health?.filter((h) => h.ok).length;
    return (
        <div className="ov-live">
            <div>
                <span className="panel-title">Seats sold</span>
                <div className="gauge">
                    <svg viewBox="0 0 200 118" aria-hidden="true">
                        <path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="var(--line-2)" strokeWidth="16" strokeLinecap="round" />
                        <path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="var(--ink)" strokeWidth="16" strokeLinecap="round" strokeDasharray={`${C * share} ${C}`} />
                        {Array.from({ length: 21 }, (_, i) => {
                            const a = Math.PI - (i / 20) * Math.PI;
                            const x1 = 100 + Math.cos(a) * 94;
                            const y1 = 100 - Math.sin(a) * 94;
                            const x2 = 100 + Math.cos(a) * (i % 5 === 0 ? 100 : 98);
                            const y2 = 100 - Math.sin(a) * (i % 5 === 0 ? 100 : 98);
                            return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--faint)" strokeWidth="1" />;
                        })}
                    </svg>
                    <div className="gauge-text">
                        <span className="value">{Math.round(share * 100)}%</span>
                        <span className="label">
                            {t.sold} of {t.seats} seats
                        </span>
                    </div>
                </div>
                <div className="gauge-scale" aria-hidden="true">
                    <span>0</span>
                    <span>{t.seats}</span>
                </div>
            </div>
            <div className="live-list">
                <div>
                    <span>
                        <i /> Registered agents
                    </span>
                    <b>{config.agents.length}</b>
                </div>
                <div>
                    <span>
                        <i className="mid" /> Entry windows open
                    </span>
                    <b>{open}</b>
                </div>
                <div>
                    <span>
                        <i className="low" /> Services up
                    </span>
                    <b>{health ? `${up}/${health.length}` : '-'}</b>
                </div>
            </div>
        </div>
    );
}

export function AgentsPanel() {
    const [kind, setKind] = useState<'all' | 'seller' | 'fan'>('all');
    const [verdicts, setVerdicts] = useState<Record<string, BadgeVerdict | 'error'>>({});
    useEffect(() => {
        for (const a of config.agents) {
            registry.checkBadge(a.badge).then(
                (v) => setVerdicts((s) => ({ ...s, [a.badge]: v })),
                () => setVerdicts((s) => ({ ...s, [a.badge]: 'error' })),
            );
        }
    }, []);
    const rows = config.agents.filter((a) => kind === 'all' || a.kind === kind);
    return (
        <section className="ov-panel">
            <div className="panel-head">
                <span className="panel-title">
                    Agents <span className="side-count" style={{ marginLeft: 6 }}>{config.agents.length}</span>
                </span>
                <div className="seg" role="group" aria-label="Agent kind">
                    {(['all', 'seller', 'fan'] as const).map((k) => (
                        <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
                            {k === 'all' ? 'All' : k === 'seller' ? 'Sellers' : 'Fans'}
                        </button>
                    ))}
                </div>
            </div>
            <div className="table-wrap">
                <table className="data">
                    <thead>
                        <tr>
                            <th>Agent</th>
                            <th>Status</th>
                            <th>Badge checks</th>
                            <th className="num">Card</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((a) => {
                            const v = verdicts[a.badge];
                            const { passed: ok, total } = v && v !== 'error' ? badgeChecks(v) : { passed: 0, total: 0 };
                            const status = v && v !== 'error' ? v.on_chain?.status ?? 'Unknown' : undefined;
                            return (
                                <tr key={a.token}>
                                    <td>
                                        <span className="agent-cell">
                                            <span className="agent-ico">
                                                <Icon name={a.kind === 'seller' ? 'ticket' : 'bot'} />
                                            </span>
                                            <span>
                                                <b>{a.name}</b>
                                                <span>
                                                    {a.kind === 'seller' ? 'Seller' : 'Fan agent'} - {a.token}
                                                </span>
                                            </span>
                                        </span>
                                    </td>
                                    <td>
                                        {v === undefined ? (
                                            <span className="status-dot">
                                                <i /> checking
                                            </span>
                                        ) : v === 'error' ? (
                                            <span className="status-dot bad">
                                                <i /> unreachable
                                            </span>
                                        ) : (
                                            <span className={`status-dot ${status === 'Active' ? 'ok' : 'warn'}`}>
                                                <i /> {status}
                                            </span>
                                        )}
                                    </td>
                                    <td>
                                        {v && v !== 'error' ? (
                                            <span className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
                                                <span className="spark" aria-hidden="true">
                                                    {Array.from({ length: total }, (_, i) => (
                                                        <i key={i} className={i < ok ? 'on' : ''} style={{ height: 8 + ((i * 7) % 12) }} />
                                                    ))}
                                                </span>
                                                <span className="mono tiny">
                                                    {ok}/{total}
                                                </span>
                                            </span>
                                        ) : (
                                            <span className="muted">-</span>
                                        )}
                                    </td>
                                    <td className="num">
                                        {a.card ? (
                                            <a href={`${config.site}/${a.card}`} target="_blank" rel="noopener noreferrer" className="mono tiny" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                                                card <Icon name="external" className="ext" />
                                            </a>
                                        ) : (
                                            '-'
                                        )}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </section>
    );
}

type Item = { key: string; kicker: string; icon: IconName; title: string; body: string; to?: string; action?: string };

function Attention({ drops, health }: { drops: FeedDrop[]; health?: ServiceHealth[] }) {
    const items = useMemo(() => {
        const out: Item[] = [];
        const now = Date.now();
        for (const d of drops) {
            if ((d.stats.refundsDue ?? 0) > 0)
                out.push({
                    key: `refund-${d.id}`,
                    kicker: `Refunds - drop ${d.id}`,
                    icon: 'coins',
                    title: `${d.stats.refundsDue} refund${d.stats.refundsDue === 1 ? '' : 's'} due`,
                    body: `${d.terms.event.name}: the organiser owes these on chain.`,
                    to: `/reconcile/${d.id}`,
                    action: 'Reconcile',
                });
            const opens = Date.parse(d.terms.entry.opens);
            const closes = Date.parse(d.terms.entry.closes);
            if (d.chain.status === 'Cancelled') continue;
            if (now < closes && now >= opens)
                out.push({ key: `open-${d.id}`, kicker: `Entry open - drop ${d.id}`, icon: 'dice', title: `Closes ${relativeTime(closes, now)}`, body: `${d.terms.event.name}, ${d.terms.supply} seats.`, to: `/drops/${d.id}`, action: 'Open drop' });
            else if (now < opens)
                out.push({ key: `soon-${d.id}`, kicker: `Upcoming - drop ${d.id}`, icon: 'dice', title: `Entry opens ${relativeTime(opens, now)}`, body: `${d.terms.event.name}, ${formatDateTime(d.terms.entry.opens)}.`, to: `/drops/${d.id}`, action: 'Open drop' });
            else if (d.chain.status !== 'Drawn')
                out.push({ key: `draw-${d.id}`, kicker: `Draw pending - drop ${d.id}`, icon: 'dice', title: 'Waiting for the draw', body: 'Entry closed; the draw service reveals after the first finalized block.', to: `/drops/${d.id}`, action: 'Open drop' });
        }
        for (const h of health ?? [])
            if (!h.ok) out.push({ key: `svc-${h.name}`, kicker: 'Service', icon: 'alert', title: `${h.name} is not answering`, body: 'Pages that need it show a clear error until it is back.', to: '/status', action: 'Status' });
        return out;
    }, [drops, health]);
    return (
        <section className="ov-panel">
            <div className="panel-head">
                <span className="panel-title">
                    Needs attention <span className="side-count" style={{ marginLeft: 6 }}>{items.length}</span>
                </span>
            </div>
            <div className="attention">
                {items.length === 0 ? (
                    <div className="att-item">
                        <span className="att-kicker">
                            <Icon name="check" /> All clear
                        </span>
                        <h3>Nothing needs attention</h3>
                        <p>Every listed drop is drawn, every refund is paid and {health ? 'every service answers' : 'the services are being checked'}.</p>
                    </div>
                ) : (
                    items.slice(0, 5).map((i) => (
                        <div key={i.key} className="att-item">
                            <span className="att-kicker">
                                <Icon name={i.icon} /> {i.kicker}
                            </span>
                            <h3>{i.title}</h3>
                            <p>{i.body}</p>
                            {i.to && (
                                <div className="row">
                                    <Link className="btn btn-secondary btn-sm" to={i.to}>
                                        {i.action}
                                    </Link>
                                </div>
                            )}
                        </div>
                    ))
                )}
            </div>
        </section>
    );
}
