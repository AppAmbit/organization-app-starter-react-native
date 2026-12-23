import * as Keychain from 'react-native-keychain';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { db } from 'appambit';
import { sha256 } from 'js-sha256';
import type { AuthUser } from './AuthDB';

const INSTALLED_KEY = '@session_installed';
const USERS_TABLE = 'users';
const SESSION_EXPIRY_DAYS = 30;

export interface LocalSession {
  token: string;
  userId: number;
  expiresAt: number;
  user: AuthUser;
}

function generateToken(): string {
  const entropy = `${Date.now()}-${Math.random()}-${Math.random()}-${Math.random()}`;
  return sha256(entropy);
}

function hashToken(token: string): string {
  return sha256(token);
}

function toTimestamp(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000');
}

// Every read-modify-write of the stored session runs through this lock, so a
// renewal that started before logout can never save the session again after it.
let sessionLock: Promise<unknown> = Promise.resolve();
function withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = sessionLock.then(fn, fn);
  sessionLock = result.catch(() => undefined);
  return result;
}

export async function createSession(user: AuthUser): Promise<LocalSession> {
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  await db().from(USERS_TABLE).where('id', user.id).update({
    token: tokenHash,
    expires_at: toTimestamp(expiresAt),
  });

  return { token, userId: user.id, expiresAt: expiresAt.getTime(), user };
}

const REMOTE_VALIDATION_RETRY_DELAYS_MS = [1000, 2000];

// On a cold start the session is validated while the SDK is still starting up,
// and the first queries fail with a transient error ("ApiErrorType error 3").
// Retry briefly so a revoked session is still caught at launch instead of the
// check falling through to the optimistic path every time.
async function fetchUserRowWithRetry(userId: number) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db().from(USERS_TABLE).where('id', userId).first();
    } catch (e) {
      const delay = REMOTE_VALIDATION_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) { throw e; }
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function validateSessionRemote(token: string, userId: number): Promise<boolean> {
  try {
    const tokenHash = hashToken(token);
    const row = await fetchUserRowWithRetry(userId);

    if (!row) { return false; }

    if (row.token !== tokenHash) { return false; }

    const expiresAtStr = row.expires_at as string | null;
    if (!expiresAtStr) { return false; }

    if (new Date(expiresAtStr).getTime() < Date.now()) {
      await clearTokenInDb(userId, tokenHash).catch(() => {});
      return false;
    }

    return true;
  } catch (e) {
    console.warn('[SessionService] Remote validation error (optimistic):', e);
    return true;
  }
}

/**
 * Ends the current session: clears it locally first (always succeeds, even
 * offline), then clears the token in the database as a best effort. Only clears
 * the remote token if it still belongs to this device's session, so it never
 * logs out a newer login of the same user on another device.
 */
export function endSession(): Promise<void> {
  return withSessionLock(async () => {
    const local = await readLocalSession();
    await resetLocalSession();
    if (!local) { return; }
    try {
      await clearTokenInDb(local.userId, hashToken(local.token));
    } catch (e) {
      console.warn('[SessionService] Remote session cleanup failed (best effort):', e);
    }
  });
}

async function clearTokenInDb(userId: number, tokenHash: string): Promise<void> {
  const result = await db().execute(
    `UPDATE "${USERS_TABLE}" SET "token" = NULL, "expires_at" = NULL WHERE "id" = ? AND "token" = ?`,
    [userId, tokenHash],
  );
  if (result.error) { throw new Error(result.error); }
}

export function saveSessionLocally(session: LocalSession): Promise<void> {
  return withSessionLock(async () => {
    await Keychain.setGenericPassword('session', JSON.stringify(session));
  });
}

export function getLocalSession(): Promise<LocalSession | null> {
  return readLocalSession();
}

async function readLocalSession(): Promise<LocalSession | null> {
  try {
    const creds = await Keychain.getGenericPassword();
    if (!creds) { return null; }
    return JSON.parse(creds.password) as LocalSession;
  } catch (e) {
    console.error('[SessionService] Failed to read local session:', e);
    await resetLocalSession();
    return null;
  }
}

/**
 * Drops the local session after a failed validation, but only if it is still the
 * session that was validated. Returns false when it was already replaced (renewed,
 * logged out, or another login), in which case the caller must not log out.
 */
export function invalidateLocalSession(token: string): Promise<boolean> {
  return withSessionLock(async () => {
    const local = await readLocalSession();
    if (!local || local.token !== token) { return false; }
    await resetLocalSession();
    return true;
  });
}

async function resetLocalSession(): Promise<void> {
  try {
    await Keychain.resetGenericPassword();
  } catch (e) {
    console.error('[SessionService] Failed to clear local session:', e);
  }
}

async function clearKeychainOnFreshInstall(): Promise<void> {
  try {
    const installed = await AsyncStorage.getItem(INSTALLED_KEY);
    if (installed) { return; }
    await Keychain.resetGenericPassword();
    await AsyncStorage.setItem(INSTALLED_KEY, '1');
  } catch (e) {
    console.error('[SessionService] Fresh install check error:', e);
  }
}

function rejuvenateSession(session: LocalSession): Promise<void> {
  return withSessionLock(async () => {
  try {
    // Renew only if the stored session is still the one we validated: after a
    // logout or a new login it must not be brought back.
    const current = await readLocalSession();
    if (!current || current.token !== session.token) { return; }
    const newToken = generateToken();
    const newTokenHash = hashToken(newToken);
    const newExpiresAt = new Date(Date.now() + SESSION_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    const result = await db().execute(
      `UPDATE "${USERS_TABLE}" SET "token" = ?, "expires_at" = ? WHERE "id" = ? AND "token" = ?`,
      [newTokenHash, toTimestamp(newExpiresAt), session.userId, hashToken(session.token)],
    );
    // Not renewed remotely (error, or another login replaced the token): keep the old session.
    if (result.error || result.rowsWritten === 0) { return; }
    const rejuvenated: LocalSession = {
      token: newToken,
      userId: session.userId,
      expiresAt: newExpiresAt.getTime(),
      user: session.user,
    };
    await Keychain.setGenericPassword('session', JSON.stringify(rejuvenated));
  } catch (e) {
    console.warn('[SessionService] Rejuvenate error (non-fatal):', e);
  }
  });
}

export interface RestoreResult {
  user: AuthUser;
  /** Token of the restored session, to check it is still current before acting on validation. */
  token: string;
  onInvalidated: Promise<boolean>;
}

export async function restoreSession(): Promise<RestoreResult | null> {
  await clearKeychainOnFreshInstall();

  const local = await readLocalSession();
  if (!local) { return null; }

  if (Date.now() > local.expiresAt) {
    // Local cleanup first so an expired session never survives a failed (offline) DB call.
    await endSession();
    return null;
  }

  const onInvalidated = validateSessionRemote(local.token, local.userId).then(async (valid) => {
    if (valid) {
      await rejuvenateSession(local).catch(() => {});
    }
    return valid;
  });
  return { user: local.user, token: local.token, onInvalidated };
}

export async function validateCurrentSession(): Promise<{ valid: boolean; token: string | null }> {
  const local = await readLocalSession();
  if (!local) { return { valid: false, token: null }; }
  return { valid: await validateSessionRemote(local.token, local.userId), token: local.token };
}
