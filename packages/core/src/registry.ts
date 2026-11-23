// Thin client for Concordium's hosted Agent Registry MCP and REST service.
// Every call pins network=testnet, because the tool schemas default to mainnet.
const MCP = 'https://agent-registry-mcp.concordium.com/mcp';
const REST = 'https://agent-registry-mcp.concordium.com/v1';
export const REGISTRY = { cis8004: { index: 12802n, subindex: 0n }, cis8: { index: 12801n, subindex: 0n } };

let id = 0;
export async function mcp<T = any>(name: string, args: Record<string, unknown>): Promise<T> {
    const r = await fetch(MCP, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: { network: 'testnet', ...args } } }),
    });
    let raw = await r.text();
    if (raw.startsWith('event:') || raw.startsWith('data:')) raw = raw.split('\n').find((l) => l.startsWith('data:'))!.slice(5);
    const body = JSON.parse(raw);
    if (body.error) throw new Error(`${name}: ${JSON.stringify(body.error)}`);
    const res = body.result;
    if (res.isError) throw new Error(`${name}: ${res.content?.map((c: any) => c.text).join(' ')}`);
    if (res.structuredContent) return res.structuredContent as T;
    const text = res.content?.find((c: any) => c.type === 'text')?.text;
    try {
        return JSON.parse(text) as T;
    } catch {
        return text as T;
    }
}

export async function checkBadge(badge: string) {
    const r = await fetch(`${REST}/check-badge/${badge}?network=testnet`);
    return r.json();
}
