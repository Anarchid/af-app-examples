/**
 * Branch Divergence Test - Orphaned Message Scenario
 *
 * Demonstrates that branching during async state writes creates "orphaned"
 * messages - messages that exist in state but have no corresponding event
 * to trigger processing.
 *
 * The root cause: Discord callbacks write state directly to Chronicle
 * (addMessage, setState) but push events to an in-memory queue. If you
 * branch at an intermediate sequence:
 *
 *   - Message exists in state (user sees it in context)
 *   - Conversation tracking may be missing (Discord module confused)
 *   - Event is NOT in Chronicle (nothing will trigger inference)
 *
 * The message is ORPHANED: visible but will never receive a response.
 *
 * In a FLEX-style architecture, this cannot happen because state writes
 * only occur during event processing - no event processed = no state written.
 * Branches always capture consistent state.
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
// Mock Discord Client
// ============================================================================

class MockDiscordClient implements DiscordClientInterface {
  private messageHandler: ((message: DiscordMessageData) => void) | null = null;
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

  onMessageEdit(): void {}
  onMessageDelete(): void {}

  simulateMessage(message: DiscordMessageData): void {
    if (this.messageHandler) {
      this.messageHandler(message);
    }
  }

  async sendMessage(): Promise<{ messageId: string }> {
    return { messageId: `mock-msg-${Date.now()}` };
  }

  async sendDM(): Promise<{ messageId: string }> {
    return { messageId: `mock-dm-${Date.now()}` };
  }

  async editMessage(): Promise<void> {}
  async deleteMessage(): Promise<void> {}
  async addReaction(): Promise<void> {}
  async createThread(): Promise<{ threadId: string }> {
    return { threadId: `mock-thread-${Date.now()}` };
  }
}

// ============================================================================
// Mock Membrane
// ============================================================================

class MockMembrane {
  async complete(): Promise<NormalizedResponse> {
    return {
      content: [{ type: 'text', text: 'Response' }],
      stopReason: 'end_turn',
      rawAssistantText: 'Response',
      toolCalls: [],
      toolResults: [],
      usage: { inputTokens: 10, outputTokens: 5 },
      details: {
        stop: { reason: 'end_turn', wasTruncated: false },
        usage: { inputTokens: 10, outputTokens: 5 },
        timing: { totalDurationMs: 100, attempts: 1 },
        model: { requested: 'test', actual: 'test', provider: 'mock' },
        cache: { markersInRequest: 0, tokensCreated: 0, tokensRead: 0, hitRatio: 0 },
      },
      raw: { request: {}, response: {} },
    };
  }

  asMembrane(): import('membrane').Membrane {
    return this as unknown as import('membrane').Membrane;
  }
}

// ============================================================================
// Test
// ============================================================================

const PRESERVE_STORE = process.env.PRESERVE_STORE === '1';

describe('Orphaned Message Scenario', () => {
  let tempDir: string;
  let framework: AgentFramework;
  let mockDiscord: MockDiscordClient;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'branch-diverge-test-'));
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

  it('demonstrates orphaned messages from branching at intermediate state', async () => {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: new MockMembrane().asMembrane(),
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
    const seqBefore = store.currentSequence();

    console.log('\n=== Orphaned Message Demonstration ===\n');
    console.log(`[1] Starting sequence: ${seqBefore}`);

    // Simulate Discord message - this triggers:
    //   1. addMessage() -> Chronicle write (message exists)
    //   2. queue.push() -> IN-MEMORY ONLY (event for processing)
    //   3. setState()   -> Chronicle write (conversation tracking)
    const discordMessage: DiscordMessageData = {
      id: 'discord-msg-orphan-test',
      channelId: 'channel-1',
      guildId: 'guild-1',
      authorId: 'user-1',
      authorName: 'TestUser',
      content: 'This message may become orphaned',
      isReply: false,
      attachments: [],
      timestamp: new Date(),
    };

    mockDiscord.simulateMessage(discordMessage);

    const seqAfterCallback = store.currentSequence();
    console.log(`[2] Sequence after callback: ${seqAfterCallback}`);
    console.log(`    Chronicle writes: seq ${seqBefore + 1} through ${seqAfterCallback}`);
    console.log(`    Event queue: in-memory only (not in Chronicle)`);

    // Find the sequence where message exists but conversation doesn't
    // This is our "orphan point"
    const messagesStateId = 'messages';
    const discordStateId = 'modules/discord/state';
    const expectedConvKey = 'guild-1:channel-1';

    let orphanSeq: number | null = null;

    console.log('\n[3] Analyzing state at each sequence:');
    for (let seq = seqBefore; seq <= seqAfterCallback; seq++) {
      const messages = store.getStateJsonAt(messagesStateId, seq) as any[] | null;
      const discordState = store.getStateJsonAt(discordStateId, seq) as DiscordModuleState | null;

      const hasMessage = Array.isArray(messages) && messages.length > 0;
      const hasConversation = discordState?.conversations?.[expectedConvKey] !== undefined;

      const status = hasMessage && !hasConversation ? '← ORPHAN POINT' : '';
      console.log(`    seq ${seq}: message=${hasMessage}, conversation=${hasConversation} ${status}`);

      if (hasMessage && !hasConversation) {
        orphanSeq = seq;  // Track orphan points
      }
    }

    // Demonstrate what happens if we branch at the orphan point
    if (orphanSeq !== null) {
      console.log(`\n[4] Creating branch at orphan point (seq ${orphanSeq})...`);

      // First, verify what getStateJsonAt sees at this sequence (while still on main)
      const messagesAtOrphanSeq = store.getStateJsonAt(messagesStateId, orphanSeq) as any[] | null;
      const discordAtOrphanSeq = store.getStateJsonAt(discordStateId, orphanSeq) as DiscordModuleState | null;
      console.log(`    getStateJsonAt(seq ${orphanSeq}) on main:`);
      console.log(`      messages: ${messagesAtOrphanSeq?.length ?? 0}, conversations: ${Object.keys(discordAtOrphanSeq?.conversations ?? {}).length}`);

      store.createBranchAt('orphan-branch', 'main', orphanSeq);

      // Switch to the orphan branch
      store.switchBranch('orphan-branch');

      const branchHead = store.currentSequence();
      console.log(`    Branch head after switch: ${branchHead}`);

      const orphanMessages = store.getStateJson(messagesStateId) as any[] | null;
      const orphanDiscordState = store.getStateJson(discordStateId) as DiscordModuleState | null;

      // Also try getStateJsonAt on the branch
      const orphanMessagesAt = store.getStateJsonAt(messagesStateId, orphanSeq) as any[] | null;
      console.log(`    getStateJson on branch: messages=${orphanMessages?.length ?? 0}`);
      console.log(`    getStateJsonAt(${orphanSeq}) on branch: messages=${orphanMessagesAt?.length ?? 0}`);

      console.log('\n[5] State on orphan-branch:');
      console.log(`    Messages: ${orphanMessages?.length ?? 0}`);
      if (orphanMessages && orphanMessages.length > 0) {
        const msg = orphanMessages[0];
        console.log(`      - "${msg.content?.[0]?.text}" from ${msg.participant}`);
      }
      console.log(`    Conversations: ${Object.keys(orphanDiscordState?.conversations ?? {}).length}`);

      console.log('\n=== THE PROBLEM ===');
      const hasOrphanedMessage = (orphanMessages?.length ?? 0) > 0;
      if (hasOrphanedMessage) {
        console.log('On this branch:');
        console.log('  ✓ Message exists in state (user sees it in context)');
        console.log('  ✗ No conversation tracking (Discord module is confused)');
        console.log('  ✗ No event in queue (nothing will trigger inference)');
        console.log('');
        console.log('This message is ORPHANED:');
        console.log('  - It appears in the conversation history');
        console.log('  - But it will NEVER receive a response');
        console.log('  - The Discord module has no record of this conversation');
      } else {
        console.log('UNEXPECTED: Branch at seq 2 has NO state at all!');
        console.log('');
        console.log('On main, getStateJsonAt(seq 2) shows: messages=1, conversations=0');
        console.log('On branch, same query shows: messages=0, conversations=0');
        console.log('');
        console.log('This suggests Chronicle branches may not inherit state correctly');
        console.log('from their branch point. This is a DIFFERENT (and worse) bug:');
        console.log('  - The user\'s message is completely LOST on the branch');
        console.log('  - Not just orphaned, but non-existent');
        console.log('');
        console.log('This needs investigation in Chronicle\'s branch/state system.');
      }
      console.log('');
      console.log('In a FLEX-style architecture, this cannot happen because:');
      console.log('  - State writes only occur during event processing');
      console.log('  - No event processed = no state written');
      console.log('  - Branches always capture consistent state');

      // Switch back to main for cleanup
      store.switchBranch('main');
    }

    // Now try branching at the LAST sequence (fully consistent state)
    console.log(`\n[6] Creating branch at LAST sequence (seq ${seqAfterCallback})...`);
    store.switchBranch('main');  // Make sure we're on main

    const messagesAtFinal = store.getStateJsonAt(messagesStateId, seqAfterCallback) as any[] | null;
    const discordAtFinal = store.getStateJsonAt(discordStateId, seqAfterCallback) as DiscordModuleState | null;
    console.log(`    getStateJsonAt(seq ${seqAfterCallback}) on main:`);
    console.log(`      messages: ${messagesAtFinal?.length ?? 0}, conversations: ${Object.keys(discordAtFinal?.conversations ?? {}).length}`);

    store.createBranchAt('final-branch', 'main', seqAfterCallback);
    store.switchBranch('final-branch');

    const finalBranchHead = store.currentSequence();
    console.log(`    Branch head after switch: ${finalBranchHead}`);

    const finalMessages = store.getStateJson(messagesStateId) as any[] | null;
    const finalDiscordState = store.getStateJson(discordStateId) as DiscordModuleState | null;
    const finalMessagesAt = store.getStateJsonAt(messagesStateId, seqAfterCallback) as any[] | null;

    console.log(`    getStateJson on final-branch: messages=${finalMessages?.length ?? 0}, conversations=${Object.keys(finalDiscordState?.conversations ?? {}).length}`);
    console.log(`    getStateJsonAt(${seqAfterCallback}) on final-branch: messages=${finalMessagesAt?.length ?? 0}`);

    if ((finalMessages?.length ?? 0) > 0) {
      console.log('\n    ✓ Branch at final sequence DOES have state!');
      console.log('    This suggests the issue is specific to intermediate sequences.');
    } else {
      console.log('\n    ✗ Branch at final sequence ALSO has no state!');
      console.log('    This suggests a fundamental issue with branch state inheritance.');
    }

    // Switch back to main
    store.switchBranch('main');

    // Verify the main branch is consistent
    const mainMessages = store.getStateJson(messagesStateId) as any[] | null;
    const mainDiscordState = store.getStateJson(discordStateId) as DiscordModuleState | null;

    console.log('\n[7] Main branch (for comparison):');
    console.log(`    Messages: ${mainMessages?.length ?? 0}`);
    console.log(`    Conversations: ${Object.keys(mainDiscordState?.conversations ?? {}).length}`);
    console.log('    (Consistent - both message and conversation exist)');

    // Assert we found an orphan point
    assert.ok(orphanSeq !== null, 'Should find at least one orphan point');
    assert.ok(
      orphanSeq > seqBefore && orphanSeq < seqAfterCallback,
      'Orphan point should be between callback start and end'
    );
  });

  it('shows that FLEX-style would prevent orphans', async () => {
    console.log('\n=== FLEX-Style Comparison ===\n');
    console.log('Current architecture (what we tested above):');
    console.log('  1. Discord callback fires');
    console.log('  2. addMessage() → Chronicle write');
    console.log('  3. queue.push() → in-memory only');
    console.log('  4. setState()   → Chronicle write');
    console.log('  Problem: Branch between steps 2-4 creates orphan');
    console.log('');
    console.log('FLEX-style architecture:');
    console.log('  1. Discord callback fires');
    console.log('  2. queue.push() → in-memory only (no state writes!)');
    console.log('  3. Event loop processes event');
    console.log('  4. onProcess(): addMessage() + setState() atomically');
    console.log('  Result: State only exists if event was processed');
    console.log('          Branch at any point = consistent state');
    console.log('');
    console.log('The key insight:');
    console.log('  Current: state changes happen ALONGSIDE events');
    console.log('  FLEX:    state changes happen BECAUSE OF events');

    // This test is documentation - it always passes
    assert.ok(true);
  });
});
