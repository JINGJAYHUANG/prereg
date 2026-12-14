import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const state = {
  kv: new Map(),
  resolvers: new Map(),
  globalAdmin: false,
  projectPerms: new Map(), // key -> Set(perm)
  editableIssues: new Set(),
  visibleIssues: new Set(),
  visibleProjects: [{ key: 'GRO', name: 'Growth' }],
  deleteShouldFail: new Set(),
  jiraCalls: [],
  confluenceThrows: false,
};
globalThis.__preregMock = state;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@forge/api' || specifier === '@forge/kvs' || specifier === '@forge/resolver') {
      return { url: `mock://${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'mock://@forge/resolver') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export default class Resolver {
            define(name, fn) { globalThis.__preregMock.resolvers.set(name, fn); }
            getDefinitions() { return globalThis.__preregMock.resolvers; }
          }
        `,
      };
    }
    if (url === 'mock://@forge/kvs') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const kvs = {
            get: async (k) => globalThis.__preregMock.kv.get(k),
            set: async (k, v) => { globalThis.__preregMock.kv.set(k, v); },
            delete: async (k) => { globalThis.__preregMock.kv.delete(k); },
          };
        `,
      };
    }
    if (url === 'mock://@forge/api') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function route(strings, ...values) {
            return strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');
          }
          function jsonRes(ok, status, data) {
            return { ok, status, json: async () => data, text: async () => JSON.stringify(data) };
          }
          async function handleJira(actor, path, opts = {}) {
            const s = globalThis.__preregMock;
            s.jiraCalls.push({ actor, path, method: opts.method ?? 'GET', body: opts.body });
            if (path.startsWith('/rest/api/3/mypermissions')) {
              const u = new URL('https://example.test' + path);
              const perm = u.searchParams.get('permissions');
              const projectKey = u.searchParams.get('projectKey');
              const issueKey = u.searchParams.get('issueKey');
              let have = false;
              if (issueKey) have = perm === 'EDIT_ISSUES' && s.editableIssues.has(issueKey);
              else if (projectKey) have = Boolean(s.projectPerms.get(projectKey)?.has(perm));
              else have = perm === 'ADMINISTER' && s.globalAdmin;
              return jsonRes(true, 200, { permissions: { [perm]: { havePermission: have } } });
            }
            if (path.startsWith('/rest/api/3/project/search')) {
              return jsonRes(true, 200, { values: s.visibleProjects });
            }
            if (path.startsWith('/rest/api/3/issue/') && path.includes('/properties/')) {
              return jsonRes(true, 200, {});
            }
            if (path.startsWith('/rest/api/3/issue/') && path.includes('/comment')) {
              return jsonRes(true, 201, { id: 'c1' });
            }
            if (path.startsWith('/rest/api/3/issue/') && opts.method === 'DELETE') {
              const key = path.slice('/rest/api/3/issue/'.length).split('?')[0];
              if (s.deleteShouldFail.has(key)) return jsonRes(false, 403, {});
              return jsonRes(true, 204, {});
            }
            if (path.startsWith('/rest/api/3/issue/')) {
              const key = path.slice('/rest/api/3/issue/'.length).split('?')[0];
              if (actor === 'user' && !s.visibleIssues.has(key)) return jsonRes(false, 404, {});
              const projectKey = key.split('-')[0];
              return jsonRes(true, 200, {
                key,
                id: key.replace(/\\D/g, '') || '1',
                fields: { summary: 'Experiment ' + key, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, project: { key: projectKey }, issuetype: { name: 'Task' } },
                properties: {},
              });
            }
            return jsonRes(true, 200, {});
          }
          async function handleConfluence(path, opts = {}) {
            if (globalThis.__preregMock.confluenceThrows) {
              throw new Error('Confluence unavailable');
            }
            if (path.startsWith('/wiki/api/v2/spaces')) {
              return jsonRes(true, 200, { results: [{ id: 'sp-1' }] });
            }
            if (path === '/wiki/api/v2/pages' && opts.method === 'POST') {
              return jsonRes(true, 201, { id: '999', title: 'Decision record', _links: { base: 'https://example.test/wiki', webui: '/spaces/GRO/pages/999' } });
            }
            return jsonRes(false, 404, {});
          }
          export default {
            asUser: () => ({
              requestJira: (p, o) => handleJira('user', p, o),
              requestConfluence: (p, o) => handleConfluence(p, o),
            }),
            asApp: () => ({
              requestJira: (p, o) => handleJira('app', p, o),
            }),
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

await import('../src/resolvers/index.js');
const {
  actionListExperiments, actionGetPlan, actionGetVerdict, actionSubmitResults, actionWriteRecord,
} = await import('../src/actions/index.js');
const {
  draftExperiment, lockExperiment, amendExperiment, submitReadout, writeDecisionRecord,
} = await import('../src/services/prereg.js');
const { sampleStep, sampleRemove } = await import('../src/services/sample.js');
const { buildPlan, fingerprint } = await import('../src/engine/plan.js');

const SPEC = {
  armsSpec: 'control:50, treatment:50',
  primarySpec: 'conversion | proportion | increase | baseline 5% | mde 10%',
  guardrailsSpec: '',
  secondarySpec: '',
  minDays: 14,
};

function makeLockedExp(key, issueKey, title) {
  const built = buildPlan({ alpha: 0.05, power: 0.8, minDays: 14, ...SPEC });
  const hash = fingerprint(built.plan);
  return {
    key,
    issueKey,
    projectKey: issueKey.split('-')[0],
    title,
    hypothesis: 'Secret hypothesis',
    state: 'running',
    verdict: 'not_ready',
    reasons: ['No results yet.'],
    launchDate: '2026-01-01',
    spec: { ...SPEC, alpha: 0.05, power: 0.8, minDays: 14 },
    plan: built.plan,
    versions: [{ version: 1, hash, at: '2026-01-01T00:00:00Z', plan: built.plan, changedFields: [], reason: 'locked' }],
    readouts: [],
    looks: 0,
    lastResult: { withheld: true, verdict: 'not_ready' },
    sample: true,
  };
}

function reset({ globalAdmin = false, visible = ['GRO-1'], editable = [], projectPerms = {}, deleteShouldFail = [], confluenceThrows = false } = {}) {
  state.kv.clear();
  state.jiraCalls.length = 0;
  state.globalAdmin = globalAdmin;
  state.visibleIssues = new Set(visible);
  state.editableIssues = new Set(editable);
  state.visibleProjects = [{ key: 'GRO', name: 'Growth' }];
  state.projectPerms = new Map(Object.entries(projectPerms).map(([k, v]) => [k, new Set(v)]));
  state.deleteShouldFail = new Set(deleteShouldFail);
  state.confluenceThrows = confluenceThrows;

  const exp1 = makeLockedExp('EXP-1', 'GRO-1', 'Public checkout test');
  const exp2 = makeLockedExp('EXP-2', 'SEC-9', 'Confidential pricing test');
  const exp3 = { ...makeLockedExp('EXP-3', 'SEC-10', 'Confidential draft'), state: 'draft', verdict: 'draft', versions: [], lastResult: null };
  state.kv.set('exps', ['EXP-1', 'EXP-2', 'EXP-3']);
  state.kv.set('exp:EXP-1', exp1);
  state.kv.set('issue:GRO-1', 'EXP-1');
  state.kv.set('exp:EXP-2', exp2);
  state.kv.set('issue:SEC-9', 'EXP-2');
  state.kv.set('exp:EXP-3', exp3);
  state.kv.set('issue:SEC-10', 'EXP-3');
  state.kv.set('sample-projects', ['GRO', 'SEC']);
  state.kv.set('sample:GRO', { D: '2026-01-01T00:00:00Z', keys: { a: 'GRO-1' }, experiments: ['EXP-1'], complete: true });
  state.kv.set('sample:SEC', { D: '2026-01-01T00:00:00Z', keys: { a: 'SEC-9' }, experiments: ['EXP-2'], complete: true });
}

test('portfolio, MCP tools, and resolvers hide experiments whose Jira work items the caller cannot view', async () => {
  reset({ visible: ['GRO-1'], editable: [] });

  const list = await actionListExperiments({});
  assert.equal(list.ok, true);
  assert.deepEqual(list.experiments.map((e) => e.experiment), ['EXP-1']);

  const secretPlan = await actionGetPlan({ experiment: 'EXP-2' });
  assert.equal(secretPlan.ok, false);
  assert.doesNotMatch(JSON.stringify(secretPlan), /Confidential pricing test|SEC-9/);

  const secretVerdict = await actionGetVerdict({ experiment: 'EXP-2' });
  assert.equal(secretVerdict.ok, false);

  const secretSubmit = await actionSubmitResults({ experiment: 'EXP-2', asOf: '2026-01-20', resultsCsv: 'arm,units,conversion\ncontrol,1000,50\ntreatment,1000,60' });
  assert.equal(secretSubmit.ok, false);

  const secretRecord = await actionWriteRecord({ experiment: 'EXP-2', spaceKey: 'GRO' });
  assert.equal(secretRecord.ok, false);

  const expResolver = state.resolvers.get('experiment');
  const deniedExp = await expResolver({ payload: { experiment: 'EXP-2' }, context: {} });
  assert.equal(deniedExp.ok, false);
  assert.doesNotMatch(JSON.stringify(deniedExp), /SEC-9|Confidential pricing test/);

  // P1-5: lock/submit/amend/record resolvers + amendExperiment on restricted draft never leak SEC-9/SEC-10 or state
  const probes = [
    await state.resolvers.get('lock')({ payload: { experiment: 'EXP-2' }, context: {} }),
    await state.resolvers.get('submit')({ payload: { experiment: 'EXP-2', csv: '' }, context: {} }),
    await state.resolvers.get('amend')({ payload: { experiment: 'EXP-2', field: 'alpha', value: 0.1, reason: 'x' }, context: {} }),
    await state.resolvers.get('record')({ payload: { experiment: 'EXP-2', spaceKey: 'GRO' }, context: {} }),
    await amendExperiment(state.kv.get('exp:EXP-3'), { field: 'alpha', value: 0.1, reason: 'probe draft state' }),
    await writeDecisionRecord(state.kv.get('exp:EXP-2'), 'GRO'),
  ];
  for (const p of probes) {
    assert.equal(p.ok, false);
    assert.equal(p.error, 'No experiment found.');
    assert.doesNotMatch(JSON.stringify(p), /SEC-9|SEC-10|draft/i);
  }

  const csvResolver = state.resolvers.get('validateCsv');
  const deniedCsv = await csvResolver({ payload: { experiment: 'EXP-2', csv: 'arm,units,conversion' }, context: {} });
  assert.equal(deniedCsv.ok, false);

  const portResolver = state.resolvers.get('portfolio');
  const port = await portResolver({});
  assert.equal(port.ok, true);
  assert.deepEqual(Object.keys(port.samples), ['GRO'], 'Restricted SEC sample project must be hidden');

  const settingsResolver = state.resolvers.get('settings');
  const settings = await settingsResolver({});
  assert.deepEqual(settings.sampleProjects, ['GRO']);
});

test('draft, lock, amend, and submitReadout enforce EDIT_ISSUES and block asApp property tampering', async () => {
  reset({ visible: ['GRO-1', 'GRO-2'], editable: [] });

  const deniedDraft = await draftExperiment({ issueKey: 'GRO-2', hypothesis: 'H', spec: SPEC });
  assert.equal(deniedDraft.ok, false);
  assert.match(deniedDraft.error, /permission to edit/i);
  assert.equal(state.kv.get('issue:GRO-2'), undefined);

  const exp1 = state.kv.get('exp:EXP-1');
  const deniedAmend = await amendExperiment(exp1, { field: 'alpha', value: 0.1, reason: 'Relax' });
  assert.equal(deniedAmend.ok, false);
  assert.match(deniedAmend.error, /permission to edit/i);

  const deniedSub = await submitReadout(exp1, {
    asOf: '2026-01-20',
    csv: 'arm,units,conversion\ncontrol,5000,250\ntreatment,5000,290',
    source: 'warehouse',
  });
  assert.equal(deniedSub.ok, false);
  assert.match(deniedSub.error, /permission to edit/i);
  assert.equal(state.jiraCalls.some((c) => c.path.includes('/properties/prereg')), false);

  // Authorized editor succeeds across draft -> lock -> submit -> amend
  state.editableIssues.add('GRO-2');
  const okDraft = await draftExperiment({ issueKey: 'GRO-2', hypothesis: 'H', spec: SPEC });
  assert.equal(okDraft.ok, true);
  const expNew = state.kv.get(`exp:${okDraft.experiment}`);
  const okLock = await lockExperiment(expNew, { launchDate: '2026-01-01', comment: false });
  assert.equal(okLock.ok, true);
  const locked = state.kv.get(`exp:${okDraft.experiment}`);
  const okSub = await submitReadout(locked, {
    asOf: '2026-01-20',
    csv: 'arm,units,conversion\ncontrol,5000,250\ntreatment,5000,290',
    source: 'warehouse',
  });
  assert.equal(okSub.ok, true);
});

test('saveSettings requires global ADMINISTER; sample ops check project permissions and preserve KVS on delete failure', async () => {
  reset({ globalAdmin: false, projectPerms: {} });

  const saveSettings = state.resolvers.get('saveSettings');
  const denied = await saveSettings({ payload: { settings: { alpha: 0.1 } } });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /administrator/i);
  assert.equal(state.kv.get('settings'), undefined);

  state.globalAdmin = true;
  const allowed = await saveSettings({ payload: { settings: { alpha: 0.1 } } });
  assert.equal(allowed.ok, true);
  assert.equal(state.kv.get('settings').alpha, 0.1);

  const deniedLoad = await sampleStep({ projectKey: 'NEWP', index: 0 });
  assert.equal(deniedLoad.ok, false);
  assert.match(deniedLoad.error, /create work items/i);

  // P1-2: index > 0 enforces CREATE_ISSUES, complete guard, and bounds
  const deniedStep1 = await sampleStep({ projectKey: 'GRO', index: 1 });
  assert.equal(deniedStep1.ok, false);
  assert.match(deniedStep1.error, /create work items/i);

  state.projectPerms.set('GRO', new Set(['CREATE_ISSUES']));
  const completeStep1 = await sampleStep({ projectKey: 'GRO', index: 1 });
  assert.equal(completeStep1.ok, false);
  assert.match(completeStep1.error, /already loaded/i);
  assert.equal((await sampleStep({ projectKey: 'GRO', index: -1 })).ok, false);
  assert.equal((await sampleStep({ projectKey: 'GRO', index: 99 })).ok, false);

  const deniedRemove = await sampleRemove('GRO');
  assert.equal(deniedRemove.ok, false);
  assert.match(deniedRemove.error, /delete work items/i);
  assert.ok(state.kv.get('exp:EXP-1'), 'Must not wipe KVS experiment without DELETE_ISSUES');

  // Even with DELETE_ISSUES, if Jira delete fails (403), keep KVS experiment intact
  state.projectPerms.set('GRO', new Set(['DELETE_ISSUES']));
  state.deleteShouldFail.add('GRO-1');
  const failedDel = await sampleRemove('GRO');
  assert.equal(failedDel.ok, false);
  assert.ok(state.kv.get('exp:EXP-1'), 'Failed Jira delete must not orphan/delete KVS experiment');
  assert.ok(state.kv.get('sample:GRO'));
});

test('Jira-only Confluence error and missing readout in exploratoryFor are handled cleanly', async () => {
  reset({ visible: ['GRO-1'], editable: ['GRO-1'], confluenceThrows: true });
  const exp1 = state.kv.get('exp:EXP-1');
  exp1.latestReadout = 'RO-MISSING';

  const rec = await writeDecisionRecord(exp1, 'GRO');
  assert.equal(rec.ok, false);
  assert.ok(rec.error);

  const amended = await amendExperiment(exp1, { field: 'alpha', value: 0.1, reason: 'Check exploratory null guard' });
  assert.equal(amended.ok, true);
  assert.equal(amended.exploratory, null);
});
