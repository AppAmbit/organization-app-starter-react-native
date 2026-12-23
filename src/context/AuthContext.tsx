import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as AppAmbit from 'appambit';
import {
  login as loginRequest,
  register as registerRequest,
  deleteUser,
  type AuthUser,
} from '../services/AuthDB';
import {
  createSession,
  saveSessionLocally,
  endSession,
  invalidateLocalSession,
  restoreSession,
  validateCurrentSession,
} from '../services/SessionService';
import { clearAll as clearNotifications } from '../services/NotificationDB';

interface AuthContextValue {
  user: AuthUser | null;
  isLoggedIn: boolean;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  deleteAccount: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// Note: never call AppAmbit.clearToken() on logout. On Android it leaves the SDK
// without a valid API token and every request fails with HTTP 403 until restart.
// The SDK token identifies the device/app, not the signed-in user.

function clearNotificationsSafely(): Promise<void> {
  return clearNotifications().catch(e => console.warn('[Auth] clear notifications:', e));
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const userRef = useRef<AuthUser | null>(null);
  // Bumped on every login/logout. A validation that finishes after the session
  // changed must not touch the newer session.
  const sessionEpoch = useRef(0);

  const applyUser = useCallback((next: AuthUser | null) => {
    userRef.current = next;
    setUser(next);
  }, []);

  // Called when a validation says the session identified by `token` is no longer valid.
  const handleInvalidSession = useCallback(async (token: string, epoch: number) => {
    if (epoch !== sessionEpoch.current) { return; }
    const cleared = await invalidateLocalSession(token);
    if (!cleared || epoch !== sessionEpoch.current) { return; }
    sessionEpoch.current += 1;
    await clearNotificationsSafely();
    applyUser(null);
  }, [applyUser]);

  useEffect(() => {
    const epoch = sessionEpoch.current;
    restoreSession()
      .then(result => {
        if (!result || epoch !== sessionEpoch.current) { return; }
        applyUser(result.user);
        result.onInvalidated
          .then(valid => (valid ? undefined : handleInvalidSession(result.token, epoch)))
          .catch(e => console.error('[Auth] validation failed:', e));
      })
      .catch(e => console.error('[Auth] restore failed:', e))
      .finally(() => setLoading(false));
  }, [applyUser, handleInvalidSession]);

  const checkSessionOnResume = useCallback(async () => {
    const epoch = sessionEpoch.current;
    try {
      const { valid, token } = await validateCurrentSession();
      if (!valid && token) {
        await handleInvalidSession(token, epoch);
      } else if (!valid && epoch === sessionEpoch.current) {
        // Nothing stored any more (cleared elsewhere): reflect it in the UI.
        sessionEpoch.current += 1;
        applyUser(null);
      }
    } catch (e) {
      // Validation itself crashed: drop the stored session too, or it would come
      // back on the next launch.
      console.error('[Auth] checkSessionOnResume error:', e);
      if (epoch !== sessionEpoch.current) { return; }
      sessionEpoch.current += 1;
      await endSession();
      await clearNotificationsSafely();
      applyUser(null);
    }
  }, [applyUser, handleInvalidSession]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && userRef.current) {
        checkSessionOnResume();
      }
    });
    return () => subscription.remove();
  }, [checkSessionOnResume]);

  const startSession = useCallback(async (signedIn: AuthUser, event: string) => {
    sessionEpoch.current += 1;
    const session = await createSession(signedIn);
    await saveSessionLocally(session);
    AppAmbit.setUserId(signedIn.id.toString());
    AppAmbit.setUserEmail(signedIn.email);
    // No email or other personal data in analytics event properties.
    AppAmbit.trackEvent(event, {});
    applyUser(signedIn);
  }, [applyUser]);

  const login = useCallback(async (email: string, password: string) => {
    const loggedInUser = await loginRequest(email, password);
    await startSession(loggedInUser, 'User Logged In');
  }, [startSession]);

  const register = useCallback(async (name: string, email: string, password: string) => {
    const newUser = await registerRequest(name, email, password);
    await startSession(newUser, 'User Registered');
  }, [startSession]);

  const logout = useCallback(async () => {
    sessionEpoch.current += 1;
    await endSession();
    await clearNotificationsSafely();
    AppAmbit.trackEvent('User Logged Out', {});
    applyUser(null);
  }, [applyUser]);

  const deleteAccount = useCallback(async () => {
    const currentUser = userRef.current;
    if (!currentUser) { return; }
    // Throws on failure: the caller shows the error and the user stays signed in.
    await deleteUser(currentUser.id);
    sessionEpoch.current += 1;
    await endSession();
    await clearNotificationsSafely();
    AppAmbit.trackEvent('Account Deleted', {});
    applyUser(null);
  }, [applyUser]);

  return (
    <AuthContext.Provider
      value={{ user, isLoggedIn: user !== null, loading, login, register, logout, deleteAccount }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
