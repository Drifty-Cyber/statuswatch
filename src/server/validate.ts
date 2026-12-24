import "server-only";
import { invalid } from "./http";

type Common = { required?: boolean };

const EMAIL = /^(?!\.)(?![^@]*\.\.)(?![^@]*\.@)[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * Reads untrusted input field by field, collecting errors. Only fields that are read are ever
 * used, so unknown keys cannot be mass-assigned. Each reader returns undefined when the field
 * is absent (or invalid: call done() before using any value).
 */
export class Input {
  private readonly errors: Record<string, string> = {};

  constructor(private readonly data: Record<string, unknown>) {}

  has(name: string): boolean {
    return Object.hasOwn(this.data, name) && this.data[name] !== undefined;
  }

  fail(name: string, message: string): undefined {
    this.errors[name] ??= message;
    return undefined;
  }

  /** Throws a 422 with every collected message. */
  done(): void {
    if (Object.keys(this.errors).length > 0) throw invalid(this.errors);
  }

  private missing(name: string, required?: boolean): undefined {
    return required ? this.fail(name, `The ${label(name)} field is required.`) : undefined;
  }

  /** Trimmed text; "" counts as missing. Use trim: false for passwords. */
  string(name: string, o: Common & { min?: number; max: number; trim?: boolean; pattern?: RegExp }): string | undefined {
    if (!this.has(name)) return this.missing(name, o.required);
    const given = this.data[name];
    const value = typeof given === "string" && o.trim !== false ? given.trim() : given;
    if (value === null || (typeof value === "string" && value.trim() === "")) return this.fail(name, `The ${label(name)} field is required.`);
    if (typeof value !== "string") return this.fail(name, `The ${label(name)} field must be text.`);
    if (value.includes("\u0000") || !value.isWellFormed()) return this.fail(name, `The ${label(name)} field contains characters that are not allowed.`);
    const length = [...value].length;
    if (o.min !== undefined && length < o.min) return this.fail(name, `The ${label(name)} field must be at least ${o.min} characters.`);
    if (length > o.max) return this.fail(name, `The ${label(name)} field must not be longer than ${o.max} characters.`);
    if (o.pattern && !o.pattern.test(value)) return this.fail(name, `The ${label(name)} field format is invalid.`);
    return value;
  }

  /** Like string(), but null or "" is accepted and returned as null. */
  nullableString(name: string, o: { max: number }): string | null | undefined {
    if (!this.has(name)) return undefined;
    const value = this.data[name];
    if (value === null || (typeof value === "string" && value.trim() === "")) return null;
    return this.string(name, o);
  }

  email(name: string, o: Common = {}): string | undefined {
    const value = this.string(name, { ...o, max: 254 });
    if (value === undefined) return undefined;
    return EMAIL.test(value) ? value.toLowerCase() : this.fail(name, `The ${label(name)} field must be a valid email address.`);
  }

  int(name: string, o: Common & { min: number; max: number }): number | undefined {
    if (!this.has(name) || this.data[name] === null) return this.missing(name, o.required);
    const given = this.data[name];
    const value = typeof given === "string" && /^-?\d{1,15}$/.test(given.trim()) ? Number(given) : given;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return this.fail(name, `The ${label(name)} field must be a whole number.`);
    if (value < o.min || value > o.max) return this.fail(name, `The ${label(name)} field must be between ${o.min} and ${o.max}.`);
    return value;
  }

  bool(name: string): boolean | undefined {
    if (!this.has(name)) return undefined;
    const value = this.data[name];
    if (value === true || value === 1 || value === "1") return true;
    if (value === false || value === 0 || value === "0") return false;
    return this.fail(name, `The ${label(name)} field must be true or false.`);
  }

  oneOf<V extends string>(name: string, allowed: readonly V[], o: Common = {}): V | undefined {
    if (!this.has(name) || this.data[name] === null || this.data[name] === "") return this.missing(name, o.required);
    const value = this.data[name];
    return allowed.includes(value as V) ? (value as V) : this.fail(name, `The selected ${label(name)} is invalid.`);
  }

  /** An ISO 8601 date and time; without an offset it is read as UTC. */
  date(name: string, o: Common = {}): Date | undefined {
    if (!this.has(name) || this.data[name] === null || this.data[name] === "") return this.missing(name, o.required);
    const value = this.data[name];
    const match = typeof value === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value.trim()) : null;
    // Date accepts 31 February and rolls it over, so the day must survive a round trip.
    const day = match ? new Date(`${match[1]}T00:00Z`) : null;
    const real = match && day && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(match[1]);
    const date = real ? new Date(`${match[1]}T${match[2] ?? "00:00"}${match[3] ?? "Z"}`) : null;
    if (!date || Number.isNaN(date.getTime())) return this.fail(name, `The ${label(name)} field must be a valid date.`);
    return date;
  }

  /** A list of distinct positive ids. */
  ids(name: string, o: Common & { min: number; max: number }): number[] | undefined {
    if (!this.has(name) || this.data[name] === null) return this.missing(name, o.required);
    const value = this.data[name];
    if (!Array.isArray(value)) return this.fail(name, `The ${label(name)} field must be a list.`);
    if (value.length < o.min || value.length > o.max) return this.fail(name, `The ${label(name)} field must have ${o.min} to ${o.max} items.`);
    if (!value.every((v) => Number.isSafeInteger(v) && v > 0)) return this.fail(name, `The ${label(name)} field contains an invalid id.`);
    if (new Set(value).size !== value.length) return this.fail(name, `The ${label(name)} field has a duplicate value.`);
    return value as number[];
  }
}

function label(name: string): string {
  return name.replaceAll("_", " ");
}

/** Drops keys whose value is undefined, so "not sent" is never written. */
export function defined<V extends Record<string, unknown>>(values: V): { [K in keyof V]?: Exclude<V[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as { [K in keyof V]?: Exclude<V[K], undefined> };
}
