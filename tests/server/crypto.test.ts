import { afterEach, describe, expect, it } from "vitest";
import { decrypt, encrypt, hashPassword, randomToken, safeEqual, sha256, verifyPassword } from "@/server/crypto";

const KEY = process.env.APP_ENCRYPTION_KEY;
afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = KEY;
});

/** Flips one bit of the decoded bytes, so base64 padding bits cannot hide the change. */
function tamper(sealed: string, part: number): string {
  const parts = sealed.split(".");
  const bytes = Buffer.from(parts[part], "base64");
  bytes[0] ^= 1;
  parts[part] = bytes.toString("base64");
  return parts.join(".");
}

describe("encryption", () => {
  const secret = "https://hooks.slack.com/services/T/B/x \u00e9\ud83d\ude00";

  it.each([[secret], [""], ["a".repeat(10_000)]])("round-trips", (plain) => {
    expect(decrypt(encrypt(plain, "org:1"), "org:1")).toBe(plain);
  });

  it("uses a fresh IV each time and hides the plain text", () => {
    const first = encrypt(secret, "org:1");

    expect(first).not.toBe(encrypt(secret, "org:1"));
    expect(first).not.toContain("slack");
  });

  it.each([1, 2, 3])("detects tampering with part %i", (part) => {
    expect(() => decrypt(tamper(encrypt(secret, "org:1"), part), "org:1")).toThrow();
  });

  it("refuses another context", () => {
    expect(() => decrypt(encrypt(secret, "org:1"), "org:2")).toThrow();
  });

  it("refuses a truncated tag and unknown formats", () => {
    const [v, iv, tag, data] = encrypt(secret, "c").split(".");
    const short = Buffer.from(tag, "base64").subarray(0, 4).toString("base64");

    for (const bad of [[v, iv, short, data].join("."), ["v2", iv, tag, data].join("."), "", "v1", "v1...", `v1.${iv}.${tag}`]) {
      expect(() => decrypt(bad, "c")).toThrow();
    }
  });

  it("refuses the wrong key", () => {
    const sealed = encrypt(secret, "c");
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");

    expect(() => decrypt(sealed, "c")).toThrow();
  });

  it.each([[undefined], [""], ["short"], [Buffer.alloc(16).toString("base64")], [Buffer.alloc(31).toString("base64")], [Buffer.alloc(33).toString("base64")]])(
    "refuses the key %j",
    (key) => {
      if (key === undefined) delete process.env.APP_ENCRYPTION_KEY;
      else process.env.APP_ENCRYPTION_KEY = key;

      expect(() => encrypt("x", "c")).toThrow("APP_ENCRYPTION_KEY");
    },
  );
});

describe("passwords", () => {
  it("salts every hash and verifies only the right password", async () => {
    const [a, b] = await Promise.all([hashPassword("correct horse"), hashPassword("correct horse")]);

    expect(a).not.toBe(b);
    expect(await verifyPassword("correct horse", a)).toBe(true);
    expect(await verifyPassword("correct horse", b)).toBe(true);
    expect(await verifyPassword("Correct horse", a)).toBe(false);
    expect(await verifyPassword("", a)).toBe(false);
  });

  it.each([["unusable"], [""], ["scrypt$32768$8$3$c2FsdA=="], ["bcrypt$1$2$3$a$b"], ["scrypt$32768$8$3$$a2V5"]])("returns false for the stored hash %j", async (stored) => {
    expect(await verifyPassword("anything", stored)).toBe(false);
  });

  it.each([["scrypt$abc$8$3$c2FsdA==$a2V5a2V5"], ["scrypt$3$8$3$c2FsdA==$a2V5a2V5"], ["scrypt$1073741824$8$3$c2FsdA==$a2V5a2V5"]])(
    "returns false, without throwing, for bad parameters in %j",
    async (stored) => {
      await expect(verifyPassword("anything", stored)).resolves.toBe(false);
    },
  );

  it.each([["scrypt$32768$8$3$c2FsdA==$="], ["scrypt$32768$8$3$c2FsdA==$!!!!"]])("never accepts a password against the empty key in %j", async (stored) => {
    expect(await verifyPassword("anything", stored)).toBe(false);
  });
});

describe("tokens and comparison", () => {
  it("draws tokens from the alphabet only", () => {
    const tokens = Array.from({ length: 200 }, () => randomToken(64));

    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9]{64}$/);
    expect(new Set(tokens).size).toBe(200);
    expect(randomToken(20, "ab")).toMatch(/^[ab]{20}$/);
  });

  it("compares safely across lengths", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    for (const other of ["abd", "ab", "abcd", ""]) expect(safeEqual("abc", other)).toBe(false);
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
