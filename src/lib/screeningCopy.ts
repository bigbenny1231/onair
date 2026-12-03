/** Plain words for a Show Coin screening that said no, per check id (the checks' own `detail` states the rule, not what went wrong). */
const PROBLEM: Record<string, string> = {
  symbol_format: "The ticker must be 2 to 10 capital letters or digits",
  name_format: "The name must be 2 to 32 characters and cannot contain links",
  not_reserved: "That name looks like Onair or a major token. Try a different name",
  symbol_unique: "That ticker is already taken. Try a different ticker",
  creator_bonded: "Post your bond first",
  creator_not_excluded: "This wallet cannot launch a Show Coin",
  links_https: "Links in a coin must be https addresses",
  no_promise_terms: "Remove wording that promises gains or reads like a security",
  description_length: "The pitch is too long",
  metadata_matches: "The coin's metadata does not match its name and ticker",
  metadata_screenable: "The coin's metadata or image could not be checked",
};

/** What to tell a creator about one failed check: our wording for known ids, else the check's own detail (or its id). */
export function screeningProblem(c: { id: string; detail?: string }): string {
  return PROBLEM[c.id] ?? c.detail ?? c.id;
}

/** All failed checks as one sentence-ready list. */
export function screeningProblems(checks: { id: string; pass: boolean; detail?: string }[]): string {
  return checks.filter((c) => !c.pass).map(screeningProblem).join(". ");
}
