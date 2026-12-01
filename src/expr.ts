/**
 * A tiny, safe expression language for `filter` steps and `route` rules.
 *
 * No `eval`, no `Function`, no regular expressions supplied by users (avoids ReDoS).
 *
 * Grammar (precedence low to high):
 *   expr    := or
 *   or      := and ("||" and)*
 *   and     := not ("&&" not)*
 *   not     := "!" not | compare
 *   compare := value (op value)?
 *   op      := == | != | < | <= | > | >= | in | contains | startsWith | endsWith
 *   value   := literal | path | call | "(" expr ")" | "[" (expr ("," expr)*)? "]"
 *   call    := ident "(" (expr ("," expr)*)? ")"     ; exists, lower, upper, len, string, number
 *   path    := ("$" | ident) ("." ident | "[" (string|number) "]")*
 *
 * `$` is shorthand for `payload`, so `$.action` and `payload.action` are the same (JSONPath-style).
 */

export type Expr =
  | { kind: "lit"; value: unknown }
  | { kind: "path"; segments: (string | number)[] }
  | { kind: "list"; items: Expr[] }
  | { kind: "not"; expr: Expr }
  | { kind: "and" | "or"; left: Expr; right: Expr }
  | { kind: "cmp"; op: CmpOp; left: Expr; right: Expr }
  | { kind: "call"; name: FnName; args: Expr[] };

type CmpOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "contains" | "startsWith" | "endsWith";
type FnName = "exists" | "lower" | "upper" | "len" | "string" | "number";

const FUNCTIONS = new Set<FnName>(["exists", "lower", "upper", "len", "string", "number"]);
const WORD_OPS = new Set(["in", "contains", "startsWith", "endsWith"]);
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_EXPR_LENGTH = 4096;

export class ExprError extends Error {
  override name = "ExprError";
}

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "ident"; v: string }
  | { t: "op"; v: string }
  | { t: "punc"; v: string };

function tokenize(src: string): Token[] {
  if (src.length > MAX_EXPR_LENGTH) throw new ExprError("expression too long");
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          const n = src[j + 1] as string;
          s += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else {
          s += src[j];
          j++;
        }
      }
      if (j >= src.length) throw new ExprError(`unterminated string at ${i}`);
      out.push({ t: "str", v: s });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(src[i + 1] ?? "") && !isValueEnd(out))) {
      const m = /^-?[0-9]+(\.[0-9]+)?/.exec(src.slice(i));
      if (!m) throw new ExprError(`bad number at ${i}`);
      out.push({ t: "num", v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(src.slice(i));
      const word = (m as RegExpExecArray)[0];
      // Hyphens are allowed inside identifiers so `headers.x-github-event` works (no arithmetic).
      out.push({ t: "ident", v: word });
      i += word.length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (c === "<" || c === ">" || c === "!") {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    if ("().[],".includes(c)) {
      out.push({ t: "punc", v: c });
      i++;
      continue;
    }
    throw new ExprError(`unexpected character '${c}' at ${i}`);
  }
  return out;
}

function isValueEnd(tokens: Token[]): boolean {
  const last = tokens[tokens.length - 1];
  if (!last) return false;
  return (
    last.t === "num" ||
    last.t === "str" ||
    (last.t === "ident" && !WORD_OPS.has(last.v)) ||
    (last.t === "punc" && (last.v === ")" || last.v === "]"))
  );
}

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Expr {
    const e = this.or();
    if (this.pos < this.tokens.length) {
      throw new ExprError(`unexpected token '${this.tokens[this.pos]?.v}'`);
    }
    return e;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private isPunc(v: string): boolean {
    const t = this.peek();
    return t?.t === "punc" && t.v === v;
  }

  private expectPunc(v: string): void {
    if (!this.isPunc(v)) throw new ExprError(`expected '${v}'`);
    this.pos++;
  }

  private or(): Expr {
    let left = this.and();
    while (this.peek()?.t === "op" && this.peek()?.v === "||") {
      this.pos++;
      left = { kind: "or", left, right: this.and() };
    }
    return left;
  }

  private and(): Expr {
    let left = this.not();
    while (this.peek()?.t === "op" && this.peek()?.v === "&&") {
      this.pos++;
      left = { kind: "and", left, right: this.not() };
    }
    return left;
  }

  private not(): Expr {
    const t = this.peek();
    if (t?.t === "op" && t.v === "!") {
      this.pos++;
      return { kind: "not", expr: this.not() };
    }
    return this.compare();
  }

  private compare(): Expr {
    const left = this.value();
    const t = this.peek();
    if (
      (t?.t === "op" && ["==", "!=", "<", "<=", ">", ">="].includes(t.v)) ||
      (t?.t === "ident" && WORD_OPS.has(t.v))
    ) {
      this.pos++;
      return { kind: "cmp", op: t.v as CmpOp, left, right: this.value() };
    }
    return left;
  }

  private value(): Expr {
    const t = this.peek();
    if (!t) throw new ExprError("unexpected end of expression");
    if (t.t === "num" || t.t === "str") {
      this.pos++;
      return { kind: "lit", value: t.v };
    }
    if (t.t === "punc" && t.v === "(") {
      this.pos++;
      const e = this.or();
      this.expectPunc(")");
      return e;
    }
    if (t.t === "punc" && t.v === "[") {
      this.pos++;
      const items: Expr[] = [];
      if (!this.isPunc("]")) {
        items.push(this.or());
        while (this.isPunc(",")) {
          this.pos++;
          items.push(this.or());
        }
      }
      this.expectPunc("]");
      return { kind: "list", items };
    }
    if (t.t === "ident") {
      this.pos++;
      if (t.v === "true") return { kind: "lit", value: true };
      if (t.v === "false") return { kind: "lit", value: false };
      if (t.v === "null") return { kind: "lit", value: null };
      if (this.isPunc("(")) {
        if (!FUNCTIONS.has(t.v as FnName)) throw new ExprError(`unknown function '${t.v}'`);
        this.pos++;
        const args: Expr[] = [];
        if (!this.isPunc(")")) {
          args.push(this.or());
          while (this.isPunc(",")) {
            this.pos++;
            args.push(this.or());
          }
        }
        this.expectPunc(")");
        return { kind: "call", name: t.v as FnName, args };
      }
      const segments: (string | number)[] = [t.v === "$" ? "payload" : t.v];
      for (;;) {
        if (this.isPunc(".")) {
          this.pos++;
          const n = this.peek();
          if (n?.t !== "ident") throw new ExprError("expected property name after '.'");
          this.pos++;
          segments.push(n.v);
        } else if (this.isPunc("[")) {
          this.pos++;
          const n = this.peek();
          if (n?.t !== "str" && n?.t !== "num")
            throw new ExprError("expected string or number in []");
          this.pos++;
          segments.push(n.v);
          this.expectPunc("]");
        } else break;
      }
      for (const s of segments) {
        if (typeof s === "string" && FORBIDDEN_SEGMENTS.has(s)) {
          throw new ExprError(`forbidden property '${s}'`);
        }
      }
      return { kind: "path", segments };
    }
    throw new ExprError(`unexpected token '${t.v}'`);
  }
}

export function parseExpr(src: string): Expr {
  return new Parser(tokenize(src)).parse();
}

/** Safe own-property lookup. Never walks the prototype chain. */
export function getPath(root: unknown, segments: readonly (string | number)[]): unknown {
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof seg === "string" && FORBIDDEN_SEGMENTS.has(seg)) return undefined;
    if (Array.isArray(cur)) {
      const idx = typeof seg === "number" ? seg : /^[0-9]+$/.test(seg) ? Number(seg) : Number.NaN;
      if (Number.isNaN(idx)) {
        if (seg === "length") {
          cur = cur.length;
          continue;
        }
        return undefined;
      }
      cur = cur[idx];
      continue;
    }
    if (typeof cur !== "object") return undefined;
    const key = String(seg);
    if (!Object.hasOwn(cur as object, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Parse a dotted path like `payload.issue.title` or `$.items[0].id` into segments. */
export function parsePath(src: string): (string | number)[] {
  const e = parseExpr(src);
  if (e.kind !== "path") throw new ExprError(`'${src}' is not a path`);
  return e.segments;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function evaluate(expr: Expr, ctx: unknown): unknown {
  switch (expr.kind) {
    case "lit":
      return expr.value;
    case "path":
      return getPath(ctx, expr.segments);
    case "list":
      return expr.items.map((i) => evaluate(i, ctx));
    case "not":
      return !truthy(evaluate(expr.expr, ctx));
    case "and":
      return truthy(evaluate(expr.left, ctx)) && truthy(evaluate(expr.right, ctx));
    case "or":
      return truthy(evaluate(expr.left, ctx)) || truthy(evaluate(expr.right, ctx));
    case "call": {
      const args = expr.args.map((a) => evaluate(a, ctx));
      const a0 = args[0];
      switch (expr.name) {
        case "exists":
          return a0 !== undefined && a0 !== null;
        case "lower":
          return typeof a0 === "string" ? a0.toLowerCase() : a0;
        case "upper":
          return typeof a0 === "string" ? a0.toUpperCase() : a0;
        case "len":
          if (typeof a0 === "string" || Array.isArray(a0)) return a0.length;
          if (a0 && typeof a0 === "object") return Object.keys(a0).length;
          return 0;
        case "string":
          return a0 === undefined || a0 === null ? "" : String(a0);
        case "number": {
          const n = Number(a0);
          return Number.isNaN(n) ? null : n;
        }
      }
      return undefined;
    }
    case "cmp": {
      const l = evaluate(expr.left, ctx);
      const r = evaluate(expr.right, ctx);
      switch (expr.op) {
        case "==":
          return deepEqual(l, r);
        case "!=":
          return !deepEqual(l, r);
        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (
            !(
              (typeof l === "number" && typeof r === "number") ||
              (typeof l === "string" && typeof r === "string")
            )
          ) {
            return false;
          }
          if (expr.op === "<") return l < r;
          if (expr.op === "<=") return l <= r;
          if (expr.op === ">") return l > r;
          return l >= r;
        }
        case "in":
          if (Array.isArray(r)) return r.some((x) => deepEqual(x, l));
          if (typeof r === "string" && typeof l === "string") return r.includes(l);
          return false;
        case "contains":
          if (Array.isArray(l)) return l.some((x) => deepEqual(x, r));
          if (typeof l === "string" && typeof r === "string") return l.includes(r);
          return false;
        case "startsWith":
          return typeof l === "string" && typeof r === "string" && l.startsWith(r);
        case "endsWith":
          return typeof l === "string" && typeof r === "string" && l.endsWith(r);
      }
    }
  }
  return undefined;
}

export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

/** Compile an expression once; returns a predicate. Throws ExprError on syntax errors. */
export function compilePredicate(src: string): (ctx: unknown) => boolean {
  const ast = parseExpr(src);
  return (ctx) => truthy(evaluate(ast, ctx));
}
