// Setting up a fan's own agent, opened from the link the agent's `setup` command prints.
// Three approvals from the fan's own wallet, each a Concordium Agent Registry update:
// 1. register the agent (the fan's account becomes its owner),
// 2. link the agent's own account, after the agent has signed that it accepts,
// 3. publish the final card with its badge.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { WalletBlock } from '../components/WalletBlock';
import { CopyButton, ErrorNotice, ExternalLink, Facts, Hash, Loading, Notice, Pill, Progress, Step, type ProgressItem, type StepState } from '../components/ui';
import { attestor, type AgentSetup, type RegistryCall, type SetupStatus } from '../lib/api';
import { contractSchema, waitForFinalization } from '../lib/chain';
import { config } from '../lib/config';
import { explorer } from '../lib/explorer';
import { useTitle } from '../lib/useTitle';
import { useWallet } from '../lib/useWallet';
import { sameAccount, sendContractUpdate, type WalletSession } from '../lib/wallet';

type StepName = 'register' | 'wallet' | 'card';
type Run = { step: StepName; stage: 0 | 1 | 2 | 3; txHash?: string; error?: unknown };

const ORDER: SetupStatus[] = ['awaiting-owner', 'registering', 'registered', 'wallet-signed', 'wallet-set', 'done'];
const reached = (s: AgentSetup, status: SetupStatus) => ORDER.indexOf(s.status) >= ORDER.indexOf(status);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function SetupPage() {
    useTitle('Set up your agent');
    const { id = '' } = useParams();
    const { session } = useWallet();
    const [s, setS] = useState<AgentSetup>();
    const [loadError, setLoadError] = useState<unknown>();
    const [run, setRun] = useState<Run>();
    const [ownerOk, setOwnerOk] = useState<boolean>();
    const [isAgentAccount, setIsAgentAccount] = useState(false);
    const alive = useRef(true);

    const load = useCallback(async () => {
        try {
            const next = await attestor.setup(id);
            if (!alive.current) return;
            setS((prev) => (prev && ORDER.indexOf(prev.status) > ORDER.indexOf(next.status) && next.status !== 'registered' ? prev : next));
            setLoadError(undefined);
        } catch (e) {
            if (alive.current) setLoadError(e);
        }
    }, [id]);

    // The agent signs in its own terminal, so the page follows the setup while it is open.
    useEffect(() => {
        alive.current = true;
        void load();
        const t = setInterval(() => void load(), 4000);
        return () => {
            alive.current = false;
            clearInterval(t);
        };
    }, [load]);

    const account = session?.account;
    const owner = s?.owner;
    const agentWallet = s?.wallet;
    const ownerFixed = !!s && reached(s, 'registered');
    useEffect(() => {
        let on = true;
        setOwnerOk(undefined);
        setIsAgentAccount(false);
        if (!account) return;
        void (async () => {
            const agent = agentWallet ? await sameAccount(account, agentWallet) : false;
            const ok = ownerFixed && owner ? await sameAccount(account, owner) : !agent;
            if (!on) return;
            setIsAgentAccount(agent);
            setOwnerOk(ok);
        })();
        return () => {
            on = false;
        };
    }, [account, owner, agentWallet, ownerFixed]);

    if (!s) return <div className="wrap narrow">{loadError ? <ErrorNotice error={loadError} title="This setup could not be opened" /> : <Loading label="Opening your setup..." />}</div>;

    const ready = !!session?.onTestnet && ownerOk === true;
    const busy = !!run && !run.error;

    /** Sends one registry update from the fan's wallet, waits for it, then waits for the registry to show it. */
    async function approve(step: StepName, wallet: WalletSession) {
        let current: Run = { step, stage: 0 };
        const advance = (patch: Partial<Run>) => {
            current = { ...current, ...patch };
            setRun(current);
        };
        setRun(current);
        try {
            const offer = await attestor.setupStep(id, step, step === 'register' ? { owner: wallet.account } : {});
            setS(offer);
            if (!offer.call) throw new Error(step === 'wallet' ? "Your agent's approval expired. It is signing a new one; try again in a moment." : 'The registry has not caught up yet. Try again in a moment.');
            advance({ stage: 1 });
            const txHash = await send(wallet, offer.call);
            advance({ stage: 2, txHash });
            const out = await waitForFinalization(txHash);
            if (out.rejected) throw new Error('The registry rejected this transaction, so nothing changed. Try again.');
            advance({ stage: 3 });
            // The registry's index and badge check can lag the chain by a few seconds.
            const next = step === 'register' ? 'registered' : step === 'wallet' ? 'card' : 'finish';
            const wanted: SetupStatus = step === 'register' ? 'registered' : step === 'wallet' ? 'wallet-set' : 'done';
            for (let i = 0; i < 40; i++) {
                const v = await attestor.setupStep(id, next);
                setS(v);
                if (reached(v, wanted)) {
                    setRun(undefined);
                    return;
                }
                await sleep(3000);
            }
            throw new Error('The transaction went through, but the registry has not shown it yet. Reload this page in a minute.');
        } catch (e) {
            advance({ error: e });
        }
    }

    const progress = (step: StepName): ProgressItem[] => {
        if (run?.step !== step) return [];
        const state = (i: number): ProgressItem['state'] => (i < run.stage ? 'done' : i === run.stage ? (run.error ? 'failed' : 'active') : 'todo');
        return [
            { state: state(0), label: 'Prepare the transaction' },
            {
                state: state(1),
                label: (
                    <>
                        Approve it in your wallet
                        {run.txHash && (
                            <>
                                {' '}
                                - <Hash value={run.txHash} href={explorer.tx(run.txHash)} />
                            </>
                        )}
                    </>
                ),
            },
            { state: state(2), label: 'Wait for it to finalize (about 10 s)' },
            { state: state(3), label: 'Wait for the Agent Registry to show it' },
        ];
    };

    const stepState = (done: boolean, open: boolean, step: StepName): StepState => (done ? 'done' : run?.step === step && run.error ? 'error' : open ? 'active' : 'pending');
    const registered = reached(s, 'registered');
    const signed = reached(s, 'wallet-signed');
    const linked = reached(s, 'wallet-set');
    const done = s.status === 'done';

    const action = (step: StepName, label: string) => (
        <>
            {run?.step === step && <Progress items={progress(step)} />}
            {run?.step === step && !!run.error && <ErrorNotice error={run.error} title="This step did not finish" />}
            <div className="row">
                <button type="button" className="btn btn-primary" disabled={!ready || busy} onClick={() => session && void approve(step, session)}>
                    <Icon name={busy && run?.step === step ? 'spinner' : 'check'} />
                    {busy && run?.step === step ? 'Working...' : run?.step === step && run.error ? 'Try again' : label}
                </button>
            </div>
        </>
    );

    const addCommand = `claude mcp add fairseat-fan -- npx -y ${config.fanAgentPackage}`;

    return (
        <div className="wrap narrow">
            <div className="page-head">
                <span className="eyebrow">Agent setup</span>
                <h1>Set up your own ticket agent</h1>
                <p className="lead">
                    Three approvals in your own wallet register your agent in Concordium's Agent Registry. You stay the owner, and the agent only ever holds its own account.
                </p>
            </div>

            <div className="card stack-lg">
                <div className="agent-card">
                    <span className="agent-avatar" aria-hidden="true">
                        <Icon name="bot" />
                    </span>
                    <div className="stack">
                        <div className="row">
                            <h2>{s.name}</h2>
                            {done ? (
                                <Pill tone="ok" icon="shield">
                                    Verified agent #{s.tokenId}
                                </Pill>
                            ) : registered ? (
                                <Pill tone="info">Agent #{s.tokenId}</Pill>
                            ) : (
                                <Pill>Not registered yet</Pill>
                            )}
                        </div>
                        <Facts
                            items={[
                                { label: 'Agent account', value: <Hash value={s.wallet} href={explorer.account(s.wallet)} /> },
                                { label: 'Owner', value: registered && s.owner ? <Hash value={s.owner} href={explorer.account(s.owner)} /> : <span className="muted">your account, after step 1</span> },
                            ]}
                        />
                    </div>
                </div>
            </div>

            {!done && (
                <div className="card stack" style={{ marginTop: 16 }}>
                    <h3>Your wallet</h3>
                    <WalletBlock purpose="Connect your own account, not the agent's. Each approval costs a small amount of test CCD." expectedAccount={ownerFixed && s.owner ? s.owner : undefined} accountMatches={ownerFixed ? ownerOk : undefined} mobile />
                    {isAgentAccount && (
                        <Notice tone="warn" title="This is the agent's account">
                            Switch your wallet to your main account. The agent needs an owner that is not itself.
                        </Notice>
                    )}
                </div>
            )}

            <div className="steps" style={{ marginTop: 16 }}>
                <Step n={1} title="Register your agent" state={stepState(registered, true, 'register')} badge={registered ? <Pill tone="ok">Registered</Pill> : undefined}>
                    {!registered && (
                        <>
                            <p>This adds the agent to Concordium's public Agent Registry with your account as its owner. Ticket sellers refuse agents that are not registered.</p>
                            {action('register', 'Register the agent')}
                        </>
                    )}
                </Step>
                <Step n={2} title="Link the agent's account" state={stepState(linked, registered, 'wallet')} badge={linked ? <Pill tone="ok">Linked</Pill> : undefined}>
                    {!linked && (
                        <>
                            <p>The agent signs with its own account, so sellers know a request really comes from it.</p>
                            {registered && !signed && (
                                <Notice tone="info" title="Go back to your terminal">
                                    The setup command is asking whether the owner account is yours. Answer yes and this page continues on its own.
                                </Notice>
                            )}
                            {signed && action('wallet', 'Link the account')}
                        </>
                    )}
                </Step>
                <Step n={3} title="Publish its badge" state={stepState(done, linked, 'card')} badge={done ? <Pill tone="ok">Valid</Pill> : undefined}>
                    {!done && (
                        <>
                            <p>This publishes the agent's final card, which carries the Verified by Concordium badge.</p>
                            {linked && action('card', 'Publish the badge')}
                        </>
                    )}
                </Step>
            </div>

            {done && (
                <div className="card stack-lg" style={{ marginTop: 16 }}>
                    <div className="stack">
                        <h2>Your agent is ready</h2>
                        <p className="muted">Add it to Claude Code with this command, or run the part after the two dashes from any assistant that supports MCP.</p>
                    </div>
                    <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                        <pre className="command" style={{ flex: '1 1 auto', minWidth: 0 }}>
                            {addCommand}
                        </pre>
                        <CopyButton value={addCommand} label="Copy the command" />
                    </div>
                    <div className="stack">
                        <h3>Next</h3>
                        <ol className="stack" style={{ margin: 0, paddingLeft: 20 }}>
                            <li>
                                Put test euros in the agent's account: open <ExternalLink href={config.faucet}>Concordium's faucet</ExternalLink> with that account selected in your wallet.
                            </li>
                            <li>Ask your assistant to request your Fairseat Fan Pass. It gives you a link to set the agent's limits.</li>
                            <li>
                                Pick a drop from <Link to="/drops">the list</Link> and ask your agent to enter it.
                            </li>
                        </ol>
                    </div>
                </div>
            )}
        </div>
    );
}

async function send(wallet: WalletSession, call: RegistryCall) {
    const contract = { index: BigInt(call.index), subindex: BigInt(call.subindex) };
    const schema = await contractSchema(contract);
    const dot = call.receiveName.indexOf('.');
    return sendContractUpdate(wallet, {
        ...contract,
        contractName: call.receiveName.slice(0, dot),
        entrypoint: call.receiveName.slice(dot + 1),
        params: call.parameters,
        schemaBase64: schema.base64,
        energy: BigInt(call.energy),
    });
}
