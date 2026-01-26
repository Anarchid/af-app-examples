# Async State Write Desync Test

Demonstrates a potential issue in the agent framework where external async sources
(like Discord callbacks) write directly to Chronicle, causing state changes to
happen outside the event loop's sequence ordering.

## The Problem

When Discord receives a message, `handleDiscordMessage()` is called as a callback:

```typescript
// Inside Discord callback (OUTSIDE event loop)
this.ctx.addMessage(...)      // Chronicle write #1, gets seq N
this.ctx.setState(...)        // Chronicle write #2, gets seq N+1
this.ctx.queue.push(...)      // Event queued for later processing
```

Later, when the event loop processes the queued event:

```typescript
// Inside event loop
// Event gets processed at seq M, where M > N+1
// But the state changes already happened at N and N+1!
```

## Why This Matters for Loom-of-Looms

The loom-of-looms architecture depends on being able to:

1. **Time-travel**: Query "what was the state at sequence S?"
2. **Branch**: Create a branch at sequence S with consistent state
3. **Replay**: Reconstruct state by replaying events in order

If state writes happen outside the event sequence, these guarantees break:

- Time-traveling to sequence N shows state that "shouldn't exist yet"
- The control log has no event at sequence N explaining the state change
- Branching at sequence N captures partial/inconsistent state

## The Fix (Conceptual)

Following the FLEX pattern from ts-connectome:

1. **Afferents (external sources) should only push events** - no direct state writes
2. **State writes happen during event processing** - with proper sequencing
3. **The event carries the data**, a module decides what to persist

```typescript
// Better: Discord callback only pushes event
handleDiscordMessage(msg) {
  this.ctx.queue.push({
    type: 'discord:raw-message',
    payload: msg,  // Raw data, no writes yet
  });
}

// State writes happen in onEvent(), during event loop processing
onEvent(event): EventResponse {
  if (event.type === 'discord:raw-message') {
    return {
      addMessages: [...],     // Batched write
      stateUpdates: {...},    // Batched write
    };
  }
}
```

## Running the Test

```bash
npm install
npm start
```

Expected output shows:
- Sequence advances immediately during Discord callback (before event processing)
- State contains conversation data before the event is processed
- Time-travel to intermediate sequences shows "future" state
