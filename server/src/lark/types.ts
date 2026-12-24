/**
 * Lark-specific types: the injectable command runner, the `lark-cli` JSON
 * envelope shapes, and the adapter's constructor options.
 */

import type { Brand, Identity, IdentityMode } from '../../../shared/types';

export interface RunnerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
}

export interface CommandRunnerResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Injectable command runner. The default implementation (`NodeCommandRunner`)
 * spawns the resolved `lark-cli` executable with `shell: false`.
 */
export interface CommandRunner {
  run(args: string[], options?: RunnerOptions): Promise<CommandRunnerResult>;
}

/** The resolved executable plus any fixed prefix args (e.g. `cmd.exe /c`). */
export interface ResolvedCommand {
  command: string;
  prefixArgs: string[];
}

export interface LarkOkEnvelope<T = unknown> {
  ok: true;
  identity?: Identity;
  data: T;
}

export interface LarkErrorBody {
  type?: string;
  subtype?: string;
  code?: string | number;
  message?: string;
  hint?: string;
  missing_scopes?: string[];
  console_url?: string;
}

export interface LarkErrEnvelope {
  ok: false;
  error: LarkErrorBody;
}

export type LarkEnvelope = LarkOkEnvelope | LarkErrEnvelope;

export interface LarkCliAdapterOptions {
  profileName: string;
  brand: Brand;
  identityMode: IdentityMode;
  /** Inject a custom runner (used by unit tests). Defaults to `NodeCommandRunner`. */
  commandRunner?: CommandRunner;
  /** Override the resolved binary (used by unit tests to avoid real spawn). */
  larkCliBin?: string;
  /** For `resolveLarkCliCommand`, defaults to `process.execPath`. */
  execPath?: string;
  /** For `resolveLarkCliCommand`, defaults to `process.platform`. */
  platform?: string;
  /** For `resolveLarkCliCommand`, defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}
