// Door check: a fresh challenge shown as a QR code and as text; the fan's agent (or wallet) answers with a ticket
// proof that reveals the event, tier and ticket number, never the fan. The box office verifies it and records the
// admission on chain, so the same ticket cannot get in twice.
import QRCode from 'qrcode';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { CopyButton, ErrorNotice, Loading, Notice } from '../components/ui';
import { ApiError, boxOffice, findDrop, lastCall, type Admission, type DoorChallenge, type DoorResult } from '../lib/api';
import { config } from '../lib/config';
import { explorer, txHashFromUrl } from '../lib/explorer';
import { formatDateTime } from '../lib/format';
import { explainReason } from '../lib/reasons';
import { staffAccess } from '../lib/staff';
import { useAsync } from '../lib/useAsync';
import { useFeed } from '../app/AppShell';
import { useTitle } from '../lib/useTitle';

type Issued = DoorChallenge & { at: number };
type Outcome = { kind: 'admitted'; admission: Admission } | { kind: 'refused' | 'unchecked'; code: string; message: string };

/** Failures of the check itself, not of the ticket: the fan must not be told their ticket is bad. */
const UNCHECKED = new Set(['UNREACHABLE', 'TIMEOUT', 'BAD_RESPONSE', 'INTERNAL']);

const TRANSPORT_MESSAGE = 'The box office could not be reached or failed. The ticket was not checked; try again with a fresh challenge.';

/** The box office's stored verdict for a challenge, as shown on this screen. */
function outcomeOf(r: Exclude<DoorResult, { pending: true }>): Outcome {
    if (r.admitted) return { kind: 'admitted', admission: r };
    if (UNCHECKED.has(r.error)) return { kind: 'unchecked', code: r.error, message: TRANSPORT_MESSAGE };
    return { kind: 'refused', code: r.error, message: explainReason(r.error) ?? r.message };
}

/** What the QR code carries: enough for the fan's agent to answer (`door_proof` takes the challenge and drop id). */
const qrPayload = (dropId: string, challenge: string) => JSON.stringify({ type: 'fairseat-door', dropId, challenge });

export function DoorPage() {
    const { dropId = '' } = useParams();
    const known = useFeed().data?.drops.find((d) => String(d.id) === dropId)?.seller;
    const drop = useAsync(() => findDrop(dropId, known), [dropId]);
    const seller = drop.data?.seller ?? boxOffice;
    const access = staffAccess();
    const staffCode = access && drop.data && access.event === drop.data.terms.event.id ? access.codes[seller === lastCall ? 'l' : 'b'] : undefined;
    useTitle(`Door check${drop.data ? `: ${drop.data.terms.event.name}` : ''}`);
    const [issued, setIssued] = useState<Issued>();
    const [challengeError, setChallengeError] = useState<unknown>();
    const [qr, setQr] = useState<string>();
    const [now, setNow] = useState(Date.now());
    const [presentation, setPresentation] = useState('');
    const [verifying, setVerifying] = useState(false);
    const [outcome, setOutcome] = useState<Outcome>();
    const resultRef = useRef<HTMLDivElement>(null);
    /** Challenges whose outcome this screen already showed (from its own check or from polling). */
    const handled = useRef(new Set<string>());

    const newChallenge = useCallback(async () => {
        if (!staffCode) return;
        setChallengeError(undefined);
        try {
            const c = await seller.doorChallenge(dropId, staffCode);
            setIssued({ ...c, at: Date.now() });
            setQr(await QRCode.toString(qrPayload(dropId, c.challenge), { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0b0c0e', light: '#ffffff' } }));
        } catch (e) {
            setIssued(undefined);
            setQr(undefined);
            setChallengeError(e);
        }
    }, [dropId, seller, staffCode]);

    useEffect(() => {
        if (drop.data) void newChallenge();
    }, [drop.data, newChallenge]);

    useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, []);

    const remaining = issued ? Math.max(0, issued.at + config.challengeTtlMs - now) : 0;
    const expired = !!issued && remaining === 0;

    const reveal = useCallback(() => setTimeout(() => resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50), []);

    // While a challenge is shown, ask the box office every 2 s whether a proof for it was checked, so the outcome
    // appears here even when the fan's agent hands its proof to the box office directly.
    const challenge = issued?.challenge;
    useEffect(() => {
        if (!challenge || expired) return;
        let live = true;
        let busy = false;
        const timer = setInterval(() => {
            if (busy || handled.current.has(challenge)) return;
            busy = true;
            seller
                .doorResult(challenge)
                .then((r) => {
                    if (!live || 'pending' in r || handled.current.has(challenge)) return;
                    handled.current.add(challenge);
                    setOutcome(outcomeOf(r));
                    void newChallenge();
                    reveal();
                })
                .catch(() => undefined) // a missed poll is retried; the challenge panel shows when the box office is down
                .finally(() => {
                    busy = false;
                });
        }, 2000);
        return () => {
            live = false;
            clearInterval(timer);
        };
    }, [challenge, expired, newChallenge, reveal, seller]);

    async function verify() {
        if (!issued) return;
        handled.current.add(issued.challenge);
        setVerifying(true);
        setOutcome(undefined);
        try {
            // The pasted text goes to the box office exactly as given; it is the presentation JSON string.
            const admission = await seller.doorVerify(dropId, issued.challenge, presentation.trim());
            setOutcome({ kind: 'admitted', admission });
        } catch (e) {
            const code = e instanceof ApiError ? e.code : 'ERROR';
            if (UNCHECKED.has(code) || (e instanceof ApiError && e.status >= 500)) {
                setOutcome({
                    kind: 'unchecked',
                    code,
                    message:
                        code === 'TIMEOUT'
                            ? 'The box office did not answer in time. The admission may already be on chain; ask the fan to answer a fresh challenge, and a ticket that was admitted will be refused.'
                            : TRANSPORT_MESSAGE,
                });
            } else {
                const message = (e instanceof ApiError && explainReason(e.code)) || (e as Error)?.message || 'The check failed.';
                setOutcome({ kind: 'refused', code, message });
            }
        } finally {
            setVerifying(false);
            setPresentation('');
            // Every attempt uses the challenge up, so the next fan gets a fresh one.
            void newChallenge();
            reveal();
        }
    }

    if (!drop.data) {
        return (
            <div className="wrap narrow">
                <div className="page-head">
                    <span className="eyebrow">Door check</span>
                    <h1>Drop {dropId}</h1>
                </div>
                {drop.status === 'loading' && <Loading label="Loading the drop..." />}
                {drop.status === 'error' && (
                    <ErrorNotice
                        error={drop.error}
                        title="The door cannot open for this drop"
                        action={
                            <div className="row">
                                <button type="button" className="btn btn-secondary btn-sm" onClick={drop.reload}>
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

    const t = drop.data.terms;
    if (!staffCode) {
        return (
            <div className="wrap narrow">
                <div className="page-head">
                    <span className="eyebrow">Door check - drop {dropId}</span>
                    <h1>{t.event.name}</h1>
                    <p className="muted">
                        {t.event.venue}, {formatDateTime(t.event.starts)}
                    </p>
                </div>
                <Notice tone="info" title="Open this with a staff link">
                    The door is for staff the organiser invited. Open the staff link for this event in this browser, then come back here. Organisers make the links under{' '}
                    <Link to="/door">Door check</Link>.
                </Notice>
            </div>
        );
    }
    const mm = Math.floor(remaining / 60_000);
    const ss = Math.floor((remaining % 60_000) / 1000)
        .toString()
        .padStart(2, '0');
    const admittedTx = outcome?.kind === 'admitted' ? txHashFromUrl(outcome.admission.tx) : undefined;

    return (
        <div className="wrap">
            <div className="page-head">
                <span className="eyebrow">Door check - drop {dropId}</span>
                <h1>{t.event.name}</h1>
                <p className="muted">
                    {t.event.venue}, {formatDateTime(t.event.starts)}. The fan's proof shows the event, tier and ticket number only; this screen never shows a name.
                </p>
            </div>

            {outcome && (
                <div ref={resultRef} style={{ marginBottom: 16 }}>
                    {outcome.kind === 'admitted' ? (
                        <div className="result ok" role="status" aria-live="polite">
                            <Icon name="check" />
                            <div className="headline">Valid ticket</div>
                            <div className="sub">
                                {outcome.admission.event}, tier {outcome.admission.tier}, ticket {outcome.admission.ticketNo}
                            </div>
                            {admittedTx && (
                                <div className="small">
                                    Admission recorded on chain:{' '}
                                    <a href={explorer.tx(admittedTx)} target="_blank" rel="noopener noreferrer" className="mono">
                                        {admittedTx.slice(0, 12)}...
                                    </a>
                                </div>
                            )}
                        </div>
                    ) : outcome.kind === 'unchecked' ? (
                        <div className="result warn" role="alert">
                            <Icon name="alert" />
                            <div className="headline">Could not check</div>
                            <div className="sub">{outcome.message}</div>
                            <span className="code-pill">{outcome.code}</span>
                        </div>
                    ) : (
                        <div className="result bad" role="alert">
                            <Icon name="x" />
                            <div className="headline">Not admitted</div>
                            <div className="sub">{outcome.message}</div>
                            <span className="code-pill">{outcome.code}</span>
                        </div>
                    )}
                    <div className="row" style={{ justifyContent: 'center', marginTop: 10 }}>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOutcome(undefined)}>
                            Clear result
                        </button>
                    </div>
                </div>
            )}

            <div className="door-grid">
                <div className="card qr">
                    <h2 style={{ justifySelf: 'start' }}>1. Show this challenge</h2>
                    <p className="muted small" style={{ justifySelf: 'start' }}>
                        The fan's agent scans it, or the fan copies the text, and answers with a proof for this challenge only.
                    </p>
                    {!!challengeError && <ErrorNotice error={challengeError} title="No challenge from the box office" />}
                    {issued && qr && (
                        <>
                            <div className="qr-frame" style={{ opacity: expired ? 0.25 : 1 }} dangerouslySetInnerHTML={{ __html: qr }} aria-label="Door challenge QR code" role="img" />
                            <div className="row" style={{ width: '100%', gap: 4, flexWrap: 'nowrap', alignItems: 'flex-start' }}>
                                <div className="challenge-text">{issued.challenge}</div>
                                <CopyButton value={issued.challenge} label="Copy challenge" />
                            </div>
                            <div className="row" style={{ width: '100%', justifyContent: 'space-between' }}>
                                <span className={`small countdown ${expired ? '' : 'muted'}`} style={expired ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>
                                    {expired ? (
                                        'Expired'
                                    ) : (
                                        <>
                                            <span className="live-dot" aria-hidden="true" /> Waiting for a proof, {mm}:{ss} left
                                        </>
                                    )}
                                </span>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void newChallenge()}>
                                    <Icon name="refresh" /> New challenge
                                </button>
                            </div>
                        </>
                    )}
                    {!issued && !challengeError && <Loading label="Getting a challenge..." />}
                </div>

                <div className="card stack">
                    <h2>2. Check the proof</h2>
                    <p className="muted small">
                        Paste the presentation the fan's agent returned. The box office checks it is for this challenge and this event, verifies it, and records the admission
                        on chain.
                    </p>
                    <div className="field">
                        <label htmlFor="presentation">Ticket proof</label>
                        <textarea
                            id="presentation"
                            value={presentation}
                            onChange={(ev) => setPresentation(ev.target.value)}
                            placeholder='{"presentationContext": "...", "verifiableCredential": [...], ...}'
                            spellCheck={false}
                            rows={9}
                        />
                    </div>
                    {expired && (
                        <Notice tone="warn" title="This challenge has expired">
                            Get a new challenge and ask the fan to answer that one.
                        </Notice>
                    )}
                    <div className="form-actions">
                        <button type="button" className="btn btn-primary btn-lg" disabled={!issued || expired || !presentation.trim() || verifying} onClick={() => void verify()}>
                            <Icon name={verifying ? 'spinner' : 'door'} />
                            {verifying ? 'Checking and recording...' : 'Check ticket'}
                        </button>
                        {verifying && <span className="small muted">Verifying the proof and recording the admission, about 10 to 20 s.</span>}
                    </div>
                    <p className="tiny muted">
                        If the fan's agent hands its proof straight to the box office instead, the result appears here within a few seconds.
                    </p>
                </div>
            </div>
        </div>
    );
}
