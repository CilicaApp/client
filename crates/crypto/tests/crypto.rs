//! Round trips, tamper detection, wrong-context rejection and misuse checks for every
//! construction, through the public API only.

use cilica_crypto::{
    AccountBundle, PasskeyCertificate, PasskeySecret, RelayKey, RelayPurpose, passkey_prf_salt,
    AccountKeys, AccountPublicKeys, BlobKey, BlobOpener, BlobSealer, CHUNK_SIZE, DeviceCertificate,
    DeviceKeys, EncryptionPublicKey, Envelope, EnvelopeHeader, Error, Id, Kind, LinkSecret,
    RecoverySecret, Role, RunnerIdentity, RunnerKeys, SafetyCode, SigningPublicKey, SpaceEpoch, SpaceKey,
    SpaceKeyGrant, TaskKey,
};

// ---------- Helpers ---------- //

/// A fixed identifier filled with `byte`.
fn id(byte: u8) -> Id {
    Id::from_bytes([byte; 16])
}

/// Every copy of `bytes` with exactly one bit flipped.
fn bit_flips(bytes: &[u8]) -> impl Iterator<Item = Vec<u8>> + '_ {
    (0..bytes.len() * 8).map(move |bit| {
        let mut flipped = bytes.to_vec();
        flipped[bit / 8] ^= 1 << (bit % 8);
        flipped
    })
}

/// An account with a device it has certified.
struct Fixture {
    account_id: Id,
    account: AccountKeys,
    device_id: Id,
    device: DeviceKeys,
    cert: DeviceCertificate,
}

impl Fixture {
    /// A fresh account `account_byte` with device `device_byte`.
    fn new(account_byte: u8, device_byte: u8) -> Self {
        let account = AccountKeys::generate();
        let device = DeviceKeys::generate();
        let cert =
            account.certify_device(id(account_byte), id(device_byte), &device.public_keys(), 42);
        Self {
            account_id: id(account_byte),
            account,
            device_id: id(device_byte),
            device,
            cert,
        }
    }
}

// ---------- Public keys ---------- //

/// Signing keys reject invalid and weak points.
#[test]
fn signing_keys_reject_invalid_and_weak_points() {
    // The identity point is a small-order (weak) key
    let mut identity = [0u8; 32];
    identity[0] = 1;
    assert_eq!(
        SigningPublicKey::from_bytes(&identity),
        Err(Error::InvalidPublicKey)
    );

    // A y coordinate with no point on the curve
    let mut off_curve = [0u8; 32];
    off_curve[0] = 2;
    assert_eq!(
        SigningPublicKey::from_bytes(&off_curve),
        Err(Error::InvalidPublicKey)
    );
}

/// Encryption keys reject low order points.
#[test]
fn encryption_keys_reject_low_order_points() {
    let low_order: [[u8; 32]; 3] = [
        [0; 32],
        {
            let mut one = [0u8; 32];
            one[0] = 1;
            one
        },
        // A point of order 8
        [
            0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f,
            0xc4, 0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16,
            0x5f, 0x49, 0xb8, 0x00,
        ],
    ];
    for point in low_order {
        assert_eq!(
            EncryptionPublicKey::from_bytes(&point),
            Err(Error::InvalidPublicKey)
        );
    }
    let real = AccountKeys::generate().public_keys().enc.to_bytes();
    assert!(EncryptionPublicKey::from_bytes(&real).is_ok());
}

/// Key pairs round trip through bytes.
#[test]
fn key_pairs_round_trip_through_bytes() {
    let account = AccountKeys::generate();
    let restored = AccountKeys::from_bytes(&account.to_bytes());
    assert_eq!(restored.public_keys(), account.public_keys());

    let device = DeviceKeys::generate();
    let restored = DeviceKeys::from_bytes(&device.to_bytes());
    assert_eq!(restored.public_keys(), device.public_keys());
}

/// Secrets never print their bytes.
#[test]
fn secrets_never_print_their_bytes() {
    let space_key = SpaceKey::generate();
    let printed = format!(
        "{:?} {:?} {:?} {:?} {:?} {:?} {:?}",
        AccountKeys::generate(),
        DeviceKeys::generate(),
        space_key,
        BlobKey::generate(),
        RecoverySecret::generate(),
        LinkSecret::generate(),
        RunnerKeys::generate(),
    );
    let key_hex: String = space_key
        .to_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(!printed.contains(&key_hex));
    assert!(printed.contains("SpaceKey(..)"));
}

// ---------- §1 Device certificates ---------- //

/// Certificate round trips.
#[test]
fn certificate_round_trips() {
    let f = Fixture::new(1, 2);
    let cert =
        DeviceCertificate::verify(&f.cert.to_bytes(), f.account_id, &f.account.public_keys())
            .unwrap();
    assert_eq!(cert, f.cert);
    assert_eq!(cert.device_id(), f.device_id);
    assert_eq!(cert.keys(), &f.device.public_keys());
    assert_eq!(cert.created_at_ms(), 42);
}

/// Certificate rejects other accounts and tampering.
#[test]
fn certificate_rejects_other_accounts_and_tampering() {
    let f = Fixture::new(1, 2);
    let bytes = f.cert.to_bytes();
    let pinned = f.account.public_keys();

    // Another account id, or another account's key
    assert_eq!(
        DeviceCertificate::verify(&bytes, id(9), &pinned),
        Err(Error::Certificate)
    );
    let other = AccountKeys::generate().public_keys();
    assert_eq!(
        DeviceCertificate::verify(&bytes, f.account_id, &other),
        Err(Error::Certificate)
    );

    // Every flipped bit, and the wrong length
    for flipped in bit_flips(&bytes) {
        assert!(DeviceCertificate::verify(&flipped, f.account_id, &pinned).is_err());
    }
    assert_eq!(
        DeviceCertificate::verify(&bytes[1..], f.account_id, &pinned),
        Err(Error::Malformed)
    );
}

// ---------- §2 Account keys to a device ---------- //

/// Account keys reach a certified device.
#[test]
fn account_keys_reach_a_certified_device() {
    let f = Fixture::new(1, 2);
    let sealed = f.account.seal_to_device(&f.cert).unwrap();
    let opened = f
        .device
        .open_account_keys(f.account_id, f.device_id, &sealed, &f.account.public_keys())
        .unwrap();
    assert_eq!(*opened.to_bytes(), *f.account.to_bytes());
}

/// Account keys are only sealed to this accounts devices.
#[test]
fn account_keys_are_only_sealed_to_this_accounts_devices() {
    let f = Fixture::new(1, 2);
    let stranger = Fixture::new(3, 4);
    assert_eq!(
        f.account.seal_to_device(&stranger.cert),
        Err(Error::Certificate)
    );
}

/// Account keys reject wrong context and tampering.
#[test]
fn account_keys_reject_wrong_context_and_tampering() {
    let f = Fixture::new(1, 2);
    let sealed = f.account.seal_to_device(&f.cert).unwrap();
    let expected = f.account.public_keys();

    // Another device id, account id, or account's published keys
    let open = |account_id, device_id, sealed: &[u8], expected: &AccountPublicKeys| {
        f.device
            .open_account_keys(account_id, device_id, sealed, expected)
    };
    assert_eq!(
        open(f.account_id, id(9), &sealed, &expected).unwrap_err(),
        Error::AccountKeys
    );
    assert_eq!(
        open(id(9), f.device_id, &sealed, &expected).unwrap_err(),
        Error::AccountKeys
    );
    let impostor = AccountKeys::generate().public_keys();
    assert_eq!(
        open(f.account_id, f.device_id, &sealed, &impostor).unwrap_err(),
        Error::AccountKeys
    );

    // Another device can't open it
    let other = DeviceKeys::generate();
    assert!(
        other
            .open_account_keys(f.account_id, f.device_id, &sealed, &expected)
            .is_err()
    );

    // Every flipped bit
    for flipped in bit_flips(&sealed) {
        assert!(open(f.account_id, f.device_id, &flipped, &expected).is_err());
    }
}

// ---------- §3 Recovery ---------- //

/// A fixed recovery key, so the typo checks are deterministic.
const CODE: &str = "Q3H1-P149-Z75S-5V9D-CT77-8AZY-JQSK-3AGA-6N5Y-88VE-S37A-6FZR-S2M0-NB01";

/// Recovery code round trips and forgives formatting.
#[test]
fn recovery_code_round_trips_and_forgives_formatting() {
    let secret = RecoverySecret::generate();
    let code = secret.to_code();
    assert_eq!(code.len(), 14 * 4 + 13);
    let again = RecoverySecret::from_code(&code).unwrap();
    assert_eq!(*again.to_code(), *code);

    // Case, spacing and confusable letters don't matter
    let sloppy = CODE
        .to_lowercase()
        .replace('-', " ")
        .replace('1', "l")
        .replace('0', "o");
    assert_eq!(*RecoverySecret::from_code(&sloppy).unwrap().to_code(), CODE);
}

/// Recovery code catches typos.
#[test]
fn recovery_code_catches_typos() {
    let symbols: Vec<char> = CODE.chars().filter(|c| *c != '-').collect();
    let alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

    // Every single-symbol substitution
    for position in 0..symbols.len() {
        for replacement in alphabet.chars().filter(|c| *c != symbols[position]) {
            let mut typo = symbols.clone();
            typo[position] = replacement;
            let typo: String = typo.into_iter().collect();
            assert_eq!(
                RecoverySecret::from_code(&typo).err(),
                Some(Error::InvalidRecoveryKey)
            );
        }
    }

    // Every adjacent transposition of different symbols
    for position in 0..symbols.len() - 1 {
        if symbols[position] != symbols[position + 1] {
            let mut typo = symbols.clone();
            typo.swap(position, position + 1);
            let typo: String = typo.into_iter().collect();
            assert_eq!(
                RecoverySecret::from_code(&typo).err(),
                Some(Error::InvalidRecoveryKey)
            );
        }
    }

    // A missing or extra symbol, or one outside the alphabet
    assert!(RecoverySecret::from_code(&CODE[1..]).is_err());
    assert!(RecoverySecret::from_code(&format!("{CODE}0")).is_err());
    assert!(RecoverySecret::from_code(&CODE.replacen('Q', "U", 1)).is_err());
    assert!(RecoverySecret::from_code(&CODE.replacen('Q', "é", 1)).is_err());
}

/// Recovery wrap round trips and rejects wrong context.
#[test]
fn recovery_wrap_round_trips_and_rejects_wrong_context() {
    let account = AccountKeys::generate();
    let expected = account.public_keys();
    let secret = RecoverySecret::generate();
    let wrap = account.wrap_for_recovery(id(1), &secret);

    let opened = secret.open_account_keys(id(1), &wrap, &expected).unwrap();
    assert_eq!(*opened.to_bytes(), *account.to_bytes());

    // Another account, another secret, or other published keys
    assert_eq!(
        secret.open_account_keys(id(2), &wrap, &expected).err(),
        Some(Error::AccountKeys)
    );
    let other = RecoverySecret::generate();
    assert_eq!(
        other.open_account_keys(id(1), &wrap, &expected).err(),
        Some(Error::AccountKeys)
    );
    let impostor = AccountKeys::generate().public_keys();
    assert_eq!(
        secret.open_account_keys(id(1), &wrap, &impostor).err(),
        Some(Error::AccountKeys)
    );

    // Every flipped bit
    for flipped in bit_flips(&wrap) {
        assert!(
            secret
                .open_account_keys(id(1), &flipped, &expected)
                .is_err()
        );
    }
}

// ---------- §11 Passkey unlock ---------- //

/// A passkey's wrap opens with the same PRF output, for the account and generation it was made
/// for, and its certificate binds the account, the credential and the key.
#[test]
fn passkey_wrap_and_certificate_round_trip() {
    let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
    let expected = bundle.keys.public_keys();
    let prf = PasskeySecret::from_prf(&[5; 32]);
    let cert = bundle.keys.certify_passkey(id(1), "credential-a", prf.public_key(id(1)), 1);
    let wrap = bundle.wrap_for_passkey(id(1), &cert);

    // The same passkey opens it
    let opened = prf.open_bundle(id(1), &wrap, &expected, 0).unwrap();
    assert_eq!(*opened.to_bytes(), *bundle.to_bytes());

    // Another passkey, account or generation doesn't
    let other = PasskeySecret::from_prf(&[6; 32]);
    assert_eq!(other.open_bundle(id(1), &wrap, &expected, 0).err(), Some(Error::AccountKeys));
    assert_eq!(prf.open_bundle(id(2), &wrap, &expected, 0).err(), Some(Error::AccountKeys));
    assert_eq!(prf.open_bundle(id(1), &wrap, &expected, 1).err(), Some(Error::AccountKeys));
    assert_eq!(prf.open_bundle(id(1), &wrap, &AccountKeys::generate().public_keys(), 0).err(), Some(Error::AccountKeys));
    for flipped in bit_flips(&wrap).step_by(13) {
        assert!(prf.open_bundle(id(1), &flipped, &expected, 0).is_err());
    }

    // The certificate verifies only for its account, credential and signer
    let bytes = cert.to_bytes();
    assert_eq!(PasskeyCertificate::verify(&bytes, id(1), "credential-a", &expected).unwrap(), cert);
    assert_eq!(PasskeyCertificate::verify(&bytes, id(2), "credential-a", &expected).err(), Some(Error::Certificate));
    assert_eq!(PasskeyCertificate::verify(&bytes, id(1), "credential-b", &expected).err(), Some(Error::Certificate));
    assert_eq!(PasskeyCertificate::verify(&bytes, id(1), "credential-a", &AccountKeys::generate().public_keys()).err(), Some(Error::Certificate));
    for flipped in bit_flips(&bytes).step_by(7) {
        assert!(PasskeyCertificate::verify(&flipped, id(1), "credential-a", &expected).is_err());
    }
}

/// The PRF salt is fixed, so every browser asks a passkey the same question.
#[test]
fn passkey_prf_salt_is_fixed() {
    assert_eq!(passkey_prf_salt(), passkey_prf_salt());
    assert_ne!(PasskeySecret::from_prf(&[1; 32]).public_key(id(1)), PasskeySecret::from_prf(&[1; 32]).public_key(id(2)));
}

// ---------- §18 Key relay ---------- //

/// A relayed bundle opens only with its key, relay, account and purpose.
#[test]
fn relay_binds_its_key_relay_account_and_purpose() {
    let bundle = AccountBundle::first(id(1), AccountKeys::generate(), None);
    let expected = bundle.keys.public_keys();
    let key = RelayKey::generate();
    let sealed = key.seal_bundle(id(1), id(9), RelayPurpose::Unlock, &bundle);
    assert_eq!(*key.open_bundle(id(1), id(9), RelayPurpose::Unlock, &sealed, &expected, 0).unwrap().to_bytes(), *bundle.to_bytes());

    let open = |key: &RelayKey, account, relay, purpose, sealed: &[u8]| key.open_bundle(account, relay, purpose, sealed, &expected, 0).err();
    assert_eq!(open(&RelayKey::generate(), id(1), id(9), RelayPurpose::Unlock, &sealed), Some(Error::AccountKeys));
    assert_eq!(open(&key, id(2), id(9), RelayPurpose::Unlock, &sealed), Some(Error::AccountKeys));
    assert_eq!(open(&key, id(1), id(8), RelayPurpose::Unlock, &sealed), Some(Error::AccountKeys));
    assert_eq!(open(&key, id(1), id(9), RelayPurpose::AddPasskey, &sealed), Some(Error::AccountKeys));
    for flipped in bit_flips(&sealed).step_by(11) {
        assert!(open(&key, id(1), id(9), RelayPurpose::Unlock, &flipped).is_some());
    }
}

// ---------- §4 Space-key grants ---------- //

/// Grant round trips.
#[test]
fn grant_round_trips() {
    let granter = Fixture::new(1, 2);
    let member = Fixture::new(3, 4);
    let key = SpaceKey::generate();
    let at = SpaceEpoch::new(id(5), 7);
    let grant = granter.device.grant_space_key(
        granter.device_id,
        &key,
        at,
        member.account_id,
        &member.account.public_keys(),
        Role::Editor,
    );

    let parsed = SpaceKeyGrant::from_bytes(&grant.to_bytes()).unwrap();
    assert_eq!(parsed.space(), at);
    assert_eq!(parsed.member_account_id(), member.account_id);
    assert_eq!(parsed.granter_device_id(), granter.device_id);
    let (opened, role) = parsed
        .open(at, member.account_id, &member.account, granter.cert.keys())
        .unwrap();
    assert_eq!(*opened.to_bytes(), *key.to_bytes());
    assert_eq!(role, Role::Editor);
}

/// Grant rejects wrong context signer and tampering.
#[test]
fn grant_rejects_wrong_context_signer_and_tampering() {
    let granter = Fixture::new(1, 2);
    let member = Fixture::new(3, 4);
    let at = SpaceEpoch::new(id(5), 7);
    let grant = granter.device.grant_space_key(
        granter.device_id,
        &SpaceKey::generate(),
        at,
        member.account_id,
        &member.account.public_keys(),
        Role::Viewer,
    );
    let bytes = grant.to_bytes();
    let open = |grant: &SpaceKeyGrant, at, member_id| {
        grant
            .open(at, member_id, &member.account, granter.cert.keys())
            .err()
    };

    // Another space, epoch or member
    assert_eq!(
        open(&grant, SpaceEpoch::new(id(6), 7), member.account_id),
        Some(Error::SpaceKeyGrant)
    );
    assert_eq!(
        open(&grant, SpaceEpoch::new(id(5), 8), member.account_id),
        Some(Error::SpaceKeyGrant)
    );
    assert_eq!(open(&grant, at, id(9)), Some(Error::SpaceKeyGrant));

    // A signer other than the granter
    let stranger = DeviceKeys::generate().public_keys();
    assert_eq!(
        grant
            .open(at, member.account_id, &member.account, &stranger)
            .err(),
        Some(Error::SpaceKeyGrant)
    );

    // Another account's keys
    let outsider = AccountKeys::generate();
    assert_eq!(
        grant
            .open(at, member.account_id, &outsider, granter.cert.keys())
            .err(),
        Some(Error::SpaceKeyGrant)
    );

    // Every flipped bit, including the role, which can't be raised
    for flipped in bit_flips(&bytes) {
        let Ok(parsed) = SpaceKeyGrant::from_bytes(&flipped) else {
            continue;
        };
        assert!(
            parsed
                .open(
                    parsed.space(),
                    parsed.member_account_id(),
                    &member.account,
                    granter.cert.keys()
                )
                .is_err()
        );
    }
    assert_eq!(
        SpaceKeyGrant::from_bytes(&bytes[1..]),
        Err(Error::Malformed)
    );
}

// ---------- §5 Epoch chain ---------- //

/// Epoch chain round trips and rejects wrong context.
#[test]
fn epoch_chain_round_trips_and_rejects_wrong_context() {
    let previous = SpaceKey::generate();
    let current = SpaceKey::generate();
    let at = SpaceEpoch::new(id(5), 8);
    let link = current.chain_previous(at, &previous);

    let opened = current.open_previous(at, &link).unwrap();
    assert_eq!(*opened.to_bytes(), *previous.to_bytes());

    // Another epoch, space or key
    assert_eq!(
        current
            .open_previous(SpaceEpoch::new(id(5), 9), &link)
            .err(),
        Some(Error::EpochChain)
    );
    assert_eq!(
        current
            .open_previous(SpaceEpoch::new(id(6), 8), &link)
            .err(),
        Some(Error::EpochChain)
    );
    assert_eq!(
        previous.open_previous(at, &link).err(),
        Some(Error::EpochChain)
    );

    // Every flipped bit
    for flipped in bit_flips(&link) {
        assert!(current.open_previous(at, &flipped).is_err());
    }
}

// ---------- §6 Links and invites ---------- //

/// Link fragment round trips and rejects bad input.
#[test]
fn link_fragment_round_trips_and_rejects_bad_input() {
    let secret = LinkSecret::generate();
    let fragment = secret.to_fragment();
    assert_eq!(fragment.len(), 43);
    assert!(!fragment.contains('='));
    let again = LinkSecret::from_fragment(&fragment).unwrap();
    assert_eq!(*again.to_fragment(), *fragment);

    // Truncated, padded, or with characters outside base64url
    assert_eq!(
        LinkSecret::from_fragment(&fragment[1..]).err(),
        Some(Error::InvalidLinkSecret)
    );
    assert_eq!(
        LinkSecret::from_fragment(&format!("{}=", &*fragment)).err(),
        Some(Error::InvalidLinkSecret)
    );
    let plus = format!("+{}", &fragment[1..]);
    assert_eq!(
        LinkSecret::from_fragment(&plus).err(),
        Some(Error::InvalidLinkSecret)
    );
}

/// Link wrap round trips and rejects wrong context.
#[test]
fn link_wrap_round_trips_and_rejects_wrong_context() {
    let secret = LinkSecret::generate();
    let key = SpaceKey::generate();
    let at = SpaceEpoch::new(id(5), 2);
    let wrap = secret.wrap_space_key(at, id(7), &key);

    let opened = secret.open_space_key(at, id(7), &wrap).unwrap();
    assert_eq!(*opened.to_bytes(), *key.to_bytes());

    // Another link, epoch, space or secret
    assert_eq!(
        secret.open_space_key(at, id(8), &wrap).err(),
        Some(Error::LinkWrap)
    );
    assert_eq!(
        secret
            .open_space_key(SpaceEpoch::new(id(5), 3), id(7), &wrap)
            .err(),
        Some(Error::LinkWrap)
    );
    assert_eq!(
        secret
            .open_space_key(SpaceEpoch::new(id(6), 2), id(7), &wrap)
            .err(),
        Some(Error::LinkWrap)
    );
    let other = LinkSecret::generate();
    assert_eq!(
        other.open_space_key(at, id(7), &wrap).err(),
        Some(Error::LinkWrap)
    );

    // Every flipped bit
    for flipped in bit_flips(&wrap) {
        assert!(secret.open_space_key(at, id(7), &flipped).is_err());
    }
}

// ---------- §7 Envelopes ---------- //

/// A header for object `object_byte` in space 5 at epoch 3, written by `author`.
fn header(kind: Kind, object_byte: u8, author: Id) -> EnvelopeHeader {
    EnvelopeHeader {
        kind,
        space_id: id(5),
        epoch: 3,
        object_id: id(object_byte),
        author_device_id: author,
    }
}

/// Envelope round trips for every kind.
#[test]
fn envelope_round_trips_for_every_kind() {
    let f = Fixture::new(1, 2);
    let key = SpaceKey::generate();
    for kind in [
        Kind::DocumentUpdate,
        Kind::DocumentSnapshot,
        Kind::Record,
        Kind::Presence,
    ] {
        for plaintext in [&b""[..], b"a note", &[7u8; 5000]] {
            let sealed = f
                .device
                .seal_envelope(&header(kind, 6, f.device_id), &key, plaintext);
            let envelope = Envelope::parse(&sealed).unwrap();
            assert_eq!(*envelope.header(), header(kind, 6, f.device_id));
            let opened = envelope
                .open(kind, id(5), id(6), f.cert.keys(), &key)
                .unwrap();
            assert_eq!(opened, plaintext);
        }
    }
}

/// Envelope rejects any flipped bit.
#[test]
fn envelope_rejects_any_flipped_bit() {
    let f = Fixture::new(1, 2);
    let key = SpaceKey::generate();
    let sealed = f
        .device
        .seal_envelope(&header(Kind::Record, 6, f.device_id), &key, b"buy milk");
    for flipped in bit_flips(&sealed) {
        let opened = Envelope::parse(&flipped)
            .and_then(|envelope| envelope.open(Kind::Record, id(5), id(6), f.cert.keys(), &key));
        assert!(opened.is_err());
    }
}

/// Envelope rejects wrong context author and key.
#[test]
fn envelope_rejects_wrong_context_author_and_key() {
    let f = Fixture::new(1, 2);
    let key = SpaceKey::generate();
    let sealed = f
        .device
        .seal_envelope(&header(Kind::DocumentUpdate, 6, f.device_id), &key, b"hi");
    let envelope = Envelope::parse(&sealed).unwrap();
    let author = f.cert.keys();

    // Another kind, space or object
    assert_eq!(
        envelope.open(Kind::Record, id(5), id(6), author, &key),
        Err(Error::Envelope)
    );
    assert_eq!(
        envelope.open(Kind::DocumentUpdate, id(9), id(6), author, &key),
        Err(Error::Envelope)
    );
    assert_eq!(
        envelope.open(Kind::DocumentUpdate, id(5), id(9), author, &key),
        Err(Error::Envelope)
    );

    // Another author's keys: a valid signature from someone else doesn't count
    let impostor = DeviceKeys::generate();
    assert_eq!(
        envelope.open(
            Kind::DocumentUpdate,
            id(5),
            id(6),
            &impostor.public_keys(),
            &key
        ),
        Err(Error::Envelope)
    );
    let forged = impostor.seal_envelope(&header(Kind::DocumentUpdate, 6, f.device_id), &key, b"hi");
    let forged = Envelope::parse(&forged).unwrap();
    assert_eq!(
        forged.open(Kind::DocumentUpdate, id(5), id(6), author, &key),
        Err(Error::Envelope)
    );

    // Another epoch's key
    let other_key = SpaceKey::generate();
    assert_eq!(
        envelope.open(Kind::DocumentUpdate, id(5), id(6), author, &other_key),
        Err(Error::Envelope)
    );
}

/// Envelope parse rejects bad layouts.
#[test]
fn envelope_parse_rejects_bad_layouts() {
    let f = Fixture::new(1, 2);
    let key = SpaceKey::generate();
    let mut sealed = f
        .device
        .seal_envelope(&header(Kind::Record, 6, f.device_id), &key, b"x");

    // Too short to hold every part
    assert_eq!(
        Envelope::parse(&sealed[..54 + 24 + 16 + 63]).err(),
        Some(Error::Malformed)
    );

    // An unknown kind, then a newer version
    sealed[1] = 9;
    assert_eq!(Envelope::parse(&sealed).err(), Some(Error::Malformed));
    sealed[0] = 2;
    assert_eq!(
        Envelope::parse(&sealed).err(),
        Some(Error::UnsupportedVersion)
    );
}

// ---------- §8 Blobs ---------- //

/// Plaintext of `len` bytes that differs from chunk to chunk.
fn blob_plaintext(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 7 + i / CHUNK_SIZE) as u8).collect()
}

/// Seals in pieces of `piece` bytes through the streaming API.
fn seal_in_pieces(key: &BlobKey, blob_id: Id, plaintext: &[u8], piece: usize) -> Vec<u8> {
    let mut sealer = BlobSealer::new(key, blob_id);
    let mut out = Vec::new();
    for chunk in plaintext.chunks(piece) {
        out.extend(sealer.update(chunk).unwrap());
    }
    out.extend(sealer.finish().unwrap());
    out
}

/// Opens in pieces of `piece` bytes through the streaming API.
fn open_in_pieces(
    key: &BlobKey,
    blob_id: Id,
    sealed: &[u8],
    piece: usize,
) -> Result<Vec<u8>, Error> {
    let mut opener = BlobOpener::new(key, blob_id);
    let mut out = Vec::new();
    for chunk in sealed.chunks(piece) {
        out.extend(opener.update(chunk)?);
    }
    out.extend(opener.finish()?);
    Ok(out)
}

/// The sizes worth checking around chunk boundaries.
const SIZES: [usize; 7] = [
    0,
    1,
    CHUNK_SIZE - 1,
    CHUNK_SIZE,
    CHUNK_SIZE + 1,
    2 * CHUNK_SIZE,
    3 * CHUNK_SIZE + 5,
];

/// Blob round trips at chunk boundaries in any pieces.
#[test]
fn blob_round_trips_at_chunk_boundaries_in_any_pieces() {
    let key = BlobKey::generate();
    for len in SIZES {
        let plaintext = blob_plaintext(len);
        let whole = key.seal(id(1), &plaintext).unwrap();

        // Every chunk but the last is full, and the last is never full
        let chunks = len / CHUNK_SIZE + 1;
        assert_eq!(whole.len(), 36 + len + 16 * chunks);
        assert_eq!(BlobSealer::sealed_len(len as u64), whole.len() as u64);

        // Whole or in odd-sized pieces, both ways
        assert_eq!(key.open(id(1), &whole).unwrap(), plaintext);
        let pieces = seal_in_pieces(&key, id(1), &plaintext, 7919);
        assert_eq!(
            open_in_pieces(&key, id(1), &pieces, 4099).unwrap(),
            plaintext
        );
        assert_eq!(
            open_in_pieces(&key, id(1), &whole, 1 << 20).unwrap(),
            plaintext
        );
    }
}

/// Blob matches the reference stream implementation.
#[test]
fn blob_matches_the_reference_stream_implementation() {
    use aead_stream::DecryptorBE32;
    use chacha20poly1305::XChaCha20Poly1305;
    use chacha20poly1305::aead::Payload;

    let key = BlobKey::generate();
    let plaintext = blob_plaintext(2 * CHUNK_SIZE + 10);
    let sealed = key.seal(id(1), &plaintext).unwrap();

    // Decrypt the chunks with aead-stream's STREAM (BE32) and the spec's AAD
    let aad = [b"cilica/blob/v1".as_slice(), id(1).as_bytes()].concat();
    let prefix: [u8; 19] = sealed[17..36].try_into().unwrap();
    let mut decryptor =
        DecryptorBE32::<XChaCha20Poly1305>::new(&(*key.to_bytes()).into(), &prefix.into());
    let chunks: Vec<&[u8]> = sealed[36..].chunks(CHUNK_SIZE + 16).collect();
    let mut out = Vec::new();
    for chunk in &chunks[..chunks.len() - 1] {
        out.extend(
            decryptor
                .decrypt_next(Payload {
                    msg: chunk,
                    aad: &aad,
                })
                .unwrap(),
        );
    }
    out.extend(
        decryptor
            .decrypt_last(Payload {
                msg: chunks[chunks.len() - 1],
                aad: &aad,
            })
            .unwrap(),
    );
    assert_eq!(out, plaintext);
}

/// Blob detects truncation.
#[test]
fn blob_detects_truncation() {
    let key = BlobKey::generate();
    for len in SIZES {
        let sealed = key.seal(id(1), &blob_plaintext(len)).unwrap();

        // Cut at every chunk boundary and mid-chunk, including inside the header
        let mut cuts = vec![0, 10, 35, 36, 40, sealed.len() - 1];
        cuts.extend((1..=len / CHUNK_SIZE).map(|chunks| 36 + chunks * (CHUNK_SIZE + 16)));
        for cut in cuts.into_iter().filter(|cut| *cut < sealed.len()) {
            assert_eq!(
                key.open(id(1), &sealed[..cut]).err(),
                Some(Error::Blob),
                "cut at {cut} of {len}"
            );
        }
    }
}

/// Blob detects reordering extension and tampering.
#[test]
fn blob_detects_reordering_extension_and_tampering() {
    let key = BlobKey::generate();
    let sealed = key
        .seal(id(1), &blob_plaintext(3 * CHUNK_SIZE + 5))
        .unwrap();
    let chunk = CHUNK_SIZE + 16;

    // Swap the first two full chunks
    let mut swapped = sealed.clone();
    swapped[36..36 + chunk].copy_from_slice(&sealed[36 + chunk..36 + 2 * chunk]);
    swapped[36 + chunk..36 + 2 * chunk].copy_from_slice(&sealed[36..36 + chunk]);
    assert_eq!(key.open(id(1), &swapped).err(), Some(Error::Blob));

    // Drop a whole middle chunk
    let dropped = [&sealed[..36 + chunk], &sealed[36 + 2 * chunk..]].concat();
    assert_eq!(key.open(id(1), &dropped).err(), Some(Error::Blob));

    // Append bytes after the final chunk
    let extended = [sealed.as_slice(), &[0u8; 20]].concat();
    assert_eq!(key.open(id(1), &extended).err(), Some(Error::Blob));

    // One flipped bit in the version, id, prefix, a middle chunk and the final tag
    for (byte, error) in [
        (0, Error::UnsupportedVersion),
        (5, Error::Blob),
        (20, Error::Blob),
        (36 + chunk + 100, Error::Blob),
        (sealed.len() - 1, Error::Blob),
    ] {
        let mut flipped = sealed.clone();
        flipped[byte] ^= 1;
        assert_eq!(key.open(id(1), &flipped).err(), Some(error));
    }
}

/// Blob rejects wrong id and key and stays failed.
#[test]
fn blob_rejects_wrong_id_and_key_and_stays_failed() {
    let key = BlobKey::generate();
    let sealed = key.seal(id(1), b"photo").unwrap();
    assert_eq!(key.open(id(2), &sealed).err(), Some(Error::Blob));
    assert_eq!(
        BlobKey::generate().open(id(1), &sealed).err(),
        Some(Error::Blob)
    );

    // An opener that has failed refuses everything after
    let mut opener = BlobOpener::new(&key, id(2));
    assert!(opener.update(&sealed).is_err());
    assert!(opener.update(&[]).is_err());
    assert_eq!(opener.finish().err(), Some(Error::Blob));
}

// ---------- §9 Task keys ---------- //

/// Task key round trips and rejects wrong context.
#[test]
fn task_key_round_trips_and_rejects_wrong_context() {
    let runner = RunnerKeys::generate();
    let mut task_key = TaskKey::default();
    let first = SpaceEpoch::new(id(5), 1);
    let second = SpaceEpoch::new(id(6), 0);
    let key = SpaceKey::generate();
    task_key.insert(first, key.clone());
    task_key.insert(second, SpaceKey::generate());
    let sealed = task_key.seal(id(9), &runner.public_key());

    // The runner opens exactly the scope
    let opened = runner.open_task_key(id(9), &sealed).unwrap();
    assert_eq!(opened.iter().count(), 2);
    assert_eq!(*opened.get(first).unwrap().to_bytes(), *key.to_bytes());
    assert!(opened.get(SpaceEpoch::new(id(5), 2)).is_none());

    // Another task or runner
    assert_eq!(
        runner.open_task_key(id(8), &sealed).err(),
        Some(Error::TaskKey)
    );
    assert_eq!(
        RunnerKeys::generate().open_task_key(id(9), &sealed).err(),
        Some(Error::TaskKey)
    );

    // Every flipped bit
    for flipped in bit_flips(&sealed) {
        assert!(runner.open_task_key(id(9), &flipped).is_err());
    }
}

/// Empty task key round trips.
#[test]
fn empty_task_key_round_trips() {
    let runner = RunnerKeys::generate();
    let sealed = TaskKey::default().seal(id(9), &runner.public_key());
    assert_eq!(
        runner.open_task_key(id(9), &sealed).unwrap().iter().count(),
        0
    );
}

/// A runner identity opens task keys sealed to its published key, and its key id is the §9 id.
#[test]
fn runner_identity_opens_task_keys_for_its_published_key() {
    let runner = RunnerIdentity::from_bytes(&RunnerIdentity::generate().to_bytes());
    let public = runner.public();
    assert_eq!(public.key_id(), public.enc.key_id());
    let mut task_key = TaskKey::default();
    task_key.insert(SpaceEpoch::new(id(5), 0), SpaceKey::generate());
    let sealed = task_key.seal(id(9), &public.enc);
    assert_eq!(runner.open_task_key(id(9), &sealed).unwrap().iter().count(), 1);

    // A key sealed to another runner doesn't open
    let other = RunnerIdentity::generate().public();
    assert_eq!(runner.open_task_key(id(9), &task_key.seal(id(9), &other.enc)).err(), Some(Error::TaskKey));
}

/// A task result opens only for its runner, space, run and key, and any change is caught.
#[test]
fn task_results_verify_before_opening() {
    let runner = RunnerIdentity::generate();
    let public = runner.public();
    let at = SpaceEpoch::new(id(5), 1);
    let key = SpaceKey::generate();
    let sealed = runner.seal_result(id(4), at, id(9), &key, b"result");
    let envelope = Envelope::parse(&sealed).unwrap();
    assert_eq!(envelope.header().kind, Kind::TaskResult);
    assert_eq!(public.open_result(id(4), &envelope, id(5), id(9), &key).unwrap(), b"result");

    // Another runner id, run, space, key or signer
    assert_eq!(public.open_result(id(3), &envelope, id(5), id(9), &key).err(), Some(Error::Envelope));
    assert_eq!(public.open_result(id(4), &envelope, id(5), id(8), &key).err(), Some(Error::Envelope));
    assert_eq!(public.open_result(id(4), &envelope, id(6), id(9), &key).err(), Some(Error::Envelope));
    assert_eq!(public.open_result(id(4), &envelope, id(5), id(9), &SpaceKey::generate()).err(), Some(Error::Envelope));
    let impostor = RunnerIdentity::generate().public();
    assert_eq!(impostor.open_result(id(4), &envelope, id(5), id(9), &key).err(), Some(Error::Envelope));

    // A device can't pass its own record off as a task result
    let device = DeviceKeys::generate();
    let header = EnvelopeHeader { kind: Kind::Record, space_id: id(5), epoch: 1, object_id: id(9), author_device_id: id(4) };
    let record = device.seal_envelope(&header, &key, b"result");
    assert!(public.open_result(id(4), &Envelope::parse(&record).unwrap(), id(5), id(9), &key).is_err());

    // Every flipped bit
    for flipped in bit_flips(&sealed) {
        if let Ok(envelope) = Envelope::parse(&flipped) {
            assert!(public.open_result(id(4), &envelope, id(5), id(9), &key).is_err());
        }
    }
}

/// The scope tag depends on the task, the scope and the newest key, and needs a key.
#[test]
fn scope_tags_bind_the_task_and_its_scope() {
    let mut task_key = TaskKey::default();
    task_key.insert(SpaceEpoch::new(id(5), 0), SpaceKey::generate());
    let tag = task_key.scope_tag(id(9), b"{\"type\":\"all_notes\"}").unwrap();
    assert_eq!(task_key.scope_tag(id(9), b"{\"type\":\"all_notes\"}"), Some(tag));
    assert_ne!(task_key.scope_tag(id(8), b"{\"type\":\"all_notes\"}"), Some(tag));
    assert_ne!(task_key.scope_tag(id(9), b"{\"type\":\"last_days\",\"days\":7}"), Some(tag));

    // A newer epoch changes it; an empty key has none
    task_key.insert(SpaceEpoch::new(id(5), 1), SpaceKey::generate());
    assert_ne!(task_key.scope_tag(id(9), b"{\"type\":\"all_notes\"}"), Some(tag));
    assert_eq!(TaskKey::default().scope_tag(id(9), b"{}"), None);
}

// ---------- §10 Safety codes ---------- //

/// Safety code is symmetric and sensitive to every key.
#[test]
fn safety_code_is_symmetric_and_sensitive_to_every_key() {
    let a = AccountKeys::generate().public_keys();
    let b = AccountKeys::generate().public_keys();
    let code = SafetyCode::new(id(1), &a, id(2), &b);
    assert_eq!(code, SafetyCode::new(id(2), &b, id(1), &a));

    // Twelve zero-padded 5-digit groups
    let printed = code.to_string();
    assert_eq!(printed.len(), 12 * 5 + 11);
    assert!(code.groups().iter().all(|group| *group < 100_000));

    // A different account id or key changes it
    let c = AccountKeys::generate().public_keys();
    assert_ne!(code, SafetyCode::new(id(1), &a, id(3), &b));
    assert_ne!(code, SafetyCode::new(id(1), &a, id(2), &c));
    let swapped = AccountPublicKeys {
        sign: b.sign,
        enc: c.enc,
    };
    assert_ne!(code, SafetyCode::new(id(1), &a, id(2), &swapped));
}
