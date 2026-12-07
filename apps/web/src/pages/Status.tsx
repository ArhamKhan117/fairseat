// Status: service health, contract addresses and the Agent Registry badge verdicts of both agents.
import { Icon } from '../components/Icon';
import { ContractLink, ErrorNotice, ExternalLink, Facts, Hash, Loading, Notice, Pill } from '../components/ui';
import { attestor, boxOffice, drawService, lastCall, probeReachable, registry, type BadgeVerdict } from '../lib/api';
import { lastFinalized } from '../lib/chain';
import { config } from '../lib/config';
import { explorer } from '../lib/explorer';
import { useAsync } from '../lib/useAsync';
import { useTitle } from '../lib/useTitle';

type Health<T> = { reachable: true; body: T } | { reachable: false; blockedByCors: boolean; error: unknown };

async function health<T>(fn: () => Promise<T>, url: string): Promise<Health<T>> {
    try {
        return { reachable: true, body: await fn() };
    } catch (error) {
        return { reachable: false, blockedByCors: await probeReachable(url), error };
    }
}

export function StatusPage() {
    useTitle('Status');
    const att = useAsync(() => health(attestor.health, `${config.attestorUrl}/health`), []);
    const box = useAsync(() => health(boxOffice.health, `${config.boxOfficeUrl}/health`), []);
    const lc = useAsync(() => health(lastCall.health, `${config.lastCallUrl}/health`), []);
    const drw = useAsync(() => health(drawService.health, `${config.drawUrl}/health`), []);
    const node = useAsync(() => lastFinalized(), []);
    const reloadAll = () => {
        att.reload();
        box.reload();
        lc.reload();
        drw.reload();
        node.reload();
    };

    const boxContract = box.data?.reachable ? box.data.body.contract : undefined;
    const fanPassRegistry = att.data?.reachable ? att.data.body.registry : undefined;
    const dropsMismatch = config.dropsContract && boxContract && config.dropsContract.index.toString() !== boxContract;
    // A hosted build that still points at localhost services only works on the developer's own machine.
    const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u);
    const hosted = !isLocal(window.location.origin);
    const localServices = [config.attestorUrl, config.boxOfficeUrl, config.lastCallUrl, config.drawUrl].filter(isLocal);

    return (
        <div className="wrap">
            <div className="page-head">
                <div className="row">
                    <span className="eyebrow">Status</span>
                    <span className="spacer" />
                    <button type="button" className="btn btn-ghost btn-sm" onClick={reloadAll}>
                        <Icon name="refresh" /> Check again
                    </button>
                </div>
                <h1>Services, contracts and agents</h1>
                <p className="muted">Everything here runs on Concordium testnet. Each check runs from your browser.</p>
            </div>

            {hosted && localServices.length > 0 && (
                <div style={{ marginBottom: 20 }}>
                    <Notice tone="warn" title="This deployment points at services on localhost">
                        Set VITE_ATTESTOR_URL, VITE_BOX_OFFICE_URL and VITE_DRAW_URL to the public service URLs and rebuild, and let the services allow{' '}
                        <span className="mono">{config.webOrigin}</span> (FAIRSEAT_WEB_URL or FAIRSEAT_CORS).
                    </Notice>
                </div>
            )}

            <section>
                <div className="section-head">
                    <h2>Services</h2>
                    <span className="small muted">
                        This app runs at <span className="mono">{config.webOrigin}</span>; each service must allow that origin.
                    </span>
                </div>
                <div className="grid-2">
                    <ServiceCard name="Attestor" role="Enrolment, mandate consent and Fan Pass issuance" url={config.attestorUrl} state={att}>
                        {(b) => <Facts items={[{ label: 'Fan Pass registry', value: <InstanceLink index={b.registry} /> }]} />}
                    </ServiceCard>
                    <ServiceCard name="Box office" role="Drops, entries, sales and the door" url={config.boxOfficeUrl} state={box}>
                        {(b) => (
                            <Facts
                                items={[
                                    { label: 'Agent', value: `Token ${b.agent}` },
                                    { label: 'Operator', value: b.operator ? <Hash value={b.operator} href={explorer.account(b.operator)} head={6} tail={4} /> : '-', hidden: !b.operator },
                                    { label: 'Drops contract', value: <InstanceLink index={b.contract} /> },
                                    { label: 'Pays to', value: <Hash value={b.payTo} href={explorer.account(b.payTo)} head={6} tail={4} /> },
                                ]}
                            />
                        )}
                    </ServiceCard>
                    <ServiceCard name="Last-call seller" role="Follow-on drops for unsold seats" url={config.lastCallUrl} state={lc}>
                        {(b) => (
                            <Facts
                                items={[
                                    { label: 'Agent', value: `Token ${b.agent}` },
                                    { label: 'Operator', value: b.operator ? <Hash value={b.operator} href={explorer.account(b.operator)} head={6} tail={4} /> : '-', hidden: !b.operator },
                                    { label: 'Pays to', value: <Hash value={b.payTo} href={explorer.account(b.payTo)} head={6} tail={4} /> },
                                ]}
                            />
                        )}
                    </ServiceCard>
                    <ServiceCard name="Draw service" role="Commitments and the draw reveal" url={config.drawUrl} state={drw}>
                        {() => <p className="small muted">Commits to a secret before a drop opens and reveals it with the first finalized block after entries close.</p>}
                    </ServiceCard>
                </div>
            </section>

            <section className="section">
                <div className="section-head">
                    <h2>Contracts and chain</h2>
                </div>
                <div className="card">
                    <Facts
                        items={[
                            {
                                label: 'Drops contract',
                                value: config.dropsContract ? (
                                    <span className="row" style={{ gap: 8 }}>
                                        <InstanceLink index={config.dropsContract.index.toString()} subindex={config.dropsContract.subindex.toString()} />
                                        <span className="tiny muted">from VITE_DROPS_CONTRACT</span>
                                    </span>
                                ) : boxContract ? (
                                    <span className="row" style={{ gap: 8 }}>
                                        <InstanceLink index={boxContract} />
                                        <span className="tiny muted">from the box office; VITE_DROPS_CONTRACT is not set</span>
                                    </span>
                                ) : (
                                    <span className="muted">Not configured. Set VITE_DROPS_CONTRACT once the drops contract is deployed.</span>
                                ),
                            },
                            {
                                label: 'Fan Pass registry',
                                value: fanPassRegistry ? (
                                    <span className="row" style={{ gap: 8 }}>
                                        <InstanceLink index={fanPassRegistry} />
                                        <span className="tiny muted">from the attestor</span>
                                    </span>
                                ) : (
                                    <span className="muted">Known once the attestor answers.</span>
                                ),
                            },
                            { label: 'Agent Registry', value: <RegistryContracts /> },
                            {
                                label: 'Testnet node',
                                value:
                                    node.status === 'ok' ? (
                                        <span className="row" style={{ gap: 8 }}>
                                            <Pill tone="ok" icon="check">
                                                Reachable
                                            </Pill>
                                            <span className="small">
                                                last finalized block <Hash value={node.data.hash} href={explorer.block(node.data.hash)} head={8} tail={4} /> at height{' '}
                                                {node.data.height.toString()}
                                            </span>
                                        </span>
                                    ) : node.status === 'error' ? (
                                        <Pill tone="bad">Not reachable from this browser</Pill>
                                    ) : (
                                        <span className="muted">Checking...</span>
                                    ),
                            },
                        ]}
                    />
                    {dropsMismatch && (
                        <div style={{ marginTop: 12 }}>
                            <Notice tone="warn" title="The drops contract differs">
                                This page is configured for {`<${config.dropsContract!.index},${config.dropsContract!.subindex}>`}, but the box office uses {`<${boxContract},0>`}.
                            </Notice>
                        </div>
                    )}
                </div>
            </section>

            <section className="section">
                <div className="section-head">
                    <h2>Registered agents</h2>
                    <span className="small muted">
                        Verdicts from Concordium's Agent Registry <span className="mono">check-badge</span>
                    </span>
                </div>
                <div className="grid-2">
                    {config.agents.map((a) => (
                        <BadgeCard key={a.badge} role={a.role} detail={a.detail} token={a.token} badge={a.badge} />
                    ))}
                </div>
            </section>
        </div>
    );
}

function InstanceLink({ index, subindex = '0' }: { index: string; subindex?: string }) {
    return <ContractLink index={index} subindex={subindex} />;
}

function ServiceCard<T>({
    name,
    role,
    url,
    state,
    children,
}: {
    name: string;
    role: string;
    url: string;
    state: ReturnType<typeof useAsync<Health<T>>>;
    children: (body: T) => React.ReactNode;
}) {
    const h = state.data;
    return (
        <div className="card service">
            <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3>{name}</h3>
                {state.status === 'loading' && !h ? (
                    <Pill>Checking</Pill>
                ) : h?.reachable ? (
                    <Pill tone="ok" icon="check">
                        Running
                    </Pill>
                ) : h?.blockedByCors ? (
                    <Pill tone="warn" icon="alert">
                        Blocks this page
                    </Pill>
                ) : (
                    <Pill tone="bad" icon="x">
                        Not reachable
                    </Pill>
                )}
            </div>
            <span className="small muted">{role}</span>
            <span className="url">{url}</span>
            {h?.reachable && children(h.body)}
            {h && !h.reachable && (
                <p className="small muted">
                    {h.blockedByCors
                        ? "It answers, but does not allow requests from this page's origin. Add this origin to the service's FAIRSEAT_CORS list."
                        : 'Nothing answered. Start it, or point this page at it with its VITE_ URL variable.'}
                </p>
            )}
        </div>
    );
}

function RegistryContracts() {
    const v = useAsync(() => registry.checkBadge(config.agents[0].badge), []);
    const contracts = v.data?.expected?.contracts;
    if (!contracts) return <span className="muted">{v.status === 'error' ? 'Not available' : 'Checking...'}</span>;
    return (
        <span className="row" style={{ gap: 12 }}>
            {Object.entries(contracts).map(([std, addr]) => {
                const [i, s] = addr.split(',');
                return (
                    <span key={std} className="small">
                        {std.toUpperCase()} <InstanceLink index={i ?? addr} subindex={s ?? '0'} />
                    </span>
                );
            })}
        </span>
    );
}

const CHECK_LABELS: Record<string, string> = {
    on_chain_agent_found: 'Agent on chain',
    status_active: 'Active',
    has_agent_uri: 'Card URL set',
    card_fetched: 'Card served',
    hash_matches_on_chain: 'Card hash matches',
    badge_present: 'Badge present',
    badge_well_formed: 'Badge well formed',
    token_address_matches: 'Token matches',
    owner_matches: 'Owner matches',
    contracts_match: 'Contracts match',
    verify_present: 'Verify link',
    extension_conformant: 'Extension conformant',
    verification_present: 'Verification present',
    verify_url_matches: 'Verify URL matches',
};

function BadgeCard({ role, detail, token, badge }: { role: string; detail: string; token: number; badge: string }) {
    const v = useAsync<BadgeVerdict>(() => registry.checkBadge(badge), [badge]);
    const checks = v.data ? Object.entries(v.data.checks).filter(([, value]) => typeof value === 'boolean') : [];
    const passed = checks.filter(([, value]) => value === true).length;
    return (
        <div className="card badge-card">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ display: 'grid', gap: 2 }}>
                    <h3>
                        {role} <span className="muted">#{token}</span>
                    </h3>
                    <span className="small muted">{detail}</span>
                </div>
                {v.status === 'loading' && !v.data ? (
                    <Pill>Checking</Pill>
                ) : v.data?.badge_valid ? (
                    <Pill tone="ok" icon="shield">
                        Badge valid
                    </Pill>
                ) : v.data ? (
                    <Pill tone="bad" icon="x">
                        Badge not valid
                    </Pill>
                ) : (
                    <Pill tone="neutral">Unknown</Pill>
                )}
            </div>
            {v.status === 'loading' && !v.data && <Loading label="Asking the Agent Registry..." />}
            {v.status === 'error' && <ErrorNotice error={v.error} title="The badge could not be checked" />}
            {v.data && (
                <>
                    <Facts
                        items={[
                            { label: 'Badge', value: <span className="mono small">{badge}</span> },
                            {
                                label: 'Owner',
                                value: v.data.on_chain ? <Hash value={v.data.on_chain.owner_account} href={explorer.account(v.data.on_chain.owner_account)} /> : <span className="muted">-</span>,
                            },
                            { label: 'On-chain status', value: v.data.on_chain?.status ?? '-' },
                            { label: 'Agent Card', value: <ExternalLink href={v.data.agent_uri}>{v.data.agent_uri.replace(/^https:\/\//, '')}</ExternalLink> },
                            { label: 'Checks', value: `${passed} of ${checks.length} passed` },
                        ]}
                    />
                    <div className="check-list">
                        {checks.map(([k, ok]) => (
                            <Pill key={k} tone={ok ? 'ok' : 'bad'} icon={ok ? 'check' : 'x'}>
                                {CHECK_LABELS[k] ?? k.replace(/_/g, ' ')}
                            </Pill>
                        ))}
                    </div>
                    {v.data.issues.length > 0 && (
                        <Notice tone="warn" title="Issues reported">
                            <span className="detail">{JSON.stringify(v.data.issues)}</span>
                        </Notice>
                    )}
                </>
            )}
        </div>
    );
}
