// The public drop page: terms, on-chain status and stats, the draw, and an in-browser recompute of the draw
// (WebCrypto port of packages/core/src/draw.ts) compared with the on-chain order.
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { ContractLink, Empty, ErrorNotice, Facts, Hash, Loading, Notice, Pill, Stats } from '../components/ui';
import { ApiError, boxOffice, drawService, findDrop, type DropListing, type SellerClient } from '../lib/api';
import { blockFacts, grpcMessage } from '../lib/chain';
import { config } from '../lib/config';
import { commitmentOf, entriesHash, rankAndAllocate, seedOf, type DrawEntry, type RankedEntry } from '../lib/draw';
import { explorer } from '../lib/explorer';
import { formatAmount, formatDateTime, formatDuration, formatTimeExact, plural, shortHash } from '../lib/format';
import { dropPhase, normaliseDrop, normaliseOrder, normaliseStats, type ChainDrop, type DropStats, type OrderRow } from '../lib/normalise';
import { RESIDENCE_COUNTRIES, termsHash } from '../lib/terms';
import { useAsync } from '../lib/useAsync';
import { useFeed } from '../app/AppShell';
import { loadChainDrop } from '../lib/chainDrop';
import { useTitle } from '../lib/useTitle';

const PAGE = 100;
const MAX_ROWS = 512;

/** Reads the whole draw order page by page; a seller returns at most 100 rows per call. */
async function loadOrder(seller: SellerClient, dropId: string): Promise<OrderRow[]> {
    const rows: OrderRow[] = [];
    for (let i = 0; i < 64 && rows.length < MAX_ROWS; i++) {
        const raw = await seller.order(dropId, rows.length, PAGE).catch((e: unknown) => {
            if (e instanceof ApiError && e.code === 'NOT_DRAWN') return [];
            throw e;
        });
        const page = normaliseOrder(raw);
        if (page.length === 0) break;
        rows.push(...page);
    }
    return rows.sort((a, b) => a.rank - b.rank);
}

export function DropPage() {
    const { id = '' } = useParams();
    const known = useFeed().data?.drops.find((d) => String(d.id) === id)?.seller;
    const listing = useAsync(() => findDrop(id, known), [id]);
    // The drop, its counters, its entries and the draw order are read from the contract on a testnet node, in this browser;
    // the seller's copy is used only if no node answers (and the page says so).
    const onChain = useAsync(() => (config.dropsContract ? loadChainDrop(config.dropsContract, id) : Promise.reject(new Error('no drops contract configured'))), [id]);
    const sellerDrawn = listing.data ? normaliseDrop(listing.data.chain).status?.toLowerCase() === 'drawn' || !!normaliseDrop(listing.data.chain).secret : false;
    const sellerOrder = useAsync(() => (onChain.status === 'error' && sellerDrawn && listing.data ? loadOrder(listing.data.seller, id) : Promise.resolve([])), [id, sellerDrawn, onChain.status]);
    const order = (
        onChain.data
            ? { status: 'ok', data: onChain.data.order, reload: onChain.reload }
            : onChain.status === 'loading'
              ? { status: 'loading', reload: onChain.reload }
              : sellerOrder
    ) as typeof sellerOrder;
    const draw = useAsync(() => drawService.drop(id), [id]);
    const health = useAsync(() => (config.dropsContract ? Promise.resolve(undefined) : boxOffice.health()), []);
    useTitle(listing.data?.terms.event.name ?? `Drop ${id}`);

    const contract = config.dropsContract ?? (health.data?.contract ? { index: BigInt(health.data.contract), subindex: 0n } : undefined);

    if (!listing.data) {
        return (
            <div className="wrap">
                <div className="page-head">
                    <span className="eyebrow">Public drop page</span>
                    <h1>Drop {id}</h1>
                </div>
                {listing.status === 'loading' && <Loading label="Loading the drop from its seller..." />}
                {listing.status === 'error' && (
                    <ErrorNotice
                        error={listing.error}
                        title="This drop could not be loaded"
                        action={
                            <div className="row">
                                <button type="button" className="btn btn-secondary btn-sm" onClick={listing.reload}>
                                    <Icon name="refresh" /> Try again
                                </button>
                                <Link to="/" className="small">
                                    See all drops
                                </Link>
                            </div>
                        }
                    />
                )}
            </div>
        );
    }

    const l = listing.data;
    const t = l.terms;
    const chain = normaliseDrop(onChain.data?.drop ?? l.chain);
    const stats = normaliseStats(onChain.data?.stats ?? l.stats);
    const phase = dropPhase(chain, t.entry.opens, t.entry.closes);

    return (
        <div className="wrap">
            <div className="page-head">
                <div className="row">
                    <span className="eyebrow">Drop {l.dropId}</span>
                    <Pill tone={phase.tone}>{phase.label}</Pill>
                </div>
                <h1>{t.event.name}</h1>
                <p className="lead">
                    {t.event.venue} - {formatDateTime(t.event.starts)}. Tier {t.tier}, {formatAmount(t.price.amount, t.price.decimals)} {t.price.token} per ticket.
                </p>
                <div className="row">
                    <Link className="btn btn-secondary btn-sm" to={`/door/${l.dropId}`}>
                        <Icon name="door" /> Door check
                    </Link>
                    <Link className="btn btn-secondary btn-sm" to={`/reconcile/${l.dropId}`}>
                        <Icon name="coins" /> Reconcile payments
                    </Link>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => (listing.reload(), onChain.reload(), draw.reload())}>
                        <Icon name="refresh" /> Refresh
                    </button>
                </div>
            </div>

            <Stats
                items={[
                    { label: 'Seats', value: t.supply },
                    { label: 'Entries', value: stats.entries ?? chain.entryCount },
                    { label: 'Allocated', value: stats.allocated ?? chain.allocatedTotal },
                    { label: 'Reserved', value: stats.reserved },
                    { label: 'Sold', value: stats.sold },
                    { label: 'Unsold', value: stats.unsold },
                    { label: 'Refunds due', value: stats.refundsDue },
                    { label: 'Refunds paid', value: stats.refundsRecorded },
                ]}
            />

            <div className="grid-2 section" style={{ marginTop: 16 }}>
                <TermsCard listing={l} />
                <ChainCard listing={l} chain={chain} contract={contract} sellerName={l.seller.service} />
            </div>

            {onChain.status === 'error' && (
                <Notice tone="warn" title="The contract could not be read from a testnet node">
                    The figures below are the {l.seller.service}'s copy of the chain data, not read independently. Try Refresh in a moment.
                </Notice>
            )}
            <DrawSection listing={l} chain={chain} stats={stats} order={order} draw={draw} contract={contract} entries={onChain.data?.entries} />
        </div>
    );
}

function TermsCard({ listing }: { listing: DropListing }) {
    const t = listing.terms;
    return (
        <div className="card">
            <h2>Terms</h2>
            <Facts
                items={[
                    { label: 'Event', value: `${t.event.name} (${t.event.id})` },
                    { label: 'When', value: `${formatDateTime(t.event.starts)} to ${formatDateTime(t.event.ends)}` },
                    { label: 'Tier', value: t.tier },
                    { label: 'Price', value: `${formatAmount(t.price.amount, t.price.decimals)} ${t.price.token}` },
                    { label: 'Seats', value: t.supply.toLocaleString('en-GB') },
                    { label: 'Allowance', value: `At most ${plural(t.capPerFan, 'ticket')}, one allowance per identity document per organiser` },
                    { label: 'Entry window', value: `${formatDateTime(t.entry.opens)} to ${formatDateTime(t.entry.closes)}` },
                    { label: 'Presale', value: t.presale.closes ? `Until ${formatDateTime(t.presale.closes)}: ${t.presale.rule}` : 'None' },
                    {
                        label: 'Who can enter',
                        value: `${t.eligibility.ageOver18 ? '18 or older, ' : ''}living in ${RESIDENCE_COUNTRIES.join(', ')} (proved once, privately)`,
                    },
                    { label: 'Reservation hold', value: formatDuration(t.reservationTtlSeconds) },
                    { label: 'Payment to', value: <Hash value={t.payTo} href={explorer.account(t.payTo)} /> },
                    { label: 'Seller agent', value: <Link to="/status">Agent Registry token {t.sellerAgent}</Link> },
                ]}
            />
        </div>
    );
}

function ChainCard({ listing, chain, contract, sellerName }: { listing: DropListing; chain: ChainDrop; contract?: { index: bigint; subindex: bigint }; sellerName: string }) {
    const [computed, setComputed] = useState<string>();
    useEffect(() => {
        let live = true;
        void termsHash(listing.terms).then((h) => live && setComputed(h));
        return () => {
            live = false;
        };
    }, [listing.terms]);
    const instance = contract ? explorer.instance(contract.index, contract.subindex) : undefined;
    const matches = computed && chain.termsHash ? computed === chain.termsHash : undefined;
    return (
        <div className="card">
            <h2>On chain</h2>
            <Facts
                items={[
                    {
                        label: 'Drops contract',
                        value: contract ? (
                            <ContractLink index={contract.index} subindex={contract.subindex} />
                        ) : (
                            <span className="muted">not configured (VITE_DROPS_CONTRACT)</span>
                        ),
                    },
                    {
                        label: 'Status',
                        value: chain.cancellation ? (
                            <span>
                                Cancelled {chain.cancellation.phase === 'Drawn' ? 'after the draw' : chain.cancellation.phase === 'Drawing' ? 'while the draw was being ranked' : 'before the draw'}
                                {chain.cancellation.kind === 'Unrevealed' ? ' (the draw was not revealed in time)' : ' by the organiser'}
                                {chain.cancellation.reason ? `: ${chain.cancellation.reason}` : ''}
                            </span>
                        ) : (
                            (chain.status ?? <span className="muted">not available yet</span>)
                        ),
                    },
                    { label: 'Organiser', value: chain.organiser ? <Hash value={chain.organiser} href={explorer.account(chain.organiser)} /> : <span className="muted">-</span> },
                    { label: `Operator (${sellerName})`, value: chain.operator ? <Hash value={chain.operator} href={explorer.account(chain.operator)} /> : <span className="muted">-</span> },
                    {
                        label: 'Terms hash',
                        value: (
                            <div className="stack" style={{ display: 'grid', gap: 4 }}>
                                {chain.termsHash ? <Hash value={chain.termsHash} href={instance} /> : <span className="muted">not available yet</span>}
                                {matches === true && (
                                    <span>
                                        <Pill tone="ok" icon="check">
                                            Matches the terms shown here
                                        </Pill>
                                    </span>
                                )}
                                {matches === false && (
                                    <span>
                                        <Pill tone="bad" icon="x">
                                            Does not match the terms shown here
                                        </Pill>
                                    </span>
                                )}
                            </div>
                        ),
                    },
                    {
                        label: 'Terms published at',
                        value:
                            chain.termsUrl && /^https?:\/\//.test(chain.termsUrl) ? (
                                <a className="mono small" href={chain.termsUrl} target="_blank" rel="noopener noreferrer" style={{ overflowWrap: 'anywhere' }}>
                                    {chain.termsUrl}
                                </a>
                            ) : (
                                <span className="mono small">{chain.termsUrl}</span>
                            ),
                        hidden: !chain.termsUrl,
                    },
                ]}
            />
        </div>
    );
}

type Check = { label: string; ok: boolean | null; detail?: React.ReactNode; soft?: boolean };
type Recompute = { checks: Check[]; ranked: RankedEntry[]; rankingOk: boolean; allocationDiffs: number; verdict: 'match' | 'mismatch' | 'partial' };

function DrawSection({
    listing,
    chain,
    stats,
    order,
    draw,
    contract,
    entries: chainEntries,
}: {
    listing: DropListing & { seller: SellerClient };
    chain: ChainDrop;
    stats: DropStats;
    order: ReturnType<typeof useAsync<OrderRow[]>>;
    draw: ReturnType<typeof useAsync<Awaited<ReturnType<typeof drawService.drop>>>>;
    contract?: { index: bigint; subindex: bigint };
    entries?: { index: number; dropKey: string; quantity: number }[];
}) {
    const t = listing.terms;
    const [result, setResult] = useState<Recompute>();
    const [running, setRunning] = useState(false);
    const [runError, setRunError] = useState<unknown>();
    const [showAll, setShowAll] = useState(false);

    const revealTx = draw.data?.reveal_tx ?? undefined;
    const anchorHref = revealTx ? explorer.tx(revealTx) : contract ? explorer.instance(contract.index, contract.subindex) : undefined;
    const commitment = chain.drawCommitment ?? t.draw.commitment;
    const blockHash = chain.blockHash ?? draw.data?.block_hash ?? undefined;
    const drawn = chain.status?.toLowerCase() === 'drawn' || !!chain.secret;
    const rows = order.data ?? [];
    // Version 3 ranks in pages after the reveal; the recompute compares the full order, so it waits until ranking is done.
    const ranking = chain.status?.toLowerCase() === 'drawing';
    const canRecompute = !ranking && !!chain.secret && !!blockHash && !!chain.entriesHash && rows.length > 0;

    async function recompute() {
        setRunning(true);
        setRunError(undefined);
        setResult(undefined);
        try {
            const secret = chain.secret!;
            const entries = chain.entriesHash!;
            const checks: Check[] = [];
            if (chain.drawCommitment && t.draw.commitment) {
                checks.push({ label: 'The commitment in the terms is the one anchored in the drop', ok: chain.drawCommitment === t.draw.commitment.toLowerCase() });
            }
            const c = await commitmentOf(secret);
            checks.push({ label: 'sha256(revealed secret) equals the commitment made before entries opened', ok: c === commitment.toLowerCase(), detail: `computed ${shortHash(c, 12, 8)}` });

            const closes = Date.parse(chain.entryCloses ?? t.entry.closes);
            try {
                const b = await blockFacts(blockHash!);
                const after = b.slotTime.getTime() > closes;
                const parentBefore = b.parentSlotTime.getTime() <= closes;
                checks.push({
                    label: 'The block is the first finalized block after entries closed',
                    ok: b.finalized && after && parentBefore,
                    detail: (
                        <>
                            Block {b.height.toString()} at {formatTimeExact(b.slotTime)}, {((b.slotTime.getTime() - closes) / 1000).toFixed(1)}&nbsp;s after entries closed at{' '}
                            {formatTimeExact(new Date(closes))} ({b.finalized ? 'finalized' : 'not finalized'}); its parent at {formatTimeExact(b.parentSlotTime)},{' '}
                            {((closes - b.parentSlotTime.getTime()) / 1000).toFixed(1)}&nbsp;s before. Read from a testnet node in your browser.
                        </>
                    ),
                });
            } catch (e) {
                checks.push({ label: 'The block is the first finalized block after entries closed', ok: null, detail: `Could not read the block from a testnet node: ${grpcMessage(e)}` });
            }
            if (draw.data?.block_hash && chain.blockHash) {
                checks.push({ label: "The draw service's block is the one recorded on chain", ok: draw.data.block_hash.toLowerCase() === chain.blockHash });
            }

            // The entries in the order they were added (drop keys and quantities are public on chain).
            let listed: DrawEntry[] | undefined;
            try {
                // From the contract's own `entries` view when the node answered, else the seller's copy.
                const all = chainEntries
                    ? [...chainEntries]
                    : (await listing.seller.entries(listing.dropId)).map((e) => ({ index: e.index, dropKey: e.drop_key.toLowerCase(), quantity: e.quantity }));
                all.sort((a, b) => a.index - b.index);
                const contiguous = all.every((e, i) => e.index === i);
                listed = all.map((e) => ({ dropKey: e.dropKey, quantity: e.quantity }));
                const eh = await entriesHash(listed);
                checks.push({
                    label: `entries_hash = sha256 chain over the ${plural(listed.length, 'entry', 'entries')} in the order they were added`,
                    ok: eh === entries && contiguous,
                    detail: contiguous ? `computed ${shortHash(eh, 12, 8)}` : `computed ${shortHash(eh, 12, 8)}; the entry list has gaps in its indexes`,
                });
            } catch (e) {
                checks.push({
                    label: 'entries_hash commits to every entry in the order it was added',
                    ok: null,
                    detail: `The ${listing.seller.service}'s entry list could not be read (${e instanceof ApiError ? e.code : 'error'}), so the entries hash is taken from the chain.`,
                });
            }

            const seed = await seedOf(secret, blockHash!, entries);
            if (chain.seed) checks.push({ label: 'seed = sha256(secret || block hash || entries hash)', ok: seed === chain.seed, detail: `computed ${shortHash(seed, 12, 8)}` });
            else checks.push({ label: 'seed = sha256(secret || block hash || entries hash)', ok: null, detail: `computed ${shortHash(seed, 12, 8)}; the chain did not return a seed to compare with` });

            const expectedEntries = stats.entries ?? chain.entryCount;
            if (expectedEntries !== undefined) {
                checks.push({ label: `The on-chain order lists every entry (${expectedEntries})`, ok: rows.length === expectedEntries, detail: `${rows.length} rows read` });
            }
            const key = (e: DrawEntry) => `${e.dropKey}:${e.quantity}`;
            if (listed) {
                const inOrder = new Set(rows.map((r) => key({ dropKey: r.dropKey, quantity: r.quantity })));
                const same = listed.length === rows.length && listed.every((e) => inOrder.has(key(e)));
                checks.push({ label: 'The draw ranked exactly the entries that were added, with their quantities', ok: same });
            }

            // Rank the entries as added (the hashed list) when available, else the rows of the on-chain order.
            const supply = chain.supply ?? t.supply;
            const source = listed ?? rows.map((r) => ({ dropKey: r.dropKey, quantity: r.quantity }));
            const ranked = await rankAndAllocate(seed, source, supply);
            const onChain = [...rows].sort((a, b) => a.rank - b.rank);
            const rankingOk = ranked.length === onChain.length && ranked.every((r, i) => r.dropKey === onChain[i]?.dropKey);
            checks.push({
                label: `The ranking of ${plural(ranked.length, 'entry', 'entries')} by sha256(seed || drop key) matches the on-chain order`,
                ok: rankingOk,
                detail: rankingOk ? undefined : `${ranked.filter((r, i) => r.dropKey !== onChain[i]?.dropKey).length} places differ`,
            });
            const allocationDiffs = rankingOk ? ranked.filter((r, i) => r.allocated !== onChain[i]?.allocated).length : 0;
            // Only returned tickets and lapsed allocations move seats after the draw (late payments and cancellations also raise refund counts).
            const returns =
                (chain.seatsLapsed ?? 0) > 0 || (chain.ticketsReturned !== undefined ? chain.ticketsReturned > 0 : (stats.refundsDue ?? 0) + (stats.refundsRecorded ?? 0) > 0);
            if (rankingOk) {
                checks.push({
                    label: `Seats are allocated in rank order up to the supply of ${supply}`,
                    ok: allocationDiffs === 0 ? true : returns ? null : false,
                    soft: allocationDiffs > 0 && returns,
                    detail:
                        allocationDiffs === 0
                            ? undefined
                            : returns
                              ? `${plural(allocationDiffs, 'place')} now differ from the draw-time allocation. Since the draw, tickets were returned or winners did not buy in time, and each such seat moves to the next fan in draw order.`
                              : `${plural(allocationDiffs, 'place')} differ, and no returns explain it.`,
                });
            }

            const hard = checks.filter((x) => x.ok === false);
            const verdict = hard.length > 0 ? 'mismatch' : checks.some((x) => x.ok === null && !x.soft) ? 'partial' : 'match';
            setResult({ checks, ranked, rankingOk, allocationDiffs, verdict });
        } catch (e) {
            setRunError(e);
        } finally {
            setRunning(false);
        }
    }

    const instanceHref = contract ? explorer.instance(contract.index, contract.subindex) : undefined;
    const recomputedByKey = useMemo(() => new Map(result?.ranked.map((r) => [r.dropKey, r]) ?? []), [result]);
    const visible = showAll ? rows : rows.slice(0, 25);

    return (
        <section className="section">
            <div className="section-head">
                <h2>The draw</h2>
                {drawn ? <Pill tone="ok">Revealed</Pill> : <Pill tone="neutral">Not drawn yet</Pill>}
            </div>
            <div className="grid-2" style={{ alignItems: 'start' }}>
                <div className="card">
                    <h3>Inputs</h3>
                    <Facts
                        items={[
                            { label: 'Commitment', value: commitment ? <Hash value={commitment} href={anchorHref} /> : <span className="muted">-</span> },
                            { label: 'Revealed secret', value: chain.secret ? <Hash value={chain.secret} href={anchorHref} /> : <span className="muted">revealed after entries close</span> },
                            {
                                label: 'Block hash',
                                value: blockHash ? (
                                    <span className="row" style={{ gap: 6 }}>
                                        <Hash value={blockHash} href={explorer.block(blockHash)} />
                                        {draw.data?.block_height && <span className="tiny muted">height {draw.data.block_height}</span>}
                                    </span>
                                ) : (
                                    <span className="muted">first finalized block after {formatDateTime(t.entry.closes)}</span>
                                ),
                            },
                            { label: 'Entries hash', value: chain.entriesHash ? <Hash value={chain.entriesHash} href={anchorHref} /> : <span className="muted">not available yet</span> },
                            { label: 'Seed', value: chain.seed ? <Hash value={chain.seed} href={anchorHref} /> : <span className="muted">not available yet</span> },
                            {
                                label: 'Reveal transaction',
                                value: revealTx ? (
                                    <Hash value={revealTx} href={explorer.tx(revealTx)} />
                                ) : chain.secret && contract ? (
                                    <a href={explorer.instance(contract.index, contract.subindex)} target="_blank" rel="noopener noreferrer">
                                        DrawRevealed event on the contract
                                    </a>
                                ) : (
                                    <span className="muted">-</span>
                                ),
                            },
                        ]}
                    />
                    {draw.status === 'error' && !chain.secret && (
                        <p className="tiny muted" style={{ marginTop: 10 }}>
                            The draw service did not answer for this drop ({(draw.error as { code?: string })?.code ?? 'error'}), so the block height and reveal transaction come only from
                            the chain where available.
                        </p>
                    )}
                    {draw.data?.error && (
                        <div style={{ marginTop: 10 }}>
                            <Notice tone="warn" title="The draw service reported a problem">
                                <span className="detail">{draw.data.error}</span>
                            </Notice>
                        </div>
                    )}
                </div>
                <div className="card stack">
                    <h3>Recompute the draw</h3>
                    <p className="muted small">
                        Your browser recomputes the entries hash, the seed, every score and the allocation with WebCrypto, from the revealed secret, the block hash and
                        the entries as they were added, and checks the block against a testnet node.
                    </p>
                    <div className="row">
                        <button type="button" className="btn btn-primary" disabled={!canRecompute || running} onClick={() => void recompute()}>
                            <Icon name={running ? 'spinner' : 'dice'} />
                            {running ? 'Recomputing...' : 'Recompute the draw'}
                        </button>
                    </div>
                    {!canRecompute && (
                        <p className="small muted">
                            {!drawn
                                ? `The draw runs after entries close (${formatDateTime(t.entry.closes)}). The button works once the secret is revealed.`
                                : ranking
                                  ? `The secret is revealed and the entries are being ranked on chain in pages (${chain.ranked ?? 0} of ${chain.entryCount ?? '?'} so far). The button works once the ranking is complete.`
                                  : order.status === 'error'
                                  ? 'The on-chain order could not be loaded.'
                                  : rows.length === 0
                                    ? 'There are no entries to rank.'
                                    : 'Some draw inputs are not available from the chain yet.'}
                        </p>
                    )}
                    {!!runError && <ErrorNotice error={runError} title="The recompute failed" />}
                    {result && (
                        <>
                            <div className={`verdict ${result.verdict === 'match' ? 'ok' : result.verdict === 'mismatch' ? 'bad' : 'warn'}`}>
                                <Icon name={result.verdict === 'match' ? 'check' : result.verdict === 'mismatch' ? 'x' : 'alert'} />
                                {result.verdict === 'match'
                                    ? 'The recomputed draw matches the on-chain order.'
                                    : result.verdict === 'mismatch'
                                      ? 'The recomputed draw does not match the chain.'
                                      : 'The ranking matches; some checks could not run.'}
                            </div>
                            <ul className="checks">
                                {result.checks.map((c) => (
                                    <li key={c.label} className={c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'skip'}>
                                        <Icon name={c.ok === true ? 'check' : c.ok === false ? 'x' : 'info'} />
                                        <span>
                                            {c.label}
                                            {c.detail && <span className="sub">{c.detail}</span>}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </div>
            </div>

            <div className="card" style={{ marginTop: 16 }}>
                <div className="card-head">
                    <h3>On-chain draw order</h3>
                    <span className="small muted">Drop keys are per drop, so a fan cannot be linked across drops.</span>
                </div>
                {order.status === 'loading' && !order.data && <Loading label="Reading the draw order..." />}
                {order.status === 'error' && <ErrorNotice error={order.error} title="The draw order could not be loaded" />}
                {order.data && rows.length === 0 && (
                    <Empty title={drawn ? 'No entries were ranked' : 'Not drawn yet'} icon="dice">
                        <p>{drawn ? 'The drop closed without entries.' : 'Entries are ranked when the secret is revealed after entries close.'}</p>
                    </Empty>
                )}
                {rows.length > 0 && (
                    <>
                        <div className="table-wrap">
                            <table className="data">
                                <thead>
                                    <tr>
                                        <th className="num">Place</th>
                                        <th>Drop key</th>
                                        <th className="num">Wanted</th>
                                        <th className="num">Allocated</th>
                                        <th className="num">Bought</th>
                                        {result && <th>Recomputed score</th>}
                                        {result && <th className="num">Recomputed place</th>}
                                        {result && <th className="num">Recomputed seats</th>}
                                    </tr>
                                </thead>
                                <tbody>
                                    {visible.map((r) => {
                                        const re = recomputedByKey.get(r.dropKey);
                                        const mismatch = !!result && (!re || re.rank !== r.rank);
                                        return (
                                            <tr key={r.dropKey} className={mismatch ? 'mismatch' : r.allocated === 0 ? 'waitlist' : undefined}>
                                                <td className="num">{r.rank + 1}</td>
                                                <td className="mono" title={r.dropKey}>
                                                    {instanceHref ? (
                                                        <a href={instanceHref} target="_blank" rel="noopener noreferrer">
                                                            {shortHash(r.dropKey, 10, 6)}
                                                        </a>
                                                    ) : (
                                                        shortHash(r.dropKey, 10, 6)
                                                    )}
                                                </td>
                                                <td className="num">{r.quantity}</td>
                                                <td className="num">{r.allocated === 0 ? 'waitlist' : r.allocated}</td>
                                                <td className="num">{r.bought}</td>
                                                {result && <td className="mono">{re ? shortHash(re.score, 10, 4) : '-'}</td>}
                                                {result && <td className="num">{re ? re.rank + 1 : '-'}</td>}
                                                {result && <td className="num">{re ? (re.allocated === 0 ? 'waitlist' : re.allocated) : '-'}</td>}
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        {rows.length > visible.length && (
                            <div className="row" style={{ marginTop: 12 }}>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAll(true)}>
                                    Show all {rows.length} entries
                                </button>
                            </div>
                        )}
                    </>
                )}
            </div>
        </section>
    );
}
