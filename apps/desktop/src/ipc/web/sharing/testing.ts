/**
 * A shared space for tests, made with the real web core: an owner with one device, the note's
 * record and body sealed in the space, and a server that answers the sharing, link and sync routes
 * the browser calls, from memory. Shared by the share page's and the web editor's sharing tests.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as Y from "yjs";
import { be32, concat, fromBase64Url, newId, toBase64Url, utf8, uuidBytes } from "../bytes";
import { Kind, type PublicKeys, type WebCore } from "../core/core";
import type { GrantWire, RosterWire, StatementWire } from "../server/client";
import {
  ChangesSchema,
  DocHeadSchema,
  DocLogSchema,
  DocUpdateSchema,
  PushRequestSchema,
  PushResponseSchema,
  RecordResultSchema,
  RecordSchema,
} from "../server/proto/cilica/sync/v1/sync_pb";
import { Clock, canonicalJson } from "../sync/record";

/** An account with one certified device. */
export interface TestPerson {
  id: string;
  name: string;
  email: string;
  account: { secret: Uint8Array } & PublicKeys;
  deviceId: string;
  device: { secret: Uint8Array } & PublicKeys;
  certifiedAtMs: number;
}

/** Makes an account with a device its keys certified. */
export function person(core: WebCore, name: string): TestPerson {
  const account = core.deviceNew();
  const device = core.deviceNew();
  const email = `${name.toLowerCase()}@example.test`;
  return { id: newId(), name, email, account, deviceId: newId(), device, certifiedAtMs: 7 };
}

/** One stored envelope with its sequence number. */
interface Stored {
  seq: bigint;
  envelope: Uint8Array;
}

/** A shared space held by a fake server, with a note made by its owner. */
export class TestSpace {
  readonly spaceId = newId();
  readonly noteId = newId();
  readonly keys = new Map<number, Uint8Array>();
  epoch = 0;
  /**
   * Grants as the server lists them. Its routes keep one per person and epoch (`saveGrant`);
   * `grantTo` adds rows as a test sets them up, forged ones included.
   */
  readonly grants: GrantWire[] = [];
  /**
   * Everyone the roster lists: their role, the role the server claims when it lies
   * (`listedRole`), and whether they `left` (still listed, so what they wrote verifies).
   */
  readonly members: {
    person: TestPerson;
    role: number;
    listedRole?: number;
    left?: boolean;
    /** The statement the server keeps for them (crypto.md §19). */
    added?: StatementWire;
  }[] = [];
  /** People with accounts, found by email when someone is added. */
  readonly directory: TestPerson[] = [];
  /** Every role change the server was sent. */
  readonly roleChanges: { userId: string; role: number; epoch?: number; added: StatementWire }[] =
    [];
  /** The server answers a removal but keeps listing the person as a member. */
  ignoresRemovals = false;
  readonly records = new Map<string, { change: bigint; envelope: Uint8Array }>();
  readonly log: Stored[] = [];
  /** Bodies of other notes the server lists in this space, by note id. */
  readonly strays = new Map<string, Stored[]>();
  readonly guests: { id: string; linkId: string; signPk: string; certificate: string }[] = [];
  link: {
    id: string;
    role: number;
    fragment: string;
    certificate: Uint8Array;
    wrap: Uint8Array;
    on: boolean;
  } | null = null;
  /** Who the account routes answer for (`/api/v1/shares`). */
  viewer: TestPerson;
  /** The space needs a new key (someone left, the link went off). */
  rotationNeeded = false;
  /** The owner stopped sharing: the account routes no longer list the space. */
  stopped = false;
  /** Each epoch's previous key sealed under it. */
  readonly chain: { epoch: number; wrappedPrevious: string }[] = [];
  /** Every request the fake answered, as `METHOD path`. */
  readonly requests: string[] = [];
  private change = 0n;
  private readonly doc = new Y.Doc();

  constructor(
    private readonly core: WebCore,
    readonly owner: TestPerson,
  ) {
    this.viewer = owner;
    this.keys.set(0, core.spaceKeyNew());
    this.members.push({ person: owner, role: 3 });
    this.grantTo(owner, 3);
  }

  /**
   * A device grants a key to someone at the current epoch: the owner's device and the current key
   * unless `by` and `key` say otherwise. Returns the grant as listed.
   */
  grantTo(
    member: TestPerson,
    role: number,
    { by = this.owner, key = this.key() }: { by?: TestPerson; key?: Uint8Array } = {},
  ): GrantWire {
    const made = this.core.grant({
      deviceSecret: by.device.secret,
      deviceId: by.deviceId,
      key,
      spaceId: this.spaceId,
      epoch: this.epoch,
      memberAccountId: member.id,
      member: member.account,
      role,
    });
    const grant = {
      userId: member.id,
      epoch: this.epoch,
      role,
      grantedBy: by.deviceId,
      wrapped: toBase64Url(made.wrapped),
      signature: toBase64Url(made.signature),
    };
    this.grants.push(grant);
    return grant;
  }

  /** Someone a device (the owner's unless `by` says otherwise) added with `role`, waiting for the key. */
  add(member: TestPerson, role: number, { by = this.owner }: { by?: TestPerson } = {}): void {
    this.members.push({ person: member, role, added: this.statement(by, member.email, role) });
  }

  /** A device's statement that it added `email` to this space with `role`. */
  statement(by: TestPerson, email: string, role: number): StatementWire {
    const atMs = 11;
    const signature = this.core.memberSign({
      deviceSecret: by.device.secret,
      deviceId: by.deviceId,
      spaceId: this.spaceId,
      email,
      role,
      signedAtMs: atMs,
    });
    return { deviceId: by.deviceId, atMs, signature: toBase64Url(signature) };
  }

  /** Keeps a grant as the server does: one per person and epoch, a later one replacing it. */
  saveGrant(grant: GrantWire): void {
    const at = this.grants.findIndex((g) => g.userId === grant.userId && g.epoch === grant.epoch);
    if (at >= 0) this.grants[at] = grant;
    else this.grants.push(grant);
  }

  /**
   * A device (the owner's unless `by` says otherwise) moves the space to a new key, granted to
   * every member at their role.
   */
  rotate({ by = this.owner }: { by?: TestPerson } = {}): void {
    const previous = this.key();
    this.epoch += 1;
    this.keys.set(this.epoch, this.core.spaceKeyNew());
    this.chain.push({
      epoch: this.epoch,
      wrappedPrevious: toBase64Url(
        this.core.chainPrevious(this.key(), this.spaceId, this.epoch, previous),
      ),
    });
    for (const { person: member, role, left } of this.members)
      if (!left) this.grantTo(member, role, { by });
  }

  /** The current key. */
  key(): Uint8Array {
    return this.keys.get(this.epoch) as Uint8Array;
  }

  /** Someone writes the note's record (the owner by default). */
  writeTitle(title: string, author: TestPerson = this.owner): void {
    const recordId = this.core.spaceRecordId(
      this.keys.get(0) as Uint8Array,
      this.spaceId,
      "note",
      this.noteId,
    );
    const clock = new Clock(author.deviceId);
    const payload = canonicalJson({
      v: 1,
      collection: "note",
      id: this.noteId,
      fields: { title: [title, clock.tick()], kind: ["manual", clock.tick()] },
      deleted: null,
    });
    this.change += 1n;
    this.records.set(recordId, {
      change: this.change,
      envelope: this.seal(author, Kind.Record, recordId, utf8(payload)),
    });
  }

  /** Someone writes Markdown into the note's body (the owner by default). */
  writeBody(
    markdown: string,
    author: TestPerson = this.owner,
    as?: { id: string; secret: Uint8Array },
  ) {
    const state = Y.encodeStateAsUpdateV2(this.doc);
    for (const update of this.core.applyMarkdown(state, markdown, 99)) {
      Y.applyUpdateV2(this.doc, update);
      this.append(
        this.sealAs(
          as ?? { id: author.deviceId, secret: author.device.secret },
          Kind.DocumentUpdate,
          this.noteId,
          update,
        ),
      );
    }
  }

  /** Appends a sealed update to the note's log. */
  append(envelope: Uint8Array): void {
    this.change += 1n;
    this.log.push({ seq: BigInt(this.log.length + 1), envelope });
  }

  /** The owner writes a record and a body for another note into this space. */
  stray(noteId: string): void {
    const recordId = this.core.spaceRecordId(
      this.keys.get(0) as Uint8Array,
      this.spaceId,
      "note",
      noteId,
    );
    const clock = new Clock(this.owner.deviceId);
    const payload = canonicalJson({
      v: 1,
      collection: "note",
      id: noteId,
      fields: { title: ["Someone else's note", clock.tick()] },
      deleted: null,
    });
    this.change += 1n;
    this.records.set(recordId, {
      change: this.change,
      envelope: this.seal(this.owner, Kind.Record, recordId, utf8(payload)),
    });
    const update = this.core.applyMarkdown(Y.encodeStateAsUpdateV2(new Y.Doc()), "Overwritten", 98);
    this.strays.set(
      noteId,
      update.map((bytes, at) => ({
        seq: BigInt(at + 1),
        envelope: this.seal(this.owner, Kind.DocumentUpdate, noteId, bytes),
      })),
    );
  }

  /** Turns the link on, with a role (1 view, 2 edit). Returns its address parts. */
  linkOn(role: number): { linkId: string; fragment: string } {
    const fragment = this.core.linkNew();
    const id = newId();
    this.link = {
      id,
      role,
      fragment,
      certificate: this.core.linkCertify({
        deviceSecret: this.owner.device.secret,
        deviceId: this.owner.deviceId,
        spaceId: this.spaceId,
        linkId: id,
        role,
        fragment,
      }),
      wrap: this.core.linkWrap(fragment, this.spaceId, this.epoch, id, this.key()),
      on: true,
    };
    return { linkId: id, fragment };
  }

  /** The roster as the server lists it. */
  roster(): RosterWire {
    const people = this.members.map(({ person: p, role, listedRole, left }) => ({
      userId: p.id,
      name: p.name,
      email: p.email,
      member: !left,
      role: listedRole ?? role,
      addedAt: null,
      hasKey: this.grants.some((g) => g.userId === p.id && g.epoch === this.epoch),
      keys: {
        signPk: toBase64Url(p.account.signPk),
        encPk: toBase64Url(p.account.encPk),
        generation: 0,
        rotations: [],
      },
      devices: [
        {
          id: p.deviceId,
          signPk: toBase64Url(p.device.signPk),
          encPk: toBase64Url(p.device.encPk),
          certificate: toBase64Url(
            this.core.certify(p.account.secret, p.id, p.deviceId, p.device, p.certifiedAtMs),
          ),
          certifiedAtMs: p.certifiedAtMs,
          generation: 0,
          removed: false,
        },
      ],
    }));
    const sealed = this.link
      ? this.core.linkSealSecret(
          this.link.fragment,
          this.spaceId,
          this.epoch,
          this.link.id,
          this.key(),
        )
      : null;
    return {
      space: {
        id: this.spaceId,
        ownerId: this.owner.id,
        epoch: this.epoch,
        rotationNeeded: false,
        createdAt: "",
      },
      role: 3,
      people,
      grants: this.grants,
      invites: [],
      link:
        this.link?.on && sealed
          ? {
              id: this.link.id,
              role: this.link.role,
              certificate: toBase64Url(this.link.certificate),
              sealedSecret: toBase64Url(sealed),
              secretEpoch: this.epoch,
              wrapEpoch: this.epoch,
              createdAt: "",
            }
          : null,
      links: this.link
        ? [
            {
              id: this.link.id,
              on: this.link.on,
              certificates: [toBase64Url(this.link.certificate)],
            },
          ]
        : [],
      guests: this.guests,
    };
  }

  /** Seals content as one of the owner's people's devices. */
  seal(author: TestPerson, kind: Kind, object: string, content: Uint8Array): Uint8Array {
    return this.sealAs(
      { id: author.deviceId, secret: author.device.secret },
      kind,
      object,
      content,
    );
  }

  /** Seals content as any author id (a guest, say). */
  sealAs(
    author: { id: string; secret: Uint8Array },
    kind: Kind,
    object: string,
    content: Uint8Array,
  ) {
    return this.core.seal({
      deviceSecret: author.secret,
      kind,
      spaceId: this.spaceId,
      epoch: this.epoch,
      objectId: object,
      authorDeviceId: author.id,
      key: this.key(),
      content,
    });
  }

  /** The fake server: answers the routes by path. */
  fetcher(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://cilica.test");
      const method = init?.method ?? "GET";
      const path = url.pathname;
      this.requests.push(`${method} ${path}`);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      const proto = (bytes: Uint8Array) =>
        new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200 });
      const linkOff = !this.link?.on;

      // Links
      if (this.link && path === `/api/v1/links/${this.link.id}`) {
        if (linkOff)
          return json({ error: { code: "not_found", message: "This link was turned off." } }, 404);
        return json({
          id: this.link.id,
          role: this.link.role >= 2 ? "editor" : "viewer",
          ownerName: this.owner.name,
          spaceId: this.spaceId,
        });
      }
      if (path.endsWith("/challenge"))
        return json({ challenge: toBase64Url(new Uint8Array(40).fill(9)) });
      if (this.link && path === `/api/v1/links/${this.link.id}/session`) {
        const body = JSON.parse(String(init?.body)) as {
          guest?: { id: string; signPk: string; certificate: string };
        };
        if (body.guest) this.guests.push({ ...body.guest, linkId: this.link.id });
        return json(
          {
            token: "cilica-link.test",
            role: this.link.role,
            spaceId: this.spaceId,
            actorId: body.guest?.id ?? newId(),
            guest: !!body.guest,
            expiresAt: "",
            wrap: toBase64Url(this.link.wrap),
            wrapEpoch: this.epoch,
          },
          201,
        );
      }
      if (path.endsWith("/roster") || path === `/api/v1/shares/${this.spaceId}`) {
        if (linkOff && path.endsWith("/roster"))
          return json({ error: { code: "forbidden", message: "This link was turned off." } }, 403);
        return json(this.roster());
      }
      if (path.endsWith("/chain")) return json({ chain: this.chain });

      // Sharing, as the viewer's account
      if (path === "/api/v1/shares" && method === "GET") {
        const member = this.members.find((m) => m.person.id === this.viewer.id && !m.left);
        return json({
          shared:
            member && !this.stopped
              ? [
                  {
                    spaceId: this.spaceId,
                    role: member.role,
                    epoch: this.epoch,
                    ownerId: this.owner.id,
                    ownerName: this.owner.name,
                    hasKey: this.grants.some(
                      (g) => g.userId === this.viewer.id && g.epoch === this.epoch,
                    ),
                    rotationNeeded: this.rotationNeeded,
                    createdAt: "2026-11-26T00:00:00.000Z",
                  },
                ]
              : [],
          invites: [],
        });
      }
      if (path === "/api/v1/shares/pending") {
        const waiting = this.members.filter(
          (m) =>
            !m.left && !this.grants.some((g) => g.userId === m.person.id && g.epoch === this.epoch),
        );
        return json({
          grants: waiting.map((m) => ({
            spaceId: this.spaceId,
            userId: m.person.id,
            role: m.role,
            epoch: this.epoch,
            email: m.person.email,
            name: m.person.name,
            added: m.added ?? null,
            keys: {
              signPk: toBase64Url(m.person.account.signPk),
              encPk: toBase64Url(m.person.account.encPk),
              generation: 0,
              rotations: [],
            },
          })),
          rotations: this.rotationNeeded ? [{ spaceId: this.spaceId, epoch: this.epoch }] : [],
        });
      }
      if (path === `/api/v1/shares/${this.spaceId}/people` && method === "POST") {
        const body = JSON.parse(String(init?.body)) as {
          email: string;
          role: number;
          added: StatementWire;
        };
        const found = this.directory.find((p) => p.email === body.email.toLowerCase());
        if (!found) return json({ noAccount: { email: body.email, canSignUp: false } });
        this.members.push({ person: found, role: body.role, added: body.added });
        return json({ member: { userId: found.id, role: body.role, epoch: this.epoch } });
      }
      const people = path.match(/^\/api\/v1\/shares\/[^/]+\/people\/([^/]+)(\/grant)?$/);
      const refused = (code: string) => json({ error: { code, message: code } }, 400);
      if (people?.[1] && people[2] && method === "POST") {
        const body = JSON.parse(String(init?.body)) as GrantWire & { epoch: number };
        this.saveGrant({ ...body, grantedBy: this.viewer.deviceId });
        return json({ ok: true });
      }
      if (people?.[1] && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as GrantWire & {
          epoch?: number;
          added: StatementWire;
        };
        const member = this.members.find((m) => m.person.id === people[1]);
        if (!member) return json({ error: { code: "not_found", message: "Not here." } }, 404);
        const holds = this.grants.some(
          (g) => g.userId === member.person.id && g.epoch === this.epoch,
        );
        const { userId, role, wrapped, signature } = body;
        // Someone with the key: a grant at the new role, and only ever up
        if (holds && !wrapped) return refused("grant_required");
        if (holds && role < (member.listedRole ?? member.role))
          return refused("lower_with_new_key");
        if (!holds && wrapped) return refused("waiting_for_key");
        this.roleChanges.push(body);
        Object.assign(member, { role, listedRole: undefined, added: body.added });
        if (wrapped)
          this.saveGrant({
            userId,
            role,
            wrapped,
            signature,
            epoch: this.epoch,
            grantedBy: this.viewer.deviceId,
          });
        return json({ ok: true });
      }
      if (path === `/api/v1/shares/${this.spaceId}` && method === "DELETE") {
        this.stopped = true;
        return new Response(null, { status: 204 });
      }
      if (people?.[1] && method === "DELETE") {
        const gone = this.members.find((m) => m.person.id === people[1]);
        if (gone && !this.ignoresRemovals) gone.left = true;
        this.rotationNeeded = true;
        return new Response(null, { status: 204 });
      }
      // A rotation, or one that hands the note over (the roster here keeps its first owner)
      if (
        path === `/api/v1/shares/${this.spaceId}/rotate` ||
        path === `/api/v1/shares/${this.spaceId}/owner`
      ) {
        const body = JSON.parse(String(init?.body)) as {
          epoch: number;
          grants: GrantWire[];
          wrappedPrevious: string;
        };
        if (body.epoch !== this.epoch + 1)
          return json(
            { error: { code: "epoch_conflict", message: "Someone else moved it on." } },
            409,
          );
        // Grants only for members, never above their role (bar a transfer's new owner); one
        // below it lowers their role with the rotation
        const transferTo = path.endsWith("/owner")
          ? (JSON.parse(String(init?.body)) as { userId: string }).userId
          : null;
        const lowered: [(typeof this.members)[number], number][] = [];
        for (const grant of body.grants) {
          const member = this.members.find((m) => m.person.id === grant.userId && !m.left);
          if (!member) return refused("not_a_member");
          const listed = member.listedRole ?? member.role;
          if (grant.role > listed && grant.userId !== transferTo) return refused("role_raised");
          if (grant.role < listed) lowered.push([member, grant.role]);
        }
        for (const [member, role] of lowered)
          Object.assign(member, { role, listedRole: undefined });
        this.epoch = body.epoch;
        for (const grant of body.grants)
          this.saveGrant({ ...grant, epoch: body.epoch, grantedBy: this.viewer.deviceId });
        // The new key, from the rotating person's own grant, so tests can write under it
        const own = this.grants.find((g) => g.epoch === body.epoch && g.userId === this.viewer.id);
        if (own) {
          const { key } = this.core.openGrant({
            accountSecret: this.viewer.account.secret,
            memberAccountId: this.viewer.id,
            grant: encodedGrant(this.spaceId, own),
            granter: this.viewer.device,
            spaceId: this.spaceId,
            epoch: body.epoch,
          });
          this.keys.set(body.epoch, key);
        }
        this.chain.push({ epoch: body.epoch, wrappedPrevious: body.wrappedPrevious });
        this.rotationNeeded = false;
        return json({ ok: true });
      }

      // Sync
      if (path === `/api/v1/sync/spaces/${this.spaceId}/changes`) {
        return proto(
          toBinary(
            ChangesSchema,
            create(ChangesSchema, {
              records: [...this.records].map(([id, r]) =>
                create(RecordSchema, { id, change: r.change, envelope: r.envelope }),
              ),
              docs: [
                ...(this.log.length
                  ? [
                      create(DocHeadSchema, {
                        docId: this.noteId,
                        seq: BigInt(this.log.length),
                        change: this.change,
                      }),
                    ]
                  : []),
                ...[...this.strays].map(([docId, log]) =>
                  create(DocHeadSchema, { docId, seq: BigInt(log.length), change: this.change }),
                ),
              ],
              cursor: this.change,
              more: false,
            }),
          ),
        );
      }
      const docLog = path.match(/^\/api\/v1\/sync\/docs\/([^/]+)$/);
      const log = docLog?.[1] === this.noteId ? this.log : this.strays.get(docLog?.[1] ?? "");
      if (log) {
        const after = BigInt(url.searchParams.get("after") ?? "0");
        return proto(
          toBinary(
            DocLogSchema,
            create(DocLogSchema, {
              updates: log
                .filter((u) => u.seq > after)
                .map((u) => create(DocUpdateSchema, { seq: u.seq, envelope: u.envelope })),
              more: false,
            }),
          ),
        );
      }
      if (path === "/api/v1/sync/push") {
        const request = fromBinary(PushRequestSchema, new Uint8Array(init?.body as ArrayBuffer));
        const docs = request.docs.map((append) => {
          const first = BigInt(this.log.length + 1);
          for (const envelope of append.envelopes) this.append(envelope);
          return { docId: append.docId, firstSeq: first, lastSeq: BigInt(this.log.length) };
        });
        const records = request.records.map((write) => {
          this.change += 1n;
          this.records.set(write.id, { change: this.change, envelope: write.envelope });
          return create(RecordResultSchema, {
            id: write.id,
            outcome: { case: "change", value: this.change },
          });
        });
        return proto(
          toBinary(
            PushResponseSchema,
            create(PushResponseSchema, { docs, records, change: this.change }),
          ),
        );
      }
      return json({ error: { code: "not_found", message: `No route for ${method} ${path}` } }, 404);
    }) as typeof fetch;
  }

  /** The note's Markdown as the log now builds it. */
  markdown(open: (envelope: Uint8Array) => Uint8Array | null): string {
    return this.core.markdown(
      this.log.map((u) => open(u.envelope)).filter((u): u is Uint8Array => !!u),
    );
  }
}

/** The encoded grant for a listed grant, for assertions. */
export function encodedGrant(spaceId: string, grant: GrantWire): Uint8Array {
  return concat(
    uuidBytes(spaceId),
    be32(grant.epoch),
    uuidBytes(grant.userId),
    Uint8Array.of(grant.role),
    uuidBytes(grant.grantedBy),
    fromBase64Url(grant.wrapped),
    fromBase64Url(grant.signature),
  );
}
