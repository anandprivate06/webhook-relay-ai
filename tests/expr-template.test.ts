import { describe, expect, it } from "vitest";
import { SeenIdCache } from "../src/auth/replay.js";
import { compilePredicate, ExprError, evaluate, getPath, parseExpr } from "../src/expr.js";
import { renderString, renderValue, validateTemplate } from "../src/template.js";

const ctx = {
  payload: {
    action: "opened",
    issue: { title: "Crash on save", labels: ["bug", "p1"], number: 42 },
    items: [{ id: "a" }, { id: "b" }],
  },
  headers: { "x-github-event": "issues" },
  llm: { category: "bug", priority: "high", summary: "Save crashes" },
};

describe("expressions", () => {
  const t = (src: string) => compilePredicate(src)(ctx);

  it("compares paths and literals", () => {
    expect(t('payload.action == "opened"')).toBe(true);
    expect(t("$.action == 'opened'")).toBe(true);
    expect(t("payload.issue.number >= 40 && payload.issue.number < 50")).toBe(true);
    expect(t('payload.action != "opened"')).toBe(false);
    expect(t("!(payload.issue.number > 100)")).toBe(true);
  });

  it("supports headers with hyphens and bracket access", () => {
    expect(t('headers.x-github-event == "issues"')).toBe(true);
    expect(t("headers[\"x-github-event\"] in ['issues', 'pull_request']")).toBe(true);
    expect(t("$.items[1].id == 'b'")).toBe(true);
  });

  it("supports in, contains, startsWith, endsWith and functions", () => {
    expect(t('payload.issue.labels contains "bug"')).toBe(true);
    expect(t('"p1" in payload.issue.labels')).toBe(true);
    expect(t('payload.issue.title startsWith "Crash"')).toBe(true);
    expect(t('lower(payload.issue.title) endsWith "save"')).toBe(true);
    expect(t("exists(payload.issue) && !exists(payload.missing)")).toBe(true);
    expect(t("len(payload.items) == 2")).toBe(true);
    expect(t('llm.priority in ["high", "critical"] || llm.category == "security"')).toBe(true);
    expect(t('number("12") > 10')).toBe(true);
  });

  it("type-mismatched ordering comparisons are false, not coerced", () => {
    expect(t('payload.issue.number > "1"')).toBe(false);
  });

  it("rejects syntax errors, unknown functions and prototype access", () => {
    expect(() => parseExpr("payload.action ==")).toThrow(ExprError);
    expect(() => parseExpr("eval('1')")).toThrow(/unknown function/);
    expect(() => parseExpr("payload.__proto__")).toThrow(/forbidden/);
    expect(() => parseExpr("payload.constructor")).toThrow(/forbidden/);
    expect(() => parseExpr("payload; process.exit(1)")).toThrow(ExprError);
  });

  it("never walks the prototype chain", () => {
    expect(getPath({}, ["toString"])).toBeUndefined();
    expect(getPath({ a: [1, 2] }, ["a", "length"])).toBe(2);
    expect(evaluate(parseExpr("payload.hasOwnProperty"), { payload: {} })).toBeUndefined();
  });
});

describe("templates", () => {
  it("interpolates paths with filters", () => {
    expect(renderString("{{ payload.issue.title | upper }} #{{payload.issue.number}}", ctx)).toBe(
      "CRASH ON SAVE #42",
    );
    expect(renderString('{{ payload.nope | default:"n/a" }}', ctx)).toBe("n/a");
    expect(renderString("{{ payload.issue.labels | json }}", ctx)).toBe('["bug","p1"]');
    expect(renderString("{{ payload.issue.title | truncate:6 }}", ctx)).toBe("Crash…");
  });

  it("applies escaping unless raw", () => {
    const c = { v: "<b>&" };
    const esc = (s: string) => s.replace(/</g, "&lt;");
    expect(renderString("{{v}}", c, { escape: esc })).toBe("&lt;b>&");
    expect(renderString("{{v | raw}}", c, { escape: esc })).toBe("<b>&");
  });

  it("renderValue keeps types for single-tag strings", () => {
    const out = renderValue(
      {
        title: "{{payload.issue.title}}",
        labels: "{{payload.issue.labels}}",
        n: "{{payload.issue.number}}",
        text: "#{{payload.issue.number}}",
      },
      ctx,
    );
    expect(out).toEqual({ title: "Crash on save", labels: ["bug", "p1"], n: 42, text: "#42" });
  });

  it("validates templates up front", () => {
    expect(() => validateTemplate({ a: "{{ payload.x | nope }}" })).toThrow(
      /unknown template filter/,
    );
    expect(() => validateTemplate("{{ payload.__proto__ }}")).toThrow(/forbidden/);
    expect(() => validateTemplate("plain text")).not.toThrow();
  });
});

describe("SeenIdCache", () => {
  it("detects repeats within the TTL and forgets after it", () => {
    const c = new SeenIdCache(1000);
    expect(c.checkAndAdd("a", 0)).toBe(false);
    expect(c.checkAndAdd("a", 500)).toBe(true);
    expect(c.checkAndAdd("a", 1500)).toBe(false);
  });

  it("is bounded", () => {
    const c = new SeenIdCache(60_000, 3);
    for (const id of ["a", "b", "c", "d"]) c.checkAndAdd(id, 0);
    expect(c.size).toBe(3);
    expect(c.has("a", 0)).toBe(false);
    expect(c.has("d", 0)).toBe(true);
  });
});
