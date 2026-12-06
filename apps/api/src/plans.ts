// One place for what each plan costs and allows. Prices are set at half or less of the
// cheapest comparable competitor (see docs/pricing.md); change them here only.

export type Feature = 'git_pr' | 'apply' | 'drift' | 'approvals' | 'sso' | 'agents' | 'audit_export' | 'custom_policies';

export interface Plan {
  id: 'free' | 'team' | 'business' | 'enterprise';
  name: string;
  usdPerUserMonth: number | null;   // null = custom quote
  usdPerUserYear: number | null;
  maxUsers: number | null;          // null = unlimited
  maxProjects: number | null;
  runsPerMonth: number;             // included managed runs (plan + apply + drift)
  overageUsdPerRun: number | null;  // null = hard stop at the limit
  features: Feature[];
}

export const PLANS: Record<Plan['id'], Plan> = {
  free: {
    id: 'free', name: 'Free', usdPerUserMonth: 0, usdPerUserYear: 0,
    maxUsers: 2, maxProjects: 3, runsPerMonth: 25, overageUsdPerRun: null,
    features: ['git_pr'],
  },
  team: {
    id: 'team', name: 'Team', usdPerUserMonth: 15, usdPerUserYear: 150,
    maxUsers: 50, maxProjects: null, runsPerMonth: 250, overageUsdPerRun: 0.45,
    features: ['git_pr', 'apply', 'approvals'],
  },
  business: {
    id: 'business', name: 'Business', usdPerUserMonth: 39, usdPerUserYear: 390,
    maxUsers: null, maxProjects: null, runsPerMonth: 2000, overageUsdPerRun: 0.45,
    features: ['git_pr', 'apply', 'approvals', 'drift', 'sso', 'agents', 'audit_export', 'custom_policies'],
  },
  enterprise: {
    id: 'enterprise', name: 'Enterprise', usdPerUserMonth: null, usdPerUserYear: null,
    maxUsers: null, maxProjects: null, runsPerMonth: 100000, overageUsdPerRun: null,
    features: ['git_pr', 'apply', 'approvals', 'drift', 'sso', 'agents', 'audit_export', 'custom_policies'],
  },
};

// Published competitor list prices this pricing is measured against (USD, checked 2026-12-07).
export const COMPETITORS = [
  { name: 'Brainboard Pro', unit: 'per user per month', usd: 99 },
  { name: 'Scalr', unit: 'per run after 50 free', usd: 0.99 },
  { name: 'HCP Terraform Essentials', unit: 'per managed resource per month', usd: 0.10 },
  { name: 'Spacelift Starter', unit: 'per month', usd: 399 },
];

export function planOf(id: string): Plan {
  return PLANS[id as Plan['id']] ?? PLANS.free;
}

export function has(planId: string, f: Feature): boolean {
  return planOf(planId).features.includes(f);
}

export class LimitError extends Error {
  status = 402;
  constructor(public code: string, message: string) { super(message); }
}
