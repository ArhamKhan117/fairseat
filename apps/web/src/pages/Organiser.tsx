// Organiser console: the organiser's drops with stats, and a form that creates a drop on chain.
// It gets a draw commitment, builds the terms in the box office's exact `Terms` shape (terms hash = sha256 of
// JSON.stringify(terms)), dry-runs createDrop, has the organiser's wallet sign it, then lists the terms at the box office
// and binds the commitment at the draw service.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { DropCard } from '../components/DropCard';
import { Icon } from '../components/Icon';
import { WalletBlock } from '../components/WalletBlock';
import { ContractLink, Empty, ErrorNotice, Facts, Hash, Loading, Notice, Pill, Progress, type ProgressItem } from '../components/ui';
import { agentWalletFromCard, ApiError, boxOffice, drawService, registry } from '../lib/api';
import { dropIdFromEvents, dropsSchema, dryRunUpdate, waitForFinalization } from '../lib/chain';
import { config, type ContractIndex } from '../lib/config';
import { loadPending, savePending, type CreateDropParams, type PendingDrop } from '../lib/createDrop';
import { explorer } from '../lib/explorer';
import { formatAmount, formatDateTime, schemaDuration, toAtomic } from '../lib/format';
import { buildTerms, byteLength, DRAW_METHOD, RESIDENCE, termsHash } from '../lib/terms';
import { useAsync } from '../lib/useAsync';
import { useTitle } from '../lib/useTitle';
import { useWallet } from '../lib/useWallet';
import { sameAccount, sendContractUpdate } from '../lib/wallet';

const pad = (n: number) => String(n).padStart(2, '0');
const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseLocal = (s: string) => {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t) : undefined;
};

type Form = {
    eventId: string;
    name: string;
    venue: string;
    starts: string;
    ends: string;
    tier: string;
    price: string;
    supply: string;
    capPerFan: string;
    entryOpens: string;
    entryCloses: string;
    presale: boolean;
    presaleCloses: string;
    presaleRule: string;
    ttlMinutes: string;
    buyWindowMinutes: string;
};

function defaultForm(): Form {
    const now = Date.now();
    const round = (ms: number) => new Date(Math.ceil(ms / 300_000) * 300_000);
    const opens = round(now + 15 * 60_000);
    const closes = new Date(opens.getTime() + 45 * 60_000);
    const starts = new Date(closes.getTime() + 2 * 86_400_000);
    starts.setHours(19, 0, 0, 0);
    const ends = new Date(starts.getTime() + 3 * 3_600_000);
    return {
        eventId: '',
        name: '',
        venue: '',
        starts: toLocalInput(starts),
        ends: toLocalInput(ends),
        tier: 'Standard',
        price: '25',
        supply: '100',
        capPerFan: '2',
        entryOpens: toLocalInput(opens),
        entryCloses: toLocalInput(closes),
        presale: false,
        presaleCloses: toLocalInput(new Date(opens.getTime() + 15 * 60_000)),
        presaleRule: 'Fans with a Fan Pass issued before entries open',
        ttlMinutes: '10',
        buyWindowMinutes: '60',
    };
}

type Errors = Partial<Record<keyof Form, string>>;

function validate(f: Form, now = Date.now()): Errors {
    const e: Errors = {};
    if (!f.eventId.trim()) e.eventId = 'Give the event an id.';
    else if (!/^[A-Za-z0-9._-]+$/.test(f.eventId.trim())) e.eventId = 'Letters, digits, dot, dash and underscore only.';
    else if (byteLength(f.eventId.trim()) > 31) e.eventId = 'At most 31 bytes (it becomes a ticket credential attribute).';
    if (!f.name.trim()) e.name = 'Name the event.';
    else if (f.name.trim().length > 80) e.name = 'At most 80 characters.';
    if (!f.venue.trim()) e.venue = 'Name the venue.';
    else if (f.venue.trim().length > 80) e.venue = 'At most 80 characters.';
    if (!f.tier.trim()) e.tier = 'Name the tier.';
    else if (byteLength(f.tier.trim()) > 31) e.tier = 'At most 31 bytes (it becomes a ticket credential attribute).';
    const atomic = toAtomic(f.price, config.token.decimals);
    if (!atomic || BigInt(atomic) <= 0n) e.price = `A positive amount with at most ${config.token.decimals} decimals.`;
    else if (BigInt(atomic) > BigInt(Number.MAX_SAFE_INTEGER)) e.price = 'That price is too large.';
    const supply = Number(f.supply);
    if (!Number.isInteger(supply) || supply < 1 || supply > 20_000) e.supply = 'A whole number from 1 to 20,000 (the contract\'s limit per drop).';
    const cap = Number(f.capPerFan);
    if (!Number.isInteger(cap) || cap < 1) e.capPerFan = 'At least 1.';
    else if (Number.isInteger(supply) && cap > supply) e.capPerFan = 'Cannot exceed the number of seats.';
    else if (cap > 10) e.capPerFan = 'At most 10 (fan mandates allow at most 10 tickets).';
    const opens = parseLocal(f.entryOpens);
    const closes = parseLocal(f.entryCloses);
    const starts = parseLocal(f.starts);
    const ends = parseLocal(f.ends);
    if (!opens) e.entryOpens = 'Pick a time.';
    else if (opens.getTime() < now + 3 * 60_000) e.entryOpens = 'At least 3 minutes from now, so it is still in the future when the transaction lands.';
    if (!closes) e.entryCloses = 'Pick a time.';
    else if (opens && closes.getTime() <= opens.getTime()) e.entryCloses = 'After entries open.';
    if (!starts) e.starts = 'Pick a time.';
    else if (closes && starts.getTime() < closes.getTime()) e.starts = 'Not before entries close.';
    if (!ends) e.ends = 'Pick a time.';
    else if (starts && ends.getTime() <= starts.getTime()) e.ends = 'After the event starts.';
    if (f.presale) {
        const p = parseLocal(f.presaleCloses);
        if (!p) e.presaleCloses = 'Pick a time.';
        else if (opens && closes && (p.getTime() <= opens.getTime() || p.getTime() > closes.getTime())) e.presaleCloses = 'After entries open and no later than they close.';
        if (!f.presaleRule.trim()) e.presaleRule = 'Describe who may enter in the presale.';
    }
    const ttl = Number(f.ttlMinutes);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) e.ttlMinutes = 'Whole minutes from 1 to 1440.';
    const buyWindow = Number(f.buyWindowMinutes);
    if (!Number.isInteger(buyWindow) || buyWindow < 1 || buyWindow > 10080) e.buyWindowMinutes = 'Whole minutes from 1 to 10080 (a week).';
    return e;
}

/** Contract errors a createDrop dry run can return (contracts/drops/src/lib.rs `ContractError`), in plain words. */
const CREATE_REJECTIONS: Record<string, string> = {
    InvalidTimes: 'the times are out of order: entries must open in the future, close after they open and before the event ends, and a presale must close inside the entry window (InvalidTimes)',
    InvalidSupply: 'the number of seats is not allowed (InvalidSupply)',
    InvalidCap: 'the allowance per identity document must be between 1 and the number of seats (InvalidCap)',
    InvalidString: 'the terms URL or the ticket metadata URL is empty or too long (InvalidString)',
    InvalidTokenId: 'the token id is empty or too long (InvalidTokenId)',
    InvalidReservationTtl: 'the reservation hold must be longer than zero (InvalidReservationTtl)',
    EventTooLarge: 'the ticket event for this drop would be too large for the chain log (EventTooLarge)',
    ParseParamsError: 'the contract could not read the parameters (ParseParamsError)',
};

function explainRejection(reason: string): string {
    const tag = reason.match(/"?([A-Za-z]+)"?\s*:\s*\[\]/)?.[1] ?? reason.replace(/["{}[\]:]/g, '');
    return CREATE_REJECTIONS[tag] ?? reason;
}

const STAGES = [
    'Get a draw commitment from the draw service',
    'Build the terms and their hash',
    'Check the drop against the contract (dry run)',
    'Sign createDrop in the wallet',
    'Wait for finalization and read the drop id',
    'List the terms at the box office',
    'Bind the commitment to the drop at the draw service',
];

/** How far a saved creation got: the index of the first stage still to do. */
function stageOf(p: PendingDrop | undefined): number {
    if (!p) return 0;
    if (!p.txHash) return 3;
    if (!p.finalized || !p.dropId) return 4;
    if (!p.registered) return 5;
    if (!p.bound) return 6;
    return 7;
}

type Run = { running: boolean; stage: number; error?: unknown; needsDropId?: boolean };

export function OrganiserPage() {
    useTitle('Organiser console');
    const drops = useAsync(() => boxOffice.drops(), []);
    const health = useAsync(() => boxOffice.health(), []);
    const { session } = useWallet();

    const contract: ContractIndex | undefined = config.dropsContract ?? (health.data?.contract ? { index: BigInt(health.data.contract), subindex: 0n } : undefined);
    const contractKey = contract ? `${contract.index},${contract.subindex}` : '';
    const schema = useAsync(() => (contract ? dropsSchema(contract) : Promise.resolve(undefined)), [contractKey]);
    // The operator account: an explicit override, else the box office's /health, else its Agent Card's agentWallet.
    const operator = useAsync(async () => {
        if (config.boxOfficeOperator) return config.boxOfficeOperator;
        const reported = await boxOffice.health().then(
            (h) => h.operator,
            () => undefined,
        );
        if (reported) return reported;
        const verdict = await registry.checkBadge(config.agents[0].badge);
        const wallet = await agentWalletFromCard(verdict.agent_uri);
        if (!wallet) throw new Error("the box office's Agent Card does not name its agent wallet");
        return wallet;
    }, []);

    const [form, setForm] = useState<Form>(defaultForm);
    const [touched, setTouched] = useState(false);
    const errors = useMemo(() => validate(form), [form]);
    const [pending, setPending] = useState<PendingDrop | undefined>(loadPending);
    const [run, setRun] = useState<Run>({ running: false, stage: stageOf(loadPending()) });
    const [done, setDone] = useState<{ dropId: string; txHash: string }>();
    const [manualId, setManualId] = useState('');
    const [isPayee, setIsPayee] = useState<boolean>();

    const payTo = health.data?.payTo;
    useEffect(() => {
        let live = true;
        setIsPayee(undefined);
        if (session && payTo) void sameAccount(session.account, payTo).then((m) => live && setIsPayee(m));
        return () => {
            live = false;
        };
    }, [session, payTo]);

    const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
    const persist = (p: PendingDrop | undefined) => {
        savePending(p);
        setPending(p);
    };

    const blockers: string[] = [];
    if (!contract) blockers.push('The drops contract is not configured (set VITE_DROPS_CONTRACT), and the box office did not report one.');
    else if (schema.status === 'error') blockers.push('The drops contract schema could not be read.');
    if (health.status === 'error') blockers.push('The box office is not reachable, so the payee and seller agent are unknown.');
    if (operator.status === 'error') blockers.push("The box office's operator account is unknown (set VITE_BOX_OFFICE_OPERATOR).");
    if (!session) blockers.push('Connect the organiser wallet.');
    else if (!session.onTestnet) blockers.push('Switch the wallet to testnet.');
    const ready = blockers.length === 0 && !!schema.data && !!operator.data && !!health.data;

    /** Runs the on-chain and listing stages of a signed creation; handles its own errors so it can be resumed. */
    async function finish(p: PendingDrop) {
        const c = { index: BigInt(p.contract.index), subindex: BigInt(p.contract.subindex) };
        let cur = p;
        let stage = 4;
        try {
            if (!cur.finalized || !cur.dropId) {
                setRun({ running: true, stage });
                if (!cur.finalized) {
                    const fin = await waitForFinalization(cur.txHash!, c);
                    if (fin.rejected) {
                        // Nothing was created, so there is nothing to list: forget the saved terms.
                        persist(undefined);
                        throw new Error(`createDrop was rejected on chain, so no drop was created: ${explainRejection(fin.rejectReason ?? '')}`);
                    }
                    const sch = await dropsSchema(c);
                    const id = (await dropIdFromEvents(sch, fin.events)) ?? cur.predictedDropId;
                    cur = { ...cur, finalized: true, dropId: id };
                    persist(cur);
                }
                if (!cur.dropId) {
                    setRun({ running: false, stage, needsDropId: true });
                    return;
                }
            }
            if (!cur.registered) {
                stage = 5;
                setRun({ running: true, stage });
                await boxOffice.registerDrop(cur.dropId!, cur.terms);
                cur = { ...cur, registered: true };
                persist(cur);
            }
            if (!cur.bound) {
                stage = 6;
                setRun({ running: true, stage });
                await drawService.bind(cur.terms.draw.commitment, cur.dropId!);
                cur = { ...cur, bound: true };
                persist(cur);
            }
            persist(undefined);
            setRun({ running: false, stage: 7 });
            setDone({ dropId: cur.dropId!, txHash: cur.txHash! });
            drops.reload();
        } catch (error) {
            // A wrong drop id (for example a stale dry-run prediction) shows up as a terms mismatch: let the organiser correct it.
            const wrongId = error instanceof ApiError && (error.code === 'TERMS_HASH_MISMATCH' || (error.code === 'CONTRACT_REJECTED' && stage === 5));
            setRun({ running: false, stage, error, needsDropId: wrongId });
        }
    }

    async function create() {
        setTouched(true);
        if (Object.keys(errors).length || !ready || !session || !contract || !schema.data || !operator.data || !health.data) return;
        setDone(undefined);
        let stage = 0;
        let p: PendingDrop;
        try {
            setRun({ running: true, stage });
            const { commitment } = await drawService.commit();

            stage = 1;
            setRun({ running: true, stage });
            const iso = (s: string) => parseLocal(s)!.toISOString();
            const price = toAtomic(form.price, config.token.decimals)!;
            const terms = buildTerms({
                v: 1,
                event: { id: form.eventId.trim(), name: form.name.trim(), venue: form.venue.trim(), starts: iso(form.starts), ends: iso(form.ends) },
                tier: form.tier.trim(),
                price: { token: config.token.id, amount: price, decimals: config.token.decimals },
                supply: Number(form.supply),
                capPerFan: Number(form.capPerFan),
                entry: { opens: iso(form.entryOpens), closes: iso(form.entryCloses) },
                presale: { closes: form.presale ? iso(form.presaleCloses) : null, rule: form.presale ? form.presaleRule.trim() : 'none' },
                eligibility: { ageOver18: true, residence: RESIDENCE },
                reservationTtlSeconds: Number(form.ttlMinutes) * 60,
                buyWindowSeconds: Number(form.buyWindowMinutes) * 60,
                payTo: health.data.payTo,
                sellerAgent: health.data.agent,
                draw: { commitment, method: DRAW_METHOD },
            });
            const hash = await termsHash(terms);
            const params: CreateDropParams = {
                operator: operator.data,
                terms_hash: hash,
                terms_url: `${config.termsBaseUrl}/terms/${hash}`,
                token_id: config.token.id,
                token_decimals: config.token.decimals,
                price: Number(price),
                supply: terms.supply,
                cap_per_fan: terms.capPerFan,
                entry_opens: terms.entry.opens,
                entry_closes: terms.entry.closes,
                presale_closes: terms.presale.closes ? { Some: [terms.presale.closes] } : { None: [] },
                event_ends: terms.event.ends,
                reservation_ttl: schemaDuration(terms.reservationTtlSeconds),
                buy_window: schemaDuration(terms.buyWindowSeconds ?? 3600),
                draw_commitment: commitment,
                ticket_metadata: { url: config.ticketMetadataUrl, hash: { None: [] } },
            };

            stage = 2;
            setRun({ running: true, stage });
            const dry = await dryRunUpdate(contract, schema.data, 'createDrop', params, session.account);
            if (!dry.ok) throw new Error(`The contract would reject this drop: ${explainRejection(dry.reason)}`);
            const predicted = dry.returnValue === undefined || dry.returnValue === null ? undefined : String(dry.returnValue);
            // Fees are charged for the energy used; the cap only needs headroom over the dry run.
            const energy = dry.usedEnergy * 2n + 5_000n > 30_000n ? dry.usedEnergy * 2n + 5_000n : 30_000n;
            p = {
                v: 1,
                startedAt: new Date().toISOString(),
                contract: { index: contract.index.toString(), subindex: contract.subindex.toString() },
                organiser: session.account,
                terms,
                termsHash: hash,
                params,
                predictedDropId: predicted && /^\d+$/.test(predicted) ? predicted : undefined,
                energy: energy.toString(),
            };
            persist(p);

            stage = 3;
            setRun({ running: true, stage });
            const txHash = await sendContractUpdate(session, {
                index: contract.index,
                subindex: contract.subindex,
                contractName: config.contractName,
                entrypoint: 'createDrop',
                params,
                schemaBase64: schema.data.base64,
                energy,
            });
            p = { ...p, txHash };
            persist(p);
        } catch (error) {
            // Before the wallet signed, nothing exists on chain: drop the saved copy so the form can simply be resubmitted.
            persist(undefined);
            setRun({ running: false, stage, error });
            return;
        }
        await finish(p);
    }

    async function resume(withDropId?: string) {
        let p = loadPending();
        if (!p) return;
        if (withDropId) {
            p = { ...p, dropId: withDropId, finalized: true };
            persist(p);
        }
        await finish(p);
    }

    function discard() {
        if (pending?.txHash && !window.confirm('The drop may already exist on chain. Discard the saved terms anyway? Without them the drop cannot be listed at the box office.')) return;
        persist(undefined);
        setRun({ running: false, stage: 0 });
    }

    const progress: ProgressItem[] = STAGES.map((label, i) => ({
        label:
            i === 3 && pending?.txHash ? (
                <>
                    {label} - <Hash value={pending.txHash} href={explorer.tx(pending.txHash)} />
                </>
            ) : i === 4 && pending?.dropId ? (
                <>
                    {label} - drop {pending.dropId}
                </>
            ) : (
                label
            ),
        state: i < run.stage ? 'done' : i === run.stage ? (run.error || run.needsDropId ? 'failed' : run.running ? 'active' : 'todo') : 'todo',
    }));
    const showProgress = run.running || !!run.error || !!pending || run.needsDropId;

    const preview = useMemo(() => {
        const atomic = toAtomic(form.price, config.token.decimals);
        return atomic ? formatAmount(atomic, config.token.decimals) : '-';
    }, [form.price]);

    return (
        <div className="wrap">
            <div className="page-head">
                <span className="eyebrow">Organiser console</span>
                <h1>Drops at the box office</h1>
                <p className="muted">
                    Create a drop on chain, signed by your own wallet. The box office agent (token {health.data?.agent ?? config.agents[0].token}) operates it, and the draw
                    service commits to its secret before entries open.
                </p>
            </div>

            <section>
                {drops.status === 'loading' && !drops.data && <Loading label="Loading drops from the box office..." />}
                {drops.status === 'error' && <ErrorNotice error={drops.error} title="The drops could not be loaded" />}
                {drops.data && drops.data.length === 0 && (
                    <div className="card">
                        <Empty title="No drops yet" icon="ticket">
                            <p>Create the first one below.</p>
                        </Empty>
                    </div>
                )}
                {drops.data && drops.data.length > 0 && (
                    <div className="grid-2">
                        {drops.data.map((d) => (
                            <DropCard key={d.dropId} listing={d} />
                        ))}
                    </div>
                )}
            </section>

            <section className="section">
                <div className="section-head">
                    <h2>Create a drop</h2>
                    {schema.data && (
                        <span className="small muted">
                            Schema {schema.data.source === 'env' ? 'from VITE_DROPS_SCHEMA' : 'embedded in the deployed module'}
                            {schema.data.moduleRef && (
                                <>
                                    {' '}
                                    <Hash value={schema.data.moduleRef} href={explorer.module(schema.data.moduleRef)} head={6} tail={4} copy={false} />
                                </>
                            )}
                        </span>
                    )}
                </div>

                {!contract && (
                    <div style={{ marginBottom: 16 }}>
                        <Notice tone="warn" title="The drops contract is not available yet">
                            Set <span className="mono">VITE_DROPS_CONTRACT</span> to the contract index once it is deployed (and optionally{' '}
                            <span className="mono">VITE_DROPS_SCHEMA</span> to its base64 module schema), or start the box office, which reports the contract it uses. You can
                            fill in the form meanwhile; creating the drop needs the contract.
                        </Notice>
                    </div>
                )}
                {contract && schema.status === 'error' && (
                    <div style={{ marginBottom: 16 }}>
                        <ErrorNotice error={schema.error} title={`The schema of the drops contract <${contract.index},${contract.subindex}> could not be read`} />
                    </div>
                )}

                <div className="grid-2" style={{ alignItems: 'start' }}>
                    <form
                        className="card form"
                        onSubmit={(ev) => {
                            ev.preventDefault();
                            void create();
                        }}
                        noValidate
                    >
                        <fieldset>
                            <legend>Event</legend>
                            <Field label="Event id" hint="Goes on every ticket; at most 31 bytes." error={touched ? errors.eventId : undefined}>
                                <input type="text" value={form.eventId} onChange={(e) => set('eventId', e.target.value)} placeholder="DK-HOCKEY-2027-01" className={touched && errors.eventId ? 'invalid' : ''} />
                            </Field>
                            <Field label="Event name" error={touched ? errors.name : undefined}>
                                <input type="text" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Ice hockey: home vs away" className={touched && errors.name ? 'invalid' : ''} />
                            </Field>
                            <Field label="Venue" error={touched ? errors.venue : undefined}>
                                <input type="text" value={form.venue} onChange={(e) => set('venue', e.target.value)} placeholder="Arena, city" className={touched && errors.venue ? 'invalid' : ''} />
                            </Field>
                            <div className="grid-2">
                                <Field label="Starts" error={touched ? errors.starts : undefined}>
                                    <input type="datetime-local" value={form.starts} onChange={(e) => set('starts', e.target.value)} className={touched && errors.starts ? 'invalid' : ''} />
                                </Field>
                                <Field label="Ends" hint="Tickets are valid until then." error={touched ? errors.ends : undefined}>
                                    <input type="datetime-local" value={form.ends} onChange={(e) => set('ends', e.target.value)} className={touched && errors.ends ? 'invalid' : ''} />
                                </Field>
                            </div>
                        </fieldset>

                        <fieldset>
                            <legend>Seats and price</legend>
                            <div className="grid-2">
                                <Field label="Tier" error={touched ? errors.tier : undefined}>
                                    <input type="text" value={form.tier} onChange={(e) => set('tier', e.target.value)} className={touched && errors.tier ? 'invalid' : ''} />
                                </Field>
                                <Field label={`Price (${config.token.id})`} hint={`${preview} ${config.token.id} per ticket`} error={touched ? errors.price : undefined}>
                                    <input type="text" inputMode="decimal" value={form.price} onChange={(e) => set('price', e.target.value)} className={touched && errors.price ? 'invalid' : ''} />
                                </Field>
                                <Field label="Seats" error={touched ? errors.supply : undefined}>
                                    <input type="number" min={1} value={form.supply} onChange={(e) => set('supply', e.target.value)} className={touched && errors.supply ? 'invalid' : ''} />
                                </Field>
                                <Field label="Per identity document, at most" error={touched ? errors.capPerFan : undefined}>
                                    <input type="number" min={1} max={10} value={form.capPerFan} onChange={(e) => set('capPerFan', e.target.value)} className={touched && errors.capPerFan ? 'invalid' : ''} />
                                </Field>
                            </div>
                        </fieldset>

                        <fieldset>
                            <legend>Entry and draw</legend>
                            <div className="grid-2">
                                <Field label="Entries open" error={touched ? errors.entryOpens : undefined}>
                                    <input type="datetime-local" value={form.entryOpens} onChange={(e) => set('entryOpens', e.target.value)} className={touched && errors.entryOpens ? 'invalid' : ''} />
                                </Field>
                                <Field label="Entries close" hint="The draw follows the first finalized block after this." error={touched ? errors.entryCloses : undefined}>
                                    <input type="datetime-local" value={form.entryCloses} onChange={(e) => set('entryCloses', e.target.value)} className={touched && errors.entryCloses ? 'invalid' : ''} />
                                </Field>
                            </div>
                            <label className="check">
                                <input type="checkbox" checked={form.presale} onChange={(e) => set('presale', e.target.checked)} />
                                Presale window (the rule is recorded; eligibility is checked off chain)
                            </label>
                            {form.presale && (
                                <div className="grid-2">
                                    <Field label="Presale closes" error={touched ? errors.presaleCloses : undefined}>
                                        <input type="datetime-local" value={form.presaleCloses} onChange={(e) => set('presaleCloses', e.target.value)} className={touched && errors.presaleCloses ? 'invalid' : ''} />
                                    </Field>
                                    <Field label="Presale rule" error={touched ? errors.presaleRule : undefined}>
                                        <input type="text" value={form.presaleRule} onChange={(e) => set('presaleRule', e.target.value)} className={touched && errors.presaleRule ? 'invalid' : ''} />
                                    </Field>
                                </div>
                            )}
                            <Field label="Reservation hold (minutes)" hint="How long an allocated fan's agent has to pay." error={touched ? errors.ttlMinutes : undefined}>
                                <input type="number" min={1} value={form.ttlMinutes} onChange={(e) => set('ttlMinutes', e.target.value)} className={touched && errors.ttlMinutes ? 'invalid' : ''} />
                            </Field>
                            <Field
                                label="Buy window (minutes)"
                                hint="How long a winner has to buy. After it anyone can lapse the unbought seats, which go to the next fans in draw order."
                                error={touched ? errors.buyWindowMinutes : undefined}
                            >
                                <input type="number" min={1} value={form.buyWindowMinutes} onChange={(e) => set('buyWindowMinutes', e.target.value)} className={touched && errors.buyWindowMinutes ? 'invalid' : ''} />
                            </Field>
                        </fieldset>

                        {touched && Object.keys(errors).length > 0 && (
                            <Notice tone="bad" title="Some fields need attention">
                                Fix the highlighted fields, then create the drop.
                            </Notice>
                        )}
                        {touched && Object.keys(errors).length === 0 && blockers.length > 0 && (
                            <Notice tone="warn" title="Not ready to create">
                                <ul style={{ margin: 0, paddingLeft: 18 }}>
                                    {blockers.map((b) => (
                                        <li key={b}>{b}</li>
                                    ))}
                                </ul>
                            </Notice>
                        )}
                        <div className="form-actions">
                            <button type="submit" className="btn btn-primary btn-lg" disabled={run.running || !!pending?.txHash}>
                                <Icon name={run.running ? 'spinner' : 'plus'} />
                                {run.running ? 'Creating...' : 'Create the drop'}
                            </button>
                            {pending?.txHash && <span className="small muted">Finish or discard the drop in progress first.</span>}
                        </div>
                    </form>

                    <div className="side-first" style={{ display: 'grid', gap: 16 }}>
                        <div className="card stack">
                            <h3>Organiser wallet</h3>
                            <p className="muted small">The account that signs createDrop becomes the drop's organiser on chain: the payee, and the only account that can cancel it.</p>
                            <WalletBlock purpose="Signs createDrop." expectedAccount={payTo} accountMatches={isPayee} mobile />
                        </div>
                        <div className="card">
                            <h3>Fixed by the box office</h3>
                            <Facts
                                items={[
                                    {
                                        label: 'Payments go to',
                                        value: payTo ? <Hash value={payTo} href={explorer.account(payTo)} /> : <span className="muted">{health.status === 'loading' ? 'Checking...' : 'unknown'}</span>,
                                    },
                                    {
                                        label: 'Operator',
                                        value: operator.data ? (
                                            <Hash value={operator.data} href={explorer.account(operator.data)} />
                                        ) : (
                                            <span className="muted">{operator.status === 'loading' ? 'Checking...' : 'unknown'}</span>
                                        ),
                                    },
                                    { label: 'Seller agent', value: health.data ? `Agent Registry token ${health.data.agent}` : <span className="muted">-</span> },
                                    {
                                        label: 'Drops contract',
                                        value: contract ? (
                                            <ContractLink index={contract.index} subindex={contract.subindex} />
                                        ) : (
                                            <span className="muted">not configured</span>
                                        ),
                                    },
                                    { label: 'Payment token', value: `${config.token.id} (${config.token.decimals} decimals)` },
                                    { label: 'Eligibility', value: '18 or older, Nordic residence (Fan Pass)' },
                                ]}
                            />
                        </div>

                        {showProgress && (
                            <div className="card stack">
                                <div className="card-head" style={{ marginBottom: 0 }}>
                                    <h3>{pending && !run.running && !run.error && !run.needsDropId ? 'A drop creation did not finish' : 'Creating the drop'}</h3>
                                    {pending?.terms && <Pill tone="info">{pending.terms.event.name}</Pill>}
                                </div>
                                <Progress items={progress} />
                                {!!run.error && <ErrorNotice error={run.error} title="Creation stopped" />}
                                {run.needsDropId && (
                                    <Notice tone="warn" title={run.error ? 'Check the drop id' : 'The drop id could not be read from the transaction'}>
                                        Open the createDrop transaction on CCDExplorer, find the drop id in its DropCreated event, and enter it to continue.
                                        <div className="row" style={{ marginTop: 8 }}>
                                            <input type="text" inputMode="numeric" value={manualId} onChange={(e) => setManualId(e.target.value.replace(/\D/g, ''))} placeholder="Drop id" style={{ maxWidth: 140 }} />
                                            <button type="button" className="btn btn-primary btn-sm" disabled={!manualId} onClick={() => void resume(manualId)}>
                                                Continue
                                            </button>
                                        </div>
                                    </Notice>
                                )}
                                {pending?.txHash && !run.running && !run.needsDropId && (
                                    <div className="row">
                                        <button type="button" className="btn btn-primary btn-sm" onClick={() => void resume()}>
                                            <Icon name="refresh" /> Continue
                                        </button>
                                        <button type="button" className="btn btn-ghost btn-sm" onClick={discard}>
                                            Discard
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {done && (
                            <Notice tone="ok" title={`Drop ${done.dropId} is live`}>
                                Created in <Hash value={done.txHash} href={explorer.tx(done.txHash)} />, listed at the box office and bound to its draw commitment.{' '}
                                <Link to={`/drops/${done.dropId}`}>Open the drop page</Link>.
                            </Notice>
                        )}

                        {pending && (
                            <p className="tiny muted">
                                Started {formatDateTime(pending.startedAt)} by <Hash value={pending.organiser} href={explorer.account(pending.organiser)} head={5} tail={4} copy={false} />;
                                terms hash <Hash value={pending.termsHash} href={pending.txHash ? explorer.tx(pending.txHash) : undefined} head={6} tail={4} />. Kept in this browser until the drop is listed.
                            </p>
                        )}
                    </div>
                </div>
            </section>
        </div>
    );
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: React.ReactNode }) {
    return (
        <label className="field">
            <span className="field-label">{label}</span>
            {children}
            {error ? <span className="error">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
        </label>
    );
}
