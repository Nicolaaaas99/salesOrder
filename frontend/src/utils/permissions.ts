/**
 * Access rights (2026-11-17). Every screen checks a RIGHT, never a role.
 * The user's rights come from the backend at login / on reload
 * (auth.RIGHTS: ADMIN = all; AGENT / SUPERVISOR = the role's defaults plus
 * the user's own changes, set on Users & Roles). This list must match the
 * backend's (checked by backend/tests/test_rights.py).
 */
export const RIGHT_KEYS = [
  "orders.assistant",
  "orders.entry",
  "orders.import",
  "orders.edi",
  "warehouse.switch",
  "pricereview.own",
  "pricereview.approve",
  "pricing.draft",
  "pricing.approve",
  "deals.draft",
  "deals.approve",
  "proposals.unlink",
  "analytics.deliveries",
  "analytics.intake",
  "analytics.csh",
  "analytics.csh.edit",
  "analytics.targets",
  "users.view",
] as const;

export type Right = (typeof RIGHT_KEYS)[number];

export function hasRight(rights: readonly string[] | null | undefined, right: Right): boolean {
  return !!rights && rights.includes(right);
}
