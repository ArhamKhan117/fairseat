// The fan's enrolment page, opened from the link the fan's agent gives them.
// 1. Prove 18+, Nordic residence and (once) document issuer and number, either
//    - from the account that owns the agent, in Concordium Wallet for Web, or
//    - from the identity, in the Concordium ID App (or the mobile wallet) over WalletConnect.
// 2. Approve the agent's mandate from the account that owns the agent: a register-data transaction, sent from
//    Wallet for Web or the Concordium mobile wallet (fee sponsored where the wallet supports it).
// Then the attestor issues the Fan Pass to the agent's key.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { WalletBlock } from '../components/WalletBlock';
import { ErrorNotice, Facts, Hash, Loading, Notice, Pill, Progress, Step, type ProgressItem, type StepState } from '../components/ui';
import { ApiError, attestor, type Enrolment, type Mandate, type ProofKind } from '../lib/api';
import { bytesToHex, sha256Hex, utf8 } from '../lib/bytes';
import { config } from '../lib/config';
import { explorer, txHashFromUrl } from '../lib/explorer';
import { formatAmount, formatDateTime } from '../lib/format';
import { openIdAppProof, type IdAppProof, type IdAppStage } from '../lib/idapp';
import { RESIDENCE_COUNTRIES } from '../lib/terms';
import { useAsync } from '../lib/useAsync';
import { useTitle } from '../lib/useTitle';
import { useWallet } from '../lib/useWallet';
import { canSendSponsored, requestPresentationV1, sameAccount, sendRegisterData, sendSponsored, walletError, type WalletSession } from '../lib/wallet';
import { bigintToString } from '../lib/json';

type ProofPath = 'web' | 'idapp';
type ProofRun = { path: ProofPath; stage: number; vraTx?: string; error?: unknown; done?: { audit: string; fanIdPrefix: string; proofKind?: ProofKind } };

/** Stage labels per path; the index is ProofRun.stage. */
const WEB_STAGES = ['anchor', 'wallet', 'verify'] as const;
const IDAPP_STAGES = ['pair', 'anchor', 'wallet', 'verify'] as const;
const IDAPP_INDEX: Record<IdAppStage, number> = { pairing: 0, anchoring: 1, proving: 2, verifying: 3 };

type ConsentState =
    | { phase: 'idle' }
    | { phase: 'preparing' }
    | { phase: 'wallet' }
    | { phase: 'confirming'; txHash: string }
    | { phase: 'done'; txHash: string; fanPass: string }
    | { phase: 'error'; txHash?: string; failedAt: 'preparing' | 'wallet' | 'confirming'; error: unknown };

const txLink = (url: string | null | undefined) => {
    const h = txHashFromUrl(url);
    return h ? <Hash value={h} href={explorer.tx(h)} /> : <span className="muted">-</span>;
};

const PROOF_DESCRIPTION = 'Fairseat Fan Pass: 18 or older, Nordic residence, one-time document reveal';

export function EnrolPage() {
    const { id = '' } = useParams();
    useTitle('Enrol your agent');
    const enrolment = useAsync(() => attestor.enrolment(id), [id]);
    const { session } = useWallet();
    const [ownerMatch, setOwnerMatch] = useState<boolean | undefined>();
    const [proof, setProof] = useState<ProofRun>();
    const [consent, setConsent] = useState<ConsentState>({ phase: 'idle' });
    const [issuing, setIssuing] = useState(false);
    const [issueError, setIssueError] = useState<unknown>();

    const e = enrolment.data;
    useEffect(() => {
        let live = true;
        setOwnerMatch(undefined);
        if (session && e) void sameAccount(session.account, e.owner).then((m) => live && setOwnerMatch(m));
        return () => {
            live = false;
        };
    }, [session, e]);

    if (!e) {
        return (
            <div className="wrap narrow">
                <div className="page-head">
                    <span className="eyebrow">Fan enrolment</span>
                    <h1>Enrol your agent</h1>
                </div>
                {enrolment.status === 'loading' && <Loading label="Loading the enrolment from the attestor..." />}
                {enrolment.status === 'error' && (
                    <ErrorNotice
                        error={enrolment.error}
                        title="This enrolment could not be loaded"
                        action={
                            <div className="row">
                                <button type="button" className="btn btn-secondary btn-sm" onClick={enrolment.reload}>
                                    <Icon name="refresh" /> Try again
                                </button>
                            </div>
                        }
                    />
                )}
            </div>
        );
    }

    const ownerReady = !!session && session.onTestnet && ownerMatch === true;
    const status = e.status;
    const proved = status !== 'awaiting-proof';
    const consented = status === 'consented' || status === 'issued';
    const proofKind: ProofKind | undefined = proof?.done?.proofKind ?? e.proofKind ?? undefined;
    const busyProof = !!proof && !proof.error && !proof.done;
    const busyConsent = consent.phase === 'preparing' || consent.phase === 'wallet' || consent.phase === 'confirming';
    const webOwnerReady = ownerReady && session?.kind === 'web';

    const step1: StepState = proved ? 'done' : proof?.error ? 'error' : 'active';
    const step2: StepState = consented ? 'done' : consent.phase === 'error' ? 'error' : proved ? 'active' : 'pending';

    async function proveWithWeb() {
        if (!session) return;
        setProof({ path: 'web', stage: 0 });
        let vraTx: string | undefined;
        let stage = 0;
        try {
            const r = await attestor.request(id, 'account');
            vraTx = r.vraTx;
            stage = 1;
            setProof({ path: 'web', stage, vraTx });
            const vp = await requestPresentationV1(session, r.request);
            stage = 2;
            setProof({ path: 'web', stage, vraTx });
            const v = await attestor.presentation(id, vp);
            setProof({ path: 'web', stage: 3, vraTx, done: { audit: v.audit, fanIdPrefix: v.fanIdPrefix, proofKind: v.proofKind ?? 'account' } });
            enrolment.reload();
        } catch (error) {
            setProof({ path: 'web', stage, vraTx, error });
        }
    }

    async function proveWithIdApp() {
        setProof({ path: 'idapp', stage: 0 });
        let modal: IdAppProof | undefined;
        let vraTx: string | undefined;
        let stage = 0;
        const to = (s: number) => {
            stage = s;
            setProof((p) => ({ path: 'idapp', stage: s, vraTx: p?.vraTx ?? vraTx }));
        };
        try {
            modal = await openIdAppProof(PROOF_DESCRIPTION);
            // The ID App proves from the identity (it has no account), so ask for account-or-identity claims.
            const { presentation } = await modal.run(
                async () => {
                    const r = await attestor.request(id, 'any');
                    vraTx = r.vraTx;
                    setProof((p) => ({ path: 'idapp', stage: p?.stage ?? 1, vraTx }));
                    return r.request;
                },
                (s) => to(IDAPP_INDEX[s]),
            );
            to(3);
            const v = await attestor.presentation(id, presentation);
            await modal.done(true);
            setProof({ path: 'idapp', stage: 4, vraTx, done: { audit: v.audit, fanIdPrefix: v.fanIdPrefix, proofKind: v.proofKind } });
            enrolment.reload();
        } catch (error) {
            await modal?.done(false);
            setProof({ path: 'idapp', stage, vraTx, error });
        }
    }

    async function approve(s: WalletSession) {
        setConsent({ phase: 'preparing' });
        let txHash: string | undefined;
        let stage: 'preparing' | 'wallet' | 'confirming' = 'preparing';
        try {
            // The page checks what the fan is about to anchor: the mandate shown here must hash to the mandate hash, and a
            // sponsored transaction from the attestor must carry exactly that consent, before the wallet is asked to sign.
            if ((await sha256Hex(utf8(JSON.stringify(e!.mandate)))) !== e!.mandateHash) throw new Error('The mandate shown does not match its hash; nothing was signed.');
            if (canSendSponsored(s)) {
                const offer = await attestor.consent(id);
                // The offer carries BigInt nonce and energy, so it is stringified with them as decimals (JSON.stringify alone throws).
                if (!JSON.stringify(offer.tx, bigintToString).toLowerCase().includes(bytesToHex(consentData(e!.mandateHash)))) {
                    throw new Error('The prepared transaction does not anchor this mandate; nothing was signed.');
                }
                stage = 'wallet';
                setConsent({ phase: 'wallet' });
                try {
                    txHash = await sendSponsored(s, offer.tx);
                } catch (err) {
                    // A mobile wallet that cannot take sponsored transactions: send an ordinary one instead (the fan pays the fee).
                    if (s.kind !== 'mobile' || walletError(err).code !== 'WALLET_UNSUPPORTED') throw err;
                    txHash = await sendRegisterData(s, consentData(e!.mandateHash));
                }
            } else {
                stage = 'wallet';
                setConsent({ phase: 'wallet' });
                txHash = await sendRegisterData(s, consentData(e!.mandateHash));
            }
            stage = 'confirming';
            setConsent({ phase: 'confirming', txHash });
            const c = await attestor.confirmConsent(id, txHash);
            setConsent({ phase: 'done', txHash, fanPass: c.fanPass });
            enrolment.reload();
        } catch (error) {
            setConsent({ phase: 'error', txHash, failedAt: stage, error });
        }
    }

    /** Consent is on chain but issuance failed: ask the attestor to issue the Fan Pass again (no wallet involved). */
    async function retryIssue() {
        setIssuing(true);
        setIssueError(undefined);
        try {
            await attestor.issue(id);
            enrolment.reload();
        } catch (error) {
            if (error instanceof ApiError && error.code === 'WRONG_STEP') enrolment.reload();
            else setIssueError(error);
        } finally {
            setIssuing(false);
        }
    }

    /** The wallet already sent the consent: check that same transaction again instead of asking for a second one. */
    async function recheckConsent(txHash: string) {
        setConsent({ phase: 'confirming', txHash });
        try {
            const c = await attestor.confirmConsent(id, txHash);
            setConsent({ phase: 'done', txHash, fanPass: c.fanPass });
            enrolment.reload();
        } catch (error) {
            // WRONG_STEP means the attestor already moved on (it recorded the consent meanwhile): show its current state.
            if (error instanceof ApiError && error.code === 'WRONG_STEP') {
                setConsent({ phase: 'idle' });
                enrolment.reload();
                return;
            }
            setConsent({ phase: 'error', txHash, failedAt: 'confirming', error });
        }
    }

    const proofProgress: ProgressItem[] = (() => {
        if (!proof) return [];
        const stages = proof.path === 'web' ? WEB_STAGES : IDAPP_STAGES;
        const state = (i: number): ProgressItem['state'] => (i < proof.stage || proof.done ? 'done' : i === proof.stage ? (proof.error ? 'failed' : 'active') : 'todo');
        const vra = proof.vraTx ? (
            <>
                {' '}
                - <Hash value={proof.vraTx} href={explorer.tx(proof.vraTx)} />
            </>
        ) : null;
        return stages.map((s, i) => ({
            state: state(i),
            label:
                s === 'pair' ? (
                    'Connect the Concordium ID App or mobile wallet: scan the QR code, or on a phone open the app from the link'
                ) : s === 'anchor' ? (
                    <>Anchor the proof request on chain (about 10 s){vra}</>
                ) : s === 'wallet' ? (
                    proof.path === 'web' ? (
                        'Approve the proof in Wallet for Web, choosing the account that owns the agent'
                    ) : (
                        'Approve the proof in the app on your phone'
                    )
                ) : (
                    'Verify the proof and anchor the audit record (about 10 s)'
                ),
        }));
    })();

    const sponsored = session ? canSendSponsored(session) : true;
    const consentProgress: ProgressItem[] = (() => {
        const order = ['preparing', 'wallet', 'confirming'] as const;
        const at = consent.phase === 'error' ? consent.failedAt : consent.phase === 'idle' || consent.phase === 'done' ? undefined : consent.phase;
        const idx = at ? order.indexOf(at) : consent.phase === 'done' ? 3 : -1;
        const txHash = 'txHash' in consent ? consent.txHash : undefined;
        const state = (i: number): ProgressItem['state'] => (i < idx ? 'done' : i === idx ? (consent.phase === 'error' ? 'failed' : 'active') : 'todo');
        return [
            { state: state(0), label: sponsored ? 'Prepare the mandate transaction; the Fairseat sponsor signs as fee payer' : 'Prepare the mandate transaction (your account pays a small CCD fee)' },
            {
                state: state(1),
                label: (
                    <>
                        Approve the transaction in {session?.kind === 'mobile' ? 'the mobile wallet' : 'Wallet for Web'}
                        {txHash && <> - {<Hash value={txHash} href={explorer.tx(txHash)} />}</>}
                    </>
                ),
            },
            { state: state(2), label: 'Wait for finalization, then the attestor issues the Fan Pass (about 20 s)' },
        ];
    })();

    const proofError = proof?.error;
    const failedStage = proof && proof.error ? (proof.path === 'web' ? WEB_STAGES : IDAPP_STAGES)[proof.stage] : undefined;

    return (
        <div className="wrap narrow">
            <div className="page-head">
                <span className="eyebrow">Fan enrolment</span>
                <h1>Enrol your agent for fair ticket drops</h1>
                <p className="lead">
                    Your agent asked for a Fan Pass so it can enter drops for you. Prove once that you qualify, approve what the agent may spend, and the organiser issues the
                    pass to your agent.
                </p>
            </div>

            <AgentSummary e={e} />

            <div className="steps" style={{ marginTop: 16 }}>
                <Step n={1} title="Prove you qualify, privately" state={step1} badge={proved ? <Pill tone="ok">Proved</Pill> : undefined}>
                    {!proved && (
                        <>
                            <p>
                                Prove that you are 18 or older and live in {RESIDENCE_COUNTRIES.join(', ').replace(/, (?=[^,]*$)/, ' or ')}, and show the attestor your
                                document issuer and number once.
                            </p>
                            <Notice tone="info" icon="shield" title="Your document number is seen once, then only a keyed hash is kept">
                                The attestor turns the issuer and number into a keyed hash that only works for this organiser, and discards the raw values. That hash is what
                                gives you one allowance per identity document per organiser, however many accounts or agents you have. Your name is never asked for.
                            </Notice>
                            <div className="options">
                                <div className="option">
                                    <div className="option-head">
                                        <Icon name="wallet" />
                                        <h4>Wallet for Web</h4>
                                    </div>
                                    <p className="small muted">Proves from your account in the browser extension. Use the account that owns agent #{e.agentToken}.</p>
                                    <WalletBlock purpose="" expectedAccount={e.owner} accountMatches={ownerMatch} />
                                    {session?.kind === 'mobile' && <p className="small muted">A mobile wallet is connected. Disconnect it to prove with Wallet for Web.</p>}
                                    <div className="row">
                                        <button type="button" className="btn btn-primary" disabled={!webOwnerReady || busyProof} onClick={() => void proveWithWeb()}>
                                            <Icon name={busyProof && proof?.path === 'web' ? 'spinner' : 'shield'} />
                                            {busyProof && proof?.path === 'web' ? 'Proving...' : 'Prove with Wallet for Web'}
                                        </button>
                                    </div>
                                </div>
                                <div className="option phone-first">
                                    <div className="option-head">
                                        <Icon name="phone" />
                                        <h4>Concordium ID App or mobile wallet</h4>
                                    </div>
                                    <p className="small muted">
                                        Scan a QR code with your phone, or on a phone open the app from this page. The ID App proves from your identity; no browser extension is
                                        needed.
                                    </p>
                                    <div className="row">
                                        <button type="button" className="btn btn-secondary" disabled={busyProof} onClick={() => void proveWithIdApp()}>
                                            <Icon name={busyProof && proof?.path === 'idapp' ? 'spinner' : 'phone'} />
                                            {busyProof && proof?.path === 'idapp' ? 'Waiting for the app...' : 'Use the Concordium ID App or mobile wallet'}
                                        </button>
                                    </div>
                                </div>
                            </div>
                            {proof && <Progress items={proofProgress} />}
                            {!!proofError && (
                                <ErrorNotice
                                    error={proofError}
                                    title={failedStage === 'wallet' || failedStage === 'pair' ? 'The wallet did not produce the proof' : 'The proof was not accepted'}
                                    action={
                                        <span className="small">
                                            {failedStage === 'anchor' || failedStage === 'pair'
                                                ? 'Nothing was used up; try again.'
                                                : 'Each proof request is used once, so trying again anchors a fresh request.'}
                                        </span>
                                    }
                                />
                            )}
                        </>
                    )}
                    {proved && (
                        <>
                            <Facts
                                items={[
                                    {
                                        label: 'Proved from',
                                        value: proofKind === 'identity' ? 'Your identity (Concordium ID App)' : proofKind === 'account' ? 'Your account' : <span className="muted">-</span>,
                                    },
                                    { label: 'Proof request', value: txLink(e.links.request) },
                                    { label: 'Audit record', value: txLink(e.links.audit) },
                                    {
                                        label: 'Organiser-scoped fan id',
                                        value: proof?.done ? <span className="mono">{proof.done.fanIdPrefix}...</span> : <span className="muted">kept by the attestor as a keyed hash</span>,
                                    },
                                ]}
                            />
                            {proofKind === 'identity' && !consented && (
                                <Notice tone="info" title="Next, the account that owns your agent approves">
                                    An identity proof cannot name an account, so the account that owns agent #{e.agentToken} must approve the mandate in the next step; the
                                    attestor checks that the approval comes from that account.
                                </Notice>
                            )}
                        </>
                    )}
                </Step>

                <Step n={2} title="Approve your agent's mandate" state={step2} badge={consented ? <Pill tone="ok">Approved</Pill> : undefined}>
                    {!consented && (
                        <>
                            <p>
                                The account that owns agent #{e.agentToken} sends a small transaction that records the hash of the mandate above on chain. The Fairseat sponsor
                                pays the fee wherever your wallet supports that. The box office checks this approval before every entry your agent makes.
                            </p>
                            {proved && (
                                <WalletBlock
                                    purpose="Sign with the account that owns your agent."
                                    expectedAccount={e.owner}
                                    accountMatches={ownerMatch}
                                    mobile
                                />
                            )}
                            {proved && session && !sponsored && (
                                <p className="small muted">This mobile wallet cannot take a sponsored transaction, so your account sends it and pays a small CCD fee.</p>
                            )}
                            {consent.phase !== 'idle' && <Progress items={consentProgress} />}
                            {consent.phase === 'error' && (
                                <ErrorNotice
                                    error={consent.error}
                                    title={consent.failedAt === 'wallet' ? 'The wallet did not send the transaction' : 'The mandate was not confirmed'}
                                    action={
                                        consent.failedAt === 'confirming' && consent.txHash ? (
                                            <span className="small">Your transaction was sent and may still finalize. Checking it again does not ask your wallet for anything.</span>
                                        ) : undefined
                                    }
                                />
                            )}
                            <div className="row">
                                {consent.phase === 'error' && consent.failedAt === 'confirming' && consent.txHash ? (
                                    <button type="button" className="btn btn-primary" onClick={() => void recheckConsent(consent.txHash!)}>
                                        <Icon name="refresh" /> Check the transaction again
                                    </button>
                                ) : (
                                    <button type="button" className="btn btn-primary" disabled={!proved || !ownerReady || busyConsent} onClick={() => session && void approve(session)}>
                                        <Icon name={busyConsent ? 'spinner' : 'check'} />
                                        {busyConsent ? 'Approving...' : consent.phase === 'error' ? 'Try again' : 'Approve the mandate'}
                                    </button>
                                )}
                                {!proved && <span className="muted small">Prove first.</span>}
                                {proved && !ownerReady && <span className="muted small">Connect the account that owns agent #{e.agentToken}.</span>}
                            </div>
                        </>
                    )}
                    {consented && <Facts items={[{ label: 'Mandate transaction', value: txLink(e.links.consent) }]} />}
                </Step>
            </div>

            {status === 'issued' && (
                <div className="card done-card" style={{ marginTop: 16 }}>
                    <img src="/fanpass-logo.svg" alt="" />
                    <div className="stack">
                        <h2>Fan Pass issued to your agent</h2>
                        <p className="muted">
                            Agent #{e.agentToken} can now enter drops for you, within the mandate you approved. The pass is a credential in the organiser's registry, held by your
                            agent's key and non-transferable on the registry. It carries only the organiser-scoped fan id, the agent's token id, 18+ and Nordic residence.
                        </p>
                        <Facts items={[{ label: 'Fan Pass registered', value: txLink(e.links.fanPass) }]} />
                        <p className="small muted">Your agent collects the pass on its next check. You can close this page.</p>
                    </div>
                </div>
            )}

            {status === 'consented' && (
                <div style={{ marginTop: 16 }} className="stack">
                    <Notice tone="warn" title="Your approval is on chain, but the Fan Pass was not issued yet">
                        The attestor recorded your mandate but did not finish issuing the pass. Nothing more is needed from your wallet: retry the issuing below, or let the
                        organiser know, quoting enrolment <span className="mono">{e.id}</span>.
                        <div className="row" style={{ marginTop: 8 }}>
                            <button type="button" className="btn btn-primary btn-sm" disabled={issuing} onClick={() => void retryIssue()}>
                                <Icon name={issuing ? 'spinner' : 'refresh'} /> {issuing ? 'Issuing the Fan Pass...' : 'Retry issuing'}
                            </button>
                            <button type="button" className="btn btn-ghost btn-sm" disabled={issuing} onClick={enrolment.reload}>
                                Check again
                            </button>
                        </div>
                    </Notice>
                    {!!issueError && <ErrorNotice error={issueError} title="The Fan Pass was not issued" />}
                </div>
            )}

            <p className="small muted" style={{ marginTop: 20 }}>
                New to Fairseat? <Link to="/">Read how fair drops work</Link>.
            </p>
        </div>
    );
}

/** The consent data, exactly as the attestor checks it: UTF-8 of {"fairseat":"consent/v1","mandate":"<hash>"}. */
const consentData = (mandateHash: string) => utf8(JSON.stringify({ fairseat: 'consent/v1', mandate: mandateHash }));

function mandateEvents(m: Mandate) {
    return m.events.includes('*') ? 'Any drop by this organiser' : m.events.join(', ');
}

function AgentSummary({ e }: { e: Enrolment }) {
    const m = e.mandate;
    const decimals = m.maxSpend.token === config.token.id ? config.token.decimals : 6;
    return (
        <div className="card stack-lg">
            <div className="agent-card">
                <span className="agent-avatar" aria-hidden="true">
                    <Icon name="bot" />
                </span>
                <div className="stack">
                    <div className="row">
                        <h2>Agent #{e.agentToken} asked for a Fan Pass</h2>
                        <Pill tone="info" icon="shield">
                            Registered agent
                        </Pill>
                    </div>
                    <Facts
                        items={[
                            { label: 'Agent wallet', value: <Hash value={e.agentWallet} href={explorer.account(e.agentWallet)} /> },
                            { label: 'Owner account', value: <Hash value={e.owner} href={explorer.account(e.owner)} /> },
                        ]}
                    />
                </div>
            </div>
            <div className="stack">
                <h3>{e.status === 'consented' || e.status === 'issued' ? 'Approved mandate' : 'Proposed mandate'}</h3>
                <div className="mandate">
                    <div className="limit">
                        <div className="label">Tickets, at most</div>
                        <div className="value">{m.maxTickets}</div>
                    </div>
                    <div className="limit">
                        <div className="label">Spend, at most</div>
                        <div className="value">
                            {formatAmount(m.maxSpend.amount, decimals)} {m.maxSpend.token}
                        </div>
                    </div>
                    <div className="limit">
                        <div className="label">Drops</div>
                        <div className="value" style={{ fontSize: 15 }}>
                            {mandateEvents(m)}
                        </div>
                    </div>
                    <div className="limit">
                        <div className="label">Valid until</div>
                        <div className="value" style={{ fontSize: 15 }}>
                            {formatDateTime(m.expires)}
                        </div>
                    </div>
                </div>
                <p className="tiny muted">
                    {txHashFromUrl(e.links.consent) ? 'Anchored on chain by your approval: ' : 'Your approval in step 2 anchors this hash on chain: '}
                    <Hash value={e.mandateHash} href={txHashFromUrl(e.links.consent) ? e.links.consent : undefined} />
                </p>
            </div>
        </div>
    );
}
