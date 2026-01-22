/**
 * Discord Bot Example
 *
 * A complete example showing:
 * - Agent framework with Discord integration
 * - Chronicle admin UI for store inspection
 * - WebSocket API for external clients
 *
 * Usage:
 *   npm install
 *   npm start
 *
 * Required environment variables (see .env.example):
 *   DISCORD_BOT_TOKEN - Discord bot token
 *   DISCORD_GUILD_ID - Discord server ID
 *   DISCORD_CHANNEL_ID - Discord channel ID
 *   ANTHROPIC_API_KEY - Anthropic API key
 */

import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import { Membrane, AnthropicAdapter } from 'membrane';
import {
  AgentFramework,
  ApiServer,
  ApiModule,
  DiscordModule,
  DiscordJsClient,
} from '@connectome/agent-framework';
import { createChronicleUI } from 'chronicle-ui-server';

// =============================================================================
// Configuration
// =============================================================================

const config = {
  discord: {
    botToken: process.env.DISCORD_BOT_TOKEN!,
    guildId: process.env.DISCORD_GUILD_ID!,
    channelId: process.env.DISCORD_CHANNEL_ID!,
  },
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY!,
  },
  ports: {
    api: Number(process.env.API_PORT) || 8765,
    chronicle: Number(process.env.CHRONICLE_PORT) || 3001,
  },
  storePath: process.env.STORE_PATH || './data/store',
};

// Validate required env vars
const required = [
  'DISCORD_BOT_TOKEN',
  'DISCORD_GUILD_ID',
  'DISCORD_CHANNEL_ID',
  'ANTHROPIC_API_KEY',
];
const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error('Missing required environment variables:', missing.join(', '));
  console.error('Copy .env.example to .env and fill in the values.');
  process.exit(1);
}

// Check for --event-debug flag
const eventDebug = process.argv.includes('--event-debug');

// =============================================================================
// Main
// =============================================================================

async function main() {
  console.log('Starting Discord bot...\n');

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
  // Create Discord module
  // ---------------------------------------------------------------------------
  const discordClient = new DiscordJsClient({
    token: config.discord.botToken,
    guildIds: [config.discord.guildId],
    channelIds: [config.discord.channelId],
  });

  const discordModule = new DiscordModule(discordClient, {
    token: config.discord.botToken,
    guildIds: [config.discord.guildId],
    channelIds: [config.discord.channelId],
  });

  // ---------------------------------------------------------------------------
  // Create Agent Framework
  // ---------------------------------------------------------------------------
  const framework = await AgentFramework.create({
    storePath: config.storePath,
    membrane,
    agents: [
      {
        name: 'assistant',
        model: 'claude-sonnet-4-20250514',
        systemPrompt: `You are a helpful assistant connected to Discord. You can have conversations and help with various tasks.

Keep your responses concise and helpful. When responding to Discord messages, be friendly and conversational.`,
      },
    ],
    modules: [new ApiModule(), discordModule],
    eventLogging: { persist: eventDebug, broadcast: eventDebug },
  });

  // Add event listener for console logging
  framework.on((event) => {
    switch (event.type) {
      case 'inference:start':
        console.log('[INFERENCE] Starting...');
        break;
      case 'inference:complete':
        console.log('[INFERENCE] Complete');
        break;
      case 'inference:error':
        console.error('[ERROR]', event.error);
        break;
      case 'tool:start':
        console.log('[TOOL]', event.toolName);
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
  // Start Chronicle Admin UI
  // ---------------------------------------------------------------------------
  const chronicleApp = express();
  const store = framework.getStore();
  const { router: chronicleRouter, wss: chronicleWss } = createChronicleUI(store, {
    logging: false,
  });
  chronicleApp.use('/chronicle', chronicleRouter);

  const chronicleServer = createServer(chronicleApp);

  // Handle WebSocket upgrades for Chronicle
  chronicleServer.on('upgrade', (request, socket, head) => {
    if (request.url?.startsWith('/chronicle/ws')) {
      chronicleWss.handleUpgrade(request, socket, head, (ws) => {
        chronicleWss.emit('connection', ws, request);
      });
    }
  });

  await new Promise<void>((resolve) => {
    chronicleServer.listen(config.ports.chronicle, () => resolve());
  });

  // ---------------------------------------------------------------------------
  // Shutdown handler
  // ---------------------------------------------------------------------------
  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    chronicleServer.close();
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
  console.log(`Discord bot listening in channel: ${config.discord.channelId}`);
  console.log(`WebSocket API: ws://localhost:${config.ports.api}/ws`);
  console.log(`Chronicle Admin UI: http://localhost:${config.ports.chronicle}/chronicle`);
  console.log('='.repeat(60));
  console.log('Press Ctrl+C to stop.\n');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
