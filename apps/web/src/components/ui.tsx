// Shared building blocks: hashes with explorer links, pills, notices, facts, stats and loading or empty states.
import { useState, type CSSProperties, type ReactNode } from 'react';
import { ApiError } from '../lib/api';
import { explorer } from '../lib/explorer';
import { shortHash } from '../lib/format';
import { explainReason } from '../lib/reasons';
import { WalletError } from '../lib/wallet';
import { Icon, type IconName } from './Icon';

export type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'neutral';

export function Pill({ tone = 'neutral', icon, children }: { tone?: Tone; icon?: IconName; children: ReactNode }) {
    return (
        <span className={`pill tone-${tone}`}>
            {icon && <Icon name={icon} />}
            {children}
        </span>
    );
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <button
            type="button"
            className={`icon-btn${copied ? ' copied' : ''}`}
            title={copied ? 'Copied' : label}
            aria-label={copied ? 'Copied' : label}
            onClick={() => {
                void navigator.clipboard?.writeText(value).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1400);
                });
            }}
        >
            <Icon name={copied ? 'check' : 'copy'} />
        </button>
    );
}

/**
 * A hash or address in monospace, shortened, with the full value on hover, a copy button and, when it is on chain,
 * a CCDExplorer link (`href`).
 */
export function Hash({ value, href, head = 8, tail = 6, full = false, copy = true }: { value: string; href?: string | null; head?: number; tail?: number; full?: boolean; copy?: boolean }) {
    const text = full ? value : shortHash(value, head, tail);
    return (
        <span className="hash" title={value}>
            {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                    {text}
                </a>
            ) : (
                <span className="value">{text}</span>
            )}
            {href && <Icon name="external" className="ext" />}
            {copy && <CopyButton value={value} />}
        </span>
    );
}

/** A contract instance as <index,subindex>, linked to CCDExplorer. */
export function ContractLink({ index, subindex = 0 }: { index: bigint | number | string; subindex?: bigint | number | string }) {
    return (
        <span className="hash">
            <a href={explorer.instance(index, subindex)} target="_blank" rel="noopener noreferrer">
                {`<${index},${subindex}>`}
            </a>
            <Icon name="external" className="ext" />
        </span>
    );
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
    return (
        <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
        </a>
    );
}

export function Notice({ tone = 'info', title, children, icon }: { tone?: Tone; title?: ReactNode; children?: ReactNode; icon?: IconName }) {
    const glyph: IconName = icon ?? (tone === 'ok' ? 'check' : tone === 'bad' || tone === 'warn' ? 'alert' : 'info');
    return (
        <div className={`notice ${tone}`} role={tone === 'bad' ? 'alert' : undefined}>
            <Icon name={glyph} />
            <div className="notice-body">
                {title && <div className="notice-title">{title}</div>}
                {children && <div>{children}</div>}
            </div>
        </div>
    );
}

/** Our own transport messages already name the service and URL, so they read better than the generic text. */
const SELF_EXPLAINING = new Set(['UNREACHABLE', 'TIMEOUT', 'BAD_RESPONSE']);

/** Renders any error from a service or the wallet with its reason code and a plain explanation. */
export function ErrorNotice({ error, title, action }: { error: unknown; title?: string; action?: ReactNode }) {
    const code = error instanceof ApiError || error instanceof WalletError ? error.code : undefined;
    const raw = error instanceof Error ? error.message : String(error ?? 'Something went wrong.');
    const plain = code && !SELF_EXPLAINING.has(code) ? explainReason(code) : undefined;
    const service = error instanceof ApiError ? error.service : error instanceof WalletError ? 'wallet' : undefined;
    const heading = title ?? (service ? `The ${service} refused or failed` : 'Something went wrong');
    return (
        <Notice
            tone="bad"
            title={
                <span className="row" style={{ gap: 8 }}>
                    <span>{heading}</span>
                    {code && <span className="code-pill">{code}</span>}
                </span>
            }
        >
            <div style={{ display: 'grid', gap: 6 }}>
                <span>{plain ?? raw}</span>
                {plain && raw && raw !== plain && <span className="detail">{raw}</span>}
                {action}
            </div>
        </Notice>
    );
}

export function Loading({ label = 'Loading...' }: { label?: string }) {
    return (
        <div className="loading" role="status">
            <Icon name="spinner" />
            <span>{label}</span>
        </div>
    );
}

export function Empty({ title, children, image, icon }: { title: string; children?: ReactNode; image?: string; icon?: IconName }) {
    return (
        <div className="empty">
            {image ? <img src={image} alt="" /> : icon ? <Icon name={icon} className="icon-lg" /> : null}
            <h3>{title}</h3>
            {children && <div className="muted">{children}</div>}
        </div>
    );
}

export type Fact = { label: ReactNode; value: ReactNode; hidden?: boolean };

export function Facts({ items }: { items: Fact[] }) {
    return (
        <dl className="facts">
            {items
                .filter((f) => !f.hidden)
                .map((f, i) => (
                    <div key={i}>
                        <dt>{f.label}</dt>
                        <dd>{f.value}</dd>
                    </div>
                ))}
        </dl>
    );
}

export function Stats({ items }: { items: { label: string; value: number | string | undefined }[] }) {
    // Columns that divide the count evenly, so the grid never ends with empty cells (narrow screens use two).
    const cols = [4, 5, 3].find((c) => items.length % c === 0) ?? Math.min(4, items.length);
    return (
        <div className="stats" style={{ '--stats-cols': cols } as CSSProperties}>
            {items.map((s) => (
                <div className="stat" key={s.label}>
                    <span className="value">{s.value === undefined ? '-' : typeof s.value === 'number' ? s.value.toLocaleString('en-GB') : s.value}</span>
                    <span className="label">{s.label}</span>
                </div>
            ))}
        </div>
    );
}

export type ProgressItem = { label: ReactNode; state: 'done' | 'active' | 'todo' | 'failed' };

export function Progress({ items }: { items: ProgressItem[] }) {
    return (
        <ul className="progress">
            {items.map((p, i) => (
                <li key={i} className={p.state}>
                    <Icon name={p.state === 'done' ? 'check' : p.state === 'active' ? 'spinner' : p.state === 'failed' ? 'x' : 'circle'} />
                    <span>{p.label}</span>
                </li>
            ))}
        </ul>
    );
}

export type StepState = 'pending' | 'active' | 'done' | 'error';

export function Step({ n, title, state, badge, children }: { n: number; title: ReactNode; state: StepState; badge?: ReactNode; children?: ReactNode }) {
    return (
        <section className={`step is-${state}`} aria-current={state === 'active' ? 'step' : undefined}>
            <div className="step-num">{state === 'done' ? <Icon name="check" /> : state === 'error' ? <Icon name="x" /> : n}</div>
            <div className="step-head">
                <h3 className="step-title">{title}</h3>
                {badge}
            </div>
            {children && <div className="step-body">{children}</div>}
        </section>
    );
}
