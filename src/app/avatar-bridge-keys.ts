/**
 * Local Ed25519 answer-signing key custody for Remote Avatar Phase1B.
 *
 * Private keys live ONLY in isolated files below `<avatarRoot>/keys/` (directory 0700, files
 * 0600, exclusive create). SQLite stores public PEM/fingerprint/metadata and a file pointer; no
 * private key bytes, seed or PEM ever enter events, audits, logs or API responses.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { join } from "node:path";
import { computePublicKeyFingerprint, type AvatarAnswerTrustPin } from "../domain/avatar-bridge.ts";
import { AvatarStore, type AvatarAnswerKeyRow } from "../storage/avatar-store.ts";
import type { SqlDatabase } from "../storage/sqlite-engine.ts";

export interface AvatarAnswerKeyPublicInfo {
  readonly keyId: string;
  readonly algorithm: "ed25519";
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  readonly status: "active" | "grace" | "revoked";
  readonly createdAt: string;
  readonly graceUntil: string | null;
}

export class AvatarAnswerKeyManager {
  private readonly store: AvatarStore;
  private readonly keysDir: string;

  constructor(db: SqlDatabase, avatarRoot: string) {
    this.store = new AvatarStore(db);
    this.keysDir = join(avatarRoot, "keys");
  }

  private ensureDir(): void {
    mkdirSync(this.keysDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.keysDir, 0o700); } catch { /* Windows ACLs govern */ }
  }

  toPublic(row: AvatarAnswerKeyRow): AvatarAnswerKeyPublicInfo {
    return {
      keyId: row.keyId,
      algorithm: row.algorithm,
      fingerprint: row.fingerprint,
      publicKeyPem: row.publicKeyPem,
      status: row.status,
      createdAt: row.createdAt,
      graceUntil: row.graceUntil,
    };
  }

  getTrustPins(): AvatarAnswerTrustPin[] {
    return this.store.listAnswerKeys().map((row) => ({
      keyId: row.keyId,
      fingerprint: row.fingerprint,
      publicKeyPem: row.publicKeyPem,
      status: row.status,
      graceUntil: row.graceUntil,
    }));
  }

  getActivePublic(): AvatarAnswerKeyPublicInfo | null {
    const row = this.store.getActiveAnswerKey();
    return row ? this.toPublic(row) : null;
  }

  getRow(keyId: string): AvatarAnswerKeyRow | null {
    return this.store.getAnswerKey(keyId);
  }

  listRows(): AvatarAnswerKeyRow[] {
    return this.store.listAnswerKeys();
  }

  /** Idempotently returns the current active key, generating and protecting one on first use. */
  ensureActiveKey(nowIso: string): AvatarAnswerKeyRow {
    const existing = this.store.getActiveAnswerKey();
    if (existing) {
      if (!existsSync(existing.privateKeyFile)) throw new Error("active answer key private file is missing");
      return existing;
    }
    return this.generateNewKey(nowIso, false);
  }

  /**
   * Creates a fresh active key. If `retirePreviousGrace` is provided, the prior active key moves
   * to grace and is rejected after that UTC timestamp; otherwise it is revoked immediately.
   */
  generateNewKey(nowIso: string, retirePrevious = true, graceUntil: string | null = null): AvatarAnswerKeyRow {
    this.ensureDir();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const keyId = `avk_${randomUUID()}`;
    const fingerprint = computePublicKeyFingerprint(publicKey);
    const file = join(this.keysDir, `answer-${keyId}.pem`);
    writeFileSync(file, privateKey, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { chmodSync(file, 0o600); } catch { /* Windows ACLs govern */ }
    const row: AvatarAnswerKeyRow = {
      keyId,
      algorithm: "ed25519",
      publicKeyPem: publicKey,
      fingerprint,
      privateKeyFile: file,
      status: "active",
      createdAt: nowIso,
      activatedAt: nowIso,
      graceUntil: null,
      revokedAt: null,
      provisionedAt: null,
      provisionEventId: null,
    };
    this.store.insertAnswerKey(row);
    if (retirePrevious) {
      for (const old of this.store.listAnswerKeys()) {
        if (old.keyId === keyId) continue;
        if (old.status === "active") {
          this.store.updateAnswerKeyLifecycle(old.keyId, graceUntil
            ? { status: "grace", graceUntil }
            : { status: "revoked", revokedAt: nowIso });
        }
      }
    }
    return row;
  }

  loadPrivateKey(keyId: string): string {
    const row = this.store.getAnswerKey(keyId);
    if (!row) throw new Error("answer key not found");
    return readFileSync(row.privateKeyFile, "utf8");
  }

  markProvisioned(keyId: string, nowIso: string, eventId: string): AvatarAnswerKeyRow | null {
    return this.store.updateAnswerKeyLifecycle(keyId, { provisionedAt: nowIso, provisionEventId: eventId });
  }

  revokeKey(keyId: string, nowIso: string): AvatarAnswerKeyRow | null {
    return this.store.updateAnswerKeyLifecycle(keyId, { status: "revoked", revokedAt: nowIso });
  }
}
