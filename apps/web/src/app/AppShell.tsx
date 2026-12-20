// The dashboard window: sidebar navigation, a top bar with the page title and the wallet, and the page itself.
// Connecting a wallet is the sign-in; public pages (drops, draw recompute, reconcile, status) never require it.
import { createContext, Suspense, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { Icon, type IconName } from '../components/Icon';
import { Logo } from '../components/Logo';
import { CopyButton, ErrorNotice, Loading } from '../components/ui';
import { config } from '../lib/config';
import { explorer } from '../lib/explorer';
import { loadDrops, totals, type Feed } from '../lib/feed';
import { shortHash } from '../lib/format';
import { useTheme, type ThemeChoice } from '../lib/theme';
import { useAsync, type AsyncState } from '../lib/useAsync';
import { useWallet } from '../lib/useWallet';
import { restoreWalletForWeb } from '../lib/wallet';
import '../styles/app.css';

/* ---------- Shared feed for the shell and the overview ---------- */

type FeedState = AsyncState<Feed> & { reload: () => void };
const FeedContext = createContext<FeedState | undefined>(undefined);
export function useFeed(): FeedState {
    const v = useContext(FeedContext);
    if (!v) throw new Error('useFeed outside the dashboard');
    return v;
}

/* ---------- Connect dialog (shared, opened from anywhere in the dashboard) ---------- */

const ConnectContext = createContext<() => void>(() => undefined);
export const useConnectDialog = () => useContext(ConnectContext);

type NavItem = { to: string; label: string; icon: IconName; end?: boolean; count?: number };

function routeMeta(pathname: string): { crumbs: [string, string]; title: string } {
    const seg = pathname.split('/').filter(Boolean);
    switch (seg[0]) {
        case 'dashboard':
            return { crumbs: ['Workspace', 'Testnet'], title: 'Overview' };
        case 'drops':
            return seg[1] ? { crumbs: ['Workspace', 'Drops'], title: `Drop ${seg[1]}` } : { crumbs: ['Workspace', 'Testnet'], title: 'Drops' };
        case 'fan':
            return { crumbs: ['Workspace', 'Fan'], title: 'My tickets' };
        case 'agents':
            return { crumbs: ['Workspace', 'Agents'], title: 'Agents' };
        case 'enrol':
            return { crumbs: ['Workspace', 'Fan'], title: 'Enrol your agent' };
        case 'setup':
            return { crumbs: ['Workspace', 'Agents'], title: 'Set up your agent' };
        case 'organiser':
            return { crumbs: ['Organiser', 'Console'], title: 'Organiser console' };
        case 'door':
            return { crumbs: ['Organiser', 'Door'], title: seg[1] ? `Door check, drop ${seg[1]}` : 'Door check' };
        case 'reconcile':
            return { crumbs: ['Organiser', 'Payments'], title: seg[1] ? `Reconcile drop ${seg[1]}` : 'Reconcile' };
        case 'status':
            return { crumbs: ['System', 'Testnet'], title: 'Status' };
        default:
            return { crumbs: ['Workspace', 'Testnet'], title: 'Not found' };
    }
}

export function AppShell() {
    const { pathname } = useLocation();
    const feed = useAsync(() => loadDrops(), []);
    const [menuOpen, setMenuOpen] = useState(false);
    const [connectOpen, setConnectOpen] = useState(false);
    const openConnect = useCallback(() => setConnectOpen(true), []);
    const closeConnect = useCallback(() => setConnectOpen(false), []);
    const meta = routeMeta(pathname);
    useEffect(() => {
        void restoreWalletForWeb();
    }, []);
    useEffect(() => {
        setMenuOpen(false);
        document.querySelector('.main')?.scrollTo?.(0, 0);
        window.scrollTo(0, 0);
    }, [pathname]);

    const drops = feed.data?.drops;
    const nav: { label: string; items: NavItem[] }[] = [
        {
            label: 'Workspace',
            items: [
                { to: '/dashboard', label: 'Overview', icon: 'home', end: true },
                { to: '/drops', label: 'Drops', icon: 'list', count: drops?.length },
                { to: '/fan', label: 'My tickets', icon: 'ticket' },
                { to: '/agents', label: 'Agents', icon: 'bot', count: config.agents.length },
            ],
        },
        {
            label: 'Organiser',
            items: [
                { to: '/organiser', label: 'Create a drop', icon: 'plus' },
                { to: '/door', label: 'Door check', icon: 'door' },
                { to: '/reconcile', label: 'Reconcile', icon: 'scale' },
            ],
        },
        { label: 'System', items: [{ to: '/status', label: 'Status', icon: 'pulse' }] },
    ];

    return (
        <FeedContext.Provider value={feed}>
            <ConnectContext.Provider value={openConnect}>
                <div className="app-bg">
                    <a className="skip-link" href="#page">
                        Skip to content
                    </a>
                    <div className="app">
                        {menuOpen && <div className="side-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
                        <aside className={`side${menuOpen ? ' open' : ''}`} aria-label="Dashboard">
                            <div className="side-top">
                                <Logo size={26} />
                                <button type="button" className="icon-square top-menu" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                                    <Icon name="x" />
                                </button>
                            </div>
                            {nav.map((g) => (
                                <div key={g.label}>
                                    <p className="side-label">{g.label}</p>
                                    <nav className="side-nav" aria-label={g.label}>
                                        {g.items.map((i) => (
                                            <NavLink key={i.to} to={i.to} end={i.end}>
                                                <Icon name={i.icon} />
                                                {i.label}
                                                {i.count !== undefined && <span className="side-count">{i.count}</span>}
                                            </NavLink>
                                        ))}
                                    </nav>
                                </div>
                            ))}
                            <SideFoot feed={feed.data} />
                        </aside>
                        <div className="main">
                            <header className="top">
                                <button type="button" className="icon-square top-menu" aria-label="Open menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
                                    <Icon name="menu" />
                                </button>
                                <div className="top-title">
                                    <div className="crumbs" aria-hidden="true">
                                        <span>{meta.crumbs[0]}</span>
                                        <span>/</span>
                                        <span>{meta.crumbs[1]}</span>
                                    </div>
                                    <h1>{meta.title}</h1>
                                </div>
                                <div className="top-actions">
                                    <Link to="/" className="icon-square hide-sm" aria-label="Fairseat home page" title="Home page">
                                        <Icon name="grid" />
                                    </Link>
                                    <Link to="/organiser" className="btn btn-primary hide-sm">
                                        <Icon name="plus" /> New drop
                                    </Link>
                                    <AccountButton onConnect={openConnect} />
                                </div>
                            </header>
                            <main className="content" id="page">
                                <ErrorBoundary key={pathname}>
                                    <Suspense fallback={<Loading label="Loading..." />}>
                                        <Outlet />
                                    </Suspense>
                                </ErrorBoundary>
                            </main>
                            <footer className="content-foot">
                                <span>Concordium testnet only, with test tokens and no real funds.</span>
                                <span className="spacer" />
                                <Link to="/">Home</Link>
                                <a href={config.demoVideo} target="_blank" rel="noopener noreferrer">
                                    Demo video
                                </a>
                                <a href={config.repo} target="_blank" rel="noopener noreferrer">
                                    Source
                                </a>
                                <a href={config.x} target="_blank" rel="noopener noreferrer">
                                    X
                                </a>
                            </footer>
                        </div>
                    </div>
                    {connectOpen && <ConnectDialog onClose={closeConnect} />}
                </div>
            </ConnectContext.Provider>
        </FeedContext.Provider>
    );
}

function SideFoot({ feed }: { feed: Feed | undefined }) {
    const [theme, setTheme] = useTheme();
    // The same totals as the overview: scale-test drops (synthetic entries) are left out.
    const t = feed ? totals(feed.drops) : undefined;
    const seats = t?.seats ?? 0;
    const sold = t?.sold ?? 0;
    const choices: [ThemeChoice, string][] = [
        ['light', 'Light'],
        ['dark', 'Dark'],
        ['system', 'Auto'],
    ];
    return (
        <div className="side-foot">
            <div className="side-card">
                <div className="side-card-head">
                    <span>Seats sold</span>
                    <span>{seats ? `${Math.round((sold / seats) * 100)}%` : '-'}</span>
                </div>
                <div className="side-card-value">
                    {feed ? sold : '-'} <small>/ {feed ? seats : '-'}</small>
                </div>
                <div className="dots-bar" aria-hidden="true">
                    <span style={{ width: `${seats ? (sold / seats) * 100 : 0}%` }} />
                </div>
                <p>Across every listed drop at both sellers</p>
            </div>
            <div className="theme-switch" role="group" aria-label="Theme">
                {choices.map(([k, label]) => (
                    <button key={k} type="button" aria-pressed={theme === k} onClick={() => setTheme(k)}>
                        {label}
                    </button>
                ))}
            </div>
        </div>
    );
}

function AccountButton({ onConnect }: { onConnect: () => void }) {
    const { session, disconnect } = useWallet();
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) return;
        const close = (e: MouseEvent | KeyboardEvent) => {
            if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', close);
        document.addEventListener('keydown', close);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('keydown', close);
        };
    }, [open]);
    if (!session)
        return (
            <button type="button" className="btn btn-secondary" onClick={onConnect}>
                <Icon name="wallet" /> Connect wallet
            </button>
        );
    return (
        <div style={{ position: 'relative' }} ref={ref}>
            <button type="button" className={`account-chip${session.onTestnet ? '' : ' warn'}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                <span className="dot" aria-hidden="true" />
                {session.onTestnet ? shortHash(session.account, 4, 4) : 'Not on testnet'}
            </button>
            {open && (
                <div className="popover" role="dialog" aria-label="Connected wallet">
                    <span className="popover-head">{session.label}</span>
                    <div className="row" style={{ gap: 6 }}>
                        <a className="mono small" href={explorer.account(session.account)} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--ink)' }}>
                            {shortHash(session.account, 10, 8)}
                        </a>
                        <CopyButton value={session.account} label="Copy address" />
                    </div>
                    <span className={`status-dot ${session.onTestnet ? 'ok' : 'bad'}`} style={{ justifySelf: 'start' }}>
                        <i />
                        {session.onTestnet ? 'Concordium testnet' : 'Wrong network: switch the wallet to testnet'}
                    </span>
                    <div className="row">
                        <Link className="btn btn-secondary btn-sm" to="/fan" onClick={() => setOpen(false)}>
                            <Icon name="ticket" /> My tickets
                        </Link>
                        <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                                disconnect();
                                setOpen(false);
                            }}
                        >
                            <Icon name="logout" /> Disconnect
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

function ConnectDialog({ onClose }: { onClose: () => void }) {
    const { connect, connecting, error, session } = useWallet();
    const first = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        first.current?.focus();
        const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
        document.addEventListener('keydown', esc);
        return () => document.removeEventListener('keydown', esc);
    }, [onClose]);
    useEffect(() => {
        if (session) onClose();
    }, [session, onClose]);
    return (
        <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
            <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="connect-title">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h2 id="connect-title">Connect a wallet</h2>
                    <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
                        <Icon name="x" />
                    </button>
                </div>
                <p className="muted small">Your wallet is your sign-in. Fairseat never asks for a password and only uses Concordium testnet.</p>
                <div style={{ display: 'grid', gap: 10 }}>
                    <Choice kind="web" icon="wallet" title="Concordium Wallet for Web" body="The browser extension, switched to Testnet" connecting={connecting} onPick={connect} btnRef={first} />
                    <Choice kind="mobile" icon="phone" title="Concordium mobile wallet" body="Over WalletConnect: scan a QR code, or open the app on a phone" connecting={connecting} onPick={connect} />
                </div>
                {!!error && (
                    <ErrorNotice
                        error={error.error}
                        title={error.kind === 'web' ? 'Could not connect Wallet for Web' : 'Could not connect the mobile wallet'}
                        action={
                            <span className="small">
                                {error.kind === 'web'
                                    ? 'Install Concordium Wallet for Web in Chrome, switch it to Testnet, unlock it and try again.'
                                    : 'Open the Concordium mobile wallet on testnet and try again.'}
                            </span>
                        }
                    />
                )}
            </div>
        </div>
    );
}

function Choice({
    kind,
    icon,
    title,
    body,
    connecting,
    onPick,
    btnRef,
}: {
    kind: 'web' | 'mobile';
    icon: IconName;
    title: string;
    body: ReactNode;
    connecting: 'web' | 'mobile' | undefined;
    onPick: (kind: 'web' | 'mobile') => unknown;
    btnRef?: React.Ref<HTMLButtonElement>;
}) {
    return (
        <button ref={btnRef} type="button" className="choice" disabled={!!connecting} onClick={() => void onPick(kind)}>
            <span className="choice-icon">
                <Icon name={connecting === kind ? 'spinner' : icon} />
            </span>
            <span>
                <b>{title}</b>
                <span>{body}</span>
            </span>
            <Icon name="chevron" />
        </button>
    );
}
