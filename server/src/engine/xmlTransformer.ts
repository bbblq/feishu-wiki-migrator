/**
 * High-fidelity Feishu Docx XML transformer for cross-organization migration.
 *
 * Preserves:
 *  - Inline images (`<img>`) with width/height/caption/name/align -> downloaded & rewritten to `path="@./media/..."`
 *  - Inline file attachments (`<source>`, standalone or inside `<figure view-type="Card|Preview">`)
 *    -> downloaded with original filename & rewritten to `path="@./media/..."`
 *  - Embedded whiteboards (`<whiteboard>`) -> thumbnail snapshot image + warning
 *  - Cross-org user mentions (`<cite type="user">`) -> safe plain text
 *  - Internal Wiki/Doc links (`<cite type="doc">` & `<a href="...">`) -> rewritten using target token/URL map
 *  - Unsupported cross-org blocks (`<synced_reference>`, `<vc-transcribe-tab>`) -> safe callout notice + warning
 *  - Unique `<title>` matching the wiki node title
 */

import { parseSheetTokenPair, type EmbeddedSheetSnapshot } from './embeddedSheet';

export interface WhiteboardInnerImage {
  sourceImageToken: string;
  localRelPath: string;
}

export interface NativeWhiteboardExport {
  format: 'raw' | 'svg';
  relPath: string;
  innerImages?: WhiteboardInnerImage[];
}

export interface XmlTransformInput {
  xml: string;
  title: string;
  referenceMap?: Record<string, Record<string, Record<string, unknown>>>;
  tokenMapping: Record<string, string>;
  urlMapping: Record<string, string>;
  rewriteLinks: boolean;
  mediaConcurrency?: number;
  downloadMedia: (token: string, preferredName?: string) => Promise<string | null>;
  /** Optional native whiteboard exporter (raw OpenAPI nodes or SVG) for zero-degradation editable whiteboards! */
  exportWhiteboardNative?: (token: string) => Promise<NativeWhiteboardExport | null>;
  downloadWhiteboard: (token: string) => Promise<string | null>;
  /** Optional embedded spreadsheet exporter for zero-degradation native `<sheet>` migration. */
  exportEmbeddedSheet?: (spreadsheetToken: string, sheetId: string) => Promise<EmbeddedSheetSnapshot | null>;
}

export interface XmlTransformResult {
  xml: string;
  /** XML safe for initial Drive `docs +create` (strips `<sub-page-list/>` which only works once mounted in Wiki). */
  driveCreateXml: string;
  hasSubPageList: boolean;
  /** Raw whiteboard JSON payloads in document order, to apply to `new_blocks` (type=whiteboard) after `docs +create`. */
  rawWhiteboardPayloads: Array<{
    sourceToken: string;
    relPath: string;
    innerImages?: WhiteboardInnerImage[];
  }>;
  /** Embedded sheet snapshots in document order, to populate into newly created blank `<sheet>` blocks after `docs +create`. */
  embeddedSheetPayloads: Array<{
    sourceToken: string;
    sourceSheetId: string;
    snapshot: EmbeddedSheetSnapshot;
  }>;
  embeddedSheetCount: number;
  downloadedMediaCount: number;
  downloadedAttachmentCount: number;
  whiteboardCount: number;
  rewrittenLinkCount: number;
  unresolvedInternalLinks: string[];
  warnings: string[];
}

export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replace(/"/g, '&quot;');
}

function unescapeXmlAttr(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Parse attributes from a tag attribute string into a key->value map (unescaped). */
export function parseAttrs(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1];
    const rawVal = match[2] !== undefined ? match[2] : (match[3] ?? '');
    attrs[key] = unescapeXmlAttr(rawVal);
  }
  return attrs;
}

/** Serialize attributes back to XML attribute string. */
function serializeAttrs(attrs: Record<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}="${escapeXmlAttr(v)}"`);
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

/** Resolve attributes referenced via `ref="..."` in `referenceMap`. */
export function resolveRefAttrs(
  attrs: Record<string, string>,
  preferredGroups: string[],
  referenceMap?: Record<string, Record<string, Record<string, unknown>>>,
): Record<string, string> {
  const ref = attrs.ref;
  if (!ref || !referenceMap) return attrs;

  let resolved: Record<string, unknown> | undefined;
  for (const group of preferredGroups) {
    if (referenceMap[group]?.[ref]) {
      resolved = referenceMap[group][ref];
      break;
    }
  }
  if (!resolved) {
    for (const [group, entries] of Object.entries(referenceMap)) {
      if (group === 'comments' || !entries || typeof entries !== 'object') continue;
      if (entries[ref]) {
        resolved = entries[ref];
        break;
      }
    }
  }
  if (!resolved) return attrs;

  const merged: Record<string, string> = { ...attrs };
  for (const [k, v] of Object.entries(resolved)) {
    if (v === undefined || v === null) continue;
    if (!(k in merged)) {
      merged[k] = String(v);
    }
  }
  return merged;
}

function normalizeAtPath(relPath: string): string {
  const cleaned = relPath.replace(/\\/g, '/');
  if (cleaned.startsWith('@./')) return cleaned;
  if (cleaned.startsWith('@')) return `@./${cleaned.slice(1).replace(/^\.\//, '')}`;
  return `@${cleaned.startsWith('./') ? cleaned : `./${cleaned}`}`;
}

async function replaceAsync(
  input: string,
  regex: RegExp,
  replacer: (...args: string[]) => Promise<string>,
  concurrency = 4,
): Promise<string> {
  const matches: Array<{ index: number; length: number; args: string[] }> = [];
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, flags);
  let m: RegExpExecArray | null;
  while ((m = cloned.exec(input)) !== null) {
    matches.push({ index: m.index, length: m[0].length, args: Array.from(m) });
    if (m[0].length === 0) cloned.lastIndex += 1;
  }
  if (matches.length === 0) return input;

  const limit = Math.max(1, Math.min(concurrency, matches.length));
  const replacements = new Array<string>(matches.length);
  let cursor = 0;

  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= matches.length) break;
      replacements[idx] = await replacer(...matches[idx].args);
    }
  });
  await Promise.all(workers);

  let out = '';
  let lastIndex = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i];
    out += input.slice(lastIndex, item.index);
    out += replacements[i];
    lastIndex = item.index + item.length;
  }
  out += input.slice(lastIndex);
  return out;
}

const FEISHU_DOC_URL_RE =
  /^(https?:\/\/[^/?#]+)\/(wiki|docx|doc|sheets|base|bitable|slides|file)\/([A-Za-z0-9_-]+)([^#]*)(#.*)?$/i;

/**
 * Pure helper to rewrite internal Feishu Wiki/Doc `<cite type="doc">` and `<a href="...">`
 * links using the current `tokenMapping` & `urlMapping`. Reused by both Phase 1 (`transformDocxXml`)
 * and Phase 3 (forward internal link fixup).
 */
export function rewriteXmlInternalLinks(
  inputXml: string,
  tokenMapping: Record<string, string>,
  urlMapping: Record<string, string>,
  referenceMap?: Record<string, Record<string, Record<string, unknown>>>,
): { xml: string; rewrittenLinkCount: number; unresolvedInternalLinks: string[] } {
  let xml = inputXml;
  let rewrittenLinkCount = 0;
  const unresolvedInternalLinks: string[] = [];

  const CITE_RE = /<cite\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cite>)/gi;
  xml = xml.replace(CITE_RE, (full, attrStr, inner) => {
    const attrs = resolveRefAttrs(parseAttrs(attrStr), ['cite', 'doc'], referenceMap);
    if (attrs.type !== 'doc') return full;
    const oldDocId = attrs['doc-id'] || attrs.token;
    if (!oldDocId) return full;
    const mapped = tokenMapping[oldDocId];
    if (mapped) {
      rewrittenLinkCount += 1;
      const nextAttrs: Record<string, string> = { ...attrs, 'doc-id': mapped };
      delete nextAttrs.ref;
      delete nextAttrs['table-id'];
      delete nextAttrs['view-id'];
      return inner ? `<cite${serializeAttrs(nextAttrs)}>${inner}</cite>` : `<cite${serializeAttrs(nextAttrs)}/>`;
    }
    if (!unresolvedInternalLinks.includes(oldDocId)) {
      unresolvedInternalLinks.push(oldDocId);
    }
    return full;
  });

  const ANCHOR_RE = /<a\b([^>]*?)>/gi;
  xml = xml.replace(ANCHOR_RE, (full, attrStr) => {
    const attrs = parseAttrs(attrStr);
    const href = attrs.href;
    if (!href) return full;
    const m = FEISHU_DOC_URL_RE.exec(href);
    if (!m) return full;
    const [, origin, segment, oldToken, query, hash] = m;
    const mappedUrl = urlMapping[oldToken];
    if (mappedUrl) {
      rewrittenLinkCount += 1;
      const nextHref = `${mappedUrl}${hash ?? ''}`;
      return `<a${serializeAttrs({ ...attrs, href: nextHref })}>`;
    }
    const mappedToken = tokenMapping[oldToken];
    if (mappedToken) {
      rewrittenLinkCount += 1;
      const nextHref = `${origin}/${segment}/${mappedToken}${query ?? ''}${hash ?? ''}`;
      return `<a${serializeAttrs({ ...attrs, href: nextHref })}>`;
    }
    if (/(?:feishu\.cn|larksuite\.com|doubao\.com)/i.test(origin)) {
      if (!unresolvedInternalLinks.includes(oldToken)) {
        unresolvedInternalLinks.push(oldToken);
      }
    }
    return full;
  });

  return { xml, rewrittenLinkCount, unresolvedInternalLinks };
}

export async function transformDocxXml(input: XmlTransformInput): Promise<XmlTransformResult> {
  const warnings: string[] = [];
  const unresolvedInternalLinks: string[] = [];
  const rawWhiteboardPayloads: Array<{
    sourceToken: string;
    relPath: string;
    innerImages?: WhiteboardInnerImage[];
  }> = [];
  const embeddedSheetPayloads: Array<{
    sourceToken: string;
    sourceSheetId: string;
    snapshot: EmbeddedSheetSnapshot;
  }> = [];
  let embeddedSheetCount = 0;
  let downloadedMediaCount = 0;
  let downloadedAttachmentCount = 0;
  let whiteboardCount = 0;
  let rewrittenLinkCount = 0;

  let xml = input.xml ?? '';
  const mediaConcurrency = Math.max(1, input.mediaConcurrency ?? 4);

  // 1. Inline images: <img .../> or <img ...>...</img>
  const IMG_RE = /<img\b([^>]*?)(?:\/>|>(.*?)<\/img>)/gis;
  xml = await replaceAsync(
    xml,
    IMG_RE,
    async (fullMatch, attrStr) => {
      const rawAttrs = parseAttrs(attrStr);
      const attrs = resolveRefAttrs(rawAttrs, ['img', 'image'], input.referenceMap);
      const token = attrs.token || attrs.src || attrs['file-token'] || attrs.file_token;

      // External public href image with no internal media token: keep as-is
      if (!token && attrs.href) {
        return fullMatch;
      }
      if (!token) {
        return fullMatch;
      }

      try {
        const savedRelPath = await input.downloadMedia(token, attrs.name);
        if (!savedRelPath) {
          warnings.push(`图片下载失败（token: ${token}），已降级为文本提示`);
          return `<p>[图片迁移失败: ${escapeXmlText(attrs.name || token)}]</p>`;
        }
        downloadedMediaCount += 1;
        const nextAttrs: Record<string, string> = {
          path: normalizeAtPath(savedRelPath),
        };
        for (const keep of ['width', 'height', 'caption', 'name', 'align']) {
          if (attrs[keep]) nextAttrs[keep] = attrs[keep];
        }
        return `<img${serializeAttrs(nextAttrs)}/>`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`图片下载异常（token: ${token}）: ${msg}`);
        return `<p>[图片迁移失败: ${escapeXmlText(attrs.name || token)}]</p>`;
      }
    },
    mediaConcurrency,
  );

  // 2. Inline file attachments: <source .../> or <source ...>...</source>
  // Preserves any surrounding <figure view-type="Card|Preview">...</figure> automatically.
  const SOURCE_RE = /<source\b([^>]*?)(?:\/>|>(.*?)<\/source>)/gis;
  xml = await replaceAsync(
    xml,
    SOURCE_RE,
    async (fullMatch, attrStr) => {
      const rawAttrs = parseAttrs(attrStr);
      const attrs = resolveRefAttrs(rawAttrs, ['source', 'file', 'attachment'], input.referenceMap);
      const token = attrs.token || attrs['file-token'] || attrs.file_token;
      const fileName = attrs.name || attrs.filename || attrs.title;

      if (!token) {
        return fullMatch;
      }

      try {
        const savedRelPath = await input.downloadMedia(token, fileName);
        if (!savedRelPath) {
          warnings.push(`文档附件下载失败（${fileName || token}）`);
          return `<p>[附件迁移失败: ${escapeXmlText(fileName || token)}]</p>`;
        }
        downloadedAttachmentCount += 1;
        const nextAttrs: Record<string, string> = {
          path: normalizeAtPath(savedRelPath),
        };
        if (fileName) nextAttrs.name = fileName;
        return `<source${serializeAttrs(nextAttrs)}/>`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`文档附件下载异常（${fileName || token}）: ${msg}`);
        return `<p>[附件迁移失败: ${escapeXmlText(fileName || token)}]</p>`;
      }
    },
    mediaConcurrency,
  );

  // 3. Embedded whiteboards: prefer native editable whiteboard (raw OpenAPI nodes -> SVG -> PNG snapshot fallback!)
  const WB_RE = /<whiteboard\b([^>]*?)(?:\/>|>(.*?)<\/whiteboard>)/gis;
  xml = await replaceAsync(
    xml,
    WB_RE,
    async (_fullMatch, attrStr) => {
      const rawAttrs = parseAttrs(attrStr);
      const attrs = resolveRefAttrs(rawAttrs, ['whiteboard', 'board'], input.referenceMap);
      const token = attrs.token || attrs.src || attrs['whiteboard-id'] || '';
      whiteboardCount += 1;

      if (token && input.exportWhiteboardNative) {
        try {
          const native = await input.exportWhiteboardNative(token);
          if (native?.format === 'raw') {
            rawWhiteboardPayloads.push({
              sourceToken: token,
              relPath: native.relPath,
              innerImages: native.innerImages,
            });
            return '<whiteboard type="blank"/>';
          }
          if (native?.format === 'svg') {
            return `<whiteboard type="svg" path="${escapeXmlAttr(normalizeAtPath(native.relPath))}"/>`;
          }
        } catch {
          // Fall through to thumbnail snapshot
        }
      }

      if (token) {
        try {
          const thumbPath = await input.downloadWhiteboard(token);
          if (thumbPath) {
            warnings.push(`文档内嵌画板（token: ${token}）原生导出未成功，已降级为高清快照图片迁入`);
            return `<img path="${escapeXmlAttr(normalizeAtPath(thumbPath))}" caption="原画板快照（跨组织迁移）"/>`;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`文档内嵌画板缩略图下载失败（token: ${token}）: ${msg}`);
        }
      }
      warnings.push(`文档内嵌画板（token: ${token || 'unknown'}）无法跨组织直接复制，已保留占位提示`);
      return `<callout emoji="⚠️" background-color="light-yellow" border-color="yellow"><p>原文档此处为飞书画板（token: ${escapeXmlText(token || 'unknown')}），跨组织暂不支持直接复制</p></callout>`;
    },
    1, // Keep deterministic order so rawWhiteboardPayloads matches `new_blocks` order 1-to-1!
  );

  // 3b. Embedded spreadsheets: export from Org A and replace with `<sheet type="blank"/>` so Org B creates a native editable sheet!
  if (input.exportEmbeddedSheet) {
    const SHEET_RE = /<sheet\b([^>]*?)(?:\/>|>(.*?)<\/sheet>)/gis;
    xml = await replaceAsync(
      xml,
      SHEET_RE,
      async (fullMatch, attrStr) => {
        const rawAttrs = parseAttrs(attrStr);
        const attrs = resolveRefAttrs(rawAttrs, ['sheet', 'spreadsheet'], input.referenceMap);
        if (attrs.type === 'blank') {
          return fullMatch;
        }
        const pair = parseSheetTokenPair(attrs.token || attrs.src, attrs['sheet-id'] || attrs.sheet_id);
        if (!pair) {
          return fullMatch;
        }
        embeddedSheetCount += 1;
        try {
          const snapshot = await input.exportEmbeddedSheet!(pair.spreadsheetToken, pair.sheetId);
          if (snapshot) {
            embeddedSheetPayloads.push({
              sourceToken: pair.spreadsheetToken,
              sourceSheetId: pair.sheetId,
              snapshot,
            });
            return '<sheet type="blank"/>';
          }
          warnings.push(
            `文档内嵌电子表格读取失败（token: ${pair.spreadsheetToken}, sheet-id: ${pair.sheetId}），已保留占位提示`,
          );
          return `<callout emoji="⚠️" background-color="light-yellow" border-color="yellow"><p>原文档此处为内嵌电子表格（token: ${escapeXmlText(pair.spreadsheetToken)}），读取失败，已保留占位提示</p></callout>`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(
            `文档内嵌电子表格读取异常（token: ${pair.spreadsheetToken}, sheet-id: ${pair.sheetId}）: ${msg}`,
          );
          return `<callout emoji="⚠️" background-color="light-yellow" border-color="yellow"><p>原文档此处为内嵌电子表格（token: ${escapeXmlText(pair.spreadsheetToken)}），跨组织读取异常：${escapeXmlText(msg)}</p></callout>`;
        }
      },
      1, // Preserve document order so embeddedSheetPayloads matches created blank `<sheet>` blocks 1-to-1!
    );
  }

  // 4. Cross-org @user mentions: <cite type="user" .../> or <cite type="user" ...>Name</cite>
  const CITE_USER_RE = /<cite\b([^>]*?type\s*=\s*["']user["'][^>]*?)(?:\/>|>(.*?)<\/cite>)/gis;
  xml = xml.replace(CITE_USER_RE, (_full, _attrStr, inner) => {
    const label = typeof inner === 'string' && inner.trim().length > 0 ? inner.trim() : '@原组织成员';
    return escapeXmlText(label);
  });

  // 5 & 6. Internal doc cites and anchor links
  if (input.rewriteLinks) {
    const linkPass = rewriteXmlInternalLinks(xml, input.tokenMapping, input.urlMapping, input.referenceMap);
    xml = linkPass.xml;
    rewrittenLinkCount += linkPass.rewrittenLinkCount;
    unresolvedInternalLinks.push(...linkPass.unresolvedInternalLinks);
  }

  // 6b. Unwrap <synced-source> / <synced_source> container tags (preserve inner content verbatim)
  const SYNCED_SOURCE_RE = /<synced[-_]source\b[^>]*>([\s\S]*?)<\/synced[-_]source>/gi;
  while (SYNCED_SOURCE_RE.test(xml)) {
    SYNCED_SOURCE_RE.lastIndex = 0;
    xml = xml.replace(SYNCED_SOURCE_RE, '$1');
  }

  // 7. Unsupported cross-org embedded blocks: <synced_reference>, <vc-transcribe-tab>
  const UNSUPPORTED_BLOCK_RE = /<(synced_reference|vc-transcribe-tab)\b([^>]*?)(?:\/>|>(.*?)<\/\1>)/gis;
  xml = xml.replace(UNSUPPORTED_BLOCK_RE, (_full, tagName) => {
    warnings.push(`原文档包含跨组织不支持的块 <${tagName}>，已降级为提示块`);
    return `<callout emoji="ℹ️" background-color="light-gray" border-color="gray"><p>原文档此处包含跨组织暂不支持直接复制的组件（${escapeXmlText(tagName)}）</p></callout>`;
  });

  // 8. Normalize <sub-page-list> (only valid once doc is mounted into Wiki!)
  const SUB_PAGE_LIST_RE = /<sub-page-list\b[^>]*?(?:\/>|>[\s\S]*?<\/sub-page-list>)/gi;
  const hasSubPageList = SUB_PAGE_LIST_RE.test(xml);
  if (hasSubPageList) {
    // Normalize any old attributes/tokens to canonical `<sub-page-list/>` for Wiki Phase 3 overwrite
    xml = xml.replace(SUB_PAGE_LIST_RE, '<sub-page-list/>');
  }

  // 9. Ensure <title> exists at the beginning
  if (!/<title\b[^>]*>[\s\S]*?<\/title>/i.test(xml)) {
    xml = `<title>${escapeXmlText(input.title || '未命名文档')}</title>\n${xml}`;
  }

  // During Phase 1 `docs +create` (in Drive, before wiki +move), strip `<sub-page-list/>` so Drive doesn't reject/corrupt it;
  // Phase 3 overwrites with the full `xml` containing `<sub-page-list/>` once mounted in Wiki!
  const driveCreateXml = hasSubPageList ? xml.replace(/<sub-page-list\/>/g, '') : xml;

  return {
    xml,
    driveCreateXml,
    hasSubPageList,
    rawWhiteboardPayloads,
    embeddedSheetPayloads,
    embeddedSheetCount,
    downloadedMediaCount,
    downloadedAttachmentCount,
    whiteboardCount,
    rewrittenLinkCount,
    unresolvedInternalLinks,
    warnings,
  };
}
