//! The operations through the same framing the browser uses.

use cilica_crypto::{
    AccountBundle, AccountHistory, AccountKeys, DeviceKeys, Id, LinkSecret, PasswordServer, RecoverySecret, Role, RosterPerson, SpaceEpoch, SpaceKey,
};
use cilica_notedoc::NoteDoc;

use super::call;

/// Frames a request.
fn request(op: &str, args: &[&[u8]]) -> Vec<u8> {
    let mut out = vec![u8::try_from(op.len()).unwrap()];
    out.extend_from_slice(op.as_bytes());
    out.extend_from_slice(&u16::try_from(args.len()).unwrap().to_be_bytes());
    for arg in args {
        out.extend_from_slice(&u32::try_from(arg.len()).unwrap().to_be_bytes());
        out.extend_from_slice(arg);
    }
    out
}

/// Runs `op` and splits the reply: the values, or the error code.
fn run(op: &str, args: &[&[u8]]) -> Result<Vec<Vec<u8>>, String> {
    let reply = call(&request(op, args));
    let mut at = 3;
    let mut values = Vec::new();
    for _ in 0..u16::from_be_bytes([reply[1], reply[2]]) {
        let len = u32::from_be_bytes(reply[at..at + 4].try_into().unwrap()) as usize;
        values.push(reply[at + 4..at + 4 + len].to_vec());
        at += 4 + len;
    }
    assert_eq!(at, reply.len(), "the reply is exactly its values");
    match reply[0] {
        0 => Ok(values),
        _ => Err(String::from_utf8(values.remove(0)).unwrap()),
    }
}

const ACCOUNT: [u8; 16] = [1; 16];
const DEVICE: [u8; 16] = [2; 16];
const SPACE: [u8; 16] = [3; 16];
const NOTE: [u8; 16] = [4; 16];

#[test]
fn a_device_the_account_certified_opens_the_bundle_sealed_to_it() {
    let account = AccountKeys::generate();
    let published = account.public_keys();
    let (pin_sign, pin_enc) = (published.sign.to_bytes(), published.enc.to_bytes());

    // The browser makes its keys
    let keys = run("device_new", &[]).unwrap();
    let (secret, sign_pk, enc_pk) = (&keys[0], &keys[1], &keys[2]);
    assert_eq!(run("public_keys", &[secret]).unwrap(), vec![sign_pk.clone(), enc_pk.clone()]);

    // Another device seals the bundle to it and certifies it; the browser opens what it was sent
    let at = 1_700_000_000_000u64.to_be_bytes();
    let secret_bytes = account.to_bytes();
    let bundle = run("bundle_first", &[&ACCOUNT, secret_bytes.as_slice()]).unwrap().remove(0);
    let gen0 = 0u32.to_be_bytes();
    let sealed = run("seal_account_keys", &[&bundle, &ACCOUNT, &DEVICE, sign_pk, enc_pk, &at]).unwrap();
    let opened = run("open_bundle", &[secret, &ACCOUNT, &DEVICE, &sealed[0], &pin_sign, &pin_enc, &gen0]).unwrap();
    assert_eq!(opened[0], bundle);
    let parts = run("bundle_open", &[&opened[0]]).unwrap();
    assert_eq!(parts[0], gen0.to_vec());
    assert_eq!(parts[1], secret_bytes.to_vec());
    assert!(parts[3].is_empty(), "doesn't know the recovery key");
    run("verify_certificate", &[&ACCOUNT, &DEVICE, sign_pk, enc_pk, &at, &sealed[1], &pin_sign, &pin_enc]).unwrap();

    // Keys that aren't the pinned ones, or another generation, are refused
    let other = AccountKeys::generate().public_keys();
    let refused = run("open_bundle", &[secret, &ACCOUNT, &DEVICE, &sealed[0], &other.sign.to_bytes(), &other.enc.to_bytes(), &gen0]);
    assert_eq!(refused.unwrap_err(), "account_keys");
    let gen1 = 1u32.to_be_bytes();
    assert_eq!(run("open_bundle", &[secret, &ACCOUNT, &DEVICE, &sealed[0], &pin_sign, &pin_enc, &gen1]).unwrap_err(), "account_keys");
}

#[test]
fn the_password_signs_in_and_unlocks() {
    let mut server = PasswordServer::default();
    let registered = server.register("ada@example.com", "correct horse battery staple");

    // Sign in in two halves, the state carried between them
    let started = run("password_login_start", &[b"correct horse battery staple"]).unwrap();
    let (id, response) = server.start_login("ada@example.com", &started[1]).unwrap();
    let finished = run("password_login_finish", &[b"correct horse battery staple", &started[0], &response]).unwrap();
    server.finish_login(&id, &finished[0]).unwrap();
    assert_eq!(finished[1], registered.export_key().to_vec());

    // A wrong password fails on this side
    let started = run("password_login_start", &[b"correct horse battery stapler"]).unwrap();
    let (_, response) = server.start_login("ada@example.com", &started[1]).unwrap();
    assert_eq!(run("password_login_finish", &[b"correct horse battery stapler", &started[0], &response]).unwrap_err(), "password");

    // Turning it on seals the bundle to the password's key; the password opens it
    let account = AccountKeys::generate();
    let published = account.public_keys();
    let (sign, enc) = (published.sign.to_bytes(), published.enc.to_bytes());
    let bundle = run("bundle_first", &[&ACCOUNT, account.to_bytes().as_slice()]).unwrap().remove(0);
    let at = 1_700_000_000_000u64.to_be_bytes();
    let added = run("password_add", &[&bundle, &finished[1], &ACCOUNT, &at]).unwrap();
    let gen0 = 0u32.to_be_bytes();
    let opened = run("password_open", &[&finished[1], &ACCOUNT, &added[0], &added[1], &sign, &enc, &gen0, &gen0, &added[2], &sign, &enc]).unwrap();
    assert_eq!(opened, vec![bundle.clone(), vec![1]]);

    // Not without the password's endorsement of the keys
    let refused = run("password_open", &[&finished[1], &ACCOUNT, &added[0], &added[1], &sign, &enc, &gen0]);
    assert_eq!(refused.unwrap_err(), "password_endorsement");
    let other = AccountKeys::generate().public_keys();
    let refused = run("password_open", &[&finished[1], &ACCOUNT, &added[0], &added[1], &sign, &enc, &gen0, &gen0, &added[2], &other.sign.to_bytes(), &other.enc.to_bytes()]);
    assert_eq!(refused.unwrap_err(), "password_endorsement");

    // Another password's key, or keys that aren't the pinned ones, are refused
    assert_eq!(run("password_open", &[&[7; 64], &ACCOUNT, &added[0], &added[1], &sign, &enc, &gen0]).unwrap_err(), "account_keys");
    let refused = run("password_open", &[&finished[1], &ACCOUNT, &added[0], &added[1], &other.sign.to_bytes(), &other.enc.to_bytes(), &gen0]);
    assert_eq!(refused.unwrap_err(), "certificate");
}

#[test]
fn the_recovery_key_unlocks_and_a_typo_is_caught_first() {
    let account = AccountKeys::generate();
    let recovery = RecoverySecret::generate();
    let wrap = account.wrap_for_recovery(Id::from_bytes(ACCOUNT), &recovery);
    let published = account.public_keys();
    let (sign, enc) = (published.sign.to_bytes(), published.enc.to_bytes());
    let code = recovery.to_code();

    let gen0 = 0u32.to_be_bytes();
    let opened = run("recovery_open", &[code.as_bytes(), &ACCOUNT, &wrap, &sign, &enc, &gen0]).unwrap();
    let parts = run("bundle_open", &[&opened[0]]).unwrap();
    assert_eq!(parts[1], account.to_bytes().to_vec());
    assert_eq!(parts[3], recovery.public_key(Id::from_bytes(ACCOUNT)).to_bytes().to_vec(), "learns the recovery key");
    let typo = code.replacen(&code[..1], if code.starts_with('0') { "1" } else { "0" }, 1);
    assert_eq!(run("recovery_open", &[typo.as_bytes(), &ACCOUNT, &wrap, &sign, &enc, &gen0]).unwrap_err(), "recovery_typo");
    let other = RecoverySecret::generate().to_code();
    assert_eq!(run("recovery_open", &[other.as_bytes(), &ACCOUNT, &wrap, &sign, &enc, &gen0]).unwrap_err(), "account_keys");
}

#[test]
fn grants_and_the_epoch_chain_open_for_the_member() {
    let account = AccountKeys::generate();
    let granter = DeviceKeys::generate();
    let (first, second) = (SpaceKey::generate(), SpaceKey::generate());
    let at = SpaceEpoch::new(Id::from_bytes(SPACE), 1);
    let grant = granter.grant_space_key(Id::from_bytes(DEVICE), &second, at, Id::from_bytes(ACCOUNT), &account.public_keys(), Role::Owner);
    let link = second.chain_previous(at, &first);
    let public = granter.public_keys();
    let epoch = 1u32.to_be_bytes();

    let opened = run("open_grant", &[account.to_bytes().as_slice(), &ACCOUNT, &grant.to_bytes(), &public.sign.to_bytes(), &public.enc.to_bytes(), &SPACE, &epoch]).unwrap();
    assert_eq!(opened[0], second.to_bytes().to_vec());
    assert_eq!(opened[1], vec![Role::Owner as u8]);
    let previous = run("open_chain", &[&opened[0], &SPACE, &epoch, &link]).unwrap();
    assert_eq!(previous[0], first.to_bytes().to_vec());

    // Asked for another epoch, the grant doesn't open
    let wrong = run("open_grant", &[account.to_bytes().as_slice(), &ACCOUNT, &grant.to_bytes(), &public.sign.to_bytes(), &public.enc.to_bytes(), &SPACE, &0u32.to_be_bytes()]);
    assert_eq!(wrong.unwrap_err(), "space_key_grant");
}

#[test]
fn envelopes_round_trip_framed_and_refuse_tampering() {
    let device = run("device_new", &[]).unwrap();
    let key = SpaceKey::generate();
    let key = key.to_bytes();
    let epoch = 7u32.to_be_bytes();
    let content = "the same words again and again ".repeat(40).into_bytes();
    let sealed = run("seal", &[&device[0], &[3], &SPACE, &epoch, &NOTE, &DEVICE, key.as_slice(), &content, &[1]]).unwrap().remove(0);

    // The header routes it; opening checks everything and unframes
    let header = run("header", &[&sealed]).unwrap();
    assert_eq!(header, vec![vec![3], SPACE.to_vec(), epoch.to_vec(), NOTE.to_vec(), DEVICE.to_vec()]);
    let opened = run("open", &[&sealed, &[3], &SPACE, &NOTE, &device[1], &device[2], key.as_slice(), &[1]]).unwrap();
    assert_eq!(opened[0], content);

    // Another kind, another object, a flipped byte or another author: all refused the same way
    let other = run("device_new", &[]).unwrap();
    let mut flipped = sealed.clone();
    flipped[60] ^= 1;
    for (envelope, kind, object, author) in [(&sealed, 1u8, NOTE, &device), (&sealed, 3, SPACE, &device), (&flipped, 3, NOTE, &device), (&sealed, 3, NOTE, &other)] {
        let refused = run("open", &[envelope, &[kind], &SPACE, &object, &author[1], &author[2], key.as_slice(), &[1]]);
        assert_eq!(refused.unwrap_err(), "envelope");
    }
}

#[test]
fn record_ids_match_the_crypto_crate() {
    let account = AccountKeys::generate();
    let id = run("record_id", &[account.to_bytes().as_slice(), &ACCOUNT, b"note", b"019a"]).unwrap();
    assert_eq!(id[0], account.record_id(Id::from_bytes(ACCOUNT), "note", "019a").as_bytes().to_vec());
}

#[test]
fn markdown_comes_from_the_document() {
    let doc = NoteDoc::from_markdown("# Plan\n\nShip the **web editor**.");
    let markdown = run("markdown", &[&doc.encode_state_v2()]).unwrap();
    assert_eq!(String::from_utf8(markdown[0].clone()).unwrap(), doc.to_markdown().unwrap());
    assert_eq!(run("markdown", &[b"not an update"]).unwrap_err(), "document");

    // An edit as Markdown comes back as updates that merge into the document
    let edit = run("apply_markdown", &[&doc.encode_state_v2(), b"# Plan\n\nShip the **web editor** today.", &7u32.to_be_bytes()]).unwrap();
    assert!(!edit.is_empty());
    let mut all = vec![doc.encode_state_v2()];
    all.extend(edit);
    let refs: Vec<&[u8]> = all.iter().map(Vec::as_slice).collect();
    let merged = run("markdown", &refs).unwrap();
    assert_eq!(String::from_utf8(merged[0].clone()).unwrap(), "# Plan\n\nShip the **web editor** today.");
    let none = run("apply_markdown", &[&doc.encode_state_v2(), doc.to_markdown().unwrap().as_bytes(), &7u32.to_be_bytes()]).unwrap();
    assert!(none.is_empty(), "nothing to change");
}

#[test]
fn a_device_signs_a_removal_only_its_key_verifies() {
    let device = run("device_new", &[]).unwrap();
    let (secret, sign) = (&device[0], &device[1]);
    let removed = [9u8; 16];
    let at = 1_700_000_000_000u64.to_be_bytes();
    let signature = &run("removal_sign", &[secret, &DEVICE, &ACCOUNT, &removed, &at]).unwrap()[0];
    run("removal_verify", &[&ACCOUNT, &removed, &DEVICE, &at, signature, sign]).unwrap();
    assert_eq!(run("removal_verify", &[&ACCOUNT, &DEVICE, &DEVICE, &at, signature, sign]).unwrap_err(), "device_removal");
    let other = &run("device_new", &[]).unwrap()[1];
    assert_eq!(run("removal_verify", &[&ACCOUNT, &removed, &DEVICE, &at, signature, other]).unwrap_err(), "device_removal");
}

#[test]
fn bad_requests_are_refused_without_panicking() {
    assert_eq!(run("open", &[b"short"]).unwrap_err(), "malformed");
    assert_eq!(run("password_open", &[&ACCOUNT]).unwrap_err(), "bad_request");
    assert_eq!(run("nothing", &[]).unwrap_err(), "unknown_op");
    let reply = call(&[200, 1, 2]);
    assert_eq!(reply[0], 1, "a truncated request is an error, not a crash");
}

#[test]
fn a_first_device_sets_up_keys_that_open_everywhere() {
    let at = 1_700_000_000_000u64.to_be_bytes();
    let made = run("set_up", &[&ACCOUNT, &DEVICE, &at, &SPACE]).unwrap();
    let [bundle, sign, enc, device, device_sign, device_enc, certificate, code, wrap, space_key, wrapped, signature] = made.as_slice() else { panic!("twelve values") };
    let gen0 = 0u32.to_be_bytes();
    let account = &run("bundle_open", &[bundle]).unwrap()[1];

    // The certificate verifies under the published keys, and the recovery key opens the v2 wrap
    run("verify_certificate", &[&ACCOUNT, &DEVICE, device_sign, device_enc, &at, certificate, sign, enc]).unwrap();
    assert_ne!(wrap.len(), 104, "a v2 wrap");
    assert_eq!(&run("recovery_open", &[code, &ACCOUNT, wrap, sign, enc, &gen0]).unwrap()[0], bundle);
    assert_eq!(run("public_keys", &[device]).unwrap(), vec![device_sign.clone(), device_enc.clone()]);

    // The grant opens as the account's owner key for epoch 0
    let grant = [SPACE.as_slice(), &0u32.to_be_bytes(), &ACCOUNT, &[Role::Owner as u8], &DEVICE, wrapped, signature].concat();
    let opened = run("open_grant", &[account, &ACCOUNT, &grant, device_sign, device_enc, &SPACE, &0u32.to_be_bytes()]).unwrap();
    assert_eq!(&opened[0], space_key);
    assert_eq!(opened[1], vec![Role::Owner as u8]);

    // A new recovery key replaces the old one
    let renewed = run("new_recovery", &[bundle, &ACCOUNT]).unwrap();
    assert_ne!(&renewed[0], code);
    assert_eq!(&run("recovery_open", &[&renewed[0], &ACCOUNT, &renewed[1], sign, enc, &gen0]).unwrap()[0], &renewed[2]);
}

#[test]
fn rotations_are_followed_and_handoffs_open_for_the_generation_reached() {
    let account = Id::from_bytes(ACCOUNT);
    let first = AccountBundle::first(account, AccountKeys::generate(), None);
    let (second, statement) = first.rotate(account);
    let (old, new) = (first.keys.public_keys(), second.keys.public_keys());
    let one = 1u32.to_be_bytes();

    // From the pin, through the statement, to the new keys
    let followed = run("follow_rotations", &[&ACCOUNT, &old.sign.to_bytes(), &old.enc.to_bytes(), &0u32.to_be_bytes(), &statement.to_bytes()]).unwrap();
    assert_eq!(followed, vec![new.sign.to_bytes().to_vec(), new.enc.to_bytes().to_vec(), one.to_vec()]);
    let stranger = AccountKeys::generate().public_keys();
    let refused = run("follow_rotations", &[&ACCOUNT, &stranger.sign.to_bytes(), &stranger.enc.to_bytes(), &0u32.to_be_bytes(), &statement.to_bytes()]);
    assert_eq!(refused.unwrap_err(), "account_rotation");

    // Every generation's keys, for certificates that name them
    let previous = [old.sign.to_bytes(), old.enc.to_bytes()].concat();
    let history = run("account_history", &[&ACCOUNT, &new.sign.to_bytes(), &new.enc.to_bytes(), &one, &statement.to_bytes(), &previous]).unwrap();
    assert_eq!(history, vec![previous.clone(), [new.sign.to_bytes(), new.enc.to_bytes()].concat()]);

    // The handoff opens as generation 1 only, and record ids carry on
    let device = DeviceKeys::generate();
    let cert = second.keys.certify_device(account, Id::from_bytes(DEVICE), &device.public_keys(), 5);
    let sealed = second.seal_to_device(&cert).unwrap();
    let opened = run("open_bundle", &[device.to_bytes().as_slice(), &ACCOUNT, &DEVICE, &sealed, &new.sign.to_bytes(), &new.enc.to_bytes(), &one]).unwrap();
    assert_eq!(opened[0], second.to_bytes().to_vec());
    let zero = 0u32.to_be_bytes();
    assert!(run("open_bundle", &[device.to_bytes().as_slice(), &ACCOUNT, &DEVICE, &sealed, &new.sign.to_bytes(), &new.enc.to_bytes(), &zero]).is_err());
    let record_key = run("bundle_open", &[&opened[0]]).unwrap().remove(2);
    let id = run("record_id_key", &[&record_key, b"note", b"019a"]).unwrap();
    assert_eq!(id[0], first.keys.record_id(account, "note", "019a").as_bytes().to_vec());
}

/// Encodes one person for the `roster` operation, with one device certified at generation 0.
fn roster_person(account: [u8; 16], keys: &AccountKeys, device: [u8; 16], device_keys: &DeviceKeys) -> Vec<Vec<u8>> {
    let cert = keys.certify_device(Id::from_bytes(account), Id::from_bytes(device), &device_keys.public_keys(), 9);
    let (public, own) = (keys.public_keys(), device_keys.public_keys());
    vec![
        account.to_vec(),
        public.sign.to_bytes().to_vec(),
        public.enc.to_bytes().to_vec(),
        0u32.to_be_bytes().to_vec(),
        0u32.to_be_bytes().to_vec(),
        1u32.to_be_bytes().to_vec(),
        device.to_vec(),
        own.sign.to_bytes().to_vec(),
        own.enc.to_bytes().to_vec(),
        9u64.to_be_bytes().to_vec(),
        cert.signature().to_vec(),
        0u32.to_be_bytes().to_vec(),
        vec![0],
    ]
}

#[test]
fn the_roster_says_who_may_write_and_links_open_for_guests() {
    let space = Id::from_bytes(SPACE);
    let (owner, owner_device) = (AccountKeys::generate(), DeviceKeys::generate());
    let (viewer, viewer_device) = (AccountKeys::generate(), DeviceKeys::generate());
    let (owner_id, viewer_id, viewer_dev) = ([5u8; 16], [6u8; 16], [7u8; 16]);
    let key = SpaceKey::generate();
    let at = SpaceEpoch::new(space, 0);
    let grants = [
        owner_device.grant_space_key(Id::from_bytes(DEVICE), &key, at, Id::from_bytes(owner_id), &owner.public_keys(), Role::Owner).to_bytes(),
        owner_device.grant_space_key(Id::from_bytes(DEVICE), &key, at, Id::from_bytes(viewer_id), &viewer.public_keys(), Role::Viewer).to_bytes(),
    ];

    // A link the owner's device certified, and a guest it vouched for
    let fragment = run("link_new", &[]).unwrap().remove(0);
    let link = [8u8; 16];
    let cert = run("link_certify", &[owner_device.to_bytes().as_slice(), &DEVICE, &SPACE, &link, &[2], &fragment]).unwrap().remove(0);
    let guest = DeviceKeys::generate();
    let guest_id = [9u8; 16];
    let guest_cert = run("link_certify_guest", &[&fragment, &SPACE, &link, &guest_id, &guest.public_keys().sign.to_bytes(), &1u64.to_be_bytes()]).unwrap().remove(0);

    // The roster: two people, two grants, one link, one guest
    let mut args: Vec<Vec<u8>> = vec![SPACE.to_vec(), 0u32.to_be_bytes().to_vec(), 2u32.to_be_bytes().to_vec()];
    args.extend(roster_person(owner_id, &owner, DEVICE, &owner_device));
    args.extend(roster_person(viewer_id, &viewer, viewer_dev, &viewer_device));
    args.push(2u32.to_be_bytes().to_vec());
    args.extend(grants.iter().cloned());
    args.extend([1u32.to_be_bytes().to_vec(), link.to_vec(), 1u32.to_be_bytes().to_vec(), cert, 1u32.to_be_bytes().to_vec(), guest_cert]);
    let refs: Vec<&[u8]> = args.iter().map(Vec::as_slice).collect();
    let reply = run("roster", &refs).unwrap();
    assert_eq!(reply[0], [0u32.to_be_bytes().as_slice(), &owner_id].concat(), "the owner at epoch 0");
    assert_eq!(reply.len(), 2 + 3, "two devices and a guest");
    let author = |who: [u8; 16]| reply[2..].iter().find(|value| value[..16] == who).cloned().unwrap();
    assert_eq!(author(DEVICE)[16..48], owner_device.public_keys().sign.to_bytes());
    assert_eq!(author(DEVICE)[66..], 0u32.to_be_bytes(), "the owner writes at epoch 0");
    assert_eq!(author(viewer_dev).len(), 66, "a viewer writes nothing");
    assert_eq!(author(guest_id)[48], 1);
    assert_eq!(author(guest_id)[65], 1, "an editing link's guest writes");

    // Without the owner's device, nobody vouches for anything
    let history = AccountHistory::verify(Id::from_bytes(owner_id), &[], &owner.public_keys(), 0).unwrap();
    let person = RosterPerson { account_id: Id::from_bytes(owner_id), history, devices: vec![] };
    assert!(cilica_crypto::Roster::build(space, &[person], &[], &grants, &[], &[]).unwrap().owner(0).is_none());

    // A guest's envelope opens under its roster key; the link opens the key it wraps
    let envelope = run("seal", &[guest.to_bytes().as_slice(), &[1], &SPACE, &0u32.to_be_bytes(), &NOTE, &guest_id, key.to_bytes().as_slice(), b"hello", &[1]]).unwrap().remove(0);
    let opened = run("open_signed", &[&envelope, &[1], &SPACE, &NOTE, &author(guest_id)[16..48], key.to_bytes().as_slice(), &[1]]).unwrap();
    assert_eq!(opened[0], b"hello");
    let wrap = run("link_wrap", &[&fragment, &SPACE, &0u32.to_be_bytes(), &link, key.to_bytes().as_slice()]).unwrap().remove(0);
    assert_eq!(run("link_open", &[&fragment, &SPACE, &0u32.to_be_bytes(), &link, &wrap]).unwrap()[0], key.to_bytes().to_vec());
    let sealed = run("link_seal_secret", &[&fragment, &SPACE, &0u32.to_be_bytes(), &link, key.to_bytes().as_slice()]).unwrap().remove(0);
    assert_eq!(run("link_open_secret", &[key.to_bytes().as_slice(), &SPACE, &0u32.to_be_bytes(), &link, &sealed]).unwrap()[0], fragment);
    assert_eq!(run("link_sign_pk", &[b"too short", &SPACE]).unwrap_err(), "link_secret");
    let _ = LinkSecret::from_fragment(std::str::from_utf8(&fragment).unwrap()).unwrap();
}

/// A roster request for `people` (each `roster_person`) and `grants`, with `pins`.
fn roster_args(pins: &[([u8; 16], &AccountKeys)], people: Vec<Vec<Vec<u8>>>, grants: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut args: Vec<Vec<u8>> = vec![SPACE.to_vec(), u32::try_from(pins.len()).unwrap().to_be_bytes().to_vec()];
    for (account, keys) in pins {
        args.extend([account.to_vec(), keys.public_keys().sign.to_bytes().to_vec(), keys.public_keys().enc.to_bytes().to_vec()]);
    }
    args.push(u32::try_from(people.len()).unwrap().to_be_bytes().to_vec());
    args.extend(people.into_iter().flatten());
    args.push(u32::try_from(grants.len()).unwrap().to_be_bytes().to_vec());
    args.extend(grants.iter().cloned());
    args.extend([0u32.to_be_bytes().to_vec(), 0u32.to_be_bytes().to_vec()]);
    args
}

#[test]
fn the_roster_refuses_an_owner_listed_twice_or_with_keys_not_pinned() {
    let space = Id::from_bytes(SPACE);
    let (owner, owner_device) = (AccountKeys::generate(), DeviceKeys::generate());
    let (fake, fake_device) = (AccountKeys::generate(), DeviceKeys::generate());
    let owner_id = [5u8; 16];
    let at = SpaceEpoch::new(space, 0);
    let owned = |device: &DeviceKeys, id: [u8; 16], keys: &AccountKeys| device.grant_space_key(Id::from_bytes(id), &SpaceKey::generate(), at, Id::from_bytes(owner_id), &keys.public_keys(), Role::Owner).to_bytes();
    let grants = [owned(&owner_device, DEVICE, &owner)];
    let run_with = |args: Vec<Vec<u8>>| run("roster", &args.iter().map(Vec::as_slice).collect::<Vec<_>>());

    // The owner a second time, with keys and a device of the server's own
    let twice = roster_args(&[], vec![roster_person(owner_id, &owner, DEVICE, &owner_device), roster_person(owner_id, &fake, [6; 16], &fake_device)], &grants);
    assert_eq!(run_with(twice).unwrap_err(), "roster");

    // Once, with the server's keys: nobody owns it where the real keys are pinned
    let forged = [owned(&fake_device, [6; 16], &fake)];
    let swapped = || vec![roster_person(owner_id, &fake, [6; 16], &fake_device)];
    assert_eq!(run_with(roster_args(&[], swapped(), &forged)).unwrap()[0], [0u32.to_be_bytes().as_slice(), &owner_id].concat(), "first sight");
    assert!(run_with(roster_args(&[(owner_id, &owner)], swapped(), &forged)).unwrap()[0].is_empty());
}

#[test]
fn a_current_owner_device_adds_someone_waiting_only_since_they_were_last_removed() {
    let space = Id::from_bytes(SPACE);
    let (owner, owner_device) = (AccountKeys::generate(), DeviceKeys::generate());
    let (owner_id, sam_id) = ([5u8; 16], [6u8; 16]);
    let grants = [owner_device.grant_space_key(Id::from_bytes(DEVICE), &SpaceKey::generate(), SpaceEpoch::new(space, 0), Id::from_bytes(owner_id), &owner.public_keys(), Role::Owner).to_bytes()];
    let statement = owner_device.sign_member(Id::from_bytes(DEVICE), space, "sam@example.com", Role::Editor, 50).unwrap();
    let ask_with = |not_before: u64, signer: [u8; 16], removal: Option<Vec<Vec<u8>>>| {
        let mut person = roster_person(owner_id, &owner, DEVICE, &owner_device);
        if let Some(removal) = removal {
            person.pop();
            person.extend(removal);
        }
        let mut args = roster_args(&[], vec![person], &grants);
        args.extend([0u32.to_be_bytes().to_vec(), sam_id.to_vec(), vec![2], not_before.to_be_bytes().to_vec(), vec![0], vec![1], b"sam@example.com".to_vec(), signer.to_vec(), 50u64.to_be_bytes().to_vec(), statement.signature().to_vec()]);
        run("waiting_role", &args.iter().map(Vec::as_slice).collect::<Vec<_>>()).unwrap().remove(0)
    };
    let ask = |not_before: u64, signer: [u8; 16]| ask_with(not_before, signer, None);
    assert_eq!(ask(0, DEVICE), vec![2]);
    assert_eq!(ask(51, DEVICE), Vec::<u8>::new(), "signed before Sam was last removed");
    assert_eq!(ask(0, [6; 16]), Vec::<u8>::new(), "by a device the roster doesn't list");

    // A device of the account signed its removal; one only the server claims counts for nothing
    let removal = |signature: [u8; 64]| Some(vec![vec![1], DEVICE.to_vec(), 70u64.to_be_bytes().to_vec(), signature.to_vec()]);
    let signed = owner_device.sign_removal(Id::from_bytes(DEVICE), Id::from_bytes(owner_id), Id::from_bytes(DEVICE), 70).signature();
    assert_eq!(ask_with(0, DEVICE, removal(signed)), Vec::<u8>::new());
    assert_eq!(ask_with(0, DEVICE, removal([7; 64])), vec![2]);
}

#[test]
fn a_new_key_opens_every_earlier_one_only_through_the_key_held() {
    let at = |epoch: u32| SpaceEpoch::new(Id::from_bytes(SPACE), epoch);
    let (zero, one, two) = (SpaceKey::generate(), SpaceKey::generate(), SpaceKey::generate());
    let (link1, link2) = (one.chain_previous(at(1), &zero), two.chain_previous(at(2), &one));
    let (e1, e2) = (1u32.to_be_bytes(), 2u32.to_be_bytes());
    let keys = run("chain_back", &[two.to_bytes().as_slice(), &SPACE, &e2, &[1], &e1, one.to_bytes().as_slice(), &e1, &link1, &e2, &link2]).unwrap();
    assert_eq!(keys, vec![zero.to_bytes().to_vec(), one.to_bytes().to_vec(), two.to_bytes().to_vec()]);
    let other = SpaceKey::generate();
    assert_eq!(run("chain_back", &[two.to_bytes().as_slice(), &SPACE, &e2, &[1], &e1, other.to_bytes().as_slice(), &e1, &link1, &e2, &link2]).unwrap_err(), "epoch_chain");
    assert_eq!(run("chain_back", &[two.to_bytes().as_slice(), &SPACE, &e2, &[0], &e2, &link2]).unwrap_err(), "epoch_chain");
}
