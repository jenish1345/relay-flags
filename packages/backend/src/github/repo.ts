/**
 * Thin helpers over the GitHub REST API (installation-scoped Octokit).
 * We use `octokit.request('VERB /path')` everywhere so each call is explicit.
 */
import type { Octokit } from '@octokit/core';
import { componentLogger } from '../logger.js';

const log = componentLogger('github');

export interface RepoRef {
  owner: string;
  repo: string;
}

export const splitRepo = (fullName: string): RepoRef => {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) throw new Error(`bad repo name ${fullName}`);
  return { owner, repo };
};

export async function getDefaultBranch(o: Octokit, r: RepoRef): Promise<string> {
  const { data } = await o.request('GET /repos/{owner}/{repo}', { ...r });
  return data.default_branch;
}

/** All file paths in the repo at `ref` (blobs only). */
export async function listFiles(o: Octokit, r: RepoRef, ref: string): Promise<string[]> {
  const { data } = await o.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { ...r, tree_sha: ref, recursive: '1' });
  return data.tree.filter((t) => t.type === 'blob' && t.path).map((t) => t.path!);
}

/** File contents at `ref`, or null if it doesn't exist. */
export async function readFile(o: Octokit, r: RepoRef, path: string, ref: string): Promise<string | null> {
  try {
    const { data } = await o.request('GET /repos/{owner}/{repo}/contents/{path}', { ...r, path, ref });
    if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) return null;
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

/**
 * Create `branch` from `base` with the given full-file contents in ONE commit
 * (Git Data API: blobs → tree → commit → ref). Returns the commit sha.
 */
export async function commitFiles(
  o: Octokit, r: RepoRef, base: string, branch: string, files: { path: string; content: string }[], message: string,
): Promise<string> {
  const { data: baseRef } = await o.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { ...r, ref: `heads/${base}` });
  const baseSha = baseRef.object.sha;
  const { data: baseCommit } = await o.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { ...r, commit_sha: baseSha });

  const tree = await Promise.all(
    files.map(async (f) => {
      const { data: blob } = await o.request('POST /repos/{owner}/{repo}/git/blobs', { ...r, content: f.content, encoding: 'utf-8' });
      return { path: f.path, mode: '100644' as const, type: 'blob' as const, sha: blob.sha };
    }),
  );
  const { data: newTree } = await o.request('POST /repos/{owner}/{repo}/git/trees', { ...r, base_tree: baseCommit.tree.sha, tree });
  const { data: commit } = await o.request('POST /repos/{owner}/{repo}/git/commits', {
    ...r, message, tree: newTree.sha, parents: [baseSha],
  });
  await o.request('POST /repos/{owner}/{repo}/git/refs', { ...r, ref: `refs/heads/${branch}`, sha: commit.sha });
  log.info({ ...r, branch, files: files.map((f) => f.path), sha: commit.sha }, 'branch committed');
  return commit.sha;
}

export async function openPullRequest(o: Octokit, r: RepoRef, args: { head: string; base: string; title: string; body: string }) {
  const { data } = await o.request('POST /repos/{owner}/{repo}/pulls', { ...r, ...args });
  log.info({ ...r, pr: data.number }, 'pull request opened');
  return data;
}

export async function comment(o: Octokit, r: RepoRef, issueNumber: number, body: string) {
  await o.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...r, issue_number: issueNumber, body });
  log.info({ ...r, issue: issueNumber, chars: body.length }, 'comment posted');
}

export async function react(o: Octokit, r: RepoRef, commentId: number, content: '+1' | 'eyes' | 'rocket' | 'confused') {
  await o.request('POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions', { ...r, comment_id: commentId, content }).catch(() => {});
}

export async function getPermission(o: Octokit, r: RepoRef, username: string) {
  const { data } = await o.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', { ...r, username });
  return { permission: data.permission, roleName: (data as { role_name?: string }).role_name };
}
