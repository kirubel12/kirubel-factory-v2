import type { RepoFullName } from "@factory/core";
import { type GitLabClient, GitLabError } from "./http";

const NO_COMMIT = "0".repeat(40);
const FLUSH = Buffer.from("0000");
const BAND = { data: 1, progress: 2, fatal: 3 } as const;
const MESSAGE_MAX = 1_000;

/** GitLab took the push and then refused it by its own rules: a protected branch, a push rule or secret push protection. */
export class PushDeclined extends Error {
  override readonly name = "PushDeclined";
}

const line = (text: string) => {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body]);
};

function* lines(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at + 4 <= bytes.length; ) {
    const length = Number.parseInt(bytes.toString("latin1", at, at + 4), 16);
    if (Number.isNaN(length)) throw new Error("the git server's answer is not in packet lines");
    if (length >= 4) yield bytes.subarray(at + 4, at + length);
    at += Math.max(length, 4);
  }
}

function reportOf(answer: Buffer): { report: string[]; said: string } {
  const data: Buffer[] = [];
  const said: Buffer[] = [];
  for (const packet of lines(answer)) {
    if (packet[0] === BAND.data) data.push(packet.subarray(1));
    else if (packet[0] === BAND.progress || packet[0] === BAND.fatal) said.push(packet.subarray(1));
  }
  return { report: [...lines(Buffer.concat(data))].map((packet) => packet.toString().trim()), said: Buffer.concat(said).toString().replace(/\s+/g, " ").trim().slice(0, MESSAGE_MAX) };
}

/** Moves the branch from `from` to `to` in one step. The server refuses when the branch no longer points at `from`. */
export async function movePushedBranch(client: GitLabClient, repo: RepoFullName, move: { branch: string; from: string | null; to: string; pack: Buffer }): Promise<void> {
  const ref = `refs/heads/${move.branch}`;
  const command = line(`${move.from ?? NO_COMMIT} ${move.to} ${ref}\0report-status side-band-64k agent=kirubel-factory`);
  const answer = Buffer.from(await client.git(repo, "git-receive-pack", Buffer.concat([command, FLUSH, move.pack])));
  const { report, said } = reportOf(answer);
  if (report.includes("unpack ok") && report.includes(`ok ${ref}`)) return;
  const refusal = report.find((entry) => entry.startsWith("ng "))?.slice(`ng ${ref} `.length) ?? report.find((entry) => entry.startsWith("unpack ")) ?? "the git server reported no result";
  const detail = [refusal, said].filter(Boolean).join(": ");
  if (/hook declined|protected|not allowed/i.test(detail)) throw new PushDeclined(`GitLab declined the push: ${detail}`);
  throw new GitLabError(409, "PUSH", ref, detail);
}
