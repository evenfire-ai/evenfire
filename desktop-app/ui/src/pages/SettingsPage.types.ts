import type {
  DesktopNotificationPermission,
  NotificationSettings,
  ThemeMode,
  Tone,
} from '@/uiTypes'
import type {
  UpdateNotificationPreferencesInput,
  UserNotificationPreferences,
} from '../../../src/types'

export type SettingsPageProps = {
  shortcutsFocusRequestId?: number
  notificationSettings: NotificationSettings
  desktopNotificationPermission: DesktopNotificationPermission
  themeMode: ThemeMode
  onNotify: (message: string, tone: Tone) => void
  onThemeModeChange: (themeMode: ThemeMode) => void
  onNotificationSoundVolumeChange: (volume: number) => void
  onPlayNotificationSoundPreview: (volume: number) => void
  onSaveNotificationSettings: (
    settings: NotificationSettings,
    options?: { requestDesktopPermission?: boolean }
  ) => Promise<DesktopNotificationPermission>
  channelNotificationPreferences: UserNotificationPreferences
  channelNotificationPreferencesLoading: boolean
  channelNotificationPreferencesSaving: boolean
  onSaveChannelNotificationPreferences: (next: UpdateNotificationPreferencesInput) => Promise<void>
}
