// @vitest-environment node
/**
 * The share page's backend against a fake server holding a real shared space: reading the link
 * from the address, opening a view link read-only, an editing link asking for a name and writing
 * as a guest the link vouched for, leaving out updates the roster doesn't vouch for, and a link
 * turned off.
 */

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { fromBase64, NoteDocSession } from "@/features/note/noteDoc";
import { newId } from "../bytes";
import { Kind } from "../core/core";
import { testCore } from "../core/testing";
import { ServerClient } from "../server/client";
import { rosterInput } from "../sharing/space";
import { person, type TestPerson, TestSpace } from "../sharing/testing";
import { MemoryVault } from "../sync/store";
import { appLink, parseLinkAddress, SharedLink } from "./link";

const core = testCore();

/** A space with a note, and a link of `role` on it, opened in a `SharedLink`. */
function setUp(role: number) {
  const space = new TestSpace(core, person(core, "Ada"));
  space.writeTitle("Launch plan");
  space.writeBody("# Launch\n\nShip the share page.");
  const address = space.linkOn(role);
  const pins = new MemoryVault();
  const open = () =>
    new SharedLink(
      core,
      address,
      new ServerClient("http://cilica.test", space.fetcher()),
      async () => pins,
    );
  return { space, address, link: open(), open };
}

/** Resolves once the link's state is `type`. */
function settled(link: SharedLink, type: string): Promise<void> {
  return new Promise((resolve) => {
    if (link.current().type === type) return resolve();
    const stop = link.subscribe(() => {
      if (link.current().type !== type) return;
      stop();
      resolve();
    });
  });
}

describe("SharedLink", () => {
  it("reads the link from the address and only a whole one", () => {
    const id = newId();
    const fragment = "A".repeat(43);
    expect(parseLinkAddress(`/shared/${id}`, `#${fragment}`)).toEqual({ linkId: id, fragment });
    expect(parseLinkAddress(`/shared/${id}`, "#short")).toBeNull();
    expect(parseLinkAddress("/app", `#${fragment}`)).toBeNull();
    expect(appLink({ linkId: id, fragment })).toBe(`cilica://shared/${id}#${fragment}`);
  });

  it("opens a view link read-only, with the note's title, and never registers a guest", async () => {
    const { space, link } = setUp(1);
    await link.start();
    const state = link.current();
    expect(state.type).toBe("open");
    if (state.type !== "open") return;
    expect(state.note).toMatchObject({
      title: "Launch plan",
      canEdit: false,
      me: null,
      ownerName: "Ada",
    });
    expect(space.guests).toEqual([]);
    const update = await link.docBackend().load(space.noteId, null);
    expect(update.length).toBeGreaterThan(0);
    await expect(link.docBackend().save(space.noteId, update)).rejects.toThrow(
      "only lets you view",
    );
    link.stop();
  });

  it("asks for a name on an editing link, then writes as a guest the roster vouches for", async () => {
    const { space, link } = setUp(2);
    await link.start();
    expect(link.current()).toEqual({ type: "needs_name", ownerName: "Ada" });
    await link.open("Grace");
    await settled(link, "open");
    const state = link.current();
    if (state.type !== "open") throw new Error("not open");
    expect(state.note.canEdit).toBe(true);
    expect(state.note.me?.name).toBe("Grace");
    expect(space.guests.map((guest) => guest.id)).toEqual([state.note.me?.id]);

    // An edit goes up sealed by the guest, and opens for the owner under the guest's key
    const doc = new NoteDocSession(space.noteId, link.docBackend(), {}, 0);
    await doc.open();
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("Hello from Grace.")]);
    doc.doc.getXmlFragment("default").insert(0, [paragraph]);
    await doc.flush();
    await link.push();
    const guestId = state.note.me?.id ?? "";
    const last = space.log[space.log.length - 1]?.envelope ?? new Uint8Array();
    expect(core.header(last).authorDeviceId).toBe(guestId);
    const roster = core.roster(rosterInput(space.spaceId, space.roster()));
    const signPk = roster.writer(guestId, 0);
    expect(signPk).not.toBeNull();
    const opened = space.markdown((envelope) =>
      core.openSigned({
        envelope,
        kind: Kind.DocumentUpdate,
        spaceId: space.spaceId,
        objectId: space.noteId,
        signPk: roster.writer(core.header(envelope).authorDeviceId, 0) ?? new Uint8Array(32),
        key: space.key(),
      }),
    );
    expect(opened).toContain("Hello from Grace.");
    doc.destroy();
    link.stop();
  });

  it("leaves out an update the roster doesn't vouch for", async () => {
    const { space, link } = setUp(1);
    // Someone with the key but no grant writes into the note
    const stranger = person(core, "Mallory");
    const [injected] = core.applyMarkdown(Y.encodeStateAsUpdateV2(new Y.Doc()), "Injected", 5);
    space.append(
      space.seal(stranger, Kind.DocumentUpdate, space.noteId, injected ?? new Uint8Array()),
    );
    await link.start();
    const text = await link.docBackend().load(space.noteId, null);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromBase64(text));
    const markdown = core.markdown([Y.encodeStateAsUpdateV2(doc)]);
    expect(markdown).toContain("Ship the share page.");
    expect(markdown).not.toContain("Injected");
    link.stop();
  });

  it("keeps the owners it first saw, so a server can't hand the link to an owner of its own", async () => {
    const { space, link, open } = setUp(1);
    await link.start();
    expect(link.current().type).toBe("open");
    link.stop();

    // Ada's keys swapped for the server's
    const ada = space.owner;
    const twin: TestPerson = {
      ...ada,
      account: core.deviceNew(),
      deviceId: crypto.randomUUID(),
      device: core.deviceNew(),
    };
    const listed = space.members[0] as { person: TestPerson };
    listed.person = twin;
    space.grants.length = 0;
    space.grantTo(twin, 3, { by: twin });
    const swapped = open();
    await swapped.start();
    expect(swapped.current().type).toBe("problem");
    swapped.stop();

    // Eve, owner from the start
    const eve = person(core, "Eve");
    listed.person = eve;
    space.grants.length = 0;
    space.grantTo(eve, 3, { by: eve });
    const rewritten = open();
    await rewritten.start();
    expect(rewritten.current().type).toBe("problem");
    rewritten.stop();

    // The owner as first seen opens again
    listed.person = ada;
    space.grants.length = 0;
    space.grantTo(ada, 3);
    const again = open();
    await again.start();
    expect(again.current().type).toBe("open");
    again.stop();
  });

  it("says plainly when the link was turned off", async () => {
    const { space, link } = setUp(1);
    if (space.link) space.link.on = false;
    await link.start();
    expect(link.current()).toEqual({ type: "off" });
  });
});
