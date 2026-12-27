import { Text } from "../../../components/Text";
import { SegmentedControl } from "../../../components/SegmentedControl";
import { SettingsFormLayout } from "../../../components/SettingsFormLayout";
import { useTheme, type ChatTextSize, type ThemeMode } from "../../../theme/ThemeProvider";
import { SettingsSection } from "./SettingsSection";

export function PersonalAppearanceSettings() {
  const { themeMode, setThemeMode, chatTextSize, setChatTextSize } = useTheme();
  return (
    <SettingsFormLayout data-testid="personal-appearance-settings">
      <SettingsSection title="Appearance" description="Choose how Instafy looks on this device. Changes apply immediately.">
        <div className="max-w-sm">
          <Text id="appearance-theme-label" variant="bodyStrong" tone="primary" className="mb-2">Theme</Text>
          <SegmentedControl<ThemeMode>
            aria-labelledby="appearance-theme-label"
            value={themeMode}
            onChange={setThemeMode}
            size="sm"
            options={[
              { value: "system", label: "System", testId: "profile-preference-theme-system" },
              { value: "light", label: "Light", testId: "profile-preference-theme-light" },
              { value: "dark", label: "Dark", testId: "profile-preference-theme-dark" },
            ]}
          />
          <Text variant="body" tone="muted" className="mt-2">System follows your device’s light or dark appearance.</Text>
        </div>
        <div className="max-w-sm">
          <Text id="appearance-chat-size-label" variant="bodyStrong" tone="primary" className="mb-2">Chat text size</Text>
          <SegmentedControl<ChatTextSize>
            aria-labelledby="appearance-chat-size-label"
            value={chatTextSize}
            onChange={setChatTextSize}
            size="sm"
            options={[
              { value: "14", label: "14px (default)", testId: "profile-preference-chat-size-14" },
              { value: "16", label: "16px", testId: "profile-preference-chat-size-16" },
            ]}
          />
          <Text variant={chatTextSize === "16" ? "bodyLg" : "body"} tone="secondary" className="mt-2">
            Your messages and replies will look like this.
          </Text>
        </div>
      </SettingsSection>
    </SettingsFormLayout>
  );
}
