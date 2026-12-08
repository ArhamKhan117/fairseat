// The site footer: paper, dashed column rules and an engraved mountain range. The rules sit at the same
// fractions of the width as the columns, and the mountains' sky is transparent, so the rules run down until
// they meet the ridge line.
import { Link } from 'react-router-dom';
import m1920 from '../assets/img/mountains-1920.webp';
import m960 from '../assets/img/mountains-960.webp';
import { Logo } from '../components/Logo';
import { config } from '../lib/config';

const gh = (path: string) => `${config.repo}/blob/main/${path}`;

type FooterLink = { label: string; to?: string; href?: string };

const COLUMNS: { title: string; links: FooterLink[] }[] = [
    {
        title: 'Product',
        links: [
            { label: 'Dashboard', to: '/dashboard' },
            { label: 'Drops', to: '/drops' },
            { label: 'My tickets', to: '/fan' },
            { label: 'Organiser console', to: '/organiser' },
        ],
    },
    {
        title: 'Verify',
        links: [
            { label: 'Recompute a draw', to: '/drops' },
            { label: 'Reconcile payments', to: '/reconcile' },
            { label: 'Status and agents', to: '/status' },
            { label: 'Threat model', href: gh('docs/threat-model.md') },
        ],
    },
    {
        title: 'Resources',
        links: [
            { label: 'Demo video', href: config.demoVideo },
            { label: 'Source code', href: config.repo },
            { label: 'AGENTS.md', href: gh('AGENTS.md') },
            { label: 'llms.txt', href: gh('llms.txt') },
            { label: 'Agent Cards', href: `${config.site}/agents/box-office/card-v3.json` },
            { label: 'X @UseFairseat', href: config.x },
        ],
    },
];

export function SiteFooter() {
    return (
        <footer className="qed" aria-labelledby="footer-title">
            <h2 id="footer-title" className="sr-only">
                Fairseat
            </h2>
            <div className="qed-rules" aria-hidden="true">
                <i style={{ left: '4.43%' }} />
                <i style={{ left: '27.19%' }} />
                <i style={{ left: '50%' }} />
                <i style={{ left: '72.76%' }} />
                <i style={{ left: '95.57%' }} />
                <b />
            </div>
            <div className="qed-cols">
                <div className="qed-col qed-brand">
                    <Logo size={34} className="qed-logo" />
                    <p>Fair ticket drops for fans and their AI agents</p>
                    <p className="qed-copy">Concordium testnet</p>
                </div>
                {COLUMNS.map((c) => (
                    <nav key={c.title} className="qed-col" aria-label={c.title}>
                        <h3>{c.title}</h3>
                        <ul>
                            {c.links.map((l) => (
                                <li key={l.label}>
                                    {l.to ? (
                                        <Link to={l.to}>{l.label}</Link>
                                    ) : (
                                        <a href={l.href} target="_blank" rel="noopener noreferrer">
                                            {l.label}
                                        </a>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </nav>
                ))}
            </div>
            <img className="qed-mountains" src={m1920} srcSet={`${m960} 960w, ${m1920} 1920w`} sizes="100vw" width={1920} height={957} alt="" loading="lazy" decoding="async" />
        </footer>
    );
}
