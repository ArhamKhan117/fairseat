// The landing hero: a dark trading-floor frame with the scholar figure on the right and Fairseat's own live
// panels over it. Every number in the panels comes from the sellers' public drop feed and the service health.
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import figure from '../assets/img/figure-660.webp';
import { Logo } from '../components/Logo';
import { config } from '../lib/config';
import { latestDrawn, totals, type FeedDrop, type Seller, type ServiceHealth } from '../lib/feed';
import { monotonePath, toPoints } from './charts';

export const NAV = [
    { href: '#how', label: 'How it works' },
    { href: '#fans', label: 'Fans' },
    { href: '#verify', label: 'Verify' },
    { href: '#agents', label: 'Agents' },
    { href: `${config.repo}#readme`, label: 'Docs', external: true },
];

export function SiteHeader() {
    const [open, setOpen] = useState(false);
    return (
        <header className="l-header">
            <Logo className="l-logo" size={28} />
            <nav className={`l-nav${open ? ' open' : ''}`} aria-label="Main">
                {NAV.map((n) =>
                    n.external ? (
                        <a key={n.label} href={n.href} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)}>
                            {n.label}
                        </a>
                    ) : (
                        <a key={n.label} href={n.href} onClick={() => setOpen(false)}>
                            {n.label}
                        </a>
                    ),
                )}
                <Link className="l-nav-cta" to="/dashboard">
                    Open dashboard
                </Link>
            </nav>
            <Link className="l-btn l-btn-frame l-header-cta" to="/dashboard">
                Open dashboard
            </Link>
            <button type="button" className="l-menu" aria-expanded={open} aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen((o) => !o)}>
                <span />
                <span />
            </button>
        </header>
    );
}

function useUtcClock() {
    const [now, setNow] = useState(() => new Date());
    useEffect(() => {
        const t = setInterval(() => setNow(new Date()), 1000);
        return () => clearInterval(t);
    }, []);
    return now.toISOString().slice(11, 19);
}

export function Hero({ drops, health, loading, failed }: { drops: FeedDrop[]; health: ServiceHealth[] | undefined; loading: boolean; failed: Seller[] }) {
    const t = totals(drops);
    const clock = useUtcClock();
    const up = health?.filter((h) => h.ok).length;
    return (
        <section className="l-hero" aria-labelledby="hero-title">
            <div className="l-hero-grid" aria-hidden="true">
                <i className="v v1" />
                <i className="v v2" />
                <i className="v v3" />
                <i className="v v4" />
                <i className="h h1" />
                <i className="h h2" />
                <i className="h h3" />
                <i className="hatch hatch-a" />
                <i className="hatch hatch-b" />
            </div>
            <SiteHeader />

            <div className="l-hero-figure">
                <img src={figure} alt="" width={660} height={730} fetchPriority="high" decoding="async" />
                <SeatsPanel drops={drops} />
                <SeedPanel drop={latestDrawn(drops)} />
                <DropTable drops={drops} totals={t} loading={loading} failed={failed} />
            </div>
            <DropTable drops={drops} totals={t} loading={loading} failed={failed} className="l-panel-table-m" />

            <div className="l-hero-copy">
                <p className="l-feed mono">
                    {loading ? (
                        '// FAIRSEAT_FEED CONNECTING ...'
                    ) : failed.length === 2 ? (
                        '// FAIRSEAT_FEED UNREACHABLE - [TESTNET]'
                    ) : (
                        <>
                            {`// FAIRSEAT_FEED ${failed.length ? 'PARTIAL' : 'ACTIVE'} - DROPS: `}
                            {t.drops} - SEATS SOLD: {t.sold}/{t.seats} - [TESTNET]
                        </>
                    )}
                </p>
                <h1 id="hero-title" className="l-hero-title">
                    <span>Seats for Fans,</span>
                    <span>
                        Not <span className="l-bracket">[</span>Scalpers<span className="l-bracket">]</span>
                    </span>
                </h1>
                <p className="l-hero-lead">
                    Fair ticket drops for fans and the AI agents that buy for them. One allowance per identity document per organiser, a draw anyone can recompute, and
                    stablecoin payment straight to the organiser.
                </p>
                <div className="l-hero-actions">
                    <Link className="l-btn l-btn-frame" to="/dashboard">
                        Open dashboard
                    </Link>
                    <a className="l-btn l-btn-solid" href="#how">
                        How it works
                        <svg viewBox="0 0 22 12" width="22" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <path d="M1 1l5 5-5 5M8 1l5 5-5 5M15 1l5 5-5 5" />
                        </svg>
                    </a>
                </div>
            </div>

            <div className="l-statusbar mono" role="status">
                <span>
                    <i className={`l-dot${health && up === health.length ? ' ok' : health ? ' warn' : ''}`} />
                    {!health ? 'CHECKING SERVICES' : up === health.length ? 'ALL SERVICES NOMINAL' : `${up} OF ${health.length} SERVICES UP`}
                </span>
                <span className="l-hide-sm">CONTRACT &lt;{config.dropsContract?.index.toString() ?? '13274'},0&gt;</span>
                <span className="l-hide-sm">FAIRSEAT v1.0 - CONCORDIUM TESTNET</span>
                <span>UTC {clock}</span>
            </div>
        </section>
    );
}

function PanelHead({ title, href }: { title: string; href?: string }) {
    return (
        <div className="l-panel-head mono">
            <span>{title}</span>
            {href && (
                <Link to={href} aria-label={`Open ${title.replace('//', '')}`}>
                    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                        <path d="M3 9l6-6M4 3h5v5" />
                    </svg>
                </Link>
            )}
        </div>
    );
}

/** Share of seats sold per drop, as a line across the listed drops. */
function SeatsPanel({ drops }: { drops: FeedDrop[] }) {
    const gid = useId().replace(/:/g, '');
    const W = 240;
    const H = 92;
    const pad = { l: 22, r: 6, t: 8, b: 14 };
    const values = drops.map((d) => ((d.stats.sold ?? 0) / Math.max(1, d.terms.supply)) * 100);
    const pts = toPoints(values.length > 1 ? values : [0, 0], W, H, pad, 0, 100);
    const line = monotonePath(pts);
    const area = `${line}L${pts.at(-1)!.x} ${H - pad.b}L${pts[0]!.x} ${H - pad.b}Z`;
    return (
        <div className="l-panel l-panel-top">
            <PanelHead title="//SEATS_SOLD" href="/drops" />
            <svg className="l-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Seats sold per drop: ${drops.map((d, i) => `drop ${d.id} ${Math.round(values[i]!)}%`).join(', ') || 'no drops yet'}`}>
                <defs>
                    <linearGradient id={`g${gid}`} x1="0" x2="0" y1="0" y2="1">
                        <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
                        <stop offset="1" stopColor="#fff" stopOpacity="0" />
                    </linearGradient>
                </defs>
                {[0, 50, 100].map((v) => {
                    const y = pad.t + (1 - v / 100) * (H - pad.t - pad.b);
                    return (
                        <g key={v}>
                            <path d={`M${pad.l} ${y}H${W - pad.r}`} stroke="#fff" strokeOpacity="0.07" />
                            <text x="0" y={y + 3}>
                                {v}%
                            </text>
                        </g>
                    );
                })}
                {drops.length > 1 && (
                    <>
                        <path d={area} fill={`url(#g${gid})`} />
                        <path d={line} fill="none" stroke="#f1f1f1" strokeWidth="1.4" />
                        {pts.map((p, i) => (
                            <circle key={i} cx={p.x} cy={p.y} r="1.8" fill="#0a0a0a" stroke="#f1f1f1" strokeWidth="1" />
                        ))}
                    </>
                )}
                {drops.map((d, i) => (
                    <text key={d.id} x={pts[i]?.x ?? 0} y={H - 2} textAnchor="middle">
                        {d.id}
                    </text>
                ))}
            </svg>
            <div className="l-panel-foot mono">
                <span>Asset: EUDemo - test stablecoin</span>
                <span>Network: Concordium testnet</span>
            </div>
        </div>
    );
}

/** The latest revealed draw seed, drawn as a waveform of its 64 hex digits. */
function SeedPanel({ drop }: { drop: FeedDrop | undefined }) {
    const seed = drop?.chain.seed ?? '';
    const W = 240;
    const H = 72;
    const pad = { l: 4, r: 4, t: 6, b: 6 };
    const values = seed ? [...seed].map((c) => parseInt(c, 16)) : [];
    const pts = values.length ? toPoints(values, W, H, pad, 0, 15) : [];
    return (
        <div className="l-panel l-panel-left">
            <PanelHead title={drop ? `//DRAW_SEED D${drop.id}` : '//DRAW_SEED'} href={drop ? `/drops/${drop.id}` : '/drops'} />
            <svg className="l-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={seed ? `Draw seed of drop ${drop!.id}: ${seed}` : 'No draw revealed yet'}>
                {pts.length > 0 && (
                    <>
                        <path d={monotonePath(pts)} fill="none" stroke="#e8e8e8" strokeWidth="1.1" />
                        <path d={`${monotonePath(pts)}L${W - pad.r} ${H}L${pad.l} ${H}Z`} fill="#fff" fillOpacity="0.06" />
                    </>
                )}
            </svg>
            <div className="l-panel-foot mono">
                <span>{seed ? `Seed: ${seed.slice(0, 10)}...${seed.slice(-6)}` : 'Seed: revealed after entry closes'}</span>
                <span>Draw: sha256(secret | block | entries)</span>
            </div>
        </div>
    );
}

function TickBar({ share }: { share: number }) {
    return (
        <span className="l-ticks" aria-hidden="true">
            <span style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%` }} />
        </span>
    );
}

function statusOf(d: FeedDrop): { label: string; tone: 'up' | 'down' | 'flat' } {
    const s = d.chain.status;
    if (s === 'Cancelled') return { label: 'CANCELLED', tone: 'down' };
    if (s === 'Drawn') return { label: 'DRAWN', tone: 'up' };
    const now = Date.now();
    if (now < Date.parse(d.terms.entry.opens)) return { label: 'SOON', tone: 'flat' };
    if (now < Date.parse(d.terms.entry.closes)) return { label: 'OPEN', tone: 'up' };
    return { label: 'DRAWING', tone: 'flat' };
}

/** Recent drops at both sellers, then the totals, in the shape of a ticker board. Nothing is claimed while the feed
 *  is loading or a seller cannot be read. */
function DropTable({
    drops,
    totals: t,
    loading,
    failed,
    className = '',
}: {
    drops: FeedDrop[];
    totals: ReturnType<typeof totals>;
    loading: boolean;
    failed: Seller[];
    className?: string;
}) {
    const box = drops.filter((d) => d.seller === 'box office').slice(-3).reverse();
    const lc = drops.filter((d) => d.seller === 'last call').slice(-2).reverse();
    const Row = ({ d, prefix }: { d: FeedDrop; prefix: string }) => {
        const st = statusOf(d);
        return (
            <Link className="l-trow" to={`/drops/${d.id}`}>
                <span className="l-tsym">
                    {prefix}
                    {d.id}
                </span>
                <TickBar share={(d.stats.sold ?? 0) / Math.max(1, d.terms.supply)} />
                <span className="l-tval">
                    {d.stats.sold ?? 0}/{d.terms.supply}
                </span>
                <span className={`l-tchg ${st.tone}`}>
                    <i aria-hidden="true" />
                    {st.label}
                </span>
            </Link>
        );
    };
    const Pending = ({ label, value }: { label: string; value: string }) => (
        <div className="l-trow static pending">
            <span className="l-tsym">{label}</span>
            <TickBar share={0} />
            <span className="l-tval">-</span>
            <span className="l-tchg flat">
                <i aria-hidden="true" />
                {value}
            </span>
        </div>
    );
    if (loading || failed.length === 2)
        return (
            <div className={`l-panel l-panel-table mono${className ? ` ${className}` : ''}`} aria-busy={loading}>
                <div className="l-tgroup">
                    <Pending label="BOX" value={loading ? 'LOADING' : 'NO FEED'} />
                    <Pending label="LAST" value={loading ? 'LOADING' : 'NO FEED'} />
                </div>
                <div className="l-tgroup">
                    <Pending label="SOLD" value="-" />
                    <Pending label="REFUND" value="-" />
                </div>
            </div>
        );
    return (
        <div className={`l-panel l-panel-table mono${className ? ` ${className}` : ''}`}>
            <div className="l-tgroup">
                {failed.includes('box office') ? (
                    <Pending label="BOX" value="NO FEED" />
                ) : box.length ? (
                    box.map((d) => <Row key={d.id} d={d} prefix="DROP " />)
                ) : (
                    <span className="l-tempty">No drops listed yet</span>
                )}
            </div>
            {(lc.length > 0 || failed.includes('last call')) && (
                <div className="l-tgroup">
                    {failed.includes('last call') ? <Pending label="LAST" value="NO FEED" /> : lc.map((d) => <Row key={d.id} d={d} prefix="LAST " />)}
                </div>
            )}
            <div className="l-tgroup">
                <div className="l-trow static">
                    <span className="l-tsym">SOLD</span>
                    <TickBar share={t.sold / Math.max(1, t.seats)} />
                    <span className="l-tval">
                        {t.sold}/{t.seats}
                    </span>
                    <span className="l-tchg flat">
                        <i aria-hidden="true" />
                        {failed.length ? 'PARTIAL' : 'SEATS'}
                    </span>
                </div>
                <div className="l-trow static">
                    <span className="l-tsym">REFUND</span>
                    <TickBar share={t.refundsRecorded / Math.max(1, t.refundsRecorded + t.refundsDue)} />
                    <span className="l-tval">{t.refundsRecorded}</span>
                    <span className={`l-tchg ${t.refundsDue ? 'down' : t.refundsRecorded ? 'up' : 'flat'}`}>
                        <i aria-hidden="true" />
                        {t.refundsDue ? `${t.refundsDue} DUE` : t.refundsRecorded ? 'ALL PAID' : 'NONE'}
                    </span>
                </div>
            </div>
        </div>
    );
}
