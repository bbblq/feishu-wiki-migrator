/**
 * Shared TypeScript types used by both the backend (server/) and the frontend
 * (client/, built in a later task). This file contains types only — no runtime
 * values — so it can be imported with `import type` everywhere.
 */

export type Brand = 'feishu' | 'lark';

export type IdentityMode = 'user' | 'bot';

export type Identity = 'user' | 'bot';

/**
 * Non-secret org connection metadata. Never contains `appSecret`; the secret is
 * piped to `lark-cli config init` via stdin only.
 */
export interface OrgConfig {
  brand: Brand;
  appId: string;
  profileName: string;
  identityMode: IdentityMode;
  configured: boolean;
}

export interface AppConfig {
  source: OrgConfig;
  target: OrgConfig;
  lastSourceUrl?: string;
  lastTargetUrl?: string;
}

export interface AuthState {
  profileName: string;
  brand: Brand;
  identity: Identity | null;
  verified: boolean;
  userName?: string;
  openId?: string;
  tokenStatus?: string;
  refreshTokenIssued?: boolean;
  scopes: string[];
  deviceCode?: string;
  verificationUrl?: string;
  expiresAt?: string;
}

export type WikiNodeType = 'origin' | 'shortcut';

export type WikiObjType = 'doc' | 'docx' | 'sheet' | 'bitable' | 'slides' | 'mindnote' | 'file';

export interface WikiSpace {
  spaceId: string;
  name: string;
  description?: string;
  nodeToken?: string;
}

export interface WikiNode {
  nodeToken: string;
  spaceId?: string;
  parentNodeToken?: string;
  originNodeToken?: string;
  owner?: string;
  creator?: string;
  title: string;
  nodeType: WikiNodeType;
  objType: WikiObjType;
  objToken?: string;
  url?: string;
  hasChild: boolean;
  /** Sibling display order index under its parent (0-based). */
  order?: number;
}

export type NodeMigrationStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';

export interface NodeMigrationRecord {
  /** Source wiki node token. */
  nodeToken: string;
  title: string;
  nodeType: WikiNodeType;
  objType: WikiObjType;
  parentSourceToken?: string;
  originSourceToken?: string;
  sourceObjToken?: string;
  sourceOwnerOpenId?: string;
  sourceCreatorOpenId?: string;
  sourceUrl?: string;
  order?: number;
  selected?: boolean;
  status: NodeMigrationStatus;
  /** Destination object token (docx/sheet/bitable/...) or node token. */
  targetObjToken?: string;
  targetNodeToken?: string;
  targetUrl?: string;
  strategyUsed?: string;
  warnings?: string[];
  unresolvedLinks?: string[];
  linksFixedCount?: number;
  hasSubPageList?: boolean;
  subPageListFixed?: boolean;
  ownerTransferredTo?: string;
  ownerTransferredName?: string;
  ownerTransferError?: string;
  attempts: number;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ContactUser {
  openId: string;
  name: string;
  email?: string;
  department?: string;
  isCrossTenant?: boolean;
}

export interface OwnerPersonPlan {
  sourceOpenId: string;
  sourceName: string;
  sourceEmail?: string;
  nodeCount: number;
  matchStatus: 'matched' | 'ambiguous' | 'unmatched';
  matchedUser?: ContactUser;
  candidates: ContactUser[];
  selectedTargetOpenId?: string;
  selectedTargetName?: string;
}

export interface OwnerTransferPlan {
  jobId: string;
  totalEligibleNodes: number;
  people: OwnerPersonPlan[];
  fallbackUser?: ContactUser;
}

export type MigrationJobStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface MigrationOptions {
  /** `xml-first` recreates docx from fetched XML; `word-export` round-trips via Word export. */
  docxMode: 'xml-first' | 'word-export';
  copyCovers: boolean;
  rewriteLinks: boolean;
  retryLimit: number;
  /** Number of concurrent workers for dual-end migration, media/attachment downloads, and fixups (1-32). */
  concurrency: number;
  /** Per-operation timeout in minutes for large file uploads/downloads/exports/imports (default 10, range 1-120). */
  timeoutMinutes?: number;
}

export interface MigrationJob {
  jobId: string;
  createdAt: string;
  updatedAt: string;
  status: MigrationJobStatus;
  sourceSpaceId?: string;
  sourceSpaceName?: string;
  sourceRootNodeToken?: string;
  /** Origin (e.g. https://org-a.feishu.cn) used to synthesize canonical source /wiki/<node_token> URLs. */
  sourceOrigin?: string;
  targetSpaceId?: string;
  targetSpaceName?: string;
  targetParentNodeToken?: string;
  /** Origin (e.g. https://org-b.feishu.cn) used to synthesize canonical target /wiki/<node_token> URLs. */
  targetOrigin?: string;
  rootNodeToken?: string;
  options: MigrationOptions;
  /** Flat list of node migration records in pre-order traversal preserving exact sibling order. */
  nodes: NodeMigrationRecord[];
  /** Source node/object token -> destination node/object token mapping. */
  tokenMapping: Record<string, string>;
  /** Source node token -> destination URL mapping. */
  urlMapping?: Record<string, string>;
  error?: string;
}

export type MigrationLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface MigrationLogEntry {
  ts: string;
  level: MigrationLogLevel;
  message: string;
  nodeToken?: string;
  context?: Record<string, unknown>;
}

export interface MigrationReport {
  jobId: string;
  status: MigrationJobStatus;
  totalNodes: number;
  completedNodes: number;
  failedNodes: number;
  skippedNodes: number;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  errors: string[];
}
