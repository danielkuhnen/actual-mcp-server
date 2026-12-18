// tests/fiwell/tools_exclude.test.js
//
// Fiwell fork: MCP_TOOLS_EXCLUDE takes single operations out after MCP_TOOLSETS and MCP_TOOLS
// select. Staging uses it so manage_budget_files can switch between a person's own budgets
// while import and export stay off.
//
//   - with the staging settings, manage_budget_files is listed with the switch action only;
//     switch and bank sync are allowed, import, export and the session tools are refused;
//   - the same settings without the exclusion would list import and export, so the exclusion
//     is what removes them;
//   - an empty or missing exclusion changes nothing;
//   - it works on the legacy surface too;
//   - an unknown or compact name stops startup.
//
// Run: npm run build && node tests/fiwell/tools_exclude.test.js

import assert from 'assert';

process.env.ACTUAL_SERVER_URL ??= 'http://127.0.0.1:5999';
process.env.ACTUAL_PASSWORD ??= 'dummy';
process.env.ACTUAL_BUDGET_SYNC_ID ??= '00000000-0000-0000-0000-000000000000';
for (const k of ['MCP_TOOLSETS', 'MCP_TOOLS', 'MCP_TOOLS_EXCLUDE', 'MCP_READ_ONLY', 'MCP_TOOL_SURFACE', 'MCP_EXPERIMENTAL']) delete process.env[k];

let passed = 0;
let failed = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  ok: ${label}`); passed++; }
  catch (err) { console.error(`  FAIL: ${label} -> ${err.message}`); failed++; }
}
console.log('\n[fiwell-tools-exclude]');

const { z } = await import('zod');
const manager = (await import('../../dist/src/actualToolsManager.js')).default;
const { isOperationPublished, operationUnavailableError } = await import('../../dist/src/lib/toolsets.js');
const { ToolUnavailableError } = await import('../../dist/src/lib/errors.js');

// The [env] of fly.staging.toml.
const STAGING = {
  toolsets: 'context,transactions,analysis,budget,rules,schedules,structure,query',
  tools: 'manage_accounts,manage_budget_files',
  exclude: 'actual_budgets_import,actual_budgets_export',
  readOnly: false,
  surface: 'compact',
};
const selectorValues = (name) => {
  const props = z.toJSONSchema(manager.getTool(name).inputSchema).properties ?? {};
  return [...((props.action ?? props.topic)?.enum ?? [])].sort();
};

await manager.initialize(STAGING);

await check('staging: manage_budget_files is listed with the switch action only', () => {
  assert.ok(manager.policy.published.includes('manage_budget_files'));
  assert.deepStrictEqual(selectorValues('manage_budget_files'), ['switch']);
});

await check('staging: the description offers switch and neither import nor export', () => {
  const text = manager.getTool('manage_budget_files').description;
  assert.match(text, /^Switch the active budget; pick one `action`/);
  assert.match(text, /\nswitch: budget_name/);
  assert.doesNotMatch(text, /import|export/i);
});

await check('staging: switch and bank sync are allowed', () => {
  assert.ok(isOperationPublished(manager.policy, 'actual_budgets_switch'));
  assert.ok(isOperationPublished(manager.policy, 'actual_bank_sync'));
});

await check('staging: import, export and the session tools are refused, naming MCP_TOOLSETS', () => {
  for (const op of ['actual_budgets_import', 'actual_budgets_export', 'actual_session_list', 'actual_session_close']) {
    assert.ok(!isOperationPublished(manager.policy, op), op);
    const err = operationUnavailableError(manager.policy, op, 'manage_budget_files');
    assert.ok(err instanceof ToolUnavailableError, op);
    assert.strictEqual(err.setting, 'MCP_TOOLSETS', op);
  }
});

await check('staging: manage_accounts keeps every action, bank_sync included', () => {
  assert.ok(selectorValues('manage_accounts').includes('bank_sync'));
});

await check('without the exclusion the same settings would list import and export', async () => {
  await manager.initialize({ ...STAGING, exclude: '' });
  assert.deepStrictEqual(selectorValues('manage_budget_files'), ['export', 'import', 'switch']);
  assert.ok(isOperationPublished(manager.policy, 'actual_budgets_import'));
});

await check('an empty or missing exclusion publishes exactly what upstream does', async () => {
  const { exclude: _ignored, ...upstream } = STAGING;
  await manager.initialize(upstream);
  const a = [...manager.policy.published];
  await manager.initialize({ ...upstream, exclude: ' , ' });
  assert.deepStrictEqual([...manager.policy.published], a);
});

await check('legacy surface: an excluded tool is neither published nor callable', async () => {
  await manager.initialize({ toolsets: 'all', tools: '', exclude: 'actual_budgets_import', readOnly: false, surface: 'legacy' });
  assert.ok(!manager.policy.published.includes('actual_budgets_import'));
  assert.ok(manager.policy.published.includes('actual_budgets_switch'));
  assert.strictEqual(manager.policy.hidden.get('actual_budgets_import'), 'MCP_TOOLSETS');
});

await check('an unknown name stops startup', async () => {
  await assert.rejects(manager.initialize({ ...STAGING, exclude: 'actual_budgets_nope' }), /Unknown tool in MCP_TOOLS_EXCLUDE: "actual_budgets_nope"/);
});

await check('a compact name stops startup (the exclusion is per operation)', async () => {
  await assert.rejects(manager.initialize({ ...STAGING, exclude: 'manage_budget_files' }), /Unknown tool in MCP_TOOLS_EXCLUDE: "manage_budget_files"/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
