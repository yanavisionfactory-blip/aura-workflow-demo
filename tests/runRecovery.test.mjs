import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  alternativeRecoveryPrompt,
  completedCanvaDesigns,
  needsRecovery,
  recoveryProgressMessage,
  recoveryForRun,
  providerCooldown,
  visibleRecoveryStepStatus,
} from '../src/lib/runRecovery.mjs';

test('Canva recovery carries exact saved designs, copy and export without creation instructions', () => {
  const design = { id: 'Design123', title: 'Saved deck', urls: { edit_url: 'https://www.canva.com/design/Design123/edit' } };
  const expected = { title: 'Saved deck', layout: 'slides', phases: [{ period: 'Offer', title: 'Offer', items: ['QA-MARKER'] }] };
  const value = { id: 'original-run', prompt: 'Read Drive folder files and create a presentation in Canva.', steps: [
    { id: 'create', operation: 'canva.presentation.create', status: 'completed', output: { resolved_arguments: expected, provider_result: { job: { id: 'import123', status: 'pending' } } } },
    { id: 'read', operation: 'canva.import.get', status: 'completed', output: { resolved_arguments: { import_id: 'import123' }, provider_result: { job: { id: 'import123', status: 'success', result: { designs: [design] } } } } },
    { id: 'get', operation: 'canva.design.get', status: 'completed', output: { provider_result: { design } } },
    { id: 'export', operation: 'canva.export.get', status: 'completed', output: { provider_result: { job: { id: 'export123', status: 'success', urls: ['https://export-download.canva.com/path/Design123/deck.pdf'] } } } },
  ] };
  const designs = completedCanvaDesigns(value);
  assert.equal(designs.length, 1);
  assert.deepEqual(designs[0].expected_presentation, expected);
  assert.equal(designs[0].pdf_exports[0].export_id, 'export123');
  const prompt = alternativeRecoveryPrompt(value);
  assert.match(prompt, /^Verify the existing Canva/);
  assert.match(prompt, /intelligence.presentation.review/);
  assert.match(prompt, /Do not create or import another presentation/);
  assert.doesNotMatch(prompt.split('\nSaved Canva result context')[0], /Read Drive folder files and create/);
  assert.equal(completedCanvaDesigns({ ...value, steps: value.steps.slice(0, 1) }).length, 0);
  const unrelated = completedCanvaDesigns({ ...value, steps: [value.steps[0], { ...value.steps[2], output: { provider_result: { design: { id: 'OtherDesign' } } } }] });
  assert.deepEqual(unrelated[0].expected_presentation, {});
});

test('empty audio recovery retries the saved video without export or external-write messaging', () => {
  const value = { status: 'waiting_for_action', plan_approved: true,
    blocker: { code: 'video_audio_retry_required', action: 'retry_step', retryable: true, step_id: 'video',
      message: 'The audio model returned an empty analysis.' },
    steps: [{ id: 'video', tool_slug: 'aura', operation: 'intelligence.video.review', status: 'failed', consequential: false }] };
  const result = recoveryForRun(value);
  assert.equal(result.canRetry, true);
  assert.equal(result.canSkip, false);
  assert.equal(result.buttonLabel, 'Retry video review');
  assert.match(result.fix, /same approved request/);
  assert.doesNotMatch(result.what + result.fix, /export|presentation|external action/);
});

test('a queued Google Ads quota retry shows its deadline after the server clears the step error', () => {
  const retryAt = new Date(Date.now() + 3_600_000).toISOString();
  const value = { public_status: 'recovering', autonomy_state: {
    last_step_id: 'ads-read', next_attempt_at: retryAt, last_decision_source: 'provider_rate_limit',
  } };
  const step = { id: 'ads-read', status: 'pending', error: null, output: { provider_retry_at: retryAt } };
  assert.deepEqual(providerCooldown(value, step), { retryAt, waiting: true });
  assert.equal(visibleRecoveryStepStatus(value, step), 'waiting_for_provider');
  assert.match(recoveryProgressMessage(value, step), /provider limited API requests.*Automatic retry:/);
  assert.match(recoveryProgressMessage(value, step), /completed work is saved/);
  assert.equal(providerCooldown(value, { ...step, id: 'later-read' }), null);
  assert.equal(visibleRecoveryStepStatus(value, { id: 'later-read', status: 'pending' }), 'pending');
  for (const status of ['completed', 'running', 'skipped']) {
    assert.equal(providerCooldown(value, { ...step, status }), null);
  }
  assert.equal(providerCooldown({ ...value, public_status: 'blocked' }, step), null);
  assert.equal(providerCooldown({ ...value, autonomy_state: {} }, step), null);
  assert.equal(providerCooldown(value, { ...step, output: { provider_retry_at: 'invalid' } }), null);
  const expired = new Date(Date.now() - 60_000).toISOString();
  const due = { ...value, autonomy_state: { last_step_id: step.id, next_attempt_at: expired } };
  const dueStep = { ...step, output: { provider_retry_at: expired } };
  assert.equal(visibleRecoveryStepStatus(due, dueStep), 'recovering');
  assert.match(recoveryProgressMessage(due, dueStep), /resuming the saved read/);
  assert.equal(providerCooldown(value, dueStep).retryAt, retryAt);
});

test('a failed Claude backup explains the cause and offers only the bounded content retry', () => {
  const value = { status: 'waiting_for_action',
    blocker: { code: 'claude_backup_failed', action: 'retry_step', retryable: true, step_id: 'claude',
      message: "Claude's API account has insufficient credits. AURA Intelligence backup also failed." },
    steps: [{ id: 'claude', tool_slug: 'anthropic', operation: 'anthropic.chat', status: 'failed', consequential: true }] };
  const result = recoveryForRun(value);
  assert.match(result.what, /Claude and AURA/);
  assert.match(result.why, /insufficient credits/);
  assert.equal(result.canRetry, true);
  assert.equal(result.canSkip, false);
  assert.equal(result.buttonLabel, 'Retry content generation');
  assert.match(result.fix, /existing review requirements/);
  assert.doesNotMatch(result.fix, /export|connect.*account|policy-safe/);
  const exhausted = recoveryForRun({ ...value, blocker: { ...value.blocker, retryable: false } });
  assert.equal(exhausted.canRetry, false);
  assert.match(exhausted.fix, /retry limit/);
});

const run = (patch = {}) => ({ id: 'saved-run', status: 'waiting_for_action',
  steps: [{ id: 'done', status: 'completed', consequential: false },
    { id: 'failed', position: 1, status: 'failed', consequential: false }],
  plan: { steps: [{}, {}] }, ...patch });

test('an incomplete source presentation offers plan repair instead of repeating the failed read', () => {
  const value = run({ blocker: { code: 'source_presentation_plan_required', action: 'review_plan',
    message: 'Read the actual project document contents before creating the presentation.', retryable: false } });
  const recovery = recoveryForRun(value);
  assert.equal(recovery.canRetry, false);
  assert.equal(recovery.canSkip, false);
  assert.equal(recovery.alternativeLabel, 'Repair presentation plan');
  assert.match(recovery.why, /actual project document contents/);
  assert.match(recovery.subtitle, /completed folder search.*preserved/);
});

test('presentation repair reuses only the unique confirmed folder and omits unrelated receipt fields', () => {
  const value = run({ prompt: 'Create a presentation from my Drive project folder', steps: [{
    id: 'folder', status: 'completed', operation: 'google-drive.find-folder',
    arguments: { nameSearchTerm: 'Music project' }, output: { provider_result: { ret: [{
      id: 'confirmed_folder', name: 'Music project', private_unrelated: 'DO_NOT_COPY',
    }] } },
  }] });
  assert.match(alternativeRecoveryPrompt(value), /confirmed_folder/);
  assert.match(alternativeRecoveryPrompt(value), /Read the relevant document contents/);
  assert.doesNotMatch(alternativeRecoveryPrompt(value), /DO_NOT_COPY/);
  value.steps[0].output.provider_result.ret.push({ id: 'other_folder', name: 'Music project' });
  assert.doesNotMatch(alternativeRecoveryPrompt(value), /confirmed_folder|other_folder/);
});

test('legacy guessed Sheets tab offers inspection and repair using the existing workbook receipt', () => {
  const saved = { prompt: 'Create the KPI dashboard', blocker: {
    code: 'no_safe_recovery', action: 'inspect_run', step_id: 'rows', retryable: false,
  }, steps: [
    { id: 'book', key: 'create_dashboard', status: 'completed', operation: 'google-sheets.new-spreadsheet',
      output: { provider_result: { ret: { spreadsheetId: 'real_existing_workbook', worksheetName: 'Dashboard',
        private_unrelated: 'DO_NOT_COPY' } } } },
    { id: 'rows', status: 'failed', tool_slug: 'google-sheets', operation: 'google-sheets.add-multiple-rows',
      arguments: { sheetId: '{{steps.create_dashboard.ret.spreadsheetId}}', worksheetId: 1 } },
  ] };
  const recovery = recoveryForRun(saved);
  assert.match(recovery.what, /unverified worksheet ID/);
  assert.equal(recovery.canRetry, false);
  assert.equal(recovery.alternativeLabel, 'Repair remaining Sheets steps');
  assert.match(recovery.fix, /existing workbook/);
  const prompt = alternativeRecoveryPrompt(saved);
  assert.match(prompt, /real_existing_workbook/);
  assert.match(prompt, /current cells first/);
  assert.match(prompt, /do not create replacements/);
  assert.doesNotMatch(prompt, /DO_NOT_COPY/);
  const failedCreate = structuredClone(saved);
  failedCreate.steps[0].status = 'failed';
  assert.doesNotMatch(alternativeRecoveryPrompt(failedCreate), /real_existing_workbook/);
  const bound = structuredClone(saved);
  bound.steps[1].arguments.worksheetId = '{{steps.tabs.worksheetId}}';
  assert.doesNotMatch(recoveryForRun(bound).what, /unverified worksheet ID/);
});

test('failed preparation can resume only with server proof of an unsubmitted action and pending review', () => {
  const step = { id: 'write', status: 'failed', consequential: true, operation: 'sheets.append',
    approval_status: 'pending', recovery: { phase: 'before_action', can_retry: true } };
  const saved = { status: 'waiting_for_action', steps: [step], blocker: {
    action: 'inspect_run', code: 'no_safe_recovery', step_id: 'write', retryable: false,
  } };
  const result = recoveryForRun(saved);
  assert.equal(result.canRetry, true);
  assert.equal(result.buttonLabel, 'Retry preparation');
  assert.match(result.fix, /require review/);
  for (const patch of [{ approval_status: 'approved' }, { recovery: { phase: 'after_dispatch', can_retry: false } },
    { recovery: undefined }, { status: 'completed' }]) {
    assert.equal(recoveryForRun({ ...saved, steps: [{ ...step, ...patch }] }).canRetry, false);
  }
});

test('AURA always launches into the original prompt flow', () => {
  const demo = readFileSync(new URL('../src/pages/Demo.jsx', import.meta.url), 'utf8');
  assert.match(demo, /useState\("input"\)/);
  assert.match(demo, /setPhase\("confirm"\)/);
  assert.doesNotMatch(demo, /getResumablePythonRun/);
  assert.doesNotMatch(demo, /RunAttentionNotice/);
});

test('all real interrupted states route to recovery, not final results', () => {
  for (const status of ['waiting_for_action', 'blocked', 'failed']) assert.equal(needsRecovery(status), true);
  for (const status of ['completed', 'awaiting_approval', 'running', 'cancelled']) assert.equal(needsRecovery(status), false);
});

test('backstage recovery never renders a raw failed step', () => {
  const recovering = { public_status: 'recovering' };
  const failed = { status: 'failed', error: 'private provider failure' };
  assert.equal(visibleRecoveryStepStatus(recovering, failed), 'recovering');
  assert.match(recoveryProgressMessage(recovering, failed), /resolving.*preserved/i);
  assert.equal(visibleRecoveryStepStatus({ public_status: 'waiting_for_action' }, failed), 'failed');
});

test('manual recovery appears only after AURA exhausts automatic recovery', () => {
  const result = recoveryForRun(run({
    autonomy_state: { handoff_reason_code: 'recovery_budget_exhausted' },
  }));
  assert.match(result.what, /remaining step automatically/i);
  assert.match(result.why, /every policy-safe automatic recovery/i);
  assert.match(result.fix, /remaining step again/i);
});

test('an unavailable repair pipeline offers no false retry', () => {
  const result = recoveryForRun(run({
    status: 'blocked',
    blocker: {
      kind: 'operator_action',
      code: 'automatic_repair_stopped',
      action: 'contact_support',
      retryable: false,
      message: 'Automatic repair is unavailable.',
    },
  }));
  assert.match(result.what, /stopped automatic repair/i);
  assert.match(result.fix, /run ID/);
  assert.match(result.subtitle, /No background retry is scheduled/i);
  assert.equal(result.canRetry, false);
  assert.equal(result.canSkip, false);
});

test('a proven rejected derivative offers one safe last-resort retry', () => {
  const result = recoveryForRun(run({
    blocker: {
      code: 'governed_derivative_retry_required',
      kind: 'human_action',
      action: 'retry_step',
      retryable: true,
      step_id: 'failed',
      message: 'Canva confirmed that no duplicate export was created.',
    },
  }));
  assert.equal(result.canRetry, true);
  assert.equal(result.buttonLabel, 'Try export again');
  assert.match(result.fix, /will not recreate/i);
});

test('a recorded write offers a saved-result recheck without replay', () => {
  const result = recoveryForRun(run({
    status: 'blocked',
    steps: [{ id: 'saved-write', status: 'failed', consequential: true }],
    blocker: {
      code: 'recorded_result_needs_review',
      kind: 'operator_action',
      action: 'recheck_saved_result',
      retryable: true,
      step_id: 'saved-write',
      message: 'The provider action was recorded, but AURA could not verify its result.',
    },
  }));
  assert.equal(result.canRetry, true);
  assert.equal(result.stepId, 'saved-write');
  assert.equal(result.buttonLabel, 'Recheck saved result');
  assert.match(result.fix, /without creating it again/i);
  assert.equal(recoveryForRun(run({ blocker: { action: 'recheck_saved_result', retryable: true } })).canRetry, false);
});

test('alternative recovery plans preserve safety boundaries and user direction', () => {
  const saved = run({
    prompt: 'Review creator candidates',
    error: 'client_id=SECRET-EXAMPLE',
  });
  const automatic = alternativeRecoveryPrompt(saved);
  assert.match(automatic, /different policy-safe approach/);
  assert.match(automatic, /do not repeat any external action whose outcome is uncertain/);
  assert.equal(automatic.includes('SECRET-EXAMPLE'), false);

  const userDirected = alternativeRecoveryPrompt(saved, 'Use the second verified Google account');
  assert.match(userDirected, /Use the second verified Google account/);
  assert.match(userDirected, /ask for approval before every new consequential action/);
});
test('read retries target the saved failed step and keep completed work', () => {
  const r = recoveryForRun(run());
  assert.equal(r.stepId, 'failed'); assert.equal(r.index, 1); assert.equal(r.canRetry, true);
  assert.equal(r.canSkip, false); assert.equal(r.buttonLabel, 'Retry this step');
});
test('writes and unknown consequential classification never offer replay', () => {
  for (const consequential of [true, undefined]) {
    const r = recoveryForRun(run({ steps: [{ id: 'write', status: 'failed', consequential }] }));
    assert.equal(r.canRetry, false); assert.equal(r.buttonLabel, 'Check status');
  }
});
test('skip is only offered for an explicitly optional failed step', () => {
  assert.equal(recoveryForRun(run({ plan: { steps: [{}, { optional: true }] } })).canSkip, true);
  assert.equal(recoveryForRun(run({ status: 'blocked', plan: { steps: [{}, { optional: true }] } })).canSkip, false);
});
test('retry budget and unknown network state prevent more mutations', () => {
  const exhausted = recoveryForRun(run({ execution_context: { __aura_recovery__: { failed: 3 } } }));
  assert.equal(exhausted.canRetry, false); assert.match(exhausted.fix, /retry limit/);
  assert.equal(recoveryForRun(run({ status: 'unknown' })).canRetry, false);
});
test('configuration errors explain operator action without leaking raw diagnostics', () => {
  const r = recoveryForRun(run({ error: 'connection configuration client_id=SECRET-EXAMPLE' }));
  assert.equal(r.canRetry, false); assert.match(r.why, /Signing in again/);
  assert.equal(JSON.stringify(r).includes('SECRET-EXAMPLE'), false);
});
test('final verification resumes review only, without a completed step ID', () => {
  const r = recoveryForRun(run({ steps: [{ id: 'done', status: 'completed' }], result: { verification: { passed: false } } }));
  assert.equal(r.canRetry, true); assert.equal(r.stepId, null);
  assert.equal(r.buttonLabel, 'Check the final result again');
});
test('a completed read-only Gmail plan can be replanned with full conversations', () => {
  const r = recoveryForRun(run({
    steps: [{ id: 'list', operation: 'gmail.list', status: 'completed', consequential: false },
      { id: 'get', operation: 'gmail.get', status: 'completed', consequential: false }],
    blocker: { code: 'final_result_unverified', action: 'inspect_run', message: 'Insufficient conversation history' },
  }));
  assert.equal(r.canRestartReadPlan, true);
  assert.equal(r.canRetry, false);
  assert.match(r.fix, /reads customer conversations and sent history/);
});
test('generic failures do not invent a cause or an applied fix', () => {
  const r = recoveryForRun(run());
  assert.match(r.why, /doesn't identify a specific cause/);
  assert.equal(r.buttonLabel.includes('Apply fix'), false);
});

test('Google resource authorization blockers explain the exact recovery path', () => {
  const result = recoveryForRun(run({
    steps: [{
      id: 'resolve-sheet',
      position: 0,
      status: 'failed',
      consequential: false,
      tool_slug: 'google',
      operation: 'drive.spreadsheet.resolve',
      error: 'This app connection needs your attention before AURA can continue.',
    }],
  }));
  assert.match(result.what, /Google Drive resource/);
  assert.match(result.why, /connected Google account/);
  assert.match(result.fix, /reconnect.*both original sheets/i);
  assert.equal(result.buttonLabel, 'Retry after reconnecting');
  assert.equal(JSON.stringify(result).includes('12Chkm'), false);
});

test("backend proof of no dispatch allows a consequential preparation retry", () => {
  const run = {status: "waiting_for_action", steps: [{id: "s", status: "failed", consequential: true,
    recovery: {phase: "before_action", can_retry: true}}]};
  const result = recoveryForRun(run);
  assert.equal(result.canRetry, true);
  assert.match(result.what, /before sending/);
  assert.doesNotMatch(result.fix, /already have happened/);
});

test("a dispatched write remains protected from duplicate retry", () => {
  const result = recoveryForRun({status: "waiting_for_action", steps: [{id: "s", status: "failed", consequential: true,
    recovery: {phase: "after_dispatch", can_retry: false}}]});
  assert.equal(result.canRetry, false);
  assert.match(result.fix, /already have happened/);
});

test("structured OAuth blockers offer the exact reconnect action", () => {
  const result = recoveryForRun(run({
    blocker: {
      code: "oauth_required",
      action: "reconnect_account",
      message: "Google Workspace authorization is no longer usable.",
      tool_slug: "google",
      connection_id: "google-connection",
      connected_account: "owner@example.com",
    },
  }));
  assert.equal(result.blockerAction, "reconnect_account");
  assert.equal(result.toolSlug, "google");
  assert.equal(result.connectionId, "google-connection");
  assert.equal(result.connectedAccount, "owner@example.com");
  assert.equal(result.canRetry, true);
  assert.equal(result.buttonLabel, "Reconnect account");
});

test("unavailable connector reports a repair pause without an unsafe retry", () => {
  const result = recoveryForRun(run({
    blocker: {
      code: "connection_unavailable",
      action: "wait_for_connector_repair",
      message: "Google Docs no longer has a verified connector release.",
      tool_slug: "google-docs",
    },
  }));
  assert.match(result.what, /connector.*repair/i);
  assert.match(result.fix, /No workflow step has started/);
  assert.equal(result.canRetry, true);
  assert.equal(result.buttonLabel, "Recheck connector");
});

test("resource ambiguity stops for a human choice instead of inventing a retry", () => {
  const result = recoveryForRun(run({
    blocker: {
      code: "resource_ambiguous",
      action: "choose_resource",
      message: "AURA found two spreadsheets named Creator Outreach.",
      resource_name: "Creator Outreach",
    },
  }));
  assert.equal(result.canRetry, false);
  assert.equal(result.canSkip, false);
  assert.equal(result.resourceName, "Creator Outreach");
  assert.match(result.why, /two spreadsheets/);
});

test("uncertain external effects never expose a replay button", () => {
  const result = recoveryForRun(run({
    blocker: {
      code: "external_effect_uncertain",
      action: "inspect_run",
      message: "The provider may have received this action.",
      step_id: "failed",
    },
  }));
  assert.equal(result.stepId, "failed");
  assert.equal(result.canRetry, false);
  assert.match(result.fix, /provider result/);
});


for (const operation of ['website.content.prepare', 'report.compose']) {
for (const blockerCode of ['no_safe_recovery', 'recovery_budget_exhausted']) {
test(`a repaired ${operation} can continue its saved run after ${blockerCode} without enabling writes`, () => {
  const blocked = {
    status: 'waiting_for_action',
    blocker: { code: blockerCode, action: 'inspect_run', step_id: 'content', retryable: false },
    steps: [{ id: 'source', status: 'completed', consequential: false },
      { id: 'content', status: 'failed', operation, consequential: false }],
  };
  const retry = recoveryForRun(blocked);
  assert.equal(retry.canRetry, true);
  assert.equal(retry.stepId, 'content');
  assert.equal(retry.buttonLabel, 'Retry content step');
  assert.match(retry.fix, /Completed source reads remain saved/);
  const saved = structuredClone(blocked);
  saved.steps[1].output = { provider_result: { kind: 'website_content' } };
  assert.equal(recoveryForRun(saved).buttonLabel, 'Recheck saved content');
  assert.match(recoveryForRun(saved).fix, /generation will not repeat/);
  for (const patch of [{ consequential: true }, { operation: 'wordpress-org.update-post' }]) {
    const unsafe = structuredClone(blocked);
    Object.assign(unsafe.steps[1], patch);
    assert.equal(recoveryForRun(unsafe).canRetry, false);
  }
});

}
}

test('saved Canva result explains the research gap without exposing raw model feedback', () => {
  const run = {
    status: 'waiting_for_action',
    blocker: { code: 'final_result_unverified', action: 'inspect_run', message: 'Generic pause' },
    result: { verification: { required_fixes: ['Complete internet research. Untrusted text.'] } },
    steps: [{ status: 'completed', operation: 'canva.import.get',
      output: { provider_result: { job: { status: 'success', result: { designs: [{ id: 'Design123' }] } } } } }],
  };
  const problem = recoveryForRun(run);
  assert.match(problem.what, /design is saved/);
  assert.match(problem.why, /online sources/);
  assert.doesNotMatch(problem.why, /Untrusted/);
  assert.match(problem.fix, /existing design/);
  assert.equal(problem.canRetry, false);
  run.blocker = { ...run.blocker, action: 'retry_final_review', retryable: true };
  assert.equal(recoveryForRun(run).canRetry, true);
  assert.match(recoveryForRun(run).fix, /No completed action/);
  run.steps = [];
  assert.doesNotMatch(recoveryForRun(run).what, /design is saved/);
});
