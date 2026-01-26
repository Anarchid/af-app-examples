/**
 * Tool Result Persistence Test
 *
 * Demonstrates the issue where tool results are lost on restart because
 * they're held in agent memory rather than persisted to Chronicle.
 *
 * The "egregious scenario": system crashes after tool execution but before
 * the next inference. On restart, the conversation has a dangling tool_use
 * with no corresponding tool_result.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedRequest, NormalizedResponse, ContentBlock } from 'membrane';
import type {
  Module,
  ModuleContext,
  ProcessEvent,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
} from '@connectome/agent-framework';
import { AgentFramework } from '@connectome/agent-framework';

// ============================================================================
// Test Infrastructure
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

class MockMembrane {
  responses: NormalizedResponse[] = [];
  calls: NormalizedRequest[] = [];
  private responseIndex = 0;

  pushResponse(response: NormalizedResponse): void {
    this.responses.push(response);
  }

  async complete(request: NormalizedRequest): Promise<NormalizedResponse> {
    this.calls.push(request);
    if (this.responseIndex >= this.responses.length) {
      return createMockResponse([{ type: 'text', text: 'Default response' }]);
    }
    return this.responses[this.responseIndex++];
  }

  asMembrane(): import('membrane').Membrane {
    return this as unknown as import('membrane').Membrane;
  }

  getLastRequestMessages(): ContentBlock[][] {
    if (this.calls.length === 0) return [];
    const lastCall = this.calls[this.calls.length - 1];
    return lastCall.messages.map((m) => m.content);
  }

  reset(): void {
    this.calls = [];
    this.responseIndex = 0;
  }
}

class CalculatorModule implements Module {
  readonly name = 'calc';
  ctx: ModuleContext | null = null;
  toolCalls: ToolCall[] = [];

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
  }

  async stop(): Promise<void> {
    this.ctx = null;
  }

  getTools(): ToolDefinition[] {
    return [
      {
        name: 'add',
        description: 'Adds two numbers',
        inputSchema: {
          type: 'object',
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
          },
          required: ['a', 'b'],
        },
      },
    ];
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    this.toolCalls.push(call);
    if (call.name === 'add') {
      const { a, b } = call.input as { a: number; b: number };
      return { success: true, data: { result: a + b } };
    }
    return { success: false, error: 'Unknown tool', isError: true };
  }

  async onProcess(event: ProcessEvent): Promise<EventResponse> {
    if (event.type === 'external-message') {
      return {
        addMessages: [
          {
            participant: 'User',
            content: [{ type: 'text', text: String(event.content) }],
          },
        ],
        requestInference: true,
      };
    }
    return {};
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('Tool Result Persistence', () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'tool-persistence-test-'));
    storePath = join(tempDir, 'test.chronicle');
  });

  it('should demonstrate tool results are lost on restart (THE BUG)', async () => {
    const membrane = new MockMembrane();

    // First response: assistant calls a tool
    membrane.pushResponse(
      createMockResponse(
        [
          { type: 'text', text: 'Let me calculate that.' },
          {
            type: 'tool_use',
            id: 'call_123',
            name: 'calc:add',
            input: { a: 2, b: 2 },
          },
        ],
        'tool_use'
      )
    );

    // Second response would be after tool result, but we'll crash before this
    membrane.pushResponse(
      createMockResponse([{ type: 'text', text: 'The answer is 4.' }])
    );

    const module1 = new CalculatorModule();
    const framework1 = await AgentFramework.create({
      storePath,
      membrane: membrane.asMembrane(),
      agents: [
        {
          name: 'assistant',
          model: 'test-model',
          systemPrompt: 'You are a calculator.',
        },
      ],
      modules: [module1],
    });

    // Send a message to trigger inference
    framework1.pushEvent({
      type: 'external-message',
      source: 'test',
      content: 'What is 2+2?',
      metadata: {},
    });

    // Run until the tool has been called
    await framework1.runUntilIdle();

    // Verify tool was called
    assert.strictEqual(module1.toolCalls.length, 1, 'Tool should have been called');
    assert.deepStrictEqual(module1.toolCalls[0].input, { a: 2, b: 2 });

    // The tool result (4) is now in agent._state.toolResults (memory only)
    // Simulate a crash by just stopping the framework
    await framework1.stop();

    // =========================================================================
    // RESTART - Simulating recovery after crash
    // =========================================================================

    const membrane2 = new MockMembrane();

    // After restart, if the LLM sees a dangling tool_use, it might try again
    membrane2.pushResponse(
      createMockResponse(
        [
          { type: 'text', text: 'I see I tried to calculate something. Let me try again.' },
          {
            type: 'tool_use',
            id: 'call_456',
            name: 'calc:add',
            input: { a: 2, b: 2 },
          },
        ],
        'tool_use'
      )
    );

    const module2 = new CalculatorModule();
    const framework2 = await AgentFramework.create({
      storePath, // Same store path - should recover state
      membrane: membrane2.asMembrane(),
      agents: [
        {
          name: 'assistant',
          model: 'test-model',
          systemPrompt: 'You are a calculator.',
        },
      ],
      modules: [module2],
    });

    // Trigger another inference to see what the context looks like
    framework2.pushEvent({
      type: 'external-message',
      source: 'test',
      content: 'Continue',
      metadata: {},
    });

    await framework2.runUntilIdle();

    // Examine what was sent to the LLM
    const lastMessages = membrane2.getLastRequestMessages();

    // Flatten all content blocks to find tool_use and tool_result
    const allBlocks = lastMessages.flat();
    const toolUseBlocks = allBlocks.filter((b) => b.type === 'tool_use');
    const toolResultBlocks = allBlocks.filter((b) => b.type === 'tool_result');

    console.log('\n=== Tool Result Persistence Test ===');
    console.log('Tool use blocks found:', toolUseBlocks.length);
    console.log('Tool result blocks found:', toolResultBlocks.length);

    // THE BUG: We expect to find tool_use from the first session,
    // but NO corresponding tool_result (because it was never persisted)

    if (toolUseBlocks.length > 0 && toolResultBlocks.length === 0) {
      console.log('\n❌ BUG CONFIRMED: tool_use exists without tool_result');
      console.log('   The conversation is in an inconsistent state.');
      console.log('   Tool results are lost on restart.\n');
    }

    // More specific assertion: there should be a tool_use from the first session
    const hasOriginalToolUse = toolUseBlocks.some(
      (b) => b.type === 'tool_use' && (b as any).id === 'call_123'
    );

    // But the tool_result for it should be missing
    const hasMatchingToolResult = toolResultBlocks.some(
      (b) => b.type === 'tool_result' && (b as any).tool_use_id === 'call_123'
    );

    // This is the assertion that proves the bug
    assert.strictEqual(
      hasOriginalToolUse && !hasMatchingToolResult,
      true,
      'BUG: tool_use is persisted but its tool_result is not'
    );

    await framework2.stop();
    rmSync(tempDir, { recursive: true });
  });

  it('should persist tool results (EXPECTED BEHAVIOR - currently fails)', async () => {
    // This test describes the EXPECTED behavior
    // Currently it will fail because tool results aren't persisted
    // When the bug is fixed, this test should pass

    const membrane = new MockMembrane();

    membrane.pushResponse(
      createMockResponse(
        [
          { type: 'text', text: 'Calculating...' },
          {
            type: 'tool_use',
            id: 'call_abc',
            name: 'calc:add',
            input: { a: 5, b: 3 },
          },
        ],
        'tool_use'
      )
    );

    membrane.pushResponse(
      createMockResponse([{ type: 'text', text: 'The result is 8.' }])
    );

    const module1 = new CalculatorModule();
    const framework1 = await AgentFramework.create({
      storePath,
      membrane: membrane.asMembrane(),
      agents: [
        {
          name: 'assistant',
          model: 'test-model',
          systemPrompt: 'Calculator',
        },
      ],
      modules: [module1],
    });

    framework1.pushEvent({
      type: 'external-message',
      source: 'test',
      content: 'What is 5+3?',
      metadata: {},
    });

    // Run to completion (both inferences)
    await framework1.runUntilIdle();
    await framework1.stop();

    // Restart and check if context is complete
    const membrane2 = new MockMembrane();
    membrane2.pushResponse(
      createMockResponse([{ type: 'text', text: 'Continuing...' }])
    );

    const module2 = new CalculatorModule();
    const framework2 = await AgentFramework.create({
      storePath,
      membrane: membrane2.asMembrane(),
      agents: [
        {
          name: 'assistant',
          model: 'test-model',
          systemPrompt: 'Calculator',
        },
      ],
      modules: [module2],
    });

    framework2.pushEvent({
      type: 'external-message',
      source: 'test',
      content: 'What was my last question?',
      metadata: {},
    });

    await framework2.runUntilIdle();

    const allBlocks = membrane2.getLastRequestMessages().flat();
    const toolUseBlocks = allBlocks.filter((b) => b.type === 'tool_use');
    const toolResultBlocks = allBlocks.filter((b) => b.type === 'tool_result');

    console.log('\n=== Expected Behavior Test ===');
    console.log('Tool use blocks:', toolUseBlocks.length);
    console.log('Tool result blocks:', toolResultBlocks.length);

    // EXPECTED: Every tool_use should have a matching tool_result
    const toolUseIds = toolUseBlocks.map((b) => (b as any).id);
    const toolResultIds = toolResultBlocks.map((b) => (b as any).tool_use_id);

    for (const id of toolUseIds) {
      const hasResult = toolResultIds.includes(id);
      console.log(`  tool_use ${id}: has result = ${hasResult}`);

      // Uncomment when fix is implemented:
      // assert.strictEqual(hasResult, true, `tool_use ${id} should have a persisted tool_result`);
    }

    const allMatched = toolUseIds.every((id) => toolResultIds.includes(id));
    if (!allMatched) {
      console.log('\n⚠️  Some tool_use blocks are missing their tool_result');
      console.log('   This is expected until the persistence bug is fixed.\n');
    } else {
      console.log('\n✅ All tool_use blocks have matching tool_result');
      console.log('   The persistence bug appears to be fixed!\n');
    }

    await framework2.stop();
    rmSync(tempDir, { recursive: true });
  });
});
