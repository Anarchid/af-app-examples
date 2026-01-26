/**
 * Inspect a preserved Chronicle store from the async-state-desync test.
 *
 * Usage:
 *   PRESERVE_STORE=1 npm test
 *   npm run inspect /tmp/async-desync-test-XXXXX
 */

import { JsStore } from 'chronicle';

const storePath = process.argv[2];

if (!storePath) {
  console.error('Usage: npm run inspect <store-path>');
  console.error('Example: npm run inspect /tmp/async-desync-test-5vLcMJ');
  process.exit(1);
}

const fullPath = storePath.endsWith('.chronicle')
  ? storePath
  : `${storePath}/test.chronicle`;

console.log(`\nOpening store at: ${fullPath}\n`);

const store = JsStore.open({ path: fullPath });

// Stats
console.log('=== Store Stats ===');
const stats = store.stats();
console.log(`Records: ${stats.recordCount}`);
console.log(`Blobs: ${stats.blobCount}`);
console.log(`Branches: ${stats.branchCount}`);
console.log(`States: ${stats.stateSlotCount}`);

// Branches
console.log('\n=== Branches ===');
const branches = store.listBranches();
for (const branch of branches) {
  console.log(`  ${branch.name} (head: ${branch.head})`);
}

// States
console.log('\n=== States ===');
const states = store.listStates();
for (const state of states) {
  console.log(`  ${state.id} (strategy: ${state.strategy}, ops since snapshot: ${state.opsSinceSnapshot})`);
  const value = store.getStateJson(state.id);
  console.log(`    Value: ${JSON.stringify(value, null, 2).split('\n').join('\n    ')}`);
}

// Records
console.log('\n=== Records ===');
const records = store.query({ limit: 20 });
for (const rec of records) {
  const payload = JSON.parse(rec.payload.toString('utf-8'));
  console.log(`  [${rec.sequence}] ${rec.recordType}`);
  console.log(`    ${JSON.stringify(payload).slice(0, 100)}${JSON.stringify(payload).length > 100 ? '...' : ''}`);
}

// Historical state inspection
console.log('\n=== Historical State at Each Sequence ===');
const discordStateId = 'modules/discord/state';
const maxSeq = store.currentSequence();
for (let seq = 0; seq <= maxSeq; seq++) {
  const state = store.getStateJsonAt(discordStateId, seq);
  const convKeys = state?.conversations ? Object.keys(state.conversations) : [];
  console.log(`  seq ${seq}: conversations = [${convKeys.join(', ')}]`);
}

store.close();
console.log('\nDone.');
