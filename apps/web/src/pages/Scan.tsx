// The door scanner for staff, opened from the organiser's staff link on any phone. It reads the code on a fan's phone, asks the
// seller, and shows one clear answer. Several gates can scan at once: the seller decides, so a ticket gets in only once.
import jsQR from 'jsqr';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { Logo } from '../components/Logo';
import { ApiError, sellerByCode, type DoorEvent } from '../lib/api';
import { parsePass, parsePhoneLink, type SellerCode, type StaffAccess } from '../lib/doorpass';
import { formatDateTime } from '../lib/format';
import { explainReason } from '../lib/reasons';
import { forgetStaff, takeStaffLink } from '../lib/staff';
import { useTitle } from '../lib/useTitle';
import '../styles/door.css';

type Verdict = { kind: 'in' | 'out' | 'unsure'; title: string; text: string; code?: string };
/** Failures of the check itself: the fan must not be told that their ticket is bad. */
const UNCHECKED = new Set(['UNREACHABLE', 'TIMEOUT', 'BAD_RESPONSE', 'INTERNAL', 'RATE_LIMITED', 'CONTRACT_REJECTED']);
const SHOW_MS = { in: 2_200, out: 4_500, unsure: 4_500 };

let initial: { access: StaffAccess | undefined } | undefined;

export function ScanPage() {
    useTitle('Door scanner');
    const [access, setAccess] = useState<StaffAccess | undefined>(() => (initial ??= { access: takeStaffLink() }).access);
    const [door, setDoor] = useState<{ event?: DoorEvent; sold: number; admitted: number }>();
    const [refused, setRefused] = useState<ApiError>();
    const [scanning, setScanning] = useState(false);
    const [checking, setChecking] = useState(false);
    const [verdict, setVerdict] = useState<Verdict>();

    const refresh = useCallback(async () => {
        if (!access) return;
        const entries = Object.entries(access.codes) as [SellerCode, string][];
        const answers = await Promise.allSettled(entries.map(([s, code]) => sellerByCode[s].doorEvent(code)));
        const ok = answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []));
        if (ok.length) {
            setRefused(undefined);
            setDoor({ event: ok.find((e) => e.event), sold: ok.reduce((n, e) => n + e.sold, 0), admitted: ok.reduce((n, e) => n + e.admitted, 0) });
        } else {
            const e = answers[0]?.status === 'rejected' ? answers[0].reason : undefined;
            if (e instanceof ApiError) setRefused(e);
        }
    }, [access]);
    useEffect(() => {
        void refresh();
        const timer = setInterval(() => !document.hidden && void refresh(), 8_000);
        return () => clearInterval(timer);
    }, [refresh]);

    // Opening another staff link in this tab changes only the part after "#".
    useEffect(() => {
        const onHash = () => {
            if (window.location.hash) setAccess(takeStaffLink());
        };
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    const show = useCallback((v: Verdict) => {
        setVerdict(v);
        signal(v.kind);
    }, []);
    useEffect(() => {
        if (!verdict) return;
        const timer = setTimeout(() => setVerdict(undefined), SHOW_MS[verdict.kind]);
        return () => clearTimeout(timer);
    }, [verdict]);

    // The same phone stays in view after its answer, so it is not asked again until it has been away for a moment.
    const last = useRef<{ text: string; seenAt: number }>({ text: '', seenAt: 0 });
    const busy = useRef(false);
    const onCode = useCallback(
        async (text: string) => {
            if (busy.current || !access) return;
            const pass = parsePass(text);
            const who = pass?.device ?? text;
            const now = Date.now();
            if (who === last.current.text && now - last.current.seenAt < 3_000) {
                last.current.seenAt = now;
                return;
            }
            busy.current = true;
            last.current = { text: who, seenAt: now };
            setChecking(true);
            try {
                if (!pass) {
                    const link = /\/ticket(#|$)/.test(text) && parsePhoneLink(text.split('#')[1] ?? '');
                    show({ kind: 'out', title: 'Not a ticket code', text: link ? 'This is the code that moves a ticket to a phone. Ask the fan to open it on their phone first.' : 'This code is not a Fairseat ticket.' });
                    return;
                }
                const code = access.codes[pass.seller];
                if (!code) {
                    show({ kind: 'out', title: 'Not admitted', text: 'This ticket is for another event.', code: 'WRONG_EVENT' });
                    return;
                }
                const a = await sellerByCode[pass.seller].scan(text, code);
                show({ kind: 'in', title: 'Let them in', text: `Ticket ${a.ticketNo}, tier ${a.tier}` });
                setDoor((d) => d && { ...d, admitted: d.admitted + 1 });
            } catch (e) {
                show(verdictOf(e));
            } finally {
                busy.current = false;
                last.current.seenAt = Date.now();
                setChecking(false);
            }
        },
        [access, show],
    );

    if (!access || refused?.code === 'STAFF_ONLY') {
        return (
            <div className="gate">
                <header className="gate-top">
                    <Logo size={24} />
                </header>
                <main className="gate-empty">
                    <Icon name="door" />
                    <h1>{access ? 'This staff link has ended' : 'Staff only'}</h1>
                    <p>{access ? 'It expired with the event or the organiser withdrew it. Ask the organiser for a new link.' : 'Open the scanner from the staff link the organiser sent you.'}</p>
                    {access && (
                        <button
                            type="button"
                            className="gate-link"
                            onClick={() => {
                                forgetStaff();
                                setAccess(undefined);
                                setRefused(undefined);
                            }}
                        >
                            Remove it from this phone
                        </button>
                    )}
                </main>
            </div>
        );
    }

    const event = door?.event?.event;
    return (
        <div className="gate scan">
            <header className="scan-top">
                <div>
                    <h1>{event?.name ?? 'Door scanner'}</h1>
                    <p>{event ? `${door!.event!.gate} - ${formatDateTime(event.starts)}` : refused ? 'The seller cannot be reached. Trying again...' : 'Connecting...'}</p>
                </div>
                <div className="scan-count" aria-label={`${door?.admitted ?? 0} of ${door?.sold ?? 0} tickets admitted`}>
                    <b>{door?.admitted ?? '-'}</b>
                    <span>of {door?.sold ?? '-'} in</span>
                </div>
            </header>
            <main className="scan-main">
                {scanning ? (
                    <Camera onCode={onCode} paused={checking || !!verdict} onStop={() => setScanning(false)} />
                ) : (
                    <div className="scan-start">
                        <button
                            type="button"
                            className="scan-go"
                            onClick={() => {
                                unlockSound();
                                setScanning(true);
                            }}
                        >
                            <Icon name="phone" /> Start scanning
                        </button>
                        <p>Allow the camera, then point it at the code on the fan's phone.</p>
                    </div>
                )}
                {checking && !verdict && (
                    <div className="scan-checking" role="status">
                        <Icon name="spinner" /> Checking...
                    </div>
                )}
                {verdict && (
                    <button type="button" className={`scan-verdict ${verdict.kind}`} onClick={() => setVerdict(undefined)} aria-live="assertive">
                        <Icon name={verdict.kind === 'in' ? 'check' : verdict.kind === 'out' ? 'x' : 'alert'} />
                        <strong>{verdict.title}</strong>
                        <span>{verdict.text}</span>
                        <small>Tap for the next ticket</small>
                    </button>
                )}
            </main>
            <footer className="scan-foot">
                {door?.event?.drops.length ? <Link to={`/door/${door.event.drops.at(-1)}`}>No phone ticket? Check the fan's agent or wallet</Link> : <span />}
            </footer>
        </div>
    );
}

function verdictOf(e: unknown): Verdict {
    if (!(e instanceof ApiError)) return { kind: 'unsure', title: 'Could not check', text: 'Something went wrong. Scan again.' };
    if (UNCHECKED.has(e.code)) return { kind: 'unsure', title: 'Could not check', text: 'The seller did not answer. Check the connection and scan again.', code: e.code };
    const d = (e.details ?? {}) as { at?: string; gate?: string; event?: string };
    if (e.code === 'ALREADY_ADMITTED') return { kind: 'out', title: 'Already used', text: d.at ? `Scanned at ${new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${d.gate ? `, ${d.gate}` : ''}.` : 'This ticket was used before.', code: e.code };
    if (e.code === 'WRONG_EVENT' && d.event) return { kind: 'out', title: 'Wrong event', text: `This ticket is for ${d.event}.`, code: e.code };
    return { kind: 'out', title: e.code === 'PASS_EXPIRED' ? 'Not a live code' : 'Not admitted', text: explainReason(e.code) ?? e.message, code: e.code };
}

/* ---------- Camera ---------- */

function Camera({ onCode, paused, onStop }: { onCode: (text: string) => void; paused: boolean; onStop: () => void }) {
    const video = useRef<HTMLVideoElement>(null);
    const [problem, setProblem] = useState<string>();
    const pausedRef = useRef(paused);
    pausedRef.current = paused;

    useEffect(() => {
        let live = true;
        let stream: MediaStream | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const look = () => {
            if (!live) return;
            const v = video.current;
            if (v && v.readyState >= 2 && v.videoWidth && !pausedRef.current) {
                // The middle square, at most 640 pixels wide: enough for the code, and quick on an older phone.
                const side = Math.min(v.videoWidth, v.videoHeight);
                const size = Math.min(640, side);
                canvas.width = canvas.height = size;
                ctx.drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, size, size);
                const found = jsQR(ctx.getImageData(0, 0, size, size).data, size, size, { inversionAttempts: 'dontInvert' });
                if (found?.data) onCode(found.data);
            }
            timer = setTimeout(look, 120);
        };
        void (async () => {
            try {
                if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('', 'NotSupportedError');
                stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
                if (!live || !video.current) return stream.getTracks().forEach((t) => t.stop());
                video.current.srcObject = stream;
                await video.current.play();
                look();
            } catch (e) {
                if (!live) return;
                const name = (e as DOMException)?.name;
                setProblem(
                    name === 'NotAllowedError'
                        ? 'The camera is blocked for this site. Allow it in the browser settings, then start again.'
                        : name === 'NotFoundError'
                          ? 'This device has no camera.'
                          : name === 'NotReadableError'
                            ? 'Another app is using the camera. Close it, then start again.'
                            : 'This browser cannot open the camera. Try Safari or Chrome.',
                );
            }
        })();
        return () => {
            live = false;
            clearTimeout(timer);
            stream?.getTracks().forEach((t) => t.stop());
        };
    }, [onCode]);

    if (problem) {
        return (
            <div className="scan-start">
                <Icon name="alert" />
                <p>{problem}</p>
                <button type="button" className="scan-go" onClick={onStop}>
                    Back
                </button>
            </div>
        );
    }
    return (
        <div className="scan-view">
            <video ref={video} playsInline muted />
            <span className="scan-frame" aria-hidden="true" />
        </div>
    );
}

/* ---------- Sound and vibration: staff look at people, not only at the screen ---------- */

let audio: AudioContext | undefined;
/** Browsers allow sound only after a tap, so the start button opens it. */
function unlockSound() {
    try {
        audio ??= new AudioContext();
        void audio.resume();
    } catch {
        // no sound here
    }
}
function signal(kind: Verdict['kind']) {
    navigator.vibrate?.(kind === 'in' ? 80 : [120, 80, 120]);
    if (!audio || audio.state !== 'running') return;
    (kind === 'in' ? [880, 1320] : [300, 220]).forEach((f, i) => {
        const at = audio!.currentTime + i * 0.12;
        const osc = audio!.createOscillator();
        const gain = audio!.createGain();
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.18, at);
        gain.gain.exponentialRampToValueAtTime(0.001, at + 0.11);
        osc.connect(gain).connect(audio!.destination);
        osc.start(at);
        osc.stop(at + 0.12);
    });
}
