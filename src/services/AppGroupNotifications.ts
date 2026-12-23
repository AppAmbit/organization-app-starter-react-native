import { NativeModules, Platform } from 'react-native';
import type { AppGroupNotificationEntry } from './NotificationDB';

// The NSE appends to this queue from another process; the native side removes
// only the entries it returned, so a push arriving mid-drain is kept for next time.

const { AppGroupNotifications } = NativeModules as {
  AppGroupNotifications?: { getAndClear(): Promise<string> };
};

export async function getAndClearAppGroupNotifications(): Promise<AppGroupNotificationEntry[]> {
  if (Platform.OS !== 'ios' || !AppGroupNotifications) {
    return [];
  }
  try {
    const json = await AppGroupNotifications.getAndClear();
    const list = JSON.parse(json);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.warn('[AppGroupNotifications] getAndClear failed:', e);
    return [];
  }
}
