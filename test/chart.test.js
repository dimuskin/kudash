import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The Helm chart's ClusterRole and deploy/rbac.yaml grant the same rules: change both together.
const rulesOf = (text, re) => {
  const m = re.exec(text.replace(/\r\n/g, '\n'));
  assert.ok(m, 'rules block not found');
  return m[1].trim();
};

test('chart: ClusterRole rules match deploy/rbac.yaml', () => {
  const plain = rulesOf(readFileSync(new URL('../deploy/rbac.yaml', import.meta.url), 'utf8'), /kind: ClusterRole\nmetadata:\n {2}name: kudash-readonly\nrules:\n([\s\S]*?)\n---/);
  const chart = rulesOf(readFileSync(new URL('../charts/kudash/templates/clusterrole.yaml', import.meta.url), 'utf8'), /\nrules:\n([\s\S]*?)\n\{\{- with \.Values\.rbac\.extraRules/);
  assert.equal(chart, plain);
});

test('chart: no rule grants secrets, configmaps, logs, exec, proxy or a write verb', () => {
  const t = readFileSync(new URL('../charts/kudash/templates/clusterrole.yaml', import.meta.url), 'utf8');
  const rules = t.split('\n').filter((l) => !l.trim().startsWith('#'));
  for (const l of rules.filter((x) => /resources:/.test(x))) assert.doesNotMatch(l, /\b(secrets|configmaps|pods\/log|pods\/exec|pods\/attach|pods\/portforward|nodes\/proxy|services\/proxy|\*)\b/, l);
  for (const l of rules.filter((x) => /verbs:/.test(x))) assert.doesNotMatch(l, /\b(create|update|patch|delete|deletecollection|escalate|bind|impersonate|\*)\b/, l);
});
