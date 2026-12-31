/// <reference types="node" />
/**
 * Commit message validator:
 *
 * - `bun scripts/check-commits.ts <base>`: checks non-merge commits in `<base>..HEAD`.
 * - `bun scripts/check-commits.ts --head`: checks `HEAD`.
 * - `bun scripts/check-commits.ts --message <file>`: checks a commit message draft (`commit-msg`).
 *
 * Rules: English Conventional Commits, <= 50-char subject, no trailing period.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "chore",
  "ci",
  "build",
  "revert",
];
const SUBJECT = new RegExp(`^(?:${TYPES.join("|")})(?:\\([A-Za-z0-9.,/_-]+\\))?!?: \\S.*$`);
const NON_ENGLISH = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const MAX_SUBJECT = 50;

export type Commit = { readonly sha: string; readonly author: string; readonly message: string };

/** Findings for one commit; empty when it conforms. */
export const commitFindings = (commit: Commit): string[] => {
  const [subject = ""] = commit.message.split("\n");
  const bot = commit.author.startsWith("dependabot");
  const findings: string[] = [];
  if (!SUBJECT.test(subject)) {
    findings.push(`subject is not \`type(scope): subject\` with a type of ${TYPES.join(", ")}`);
  }
  if (!bot && subject.length > MAX_SUBJECT) {
    findings.push(
      `subject is ${String(subject.length)} characters; the limit is ${String(MAX_SUBJECT)}`,
    );
  }
  if (!bot && subject.endsWith(".")) {
    findings.push("subject ends with a period");
  }
  if (NON_ENGLISH.test(commit.message)) {
    findings.push("message is not English");
  }
  return findings.map((finding) => `${commit.sha.slice(0, 8)} "${subject}": ${finding}`);
};

const readCommits = (rangeArgs: ReadonlyArray<string>): Commit[] =>
  execFileSync("git", ["log", "--no-merges", "--format=%H%x1f%an%x1f%B%x1e", ...rangeArgs], {
    encoding: "utf8",
  })
    .split("\u001E")
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record !== "")
    .map((record) => {
      const [sha = "", author = "", message = ""] = record.split("\u001F");
      return { sha, author, message };
    });

/** Draft message stripped of comments and scissors footer. */
export const draftMessage = (text: string): string => {
  const [body = ""] = text.split(/^# -+ >8 -+$/m);
  return body
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
};

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  if (first === undefined || (first === "--message" && second === undefined)) {
    throw new Error("usage: bun scripts/check-commits.ts <base> | --head | --message <file>");
  }
  const commits =
    first === "--message" && second !== undefined
      ? [{ sha: "(draft)", author: "", message: draftMessage(readFileSync(second, "utf8")) }]
      : first === "--head"
        ? readCommits(["-n", "1", "HEAD"])
        : readCommits([`${first}..HEAD`]);
  const findings = commits
    .filter((commit) => !/^(?:Merge|Revert|fixup!|squash!) /.test(commit.message))
    .flatMap((commit) => commitFindings(commit));
  for (const finding of findings) {
    console.error(finding);
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else if (first !== "--message") {
    console.log("commits: ok");
  }
}
