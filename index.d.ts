export interface LintOptions {
  /** Workspace root, the folder with the root package.json. Default: the current folder. */
  root?: string;
  /** Dockerfiles to check, relative to the root. Default: every Dockerfile in the repository. */
  files?: string[];
  /** Docker build context. Default: worked out per Dockerfile. */
  context?: string;
  /** Require every workspace manifest before each install. */
  strict?: boolean;
  /** Workspaces to skip, by name or folder. */
  ignore?: string[];
  /** Values for build arguments. */
  buildArgs?: Record<string, string>;
}

export interface MissingManifest {
  name: string;
  /** Workspace folder, relative to the root. */
  dir: string;
  reason: string;
  /** True when .dockerignore keeps the file out of the build. */
  ignored: boolean;
}

export interface Finding {
  file: string;
  /** Line of the install instruction. */
  line: number;
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  command: string;
  missing: MissingManifest[];
  /** Lines to insert before "line", or null when no COPY line can help. */
  fix: { line: number; lines: string[] } | null;
}

export interface Note {
  file: string;
  line: number;
  message: string;
}

export interface Report {
  dockerfiles: string[];
  /** Number of workspaces in the repository. */
  workspaces: number;
  /** Number of installs that were checked. */
  installs: number;
  findings: Finding[];
  /** Things the tool could not decide. They are not problems by themselves. */
  notes: Note[];
}

export interface FixReport extends Report {
  /** Files that were changed. The findings are what is left after the change. */
  fixed: { file: string; added: number }[];
}

/** Reports workspace manifests that are missing before an install. Reads files only. */
export function lint(options?: LintOptions): Report;

/** Adds the missing COPY lines to the Dockerfiles, then checks again. */
export function fix(options?: LintOptions): FixReport;
