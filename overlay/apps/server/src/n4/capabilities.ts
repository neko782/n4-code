import { isN4Build } from "@t3tools/n4-build";

/**
 * Upstream capabilities an N4 server turns off, spread last into the advertised capabilities.
 * `triage` files issues in T3 Code's repository, `npmReleaseLookup` checks T3's npm releases and
 * `agentFeedback` reports to T3: none of them reach T3's services from N4.
 */
export const n4CapabilityOverrides = (): {
  readonly triage?: false;
  readonly npmReleaseLookup?: false;
  readonly agentFeedback?: false;
} => (isN4Build() ? { triage: false, npmReleaseLookup: false, agentFeedback: false } : {});
