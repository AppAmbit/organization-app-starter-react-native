import AsyncStorage from '@react-native-async-storage/async-storage';
import type { NotificationPayload } from 'appambit-push-notifications';
import { getAndClearAppGroupNotifications } from './AppGroupNotifications';

export type NotificationSource = 'foreground' | 'background' | 'opened';

export interface StoredNotification {
  id: string;
  title: string | null;
  body: string | null;
  imageUrl: string | null;
  data: Record<string, string>;
  receivedAt: number;
  isRead: boolean;
  source: NotificationSource;
  dedupeKey: string;
}

export interface AppGroupNotificationEntry {
  title?: string;
  body?: string;
  imageUrl?: string;
  data?: Record<string, string>;
  receivedAt: string;
}

const STORAGE_KEY = '@notifications';
const MAX_STORED = 100;
// Without a notification_id, the same push can reach us through several paths
// (foreground + background events, headless task, iOS NSE queue). Entries with
// identical content inside this window are treated as the same push; outside it
// they are a genuinely repeated push and get their own entry.
const CONTENT_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

let cache: StoredNotification[] = [];
let queue: Promise<unknown> = Promise.resolve();
const listeners = new Set<(list: StoredNotification[]) => void>();

export function subscribe(listener: (list: StoredNotification[]) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function emit(): void {
  listeners.forEach((listener) => {
    try { listener(cache); } catch (e) { console.warn('[NotificationDB] listener failed:', e); }
  });
}

function normalizeData(data: Record<string, any> | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  Object.keys(data ?? {}).forEach((key) => {
    const value = (data as Record<string, any>)[key];
    if (value === null || value === undefined) { return; }
    result[key] = typeof value === 'string' ? value : JSON.stringify(value);
  });
  return result;
}

// Transport keys differ per platform/path (FCM, APNs, NSE) and must not affect identity.
function isTransportKey(key: string): boolean {
  return key === 'aps' || key.startsWith('google.') || key.startsWith('gcm.') || key === 'from' || key === 'collapse_key';
}

function notificationIdOf(data: Record<string, string>): string | null {
  const id = data.notification_id ?? data.notificationId;
  return id ? String(id) : null;
}

function buildDedupeKey(
  title: string | null,
  body: string | null,
  imageUrl: string | null,
  data: Record<string, string>,
): string {
  const id = notificationIdOf(data);
  if (id) { return `id:${id}`; }
  const sortedData = Object.keys(data)
    .filter((key) => !isTransportKey(key))
    .sort()
    .reduce<Record<string, string>>((acc, key) => {
      acc[key] = data[key];
      return acc;
    }, {});
  return `content:${JSON.stringify({ title, body, imageUrl, data: sortedData })}`;
}

function newId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

async function readStorage(): Promise<StoredNotification[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) { return []; }
    return parsed.map((n: StoredNotification) => {
      const data = normalizeData(n.data);
      return { ...n, data, dedupeKey: buildDedupeKey(n.title, n.body, n.imageUrl, data) };
    });
  } catch (e) {
    console.warn('[NotificationDB] read failed:', e);
    return cache;
  }
}

/**
 * Runs one operation at a time. Each operation re-reads storage first, because on
 * Android the headless task (and on iOS the NSE drain) may have written since the
 * last read, then writes the result back before the next operation starts.
 */
function runExclusive<T>(
  op: (list: StoredNotification[]) => { list: StoredNotification[]; changed: boolean; result: T },
): Promise<T> {
  const run = async (): Promise<T> => {
    const current = await readStorage();
    const { list, changed, result } = op(current);
    const next = list.slice(0, MAX_STORED);
    if (changed) {
      try {
        await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        console.warn('[NotificationDB] persist failed:', e);
      }
    }
    cache = next;
    emit();
    return result;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

function findDuplicate(
  list: StoredNotification[],
  dedupeKey: string,
  receivedAt: number,
  source: NotificationSource | 'appGroup',
): StoredNotification | undefined {
  if (dedupeKey.startsWith('id:') || source === 'opened') {
    // Opening a notification refers to one we already have, however old it is.
    return list.find((n) => n.dedupeKey === dedupeKey);
  }
  return list.find(
    (n) => n.dedupeKey === dedupeKey && Math.abs(n.receivedAt - receivedAt) <= CONTENT_DUPLICATE_WINDOW_MS,
  );
}

function upsert(
  list: StoredNotification[],
  fields: { title: string | null; body: string | null; imageUrl: string | null; data: Record<string, string> },
  source: NotificationSource,
  receivedAt: number,
  dedupeSource: NotificationSource | 'appGroup',
) {
  const dedupeKey = buildDedupeKey(fields.title, fields.body, fields.imageUrl, fields.data);
  const existing = findDuplicate(list, dedupeKey, receivedAt, dedupeSource);
  if (existing) {
    // A repeated delivery keeps its original date and read state; opening it marks it read.
    if (source === 'opened' && !existing.isRead) {
      return {
        list: list.map((n) => (n.id === existing.id ? { ...n, isRead: true } : n)),
        changed: true,
        result: undefined,
      };
    }
    return { list, changed: false, result: undefined };
  }
  const notification: StoredNotification = {
    id: newId(),
    ...fields,
    receivedAt,
    isRead: source === 'opened',
    source,
    dedupeKey,
  };
  const next = [notification, ...list].sort((a, b) => b.receivedAt - a.receivedAt);
  return { list: next, changed: true, result: undefined };
}

export function initDB(): Promise<void> {
  return reload();
}

export function reload(): Promise<void> {
  return runExclusive((list) => ({ list, changed: false, result: undefined }));
}

export function saveNotification(payload: NotificationPayload, source: NotificationSource): Promise<void> {
  const fields = {
    title: payload.title ?? null,
    body: payload.body ?? null,
    imageUrl: payload.imageUrl ?? null,
    data: normalizeData(payload.data),
  };
  return runExclusive((list) => upsert(list, fields, source, Date.now(), source));
}

export function saveAppGroupNotifications(entries: AppGroupNotificationEntry[]): Promise<void> {
  if (entries.length === 0) { return Promise.resolve(); }
  return runExclusive((initial) => {
    let list = initial;
    let changed = false;
    entries.forEach((entry) => {
      const fields = {
        title: entry.title ?? null,
        body: entry.body ?? null,
        imageUrl: entry.imageUrl ?? null,
        data: normalizeData(entry.data),
      };
      const receivedAt = Date.parse(entry.receivedAt) || Date.now();
      const r = upsert(list, fields, 'background', receivedAt, 'appGroup');
      list = r.list;
      changed = changed || r.changed;
    });
    return { list, changed, result: undefined };
  });
}

export function getAllNotifications(): StoredNotification[] {
  return cache;
}

export function markRead(id: string): Promise<void> {
  return runExclusive((list) => ({
    list: list.map((n) => (n.id === id ? { ...n, isRead: true } : n)),
    changed: list.some((n) => n.id === id && !n.isRead),
    result: undefined,
  }));
}

export function markAllRead(): Promise<void> {
  return runExclusive((list) => ({
    list: list.map((n) => ({ ...n, isRead: true })),
    changed: list.some((n) => !n.isRead),
    result: undefined,
  }));
}

/** Empties the history, including pushes the iOS NSE queued and the app has not drained yet. */
export async function clearAll(): Promise<void> {
  await getAndClearAppGroupNotifications();
  await runExclusive(() => ({ list: [], changed: true, result: undefined }));
}
