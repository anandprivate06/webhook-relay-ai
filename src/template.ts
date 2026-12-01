/**
 * Minimal, logic-less templates: `{{ path | filter | filter:arg }}`.
 *
 * - Paths use the same syntax as expressions (`payload.issue.title`, `$.items[0]`, `headers["x-event"]`).
 * - Filters: json, upper, lower, trim, default:"x", truncate:N, raw.
 * - When rendering a whole JSON structure (`renderValue`), a string that is exactly one tag keeps the
 *   original type (objects stay objects, numbers stay numbers).
 * - An optional `escape` function is applied to every interpolated value unless the `raw` filter is used.
 */
import { ExprError, getPath, parsePath } from "./expr.js";

const TAG = /\{\{\s*([^}]*?)\s*\}\}/g;
const SINGLE_TAG = /^\{\{\s*([^}]*?)\s*\}\}$/;
const MAX_TEMPLATE_LENGTH = 64 * 1024;

interface Filter {
  name: string;
  arg?: string | number;
}

interface Tag {
  path: (string | number)[];
  filters: Filter[];
}

const tagCache = new Map<string, Tag>();

function parseFilterArg(raw: string): string | number {
  const t = raw.trim();
  if (/^-?[0-9]+$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseTag(src: string): Tag {
  const cached = tagCache.get(src);
  if (cached) return cached;
  const parts = splitPipes(src);
  const pathSrc = (parts.shift() ?? "").trim();
  if (!pathSrc) throw new ExprError("empty template tag");
  const path = parsePath(pathSrc);
  const filters: Filter[] = parts.map((p) => {
    const idx = p.indexOf(":");
    const name = (idx === -1 ? p : p.slice(0, idx)).trim();
    if (!["json", "upper", "lower", "trim", "default", "truncate", "raw"].includes(name)) {
      throw new ExprError(`unknown template filter '${name}'`);
    }
    return idx === -1 ? { name } : { name, arg: parseFilterArg(p.slice(idx + 1)) };
  });
  const tag = { path, filters };
  if (tagCache.size < 5000) tagCache.set(src, tag);
  return tag;
}

function splitPipes(src: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of src) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "|") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function applyFilters(value: unknown, filters: Filter[]): { value: unknown; raw: boolean } {
  let v = value;
  let raw = false;
  for (const f of filters) {
    switch (f.name) {
      case "json":
        v = JSON.stringify(v ?? null);
        break;
      case "upper":
        v = typeof v === "string" ? v.toUpperCase() : v;
        break;
      case "lower":
        v = typeof v === "string" ? v.toLowerCase() : v;
        break;
      case "trim":
        v = typeof v === "string" ? v.trim() : v;
        break;
      case "default":
        if (v === undefined || v === null || v === "") v = f.arg ?? "";
        break;
      case "truncate": {
        const n = typeof f.arg === "number" ? f.arg : 200;
        const s = stringify(v);
        v = s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
        break;
      }
      case "raw":
        raw = true;
        break;
    }
  }
  return { value: v, raw };
}

function stringify(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

export interface RenderOptions {
  escape?: (s: string) => string;
}

/** Render a template string to a string. */
export function renderString(template: string, ctx: unknown, opts: RenderOptions = {}): string {
  if (template.length > MAX_TEMPLATE_LENGTH) throw new ExprError("template too long");
  return template.replace(TAG, (_m, inner: string) => {
    const tag = parseTag(inner);
    const { value, raw } = applyFilters(getPath(ctx, tag.path), tag.filters);
    const s = stringify(value);
    return opts.escape && !raw ? opts.escape(s) : s;
  });
}

/**
 * Render every string inside a JSON-like value. A string consisting of exactly one tag keeps
 * the looked-up value's type.
 */
export function renderValue(template: unknown, ctx: unknown, opts: RenderOptions = {}): unknown {
  if (typeof template === "string") {
    const single = SINGLE_TAG.exec(template);
    if (single) {
      const tag = parseTag(single[1] as string);
      const { value } = applyFilters(getPath(ctx, tag.path), tag.filters);
      return value === undefined ? null : value;
    }
    return renderString(template, ctx, opts);
  }
  if (Array.isArray(template)) return template.map((t) => renderValue(t, ctx, opts));
  if (template && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template)) out[k] = renderValue(v, ctx, opts);
    return out;
  }
  return template;
}

/** Throw ExprError if any tag in the template is invalid. Used during config validation. */
export function validateTemplate(template: unknown): void {
  if (typeof template === "string") {
    for (const m of template.matchAll(TAG)) parseTag(m[1] as string);
  } else if (Array.isArray(template)) {
    for (const t of template) validateTemplate(t);
  } else if (template && typeof template === "object") {
    for (const v of Object.values(template)) validateTemplate(v);
  }
}
