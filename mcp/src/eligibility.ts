/**
 * Who may use the connector: a GitHub account that looks like a real developer,
 * old enough and with public work. Anyone who passes may use the trial,
 * including the Bosphor team; team accounts are left out of the KPI export
 * instead (see GRANTEE_LOGINS), since the M4 KPI counts only unaffiliated
 * developers.
 */

/** The GitHub profile fields the policy reads. */
export interface GithubProfile {
  id: number;
  login: string;
  /** ISO timestamp the account was created. */
  createdAt: string;
  publicRepos: number;
}

export interface EligibilityPolicy {
  minAccountAgeDays: number;
  minPublicRepos: number;
}

export type Eligibility = { eligible: true } | { eligible: false; reason: string };

export const DEFAULT_POLICY: EligibilityPolicy = {
  minAccountAgeDays: 30,
  minPublicRepos: 1,
};

/** AGREEMENT.md Appendix 1: the grantee's GitHub accounts (lower-cased), never counted in the KPI. */
export const GRANTEE_LOGINS: readonly string[] = ['ozb3', 'aliercanozgokce'];

const DAY_MS = 86_400_000;

export function checkEligibility(
  profile: GithubProfile,
  policy: EligibilityPolicy = DEFAULT_POLICY,
  now: number = Date.now(),
): Eligibility {
  const created = Date.parse(profile.createdAt);
  if (!Number.isFinite(created)) {
    return { eligible: false, reason: 'GitHub did not report when this account was created.' };
  }
  const ageDays = (now - created) / DAY_MS;
  if (ageDays < policy.minAccountAgeDays) {
    return {
      eligible: false,
      reason: `The developer trial needs a GitHub account that is at least ${policy.minAccountAgeDays} days old.`,
    };
  }
  if (profile.publicRepos < policy.minPublicRepos) {
    return {
      eligible: false,
      reason: 'The developer trial needs a GitHub account with at least one public repository.',
    };
  }
  return { eligible: true };
}

/** Parse a comma-separated login list from the environment. */
export function parseLoginList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}
