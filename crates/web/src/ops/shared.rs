//! Shared spaces in the browser (crypto.md §4–§6, §10, §14 v2, §16, §17, §19): space keys and
//! their grants and chain, record ids every member derives, links and the guests they vouch for,
//! the roster that says who may write, envelopes checked against it, safety codes, and the
//! statements an owner's device signs for each person it adds.
//!
//! A link secret only ever travels as its URL fragment (43 characters of base64url), read again
//! for each call and zeroed with the request.

use std::collections::BTreeSet;

use cilica_crypto::plaintext::unframe;
use cilica_crypto::{
    AccountHistory, AccountPublicKeys, Added, Envelope, Id, LinkSecret, ListedRemoval, Role, Roster, RosterDevice,
    RosterPerson, SafetyCode, SigningPublicKey, SpaceEpoch, SpaceKey, SpaceKeyGrant, SpaceRecordKey, Waiting,
};
use zeroize::Zeroizing;

use super::{account_public_keys, certificate_bytes, device_keys, device_public_keys, id, kind, space_key};
use crate::abi::{Args, BAD_REQUEST, Failure, OpResult};

// ---------- Space keys ---------- //

/// `()` → a new random 32-byte space key, for a new epoch.
pub(super) fn space_key_new() -> OpResult {
    Ok(vec![SpaceKey::generate().to_bytes().to_vec()])
}

/// `(device_secret, device_id, space_key, space_id, epoch, member_account_id, member_sign_pk,
/// member_enc_pk, role)` → `[wrapped, signature]`: the space key sealed to a member's account
/// key and signed by this device (§4).
pub(super) fn grant(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let device_id = id(args)?;
    let key = space_key(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let member = id(args)?;
    let keys = account_public_keys(args)?;
    let role = role(args.u8()?)?;
    let grant = device.grant_space_key(device_id, &key, at, member, &keys, role);
    Ok(vec![grant.wrapped().to_vec(), grant.signature().to_vec()])
}

/// `(new_key, space_id, epoch, previous_key)` → the previous epoch's key sealed under the new one
/// (§5), `epoch` being the new key's.
pub(super) fn chain_previous(args: &mut Args) -> OpResult {
    let key = space_key(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let previous = space_key(args)?;
    Ok(vec![key.chain_previous(at, &previous)])
}

/// `(epoch_zero_key, space_id, collection, local_id)` → a shared space's record id (§14 v2).
pub(super) fn space_record_id(args: &mut Args) -> OpResult {
    let key = space_key(args)?;
    let space = id(args)?;
    let collection = args.str()?.to_string();
    if collection.len() > 255 {
        return Err(BAD_REQUEST);
    }
    let local_id = args.str()?;
    let record_key = SpaceRecordKey::derive(space, &key);
    Ok(vec![record_key.record_id(space, &collection, local_id).as_bytes().to_vec()])
}

// ---------- Links ---------- //

/// `()` → a new link secret as its URL fragment.
pub(super) fn link_new() -> OpResult {
    Ok(vec![LinkSecret::generate().to_fragment().as_bytes().to_vec()])
}

/// `(fragment, space_id)` → the link signing key's public half (§16).
pub(super) fn link_sign_pk(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let space = id(args)?;
    Ok(vec![secret.signing_key(space).public_key().to_bytes().to_vec()])
}

/// `(fragment, space_id, link_id, challenge)` → the signature that proves the link to the server
/// without showing it (§16).
pub(super) fn link_session(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let (space, link) = (id(args)?, id(args)?);
    let challenge = args.bytes()?;
    Ok(vec![secret.signing_key(space).sign_session(link, challenge).to_vec()])
}

/// `(fragment, space_id, epoch, link_id, space_key)` → the space key wrapped by the link (§6).
pub(super) fn link_wrap(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let link = id(args)?;
    let key = space_key(args)?;
    Ok(vec![secret.wrap_space_key(at, link, &key)])
}

/// `(fragment, space_id, epoch, link_id, wrap)` → the space key the link wraps (§6).
pub(super) fn link_open(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let link = id(args)?;
    let key = secret.open_space_key(at, link, args.bytes()?)?;
    Ok(vec![key.to_bytes().to_vec()])
}

/// `(device_secret, device_id, space_id, link_id, role, fragment)` → the link certificate (§16,
/// 145 bytes) this owner's device signs for the link's key with `role` (1 view, 2 edit).
pub(super) fn link_certify(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let device_id = id(args)?;
    let (space, link) = (id(args)?, id(args)?);
    let role = role(args.u8()?).ok().filter(|role| *role != Role::Owner).ok_or(BAD_REQUEST)?;
    let secret = link_secret(args)?;
    let link_key = secret.signing_key(space).public_key();
    Ok(vec![device.certify_link(device_id, space, link, role, &link_key).to_bytes()])
}

/// `(fragment, space_id, link_id, guest_id, guest_sign_pk, created_at_ms)` → the guest
/// certificate (§16, 152 bytes) the link's key signs for someone editing through it.
pub(super) fn link_certify_guest(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let (space, link, guest) = (id(args)?, id(args)?, id(args)?);
    let sign = SigningPublicKey::from_bytes(&args.array()?)?;
    let created_at = args.u64()?;
    Ok(vec![secret.signing_key(space).certify_guest(space, link, guest, &sign, created_at).to_bytes()])
}

/// `(fragment, space_id, epoch, link_id, space_key)` → the link secret sealed for members under
/// the space key (§16).
pub(super) fn link_seal_secret(args: &mut Args) -> OpResult {
    let secret = link_secret(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let link = id(args)?;
    let key = space_key(args)?;
    Ok(vec![secret.seal_for_members(at, link, &key)])
}

/// `(space_key, space_id, epoch, link_id, sealed)` → the link secret as its fragment, opened by a
/// member (§16).
pub(super) fn link_open_secret(args: &mut Args) -> OpResult {
    let key = space_key(args)?;
    let at = SpaceEpoch::new(id(args)?, args.u32()?);
    let link = id(args)?;
    let secret = LinkSecret::open_for_member(at, link, &key, args.bytes()?)?;
    Ok(vec![secret.to_fragment().as_bytes().to_vec()])
}

// ---------- Rosters ---------- //

/// What the server listed about a space, decoded, with the keys this browser trusts.
struct RosterInput {
    space: Id,
    people: Vec<RosterPerson>,
    pins: Vec<(Id, AccountPublicKeys)>,
    grants: Vec<Vec<u8>>,
    links: Vec<(Id, Vec<Vec<u8>>)>,
    guests: Vec<Vec<u8>>,
}

impl RosterInput {
    /// Reads `space_id`, then `pins(u32)` and per pin `account_id, sign_pk, enc_pk` (the account
    /// keys this browser trusts: its own account's, its contacts', the space's owners'), then
    /// `people(u32)` and per person `account_id, sign_pk, enc_pk, generation(u32), rotations(u32),
    /// (statement, previous)…, devices(u32), (device_id, sign_pk, enc_pk, certified_at_ms(u64),
    /// signature(64), generation(u32), removal(u8), [signer_device_id, signed_at_ms(u64),
    /// signature(64)] when 1)…`, the removal being another device's signed statement that it
    /// removed this one (§21); then `grants(u32)` and each encoded grant
    /// (§4); then `links(u32)` and per link `link_id, certificates(u32), certificate…`; then
    /// `guests(u32)` and each guest certificate. A person whose keys don't verify through their
    /// rotations is left out, and so is anything only they could vouch for.
    fn read(args: &mut Args) -> Result<Self, Failure> {
        let space = id(args)?;
        let mut pins = Vec::new();
        for _ in 0..count(args)? {
            pins.push((id(args)?, account_public_keys(args)?));
        }

        // People: their verified keys through rotations, and their devices' certificates
        let mut people = Vec::new();
        for _ in 0..count(args)? {
            let account = id(args)?;
            let published = account_public_keys(args);
            let generation = args.u32()?;
            let mut rotations = Vec::new();
            for _ in 0..count(args)? {
                rotations.push((args.bytes()?.to_vec(), args.bytes()?.to_vec()));
            }
            let mut devices = Vec::new();
            for _ in 0..count(args)? {
                let device = id(args)?;
                let keys = device_public_keys(args);
                let at = args.u64()?;
                let signature = args.array::<64>()?;
                let named = args.u32()?;
                let removal = match args.u8()? {
                    1 => Some(ListedRemoval { signer_device_id: id(args)?, signed_at_ms: args.u64()?, signature: args.array()? }),
                    _ => None,
                };
                if let Ok(keys) = keys {
                    devices.push(RosterDevice { id: device, certificate: certificate_bytes(account, device, &keys, at, &signature), generation: named, removal });
                }
            }
            let Ok(published) = published else { continue };
            let Ok(history) = AccountHistory::verify(account, &rotations, &published, generation) else { continue };
            people.push(RosterPerson { account_id: account, history, devices });
        }

        // Grants, links with their certificates, guests
        let mut grants = Vec::new();
        for _ in 0..count(args)? {
            grants.push(args.bytes()?.to_vec());
        }
        let mut links = Vec::new();
        for _ in 0..count(args)? {
            let link = id(args)?;
            let mut certificates = Vec::new();
            for _ in 0..count(args)? {
                certificates.push(args.bytes()?.to_vec());
            }
            links.push((link, certificates));
        }
        let mut guests = Vec::new();
        for _ in 0..count(args)? {
            guests.push(args.bytes()?.to_vec());
        }
        Ok(Self { space, people, pins, grants, links, guests })
    }

    /// The roster (§17). Fails with `roster` when the server listed an account or a device twice.
    fn build(&self) -> Result<Roster, Failure> {
        Ok(Roster::build(self.space, &self.people, &self.pins, &self.grants, &self.links, &self.guests)?)
    }
}

/// Builds a shared space's roster (§17) from what the server listed ([`RosterInput::read`]) and
/// answers who may do what, so the browser checks every envelope by the same rules as the desktop.
///
/// Reply: `[owners, roles, author…]`. `owners` is `count × (epoch(u32) || account_id(16))`,
/// `roles` is `count × (account_id(16) || epoch(u32) || role(u8))`, and each author is
/// `author_id(16) || sign_pk(32) || guest(u8) || account_or_link_id(16) || writes(u8) ||
/// epochs(u32)…`: for a device, the epochs it may write content at; for a guest, `writes` = 1
/// when its link lets it edit (at any epoch).
pub(super) fn roster(args: &mut Args) -> OpResult {
    let input = RosterInput::read(args)?;
    let roster = input.build()?;

    // Every epoch any grant names, for the per-epoch answers
    let epochs: BTreeSet<u32> = input.grants.iter().filter_map(|bytes| SpaceKeyGrant::from_bytes(bytes).ok()).filter(|grant| grant.space().space_id == input.space).map(|grant| grant.space().epoch).collect();
    let last = epochs.last().copied().unwrap_or(0);

    // Owners and roles, epoch by epoch
    let mut owners = Vec::new();
    let mut roles = Vec::new();
    for epoch in 0..=last {
        if let Some(owner) = roster.owner(epoch) {
            owners.extend_from_slice(&epoch.to_be_bytes());
            owners.extend_from_slice(owner.as_bytes());
        }
        for person in &input.people {
            if let Some(role) = roster.role(person.account_id, epoch) {
                roles.extend_from_slice(person.account_id.as_bytes());
                roles.extend_from_slice(&epoch.to_be_bytes());
                roles.push(role as u8);
            }
        }
    }
    let mut out = vec![owners, roles];

    // Authors: devices of anyone who held a grant, and guests their links vouched for
    let device_ids = input.people.iter().flat_map(|person| person.devices.iter().map(|device| device.id));
    let guest_ids = input.guests.iter().filter_map(|bytes| cilica_crypto::GuestCertificate::from_bytes(bytes).ok()).map(|cert| cert.guest_id());
    let candidates: BTreeSet<Id> = device_ids.chain(guest_ids).collect();
    for author in candidates {
        let Some(entry) = roster.present(author) else { continue };
        let mut value = author.as_bytes().to_vec();
        value.extend_from_slice(&entry.sign.to_bytes());
        match (entry.account_id, entry.link) {
            (Some(account), _) => {
                value.push(0);
                value.extend_from_slice(account.as_bytes());
                value.push(0);
                for epoch in (0..=last).filter(|epoch| roster.writer(author, *epoch).is_some()) {
                    value.extend_from_slice(&epoch.to_be_bytes());
                }
            }
            (None, Some((link, _))) => {
                value.push(1);
                value.extend_from_slice(link.as_bytes());
                value.push(u8::from(roster.writer(author, 0).is_some()));
            }
            (None, None) => continue,
        }
        out.push(value);
    }
    Ok(out)
}

/// The role someone waiting for a space's key may get (§19, `Roster::waiting_role`): the roster
/// as [`RosterInput::read`] reads it, then `epoch(u32)` (the current one), `account_id`,
/// `role(u8)` as listed, `not_before_ms(u64)` (their latest removal or role change this browser
/// knows of), `removed(u8)` (1 when this browser removed them after their latest grant), and
/// `added(u8)`, followed when 1 by `email, signer_device_id, signed_at_ms(u64),
/// signature(64)`. Reply: `[role]`, empty when they get nothing. The caller has checked the server
/// still lists them as a member.
pub(super) fn waiting_role(args: &mut Args) -> OpResult {
    let input = RosterInput::read(args)?;
    let roster = input.build()?;
    let epoch = args.u32()?;
    let account_id = id(args)?;
    let role = role(args.u8()?)?;
    let not_before_ms = args.u64()?;
    let removed = args.u8()? == 1;
    let email;
    let added = if args.u8()? == 1 {
        email = args.str()?.to_string();
        Some(Added { email: &email, device_id: id(args)?, signed_at_ms: args.u64()?, signature: args.array()? })
    } else {
        None
    };
    let granted = roster.waiting_role(input.space, epoch, &Waiting { account_id, role, added, not_before_ms, removed });
    Ok(vec![granted.map(|role| vec![role as u8]).unwrap_or_default()])
}

/// `(key, space_id, epoch, known(u8), [known_epoch(u32), known_key], (link_epoch(u32), link)…)` →
/// every key of the space from epoch 0 to `epoch` (`key`'s), opened down the chain (§5) from the
/// links given. With `known` = 1 the chain must arrive at `known_key`, the one this browser holds
/// for `known_epoch`. Fails with `epoch_chain`.
pub(super) fn chain_back(args: &mut Args) -> OpResult {
    let key = space_key(args)?;
    let (space, epoch) = (id(args)?, args.u32()?);
    let known = match args.u8()? {
        1 => Some((args.u32()?, space_key(args)?)),
        _ => None,
    };
    let mut links = Vec::new();
    while let Ok(at) = args.u32() {
        links.push((at, args.bytes()?.to_vec()));
    }
    let link = |at: u32| links.iter().find(|(epoch, _)| *epoch == at).map(|(_, link)| link.as_slice());
    let keys = key.chain_back(space, epoch, link, known.as_ref().map(|(at, key)| (*at, key)))?;
    Ok(keys.iter().map(|key| key.to_bytes().to_vec()).collect())
}

/// `(envelope, kind, space_id, object_id, author_sign_pk, space_key, framed)` → the content of an
/// envelope whose author the roster vouched for (a member's device or a link's guest): checks the
/// context, then the signature, and only then decrypts (§7); with `framed` = 1 the frame is
/// removed afterwards.
pub(super) fn open_signed(args: &mut Args) -> OpResult {
    let bytes = args.bytes()?.to_vec();
    let envelope = Envelope::parse(&bytes)?;
    let (expected, space, object) = (kind(args.u8()?)?, id(args)?, id(args)?);
    let author = SigningPublicKey::from_bytes(&args.array()?)?;
    let key = space_key(args)?;
    let framed = args.u8()?;
    let plaintext = Zeroizing::new(envelope.open_signed(expected, space, object, &author, &key)?);
    match framed {
        0 => Ok(vec![plaintext.to_vec()]),
        _ => unframe(&plaintext).map(|content| vec![content]).ok_or(Failure("envelope")),
    }
}

/// `(a_id, a_sign, a_enc, b_id, b_sign, b_enc)` → the twelve-group safety code two people
/// compare in person (§10).
pub(super) fn safety_code(args: &mut Args) -> OpResult {
    let a = id(args)?;
    let a_keys = account_public_keys(args)?;
    let b = id(args)?;
    let b_keys = account_public_keys(args)?;
    Ok(vec![SafetyCode::new(a, &a_keys, b, &b_keys).to_string().into_bytes()])
}

// ---------- Member statements ---------- //

/// `(device_secret, device_id, space_id, email, role, signed_at_ms)` → the signature of this
/// owner's device saying it added `email` with `role` (1 viewer, 2 editor) (§19).
pub(super) fn member_sign(args: &mut Args) -> OpResult {
    let device = device_keys(args)?;
    let (device_id, space) = (id(args)?, id(args)?);
    let email = args.str()?.to_string();
    let role = role(args.u8()?)?;
    let statement = device.sign_member(device_id, space, &email, role, args.u64()?)?;
    Ok(vec![statement.signature().to_vec()])
}

// ---------- Arguments ---------- //

/// A link secret from its URL fragment.
fn link_secret(args: &mut Args) -> Result<LinkSecret, Failure> {
    LinkSecret::from_fragment(args.str()?).map_err(Failure::from)
}

/// A role by its byte.
fn role(byte: u8) -> Result<Role, Failure> {
    Role::from_byte(byte).ok_or(BAD_REQUEST)
}

/// A count of what follows, kept small enough that a bad request can't ask for much.
fn count(args: &mut Args) -> Result<u32, Failure> {
    let count = args.u32()?;
    if count > 100_000 {
        return Err(BAD_REQUEST);
    }
    Ok(count)
}
