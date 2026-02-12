/**
 * Discord Bot via MCPL
 *
 * Spawns a discord-mcpl server as a child process and communicates over stdio.
 * Exercises the full MCPL roundtrip:
 *   Discord message → discord-mcpl → MCPLModule → agent → speech → channels/publish → Discord
 *
 * Usage:
 *   npm start
 *
 * Required environment variables (see .env.example):
 *   DISCORD_TOKEN    — Discord bot token (passed to discord-mcpl child process)
 *   ANTHROPIC_API_KEY — Anthropic API key
 */

import 'dotenv/config';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Membrane, AnthropicAdapter } from 'membrane';
import {
  AgentFramework,
  ApiServer,
  ApiModule,
  MCPLModule,
} from '@connectome/agent-framework';

const __dirname = dirname(fileURLToPath(import.meta.url));

// =============================================================================
// Configuration
// =============================================================================

const config = {
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY!,
  },
  ports: {
    api: Number(process.env.API_PORT) || 8765,
  },
  storePath: process.env.STORE_PATH || './data/store',
};

const required = ['ANTHROPIC_API_KEY', 'DISCORD_TOKEN'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error('Missing required environment variables:', missing.join(', '));
  console.error('Copy .env.example to .env and fill in the values.');
  process.exit(1);
}

const eventDebug = process.argv.includes('--event-debug');

// Path to discord-mcpl entry point (sibling package)
const discordMcplEntry = resolve(__dirname, '../../../discord-mcpl/src/index.ts');

// =============================================================================
// Main
// =============================================================================

async function main() {
  console.log('Starting Discord MCPL agent...\n');

  // ---------------------------------------------------------------------------
  // Create Membrane (LLM interface)
  // ---------------------------------------------------------------------------
  const adapter = new AnthropicAdapter({
    apiKey: config.anthropic.apiKey,
  });
  const membrane = new Membrane(adapter, {
    assistantParticipant: 'assistant',
  });

  // ---------------------------------------------------------------------------
  // Create Agent Framework with MCPLModule (spawn mode)
  // ---------------------------------------------------------------------------
  const framework = await AgentFramework.create({
    storePath: config.storePath,
    membrane,
    agents: [
      {
        name: 'assistant',
        model: 'claude-sonnet-4-20250514',
        systemPrompt: `You are a conversational assistant connected to Discord via MCPL.

You receive Discord messages as events in the format:
  [channel:<channelId>] AuthorName: message text

Your speech is automatically published back to the most recent channel. Just respond naturally and your reply will appear in Discord.

You also have Discord tools available (prefixed with discord:) for explicit actions:
- discord:send_message — Send to a specific channel
- discord:reply_message — Reply to a specific message
- discord:add_reaction — React with an emoji
- discord:list_channels — List available channels
- discord:fetch_history — Get recent message history
- discord:channel_open — Subscribe to a channel for live messages
- discord:channel_list — List registered MCPL channels

Keep responses concise and conversational. You're chatting in Discord, not writing essays.`,
      },
    ],
    modules: [
      new MCPLModule({
        name: 'discord',
        command: 'node',
        args: ['--import', 'tsx', discordMcplEntry, '--stdio'],
        env: {
          DISCORD_TOKEN: process.env.DISCORD_TOKEN!,
          DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID ?? '',
        },
        reconnect: true,
      }),
      new ApiModule(),
    ],
    processLogging: { persist: eventDebug, broadcast: eventDebug },
  });

  // ---------------------------------------------------------------------------
  // Trace listener
  // ---------------------------------------------------------------------------
  framework.onTrace((event) => {
    switch (event.type) {
      case 'inference:started':
        console.log('[INFERENCE] Starting...');
        break;
      case 'inference:completed':
        console.log('[INFERENCE] Complete');
        break;
      case 'inference:failed':
        console.error('[ERROR]', event.error);
        break;
      case 'tool:started':
        console.log('[TOOL]', event.tool);
        break;
    }
  });

  // ---------------------------------------------------------------------------
  // Start Framework
  // ---------------------------------------------------------------------------
  framework.start();
  console.log('Framework started');

  // ---------------------------------------------------------------------------
  // Start WebSocket API Server
  // ---------------------------------------------------------------------------
  const api = new ApiServer(framework, { port: config.ports.api });
  await api.start();

  // ---------------------------------------------------------------------------
  // Shutdown handler
  // ---------------------------------------------------------------------------
  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await api.stop();
    await framework.stop();
    process.exit(0);
  });

  // ---------------------------------------------------------------------------
  // Ready!
  // ---------------------------------------------------------------------------
  console.log('\n' + '='.repeat(60));
  console.log('Ready!');
  console.log('='.repeat(60));
  console.log('discord-mcpl spawned as child process (stdio)');
  console.log(`WebSocket API: ws://localhost:${config.ports.api}/ws`);
  console.log('='.repeat(60));
  console.log('Press Ctrl+C to stop.\n');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
