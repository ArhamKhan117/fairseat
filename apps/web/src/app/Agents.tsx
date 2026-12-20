// The registered agents with their live Agent Registry verdicts, and how a fan brings their own agent.
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { CopyButton } from '../components/ui';
import { config } from '../lib/config';
import { useTitle } from '../lib/useTitle';
import { AgentsPanel } from './Overview';

const gh = (path: string) => `${config.repo}/blob/main/${path}`;

const SETUP = `npx -y ${config.fanAgentPackage} setup`;
const ADD = `claude mcp add fairseat-fan -- npx -y ${config.fanAgentPackage}`;

const STEPS: { title: string; body: React.ReactNode }[] = [
    {
        title: 'Give the agent its own account',
        body: <>In Concordium Wallet for Web on testnet, add a second account and export its key file. The agent can only ever spend what you put in that account.</>,
    },
    {
        title: 'Run the setup command',
        body: <>It needs Node 22. It asks for that file and a name, then opens a page on this site.</>,
    },
    {
        title: 'Approve three steps in your wallet',
        body: <>Your main account registers the agent, links its account and publishes its Verified by Concordium badge.</>,
    },
    {
        title: 'Add it to your assistant and set its limits',
        body: <>Ask it for a Fairseat Fan Pass. It gives you a link where you prove your age and residence once and approve what it may spend.</>,
    },
    {
        title: 'Let it work',
        body: (
            <>
                Ask it to find drops, enter a draw and buy what it wins. Your tickets show under <Link to="/fan">My tickets</Link>.
            </>
        ),
    },
];

function Command({ title, value }: { title: string; value: string }) {
    return (
        <div className="stack">
            <div className="card-head" style={{ marginBottom: 0 }}>
                <h3>{title}</h3>
                <CopyButton value={value} label="Copy" />
            </div>
            <pre className="command">
                {value}
            </pre>
        </div>
    );
}

export function AgentsPage() {
    useTitle('Agents');
    const mcp = JSON.stringify({ mcpServers: { 'fairseat-fan': { command: 'npx', args: ['-y', config.fanAgentPackage] } } }, null, 2);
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
                        <h2>Set up your own agent</h2>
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
                <section className="card stack-lg">
                    <Command title="1. Set up your agent" value={SETUP} />
                    <Command title="2. Add it to Claude Code" value={ADD} />
                    <Command title="Or another MCP assistant" value={mcp} />
                    <p className="muted tiny" style={{ margin: '12px 0 0' }}>
                        The agent's key stays on your computer, in a folder only you can read. The tools and the rules an agent must follow are in{' '}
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
