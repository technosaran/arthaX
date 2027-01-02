import { useEffect, useState, useCallback } from 'react';
import { View, Text, ScrollView, Switch, Alert, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  User,
  Moon,
  Sun,
  Globe,
  Bot,
  LogOut,
  Shield,
  Mail,
  TrendingUp,
  RefreshCw,
  Bell,
  Server,
} from 'lucide-react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useFinancial } from '../../context/FinancialContext';
import { Header } from '../../components/Header';
import { Card } from '../../components/Card';
import { Button } from '../../components/Button';
import { Badge } from '../../components/Badge';
import { getScrollBottomPadding } from '../../theme/platform';
import {
  fetchGmailSyncStatus,
  triggerGmailSync,
  fetchZerodhaStatus,
  triggerZerodhaSync,
  fetchEmailAlertSettings,
  updateEmailAlertSettings,
  triggerEmailAlertAction,
  fetchCalculationHealth,
  fetchSecurityStatus,
  revokeOtherSessions,
  WEB_API_BASE_URL,
} from '../../api/webApiClient';
import type {
  GmailSyncStatus,
  ZerodhaStatus,
  EmailAlertSettingsResponse,
  CalculationHealthResponse,
  MobileSecurityStatusResponse,
} from '../../api/webApiClientCore';

export const SettingsScreen = () => {
  const insets = useSafeAreaInsets();
  const { colors, isDark, toggleTheme } = useTheme();
  const { user, isDemoUser, signOut } = useAuth();
  const { isPrivacyMasked, togglePrivacyMask, refreshData } = useFinancial();

  const [gmailStatus, setGmailStatus] = useState<GmailSyncStatus | null>(null);
  const [zerodhaStatus, setZerodhaStatus] = useState<ZerodhaStatus | null>(null);
  const [emailAlerts, setEmailAlerts] = useState<EmailAlertSettingsResponse | null>(null);
  const [engineHealth, setEngineHealth] = useState<CalculationHealthResponse | null>(null);
  const [securityStatus, setSecurityStatus] = useState<MobileSecurityStatusResponse | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const loadCloudTelemetry = useCallback(async () => {
    if (isDemoUser || !user) return;
    const [gRes, zRes, eRes, hRes, sRes] = await Promise.all([
      fetchGmailSyncStatus(),
      fetchZerodhaStatus(),
      fetchEmailAlertSettings(),
      fetchCalculationHealth(),
      fetchSecurityStatus(),
    ]);
    if (gRes.ok && gRes.data) setGmailStatus(gRes.data);
    if (zRes.ok && zRes.data) setZerodhaStatus(zRes.data);
    if (eRes.ok && eRes.data) setEmailAlerts(eRes.data);
    if (hRes.ok && hRes.data) setEngineHealth(hRes.data);
    if (sRes.ok && sRes.data) setSecurityStatus(sRes.data);
  }, [isDemoUser, user]);

  useEffect(() => {
    loadCloudTelemetry();
  }, [loadCloudTelemetry]);

  const handleSyncGmail = async () => {
    setBusyAction('gmail');
    const res = await triggerGmailSync({ maxMessages: 30 });
    setBusyAction(null);
    if (!res.ok) {
      Alert.alert('Gmail Sync', res.error || 'Unable to sync Gmail.');
      return;
    }
    await Promise.all([loadCloudTelemetry(), refreshData()]);
    Alert.alert('Gmail Sync Complete', res.data?.message || 'Statements and alerts synced.');
  };

  const handleSyncZerodha = async () => {
    setBusyAction('zerodha');
    const res = await triggerZerodhaSync();
    setBusyAction(null);
    if (!res.ok) {
      Alert.alert('Zerodha Sync', res.error || 'Unable to sync Zerodha.');
      return;
    }
    await Promise.all([loadCloudTelemetry(), refreshData()]);
    Alert.alert('Zerodha Sync Complete', res.data?.message || 'Portfolio synced.');
  };

  const handleToggleEmailAlerts = async (enabled: boolean) => {
    setBusyAction('email_toggle');
    const res = await updateEmailAlertSettings({ enabled });
    setBusyAction(null);
    if (!res.ok || !res.data) {
      Alert.alert('Email Alerts', res.error || 'Failed to update alert preference.');
      return;
    }
    setEmailAlerts((prev) => (prev ? { ...prev, preferences: res.data!.preferences } : prev));
  };

  const handleSendTestEmail = async () => {
    setBusyAction('email_test');
    const res = await triggerEmailAlertAction('send_test');
    setBusyAction(null);
    if (!res.ok) {
      Alert.alert('Email Alerts', res.error || 'Could not send test email.');
      return;
    }
    Alert.alert('Email Sent', 'Test notification dispatched via Resend.');
  };

  const handleSignOut = () => {
    Alert.alert('Sign Out', 'Are you sure you want to log out?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log Out', style: 'destructive', onPress: () => signOut() },
    ]);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header title="Settings" subtitle="Preferences & Automations" />

      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: getScrollBottomPadding(insets.bottom) }}
        showsVerticalScrollIndicator={false}
      >
        {/* User Profile Card */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <View
              style={{
                width: 52,
                height: 52,
                borderRadius: 26,
                backgroundColor: colors.primaryGlow,
                borderWidth: 1.5,
                borderColor: colors.primary,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <User size={26} color={colors.primary} />
            </View>

            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 17, fontWeight: '800', color: colors.text }}>
                {user?.user_metadata?.full_name || (isDemoUser ? 'Demo Account' : 'ArthaX Member')}
              </Text>
              <Text style={{ fontSize: 13, color: colors.textSecondary, marginTop: 2 }}>
                {user?.email || (isDemoUser ? 'demo@arthax.finance' : 'Connected')}
              </Text>
            </View>

            {isDemoUser && (
              <Badge label="Demo" variant="warning" size="sm" />
            )}
          </View>
        </Card>

        {/* Appearance & Preferences */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textMuted, textTransform: 'uppercase', marginBottom: 8, letterSpacing: 0.5 }}>
          Preferences
        </Text>
        <Card style={{ marginBottom: 20, padding: 0 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              {isDark ? <Moon size={20} color={colors.primary} /> : <Sun size={20} color={colors.warning} />}
              <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>
                Dark Theme
              </Text>
            </View>
            <Switch
              value={isDark}
              onValueChange={toggleTheme}
              trackColor={{ false: colors.border, true: colors.primary }}
              thumbColor="#ffffff"
              ios_backgroundColor={colors.border}
              accessibilityLabel="Toggle dark theme"
            />
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Shield size={20} color={colors.primary} />
              <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>
                Privacy Mask Mode
              </Text>
            </View>
            <Switch
              value={isPrivacyMasked}
              onValueChange={togglePrivacyMask}
              trackColor={{ false: colors.border, true: colors.primary }}
              thumbColor="#ffffff"
              ios_backgroundColor={colors.border}
              accessibilityLabel="Toggle privacy mask mode"
            />
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Globe size={20} color={colors.textSecondary} />
              <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>
                Currency Standard
              </Text>
            </View>
            <Text style={{ fontSize: 14, fontWeight: '700', color: colors.primary }}>
              ₹ INR (Indian Rupee)
            </Text>
          </View>
        </Card>

        {/* Connected Automations & Cloud Sync */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textMuted, textTransform: 'uppercase', marginBottom: 8, letterSpacing: 0.5 }}>
          Integrations &amp; Cloud Sync
        </Text>
        <Card style={{ marginBottom: 20, padding: 0 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 }}>
              <Mail size={20} color="#f59e0b" />
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>Gmail Auto-Sync</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {gmailStatus?.connected
                    ? `${gmailStatus.email || 'Connected'} • ${gmailStatus.syncStatus || 'READY'}`
                    : isDemoUser
                      ? 'Sign in for Gmail statements & alerts'
                      : 'Statements & bank alert emails'}
                </Text>
              </View>
            </View>
            <TouchableOpacity
              onPress={handleSyncGmail}
              disabled={busyAction !== null}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: colors.primaryGlow }}
            >
              {busyAction === 'gmail' ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <RefreshCw size={13} color={colors.primary} />
              )}
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>Sync</Text>
            </TouchableOpacity>
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 }}>
              <TrendingUp size={20} color="#10b981" />
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>Zerodha Kite</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {zerodhaStatus?.connected
                    ? 'Connected • Sync stocks, MF, bonds & F&O'
                    : isDemoUser
                      ? 'Sign in for broker sync'
                      : 'Configure API keys in Web Vault'}
                </Text>
              </View>
            </View>
            <TouchableOpacity
              onPress={handleSyncZerodha}
              disabled={busyAction !== null}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: colors.primaryGlow }}
            >
              {busyAction === 'zerodha' ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <RefreshCw size={13} color={colors.primary} />
              )}
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>Sync</Text>
            </TouchableOpacity>
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 }}>
              <Bell size={20} color="#a855f7" />
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>Email Digests (Resend)</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {emailAlerts
                    ? emailAlerts.configured
                      ? `Active for ${emailAlerts.recipientEmail || 'account email'}`
                      : 'Resend server key not configured'
                    : 'Budget, card due & anomaly alerts'}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <TouchableOpacity
                onPress={handleSendTestEmail}
                disabled={busyAction !== null}
                style={{ paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}
              >
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textSecondary }}>
                  {busyAction === 'email_test' ? '...' : 'Test'}
                </Text>
              </TouchableOpacity>
              <Switch
                value={Boolean(emailAlerts?.preferences?.enabled)}
                onValueChange={handleToggleEmailAlerts}
                disabled={busyAction !== null || isDemoUser}
                trackColor={{ false: colors.border, true: colors.primary }}
                thumbColor="#ffffff"
                ios_backgroundColor={colors.border}
                accessibilityLabel="Toggle email alert digests"
              />
            </View>
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Bot size={20} color="#22c55e" />
              <View>
                <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>Telegram Bot</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>@Artha_X_bot • Configure in Web Vault</Text>
              </View>
            </View>
            <Badge label="Web Sync" variant="primary" size="sm" />
          </View>
        </Card>

        {/* Database & Cloud Security */}
        <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textMuted, textTransform: 'uppercase', marginBottom: 8, letterSpacing: 0.5 }}>
          System &amp; Security
        </Text>
        <Card style={{ marginBottom: 24, padding: 16, gap: 14 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <Shield size={20} color={colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>
                Supabase PostgreSQL with RLS
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                Per-account isolation &amp; encrypted credential storage
              </Text>
            </View>
            <Badge label="Connected" variant="credit" size="sm" />
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Server size={20} color="#38bdf8" />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>
                Cloud Calculation Service
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                {WEB_API_BASE_URL}
              </Text>
            </View>
            <Badge
              label={engineHealth?.healthy ? 'Python Ready' : isDemoUser ? 'Demo' : engineHealth?.status || 'Checking'}
              variant={engineHealth?.healthy ? 'credit' : 'neutral'}
              size="sm"
            />
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.border }}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>
                Security &amp; Active Sessions
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                {securityStatus?.mfaEnrolled ? 'MFA Enrolled' : 'Single-Factor Session'} • {securityStatus?.aal || 'aal1'}
              </Text>
            </View>
            <TouchableOpacity
              disabled={busyAction !== null || isDemoUser}
              onPress={async () => {
                setBusyAction('revoke_sessions');
                const res = await revokeOtherSessions();
                setBusyAction(null);
                if (!res.ok) {
                  Alert.alert('Session Revocation', res.error || 'Failed to revoke other sessions.');
                  return;
                }
                Alert.alert('Sessions Revoked', 'Other signed-in devices have been signed out.');
                void loadCloudTelemetry();
              }}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary }}>
                {busyAction === 'revoke_sessions' ? '...' : 'Sign Out Others'}
              </Text>
            </TouchableOpacity>
          </View>
        </Card>

        {/* Sign Out Button */}
        <Button
          title={isDemoUser ? 'Exit Demo Mode' : 'Sign Out'}
          variant="danger"
          onPress={handleSignOut}
          icon={<LogOut size={18} color="#ffffff" />}
          size="lg"
        />
      </ScrollView>
    </View>
  );
};
