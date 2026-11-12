import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const PREFIX = "enc:";

/**
 * Finds the stored encrypted values in a text, wherever they sit (a whole column, or a string inside stored JSON): what
 * encryptValue() writes. A new expression each call, since a global one keeps its position between uses.
 */
export function encryptedValuePattern(): RegExp {
  return /enc:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]+/g;
}

let derivedKey: Buffer | null = null;

/** The 256-bit encryption key a session secret gives (HKDF). */
export function deriveEncryptionKey(sessionSecret: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", sessionSecret, "tracyhill-rp-provider-keys", "aes-256-gcm-key", 32));
}

/**
 * Derive a 256-bit encryption key from the session secret via HKDF.
 * Called once at startup.
 */
export function initEncryptionKey(sessionSecret: string) {
  derivedKey = deriveEncryptionKey(sessionSecret);
}

function getKey(): Buffer {
  if (!derivedKey) throw new Error("Encryption key not initialized — call initEncryptionKey() at startup");
  return derivedKey;
}

/**
 * Encrypt a plaintext string. Returns a prefixed string: "enc:<iv>:<tag>:<ciphertext>" (all hex).
 * Returns empty string for empty/whitespace-only input.
 */
export function encryptValue(plaintext: string): string {
  return encryptUnder(getKey, plaintext);
}

/** encryptValue() under a given key instead of this process's own. */
export function encryptValueWith(key: Buffer, plaintext: string): string {
  return encryptUnder(() => key, plaintext);
}

// The key is asked for only when there is something to encrypt or decrypt: an empty value and legacy plaintext need
// none, so they work before initEncryptionKey().
function encryptUnder(key: () => Buffer, plaintext: string): string {
  if (!plaintext.trim()) return "";
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypt a value produced by encryptValue().
 * If the value doesn't start with "enc:", it's treated as legacy plaintext and returned as-is
 * (enables transparent migration of existing unencrypted keys).
 */
export function decryptValue(stored: string): string {
  return decryptUnder(getKey, stored);
}

/** decryptValue() under a given key instead of this process's own. */
export function decryptValueWith(key: Buffer, stored: string): string {
  return decryptUnder(() => key, stored);
}

function decryptUnder(key: () => Buffer, stored: string): string {
  if (!stored.trim()) return "";
  if (!stored.startsWith(PREFIX)) return stored; // legacy plaintext — transparent migration
  const parts = stored.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("malformed encrypted value");
  const [ivHex, tagHex, ciphertextHex] = parts;
  // Buffer.from(x, "hex") silently stops at the first non-hex char and Node
  // accepts GCM tags down to 4 bytes — so a corrupted/truncated stored value
  // used to reach the decipher instead of failing here.
  if (!/^[0-9a-f]*$/i.test(ivHex!) || !/^[0-9a-f]*$/i.test(tagHex!) || !/^[0-9a-f]*$/i.test(ciphertextHex!)) {
    throw new Error("malformed encrypted value");
  }
  const iv = Buffer.from(ivHex!, "hex");
  const tag = Buffer.from(tagHex!, "hex");
  const ciphertext = Buffer.from(ciphertextHex!, "hex");
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) throw new Error("malformed encrypted value");
  const decipher = crypto.createDecipheriv(ALGORITHM, key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/**
 * Check if a stored value is already encrypted.
 */
export function isEncrypted(stored: string): boolean {
  return stored.startsWith(PREFIX);
}
