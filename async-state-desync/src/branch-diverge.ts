/**
 * Branch Divergence Test
 *
 * Demonstrates that branching during async state writes can capture
 * inconsistent snapshots. When Discord callbacks write directly to Chronicle,
 * a branch created mid-callback may have partial state (message exists,
 * but conversation tracking doesn't, or vice versa).
 *
 * This is a direct consequence of the async-state-desync issue:
 * state writes happen outside the event loop, so there's no atomic
 * boundary - branches can be created between related writes.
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
import { JsStore } from 'chronicle';

// ============================================================================
// Mock Discord Client - allows intercepting between writes
// ============================================================================

class InstrumentedDiscordClient implements DiscordClientInterface {
  private messageHandler: ((message: DiscordMessageData) => void) | null = null;
  private editHandler: ((messageId: string, newContent: string) => void) | null = null;
  private deleteHandler: ((messageId: string) => void) | null = null;
  private connected = false;

  // Instrumentation callback - called after message handler runs
  onAfterMessageHandler: (() => void) | null = null;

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

  simulateMessage(message: DiscordMessageData): void {
    if (this.messageHandler) {
      this.messageHandler(message);
      // Call instrumentation after handler completes
      if (this.onAfterMessageHandler) {
        this.onAfterMessageHandler();
      }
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
// Mock Membrane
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
  async complete(request: NormalizedRequest): Promise<NormalizedResponse> {
    return createMockResponse([{ type: 'text', text: 'Response' }]);
  }

  asMembrane(): import('membrane').Membrane {
    return this as unknown as import('membrane').Membrane;
  }
}

// ============================================================================
// Test
// ============================================================================

describe('Branch Divergence', () => {
  let tempDir: string;
  let framework: AgentFramework;
  let mockMembrane: SimpleMockMembrane;
  let mockDiscord: InstrumentedDiscordClient;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'branch-diverge-test-'));
    mockMembrane = new SimpleMockMembrane();
    mockDiscord = new InstrumentedDiscordClient();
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

  it('shows that branches created during callback capture partial state', async () => {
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

    // Record the starting point
    const seqBefore = store.currentSequence();
    console.log(`\n[1] Starting sequence: ${seqBefore}`);

    // Simulate Discord message
    const discordMessage: DiscordMessageData = {
      id: 'discord-msg-456',
      channelId: 'channel-1',
      guildId: 'guild-1',
      authorId: 'user-1',
      authorName: 'TestUser',
      content: 'Test message for branch divergence',
      isReply: false,
      attachments: [],
      timestamp: new Date(),
    };

    mockDiscord.simulateMessage(discordMessage);

    const seqAfterCallback = store.currentSequence();
    console.log(`[2] Sequence after callback: ${seqAfterCallback}`);

    // Now create branches at different points in the callback's write sequence
    // This simulates what would happen if branching occurred during the writes
    const branches: { name: string; seq: number }[] = [];

    for (let seq = seqBefore; seq <= seqAfterCallback; seq++) {
      const branchName = `snapshot-at-${seq}`;
      // createBranchAt(name, parentBranch, sequence)
      store.createBranchAt(branchName, 'main', seq);
      branches.push({ name: branchName, seq });
    }

    console.log(`[3] Created ${branches.length} branches at each sequence point`);

    // Analyze state consistency at each branch point
    console.log('\n=== State at Each Branch Point ===');

    const discordStateId = 'modules/discord/state';
    const messagesStateId = 'messages';
    const expectedConvKey = 'guild-1:channel-1';

    const analysis: {
      seq: number;
      hasMessage: boolean;
      hasConversation: boolean;
      consistent: boolean;
    }[] = [];

    for (const branch of branches) {
      // Get state at this sequence
      const discordState = store.getStateJsonAt(discordStateId, branch.seq) as DiscordModuleState | null;
      const messagesState = store.getStateJsonAt(messagesStateId, branch.seq) as any[] | null;

      const hasConversation = discordState?.conversations?.[expectedConvKey] !== undefined;
      const hasMessage = Array.isArray(messagesState) && messagesState.length > 0;

      // State is "consistent" if both exist or neither exists
      // (message and its tracking should appear together)
      const consistent = hasMessage === hasConversation;

      analysis.push({ seq: branch.seq, hasMessage, hasConversation, consistent });

      const status = consistent ? '✓' : '✗ INCONSISTENT';
      console.log(
        `  seq ${branch.seq}: message=${hasMessage}, conversation=${hasConversation} ${status}`
      );
    }

    // Find inconsistent states
    const inconsistentStates = analysis.filter((a) => !a.consistent);

    console.log(`\n[4] Found ${inconsistentStates.length} inconsistent state(s)`);

    // ========================================================================
    // THE KEY INSIGHT:
    //
    // In a properly atomic system, either:
    // - The message AND conversation both exist, OR
    // - Neither exists
    //
    // But because writes happen incrementally during the callback,
    // there are intermediate sequences where the message exists but
    // the conversation tracking doesn't (or vice versa).
    //
    // If you branch at one of these intermediate sequences, you get
    // an inconsistent snapshot that couldn't exist in a properly ordered system.
    // ========================================================================

    if (inconsistentStates.length > 0) {
      console.log('\n=== Inconsistent States (would cause problems in loom-of-looms) ===');
      for (const state of inconsistentStates) {
        console.log(`  seq ${state.seq}: message=${state.hasMessage}, conversation=${state.hasConversation}`);
        console.log(`    → A branch here would have partial Discord state`);
      }
    }

    // The test passes if we observe any inconsistent intermediate states
    // (demonstrating the problem exists)
    // OR if all states are consistent (the writes happened atomically, which is good!)

    console.log('\n=== Analysis ===');
    if (inconsistentStates.length > 0) {
      console.log('DEMONSTRATED: Intermediate sequences have inconsistent state.');
      console.log('Branching at these points would capture partial/broken state.');
    } else {
      console.log('All intermediate states appear consistent.');
      console.log('(This may mean writes happened to be atomic in this run)');
    }

    // Assert that sequence advanced (the basic mechanism works)
    assert.ok(
      seqAfterCallback > seqBefore,
      'Callback should advance sequence'
    );

    // Log the actual inconsistency if found
    if (inconsistentStates.length > 0) {
      console.log('\n⚠️  Branch divergence risk confirmed: inconsistent intermediate states exist');
    }
  });

  it('compares branch state vs main state after callback', async () => {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test2.chronicle'),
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

    // Create a branch BEFORE the Discord message
    const seqBefore = store.currentSequence();
    // createBranchAt(name, parentBranch, sequence)
    store.createBranchAt('before-message', 'main', seqBefore);
    console.log(`\n[1] Created branch 'before-message' at seq ${seqBefore}`);

    // Simulate Discord message on main
    const discordMessage: DiscordMessageData = {
      id: 'discord-msg-789',
      channelId: 'channel-1',
      guildId: 'guild-1',
      authorId: 'user-1',
      authorName: 'TestUser',
      content: 'Message on main branch',
      isReply: false,
      attachments: [],
      timestamp: new Date(),
    };

    mockDiscord.simulateMessage(discordMessage);
    const seqAfter = store.currentSequence();
    console.log(`[2] After Discord message on main: seq ${seqAfter}`);

    // Get state on main
    const discordStateId = 'modules/discord/state';
    const mainState = store.getStateJson(discordStateId) as DiscordModuleState | null;
    const mainConversations = Object.keys(mainState?.conversations ?? {});
    console.log(`[3] Main branch conversations: [${mainConversations.join(', ')}]`);

    // Switch to the branch and check its state
    store.switchBranch('before-message');
    const branchState = store.getStateJson(discordStateId) as DiscordModuleState | null;
    const branchConversations = Object.keys(branchState?.conversations ?? {});
    console.log(`[4] 'before-message' branch conversations: [${branchConversations.join(', ')}]`);

    // Switch back to main
    store.switchBranch('main');

    // The branch should have no conversations (it was created before the message)
    assert.strictEqual(
      branchConversations.length,
      0,
      'Branch created before message should have no conversations'
    );

    // Main should have the conversation
    assert.ok(
      mainConversations.length > 0,
      'Main branch should have the conversation'
    );

    console.log('\n=== Branch Isolation Verified ===');
    console.log('Branch created before callback correctly has no Discord state.');
    console.log('This is the expected behavior - branches isolate state changes.');
  });
});

// Helper
const PRESERVE_STORE = process.env.PRESERVE_STORE === '1';
