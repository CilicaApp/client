//! §2 Account keys sealed to one of the account's certified devices, as a rotation hands them over.

use zeroize::Zeroizing;

use crate::primitives::{hpke_open, hpke_seal};
use crate::{AccountKeys, AccountPublicKeys, DeviceCertificate, DeviceKeys, Error, Id, Result};

/// HPKE info prefix for account keys sealed to a device.
const CONTEXT: &[u8] = b"cilica/account-keys/v1";

impl AccountKeys {
    /// HPKE-seals the account keys to a device this account has certified. Returns
    /// `enc(32) || ciphertext`.
    ///
    /// Fails with [`Error::Certificate`] unless `device` was signed by this account, so the
    /// keys can't be handed to a device another account vouched for.
    pub fn seal_to_device(&self, device: &DeviceCertificate) -> Result<Vec<u8>> {
        // Only seal to devices this account certified
        let reissued = self.certify_device(
            device.account_id(),
            device.device_id(),
            device.keys(),
            device.created_at_ms(),
        );
        if reissued != *device {
            return Err(Error::Certificate);
        }

        // Seal to the device's encryption key
        let info = info(device.account_id(), device.device_id());
        Ok(hpke_seal(
            device.keys().enc.as_bytes(),
            &info,
            self.to_bytes().as_ref(),
        ))
    }

    /// Restores account keys from a decrypted `sign_seed(32) || enc_secret(32)` and checks
    /// they are the account's published keys. Fails with `error` otherwise.
    pub(crate) fn from_plaintext(
        plaintext: &[u8],
        expected: &AccountPublicKeys,
        error: Error,
    ) -> Result<Self> {
        let bytes: Zeroizing<[u8; 64]> = Zeroizing::new(plaintext.try_into().map_err(|_| error)?);
        let keys = Self::from_bytes(&bytes);
        if keys.public_keys() != *expected {
            return Err(error);
        }
        Ok(keys)
    }
}

impl DeviceKeys {
    /// Opens account keys sealed to this device by [`AccountKeys::seal_to_device`].
    ///
    /// `expected` is the account's public keys as this device knows them (pinned, or from the
    /// key directory). HPKE base mode doesn't authenticate the sender, so this check is what
    /// stops a server from handing the device someone else's keys. Fails with
    /// [`Error::AccountKeys`].
    pub fn open_account_keys(
        &self,
        account_id: Id,
        device_id: Id,
        sealed: &[u8],
        expected: &AccountPublicKeys,
    ) -> Result<AccountKeys> {
        let plaintext = hpke_open(self.enc_secret(), &info(account_id, device_id), sealed)
            .ok_or(Error::AccountKeys)?;
        AccountKeys::from_plaintext(&plaintext, expected, Error::AccountKeys)
    }
}

/// `"cilica/account-keys/v1" || account_id || device_id`.
fn info(account_id: Id, device_id: Id) -> Vec<u8> {
    [CONTEXT, account_id.as_bytes(), device_id.as_bytes()].concat()
}
