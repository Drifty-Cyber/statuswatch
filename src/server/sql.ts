/*
 * A tiny tagged template for parameterised SQL. Every interpolated value becomes a bind
 * parameter; the only text that can reach the statement is a literal in this codebase
 * or a table name built from the validated schema (see db.ts).
 */

/** Marks the current organisation inside a tenant query, so its absence can be detected. */
export class OrgScope {
  constructor(readonly id: number) {}
}

export class Sql {
  constructor(
    readonly strings: readonly string[],
    readonly values: readonly unknown[],
  ) {}
}

export function sql(strings: TemplateStringsArray, ...values: unknown[]): Sql {
  return new Sql(strings, values);
}

/** For constants in code only. Never pass anything that came from a request. */
export function raw(text: string): Sql {
  return new Sql([text], []);
}

/** Comma-separated fragments, for example dynamic SET lists built from known columns. */
export function join(parts: Sql[], separator = ", "): Sql {
  if (parts.length === 0) return raw("");
  return new Sql(["", ...parts.slice(1).map(() => separator), ""], parts);
}

export function compile(query: Sql): { text: string; values: unknown[]; scopes: OrgScope[] } {
  let text = "";
  const values: unknown[] = [];
  const scopes: OrgScope[] = [];

  const walk = (q: Sql) => {
    q.strings.forEach((part, i) => {
      text += part;
      if (i >= q.values.length) return;
      const value = q.values[i];
      if (value instanceof Sql) {
        walk(value);
        return;
      }
      if (value === undefined) throw new Error("undefined is not a valid SQL parameter; use null.");
      if (value instanceof OrgScope) scopes.push(value);
      values.push(value instanceof OrgScope ? value.id : value);
      text += `$${values.length}`;
    });
  };

  walk(query);
  return { text, values, scopes };
}
