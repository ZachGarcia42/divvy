/** Fixed WebAuthn PRF salt from the design. Same passkey + this salt always yields the same 32-byte output. */
export const PRF_SALT = 'divvy e2e identity wrap v1'

/** HKDF info string that turns a PRF output into the identity-key wrapping key. */
export const PRF_HKDF_INFO = 'divvy e2e wrap key v1'

/** HKDF info for a recovery-code wrapping key after Argon2id. */
export const RECOVERY_HKDF_INFO = 'divvy e2e recovery wrap v1'

/**
 * Argon2id parameters for recovery-code wrapping.
 * opslimit (time cost) t = 2
 * memlimit m = 19456 KiB (19 MiB)
 * parallelism p = 1
 * Matches the OWASP Password Storage minimum for Argon2id and stays usable on phones.
 */
export const ARGON2_OPSLIMIT = 2
export const ARGON2_MEMLIMIT_KIB = 19456
export const ARGON2_PARALLELISM = 1
export const ARGON2_DKLEN = 32

/**
 * Optional passphrase wrapping. Stronger than the 120-bit recovery code because a passphrase is lower entropy.
 * opslimit t = 3, memlimit m = 65536 KiB (64 MiB), parallelism p = 1.
 */
export const PASSPHRASE_ARGON2_OPSLIMIT = 3
export const PASSPHRASE_ARGON2_MEMLIMIT_KIB = 65536
export const PASSPHRASE_HKDF_INFO = 'divvy e2e passphrase wrap v1'

/** Client version that can open encrypted groups. Older apps get an update prompt. */
export const E2E_MIN_CLIENT = '1.1.0'

/** Version this tree reports on API calls when the encryption flag is on. */
export const E2E_CLIENT_VERSION = '1.1.0'

export const RECORD_VERSION = 1
