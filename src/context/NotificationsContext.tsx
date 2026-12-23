import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as PushNotifications from 'appambit-push-notifications';
import * as AppAmbit from 'appambit';
import {
  initDB,
  reload,
  getAllNotifications,
  markAllRead,
  markRead,
  clearAll,
  saveNotification,
  saveAppGroupNotifications,
  subscribe,
  type StoredNotification,
} from '../services/NotificationDB';
import { getAndClearAppGroupNotifications } from '../services/AppGroupNotifications';

interface NotificationsContextValue {
  notifications: StoredNotification[];
  unreadCount: number;
  loading: boolean;
  refresh: () => Promise<void>;
  requestPermission: () => Promise<void>;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  clearAllNotifications: () => void;
}

const DENIED_NOTICE_KEY = '@notifications_denied_notice_shown';

const NotificationsContext = createContext<NotificationsContextValue>({
  notifications: [],
  unreadCount: 0,
  loading: true,
  refresh: async () => {},
  requestPermission: async () => {},
  markNotificationRead: () => {},
  markAllNotificationsRead: () => {},
  clearAllNotifications: () => {},
});

function logError(label: string) {
  return (e: unknown) => console.warn(`[NotificationsContext] ${label}:`, e);
}

export function NotificationsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [notifications, setNotifications] = useState<StoredNotification[]>(getAllNotifications());
  const [loading, setLoading] = useState(true);
  const deniedNoticeShown = useRef(false);

  // Every change to the stored history (from this screen, the auth flow, the
  // headless task or the NSE drain) lands here, so in-memory state never goes stale.
  useEffect(() => subscribe((list) => setNotifications([...list])), []);

  // Pulls in pushes the iOS NotificationServiceExtension stashed in the App Group
  // while the app was killed/backgrounded, then re-reads storage (which also picks
  // up anything the Android headless task wrote).
  const refresh = useCallback(async () => {
    if (Platform.OS === 'ios') {
      const entries = await getAndClearAppGroupNotifications();
      await saveAppGroupNotifications(entries);
    }
    await reload();
  }, []);

  const requestPermission = useCallback(async () => {
    const granted = await PushNotifications.requestNotificationPermissionWithResult();
    if (granted) {
      PushNotifications.setNotificationsEnabled(true);
      // Granted (maybe from Settings): a later denial deserves a fresh notice.
      AsyncStorage.removeItem(DENIED_NOTICE_KEY).catch(() => {});
      return;
    }
    if (deniedNoticeShown.current) { return; }
    deniedNoticeShown.current = true;
    // Persisted so the notice appears once per denial, not on every launch.
    const alreadyShown = await AsyncStorage.getItem(DENIED_NOTICE_KEY).catch(() => null);
    if (!alreadyShown) {
      AsyncStorage.setItem(DENIED_NOTICE_KEY, '1').catch(() => {});
      Alert.alert(
        'Notifications are off',
        'You will not receive alerts for new content. You can turn notifications on in Settings.',
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Open Settings', onPress: () => { Linking.openSettings().catch(() => {}); } },
        ],
      );
    }
  }, []);

  useEffect(() => {
    initDB()
      .then(refresh)
      .catch(logError('init'))
      .finally(() => setLoading(false));
  }, [refresh]);

  useEffect(() => {
    const unsubForeground = PushNotifications.setForegroundListener((payload) => {
      saveNotification(payload, 'foreground').catch(logError('save foreground'));
    });

    const unsubOpened = PushNotifications.setOpenedListener((payload) => {
      AppAmbit.trackEvent('Notification Opened', {
        title: payload.title ?? '',
        body: payload.body ?? '',
      });
      // Upsert: marks the stored entry read, or inserts it already read if it never arrived.
      saveNotification(payload, 'opened').catch(logError('save opened'));
    });

    const unsubBackground = PushNotifications.Android.setBackgroundListener(async (payload) => {
      await saveNotification(payload, 'background');
    });

    return () => {
      unsubForeground();
      unsubOpened();
      unsubBackground();
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        refresh().catch(logError('refresh on resume'));
      }
    });
    return () => sub.remove();
  }, [refresh]);

  const markNotificationRead = useCallback((id: string) => {
    markRead(id).catch(logError('mark read'));
  }, []);

  const markAllNotificationsRead = useCallback(() => {
    markAllRead().catch(logError('mark all read'));
  }, []);

  const clearAllNotifications = useCallback(() => {
    clearAll().catch(logError('clear all'));
  }, []);

  return (
    <NotificationsContext.Provider
      value={{
        notifications,
        unreadCount: notifications.filter((n) => !n.isRead).length,
        loading,
        refresh,
        requestPermission,
        markNotificationRead,
        markAllNotificationsRead,
        clearAllNotifications,
      }}>
      {children}
    </NotificationsContext.Provider>
  );
}

export function useNotifications(): NotificationsContextValue {
  return useContext(NotificationsContext);
}
