export const TASK_TYPES = ['copy', 'ui', 'bugfix', 'feature'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export interface RepoSnapshot {
  files: string[]; // every path in the repo
  contents: Record<string, string>; // text of the files we show the model
  conventions: string | null; // RELAY.md: how to wire flags in this repo
  allowedPaths: string[]; // from .relay.json; empty = anything
  flagHelper: string; // from .relay.json; the function that checks a flag, e.g. isTreatment
}

export interface Plan {
  task_type: TaskType;
  summary: string; // one sentence, shown on the PR
  approach: string; // what the new code path does
  files_in_scope: string[];
  flag_name: string; // relay_<snake_case>
  hypothesis: string; // what we expect the experiment to show
}

export interface FileChange {
  path: string;
  content: string; // full new file content
}

export interface CodeChange {
  files: FileChange[];
  pr_title: string;
  pr_body: string;
}

export interface Review {
  approved: boolean;
  issues: string[];
  summary: string;
}
