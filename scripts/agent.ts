// Calls one tool of a fan agent through MCP, the same way Claude does.
// Usage: tsx scripts/agent.ts <agentRole> <agentToken> <tool> ['{"json":"args"}']
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [role, token, tool, args = '{}'] = process.argv.slice(2);
if (!tool) throw new Error('usage: tsx scripts/agent.ts <agentRole> <agentToken> <tool> [json]');
const client = new Client({ name: 'fairseat-cli', version: '0.1.0' });
await client.connect(
    new StdioClientTransport({
        command: 'npx',
        args: ['tsx', 'agents/fan-agent/src/server.ts'],
        env: { ...(process.env as Record<string, string>), FAIRSEAT_AGENT_ROLE: role, FAIRSEAT_AGENT_TOKEN: token },
        stderr: 'ignore',
    }),
);
const r: any = await client.callTool({ name: tool, arguments: JSON.parse(args) });
console.log(r.content?.map((c: any) => c.text).join('\n'));
await client.close();
process.exit(r.isError ? 1 : 0);
