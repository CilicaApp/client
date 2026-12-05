// @vitest-environment node
/**
 * The web core as WebAssembly against crates/crypto's committed test vectors (docs/sync/crypto.md,
 * Test vectors), so the browser build agrees with the native one byte for byte, plus the checks the
 * web backend relies on: tampering and wrong keys are refused, the framing round-trips.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { be32, bytesUuid, concat, uuidBytes } from "../bytes";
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
    const pinned = core.publicKeys(hex(v.account_keys));
    const input = {
      deviceSecret: hex(v.device_keys),
      accountId: uuid(v.account_id),
      deviceId: uuid(v.device_id),
      sealed: hex(v.sealed),
      expected: pinned,
      generation: 0,
    };
    expect(core.bundleOpen(core.openBundle(input)).accountSecret).toEqual(hex(v.account_keys));
    const other = core.deviceNew();
    expect(() => core.openBundle({ ...input, expected: other })).toThrow(CoreError);
  });

  it("opens the bundle sealed to the password's certified key", () => {
    const v = vector("password_endorsed");
    const bundle = hex(v.bundle);
    const expected = core.publicKeys(core.bundleOpen(bundle).accountSecret);
    const endorsement = {
      generation: Number(v.endorsement_generation),
      signature: hex(v.endorsement),
      keys: expected,
    };
    const input = {
      exportKey: hex(v.export_key),
      accountId: uuid(v.account_id),
      certificate: hex(v.certificate),
      wrap: hex(v.wrap),
      expected,
      generation: 0,
      endorsement,
    };
    expect(core.passwordOpen(input)).toEqual({ bundle, current: true });
    expect(() => core.passwordOpen({ ...input, exportKey: new Uint8Array(64).fill(6) })).toThrow(
      new CoreError("account_keys"),
    );
    expect(() => core.passwordOpen({ ...input, expected: core.deviceNew() })).toThrow(
      new CoreError("certificate"),
    );

    // Not without the password's endorsement of these keys
    expect(() => core.passwordOpen({ ...input, endorsement: undefined })).toThrow(
      new CoreError("password_endorsement"),
    );
    const other = { ...endorsement, keys: core.deviceNew() };
    expect(() => core.passwordOpen({ ...input, endorsement: other })).toThrow(
      new CoreError("password_endorsement"),
    );
  });

  it("opens a password unlock from before endorsements without one", () => {
    const v = vector("password");
    const bundle = hex(v.bundle);
    const expected = core.publicKeys(core.bundleOpen(bundle).accountSecret);
    const opened = core.passwordOpen({
      exportKey: hex(v.export_key),
      accountId: uuid(v.account_id),
      certificate: hex(v.certificate),
      wrap: hex(v.wrap),
      expected,
      generation: 0,
    });
    expect(opened).toEqual({ bundle, current: false });
  });

  it("opens the recovery wrap and catches a typo before anything else", () => {
    const v = vector("recovery");
    const pinned = core.publicKeys(hex(v.account_keys));
    const code = String(v.recovery_code);
    const secretOf = (bundle: Uint8Array) => core.bundleOpen(bundle).accountSecret;
    expect(secretOf(core.recoveryOpen(code, uuid(v.account_id), hex(v.wrap), pinned, 0))).toEqual(
      hex(v.account_keys),
    );
    // Lower case and no hyphens read the same
    const loose = code.toLowerCase().replace(/-/g, " ");
    expect(secretOf(core.recoveryOpen(loose, uuid(v.account_id), hex(v.wrap), pinned, 0))).toEqual(
      hex(v.account_keys),
    );
    const typo = `${code.slice(0, -1)}${code.endsWith("1") ? "2" : "1"}`;
    expect(() => core.recoveryOpen(typo, uuid(v.account_id), hex(v.wrap), pinned, 0)).toThrow(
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

  it("derives record ids like the native build", () => {
    const r = vector("record_id");
    expect(
      core.recordId(
        hex(r.account_keys),
        uuid(r.account_id),
        String(r.collection),
        String(r.local_id),
      ),
    ).toBe(uuid(r.record_id));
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

describe("the web core against the sharing and rotation vectors", () => {
  it("opens a bundle sealed to a device, for its generation only", () => {
    const v = vector("account_bundle");
    const bundle = core.bundleOpen(hex(v.bundle));
    const input = {
      deviceSecret: hex(v.device_keys),
      accountId: uuid(v.account_id),
      deviceId: uuid(v.device_id),
      sealed: hex(v.sealed),
      expected: core.publicKeys(bundle.accountSecret),
      generation: bundle.generation,
    };
    expect(core.openBundle(input)).toEqual(hex(v.bundle));
    expect(() => core.openBundle({ ...input, generation: bundle.generation + 1 })).toThrow(
      expect.objectContaining({ code: "account_keys" }),
    );
  });

  it("follows a rotation statement from the previous keys and refuses anyone else's", () => {
    const v = vector("account_rotation");
    const previous = core.publicKeys(hex(v.previous_keys));
    const next = core.bundleOpen(hex(v.next_bundle));
    const followed = core.followRotations(uuid(v.account_id), previous, 0, [hex(v.statement)]);
    expect(followed).toEqual({ keys: core.publicKeys(next.accountSecret), generation: 1 });
    const history = core.accountHistory(uuid(v.account_id), followed.keys, 1, [
      { statement: hex(v.statement), previous: concatPair(previous) },
    ]);
    expect(history).toEqual([previous, followed.keys]);
    const stranger = core.deviceNew();
    expect(() => core.followRotations(uuid(v.account_id), stranger, 0, [hex(v.statement)])).toThrow(
      expect.objectContaining({ code: "account_rotation" }),
    );
  });

  it("opens a v2 recovery wrap after a rotation", () => {
    const v = vector("recovery_v2");
    const bundle = core.bundleOpen(hex(v.bundle));
    const opened = core.recoveryOpen(
      String(v.recovery_code),
      uuid(v.account_id),
      hex(v.wrap),
      core.publicKeys(bundle.accountSecret),
      bundle.generation,
    );
    expect(opened).toEqual(hex(v.bundle));
    expect(core.bundleOpen(opened).knowsRecovery).toBe(true);
  });

  it("opens a passkey's wrap with its PRF output and checks its certificate", () => {
    const v = vector("passkey");
    const account = uuid(v.account_id);
    const bundle = core.bundleOpen(hex(v.bundle));
    const published = core.publicKeys(bundle.accountSecret);
    expect(core.passkeyPrfSalt()).toEqual(hex(v.prf_salt));
    expect(core.passkeyPublicKey(hex(v.prf_output), account)).toEqual(hex(v.passkey_pk));
    expect(
      core.passkeyVerify(hex(v.certificate), account, String(v.credential_id), published),
    ).toEqual(hex(v.passkey_pk));
    expect(() =>
      core.passkeyVerify(hex(v.certificate), account, "another credential", published),
    ).toThrow(CoreError);
    expect(
      core.passkeyOpen(hex(v.prf_output), account, hex(v.wrap), published, bundle.generation),
    ).toEqual(hex(v.bundle));
    expect(() =>
      core.passkeyOpen(new Uint8Array(32), account, hex(v.wrap), published, bundle.generation),
    ).toThrow(CoreError);
  });

  it("opens a relayed bundle for its purpose only, and seals one that opens again", () => {
    const v = vector("relay");
    const accountId = uuid(v.account_id);
    const relayId = uuid(v.relay_id);
    const key = hex(v.relay_key);
    const bundle = core.bundleOpen(hex(v.bundle));
    const expected = core.publicKeys(bundle.accountSecret);
    const open = (sealed: Uint8Array, purpose: 1 | 2) =>
      core.relayOpen({ key, accountId, relayId, purpose, sealed, expected, generation: 0 });
    expect(open(hex(v.unlock), 1)).toEqual(hex(v.bundle));
    expect(open(hex(v.add_passkey), 2)).toEqual(hex(v.bundle));
    expect(() => open(hex(v.unlock), 2)).toThrow(CoreError);
    const sealed = core.relaySeal({ key, accountId, relayId, purpose: 1, bundle: hex(v.bundle) });
    expect(open(sealed, 1)).toEqual(hex(v.bundle));
  });

  it("derives shared space record ids like the native build", () => {
    const v = vector("space_record_id");
    expect(
      core.spaceRecordId(
        hex(v.epoch_zero_key),
        uuid(v.space_id),
        String(v.collection),
        String(v.local_id),
      ),
    ).toBe(uuid(v.record_id));
  });

  it("proves links, certifies guests and opens the secret kept for members", () => {
    const v = vector("link_identity");
    const fragment = String(v.link_secret_fragment);
    const [space, link] = [uuid(v.space_id), uuid(v.link_id)];
    expect(core.linkSignPk(fragment, space)).toEqual(hex(v.link_sign_pk));
    expect(core.linkSession(fragment, space, link, hex(v.challenge))).toEqual(
      hex(v.session_signature),
    );
    expect(
      core.linkCertify({
        deviceSecret: hex(v.owner_device_keys),
        deviceId: uuid(v.owner_device_id),
        spaceId: space,
        linkId: link,
        role: 2,
        fragment,
      }),
    ).toEqual(hex(v.link_certificate));
    const guest = core.publicKeys(hex(v.guest_keys));
    expect(
      core.linkCertifyGuest({
        fragment,
        spaceId: space,
        linkId: link,
        guestId: uuid(v.guest_id),
        guestSignPk: guest.signPk,
        createdAtMs: 1_700_000_000_000,
      }),
    ).toEqual(hex(v.guest_certificate));
    expect(
      core.linkOpenSecret(hex(v.space_key), space, Number(v.epoch), link, hex(v.sealed_secret)),
    ).toBe(fragment);
    expect(() => core.linkSignPk(fragment.slice(1), space)).toThrow(
      expect.objectContaining({ code: "link_secret" }),
    );
  });

  it("signs who an owner's device added, like the native build", () => {
    const v = vector("member_statement");
    expect(
      core.memberSign({
        deviceSecret: hex(v.signer_device_keys),
        spaceId: uuid(v.space_id),
        email: String(v.email),
        role: Number(v.role),
        deviceId: uuid(v.signer_device_id),
        signedAtMs: Number(v.signed_at_ms),
      }),
    ).toEqual(hex(v.signature));
  });

  it("signs and checks a device's removal, like the native build", () => {
    const v = vector("device_removal");
    const signer = core.publicKeys(hex(v.signer_device_keys));
    const removal = {
      accountId: uuid(v.account_id),
      removedId: uuid(v.device_id),
      signedAtMs: Number(v.signed_at_ms),
    };
    expect(
      core.removalSign({
        ...removal,
        deviceSecret: hex(v.signer_device_keys),
        deviceId: uuid(v.signer_device_id),
      }),
    ).toEqual(hex(v.signature));
    const listed = {
      ...removal,
      signerId: uuid(v.signer_device_id),
      signature: hex(v.signature),
      signerSignPk: signer.signPk,
    };
    expect(core.verifyRemoval(listed)).toBe(true);
    expect(core.verifyRemoval({ ...listed, removedId: listed.signerId })).toBe(false);
    expect(core.verifyRemoval({ ...listed, signedAtMs: listed.signedAtMs + 1 })).toBe(false);
    expect(core.verifyRemoval({ ...listed, signerSignPk: core.deviceNew().signPk })).toBe(false);
  });

  it("checks envelopes against a roster it verified itself", () => {
    const space = "019a0000-0000-7000-8000-0000000000a1";
    const note = "019a0000-0000-7000-8000-0000000000a2";
    const owner = { id: "019a0000-0000-7000-8000-0000000000a3", keys: core.deviceNew() };
    const ownerDevice = { id: "019a0000-0000-7000-8000-0000000000a4", keys: core.deviceNew() };
    const viewer = { id: "019a0000-0000-7000-8000-0000000000a5", keys: core.deviceNew() };
    const viewerDevice = { id: "019a0000-0000-7000-8000-0000000000a6", keys: core.deviceNew() };
    const key = core.spaceKeyNew();
    const grantFor = (member: typeof owner, role: number) => {
      const made = core.grant({
        deviceSecret: ownerDevice.keys.secret,
        deviceId: ownerDevice.id,
        key,
        spaceId: space,
        epoch: 0,
        memberAccountId: member.id,
        member: member.keys,
        role,
      });
      return concat(
        uuidBytes(space),
        be32(0),
        uuidBytes(member.id),
        Uint8Array.of(role),
        uuidBytes(ownerDevice.id),
        made.wrapped,
        made.signature,
      );
    };
    const person = (account: typeof owner, device: typeof owner) => ({
      accountId: account.id,
      keys: { ...account.keys, generation: 0, rotations: [] },
      devices: [
        {
          id: device.id,
          ...device.keys,
          certifiedAtMs: 5,
          certificate: core.certify(account.keys.secret, account.id, device.id, device.keys, 5),
          generation: 0,
          removal: null as { deviceId: string; atMs: number; signature: Uint8Array } | null,
        },
      ],
    });
    // A link the owner certified, and a guest it vouches for
    const fragment = core.linkNew();
    const linkId = "019a0000-0000-7000-8000-0000000000a7";
    const guest = { id: "019a0000-0000-7000-8000-0000000000a8", keys: core.deviceNew() };
    const input = {
      spaceId: space,
      pins: [],
      people: [person(owner, ownerDevice), person(viewer, viewerDevice)],
      grants: [grantFor(owner, 3), grantFor(viewer, 1)],
      links: [
        {
          id: linkId,
          certificates: [
            core.linkCertify({
              deviceSecret: ownerDevice.keys.secret,
              deviceId: ownerDevice.id,
              spaceId: space,
              linkId,
              role: 2,
              fragment,
            }),
          ],
        },
      ],
      guests: [
        core.linkCertifyGuest({
          fragment,
          spaceId: space,
          linkId,
          guestId: guest.id,
          guestSignPk: guest.keys.signPk,
          createdAtMs: 1,
        }),
      ],
    };
    const roster = core.roster(input);
    expect(roster.owner(0)).toBe(owner.id);
    expect(roster.role(viewer.id, 0)).toBe(1);
    expect(roster.writer(ownerDevice.id, 0)).toEqual(ownerDevice.keys.signPk);
    expect(roster.writer(viewerDevice.id, 0)).toBeNull();
    expect(roster.present(viewerDevice.id)?.accountId).toBe(viewer.id);
    expect(roster.writer(guest.id, 0)).toEqual(guest.keys.signPk);

    // The guest's update opens under the key the roster gives; anyone else's doesn't
    const envelope = core.seal({
      deviceSecret: guest.keys.secret,
      kind: Kind.DocumentUpdate,
      spaceId: space,
      epoch: 0,
      objectId: note,
      authorDeviceId: guest.id,
      key,
      content: Uint8Array.of(1, 2, 3),
    });
    const open = {
      envelope,
      kind: Kind.DocumentUpdate,
      spaceId: space,
      objectId: note,
      signPk: roster.writer(guest.id, 0) ?? new Uint8Array(32),
      key,
    };
    expect(core.openSigned(open)).toEqual(Uint8Array.of(1, 2, 3));
    expect(() => core.openSigned({ ...open, signPk: ownerDevice.keys.signPk })).toThrow(
      expect.objectContaining({ code: "envelope" }),
    );

    // Someone listed twice, or with keys that don't reach what's pinned for them
    expect(() =>
      core.roster({ ...input, people: [...input.people, person(owner, viewerDevice)] }),
    ).toThrow(expect.objectContaining({ code: "roster" }));
    const pinned = core.roster({ ...input, pins: [{ accountId: owner.id, ...viewer.keys }] });
    expect(pinned.owner(0)).toBeNull();
    expect(pinned.writer(ownerDevice.id, 0)).toBeNull();

    // A guest never stands in for a member's device
    const shadow = core.linkCertifyGuest({
      fragment,
      spaceId: space,
      linkId,
      guestId: viewerDevice.id,
      guestSignPk: guest.keys.signPk,
      createdAtMs: 2,
    });
    const shadowed = core.roster({ ...input, guests: [...input.guests, shadow] });
    expect(shadowed.present(viewerDevice.id)?.accountId).toBe(viewer.id);

    // Someone waiting gets the role a current owner device added them with, since their last removal
    const added = {
      email: "sam@example.com",
      deviceId: ownerDevice.id,
      atMs: 50,
      signature: core.memberSign({
        deviceSecret: ownerDevice.keys.secret,
        deviceId: ownerDevice.id,
        spaceId: space,
        email: "sam@example.com",
        role: 2,
        signedAtMs: 50,
      }),
    };
    const sam = { epoch: 0, accountId: "019a0000-0000-7000-8000-0000000000a9", role: 2 };
    const waiting = { ...sam, notBeforeMs: 0, removed: false, added };
    expect(core.waitingRole(input, waiting)).toBe(2);
    expect(
      core.waitingRole(input, { ...waiting, added: { ...added, email: "SAM@example.com" } }),
    ).toBe(2);
    expect(core.waitingRole(input, { ...waiting, notBeforeMs: 51 })).toBeNull();
    expect(core.waitingRole(input, { ...waiting, role: 1 })).toBeNull();
    expect(core.waitingRole(input, { ...waiting, role: 3 })).toBeNull();

    // Not once a device of the owner's account signed that device's removal; the server's say-so
    // alone changes nothing
    const removedBy = (signature: Uint8Array) => {
      const listed = person(owner, ownerDevice);
      const [device] = listed.devices;
      if (device) device.removal = { deviceId: ownerDevice.id, atMs: 70, signature };
      return { ...input, people: [listed, person(viewer, viewerDevice)] };
    };
    const removal = core.removalSign({
      deviceSecret: ownerDevice.keys.secret,
      deviceId: ownerDevice.id,
      accountId: owner.id,
      removedId: ownerDevice.id,
      signedAtMs: 70,
    });
    expect(core.waitingRole(removedBy(removal), waiting)).toBeNull();
    expect(core.waitingRole(removedBy(new Uint8Array(64).fill(7)), waiting)).toBe(2);

    // Safety codes are the same from both sides
    expect(core.safetyCode(owner.id, owner.keys, viewer.id, viewer.keys)).toBe(
      core.safetyCode(viewer.id, viewer.keys, owner.id, owner.keys),
    );
  });
});

/** `sign_pk || enc_pk`. */
function concatPair(keys: { signPk: Uint8Array; encPk: Uint8Array }): Uint8Array {
  return concat(keys.signPk, keys.encPk);
}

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

  it("opens every earlier key down the chain, only through the key held", () => {
    const space = "019a0000-0000-7000-8000-000000000001";
    const [zero, one, two] = [core.spaceKeyNew(), core.spaceKeyNew(), core.spaceKeyNew()];
    const links = [
      { epoch: 1, link: core.chainPrevious(one, space, 1, zero) },
      { epoch: 2, link: core.chainPrevious(two, space, 2, one) },
    ];
    expect(core.chainBack(two, space, 2, null, links)).toEqual([zero, one, two]);
    expect(core.chainBack(two, space, 2, { epoch: 1, key: one }, links)).toEqual([zero, one, two]);
    expect(() => core.chainBack(two, space, 2, { epoch: 1, key: zero }, links)).toThrow(
      expect.objectContaining({ code: "epoch_chain" }),
    );
    expect(() => core.chainBack(two, space, 2, null, links.slice(1))).toThrow(
      expect.objectContaining({ code: "epoch_chain" }),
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
