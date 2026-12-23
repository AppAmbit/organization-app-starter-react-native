import React from 'react';
import { Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { APPAMBIT_APP_KEY_ANDROID, APPAMBIT_APP_KEY_IOS } from '@env';
import { AppNavigator } from './src/navigation/AppNavigator';
import * as AppAmbit from 'appambit';
import * as PushNotifications from 'appambit-push-notifications';
import { NotificationsProvider } from './src/context/NotificationsContext';
import { AuthProvider } from './src/context/AuthContext';

function resolveAppKey(): string {
  const name = Platform.OS === 'ios' ? 'APPAMBIT_APP_KEY_IOS' : 'APPAMBIT_APP_KEY_ANDROID';
  const key = (Platform.OS === 'ios' ? APPAMBIT_APP_KEY_IOS : APPAMBIT_APP_KEY_ANDROID)?.trim();
  if (!key || key.startsWith('your-') || key.includes('app-key-here')) {
    throw new Error(
      `[AppAmbit] Missing app key: set ${name} in .env (copy .env.example) with the key ` +
      `of your ${Platform.OS} app from the AppAmbit dashboard, then restart Metro with --reset-cache.`,
    );
  }
  return key;
}

// Start once, at module load, before anything renders or queries the SDK.
AppAmbit.start(resolveAppKey());
PushNotifications.start();

function App(): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <AuthProvider>
        <NotificationsProvider>
          <AppNavigator />
        </NotificationsProvider>
      </AuthProvider>
    </SafeAreaProvider>
  );
}

export default App;
