/**
 * Helpers for reading, sanitizing, and populating Feishu Docx embedded spreadsheets
 * (`<sheet id="..." sheet-id="..." token="..."></sheet>`) across organizations.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { LarkCliAdapter } from '../lark/cliAdapter';

export interface SheetDimensionSize {
  cols?: string;
  rows?: string;
  type?: string;
  width?: number;
  height?: number;
}

export interface EmbeddedSheetSnapshot {
  sourceSpreadsheetToken: string;
  sourceSheetId: string;
  startCol: number;
  startRow: number;
  endCol: number;
  endRow: number;
  /** Dense matrix of sanitized cell payloads matching (endRow - startRow + 1) x (endCol - startCol + 1). */
  rows: Array<Array<Record<string, unknown>>>;
  mergedCells: string[];
  columnWidths: Array<{ cols: string; type?: string; width?: number }>;
  rowHeights: Array<{ rows: string; type?: string; height?: number }>;
}

const VALID_FONT_LINES = new Set(['none', 'underline', 'line-through']);
const VALID_FONT_STYLES = new Set(['normal', 'italic']);
const VALID_FONT_WEIGHTS = new Set(['normal', 'bold']);
const VALID_H_ALIGN = new Set(['left', 'center', 'right']);
const VALID_V_ALIGN = new Set(['top', 'middle', 'bottom']);
const VALID_WORD_WRAP = new Set(['overflow', 'auto-wrap', 'word-clip']);
const VALID_BORDER_STYLE = new Set(['solid', 'dashed', 'dotted', 'double', 'none']);
const VALID_BORDER_WEIGHT = new Set(['thin', 'medium', 'thick']);
const BORDER_SIDES = ['top', 'bottom', 'left', 'right'] as const;

export function parseSheetTokenPair(
  rawToken?: string,
  explicitSheetId?: string,
): { spreadsheetToken: string; sheetId: string } | null {
  const tok = rawToken?.trim();
  const sid = explicitSheetId?.trim();
  if (tok && sid) {
    return { spreadsheetToken: tok, sheetId: sid };
  }
  if (tok) {
    const idx = tok.lastIndexOf('_');
    if (idx > 0 && idx < tok.length - 1) {
      return {
        spreadsheetToken: tok.slice(0, idx),
        sheetId: tok.slice(idx + 1),
      };
    }
  }
  return null;
}

export function colToIndex(col: string): number {
  const upper = col.trim().toUpperCase();
  let result = 0;
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return 0;
    result = result * 26 + (code - 64);
  }
  return result;
}

export function indexToCol(idx: number): string {
  let n = Math.floor(idx);
  if (n <= 0) return 'A';
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseA1Range(
  range: string,
): { startCol: number; startRow: number; endCol: number; endRow: number } | null {
  const cleaned = range.trim().replace(/^.*!/, '').replace(/\$/g, '');
  const m = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const c1 = colToIndex(m[1]);
  const r1 = parseInt(m[2], 10);
  const c2 = m[3] ? colToIndex(m[3]) : c1;
  const r2 = m[4] ? parseInt(m[4], 10) : r1;
  if (!c1 || !c2 || !Number.isFinite(r1) || !Number.isFinite(r2) || r1 <= 0 || r2 <= 0) {
    return null;
  }
  return {
    startCol: Math.min(c1, c2),
    startRow: Math.min(r1, r2),
    endCol: Math.max(c1, c2),
    endRow: Math.max(r1, r2),
  };
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).padStart(2, '0');
}

export function normalizeColorToHex(color: unknown): string | undefined {
  if (typeof color !== 'string') return undefined;
  const s = color.trim();
  if (!s) return undefined;

  const hex6 = /^#([0-9a-fA-F]{6})$/.exec(s);
  if (hex6) return `#${hex6[1].toLowerCase()}`;

  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(s);
  if (hex3) {
    const [r, g, b] = hex3[1].toLowerCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }

  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(s);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const a = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) return undefined;
    if (a === 0) return undefined;
    return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
  }

  return undefined;
}

export function sanitizeCellForWrite(rawCell: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  // Strictly mutually exclusive content fields: formula OR value.
  if (typeof rawCell.formula === 'string' && rawCell.formula.trim().startsWith('=')) {
    out.formula = rawCell.formula;
  } else if (rawCell.value !== undefined && rawCell.value !== null && rawCell.value !== '') {
    if (
      typeof rawCell.value === 'string' ||
      typeof rawCell.value === 'number' ||
      typeof rawCell.value === 'boolean'
    ) {
      out.value = rawCell.value;
    } else {
      out.value = String(rawCell.value);
    }
  }

  if (rawCell.cell_styles && typeof rawCell.cell_styles === 'object') {
    const srcStyle = rawCell.cell_styles as Record<string, unknown>;
    const cleanStyle: Record<string, unknown> = {};

    const bgHex = normalizeColorToHex(srcStyle.background_color);
    if (bgHex) cleanStyle.background_color = bgHex;

    const fgHex = normalizeColorToHex(srcStyle.font_color);
    if (fgHex) cleanStyle.font_color = fgHex;

    if (typeof srcStyle.font_family === 'string' && srcStyle.font_family.trim()) {
      cleanStyle.font_family = srcStyle.font_family;
    }
    if (typeof srcStyle.font_size === 'number' && Number.isFinite(srcStyle.font_size) && srcStyle.font_size > 0) {
      cleanStyle.font_size = srcStyle.font_size;
    }
    if (typeof srcStyle.font_line === 'string' && VALID_FONT_LINES.has(srcStyle.font_line)) {
      cleanStyle.font_line = srcStyle.font_line;
    }
    if (typeof srcStyle.font_style === 'string' && VALID_FONT_STYLES.has(srcStyle.font_style)) {
      cleanStyle.font_style = srcStyle.font_style;
    }
    if (typeof srcStyle.font_weight === 'string' && VALID_FONT_WEIGHTS.has(srcStyle.font_weight)) {
      cleanStyle.font_weight = srcStyle.font_weight;
    }
    if (typeof srcStyle.horizontal_alignment === 'string' && VALID_H_ALIGN.has(srcStyle.horizontal_alignment)) {
      cleanStyle.horizontal_alignment = srcStyle.horizontal_alignment;
    }
    if (typeof srcStyle.vertical_alignment === 'string' && VALID_V_ALIGN.has(srcStyle.vertical_alignment)) {
      cleanStyle.vertical_alignment = srcStyle.vertical_alignment;
    }
    if (typeof srcStyle.word_wrap === 'string' && VALID_WORD_WRAP.has(srcStyle.word_wrap)) {
      cleanStyle.word_wrap = srcStyle.word_wrap;
    }
    if (typeof srcStyle.number_format === 'string' && srcStyle.number_format.length > 0) {
      cleanStyle.number_format = srcStyle.number_format;
    }

    if (Object.keys(cleanStyle).length > 0) {
      out.cell_styles = cleanStyle;
    }
  }

  if (rawCell.border_styles && typeof rawCell.border_styles === 'object') {
    const srcBorders = rawCell.border_styles as Record<string, unknown>;
    const cleanBorders: Record<string, unknown> = {};
    for (const side of BORDER_SIDES) {
      const sideVal = srcBorders[side];
      if (!sideVal || typeof sideVal !== 'object') continue;
      const b = sideVal as Record<string, unknown>;
      const cleanSide: Record<string, unknown> = {};
      if (typeof b.style === 'string' && VALID_BORDER_STYLE.has(b.style)) {
        cleanSide.style = b.style;
      }
      if (typeof b.weight === 'string' && VALID_BORDER_WEIGHT.has(b.weight)) {
        cleanSide.weight = b.weight;
      }
      const hex = normalizeColorToHex(b.color);
      if (hex) cleanSide.color = hex;
      if (Object.keys(cleanSide).length > 0) {
        cleanBorders[side] = cleanSide;
      }
    }
    if (Object.keys(cleanBorders).length > 0) {
      out.border_styles = cleanBorders;
    }
  }

  if (typeof rawCell.note === 'string' && rawCell.note.length > 0) {
    out.note = rawCell.note;
  }

  return out;
}

export async function exportEmbeddedSheet(opts: {
  src: LarkCliAdapter;
  spreadsheetToken: string;
  sheetId: string;
  timeoutMs?: number;
  withRetry: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<EmbeddedSheetSnapshot> {
  const { src, spreadsheetToken, sheetId, timeoutMs, withRetry } = opts;
  const info = await withRetry(`sheet-info(${spreadsheetToken}:${sheetId})`, () =>
    src.sheetInfo({ spreadsheetToken, sheetId, timeoutMs }),
  );

  const parsed = parseA1Range(info.range || 'A1:A1') ?? {
    startCol: 1,
    startRow: 1,
    endCol: 1,
    endRow: 1,
  };

  const rowCount = parsed.endRow - parsed.startRow + 1;
  const colCount = parsed.endCol - parsed.startCol + 1;
  const rows: Array<Array<Record<string, unknown>>> = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => ({})),
  );

  const READ_CHUNK = 50;
  for (let chunkStart = parsed.startRow; chunkStart <= parsed.endRow; chunkStart += READ_CHUNK) {
    const chunkEnd = Math.min(parsed.endRow, chunkStart + READ_CHUNK - 1);
    const chunkRange = `${indexToCol(parsed.startCol)}${chunkStart}:${indexToCol(parsed.endCol)}${chunkEnd}`;
    const res = await withRetry(`sheet-cells-get(${spreadsheetToken}:${sheetId} ${chunkRange})`, () =>
      src.sheetCellsGet({
        spreadsheetToken,
        sheetId,
        range: chunkRange,
        include: ['value', 'formula', 'style'],
        timeoutMs,
      }),
    );

    for (let i = 0; i < res.cells.length; i += 1) {
      const realRow = res.rowIndices[i] ?? chunkStart + i;
      const rIdx = realRow - parsed.startRow;
      if (rIdx < 0 || rIdx >= rowCount) continue;
      const row = res.cells[i];
      for (let j = 0; j < row.length; j += 1) {
        const realCol = res.colIndices[j] ? colToIndex(res.colIndices[j]) : parsed.startCol + j;
        const cIdx = realCol - parsed.startCol;
        if (cIdx < 0 || cIdx >= colCount) continue;
        rows[rIdx][cIdx] = sanitizeCellForWrite(row[j]);
      }
    }
  }

  return {
    sourceSpreadsheetToken: spreadsheetToken,
    sourceSheetId: sheetId,
    startCol: parsed.startCol,
    startRow: parsed.startRow,
    endCol: parsed.endCol,
    endRow: parsed.endRow,
    rows,
    mergedCells: info.mergedCells,
    columnWidths: info.columnWidths,
    rowHeights: info.rowHeights,
  };
}

export async function populateEmbeddedSheet(opts: {
  dst: LarkCliAdapter;
  targetSpreadsheetToken: string;
  targetSheetId: string;
  snapshot: EmbeddedSheetSnapshot;
  stagingDir: string;
  filePrefix: string;
  timeoutMs?: number;
  withRetry: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<void> {
  const {
    dst,
    targetSpreadsheetToken,
    targetSheetId,
    snapshot,
    stagingDir,
    filePrefix,
    timeoutMs,
    withRetry,
  } = opts;

  const mediaDir = path.join(stagingDir, 'media');
  await fs.mkdir(mediaDir, { recursive: true });

  // 1. Expand target blank sheet dimensions if smaller than snapshot.
  try {
    const dstInfo = await withRetry(`sheet-info-dst(${targetSpreadsheetToken}:${targetSheetId})`, () =>
      dst.sheetInfo({ spreadsheetToken: targetSpreadsheetToken, sheetId: targetSheetId, timeoutMs }),
    );
    const dstRange = parseA1Range(dstInfo.range || 'A1:A1');
    if (dstRange) {
      if (snapshot.endRow > dstRange.endRow) {
        const extraRows = snapshot.endRow - dstRange.endRow;
        try {
          await withRetry(`sheet-dim-insert-rows(${targetSpreadsheetToken}:${targetSheetId})`, () =>
            dst.sheetDimInsert({
              spreadsheetToken: targetSpreadsheetToken,
              sheetId: targetSheetId,
              position: String(Math.max(1, dstRange.endRow)),
              count: extraRows,
              timeoutMs,
            }),
          );
        } catch {
          // Non-fatal: Feishu may auto-expand on cells-set
        }
      }
      if (snapshot.endCol > dstRange.endCol) {
        const extraCols = snapshot.endCol - dstRange.endCol;
        try {
          await withRetry(`sheet-dim-insert-cols(${targetSpreadsheetToken}:${targetSheetId})`, () =>
            dst.sheetDimInsert({
              spreadsheetToken: targetSpreadsheetToken,
              sheetId: targetSheetId,
              position: indexToCol(Math.max(1, dstRange.endCol)),
              count: extraCols,
              timeoutMs,
            }),
          );
        } catch {
          // Non-fatal
        }
      }
    }
  } catch {
    // Non-fatal: proceed to write cells directly
  }

  // 2. Write cell values, formulas, styles, borders in row chunks of 40.
  const WRITE_CHUNK = 40;
  const totalRows = snapshot.rows.length;
  const colCount = snapshot.endCol - snapshot.startCol + 1;
  let chunkIdx = 0;

  for (let offset = 0; offset < totalRows; offset += WRITE_CHUNK) {
    chunkIdx += 1;
    const slice = snapshot.rows.slice(offset, offset + WRITE_CHUNK);
    const padded = slice.map((r) => {
      if (r.length === colCount) return r;
      if (r.length > colCount) return r.slice(0, colCount);
      return [...r, ...Array.from({ length: colCount - r.length }, () => ({}))];
    });
    const chunkStartRow = snapshot.startRow + offset;
    const chunkEndRow = chunkStartRow + padded.length - 1;
    const chunkRange = `${indexToCol(snapshot.startCol)}${chunkStartRow}:${indexToCol(snapshot.endCol)}${chunkEndRow}`;
    const relPath = `./media/${filePrefix}_chunk_${chunkIdx}.json`;
    await fs.writeFile(path.join(stagingDir, relPath.replace(/^\.\//, '')), JSON.stringify(padded), 'utf8');

    await withRetry(`sheet-cells-set(${targetSpreadsheetToken}:${targetSheetId} ${chunkRange})`, () =>
      dst.sheetCellsSet({
        spreadsheetToken: targetSpreadsheetToken,
        sheetId: targetSheetId,
        range: chunkRange,
        cellsPath: relPath,
        cwd: stagingDir,
        timeoutMs,
      }),
    );
  }

  // 3. Apply custom column widths.
  const widthsMap: Record<string, number> = {};
  for (const w of snapshot.columnWidths) {
    if (w.type === 'custom' && typeof w.width === 'number' && w.width > 0 && w.cols) {
      widthsMap[w.cols] = Math.round(w.width);
    }
  }
  if (Object.keys(widthsMap).length > 0) {
    try {
      const relWidths = `./media/${filePrefix}_cols.json`;
      await fs.writeFile(path.join(stagingDir, relWidths.replace(/^\.\//, '')), JSON.stringify(widthsMap), 'utf8');
      await withRetry(`sheet-cols-resize(${targetSpreadsheetToken}:${targetSheetId})`, () =>
        dst.sheetColsResize({
          spreadsheetToken: targetSpreadsheetToken,
          sheetId: targetSheetId,
          widthsPath: relWidths,
          cwd: stagingDir,
          timeoutMs,
        }),
      );
    } catch {
      // Non-fatal styling error
    }
  }

  // 4. Apply custom row heights.
  const heightsMap: Record<string, number> = {};
  for (const h of snapshot.rowHeights) {
    if (h.type === 'custom' && typeof h.height === 'number' && h.height > 0 && h.rows) {
      heightsMap[h.rows] = Math.round(h.height);
    }
  }
  if (Object.keys(heightsMap).length > 0) {
    try {
      const relHeights = `./media/${filePrefix}_rows.json`;
      await fs.writeFile(path.join(stagingDir, relHeights.replace(/^\.\//, '')), JSON.stringify(heightsMap), 'utf8');
      await withRetry(`sheet-rows-resize(${targetSpreadsheetToken}:${targetSheetId})`, () =>
        dst.sheetRowsResize({
          spreadsheetToken: targetSpreadsheetToken,
          sheetId: targetSheetId,
          heightsPath: relHeights,
          cwd: stagingDir,
          timeoutMs,
        }),
      );
    } catch {
      // Non-fatal styling error
    }
  }

  // 5. Apply merged cells.
  for (const mergeRange of snapshot.mergedCells) {
    if (!mergeRange) continue;
    try {
      await withRetry(`sheet-cells-merge(${targetSpreadsheetToken}:${targetSheetId} ${mergeRange})`, () =>
        dst.sheetCellsMerge({
          spreadsheetToken: targetSpreadsheetToken,
          sheetId: targetSheetId,
          range: mergeRange,
          mergeType: 'all',
          timeoutMs,
        }),
      );
    } catch {
      // Non-fatal merge error
    }
  }
}

export function extractSheetTagsFromXml(
  xml: string,
): Array<{ spreadsheetToken: string; sheetId: string }> {
  const results: Array<{ spreadsheetToken: string; sheetId: string }> = [];
  const re = /<sheet\b([^>]*?)(?:\/>|>(?:[\s\S]*?)<\/sheet>)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrStr = m[1] ?? '';
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = am[2] !== undefined ? am[2] : (am[3] ?? '');
    }
    const pair = parseSheetTokenPair(attrs.token || attrs.src, attrs['sheet-id'] || attrs.sheet_id);
    if (pair) results.push(pair);
  }
  return results;
}
