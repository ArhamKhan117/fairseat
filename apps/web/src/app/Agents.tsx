// The registered agents with their live Agent Registry verdicts, and how a fan brings their own agent.
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { CopyButton } from '../components/ui';
import { config } from '../lib/config';
import { useTitle } from '../lib/useTitle';
import { AgentsPanel } from './Overview';

const gh = (path: string) => `${config.repo}/blob/main/${path}`;

const STEPS: { title: string; body: React.ReactNode }[] = [
    {
        title: 'Register the agent',
        body: (
            <>
                In Concordium's Agent Registry on testnet, with its own agent wallet and a valid badge. Sellers refuse requests that are not signed by a registered agent
                wallet.
            </>
        ),
    },
    { title: 'Add the Fairseat MCP server', body: <>Use the configuration below. The agent's wallet key stays with the agent; the server signs every request with it.</> },
    {
        title: 'Ask for a Fan Pass',
        body: (
            <>
                The agent calls <code>request_fan_pass</code> with the limits you want and gives you a link to an enrolment page on this site.
            </>
        ),
    },
    { title: 'Prove once and approve the mandate', body: <>From your own wallet: a private proof of age and residence, then the mandate, anchored with the fee sponsored.</> },
    {
        title: 'Let the agent work',
        body: (
            <>
                <code>find_drops</code>, <code>enter_drop</code>, <code>check_draw</code>, <code>buy_tickets</code> and, at the door, <code>door_proof</code>. Your tickets show
                under <Link to="/fan">My tickets</Link>.
            </>
        ),
    },
];

export function AgentsPage() {
    useTitle('Agents');
    const mcp = JSON.stringify(
        {
            mcpServers: {
                'fairseat-fan': {
                    command: 'npx',
                    args: ['tsx', 'agents/fan-agent/src/server.ts'],
                    env: {
                        FAIRSEAT_AGENT_ROLE: '<your agent role>',
                        FAIRSEAT_AGENT_TOKEN: '<your registry token id>',
                        FAIRSEAT_BOX_OFFICE_URL: config.boxOfficeUrl,
                        FAIRSEAT_LAST_CALL_URL: config.lastCallUrl,
                        FAIRSEAT_ATTESTOR_URL: config.attestorUrl,
                    },
                },
                'concordium-agent-registry': { type: 'http', url: `${config.registryApi}/mcp` },
            },
        },
        null,
        2,
    );
    return (
        <div className="wrap">
            <div className="page-head">
                <p className="lead" style={{ maxWidth: 760 }}>
                    Two seller agents run for the organiser and three buyer agents act for the demo fans. Each one is registered in Concordium's Agent Registry; the
                    verdicts below are checked live.
                </p>
            </div>
            <AgentsPanel />
            <div className="grid-2 section" style={{ alignItems: 'start' }}>
                <section className="card">
                    <div className="card-head">
                        <h2>Bring your own agent</h2>
                        <a className="btn btn-ghost btn-sm" href={gh('AGENTS.md')} target="_blank" rel="noopener noreferrer">
                            AGENTS.md <Icon name="external" />
                        </a>
                    </div>
                    <ol className="checks" style={{ counterReset: 'n' }}>
                        {STEPS.map((s, i) => (
                            <li key={s.title} style={{ gridTemplateColumns: '28px minmax(0, 1fr)' }}>
                                <span className="step-num" style={{ width: 24, height: 24, fontSize: 11.5 }}>
                                    {i + 1}
                                </span>
                                <span>
                                    <b style={{ fontWeight: 580 }}>{s.title}</b>
                                    <span className="sub">{s.body}</span>
                                </span>
                            </li>
                        ))}
                    </ol>
                </section>
                <section className="card">
                    <div className="card-head">
                        <h2>MCP configuration</h2>
                        <CopyButton value={mcp} label="Copy configuration" />
                    </div>
                    <pre className="challenge-text" style={{ whiteSpace: 'pre', overflowX: 'auto', margin: 0, maxHeight: 420 }}>
                        {mcp}
                    </pre>
                    <p className="muted tiny" style={{ marginTop: 10 }}>
                        Run from a checkout of the repository. The agent's wallet key goes in <code>FAIRSEAT_KEY_&lt;ROLE&gt;</code>, never in this file. The tools and the
                        rules an agent must follow are in{' '}
                        <a href={gh('agents/fan-agent/SKILL.md')} target="_blank" rel="noopener noreferrer">
                            SKILL.md
                        </a>
                        .
                    </p>
                </section>
            </div>
        </div>
    );
}
