# Tool Result Persistence Test

This example demonstrates a persistence gap in the agent framework where tool results
are lost on restart because they're held in agent memory rather than persisted to Chronicle.

## The Bug

When an agent calls a tool:
1. The assistant message with `tool_use` is persisted to Chronicle
2. The tool executes and returns a result
3. The result is stored in `agent._state.toolResults` (memory only)
4. If the system crashes/restarts before the next inference, the tool result is lost
5. On restart, the conversation has a dangling `tool_use` with no `tool_result`

## Impact

- **Completed flows**: Low impact (the answer is in the assistant's response)
- **Interrupted mid-tool**: HIGH impact - conversation is inconsistent
- **Time-travel/branching**: Context may not match messages

## Running the Test

```bash
npm install
npm start
```

## Expected Output

The test will confirm the bug exists:

```
=== Tool Result Persistence Test ===
Tool use blocks found: 2
Tool result blocks found: 1

BUG CONFIRMED: tool_use exists without tool_result
   The conversation is in an inconsistent state.
   Tool results are lost on restart.
```

## The Fix

In `agent-framework/src/framework.ts`, after tool execution completes:

```typescript
// Persist tool result as a message BEFORE passing to agent
await this.contextManager.addMessage('user', [{
  type: 'tool_result',
  tool_use_id: result.callId,
  content: JSON.stringify(result.data),
  is_error: result.isError,
}]);
```

When the fix is implemented, the second test's assertion can be uncommented to verify.
