// The public reconcile check (mirrors scripts/reconcile.ts), run in the browser from chain data only:
// the drops contract's views and the payment transactions, read from a testnet node.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { ContractLink, Empty, ErrorNotice, Hash, Loading, Pill } from '../components/ui';
import { boxOffice } from '../lib/api';
import { config, type ContractIndex } from '../lib/config';
import { explorer } from '../lib/explorer';
import { formatAmount, plural } from '../lib/format';
import { reconcile, type DropSummary, type ReconRow } from '../lib/reconcile';
import { useAsync } from '../lib/useAsync';
import { useTitle } from '../lib/useTitle';

type Run = { status: 'idle' | 'running' | 'done' | 'error'; rows: ReconRow[]; scanned: number; summaries: DropSummary[]; error?: unknown };

export function ReconcilePage() {
    const { dropId } = useParams();
    useTitle(dropId ? `Reconcile drop ${dropId}` : 'Reconcile');
    // The contract index: VITE_DROPS_CONTRACT, else the one the box office reports. Everything else comes from the chain.
    const health = useAsync(() => (config.dropsContract ? Promise.resolve(undefined) : boxOffice.health()), []);
    const contract: ContractIndex | undefined = config.dropsContract ?? (health.data?.contract ? { index: BigInt(health.data.contract), subindex: 0n } : undefined);
    const contractKey = contract ? `${contract.index},${contract.subindex}` : '';
    const [run, setRun] = useState<Run>({ status: 'idle', rows: [], scanned: 0, summaries: [] });
    const generation = useRef(0);
    const contractRef = useRef(contract);
    contractRef.current = contract;

    const start = useCallback(async () => {
        const contract = contractRef.current;
        if (!contract) return;
        const gen = ++generation.current;
        setRun({ status: 'running', rows: [], scanned: 0, summaries: [] });
        try {
            const out = await reconcile(contract, dropId, (p) => {
                if (gen === generation.current) setRun((r) => ({ ...r, rows: p.rows, scanned: p.scanned }));
            });
            if (gen === generation.current) setRun({ status: 'done', rows: out.rows, scanned: out.scanned, summaries: out.summaries });
        } catch (error) {
            if (gen === generation.current) setRun((r) => ({ ...r, status: 'error', error }));
        }
        // The contract is identified by contractKey; the ref always holds the current one.
    }, [contractKey, dropId]);

    useEffect(() => {
        void start();
    }, [start]);

    const failures = run.rows.filter((r) => r.result === 'fail').length + run.summaries.filter((s) => s.tickets !== s.ticketsIssued).length;
    const purchases = run.rows.filter((r) => r.state === 'Confirmed').length;

    return (
        <div className="wrap">
            <div className="page-head">
                <div className="row">
                    <span className="eyebrow">Public reconcile{dropId !== undefined ? ` - drop ${dropId}` : ''}</span>
                    <span className="spacer" />
                    {dropId !== undefined && (
                        <Link to="/reconcile" className="small">
                            All drops
                        </Link>
                    )}
                </div>
                <h1>Every ticket is backed by one payment</h1>
                <p className="lead">
                    Each confirmed purchase must match a finalized transfer of exactly the reserved amount, in the drop's token, to the drop's organiser. No payment may back
                    two purchases, and per drop the tickets issued must equal the tickets those payments back.
                </p>
                <p className="muted small">
                    Your browser reads all of this from Concordium testnet: the drops contract's views{' '}
                    {contract ? (
                        <>
                            (<ContractLink index={contract.index} subindex={contract.subindex} />)
                        </>
                    ) : null}{' '}
                    and the payment transactions. No Fairseat service is trusted for the result.
                </p>
            </div>

            {!contract && health.status !== 'loading' && (
                <ErrorNotice
                    error={health.error ?? new Error('Set VITE_DROPS_CONTRACT to the drops contract index.')}
                    title="The drops contract is not known"
                    action={<span className="small">Set VITE_DROPS_CONTRACT, or start the box office, which reports the contract it uses.</span>}
                />
            )}
            {!contract && health.status === 'loading' && <Loading label="Finding the drops contract..." />}

            {contract && (
                <>
                    <div className="row" style={{ marginBottom: 16 }}>
                        <button type="button" className="btn btn-primary" disabled={run.status === 'running'} onClick={() => void start()}>
                            <Icon name={run.status === 'running' ? 'spinner' : 'refresh'} />
                            {run.status === 'running' ? 'Checking...' : 'Run the check again'}
                        </button>
                        <span className="small muted">
                            {run.status === 'running'
                                ? `Read ${plural(run.scanned, 'reservation')} so far, checking each payment on a testnet node...`
                                : run.status === 'done'
                                  ? `Read ${plural(run.scanned, 'reservation')}; ${plural(purchases, 'confirmed purchase')}${dropId !== undefined ? ` in drop ${dropId}` : ''}.`
                                  : ''}
                        </span>
                    </div>

                    {run.status === 'error' && <ErrorNotice error={run.error} title="The check could not finish" />}

                    {run.status === 'done' && (
                        <div className={`verdict ${failures === 0 ? 'ok' : 'bad'}`} style={{ marginBottom: 20 }}>
                            <Icon name={failures === 0 ? 'check' : 'x'} />
                            {failures === 0
                                ? purchases === 0
                                    ? 'Nothing to reconcile yet: there are no confirmed purchases.'
                                    : 'Reconciled: every issued ticket is backed by exactly one matching payment.'
                                : `${plural(failures, 'problem')} found.`}
                        </div>
                    )}

                    {run.summaries.length > 0 && (
                        <section>
                            <div className="section-head">
                                <h2>Per drop</h2>
                            </div>
                            <div className="grid-2">
                                {run.summaries.map((s) => (
                                    <DropSummaryCard key={s.dropId} s={s} />
                                ))}
                            </div>
                        </section>
                    )}

                    <section className="section">
                        <div className="section-head">
                            <h2>Reservations</h2>
                            <span className="small muted">Open and expired reservations are listed but are not purchases.</span>
                        </div>
                        {run.rows.length === 0 && run.status === 'running' && <Loading label="Reading reservations from the drops contract..." />}
                        {run.rows.length === 0 && run.status === 'done' && (
                            <div className="card">
                                <Empty title="No reservations yet" icon="coins">
                                    <p>Reservations appear here once allocated fans' agents reserve their seats.</p>
                                </Empty>
                            </div>
                        )}
                        {run.rows.length > 0 && <ReservationTable rows={run.rows} summaries={run.summaries} />}
                    </section>
                </>
            )}
        </div>
    );
}

function DropSummaryCard({ s }: { s: DropSummary }) {
    return (
        <div className="card stack">
            <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3>
                    <Link to={`/drops/${s.dropId}`}>Drop {s.dropId}</Link>
                </h3>
                {s.ok ? (
                    <Pill tone="ok" icon="check">
                        Reconciled
                    </Pill>
                ) : (
                    <Pill tone="bad" icon="x">
                        Problem
                    </Pill>
                )}
            </div>
            <div className="stats">
                <div className="stat">
                    <span className="value">{s.purchases}</span>
                    <span className="label">Purchases</span>
                </div>
                <div className="stat">
                    <span className="value">
                        {s.tickets} / {s.ticketsIssued}
                    </span>
                    <span className="label">Tickets backed / issued</span>
                </div>
                <div className="stat">
                    <span className="value">{formatAmount(s.amount, s.decimals)}</span>
                    <span className="label">{s.tokenId} received</span>
                </div>
                <div className="stat">
                    <span className="value">{s.ticketsReturned}</span>
                    <span className="label">Returned</span>
                </div>
                <div className="stat">
                    <span className="value">{s.refundsDue}</span>
                    <span className="label">Refunds due</span>
                </div>
                <div className="stat">
                    <span className="value">{s.refundsRecorded}</span>
                    <span className="label">Refunds recorded</span>
                </div>
                <div className="stat">
                    <span className="value">{s.latePayments}</span>
                    <span className="label">Late payments</span>
                </div>
                <div className="stat">
                    <span className="value">{s.lateRefundsRecorded}</span>
                    <span className="label">Late payments refunded</span>
                </div>
            </div>
            <p className="small muted">
                Paid to the organiser <Hash value={s.organiser} href={explorer.account(s.organiser)} head={6} tail={4} />
            </p>
            {s.problem && <p className="small" style={{ color: 'var(--bad)', fontWeight: 600 }}>{s.problem}</p>}
        </div>
    );
}

function ReservationTable({ rows, summaries }: { rows: ReconRow[]; summaries: DropSummary[] }) {
    const decimalsOf = (dropId: string) => summaries.find((s) => s.dropId === dropId)?.decimals ?? 6;
    const tokenOf = (dropId: string) => summaries.find((s) => s.dropId === dropId)?.tokenId ?? '';
    return (
        <div className="table-wrap">
            <table className="data">
                <thead>
                    <tr>
                        <th className="num">Reservation</th>
                        <th>Drop</th>
                        <th>State</th>
                        <th className="num">Tickets</th>
                        <th className="num">Amount</th>
                        <th>Payment</th>
                        <th>Paid by</th>
                        <th>Check</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((r) => {
                        const tr = r.payment?.transfers[0];
                        return (
                            <tr key={r.id} className={r.result === 'fail' ? 'mismatch' : r.result === 'other' ? 'waitlist' : undefined}>
                                <td className="num">{r.id}</td>
                                <td>
                                    <Link to={`/drops/${r.dropId}`}>{r.dropId}</Link>
                                </td>
                                <td>{r.state}</td>
                                <td className="num">{r.quantity}</td>
                                <td className="num">
                                    {formatAmount(r.amount, decimalsOf(r.dropId))} {tokenOf(r.dropId)}
                                </td>
                                <td>{r.paymentHash ? <Hash value={r.paymentHash} href={explorer.tx(r.paymentHash)} head={8} tail={4} copy={false} /> : <span className="muted">-</span>}</td>
                                <td>{tr?.from ? <Hash value={tr.from} href={explorer.account(tr.from)} head={6} tail={4} copy={false} /> : <span className="muted">-</span>}</td>
                                <td style={{ whiteSpace: 'normal', minWidth: 120 }}>
                                    {r.result === 'pass' ? (
                                        <Pill tone="ok" icon="check">
                                            PASS
                                        </Pill>
                                    ) : r.result === 'fail' ? (
                                        <span style={{ display: 'grid', gap: 4 }}>
                                            <span>
                                                <Pill tone="bad" icon="x">
                                                    FAIL
                                                </Pill>
                                            </span>
                                            {r.reason && <span className="tiny" style={{ color: 'var(--bad)' }}>{r.reason}</span>}
                                        </span>
                                    ) : (
                                        <Pill>Not a purchase</Pill>
                                    )}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}
