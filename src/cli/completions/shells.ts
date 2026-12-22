/** Kept apart from the spec so `wv completions` can check its argument without loading the command tree. */
export const SHELLS = ["bash", "zsh", "fish", "nu"] as const;
export type Shell = (typeof SHELLS)[number];
