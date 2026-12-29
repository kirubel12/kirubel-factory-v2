import { neutralize, ZWSP } from "@factory/github";

/** GitLab runs a line such as `/merge` in a description as a command from the token's user. */
const QUICK_ACTION = /^([^\S\n]*(?:>[^\S\n]*)*)\/(?=[a-z])/gimu;
const CLOSING = /\b(clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)\b(?=[^\n]*?(?:#\d|\bGL-\d|\bissue:|\/(?:issues|work_items)\/\d|\b[A-Z][A-Z0-9_]+-\d))/gi;

/** Keeps agent text from mentioning anyone, closing an issue on merge, or running a quick action. The reader sees the same text. */
export const neutralizeForGitLab = (text: string): string =>
  neutralize(text)
    .replace(/\r\n?/g, "\n")
    .replace(QUICK_ACTION, `$1${ZWSP}/`)
    .replace(CLOSING, (word: string) => `${word[0]}${ZWSP}${word.slice(1)}`);
