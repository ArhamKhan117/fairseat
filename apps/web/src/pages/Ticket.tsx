// A ticket on the fan's phone. The page holds a key made for this phone and signs a fresh code with it every 15 seconds, so
// a picture of the code is no use at the door. Making the code needs no connection; only the first opening does.
import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { Logo } from '../components/Logo';
import { ApiError, sellerByCode, type PhoneTicket } from '../lib/api';
import { type DeviceKey, makePass, parsePhoneLink, PASS_STEP_MS, type SellerCode } from '../lib/doorpass';
import { formatDateTime } from '../lib/format';
import { explainReason } from '../lib/reasons';
import { useTitle } from '../lib/useTitle';
import '../styles/door.css';

type Saved = { seller: SellerCode; device: DeviceKey; info?: PhoneTicket; gone?: string };
const KEY = 'fairseat.tickets';

function stored(): Saved[] {
    try {
        const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
        return Array.isArray(v) ? v : [];
    } catch {
        return [];
    }
}

/** The tickets on this phone, with the one in the address (if any) first; the key is then removed from the address. */
function initialTickets(): Saved[] {
    const link = parsePhoneLink(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    const have = stored();
    if (!link || have.some((t) => t.device.pk === link.device.pk)) return have;
    return [link, ...have];
}
// Read once per page load: React may run a component's setup twice, and the address is already clean by then.
let initial: Saved[] | undefined;

export function TicketPage() {
    useTitle('Your ticket');
    const [tickets, setTickets] = useState<Saved[]>(() => (initial ??= initialTickets()));
    const [current, setCurrent] = useState(0);
    const [offline, setOffline] = useState(false);
    const [canStore, setCanStore] = useState(true);
    const t = tickets[Math.min(current, tickets.length - 1)];

    useEffect(() => {
        try {
            localStorage.setItem(KEY, JSON.stringify(tickets));
        } catch {
            setCanStore(false);
        }
    }, [tickets]);

    // A second ticket link opened in this same tab changes only the part after "#", which does not reload the page.
    useEffect(() => {
        const onHash = () => {
            const link = parsePhoneLink(window.location.hash);
            if (!link) return;
            window.history.replaceState(null, '', window.location.pathname);
            setTickets((all) => (all.some((x) => x.device.pk === link.device.pk) ? all : [link, ...all]));
            setCurrent(0);
        };
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    const pk = t?.device.pk;
    const seller = t?.seller;
    const settled = t?.gone || (t?.info && t.info.state !== 'Valid');
    useEffect(() => {
        if (!pk || !seller || settled) return;
        let live = true;
        const update = (change: Partial<Saved>) => setTickets((all) => all.map((x) => (x.device.pk === pk ? { ...x, ...change } : x)));
        const check = async () => {
            if (document.hidden) return;
            try {
                const info = await sellerByCode[seller].phoneTicket(pk);
                if (!live) return;
                setOffline(false);
                update({ info });
            } catch (e) {
                if (!live) return;
                if (e instanceof ApiError && (e.code === 'PHONE_REPLACED' || e.code === 'UNKNOWN_PHONE_TICKET')) update({ gone: e.code });
                else setOffline(true);
            }
        };
        void check();
        const timer = setInterval(() => void check(), 6_000);
        document.addEventListener('visibilitychange', check);
        return () => {
            live = false;
            clearInterval(timer);
            document.removeEventListener('visibilitychange', check);
        };
    }, [pk, seller, settled]);

    const remove = () => {
        setTickets((all) => all.filter((x) => x !== t));
        setCurrent(0);
    };

    return (
        <div className="gate">
            <header className="gate-top">
                <Logo size={24} />
                <span className="gate-tag">Testnet</span>
            </header>
            {!t ? (
                <main className="gate-empty">
                    <Icon name="ticket" />
                    <h1>No ticket on this phone</h1>
                    <p>Ask your agent to put your ticket on your phone. It opens a page with a QR code; scan it with this phone's camera.</p>
                </main>
            ) : (
                <main className="gate-main">
                    {tickets.length > 1 && (
                        <div className="gate-tabs" role="group" aria-label="Your tickets">
                            {tickets.map((x, i) => (
                                <button key={x.device.pk} type="button" aria-pressed={x === t} onClick={() => setCurrent(i)}>
                                    {x.info?.ticketNo ?? `Ticket ${i + 1}`}
                                </button>
                            ))}
                        </div>
                    )}
                    <article className="gate-ticket">
                        {t.info && (
                            <div className="gate-event">
                                <h1>{t.info.event.name}</h1>
                                <p>
                                    {t.info.event.venue}
                                    <br />
                                    {formatDateTime(t.info.event.starts)}
                                </p>
                            </div>
                        )}
                        {t.gone ? (
                            <Ended icon="phone" title={t.gone === 'PHONE_REPLACED' ? 'Moved to another phone' : 'Not recognised'} text={t.gone === 'PHONE_REPLACED' ? 'This ticket now opens on another phone.' : (explainReason(t.gone) ?? '')} onRemove={remove} />
                        ) : t.info?.state === 'Admitted' ? (
                            <Ended icon="check" good title="You're in" text={t.info.admittedAt ? `Scanned ${formatDateTime(t.info.admittedAt)}.` : 'This ticket was used.'} onRemove={remove} />
                        ) : t.info && t.info.state !== 'Valid' ? (
                            <Ended icon="x" title={`Ticket ${t.info.state.toLowerCase()}`} text="This ticket no longer opens the door." onRemove={remove} />
                        ) : t.info ? (
                            <LiveCode ticket={t} registry={t.info.registry} />
                        ) : offline ? (
                            <Ended icon="alert" title="Connect to load your ticket" text="Once it has loaded, the code works without a connection." />
                        ) : (
                            <div className="gate-wait" role="status">
                                <Icon name="spinner" /> Loading your ticket...
                            </div>
                        )}
                        {t.info && (
                            <dl className="gate-facts">
                                <div>
                                    <dt>Ticket</dt>
                                    <dd>{t.info.ticketNo}</dd>
                                </div>
                                <div>
                                    <dt>Tier</dt>
                                    <dd>{t.info.tier}</dd>
                                </div>
                                <div>
                                    <dt>Status</dt>
                                    <dd>{t.gone ? 'Moved' : t.info.state}</dd>
                                </div>
                            </dl>
                        )}
                    </article>
                    {!settled && <p className="gate-note">
                        {offline && t.info ? 'No connection. The code still works at the door. ' : ''}
                        {canStore ? 'The ticket stays in this browser. If you lose it, ask your agent for a new code.' : 'This browser does not keep data, so leave this page open until you are inside.'}
                    </p>}
                </main>
            )}
        </div>
    );
}

function Ended({ icon, title, text, good, onRemove }: { icon: 'phone' | 'check' | 'x' | 'alert'; title: string; text: string; good?: boolean; onRemove?: () => void }) {
    return (
        <div className={`gate-ended${good ? ' good' : ''}`} role="status">
            <span className="gate-badge">
                <Icon name={icon} />
            </span>
            <h2>{title}</h2>
            <p>{text}</p>
            {onRemove && (
                <button type="button" className="gate-link" onClick={onRemove}>
                    Remove from this phone
                </button>
            )}
        </div>
    );
}

function LiveCode({ ticket, registry }: { ticket: Saved; registry: string }) {
    const [svg, setSvg] = useState('');
    const [step, setStep] = useState(() => Math.floor(Date.now() / PASS_STEP_MS));
    const bar = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        const timer = setInterval(() => setStep(Math.floor(Date.now() / PASS_STEP_MS)), 250);
        return () => clearInterval(timer);
    }, []);
    useEffect(() => {
        let live = true;
        void QRCode.toString(makePass(ticket.seller, registry, ticket.device), { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0b0c0e', light: '#ffffff' } }).then((s) => live && setSvg(s));
        // The bar runs down with the code's own clock, wherever in the 15 seconds the page was opened.
        const elapsed = Date.now() % PASS_STEP_MS;
        bar.current?.getAnimations().forEach((a) => a.cancel());
        bar.current?.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: PASS_STEP_MS, delay: -elapsed, fill: 'both' });
        return () => {
            live = false;
        };
    }, [step, ticket.seller, ticket.device, registry]);
    // Keep the screen on while the code shows, where the browser allows it.
    useEffect(() => {
        let lock: WakeLockSentinel | undefined;
        let live = true;
        const hold = () => {
            if (document.hidden) return;
            void navigator.wakeLock
                ?.request('screen')
                .then((l) => (live ? (lock = l) : void l.release()))
                .catch(() => undefined);
        };
        hold();
        document.addEventListener('visibilitychange', hold);
        return () => {
            live = false;
            document.removeEventListener('visibilitychange', hold);
            void lock?.release().catch(() => undefined);
        };
    }, []);

    return (
        <div className="gate-code">
            <div className="gate-qr" role="img" aria-label="Your ticket code for the door" dangerouslySetInnerHTML={{ __html: svg }} />
            <div className="gate-bar" aria-hidden="true">
                <span ref={bar} />
            </div>
            <p>Show this at the door. The code changes every 15 seconds.</p>
        </div>
    );
}
