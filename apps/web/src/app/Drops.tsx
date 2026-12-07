// Every drop both sellers list, newest first, with its status and seats sold. Each row opens the public drop page,
// where the draw can be recomputed in the browser.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { Empty, ErrorNotice, Loading, Pill } from '../components/ui';
import type { FeedDrop } from '../lib/feed';
import { formatAmount, formatDateTime, plural } from '../lib/format';
import { dropPhase } from '../lib/normalise';
import { useTitle } from '../lib/useTitle';
import { useFeed } from './AppShell';

export function DropRow({ d, to }: { d: FeedDrop; to?: string }) {
    const phase = dropPhase(d.chain, d.terms.entry.opens, d.terms.entry.closes);
    const sold = d.stats.sold ?? 0;
    return (
        <Link className="drop-row" to={to ?? `/drops/${d.id}`}>
            <span className="id">
                {d.seller === 'last call' ? 'LAST ' : 'DROP '}
                {d.id}
            </span>
            <span className="name">
                <b>{d.terms.event.name}</b>
                <span>
                    {d.terms.event.venue} - {formatDateTime(d.terms.event.starts)}
                    <span className="show-md"> - {phase.label.toLowerCase()}, {sold}/{d.terms.supply} sold</span>
                </span>
            </span>
            <span className="hide-md">
                <Pill tone={phase.tone}>{phase.label}</Pill>
            </span>
            <span className="meter hide-md" aria-label={`${sold} of ${d.terms.supply} seats sold`}>
                <span>
                    {sold}/{d.terms.supply} sold - {plural(d.stats.entries ?? 0, 'entry', 'entries')}
                </span>
                <span className="meter-bar">
                    <span style={{ width: `${(sold / Math.max(1, d.terms.supply)) * 100}%` }} />
                </span>
            </span>
            <span className="mono tiny" style={{ textAlign: 'right' }}>
                {formatAmount(d.terms.price.amount, d.terms.price.decimals)} {d.terms.price.token}
            </span>
            <Icon name="chevron" className="chev" />
        </Link>
    );
}

export function DropsPage() {
    useTitle('Drops');
    const feed = useFeed();
    const [seller, setSeller] = useState<'all' | 'box office' | 'last call'>('all');
    const drops = (feed.data?.drops ?? []).filter((d) => seller === 'all' || d.seller === seller);
    return (
        <div className="wrap">
            <div className="page-head">
                <p className="lead" style={{ maxWidth: 720 }}>
                    Every drop the box office and the last-call seller list. Open one to see its terms, its on-chain state and the draw, and to recompute the draw in
                    your browser.
                </p>
            </div>
            <section className="ov-panel">
                <div className="panel-head">
                    <span className="panel-title">
                        Drops <span className="side-count" style={{ marginLeft: 6 }}>{drops.length}</span>
                    </span>
                    <div className="row">
                        <div className="seg" role="group" aria-label="Seller">
                            {(['all', 'box office', 'last call'] as const).map((s) => (
                                <button key={s} type="button" aria-pressed={seller === s} onClick={() => setSeller(s)}>
                                    {s === 'all' ? 'All' : s === 'box office' ? 'Box office' : 'Last call'}
                                </button>
                            ))}
                        </div>
                        <button type="button" className="icon-square" aria-label="Refresh" onClick={feed.reload}>
                            <Icon name={feed.status === 'loading' ? 'spinner' : 'refresh'} />
                        </button>
                    </div>
                </div>
                {feed.status === 'loading' && !feed.data && (
                    <div style={{ padding: '0 18px' }}>
                        <Loading label="Reading the drops from both sellers..." />
                    </div>
                )}
                {feed.data?.failed.map((f) => (
                    <div key={f.seller} style={{ padding: 14 }}>
                        <ErrorNotice error={f.error} title={`The ${f.seller === 'last call' ? 'last-call seller' : f.seller} could not be read`} />
                    </div>
                ))}
                {feed.data && feed.data.failed.length < 2 && drops.length === 0 && (
                    <Empty title="No drops listed yet" icon="ticket">
                        <p>
                            An organiser creates a drop on chain from <Link to="/organiser">the organiser console</Link>, and the box office lists it here.
                        </p>
                    </Empty>
                )}
                <div className="drop-rows">
                    {[...drops].reverse().map((d) => (
                        <DropRow key={`${d.seller}-${d.id}`} d={d} />
                    ))}
                </div>
            </section>
        </div>
    );
}

/** The door check starts from a drop; this lists the drops so door staff can pick theirs. */
export function DoorIndexPage() {
    useTitle('Door check');
    const feed = useFeed();
    const drops = (feed.data?.drops ?? []).filter((d) => d.chain.status === 'Drawn');
    return (
        <div className="wrap narrow">
            <div className="page-head">
                <p className="lead">
                    Pick the drop at your door. The screen shows a fresh challenge as a QR code; the fan's agent answers with a proof of the ticket, and the screen shows
                    the verdict without ever learning the fan's name.
                </p>
            </div>
            <section className="ov-panel">
                <div className="panel-head">
                    <span className="panel-title">Drawn drops</span>
                </div>
                {feed.status === 'loading' && !feed.data && (
                    <div style={{ padding: '0 18px' }}>
                        <Loading />
                    </div>
                )}
                {feed.data && drops.length === 0 && <Empty title="No drawn drops yet" icon="door" />}
                <div className="drop-rows">
                    {[...drops].reverse().map((d) => (
                        <DropRow key={`${d.seller}-${d.id}`} d={d} to={`/door/${d.id}`} />
                    ))}
                </div>
            </section>
        </div>
    );
}
