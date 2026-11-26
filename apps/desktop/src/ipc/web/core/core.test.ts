// @vitest-environment node
/**
 * The web core as WebAssembly against crates/crypto's committed test vectors (docs/sync/crypto.md,
 * Test vectors), so the browser build agrees with the native one byte for byte, plus the checks the
 * web backend relies on: tampering and wrong keys are refused, the framing round-trips.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bytesUuid } from "../bytes";
import { CoreError, decodeReply, encodeRequest, Kind } from "./core";
import { testCore } from "./testing";

const VECTORS = join(import.meta.dirname, "../../../../../../crates/crypto/tests/vectors");

/** One vector file. */
function vector(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(VECTORS, `${name}.json`), "utf8"));
}

/** A hex field. */
function hex(value: unknown): Uint8Array {
  const text = String(value);
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

/** A hex id field as a UUID string. */
function uuid(value: unknown): string {
  return bytesUuid(hex(value));
}

const core = testCore();

describe("the web core against the crypto vectors", () => {
  it("certifies devices and signs rebinds like the native build", () => {
    const v = vector("device_certificate");
    const device = core.publicKeys(hex(v.device_keys));
    const signature = core.certify(
      hex(v.account_keys),
      uuid(v.account_id),
      uuid(v.device_id),
      device,
      Number(v.created_at_ms),
    );
    expect(signature).toEqual(hex(v.certificate).slice(-64));
    const pinned = core.publicKeys(hex(v.account_keys));
    const listed = {
      accountId: uuid(v.account_id),
      deviceId: uuid(v.device_id),
      keys: device,
      certifiedAtMs: Number(v.created_at_ms),
      certificate: signature,
    };
    expect(core.verifyCertificate({ ...listed, pinned })).toBe(true);
    expect(core.verifyCertificate({ ...listed, certifiedAtMs: 1, pinned })).toBe(false);

    const r = vector("device_rebind");
    expect(core.rebind(hex(r.device_keys), uuid(r.device_id), hex(r.challenge))).toEqual(
      hex(r.signature),
    );
  });

  it("opens account keys sealed to this device and checks them against the pinned keys", () => {
    const v = vector("account_keys_to_device");
    const device = core.publicKeys(hex(v.device_keys));
    const pinned = core.publicKeys(hex(v.account_keys));
    const at = 1_700_000_000_000;
    const certificate = core.certify(
      hex(v.account_keys),
      uuid(v.account_id),
      uuid(v.device_id),
      device,
      at,
    );
    const input = {
      deviceSecret: hex(v.device_keys),
      accountId: uuid(v.account_id),
      deviceId: uuid(v.device_id),
      sealed: hex(v.sealed),
      certificate,
      certifiedAtMs: at,
      pinned,
    };
    expect(core.openApproval(input)).toEqual(hex(v.account_keys));
    const other = core.deviceNew();
    expect(() => core.openApproval({ ...input, pinned: other })).toThrow(CoreError);
  });

  it("opens the recovery wrap and catches a typo before anything else", () => {
    const v = vector("recovery");
    const pinned = core.publicKeys(hex(v.account_keys));
    const code = String(v.recovery_code);
    expect(core.recoveryOpen(code, uuid(v.account_id), hex(v.wrap), pinned)).toEqual(
      hex(v.account_keys),
    );
    // Lower case and no hyphens read the same
    const loose = code.toLowerCase().replace(/-/g, " ");
    expect(core.recoveryOpen(loose, uuid(v.account_id), hex(v.wrap), pinned)).toEqual(
      hex(v.account_keys),
    );
    const typo = `${code.slice(0, -1)}${code.endsWith("1") ? "2" : "1"}`;
    expect(() => core.recoveryOpen(typo, uuid(v.account_id), hex(v.wrap), pinned)).toThrow(
      expect.objectContaining({ code: "recovery_typo" }),
    );
  });

  it("opens space-key grants and the epoch chain", () => {
    const v = vector("space_key_grant");
    const opened = core.openGrant({
      accountSecret: hex(v.member_account_keys),
      memberAccountId: uuid(v.member_account_id),
      grant: hex(v.grant),
      granter: core.publicKeys(hex(v.granter_device_keys)),
      spaceId: uuid(v.space_id),
      epoch: Number(v.epoch),
    });
    expect(opened.key).toEqual(hex(v.space_key));
    expect(opened.role).toBe(Number(v.role));

    const c = vector("epoch_chain");
    expect(core.openChain(hex(c.key), uuid(c.space_id), Number(c.epoch), hex(c.link))).toEqual(
      hex(c.previous_key),
    );
  });

  it("opens envelopes, reads their header and refuses tampering", () => {
    const v = vector("envelope");
    const author = core.publicKeys(hex(v.device_keys));
    const header = core.header(hex(v.envelope));
    expect(header).toEqual({
      kind: Number(v.kind),
      spaceId: uuid(v.space_id),
      epoch: Number(v.epoch),
      objectId: uuid(v.object_id),
      authorDeviceId: uuid(v.author_device_id),
    });
    const open = {
      envelope: hex(v.envelope),
      kind: Number(v.kind) as Kind,
      spaceId: uuid(v.space_id),
      objectId: uuid(v.object_id),
      author,
      key: hex(v.space_key),
      framed: false,
    };
    expect(core.open(open)).toEqual(hex(v.plaintext));
    const tampered = hex(v.envelope);
    tampered[70] = (tampered[70] ?? 0) ^ 1;
    expect(() => core.open({ ...open, envelope: tampered })).toThrow(
      expect.objectContaining({ code: "envelope" }),
    );
    expect(() => core.open({ ...open, kind: Kind.Record })).toThrow(CoreError);
  });

  it("derives record ids and pairing codes like the native build", () => {
    const r = vector("record_id");
    expect(
      core.recordId(
        hex(r.account_keys),
        uuid(r.account_id),
        String(r.collection),
        String(r.local_id),
      ),
    ).toBe(uuid(r.record_id));

    const p = vector("pairing_code");
    const keys = { signPk: hex(p.device_sign_pk), encPk: hex(p.device_enc_pk) };
    expect(core.pairingCode(uuid(p.account_id), uuid(p.device_id), keys)).toBe(p.code);
  });

  it("opens blobs", () => {
    const v = vector("blob");
    const small = v.small as { plaintext: string; ciphertext: string }[];
    expect(small.length).toBeGreaterThan(0);
    for (const blob of small) {
      expect(core.blobOpen(hex(v.blob_key), uuid(v.blob_id), hex(blob.ciphertext))).toEqual(
        hex(blob.plaintext),
      );
    }
  });
});

describe("the web core's own round trips", () => {
  it("seals framed content that opens again, and only for its author", () => {
    const device = core.deviceNew();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const ids = {
      spaceId: "019a0000-0000-7000-8000-000000000001",
      objectId: "019a0000-0000-7000-8000-000000000002",
    };
    const content = new TextEncoder().encode("Ship the web editor. ".repeat(50));
    const envelope = core.seal({
      deviceSecret: device.secret,
      kind: Kind.Record,
      ...ids,
      epoch: 0,
      authorDeviceId: "019a0000-0000-7000-8000-000000000003",
      key,
      content,
    });
    expect(envelope.length).toBeLessThan(content.length);
    expect(core.open({ envelope, kind: Kind.Record, ...ids, author: device, key })).toEqual(
      content,
    );
    const stranger = core.deviceNew();
    expect(() => core.open({ envelope, kind: Kind.Record, ...ids, author: stranger, key })).toThrow(
      CoreError,
    );
  });

  it("frames requests and replies as crates/web expects", () => {
    const request = encodeRequest("x", [Uint8Array.of(1, 2)]);
    expect([...request]).toEqual([1, 120, 0, 1, 0, 0, 0, 2, 1, 2]);
    expect(decodeReply(Uint8Array.of(0, 0, 1, 0, 0, 0, 1, 9))).toEqual([Uint8Array.of(9)]);
    expect(() => decodeReply(Uint8Array.of(1, 0, 1, 0, 0, 0, 1, 120))).toThrow(
      expect.objectContaining({ code: "x" }),
    );
    expect(() => core.markdown([Uint8Array.of(9, 9)])).toThrow(
      expect.objectContaining({ code: "document" }),
    );
  });
});
