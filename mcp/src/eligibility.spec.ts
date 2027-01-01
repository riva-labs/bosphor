import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEligibility, parseLoginList, DEFAULT_POLICY, type GithubProfile } from './eligibility.ts';

const NOW = Date.parse('2027-01-01T00:00:00Z');
const profile = (over: Partial<GithubProfile> = {}): GithubProfile => ({
  id: 1,
  login: 'alice',
  createdAt: '2020-05-01T00:00:00Z',
  publicRepos: 4,
  ...over,
});

test('accepts an established developer account', () => {
  assert.deepEqual(checkEligibility(profile(), DEFAULT_POLICY, NOW), { eligible: true });
});

test('rejects an account younger than 30 days', () => {
  const r = checkEligibility(profile({ createdAt: '2026-12-20T00:00:00Z' }), DEFAULT_POLICY, NOW);
  assert.equal(r.eligible, false);
  assert.match((r as { reason: string }).reason, /30 days/);
});

test('accepts an account exactly 30 days old', () => {
  const r = checkEligibility(profile({ createdAt: '2026-12-02T00:00:00Z' }), DEFAULT_POLICY, NOW);
  assert.equal(r.eligible, true);
});

test('rejects an account with no public repository', () => {
  const r = checkEligibility(profile({ publicRepos: 0 }), DEFAULT_POLICY, NOW);
  assert.equal(r.eligible, false);
  assert.match((r as { reason: string }).reason, /public repository/);
});

test('rejects grantee accounts case-insensitively', () => {
  const r = checkEligibility(profile({ login: 'AliErcanOzgokce' }), DEFAULT_POLICY, NOW);
  assert.equal(r.eligible, false);
  assert.match((r as { reason: string }).reason, /Bosphor team/);
});

test('rejects an unparseable creation date instead of guessing', () => {
  assert.equal(checkEligibility(profile({ createdAt: 'nope' }), DEFAULT_POLICY, NOW).eligible, false);
});

test('parses a login list', () => {
  assert.deepEqual(parseLoginList(' Foo, bar ,,'), ['foo', 'bar']);
  assert.deepEqual(parseLoginList(undefined), []);
});
