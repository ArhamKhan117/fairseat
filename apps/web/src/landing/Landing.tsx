// The public landing page: why Fairseat exists, how a drop works, what fans and agents control, how anyone can
// check it, and where to go next. Live figures come from the sellers' public feed; nothing here needs a wallet.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import aqueduct from '../assets/img/aqueduct-900.webp';
import bridge from '../assets/img/bridge-900.webp';
import eye1400 from '../assets/img/eye-clouds-1400.webp';
import eye800 from '../assets/img/eye-clouds-800.webp';
import htBridge from '../assets/img/halftone-bridge.webp';
import htCloudsA from '../assets/img/halftone-clouds-a.webp';
import htCloudsB from '../assets/img/halftone-clouds-b.webp';
import hall from '../assets/img/hall-900.webp';
import library from '../assets/img/library-900.webp';
import satellite from '../assets/img/satellite-860.webp';
import snow1600 from '../assets/img/snow-1600.webp';
import snow900 from '../assets/img/snow-900.webp';
import stars1600 from '../assets/img/stars-1600.webp';
import stars900 from '../assets/img/stars-900.webp';
import temple from '../assets/img/temple-900.webp';
import { badgeChecks, registry, type BadgeVerdict } from '../lib/api';
import { config } from '../lib/config';
import { loadDrops, loadHealth, totals, type Feed, type ServiceHealth } from '../lib/feed';
import { useTitle } from '../lib/useTitle';
import '../styles/landing.css';
import { Chip, CrossBoxes, Pixels, Ruler, Screw, Ticks } from './Deco';
import { SiteFooter } from './Footer';
import { Hero } from './Hero';

const gh = (path: string) => `${config.repo}/blob/main/${path}`;

export function LandingPage() {
    useTitle(undefined);
    const [feed, setFeed] = useState<Feed | undefined>();
    const [health, setHealth] = useState<ServiceHealth[] | undefined>();
    useEffect(() => {
        document.documentElement.dataset.surface = 'landing';
        let live = true;
        void loadDrops().then((f) => live && setFeed(f));
        void loadHealth().then((h) => live && setHealth(h));
        return () => {
            live = false;
            delete document.documentElement.dataset.surface;
        };
    }, []);
    const drops = feed?.drops ?? [];
    return (
        <div className="landing">
            <a className="skip-link" href="#main">
                Skip to content
            </a>
            <Hero drops={drops} health={health} loading={!feed} failed={feed?.failed.map((f) => f.seller) ?? []} />
            <main id="main">
                <Problem />
                <HowItWorks />
                <Fans />
                <Verify totalsText={feed ? `${totals(drops).drawn} drawn drops listed` : undefined} />
                <Agents />
                <CallToAction />
            </main>
            <SiteFooter />
        </div>
    );
}

/* ---------- 01 The problem (blueprint frame) ---------- */

const STACK = ['Verify and Access', 'Agent Registry', 'x402 payments', 'CIS-4 credentials', 'EUDemo stablecoin', 'A2A', 'MCP', 'Sponsored transactions'];

function SectionTab({ children }: { children: ReactNode }) {
    return (
        <div className="bp-tab mono">
            <span>{children}</span>
        </div>
    );
}

function Problem() {
    return (
        <section className="bp" id="problem" aria-labelledby="problem-title">
            <div className="bp-frame">
                <SectionTab>[01 / The problem]</SectionTab>
                <div className="bp-row bp-row-top" aria-hidden="true">
                    <div className="bp-cell bp-cell-chip">
                        <Ticks count={9} className="bp-ticks-a" />
                        <Chip className="bp-chip" />
                        <CrossBoxes count={3} className="bp-cross" />
                        <Ticks count={9} className="bp-ticks-b" />
                    </div>
                    <div className="bp-cell" />
                    <div className="bp-cell bp-cell-img">
                        <img src={htCloudsB} alt="" loading="lazy" decoding="async" />
                    </div>
                </div>
                <div className="bp-row bp-row-main">
                    <div className="bp-side bp-side-left" aria-hidden="true">
                        <img src={htCloudsA} alt="" loading="lazy" decoding="async" />
                    </div>
                    <div className="bp-center">
                        <p className="bp-label mono">[One allowance per identity document per organiser]</p>
                        <h2 id="problem-title" className="bp-title">
                            <span>one document,</span>
                            <span className="dim">one allowance.</span>
                        </h2>
                        <p className="bp-lead">
                            Ticket limits counted per account are limits counted per fake account. Fairseat counts identity documents instead: a fan proves once, privately, with
                            Concordium ID, and every agent that fan runs shares the same allowance.
                        </p>
                        <div className="bp-actions">
                            <a className="l-btn l-btn-ink" href="#how">
                                How it works
                            </a>
                            <a className="l-btn l-btn-line" href={gh('docs/threat-model.md')} target="_blank" rel="noopener noreferrer">
                                Threat model
                            </a>
                        </div>
                    </div>
                    <div className="bp-side bp-side-right" aria-hidden="true">
                        <Screw className="bp-screw" />
                        <Screw className="bp-screw" />
                    </div>
                </div>
                <div className="bp-row bp-row-strip">
                    <p className="bp-strip-label mono">Built on Concordium testnet</p>
                    <div className="bp-marquee" aria-label={`Built with ${STACK.join(', ')}`}>
                        <div className="bp-marquee-track" aria-hidden="true">
                            {[...STACK, ...STACK].map((s, i) => (
                                <span key={i} className="bp-tech mono">
                                    <i />
                                    {s}
                                </span>
                            ))}
                        </div>
                    </div>
                    <div className="bp-cell bp-cell-pixels" aria-hidden="true">
                        <Pixels seed={11} cols={16} rows={8} />
                    </div>
                </div>
                <div className="bp-row bp-row-stats">
                    <div className="bp-cell bp-cell-img dark" aria-hidden="true">
                        <img src={htBridge} alt="" loading="lazy" decoding="async" />
                    </div>
                    <Stat figure="6,345" label="accounts used by five brokers" />
                    <Stat figure="246,407" label="tickets they held" />
                    <div className="bp-cell bp-cell-note">
                        <p className="mono">Source</p>
                        <p>The FTC's 2025 complaint against Live Nation and Ticketmaster alleges both figures.</p>
                        <Chip className="bp-chip-sm" />
                    </div>
                </div>
            </div>
        </section>
    );
}

function Stat({ figure, label }: { figure: string; label: string }) {
    return (
        <div className="bp-cell bp-stat">
            <span className="bp-stat-figure">{figure}</span>
            <span className="bp-stat-label mono">{label}</span>
        </div>
    );
}

/* ---------- 02 How it works ---------- */

const STEPS: { no: string; kicker: string; title: string; body: string; chain: string; img: string; pos?: string }[] = [
    {
        no: '01',
        kicker: 'Prove',
        title: 'Prove once, privately',
        body: 'From the account that owns their agent, or from the Concordium ID App, the fan proves age 18+ and Nordic residence. The organiser keeps a keyed hash of the identity document, never the document.',
        chain: 'Audit record anchored',
        img: hall,
    },
    {
        no: '02',
        kicker: 'Mandate',
        title: "Set the agent's limits",
        body: 'Events, tickets, total spend and an expiry. The fan approves the mandate in their own wallet, its hash is anchored with the fee sponsored, and the agent receives a Fan Pass.',
        chain: 'Mandate hash anchored',
        img: library,
        pos: '70% 50%',
    },
    {
        no: '03',
        kicker: 'Check',
        title: 'Agents check each other',
        body: "The fan's agent makes the seller sign a fresh challenge with its registered agent wallet and pass every Agent Registry badge check. The seller checks the fan's agent the same way.",
        chain: 'Agent Registry badges',
        img: aqueduct,
    },
    {
        no: '04',
        kicker: 'Draw',
        title: 'A draw, not a queue',
        body: 'The organiser commits to a secret before entry opens. After it closes, the secret, the first finalized block after the close and the hash of every entry seed the ranking, which is written on chain in checked pages. Entering early buys nothing, up to 100,000 entries a drop.',
        chain: 'Seed and entries hash on chain',
        img: stars900,
        pos: '30% 50%',
    },
    {
        no: '05',
        kicker: 'Pay',
        title: 'Pay the organiser directly',
        body: "Winners pay over x402 in EUDemo, from the agent's wallet straight to the organiser, with the fee sponsored. The box office reads the transfer back from the node before it issues a ticket.",
        chain: 'Payment hash recorded',
        img: temple,
        pos: '80% 60%',
    },
    {
        no: '06',
        kicker: 'Enter',
        title: 'A ticket that works once',
        body: 'Each ticket is a CIS-4 credential, non-transferable on the registry. The fan shows it on their phone as a code that changes every 15 seconds; staff scan it, never see a name, and the ticket is revoked as admitted. Its key could still be handed over off the platform; returns at face value remove the platform route for touting.',
        chain: 'Revoked at admission',
        img: bridge,
    },
];

function HowItWorks() {
    return (
        <section className="bp bp-how" id="how" aria-labelledby="how-title">
            <div className="bp-frame">
                <SectionTab>[02 / How it works]</SectionTab>
                <div className="bp-row bp-head">
                    <h2 id="how-title" className="bp-h2">
                        From one private proof
                        <br />
                        <span className="dim">to a seat at the door.</span>
                    </h2>
                    <p className="bp-head-note">
                        Six steps, each one recorded or checked on Concordium testnet. The organiser runs the box office agent; the fan's agent does the rest within limits the
                        fan signed.
                    </p>
                </div>
                <ol className="steps-grid">
                    {STEPS.map((s) => (
                        <li key={s.no} className="step-card">
                            <div className="step-img">
                                <img src={s.img} alt="" loading="lazy" decoding="async" style={s.pos ? { objectPosition: s.pos } : undefined} />
                                <span className="step-no mono">{s.no}</span>
                            </div>
                            <div className="step-text">
                                <p className="step-kicker mono">{s.kicker}</p>
                                <h3>{s.title}</h3>
                                <p className="step-body">{s.body}</p>
                                <p className="step-chain mono">
                                    <i aria-hidden="true" />
                                    {s.chain}
                                </p>
                            </div>
                        </li>
                    ))}
                </ol>
                <div className="bp-row step-after">
                    <div className="step-after-img" aria-hidden="true">
                        <img src={snow900} alt="" loading="lazy" decoding="async" />
                    </div>
                    <div className="step-after-text">
                        <p className="step-kicker mono">And after</p>
                        <h3>Returns go to the next fan, leftovers to a last call</h3>
                        <p>
                            A fan who cannot go returns the ticket at face value, the next fan in the draw order gets the seat, and the refund is recorded once on chain. Seats
                            nobody bought become a follow-on drop, run by the organiser's separate last-call agent with its own draw.
                        </p>
                    </div>
                    <div className="step-after-deco" aria-hidden="true">
                        <CrossBoxes count={2} />
                        <Ticks count={7} />
                    </div>
                </div>
            </div>
        </section>
    );
}

/* ---------- 03 Fans stay in charge ---------- */

type Tab = { key: string; label: string; title: string; body: string; features: [string, string][]; img: string; pos: string; card: ReactNode };

const TABS: Tab[] = [
    {
        key: 'mandate',
        label: 'Mandate',
        title: 'Limits the fan signs',
        body: 'The fan approves events, a ticket limit, a spend limit and an expiry in their own wallet. The agent refuses anything outside them, and the seller checks them again at entry and at every reservation. Both checks are code today, not a chain lock.',
        features: [
            ['Events', 'The events the fan allows, or all of them'],
            ['Tickets', 'At most the number approved, in all'],
            ['Spend', 'A total cap in EUDemo'],
            ['Expiry', 'The mandate ends by itself'],
        ],
        img: snow900,
        pos: '70% 40%',
        card: (
            <MockCard title="Mandate" badge="Anchored">
                <MockRow k="Events" v="Denmark vs Sweden" />
                <MockRow k="Tickets" v="at most 2" />
                <MockRow k="Spend" v="30.00 EUDemo" />
                <MockRow k="Expires" v="in 30 days" />
                <MockFoot>Signed from the fan's own account</MockFoot>
            </MockCard>
        ),
    },
    {
        key: 'pass',
        label: 'Fan Pass',
        title: 'One proof, reused privately',
        body: "The attestor issues a Fan Pass credential to a key the fan's agent holds. Each entry proves the pass for a fresh challenge, so later drops need no new reveal of the document.",
        features: [
            ['Age', 'Proved 18 or older'],
            ['Residence', 'A Nordic country'],
            ['Fan id', 'A keyed hash, not the document'],
            ['Agent', 'Bound to one registered agent'],
        ],
        img: hall,
        pos: '50% 50%',
        card: (
            <MockCard title="FairseatFanPass" badge="Active">
                <MockRow k="ageOver18" v="yes" />
                <MockRow k="residence" v="NORDIC" />
                <MockRow k="organiser" v="fairseat-demo" />
                <MockRow k="agentId" v={String(config.agents[2].token)} />
                <MockFoot>CIS-4 registry &lt;13213,0&gt;</MockFoot>
            </MockCard>
        ),
    },
    {
        key: 'seller',
        label: 'Seller check',
        title: 'No impostor sellers',
        body: "Before it enters or pays, the fan's agent asks the seller to sign a fresh challenge with its registered agent wallet and checks its badge in the Agent Registry. An impostor is refused.",
        features: [
            ['Registered', 'In the Concordium Agent Registry'],
            ['Badge', 'Every badge check true'],
            ['Wallet', 'Signs a fresh challenge'],
            ['A2A', 'Discovery over JSON-RPC'],
        ],
        img: aqueduct,
        pos: '50% 50%',
        card: (
            <MockCard title="Seller verified" badge={`Agent ${config.agents[0].token}`}>
                <MockRow k="Role" v="Box office" />
                <MockRow k="Badge" v="valid" />
                <MockRow k="Challenge" v="signed by agent wallet" />
                <MockRow k="Impostor" v="IMPOSTOR_SELLER" mono />
                <MockFoot>Checked before every session</MockFoot>
            </MockCard>
        ),
    },
    {
        key: 'spend',
        label: 'Payment',
        title: 'Money goes one way only',
        body: "The agent's payment client pays only the organiser recorded for the drop on chain, and only the reserved amount. Any other payee or amount is refused before anything is signed.",
        features: [
            ['Payee', 'The on-chain organiser only'],
            ['Amount', 'Exactly the reservation'],
            ['Fee', 'Sponsored by the organiser'],
            ['Proof', 'Read back from the node'],
        ],
        img: temple,
        pos: '85% 60%',
        card: (
            <MockCard title="x402 payment" badge="Finalized">
                <MockRow k="Amount" v="1.00 EUDemo" />
                <MockRow k="To" v="organiser 3sFiUM...CJ1" mono />
                <MockRow k="Fee" v="sponsored" />
                <MockRow k="Ticket" v="issued after the node check" />
                <MockFoot>Agent wallet to organiser, account to account</MockFoot>
            </MockCard>
        ),
    },
];

function MockCard({ title, badge, children }: { title: string; badge: string; children: ReactNode }) {
    return (
        <div className="mock-card" aria-hidden="true">
            <div className="mock-head">
                <span>{title}</span>
                <span className="mock-badge">
                    <i />
                    {badge}
                </span>
            </div>
            <div className="mock-rows">{children}</div>
        </div>
    );
}
function MockRow({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
    return (
        <div className="mock-row">
            <span>{k}</span>
            <span className={mono ? 'mono' : undefined}>{v}</span>
        </div>
    );
}
function MockFoot({ children }: { children: ReactNode }) {
    return <div className="mock-foot mono">{children}</div>;
}

function Fans() {
    const [tab, setTab] = useState(0);
    const t = TABS[tab]!;
    const onKey = (e: React.KeyboardEvent) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const next = (tab + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
        setTab(next);
        document.getElementById(`fans-tab-${TABS[next]!.key}`)?.focus();
    };
    return (
        <section className="fans" id="fans" aria-labelledby="fans-title">
            <div className="fans-frame">
                <div className="fans-hero">
                    <img src={eye1400} srcSet={`${eye800} 800w, ${eye1400} 1400w`} sizes="(max-width: 900px) 100vw, 1400px" alt="" loading="lazy" decoding="async" />
                </div>
                <div className="fans-intro">
                    <p className="fans-kicker">
                        <i aria-hidden="true" />
                        <span>Built for Concordium's Danish ice hockey ticketing pilot</span>
                        <i aria-hidden="true" />
                    </p>
                    <h2 id="fans-title" className="fans-title">
                        Your agent buys.
                        <br />
                        You set the rules.
                    </h2>
                </div>
                <div className="fans-strip mono" aria-hidden="true">
                    {['Mandate', 'Fan Pass', 'Seller check', 'Spend cap', 'Payee allowlist', 'Door proof'].map((s) => (
                        <span key={s}>{s}</span>
                    ))}
                </div>
                <div className="fans-body">
                    <div className="fans-copy">
                        <div className="fans-tabs" role="tablist" aria-label="What the fan controls" onKeyDown={onKey}>
                            {TABS.map((x, i) => (
                                <button
                                    key={x.key}
                                    id={`fans-tab-${x.key}`}
                                    type="button"
                                    role="tab"
                                    aria-selected={i === tab}
                                    aria-controls="fans-panel"
                                    tabIndex={i === tab ? 0 : -1}
                                    onClick={() => setTab(i)}
                                >
                                    {x.label}
                                </button>
                            ))}
                        </div>
                        <div id="fans-panel" role="tabpanel" aria-labelledby={`fans-tab-${t.key}`} className="fans-panel">
                            <h3 className="fans-h3">{t.title}</h3>
                            <p className="fans-p">{t.body}</p>
                            <ul className="fans-features">
                                {t.features.map(([k, v]) => (
                                    <li key={k}>
                                        <span className="fans-fk">
                                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                                                <circle cx="8" cy="8" r="6" />
                                                <path d="M5.5 8.2l1.7 1.7 3.4-3.6" />
                                            </svg>
                                            {k}
                                        </span>
                                        <span className="fans-fv">{v}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                    <div className="fans-visual">
                        <img key={t.key} src={t.img} alt="" loading="lazy" decoding="async" style={{ objectPosition: t.pos }} />
                        {t.card}
                    </div>
                </div>
            </div>
        </section>
    );
}

/* ---------- 04 Verify ---------- */

function Verify({ totalsText }: { totalsText?: string }) {
    const checks = [
        { title: 'Draw recompute', body: "Rebuild any drop's seed, entries hash and ranking from chain data, in your browser.", to: '/drops', label: 'Pick a drop' },
        { title: 'Payment reconcile', body: 'Match every issued ticket to exactly one EUDemo transfer to the organiser.', to: '/reconcile', label: 'Reconcile' },
        { title: 'Verifiable build', body: 'The deployed drops contract matches its published source archive, byte for byte.', href: gh('contracts/drops/SPEC.md'), label: 'Read the spec' },
        { title: 'Agent badges', body: 'Every agent is registered, has its own wallet and passes each badge check.', to: '/status', label: 'See status' },
    ];
    return (
        <section className="verify" id="verify" aria-labelledby="verify-title">
            <Ruler className="verify-ruler left" marks={14} />
            <Ruler className="verify-ruler right" marks={14} />
            <div className="verify-inner">
                <div className="verify-art">
                    <img src={satellite} alt="" width={860} height={470} loading="lazy" decoding="async" />
                </div>
                <div className="verify-row">
                    <div>
                        <p className="verify-kicker mono">Verify / Testnet / {totalsText ?? 'Online'}</p>
                        <h2 id="verify-title" className="verify-title">
                            Fairness you can
                            <br />
                            check from <span>orbit.</span>
                        </h2>
                    </div>
                    <div className="verify-side">
                        <p>
                            The draw, the payments and the tickets can be checked against Concordium testnet with no keys: in this site, or with one command from
                            the repository. What still rests on the organiser is written down in the threat model.
                        </p>
                        <div className="verify-actions">
                            <Link className="l-btn l-btn-mono" to="/drops">
                                Recompute a draw
                            </Link>
                            <a className="l-btn l-btn-dash" href={gh('scripts/verify.ts')} target="_blank" rel="noopener noreferrer">
                                pnpm verify
                            </a>
                        </div>
                    </div>
                </div>
                <div className="verify-checks">
                    {checks.map((c) => (
                        <div key={c.title} className="verify-check">
                            <h3>{c.title}</h3>
                            <p>{c.body}</p>
                            {c.to ? (
                                <Link to={c.to} className="mono">
                                    {c.label} <span aria-hidden="true">-&gt;</span>
                                </Link>
                            ) : (
                                <a href={c.href} target="_blank" rel="noopener noreferrer" className="mono">
                                    {c.label} <span aria-hidden="true">-&gt;</span>
                                </a>
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </section>
    );
}

/* ---------- 05 For agents ---------- */

const SNIPPETS: Record<string, { label: string; lines: string[] }> = {
    mcp: {
        label: 'MCP',
        lines: [
            '# set up your own agent, then add it to Claude Code',
            `npx -y ${config.fanAgentPackage} setup`,
            'claude mcp add fairseat-fan -- \\',
            `  npx -y ${config.fanAgentPackage}`,
            '',
            '# tools',
            'fairseat_status   request_fan_pass   collect_fan_pass',
            'find_drops        enter_drop         check_draw',
            'buy_tickets       show_tickets       return_ticket',
            'door_proof        ticket_to_phone    auto_mode',
        ],
    },
    a2a: {
        label: 'A2A',
        lines: [
            '# discovery and reads over A2A (JSON-RPC 2.0)',
            `curl -s ${config.boxOfficeUrl}/a2a \\`,
            "  -H 'content-type: application/json' -d '{",
            '    "jsonrpc": "2.0", "id": 1, "method": "message/send",',
            '    "params": { "message": { "role": "user", "messageId": "m1",',
            '      "parts": [{ "kind": "data", "data": { "action": "list_drops" } }]',
            "  } } }'",
        ],
    },
    http: {
        label: 'Signed HTTP',
        lines: [
            '# every agent request carries a signature from its agent wallet',
            'x-fairseat-agent: base64url({ tokenId, ts, nonce, sig })',
            '',
            '# sig signs, with the registered agent wallet:',
            'fairseat/agent-auth/v2|<tokenId>|<ts>|<nonce>|<METHOD>|<host>|<path>|<sha256(body)>',
            '',
            '# refusals carry stable codes',
            'ALLOWANCE_SHARED  IMPOSTOR_SELLER  MANDATE_EXPIRED  PAYMENT_MISMATCH',
        ],
    },
};

function useInView<T extends Element>() {
    const ref = useRef<T>(null);
    const [seen, setSeen] = useState(false);
    useEffect(() => {
        const el = ref.current;
        if (!el || seen) return;
        const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '200px' });
        io.observe(el);
        return () => io.disconnect();
    }, [seen]);
    return [ref, seen] as const;
}

function Agents() {
    const [tab, setTab] = useState<keyof typeof SNIPPETS>('mcp');
    const [ref, seen] = useInView<HTMLDivElement>();
    const [verdicts, setVerdicts] = useState<Record<string, BadgeVerdict | 'error'>>({});
    useEffect(() => {
        if (!seen) return;
        for (const a of config.agents) {
            registry.checkBadge(a.badge).then(
                (v) => setVerdicts((s) => ({ ...s, [a.badge]: v })),
                () => setVerdicts((s) => ({ ...s, [a.badge]: 'error' })),
            );
        }
    }, [seen]);
    const snippet = SNIPPETS[tab]!;
    return (
        <section className="agents" id="agents" aria-labelledby="agents-title">
            <picture className="agents-bg" aria-hidden="true">
                <img src={stars1600} srcSet={`${stars900} 900w, ${stars1600} 1600w`} sizes="100vw" alt="" loading="lazy" decoding="async" />
            </picture>
            <div className="agents-inner">
                <div className="agents-head">
                    <p className="agents-kicker mono">[05 / For agents]</p>
                    <h2 id="agents-title" className="agents-title">
                        Built for agents.
                        <br />
                        <span>Checked by agents.</span>
                    </h2>
                    <p className="agents-lead">
                        Any agent registered in Concordium's Agent Registry can take part through the MCP server, A2A or the signed HTTP API. Each one acts for one fan, inside
                        that fan's mandate, and shares that fan's allowance.
                    </p>
                    <div className="agents-links mono">
                        <a href={gh('AGENTS.md')} target="_blank" rel="noopener noreferrer">
                            AGENTS.md
                        </a>
                        <a href={gh('agents/fan-agent/SKILL.md')} target="_blank" rel="noopener noreferrer">
                            SKILL.md
                        </a>
                        <a href={gh('llms.txt')} target="_blank" rel="noopener noreferrer">
                            llms.txt
                        </a>
                    </div>
                </div>
                <div className="agents-grid">
                    <div className="term">
                        <div className="term-bar">
                            <span className="term-dots" aria-hidden="true">
                                <i />
                                <i />
                                <i />
                            </span>
                            <div className="term-tabs" role="tablist" aria-label="Ways in">
                                {Object.entries(SNIPPETS).map(([k, v]) => (
                                    <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k as keyof typeof SNIPPETS)}>
                                        {v.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                        <pre className="term-body mono" role="tabpanel">
                            {snippet.lines.map((l, i) => (
                                <span key={i} className={l.startsWith('#') ? 'c' : undefined}>
                                    {l || ' '}
                                    {'\n'}
                                </span>
                            ))}
                        </pre>
                    </div>
                    <div className="agent-list" ref={ref}>
                        <p className="agent-list-head mono">
                            <span>Registered agents</span>
                            <span>Badge</span>
                        </p>
                        {config.agents.map((a) => {
                            const v = verdicts[a.badge];
                            const checks = v && v !== 'error' ? badgeChecks(v) : undefined;
                            return (
                                <a key={a.token} className="agent-row" href={a.card} target="_blank" rel="noopener noreferrer">
                                    <span className="agent-token mono">{a.token}</span>
                                    <span className="agent-who">
                                        <b>{a.role}</b>
                                        <span>{a.detail}</span>
                                    </span>
                                    <span className={`agent-badge mono${v === undefined ? '' : v !== 'error' && v.badge_valid ? ' ok' : ' bad'}`}>
                                        {v === undefined ? 'checking' : v === 'error' ? 'unreachable' : v.badge_valid ? `valid ${checks!.passed}/${checks!.total}` : 'invalid'}
                                    </span>
                                </a>
                            );
                        })}
                    </div>
                </div>
            </div>
        </section>
    );
}

/* ---------- Call to action ---------- */

function CallToAction() {
    return (
        <section className="cta" aria-labelledby="cta-title">
            <img className="cta-bg" src={snow1600} srcSet={`${snow900} 900w, ${snow1600} 1600w`} sizes="100vw" alt="" loading="lazy" decoding="async" />
            <div className="cta-inner">
                <p className="mono cta-kicker">[06 / Try it]</p>
                <h2 id="cta-title" className="cta-title">Run a drop on testnet.</h2>
                <p className="cta-lead">Connect a Concordium wallet to see your tickets, approve a mandate for your agent, or create a drop as an organiser.</p>
                <div className="cta-actions">
                    <Link className="l-btn l-btn-light" to="/dashboard">
                        Open dashboard
                    </Link>
                    <Link className="l-btn l-btn-ghost-light" to="/drops">
                        Browse drops
                    </Link>
                </div>
            </div>
        </section>
    );
}
