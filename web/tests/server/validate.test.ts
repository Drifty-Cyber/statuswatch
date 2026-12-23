import { describe, expect, it } from "vitest";
import { HttpError } from "@/server/http";
import { defined, Input } from "@/server/validate";

const input = (value: unknown) => new Input({ f: value });
function errors(i: Input): Record<string, string[]> | null {
  try {
    i.done();
    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    expect(error.status).toBe(422);
    return error.errors ?? {};
  }
}
function read<V>(value: unknown, reader: (i: Input) => V): { value: V; ok: boolean } {
  const i = input(value);
  const result = reader(i);
  return { value: result, ok: errors(i) === null };
}
const text = (value: unknown, max = 10) => read(value, (i) => i.string("f", { required: true, max }));

describe("string", () => {
  it.each([["a\u0000b"], ["\ud800"], ["a\udc00"], [["a"]], [{}], [{ toString: null }], [1], [true], [null], [""], ["   "]])("rejects %j", (value) => {
    expect(text(value).ok).toBe(false);
  });

  it("counts characters, not UTF-16 units", () => {
    expect(text("\ud83d\ude00".repeat(10)).ok).toBe(true);
    expect(text("\ud83d\ude00".repeat(11)).ok).toBe(false);
    expect(read("\ud83d\ude00", (i) => i.string("f", { min: 2, max: 5 })).ok).toBe(false);
  });

  it("rejects oversized values", () => {
    expect(text("a".repeat(1_000_000)).ok).toBe(false);
  });

  it("trims unless told not to", () => {
    expect(text("  a  ").value).toBe("a");
    expect(read("  a  ", (i) => i.string("f", { max: 10, trim: false })).value).toBe("  a  ");
  });

  it("never reads inherited or prototype keys", () => {
    const i = new Input(JSON.parse('{"__proto__":{"name":"x"}}') as Record<string, unknown>);

    for (const key of ["name", "constructor", "toString", "hasOwnProperty"]) expect(i.has(key)).toBe(false);
    expect(i.string("constructor", { max: 10 })).toBeUndefined();
    expect(errors(i)).toBeNull();
  });

  it("handles a nullable string", () => {
    for (const value of [null, "", "  "]) expect(read(value, (i) => i.nullableString("f", { max: 5 })).value).toBeNull();
    for (const value of [[], {}, 0, "a\u0000", "abcdef"]) expect(read(value, (i) => i.nullableString("f", { max: 5 })).ok).toBe(false);
    expect(new Input({}).nullableString("f", { max: 5 })).toBeUndefined();
  });
});

describe("email", () => {
  const email = (value: unknown) => read(value, (i) => i.email("f", { required: true }));

  it.each([["a@example.com"], ["first.last+tag@sub.example.co.uk"], ["o'neil@example.ie"]])("accepts %s", (value) => {
    expect(email(value)).toEqual({ value, ok: true });
  });

  it("lower-cases and trims", () => {
    expect(email("  Ada@Example.COM\n").value).toBe("ada@example.com");
  });

  it.each([
    ["a@example.com,b@example.com"],
    ["a@example.com;b@example.com"],
    ["a@example.com\r\nBcc: evil@example.com"],
    ["a@example.com\nb"],
    ["Ada <a@example.com>"],
    ['"a b"@example.com'],
    ["a b@example.com"],
    ["a@@example.com"],
    ["a@b@example.com"],
    ["@example.com"],
    ["a@"],
    ["a@localhost"],
    ["a@-example.com"],
    ["a@example..com"],
    ["a@[127.0.0.1]"],
    ["j\u00f6hn@example.com"],
    ["john@ex\u00e4mple.com"],
    ["\u212Aate@example.com"],
    ["a@example.com\u0000"],
    [`${"a".repeat(65)}@example.com`],
    [`a@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(63)}.com`],
    [["a@example.com"]],
    [{ email: "a@example.com" }],
  ])("rejects %j", (value) => {
    expect(email(value).ok).toBe(false);
  });

  it.each([[".a@example.com"], ["a.@example.com"], ["a..b@example.com"]])("rejects the misplaced dot in %s, as Laravel's email:rfc does", (value) => {
    expect(email(value).ok).toBe(false);
  });
});

describe("int", () => {
  const int = (value: unknown) => read(value, (i) => i.int("f", { required: true, min: 1, max: 100 }));

  it.each([[5], ["5"], [" 5 "]])("accepts %j", (value) => {
    expect(int(value)).toEqual({ value: 5, ok: true });
  });

  it.each([[1.5], ["1.5"], ["5.0"], ["1e1"], ["0x10"], [""], [null], [true], [[5]], [{}], [NaN], [Infinity], [1e300], ["9".repeat(400)], [0], [101], [-1]])(
    "rejects %j",
    (value) => {
      expect(int(value).ok).toBe(false);
    },
  );

  it("rejects integers beyond exact precision", () => {
    expect(read(2 ** 53, (i) => i.int("f", { min: 0, max: Number.MAX_VALUE })).ok).toBe(false);
  });
});

describe("bool, oneOf and ids", () => {
  it("reads only the boolean spellings", () => {
    for (const value of [true, 1, "1"]) expect(read(value, (i) => i.bool("f")).value).toBe(true);
    for (const value of [false, 0, "0"]) expect(read(value, (i) => i.bool("f")).value).toBe(false);
    for (const value of ["true", "yes", 2, null, [], {}, ""]) expect(read(value, (i) => i.bool("f")).ok).toBe(false);
  });

  it("accepts only listed choices", () => {
    for (const value of ["b", "A", ["a"], {}, 0, "__proto__", "constructor"]) {
      expect(read(value, (i) => i.oneOf("f", ["a"], { required: true })).ok).toBe(false);
    }
  });

  it("accepts only distinct positive integer ids within bounds", () => {
    const ids = (value: unknown) => read(value, (i) => i.ids("f", { required: true, min: 1, max: 3 }));

    expect(ids([1, 2]).value).toEqual([1, 2]);
    for (const value of [[], [1, 2, 3, 4], [1, 1], ["1"], [1.5], [0], [-1], [null], [[1]], [2 ** 53], "1", 1, { length: 1 }]) {
      expect(ids(value).ok).toBe(false);
    }
  });
});

describe("date", () => {
  const date = (value: unknown) => read(value, (i) => i.date("f", { required: true }));

  it.each([
    ["2026-03-01", "2026-03-01T00:00:00.000Z"],
    ["2026-03-01 12:30", "2026-03-01T12:30:00.000Z"],
    ["2026-03-01T12:30:00+02:00", "2026-03-01T10:30:00.000Z"],
    ["2028-02-29", "2028-02-29T00:00:00.000Z"],
  ])("reads %s", (value, iso) => {
    expect(date(value).value?.toISOString()).toBe(iso);
  });

  it.each([["tomorrow"], ["1"], [1], [["2026-03-01"]], ["2026-3-1"], ["2026-13-01"], ["2026-01-32"], ["2026-00-10"], ["2026-03-01T25:00"], ["2026-03-01Z"], ["+275760-09-14"]])(
    "rejects %j",
    (value) => {
      expect(date(value).ok).toBe(false);
    },
  );

  it.each([["2026-02-31"], ["2026-02-29"], ["2026-04-31"], ["2026-06-31T10:00:00Z"]])("rejects the day that does not exist: %s", (value) => {
    expect(date(value).ok).toBe(false);
  });
});

describe("done", () => {
  it("collects one message per field and defined() drops what was not sent", () => {
    const i = new Input({ a: 1 });
    i.string("a", { max: 3 });
    i.string("organization_name", { required: true, max: 3 });

    expect(errors(i)).toEqual({ a: ["The a field must be text."], organization_name: ["The organization name field is required."] });
    expect(defined({ a: undefined, b: null, c: 0 })).toEqual({ b: null, c: 0 });
  });
});
