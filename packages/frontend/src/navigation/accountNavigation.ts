/** A switch may need permission to leave unfinished work. Only a delayed
 * confirmation needs another asynchronous check of the destination. */
export type AccountChangeGuard = (proceed: () => boolean | void, verify?: () => Promise<boolean>) => boolean | void;

// Each document has a single Studio. A menu choice, chat press or native
// activation supersedes earlier choices, including ones still fetching access.
let generation = 0;

export function beginAccountNavigation() {
  const choice = ++generation;
  return () => choice === generation;
}

export function invalidateAccountNavigation() {
  generation++;
}
