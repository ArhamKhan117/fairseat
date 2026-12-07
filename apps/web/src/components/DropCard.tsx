import { Link } from 'react-router-dom';
import type { DropListing } from '../lib/api';
import { formatAmount, formatDateTime } from '../lib/format';
import { dropPhase, normaliseDrop, normaliseStats } from '../lib/normalise';
import { Pill } from './ui';

export function DropCard({ listing, footer }: { listing: DropListing; footer?: React.ReactNode }) {
    const t = listing.terms;
    const chain = normaliseDrop(listing.chain);
    const stats = normaliseStats(listing.stats);
    const phase = dropPhase(chain, t.entry.opens, t.entry.closes);
    return (
        <div className="card drop-card">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                    <Link to={`/drops/${listing.dropId}`} className="title" style={{ color: 'var(--ink)', textDecoration: 'none' }}>
                        {t.event.name}
                    </Link>
                    <span className="meta">
                        {t.event.venue} - {formatDateTime(t.event.starts)}
                    </span>
                </div>
                <Pill tone={phase.tone}>{phase.label}</Pill>
            </div>
            <div className="figures">
                <span>
                    Tier <b>{t.tier}</b>
                </span>
                <span>
                    <b>
                        {formatAmount(t.price.amount, t.price.decimals)} {t.price.token}
                    </b>
                </span>
                <span>
                    <b>{t.supply.toLocaleString('en-GB')}</b> seats
                </span>
                <span>
                    at most <b>{t.capPerFan}</b> per identity document
                </span>
            </div>
            <div className="figures">
                <span>
                    Entries <b>{stats.entries ?? '-'}</b>
                </span>
                <span>
                    Sold <b>{stats.sold ?? '-'}</b>
                </span>
                <span className="muted">
                    Entry {formatDateTime(t.entry.opens)} to {formatDateTime(t.entry.closes)}
                </span>
            </div>
            <div className="row">
                <Link className="btn btn-secondary btn-sm" to={`/drops/${listing.dropId}`}>
                    Drop page and draw
                </Link>
                <Link className="btn btn-ghost btn-sm" to={`/door/${listing.dropId}`}>
                    Door check
                </Link>
                {footer}
                <span className="spacer" />
                <span className="tiny muted">Drop {listing.dropId}</span>
            </div>
        </div>
    );
}
