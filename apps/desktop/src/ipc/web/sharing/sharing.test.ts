// @vitest-environment node
/**
 * Shared notes in the signed-in web editor, against a fake server holding a real shared space:
 * a member opens the note from the grant made for them (checked against the verified roster) and
 * edits it as their device; a viewer can't; the owner's browser hands the key to a member waiting
 * for it, moves the space to a new key nobody removed can open, and stops wrapping for someone
 * whose keys changed without verifying.
 */
import { describe, expect, it } from "vitest";
import { fromBase64Url, newId, toBase64Url } from "../bytes";
import { testCore } from "../core/testing";
import type { Identity, Keys } from "../keys";
import { ServerClient } from "../server/client";
import { recordValues } from "../sync/record";
import { MemoryVault, SyncStore } from "../sync/store";
import type { Vault } from "../vault/vault";
import { WebSharing } from "./sharing";
import { rosterInput, type SharedSpace } from "./space";
import { encodedGrant, person, type TestPerson, TestSpace } from "./testing";

const core = testCore();

/** The server client as `who`'s device. */
function clientFor(space: TestSpace, who: TestPerson): ServerClient {
  const client = new ServerClient("http://cilica.test", space.fetcher());
  client.deviceId = who.deviceId;
  return client;
}

/**
 * `WebSharing` for `who`, against `space`'s fake server, with what `seed` puts in their own space
 * first, keeping what it keeps in `vault`.
 */
async function sharingFor(
  space: TestSpace,
  who: TestPerson,
  seed: (personal: SyncStore) => void = () => {},
  vault = new MemoryVault(),
) {
  space.viewer = who;
  const identity: Identity = {
    accountId: who.id,
    deviceId: who.deviceId,
    deviceSecret: who.device.secret,
    bundle: core.bundleFirst(who.id, who.account.secret),
    generation: 0,
    accountSecret: who.account.secret,
    recordKey: new Uint8Array(32),
  };
  const personal = await SyncStore.load(vault, who.deviceId);
  seed(personal);
  const events: string[] = [];
  const sharing = new WebSharing(
    core,
    clientFor(space, who),
    { generations: () => [who.account], requireUnlocked: () => identity } as unknown as Keys,
    vault as unknown as Vault,
    { id: who.id, name: who.name },
    personal,
    (collection, localId) => `${collection}-${localId}`,
    () => ({ sharing: true, links: true }),
    {
      sharingChanged: () => events.push("sharing"),
      notesChanged: (ids) => events.push(`notes:${ids.join(",")}`),
      presence: () => {},
      personalChanged: () => {},
      removed: (owner, title) => events.push(`removed:${owner}:${title}`),
    },
  );
  await sharing.start({ sendPresence: () => true, resubscribe: () => {} });
  await sharing.settled();
  return { sharing, events, vault, personal };
}

/** Each grant's role at an epoch, by account. */
function rolesAt(space: TestSpace, epoch: number): Record<string, number> {
  return Object.fromEntries(
    space.grants.filter((g) => g.epoch === epoch).map((g) => [g.userId, g.role]),
  );
}

/** Someone the server makes up with `who`'s account id, and keys and a device of its own. */
function twinOf(who: TestPerson): TestPerson {
  return { ...who, account: core.deviceNew(), deviceId: newId(), device: core.deviceNew() };
}

/** A note's title in a store, if it holds the note. */
function titleIn(store: SyncStore | undefined, noteId: string): unknown {
  const record = store?.recordFor("note", noteId);
  return record ? recordValues(record.state)?.title : undefined;
}

/** The keys `sharing` keeps for the space, by epoch. */
async function keptEpochs(vault: MemoryVault, space: TestSpace): Promise<string[]> {
  return Object.keys((await vault.get(`sharing:keys:${space.spaceId}`)) ?? {});
}

/** A space owned by Ada with a note in it. */
function sharedNote() {
  const ada = person(core, "Ada");
  const space = new TestSpace(core, ada);
  space.writeTitle("Launch plan");
  space.writeBody("# Launch\n\nShip it.");
  return { ada, space };
}

describe("WebSharing", { timeout: 10_000 }, () => {
  it("opens a note shared with a member, who edits it as their device", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing } = await sharingFor(space, mia);

    expect(sharing.sharedWithMe()).toEqual([
      expect.objectContaining({
        note_id: space.noteId,
        title: "Launch plan",
        owner_name: "Ada",
        role: "editor",
        waiting_for_key: false,
      }),
    ]);
    const note = sharing.notes().get(space.noteId);
    expect(note?.canEdit).toBe(true);

    // An edit goes up sealed by Mia's device
    note?.store.edit("note", space.noteId, () => note.recordId, { title: "Launch plan, v2" });
    await sharing.pushAll();
    const [recordId, written] = [...space.records].at(-1) ?? [];
    expect(recordId).toBe(note?.recordId);
    expect(core.header(written?.envelope ?? new Uint8Array()).authorDeviceId).toBe(mia.deviceId);

    // The share dialog: people with safety codes, Mia not the owner
    const dialog = await sharing.get(space.noteId);
    expect(dialog.shared).toBe(true);
    expect(dialog.offer.people).toBe(false);
    const ada = dialog.people.find((p) => p.name === "Ada");
    expect(ada?.safety_code).toMatch(/^\d{5}( \d{5}){11}$/);
    sharing.close();
  });

  it("removes the note from this browser once the owner removes the person, and says so once", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, events, vault } = await sharingFor(space, mia);
    expect(sharing.notes().has(space.noteId)).toBe(true);

    // Ada removes Mia: the next look takes the note, its store and its keys off this browser
    space.members.splice(
      space.members.findIndex((m) => m.person.id === mia.id),
      1,
    );
    sharing.refresh();
    await sharing.settled();
    expect(sharing.notes().size).toBe(0);
    expect(sharing.sharedWithMe()).toEqual([]);
    expect(await vault.get(`sharing:keys:${space.spaceId}`)).toBeUndefined();
    const kept = await SyncStore.load(vault, mia.deviceId, `shared/${space.spaceId}/`);
    expect(kept.recordFor("note", space.noteId)).toBeUndefined();
    expect(events.filter((e) => e.startsWith("removed:"))).toEqual(["removed:Ada:Launch plan"]);

    // Once: looking again has nothing more to say
    sharing.refresh();
    await sharing.settled();
    expect(events.filter((e) => e.startsWith("removed:"))).toHaveLength(1);
    sharing.close();
  });

  it("opens only a grant a device of the owner signed, never another member's", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    const bob = person(core, "Bob");
    space.members.push({ person: mia, role: 2 }, { person: bob, role: 2 });
    space.grantTo(mia, 2);
    space.grantTo(bob, 2);
    // The server lists, first, a grant Mia's device made for Bob with a key of her choosing
    const forged = space.grantTo(bob, 2, { by: mia, key: core.spaceKeyNew() });
    space.grants.splice(space.grants.indexOf(forged), 1);
    space.grants.unshift(forged);
    const { sharing, vault } = await sharingFor(space, bob);
    expect(sharing.notes().has(space.noteId)).toBe(true);
    expect(await vault.get(`sharing:keys:${space.spaceId}`)).toEqual({
      "0": toBase64Url(space.keys.get(0) as Uint8Array),
    });
    sharing.close();
  });

  it("refuses a note the server lists at an older key than this browser holds", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    space.rotate();
    const { sharing } = await sharingFor(space, mia);
    expect(sharing.notes().has(space.noteId)).toBe(true);

    // The server goes back to epoch 0, whose key removed people may hold
    space.epoch = 0;
    space.requests.length = 0;
    sharing.refresh();
    await sharing.settled();
    expect(space.requests.filter((r) => r.includes("/changes"))).toEqual([]);
    await expect(sharing.get(space.noteId)).rejects.toThrow(/older key/);
    sharing.close();
  });

  it("keeps the first owner it saw, so a server can't hand the note to an owner of its own", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, vault } = await sharingFor(space, mia);
    expect(sharing.notes().has(space.noteId)).toBe(true);

    // The server rewrites the history: Eve owned it from the start, and grants Mia a key she chose
    const eve = person(core, "Eve");
    space.members.push({ person: eve, role: 3 });
    space.grants.length = 0;
    space.grantTo(eve, 3, { by: eve });
    space.grantTo(mia, 2, { by: eve });
    space.epoch = 1;
    space.keys.set(1, core.spaceKeyNew());
    space.grantTo(eve, 3, { by: eve });
    space.grantTo(mia, 2, { by: eve });
    sharing.refresh();
    await sharing.settled();
    expect(Object.keys((await vault.get(`sharing:keys:${space.spaceId}`)) ?? {})).toEqual(["0"]);
    await expect(sharing.get(space.noteId)).rejects.toThrow(/different owner/);
    sharing.close();
  });

  it("only ever writes the note a space holds", async () => {
    const { space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const other = crypto.randomUUID();
    space.stray(other);
    const { sharing } = await sharingFor(space, mia);
    const note = sharing.notes().get(space.noteId);
    expect(note?.store.recordFor("note", space.noteId)).toBeDefined();
    expect(note?.store.recordFor("note", other)).toBeUndefined();
    expect(note?.store.docs.has(other)).toBe(false);
    expect([...sharing.notes().keys()]).toEqual([space.noteId]);
    sharing.close();
  });

  it("refuses an owner the server lists twice, or with keys of its own", async () => {
    const { ada, space } = sharedNote();
    const eve = person(core, "Eve");
    // Ada a second time, with a device of the server's, which says it added Eve
    const twin = twinOf(ada);
    space.members.push({ person: twin, role: 3 });
    space.add(eve, 2, { by: twin });
    const listedTwice = await sharingFor(space, ada);
    expect(rolesAt(space, 0)[eve.id]).toBeUndefined();
    listedTwice.sharing.close();

    // Ada once, with the server's keys: her browser trusts only her own
    space.members.splice(0, 1);
    space.grantTo(twin, 3, { by: twin });
    const swapped = await sharingFor(space, ada);
    expect(rolesAt(space, 0)[eve.id]).toBeUndefined();
    swapped.sharing.close();
  });

  it("keeps the owner's keys it first saw, so a server can't stand in for the owner", async () => {
    const { ada, space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, vault } = await sharingFor(space, mia);
    expect(sharing.notes().has(space.noteId)).toBe(true);

    // Ada's keys swapped for the server's, which grant Mia a key of its choosing
    const twin = twinOf(ada);
    (space.members[0] as { person: TestPerson }).person = twin;
    space.epoch = 1;
    space.keys.set(1, core.spaceKeyNew());
    space.grantTo(twin, 3, { by: twin });
    space.grantTo(mia, 2, { by: twin });
    sharing.refresh();
    await sharing.settled();
    expect(await keptEpochs(vault, space)).toEqual(["0"]);

    sharing.close();
  });

  it("asks to compare safety codes when the owner's keys change, and opens only once accepted", async () => {
    const { ada, space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, vault } = await sharingFor(space, mia);
    expect(await keptEpochs(vault, space)).toEqual(["0"]);

    // Ada listed with other keys that sign everything from the start, then a new key
    const twin = twinOf(ada);
    (space.members[0] as { person: TestPerson }).person = twin;
    space.grants.length = 0;
    space.grantTo(twin, 3, { by: twin });
    space.grantTo(mia, 2, { by: twin });
    space.rotate({ by: twin });
    sharing.refresh();
    await sharing.settled();
    expect(await keptEpochs(vault, space)).toEqual(["0"]);

    // The share dialog asks Mia to compare safety codes with Ada, and nothing opens meanwhile
    const dialog = await sharing.get(space.noteId);
    const owner = dialog.people.find((p) => p.user_id === ada.id);
    expect(owner?.key_changed).toBe(true);
    expect(owner?.safety_code).toBe(core.safetyCode(mia.id, mia.account, ada.id, twin.account));
    expect(dialog.link_url).toBeNull();
    sharing.refresh();
    await sharing.settled();
    expect(await keptEpochs(vault, space)).toEqual(["0"]);

    // Once she accepts with the code she compared, the new keys are Ada's pin and the note opens
    const shown = owner?.safety_code ?? "";
    const accepted = await sharing.trustNewKeys(space.noteId, ada.id, shown);
    expect(accepted.people.find((p) => p.user_id === ada.id)?.key_changed).toBe(false);
    await sharing.settled();
    expect(await keptEpochs(vault, space)).toEqual(["0", "1"]);
    sharing.close();
  });

  it("asks in Shared with me to confirm an owner's new keys for a note that never opened here", async () => {
    // Mia pinned Ada's keys from a note Ada shared before
    const before = sharedNote();
    const mia = person(core, "Mia");
    before.space.members.push({ person: mia, role: 2 });
    before.space.grantTo(mia, 2);
    const first = await sharingFor(before.space, mia);
    first.sharing.close();

    // Ada, with new keys, shares another note with her
    const ada = twinOf(before.ada);
    const space = new TestSpace(core, ada);
    space.writeTitle("Roadmap");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, vault } = await sharingFor(space, mia, () => {}, first.vault);
    expect(sharing.notes().has(space.noteId)).toBe(false);
    const [listed] = sharing.sharedWithMe();
    const code = core.safetyCode(mia.id, mia.account, ada.id, ada.account);
    expect(listed?.owner_keys_changed).toEqual({ user_id: ada.id, name: "Ada", safety_code: code });

    // Nothing is accepted for anyone else, or with a code for other keys
    await expect(sharing.trustOwnerKeys(space.spaceId, mia.id, code)).rejects.toThrow(
      /no new keys/,
    );
    await expect(sharing.trustOwnerKeys(space.spaceId, ada.id, "1".repeat(60))).rejects.toThrow(
      /changed again/,
    );
    sharing.refresh();
    await sharing.settled();
    expect(sharing.notes().has(space.noteId)).toBe(false);

    // With the code she compared, the note opens
    await sharing.trustOwnerKeys(space.spaceId, ada.id, code);
    await sharing.settled();
    expect(sharing.notes().has(space.noteId)).toBe(true);
    expect(sharing.sharedWithMe()[0]?.owner_keys_changed).toBeNull();
    expect(await keptEpochs(vault, space)).toEqual(["0"]);
    sharing.close();
  });

  it("never opens a space it stopped sharing again, when the server lists it once more", async () => {
    const { ada, space } = sharedNote();
    const { sharing, personal } = await sharingFor(space, ada);
    expect(sharing.notes().has(space.noteId)).toBe(true);
    await sharing.stop(space.noteId);
    expect(titleIn(personal, space.noteId)).toBe("Launch plan");

    // The server lists the space again, with the note in it as it was
    space.stopped = false;
    sharing.refresh();
    await sharing.settled();
    expect(sharing.notes().has(space.noteId)).toBe(false);
    expect(titleIn(personal, space.noteId)).toBe("Launch plan");
    expect(await sharing.get(space.noteId)).toMatchObject({ shared: false });
    sharing.close();
  });

  it("takes a new key only when it chains back to the key it holds", async () => {
    const { ada, space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { sharing, vault } = await sharingFor(space, mia);

    // A new key whose chain leads somewhere other than the key Mia holds
    space.epoch = 1;
    space.keys.set(1, core.spaceKeyNew());
    space.chain.push({
      epoch: 1,
      wrappedPrevious: toBase64Url(
        core.chainPrevious(space.key(), space.spaceId, 1, core.spaceKeyNew()),
      ),
    });
    space.grantTo(ada, 3);
    space.grantTo(mia, 2);
    sharing.refresh();
    await sharing.settled();
    expect(await keptEpochs(vault, space)).toEqual(["0"]);
    expect(sharing.notes().has(space.noteId)).toBe(true);
    sharing.close();
  });

  it("never takes a note this browser keeps as the person's own into someone else's space", async () => {
    const { ada, space } = sharedNote();
    const mia = person(core, "Mia");
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const keep = (personal: SyncStore) =>
      personal.edit("note", space.noteId, () => "mine", { title: "My own note" });
    const member = await sharingFor(space, mia, keep);
    expect(member.sharing.notes().has(space.noteId)).toBe(false);
    expect(titleIn(member.personal, space.noteId)).toBe("My own note");
    member.sharing.close();

    // The person who shared it has it in both until their own space catches up
    const owner = await sharingFor(space, ada, keep);
    expect(owner.sharing.notes().has(space.noteId)).toBe(true);
    owner.sharing.close();
  });

  it("never lets a link's guest stand in for a member's device", async () => {
    const { ada, space } = sharedNote();
    const [mia, sam] = [person(core, "Mia"), person(core, "Sam")];
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    const { linkId, fragment } = space.linkOn(2);
    const guest = core.deviceNew();
    space.guests.push({
      id: ada.deviceId,
      linkId,
      signPk: toBase64Url(guest.signPk),
      certificate: toBase64Url(
        core.linkCertifyGuest({
          fragment,
          spaceId: space.spaceId,
          linkId,
          guestId: ada.deviceId,
          guestSignPk: guest.signPk,
          createdAtMs: 1,
        }),
      ),
    });
    const member = await sharingFor(space, mia);
    expect(member.sharing.notes().has(space.noteId)).toBe(true);
    member.sharing.close();

    // Ada's browser still hands the key to someone her device added
    space.add(sam, 1);
    const owner = await sharingFor(space, ada);
    expect(rolesAt(space, 0)[sam.id]).toBe(1);
    owner.sharing.close();
  });

  it("never brings back someone it removed on what was signed before", async () => {
    const { ada, space } = sharedNote();
    const bob = person(core, "Bob");
    space.add(bob, 2);
    space.ignoresRemovals = true;
    const { sharing } = await sharingFor(space, ada);
    expect(rolesAt(space, 0)[bob.id]).toBe(2);

    // The server keeps listing Bob, waiting, with the statement from when he was first added
    await sharing.removePerson(space.noteId, bob.id);
    sharing.refresh();
    await sharing.settled();
    expect(space.epoch).toBe(1);
    expect(rolesAt(space, 1)).toEqual({ [ada.id]: 3 });
    sharing.close();
  });

  it("holds the cursor before a record from someone it doesn't know yet, then reads it", async () => {
    const { space } = sharedNote();
    const [bob, kim] = [person(core, "Bob"), person(core, "Kim")];
    space.members.push({ person: bob, role: 1 });
    space.grantTo(bob, 1);
    const { sharing } = await sharingFor(space, bob);
    const held = (sharing as unknown as { spaces: Map<string, SharedSpace> }).spaces.get(
      space.spaceId,
    );
    const title = () => titleIn(held?.store, space.noteId);

    // Kim writes before the roster lists her
    space.writeTitle("Kim's plan", kim);
    const change = Number([...space.records.values()].at(-1)?.change);
    await held?.pull();
    expect(title()).toBe("Launch plan");
    expect(held?.store.cursor).toBe(change - 1);

    // Once she's listed, the next pull reads it
    space.members.push({ person: kim, role: 2 });
    space.grantTo(kim, 2);
    await held?.pull();
    expect(title()).toBe("Kim's plan");
    expect(held?.store.cursor).toBe(change);
    sharing.close();
  });

  it("lets a viewer read but not edit", async () => {
    const { space } = sharedNote();
    const vic = person(core, "Vic");
    space.members.push({ person: vic, role: 1 });
    space.grantTo(vic, 1);
    const { sharing } = await sharingFor(space, vic);
    expect(sharing.notes().get(space.noteId)?.canEdit).toBe(false);
    expect(sharing.sharedWithMe()[0]?.role).toBe("viewer");
    sharing.close();
  });

  it("as the owner's browser, hands the key to a member waiting and rotates once they're removed", async () => {
    const { ada, space } = sharedNote();
    const bob = person(core, "Bob");
    space.add(bob, 2);
    const { sharing } = await sharingFor(space, ada);

    // Bob was waiting: the browser granted the key, and it opens for him
    const bobsGrant = space.grants.find((g) => g.userId === bob.id && g.epoch === 0);
    expect(bobsGrant).toBeDefined();
    const opened = core.openGrant({
      accountSecret: bob.account.secret,
      memberAccountId: bob.id,
      grant: encodedGrant(space.spaceId, bobsGrant as NonNullable<typeof bobsGrant>),
      granter: ada.device,
      spaceId: space.spaceId,
      epoch: 0,
    });
    expect(opened).toEqual({ key: space.keys.get(0), role: 2 });

    // Removing Bob moves the space to a key only Ada gets, chained back to the old one
    await sharing.removePerson(space.noteId, bob.id);
    expect(space.epoch).toBe(1);
    expect(space.grants.filter((g) => g.epoch === 1).map((g) => g.userId)).toEqual([ada.id]);
    const adaGrant = space.grants.find((g) => g.epoch === 1);
    const next = core.openGrant({
      accountSecret: ada.account.secret,
      memberAccountId: ada.id,
      grant: encodedGrant(space.spaceId, adaGrant as NonNullable<typeof adaGrant>),
      granter: ada.device,
      spaceId: space.spaceId,
      epoch: 1,
    });
    const previous = core.openChain(
      next.key,
      space.spaceId,
      1,
      fromBase64Url(space.chain[0]?.wrappedPrevious ?? ""),
    );
    expect(previous).toEqual(space.keys.get(0));
    sharing.close();
  });

  it("moves to a new key only for people whose grant verified, at the role it says", async () => {
    const { ada, space } = sharedNote();
    const [mia, vic, bob] = [person(core, "Mia"), person(core, "Vic"), person(core, "Bob")];
    // The server claims Vic edits, and keeps listing Mia after she's removed
    space.members.push(
      { person: mia, role: 2 },
      { person: vic, role: 1, listedRole: 2 },
      { person: bob, role: 2, left: true },
    );
    space.grantTo(mia, 2);
    space.grantTo(vic, 1);
    space.grantTo(bob, 2);
    space.ignoresRemovals = true;
    const { sharing } = await sharingFor(space, ada);

    await sharing.removePerson(space.noteId, mia.id);
    expect(rolesAt(space, 1)).toEqual({ [ada.id]: 3, [vic.id]: 1 });

    // A transfer makes them owner and this person an editor; nobody else is granted ownership
    await sharing.transfer(space.noteId, vic.id);
    expect(rolesAt(space, 2)).toEqual({ [ada.id]: 2, [vic.id]: 3 });
    sharing.close();
  });

  it("hands the key only to people a device of the owner added, at the role it signed", async () => {
    const { ada, space } = sharedNote();
    const [mia, sam, vic, eve, ivy] = ["Mia", "Sam", "Vic", "Eve", "Ivy"].map((name) =>
      person(core, name),
    ) as [TestPerson, TestPerson, TestPerson, TestPerson, TestPerson];
    space.members.push({ person: mia, role: 2 });
    space.grantTo(mia, 2);
    space.add(sam, 2);
    space.add(vic, 1);
    // The server adds Eve itself, lets Mia (an editor) add Ivy, and lists Vic as an editor
    space.members.push({ person: eve, role: 2 });
    space.add(ivy, 2, { by: mia });
    const listedVic = space.members.find((m) => m.person === vic);
    if (listedVic) listedVic.role = 2;
    const { sharing } = await sharingFor(space, ada);

    expect(rolesAt(space, 0)).toEqual({ [ada.id]: 3, [mia.id]: 2, [sam.id]: 2 });
    sharing.close();
  });

  it("signs who the owner added and at what role, whether or not they hold the key yet", async () => {
    const { ada, space } = sharedNote();
    const [sam, kim] = [person(core, "Sam"), person(core, "Kim")];
    space.directory.push(sam);
    const { sharing } = await sharingFor(space, ada);
    const verifies = (email: string, role: number) => {
      const member = space.members.find((m) => m.person.email === email);
      const added = member?.added;
      if (!member || !added) return false;
      const waiting = {
        epoch: space.epoch,
        accountId: member.person.id,
        role,
        notBeforeMs: 0,
        removed: true,
        added: { ...added, email, signature: fromBase64Url(added.signature) },
      };
      return core.waitingRole(rosterInput(space.spaceId, space.roster()), waiting) === role;
    };

    // Adding Sam says so, and he gets the key at once
    await sharing.addPerson(space.noteId, ` ${sam.email.toUpperCase()} `, "viewer", false);
    expect(verifies(sam.email, 1)).toBe(true);
    expect(rolesAt(space, 0)[sam.id]).toBe(1);

    // Raising him carries a grant at the new role and a statement for it
    await sharing.setRole(space.noteId, sam.id, "editor");
    expect(space.roleChanges.at(-1)).toMatchObject({ userId: sam.id, role: 2, epoch: 0 });
    expect(verifies(sam.email, 2)).toBe(true);

    // Kim is still waiting: only the statement for her new role goes, and the key follows at it
    space.add(kim, 2);
    space.roster();
    await sharing.setRole(space.noteId, kim.id, "viewer");
    const change = space.roleChanges.at(-1);
    expect(change).toMatchObject({ userId: kim.id, role: 1 });
    expect(change && "wrapped" in change).toBe(false);
    expect(verifies(kim.email, 1)).toBe(true);
    sharing.refresh();
    await sharing.settled();
    expect(rolesAt(space, 0)[kim.id]).toBe(1);

    // Nobody is added as an owner
    await expect(sharing.addPerson(space.noteId, sam.email, "owner", false)).rejects.toThrow(
      "one owner",
    );
    sharing.close();
  });

  it("lowers a role at a new key, so what they wrote before still counts and nothing new does", async () => {
    const { ada, space } = sharedNote();
    const [mia, bob] = [person(core, "Mia"), person(core, "Bob")];
    space.members.push({ person: mia, role: 2 }, { person: bob, role: 2 });
    space.grantTo(mia, 2);
    space.grantTo(bob, 2);
    space.writeBody("# Launch\n\nShip it.\n\nMia was here.", mia);
    const owner = await sharingFor(space, ada);
    await owner.sharing.setRole(space.noteId, mia.id, "viewer");
    owner.sharing.close();
    expect(space.epoch).toBe(1);
    expect(rolesAt(space, 1)).toEqual({ [ada.id]: 3, [mia.id]: 1, [bob.id]: 2 });

    // Mia writes anyway, through a server that lets her; Bob, offline all along, catches up
    space.writeBody("# Launch\n\nShip it.\n\nMia was here.\n\nMia again.", mia);
    const { sharing } = await sharingFor(space, bob);
    const state = sharing.notes().get(space.noteId)?.store.docs.get(space.noteId)?.state;
    const body = core.markdown(state ? [state] : []);
    expect(body).toContain("Mia was here.");
    expect(body).not.toContain("Mia again.");
    sharing.close();
  });

  it("waits at an update under a key it doesn't hold yet, then reads it once it does", async () => {
    const { space } = sharedNote();
    const bob = person(core, "Bob");
    space.members.push({ person: bob, role: 1 });
    space.grantTo(bob, 1);
    const { sharing } = await sharingFor(space, bob);
    const body = () => {
      const state = sharing.notes().get(space.noteId)?.store.docs.get(space.noteId)?.state;
      return core.markdown(state ? [state] : []);
    };
    expect(body()).toContain("Ship it.");

    // Ada moves the note to a new key and writes under it; the update arrives before Bob's key
    space.rotate();
    space.writeBody("# Launch\n\nShip it.\n\nUnder the new key.");
    const held = (sharing as unknown as { spaces: Map<string, SharedSpace> }).spaces.get(
      space.spaceId,
    );
    await held?.pull();
    expect(body()).not.toContain("Under the new key.");
    expect(held?.store.docs.get(space.noteId)?.appliedSeq).toBe(1);

    // Once the key is here, the next look reads it
    sharing.refresh();
    await sharing.settled();
    expect(body()).toContain("Under the new key.");
    sharing.close();
  });

  it("stops wrapping for someone whose keys changed without verifying", async () => {
    const { ada, space } = sharedNote();
    const bob = person(core, "Bob");
    space.add(bob, 2);
    space.grantTo(bob, 2);
    const first = await sharingFor(space, ada);
    // Bob's keys were pinned when his grant was checked; now the server lists other keys
    await first.sharing.get(space.noteId);
    first.sharing.close();
    const swapped = core.deviceNew();
    bob.account = swapped;
    space.grants.splice(
      space.grants.findIndex((g) => g.userId === bob.id),
      1,
    );
    const again = new WebSharing(
      core,
      clientFor(space, ada),
      {
        generations: () => [ada.account],
        requireUnlocked: () => ({
          accountId: ada.id,
          deviceId: ada.deviceId,
          deviceSecret: ada.device.secret,
          bundle: new Uint8Array(),
          generation: 0,
          accountSecret: ada.account.secret,
          recordKey: new Uint8Array(32),
        }),
      } as unknown as Keys,
      first.vault as unknown as Vault,
      { id: ada.id, name: ada.name },
      await SyncStore.load(first.vault, ada.deviceId),
      (c, l) => `${c}-${l}`,
      () => ({ sharing: true, links: true }),
      {
        sharingChanged: () => {},
        notesChanged: () => {},
        presence: () => {},
        personalChanged: () => {},
        removed: () => {},
      },
    );
    await again.start({ sendPresence: () => true, resubscribe: () => {} });
    await again.settled();
    expect(space.grants.some((g) => g.userId === bob.id)).toBe(false);
    const dialog = await again.get(space.noteId);
    expect(dialog.people.find((p) => p.name === "Bob")?.key_changed).toBe(true);

    // A code for other keys than the ones listed now is refused, and nothing goes to Bob
    const shown = dialog.people.find((p) => p.name === "Bob")?.safety_code ?? "";
    await expect(again.trustNewKeys(space.noteId, bob.id, "1".repeat(60))).rejects.toThrow(
      /changed again/,
    );
    expect(space.grants.some((g) => g.userId === bob.id)).toBe(false);

    // After comparing safety codes, the person confirms and the key goes to Bob's new keys
    await again.trustNewKeys(space.noteId, bob.id, shown);
    expect(space.grants.some((g) => g.userId === bob.id)).toBe(true);
    expect(toBase64Url(swapped.signPk)).toBe(
      space.roster().people.find((p) => p.userId === bob.id)?.keys?.signPk,
    );
    again.close();
  });
});
