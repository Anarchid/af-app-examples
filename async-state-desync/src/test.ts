/**
 * Async State Write Desync Test
 *
 * Demonstrates the issue where external sources (like Discord) write directly
 * to Chronicle during async callbacks, causing state changes to happen outside
 * the event sequence ordering. This breaks time-travel reconstruction.
 *
 * The problem: Discord's handleDiscordMessage() callback writes state immediately
 * (via ctx.setState, ctx.addMessage) before pushing an event to the queue.
 * This means:
 * - State changes get sequence numbers N, N+1, N+2...
 * - The event explaining those changes is processed later at sequence M > N
 * - Time-traveling to sequence N shows state that "shouldn't exist yet"
 *
 * In a properly ordered system (like FLEX), afferents would only push events,
 * and state writes would happen during event processing with proper sequencing.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedRequest, NormalizedResponse, ContentBlock } from 'membrane';
import {
  AgentFramework,
  DiscordModule,
  type DiscordClientInterface,
  type DiscordMessageData,
  type DiscordModuleState,
} from '@connectome/agent-framework';

// ============================================================================
// Mock Discord Client - allows triggering messages programmatically
// ============================================================================

class MockDiscordClient implements DiscordClientInterface {
  private messageHandler: ((message: DiscordMessageData) => void) | null = null;
  private editHandler: ((messageId: string, newContent: string) => void) | null = null;
  private deleteHandler: ((messageId: string) => void) | null = null;
  private connected = false;

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  onMessage(handler: (message: DiscordMessageData) => void): void {
    this.messageHandler = handler;
  }

  onMessageEdit(handler: (messageId: string, newContent: string) => void): void {
    this.editHandler = handler;
  }

  onMessageDelete(handler: (messageId: string) => void): void {
    this.deleteHandler = handler;
  }

  // Test helper: simulate receiving a Discord message
  simulateMessage(message: DiscordMessageData): void {
    if (this.messageHandler) {
      this.messageHandler(message);
    }
  }

  async sendMessage(
    channelId: string,
    content: string,
    options?: { replyTo?: string; createThread?: { name: string } }
  ): Promise<{ messageId: string }> {
    return { messageId: `mock-msg-${Date.now()}` };
  }

  async sendDM(userId: string, content: string): Promise<{ messageId: string }> {
    return { messageId: `mock-dm-${Date.now()}` };
  }

  async editMessage(channelId: string, messageId: string, content: string): Promise<void> {}
  async deleteMessage(channelId: string, messageId: string): Promise<void> {}
  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {}
  async createThread(
    channelId: string,
    messageId: string,
    name: string,
    autoArchiveDuration?: number
  ): Promise<{ threadId: string }> {
    return { threadId: `mock-thread-${Date.now()}` };
  }
}

// ============================================================================
// Mock Membrane (simple, non-blocking for this test)
// ============================================================================

function createMockResponse(
  content: ContentBlock[],
  stopReason: NormalizedResponse['stopReason'] = 'end_turn'
): NormalizedResponse {
  const rawText = content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('');

  return {
    content,
    stopReason,
    rawAssistantText: rawText,
    toolCalls: [],
    toolResults: [],
    usage: { inputTokens: 10, outputTokens: 5 },
    details: {
      stop: { reason: stopReason, wasTruncated: false },
      usage: { inputTokens: 10, outputTokens: 5 },
      timing: { totalDurationMs: 100, attempts: 1 },
      model: { requested: 'test', actual: 'test', provider: 'mock' },
      cache: { markersInRequest: 0, tokensCreated: 0, tokensRead: 0, hitRatio: 0 },
    },
    raw: { request: {}, response: {} },
  };
}

class SimpleMockMembrane {
  calls: NormalizedRequest[] = [];

  async complete(request: NormalizedRequest): Promise<NormalizedResponse> {
    this.calls.push(request);
    return createMockResponse([{ type: 'text', text: 'Response' }]);
  }

  asMembrane(): import('membrane').Membrane {
    return this as unknown as import('membrane').Membrane;
  }
}

// ============================================================================
// Test
// ============================================================================

describe('Async State Write Desync', () => {
  let tempDir: string;
  let framework: AgentFramework;
  let mockMembrane: SimpleMockMembrane;
  let mockDiscord: MockDiscordClient;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'async-desync-test-'));
    mockMembrane = new SimpleMockMembrane();
    mockDiscord = new MockDiscordClient();
  });

  afterEach(async () => {
    if (framework) {
      await framework.stop();
    }
    if (PRESERVE_STORE) {
      console.log(`\n📁 Store preserved at: ${tempDir}`);
    } else {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('demonstrates that Discord callback writes happen outside event processing', async () => {
    // 1. Create framework with Discord module (but don't start the event loop yet)
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: mockMembrane.asMembrane(),
      agents: [
        {
          name: 'test-agent',
          model: 'claude-sonnet-4-20250514',
          systemPrompt: 'You are a test agent.',
        },
      ],
      modules: [
        new DiscordModule(mockDiscord, {
          token: 'mock-token',
          guildIds: ['guild-1'],
        }),
      ],
    });

    const store = framework.getStore();

    // 2. Record sequence BEFORE Discord message
    const seqBefore = store.currentSequence();
    console.log(`\n[1] Sequence before Discord message: ${seqBefore}`);

    // 3. Simulate a Discord message arriving (this calls handleDiscordMessage directly)
    //    This happens OUTSIDE the event loop - it's a callback from Discord.js
    const discordMessage: DiscordMessageData = {
      id: 'discord-msg-123',
      channelId: 'channel-1',
      guildId: 'guild-1',
      authorId: 'user-1',
      authorName: 'TestUser',
      content: 'Hello from Discord!',
      isReply: false,
      attachments: [],
      timestamp: new Date(),
    };

    mockDiscord.simulateMessage(discordMessage);

    // 4. Record sequence AFTER Discord callback (but event NOT yet processed)
    const seqAfterCallback = store.currentSequence();
    console.log(`[2] Sequence after Discord callback: ${seqAfterCallback}`);

    // 5. Check if state was written by the callback
    const discordStateId = 'modules/discord/state';
    const stateAfterCallback = store.getStateJson(discordStateId) as DiscordModuleState | null;
    // Key format for guild messages is: ${guildId}:${channelId}
    const expectedConvKey = 'guild-1:channel-1';
    const hasConversation = stateAfterCallback?.conversations?.[expectedConvKey] !== undefined;

    console.log(`[3] Conversation exists after callback? ${hasConversation}`);
    console.log(`[4] State after callback: ${JSON.stringify(stateAfterCallback?.conversations ?? {})}`);

    // 6. Now check state at the PREVIOUS sequence (before the callback)
    const stateAtBefore = store.getStateJsonAt(discordStateId, seqBefore) as DiscordModuleState | null;
    const hadConversationBefore = stateAtBefore?.conversations?.[expectedConvKey] !== undefined;

    console.log(`[5] Conversation existed at seq ${seqBefore}? ${hadConversationBefore}`);

    // ========================================================================
    // THE KEY OBSERVATION:
    //
    // The Discord callback wrote state (ctx.setState) and added a message
    // (ctx.addMessage) DIRECTLY during the callback, advancing the sequence.
    //
    // This means:
    // - seqAfterCallback > seqBefore (state was written)
    // - The conversation exists in current state
    // - But the 'external-message' event in the queue hasn't been processed yet
    //
    // If we start the event loop now and process the event, it would get a
    // LATER sequence number than the state change it's supposed to represent.
    // ========================================================================

    console.log(`\n[6] Sequence advanced by callback: ${seqBefore} -> ${seqAfterCallback}`);

    // Verify state was written by the callback (sequence advanced)
    assert.ok(
      seqAfterCallback > seqBefore,
      `Sequence should advance from Discord callback writes (${seqBefore} -> ${seqAfterCallback})`
    );

    // Verify conversation was created
    assert.ok(hasConversation, 'Conversation should exist after Discord callback');

    // 7. Now start the event loop and process the queued event
    framework.start();
    await sleep(100);

    const seqAfterEventProcessing = store.currentSequence();
    console.log(`[7] Sequence after event processing: ${seqAfterEventProcessing}`);

    // ========================================================================
    // THE DESYNC:
    //
    // The state change (conversation created) happened at seqAfterCallback.
    // But the event that "caused" it (external-message) was processed later.
    //
    // If you query: "What was the state at the sequence when external-message
    // was processed?" you'd get a state that ALREADY contains the conversation,
    // even though logically the event processing is what should create it.
    //
    // Time-travel to seqAfterCallback shows the conversation exists,
    // but no event at or before that sequence explains why.
    // ========================================================================

    // Query the records to see when the external-message event was recorded
    const records = store.query({
      types: ['context:message'],
      fromSequence: seqBefore,
      limit: 10,
    });

    console.log(`\n[8] Records from seq ${seqBefore}:`);
    for (const rec of records) {
      console.log(`    seq=${rec.sequence} type=${rec.recordType}`);
    }

    // Find the sequence of the state change vs the message record
    const messageRecord = records.find((r) => r.recordType === 'context:message');
    if (messageRecord) {
      console.log(`\n[9] Message record sequence: ${messageRecord.sequence}`);
      console.log(`[10] State change happened around: ${seqAfterCallback}`);

      // In a properly ordered system, the message record should come BEFORE
      // or AT the state change. Here, they may be interleaved unpredictably.
    }

    console.log('\n=== Test demonstrates the desync ===');
    console.log('Callback writes advance sequence independently of event processing order.');
    console.log('This breaks loom-of-looms time-travel: state at sequence N may contain');
    console.log('data from events that have not yet been processed through the event loop.');
  });
});

// Helper
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Set to true to preserve the store for inspection after test
const PRESERVE_STORE = process.env.PRESERVE_STORE === '1';
