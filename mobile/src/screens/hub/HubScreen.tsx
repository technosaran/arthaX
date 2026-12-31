import { useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, TextInput, Alert, ActivityIndicator } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  PieChart,
  Bot,
  Zap,
  Target,
  Plus,
  Scale,
  AlertTriangle,
  ArrowRight,
  Clock,
  TrendingUp,
  TrendingDown,
  FileCheck,
  Sparkles,
  RefreshCw,
  Mail,
} from 'lucide-react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useFinancial } from '../../context/FinancialContext';
import { askAiAdvisor, triggerGmailSync, triggerZerodhaSync } from '../../api/webApiClient';
import { Header } from '../../components/Header';
import { Card } from '../../components/Card';
import { CurrencyText } from '../../components/CurrencyText';
import { Badge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { BottomSheetModal } from '../../components/BottomSheetModal';
import { COMPACT_HIT_SLOP, getScrollBottomPadding, MONO_FONT, NUMERIC_KEYBOARD } from '../../theme/platform';

export const HubScreen = () => {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const { isDemoUser } = useAuth();
  const {
    goals,
    addNewGoal,
    cashFlow,
    budgetPacing,
    taxHarvesting,
    reconciliation,
    reconciliationIssues,
    notifications,
    unreadNotificationCount,
    forecastMilestones,
    forecastSource,
    resolveReconciliationIssue,
    markNotificationRead,
    markAllNotificationsRead,
    budgets,
    familyMembersCount,
    isPrivacyMasked,
    refreshData,
  } = useFinancial();

  const [goalModalVisible, setGoalModalVisible] = useState(false);

  // AI Financial Advisor state
  const [aiQuestion, setAiQuestion] = useState('');
  const [aiAnswer, setAiAnswer] = useState<string | null>(null);
  const [aiSources, setAiSources] = useState<Array<{ id: string; title: string; source: string }>>([]);
  const [aiSimulation, setAiSimulation] = useState<{
    scenarioLabel?: string;
    baseline?: { immediate_net_worth?: number };
    simulated?: { immediate_net_worth?: number; monthly_surplus?: number };
    delta?: { immediate_net_worth_delta?: number; horizon_net_worth_delta?: number };
  } | null>(null);
  const [aiMode, setAiMode] = useState<string | null>(null);
  const [isAskingAi, setIsAskingAi] = useState(false);
  const [syncingTarget, setSyncingTarget] = useState<'gmail' | 'zerodha' | null>(null);

  // New Goal Form
  const [goalTitle, setGoalTitle] = useState('');
  const [goalTarget, setGoalTarget] = useState('');
  const [goalCurrent, setGoalCurrent] = useState('');
  const [goalDeadline, setGoalDeadline] = useState('');

  const nowDate = new Date();
  const fyStartYear = nowDate.getMonth() >= 3 ? nowDate.getFullYear() : nowDate.getFullYear() - 1;
  const fyLabel = `FY ${String(fyStartYear).slice(-2)}-${String(fyStartYear + 1).slice(-2)}`;

  const handleCreateGoal = async () => {
    const target = parseFloat(goalTarget);
    const curr = parseFloat(goalCurrent || '0');
    if (!goalTitle.trim() || !Number.isFinite(target) || target <= 0) {
      Alert.alert('Required Fields', 'Please enter a goal title and target amount greater than 0.');
      return;
    }

    const res = await addNewGoal({
      title: goalTitle.trim(),
      targetAmount: target,
      currentAmount: Number.isFinite(curr) && curr >= 0 ? curr : 0,
      category: 'EMERGENCY',
      deadline: goalDeadline.trim() || '2027-12-31',
    });

    if (res && !res.success) {
      Alert.alert('Goal Error', res.error || 'Failed to save savings goal.');
      return;
    }

    setGoalModalVisible(false);
    setGoalTitle('');
    setGoalTarget('');
    setGoalCurrent('');
    setGoalDeadline('');
    Alert.alert('Goal Added', `Created target for ${goalTitle.trim()}`);
  };

  const handleAskAi = async () => {
    const trimmed = aiQuestion.trim();
    if (trimmed.length < 2) {
      Alert.alert('Enter a Question', 'Ask about your spending, runway, tax harvesting, or portfolio.');
      return;
    }
    setIsAskingAi(true);
    const res = await askAiAdvisor(trimmed, true);
    setIsAskingAi(false);
    if (!res.ok || !res.data) {
      Alert.alert('AI Advisor', res.error || 'Could not reach ArthaX AI right now.');
      return;
    }
    setAiAnswer(res.data.answer);
    setAiSources(Array.isArray(res.data.sources) ? res.data.sources : []);
    setAiSimulation((res.data.simulation as typeof aiSimulation) || null);
    setAiMode(res.data.mode);
  };

  const handleCloudSync = async (target: 'gmail' | 'zerodha') => {
    setSyncingTarget(target);
    if (target === 'gmail') {
      const res = await triggerGmailSync({ maxMessages: 30 });
      setSyncingTarget(null);
      if (!res.ok) {
        Alert.alert('Gmail Sync', res.error || 'Failed to sync Gmail statements and alerts.');
        return;
      }
      await refreshData();
      Alert.alert('Gmail Sync Complete', res.data?.message || 'Statements and bank alerts synced.');
      return;
    }

    const res = await triggerZerodhaSync();
    setSyncingTarget(null);
    if (!res.ok) {
      Alert.alert('Zerodha Sync', res.error || 'Failed to sync Zerodha portfolio.');
      return;
    }
    await refreshData();
    Alert.alert(
      'Zerodha Sync Complete',
      res.data?.message || 'Synced stocks, mutual funds, bonds, and F&O.'
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header
        title="Intelligence Hub"
        subtitle="Cash Flow, Tax, Budgets & Family"
      />

      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: getScrollBottomPadding(insets.bottom) }}
        showsVerticalScrollIndicator={false}
      >
        {/* Workspace Telemetry Banner */}
        <View
          style={{
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
            backgroundColor: colors.card,
            borderRadius: 14,
            paddingHorizontal: 14,
            paddingVertical: 10,
            marginBottom: 16,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text style={{ fontSize: 13, fontWeight: '700', color: colors.text }}>
            Personal &amp; Family Vault
          </Text>
          <Badge label={`${familyMembersCount} Family ${familyMembersCount === 1 ? 'Member' : 'Members'}`} variant="primary" size="sm" />
        </View>

        {/* 1. Cash Flow Analytics (Income vs Expenses) */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
              Monthly Cash Flow (Inflow vs Outflow)
            </Text>
            <Badge
              label={`${cashFlow.savingsRate >= 0 ? '+' : ''}${cashFlow.savingsRate}% Saved`}
              variant={cashFlow.savingsRate >= 0 ? 'credit' : 'debit'}
              size="sm"
            />
          </View>

          <View style={{ flexDirection: 'row', gap: 10, marginBottom: 14 }}>
            <View style={{ flex: 1, backgroundColor: 'rgba(16, 185, 129, 0.08)', borderRadius: 14, padding: 12, borderWidth: 1, borderColor: 'rgba(16, 185, 129, 0.2)' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <TrendingUp size={16} color={colors.credit} />
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textSecondary }}>GENUINE INFLOW</Text>
              </View>
              <CurrencyText amount={cashFlow.genuineIncome} style={{ fontSize: 18, fontWeight: '800', color: colors.credit, marginTop: 4 }} />
              <Text style={{ fontSize: 10, color: colors.textMuted, marginTop: 2 }}>Salary & Dividends</Text>
            </View>

            <View style={{ flex: 1, backgroundColor: 'rgba(244, 63, 94, 0.08)', borderRadius: 14, padding: 12, borderWidth: 1, borderColor: 'rgba(244, 63, 94, 0.2)' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <TrendingDown size={16} color={colors.debit} />
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textSecondary }}>GENUINE OUTFLOW</Text>
              </View>
              <CurrencyText amount={cashFlow.genuineExpense} style={{ fontSize: 18, fontWeight: '800', color: colors.debit, marginTop: 4 }} />
              <Text style={{ fontSize: 10, color: colors.textMuted, marginTop: 2 }}>Living & Lifestyle</Text>
            </View>
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
            <View>
              <Text style={{ fontSize: 12, color: colors.textSecondary, fontWeight: '600' }}>NET MONTHLY SURPLUS</Text>
              {cashFlow.internalTransfersTotal > 0 && (
                <Text style={{ fontSize: 10, color: colors.textMuted }}>
                  (Excluded {isPrivacyMasked ? '₹••••••' : `₹${cashFlow.internalTransfersTotal.toLocaleString('en-IN')}`} internal transfers)
                </Text>
              )}
            </View>
            <CurrencyText amount={cashFlow.netSurplus} colored showSign style={{ fontSize: 16, fontWeight: '800' }} />
          </View>
        </Card>

        {/* 2. Monthly Budget & Burn Health */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <PieChart size={18} color={colors.primary} />
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                Category Spend Limits
              </Text>
            </View>
            <Badge
              label={
                budgetPacing.status === 'UNAVAILABLE'
                  ? 'Unavailable'
                  : budgetPacing.status === 'SAFE'
                    ? 'Under Paced'
                    : budgetPacing.status === 'ON_TRACK'
                      ? 'On Track'
                      : budgetPacing.status === 'OVERPACING'
                        ? 'Over Pacing'
                        : 'Budget Exceeded'
              }
              variant={
                budgetPacing.status === 'UNAVAILABLE'
                  ? 'warning'
                  : budgetPacing.status === 'SAFE'
                    ? 'credit'
                    : budgetPacing.status === 'ON_TRACK'
                      ? 'primary'
                      : budgetPacing.status === 'OVERPACING'
                        ? 'warning'
                        : 'debit'
              }
              size="sm"
            />
          </View>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: 14 }}>
            <View>
              <Text style={{ fontSize: 11, color: colors.textSecondary, textTransform: 'uppercase' }}>Spent this month</Text>
              <CurrencyText amount={budgetPacing.spent} style={{ fontSize: 24, fontWeight: '900', marginTop: 2 }} />
            </View>
            <Text style={{ fontSize: 13, color: colors.textMuted, fontWeight: '600' }}>
              of <CurrencyText amount={budgetPacing.limit} style={{ fontSize: 13, color: colors.textSecondary }} />
            </Text>
          </View>

          {/* Progress Bar */}
          <View style={{ height: 8, backgroundColor: colors.border, borderRadius: 4, overflow: 'hidden', marginVertical: 12 }}>
            <View
              style={{
                width: `${Math.min(100, budgetPacing.utilizationPercentage)}%`,
                backgroundColor: budgetPacing.status === 'EXCEEDED' ? colors.debit : budgetPacing.status === 'OVERPACING' ? '#f59e0b' : colors.primary,
                height: '100%',
                borderRadius: 4,
              }}
            />
          </View>

          {/* Pacing Alert if available */}
          {budgetPacing.alertMessage && (
            <View
              style={{
                backgroundColor:
                  budgetPacing.status === 'EXCEEDED'
                    ? 'rgba(244, 63, 94, 0.08)'
                    : budgetPacing.status === 'OVERPACING'
                      ? 'rgba(245, 158, 11, 0.08)'
                      : 'rgba(16, 185, 129, 0.08)',
                padding: 10,
                borderRadius: 10,
                marginBottom: 12,
                borderWidth: 1,
                borderColor:
                  budgetPacing.status === 'EXCEEDED'
                    ? 'rgba(244, 63, 94, 0.25)'
                    : budgetPacing.status === 'OVERPACING'
                      ? 'rgba(245, 158, 11, 0.25)'
                      : 'rgba(16, 185, 129, 0.2)',
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  color:
                    budgetPacing.status === 'EXCEEDED'
                      ? colors.debit
                      : budgetPacing.status === 'OVERPACING'
                        ? '#f59e0b'
                        : colors.credit,
                  fontWeight: '600',
                }}
              >
                Day {budgetPacing.daysPassedInMonth} of {budgetPacing.totalDaysInMonth}: {budgetPacing.alertMessage}
              </Text>
            </View>
          )}

          {/* Category Breakdown */}
          {budgets.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 8 }}>
              No monthly category budgets configured yet.
            </Text>
          ) : (
            budgets.map((cat) => (
              <View key={cat.id} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: cat.color }} />
                  <Text style={{ fontSize: 13, color: colors.text, fontWeight: '600' }}>{cat.name}</Text>
                </View>
                <Text style={{ fontSize: 13, color: colors.textSecondary, fontWeight: '700' }}>
                  <CurrencyText amount={cat.spent} style={{ fontSize: 13 }} /> / <CurrencyText amount={cat.limit} style={{ fontSize: 13, color: colors.textMuted }} />
                </Text>
              </View>
            ))
          )}
        </Card>

        {/* 3. Bank Statement Balance Reconciliation Checksum */}
        <Card style={{ marginBottom: 20, padding: 18, borderColor: reconciliation.source === 'UNAVAILABLE' ? 'rgba(245, 158, 11, 0.35)' : reconciliation.isBalanced ? 'rgba(59, 130, 246, 0.3)' : 'rgba(239, 68, 68, 0.5)', borderWidth: 1.5 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <FileCheck size={18} color="#3b82f6" />
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                Statement Reconciliation
              </Text>
            </View>
            <Badge
              label={
                reconciliation.source === 'UNAVAILABLE'
                  ? 'Unavailable'
                  : reconciliation.isBalanced
                    ? 'Checksum Verified ✓'
                    : reconciliation.variance !== null && !isPrivacyMasked
                      ? `Variance ₹${reconciliation.variance}`
                      : reconciliation.reconciliationStatus || 'Discrepancy'
              }
              variant={reconciliation.source === 'UNAVAILABLE' ? 'warning' : reconciliation.isBalanced ? 'credit' : 'debit'}
              size="sm"
            />
          </View>

          <View style={{ backgroundColor: colors.background, borderRadius: 14, padding: 12, borderWidth: 1, borderColor: colors.border }}>
            {reconciliation.source === 'UNAVAILABLE' ? (
              <Text style={{ fontSize: 12, color: colors.textSecondary, lineHeight: 18 }}>
                No server statement reconciliation synced yet. Upload or sync a bank statement to verify balance checksums.
              </Text>
            ) : reconciliation.source === 'DEMO' ? (
              <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.textSecondary, lineHeight: 20 }}>
                Opening Balance: {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.openingBalance.toLocaleString('en-IN')}`}{'\n'}
                + Total Credits: {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.totalCredits.toLocaleString('en-IN')}`}{'\n'}
                - Total Debits:  {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.totalDebits.toLocaleString('en-IN')}`}{'\n'}
                = Calculated:    {isPrivacyMasked ? '₹••••••' : reconciliation.expectedClosing !== null ? `₹${reconciliation.expectedClosing.toLocaleString('en-IN')}` : 'Unavailable'}{'\n'}
                Actual Closing:  {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.closingBalance.toLocaleString('en-IN')}`} ({reconciliation.isBalanced ? 'Balanced 0.00' : isPrivacyMasked ? 'Delta Hidden' : reconciliation.variance !== null ? `Delta: ${reconciliation.variance}` : 'Delta Unavailable'})
              </Text>
            ) : (
              <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.textSecondary, lineHeight: 20 }}>
                Opening Balance: {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.openingBalance.toLocaleString('en-IN')}`}{'\n'}
                + Total Credits: {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.totalCredits.toLocaleString('en-IN')}`}{'\n'}
                - Total Debits:  {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.totalDebits.toLocaleString('en-IN')}`}{'\n'}
                = Calculated:    {isPrivacyMasked ? '₹••••••' : reconciliation.expectedClosing !== null ? `₹${reconciliation.expectedClosing.toLocaleString('en-IN')}` : 'Unavailable (server summary omitted)'}{'\n'}
                Actual Closing:  {isPrivacyMasked ? '₹••••••' : `₹${reconciliation.closingBalance.toLocaleString('en-IN')}`}{'\n'}
                Variance:        {isPrivacyMasked ? '₹••••••' : reconciliation.variance !== null ? `₹${reconciliation.variance.toLocaleString('en-IN')}` : 'Unavailable'}{'\n'}
                Server Status:   {reconciliation.reconciliationStatus || 'RECONCILED'}
                {reconciliation.reconciliationError ? `\nNote: ${reconciliation.reconciliationError}` : ''}
              </Text>
            )}
          </View>

          {reconciliationIssues.filter((iss) => iss.status === 'OPEN').length > 0 && (
            <View style={{ marginTop: 12, gap: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.text }}>
                Open Reconciliation Issues ({reconciliationIssues.filter((iss) => iss.status === 'OPEN').length})
              </Text>
              {reconciliationIssues.filter((iss) => iss.status === 'OPEN').slice(0, 4).map((iss) => (
                <View
                  key={iss.id}
                  style={{
                    padding: 10,
                    borderRadius: 12,
                    backgroundColor: colors.background,
                    borderWidth: 1,
                    borderColor: colors.border,
                    gap: 6,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.text }}>{iss.title}</Text>
                  <Text style={{ fontSize: 11, color: colors.textSecondary }}>{iss.description}</Text>
                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 2 }}>
                    <TouchableOpacity
                      onPress={() => void resolveReconciliationIssue(iss.id, 'RESOLVE')}
                      style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: 'rgba(16,185,129,0.15)' }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '700', color: colors.credit }}>Resolve</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => void resolveReconciliationIssue(iss.id, 'DISMISS')}
                      style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }}>Dismiss</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ))}
            </View>
          )}
        </Card>

        {/* 3B. 1/3/5/10-Year Net Worth Forecast (Assumptions vs Observed) */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
              1 / 3 / 5 / 10-Yr Forecast
            </Text>
            <Badge
              label={forecastSource === 'SERVER_AFCE' ? 'AFCE Model' : forecastSource === 'DEMO' ? 'Demo' : 'AFCE Unavailable'}
              variant={forecastSource === 'UNAVAILABLE' ? 'warning' : 'primary'}
              size="sm"
            />
          </View>
          <Text style={{ fontSize: 11, color: colors.textMuted, marginBottom: 12 }}>
            {forecastSource === 'UNAVAILABLE'
              ? 'Python AFCE forecast service is temporarily unavailable. Connect to server to load authoritative projections.'
              : 'Assumption: 12% nominal return / 6% inflation on current surplus. Not guaranteed.'}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {forecastMilestones.map((m) => (
              <View
                key={m.year}
                style={{
                  flex: 1,
                  minWidth: '45%',
                  padding: 10,
                  borderRadius: 12,
                  backgroundColor: colors.background,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textMuted }}>
                  {m.year} Year{m.year > 1 ? 's' : ''}
                </Text>
                <CurrencyText amount={m.realWealth} style={{ fontSize: 15, fontWeight: '800', color: colors.primary, marginTop: 2 }} />
                <Text style={{ fontSize: 10, color: colors.textMuted, marginTop: 2 }}>
                  Nominal: {isPrivacyMasked ? '₹••••••' : `₹${Math.round(m.nominalWealth).toLocaleString('en-IN')}`}
                </Text>
              </View>
            ))}
          </View>
        </Card>

        {/* 3C. In-App Notifications */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
              Alerts &amp; Reminders ({unreadNotificationCount} unread)
            </Text>
            {unreadNotificationCount > 0 && (
              <TouchableOpacity onPress={() => void markAllNotificationsRead()}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>Mark all read</Text>
              </TouchableOpacity>
            )}
          </View>
          {notifications.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.textMuted }}>
              No active notifications.
            </Text>
          ) : (
            <View style={{ gap: 8 }}>
              {notifications.slice(0, 5).map((n) => (
                <TouchableOpacity
                  key={n.id}
                  onPress={() => void markNotificationRead(n.id)}
                  style={{
                    padding: 10,
                    borderRadius: 12,
                    backgroundColor: colors.background,
                    borderWidth: 1,
                    borderColor: n.is_read ? colors.border : colors.primary,
                    opacity: n.is_read ? 0.7 : 1,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.text }}>{n.title}</Text>
                  <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 2 }}>{n.message}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </Card>

        {/* 4. Savings Goals & Milestones */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Target size={18} color="#38bdf8" />
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                Savings Goals ({goals.length})
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => setGoalModalVisible(true)}
              hitSlop={COMPACT_HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel="Create new savings goal"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                backgroundColor: 'rgba(56, 189, 248, 0.15)',
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 12,
              }}
            >
              <Plus size={14} color="#38bdf8" />
              <Text style={{ fontSize: 12, fontWeight: '700', color: '#38bdf8', marginLeft: 4 }}>
                New Goal
              </Text>
            </TouchableOpacity>
          </View>

          <View style={{ gap: 14 }}>
            {goals.map((g) => {
              const pct = g.targetAmount > 0 ? Math.min(100, Math.max(0, (g.currentAmount / g.targetAmount) * 100)) : 0;

              return (
                <View key={g.id} style={{ backgroundColor: colors.background, padding: 14, borderRadius: 16, borderWidth: 1, borderColor: colors.border }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ fontSize: 14, fontWeight: '800', color: colors.text }}>{g.title}</Text>
                    <Badge label={`${pct.toFixed(0)}%`} size="sm" variant={pct >= 80 ? 'credit' : 'primary'} />
                  </View>

                  <View style={{ height: 6, backgroundColor: colors.border, borderRadius: 3, overflow: 'hidden', marginVertical: 10 }}>
                    <View style={{ width: `${pct}%`, backgroundColor: pct >= 80 ? colors.primary : '#38bdf8', height: '100%', borderRadius: 3 }} />
                  </View>

                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ fontSize: 12, color: colors.textSecondary }}>
                      <CurrencyText amount={g.currentAmount} style={{ fontSize: 12, fontWeight: '700', color: colors.text }} /> of <CurrencyText amount={g.targetAmount} style={{ fontSize: 12 }} />
                    </Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <Clock size={12} color={colors.textMuted} />
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>{g.deadline}</Text>
                    </View>
                  </View>
                </View>
              );
            })}
          </View>
        </Card>

        {/* 5. Tax Harvesting & Capital Gains (AFCE) */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Scale size={18} color="#f59e0b" />
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                Capital Gains Tax ({fyLabel})
              </Text>
            </View>
            <Badge label="Section 112A" variant="warning" size="sm" />
          </View>

          <View style={{ flexDirection: 'row', gap: 12, marginTop: 14 }}>
            <View style={{ flex: 1, backgroundColor: colors.background, padding: 12, borderRadius: 14, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ fontSize: 11, color: colors.textSecondary, fontWeight: '600' }}>LTCG Realized</Text>
              <CurrencyText amount={taxHarvesting.ltcgRealized} style={{ fontSize: 16, fontWeight: '800', color: colors.credit, marginTop: 2 }} />
              <Text style={{ fontSize: 10, color: colors.textMuted, marginTop: 2 }}>
                {isPrivacyMasked ? '₹••k' : `₹${(taxHarvesting.ltcgExemptionRemaining / 1000).toFixed(0)}k`} Exemption Left
              </Text>
            </View>

            <View style={{ flex: 1, backgroundColor: colors.background, padding: 12, borderRadius: 14, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ fontSize: 11, color: colors.textSecondary, fontWeight: '600' }}>Estimated Tax</Text>
              <CurrencyText amount={taxHarvesting.estimatedTaxPayable} style={{ fontSize: 16, fontWeight: '800', color: taxHarvesting.estimatedTaxPayable > 0 ? colors.debit : colors.primary, marginTop: 2 }} />
              <Text style={{ fontSize: 10, color: colors.credit, marginTop: 2 }}>
                {taxHarvesting.estimatedTaxPayable === 0 ? '₹0 Owed (Under Cap)' : 'Capital Gains + Slab Tax'}
              </Text>
            </View>
          </View>

          {taxHarvesting.taxLossHarvestingPotential > 0 && (
            <TouchableOpacity
              onPress={() => Alert.alert(
                'Tax Loss Harvesting Candidates',
                (isPrivacyMasked
                  ? taxHarvesting.harvestingCandidates.map(c => `${c.name}: Unrealized loss hidden (Privacy Mode)`)
                  : taxHarvesting.harvestingCandidates.map(c => `${c.name}: Unrealized loss of ₹${c.unrealizedLoss.toLocaleString('en-IN')}`)
                ).join('\n') +
                '\n\nHarvesting these positions will offset taxable short/long-term capital gains under IT Act Section 112A provisions.'
              )}
              style={{
                marginTop: 14,
                backgroundColor: 'rgba(245, 158, 11, 0.1)',
                padding: 12,
                borderRadius: 12,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderWidth: 1,
                borderColor: 'rgba(245, 158, 11, 0.25)',
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                <AlertTriangle size={16} color="#f59e0b" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#f59e0b' }}>
                  Harvestable Unrealized Loss: {isPrivacyMasked ? '₹••••••' : `₹${Math.round(taxHarvesting.taxLossHarvestingPotential).toLocaleString('en-IN')}`}
                </Text>
              </View>
              <ArrowRight size={14} color="#f59e0b" />
            </TouchableOpacity>
          )}
        </Card>

        {/* 6. ArthaX AI Advisor (Vercel Gemini + Live RAG) */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Sparkles size={18} color="#a855f7" />
              <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                ArthaX AI Advisor
              </Text>
            </View>
            <Badge
              label={isDemoUser ? 'Live Only' : aiMode === 'gemini_rag' ? 'Gemini RAG' : 'Cloud AI'}
              variant={isDemoUser ? 'warning' : 'primary'}
              size="sm"
            />
          </View>

          <Text style={{ fontSize: 12, color: colors.textSecondary, marginBottom: 10 }}>
            Ask about your cashflow, tax harvesting, credit card spend, or investments.
          </Text>

          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              {[
                { label: 'Savings Rate', prompt: 'Analyze my current monthly savings rate and top expenses' },
                { label: '10Y SIP What-If', prompt: 'What happens if I invest ₹25,000 monthly for 10 years?' },
                { label: 'Runway', prompt: 'How many months is my emergency liquidity runway?' },
                { label: 'Tax Harvest', prompt: 'How much can I harvest under Section 112A?' },
              ].map((preset) => (
                <TouchableOpacity
                  key={preset.label}
                  onPress={() => setAiQuestion(preset.prompt)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.background,
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textSecondary }}>{preset.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </ScrollView>

          <TextInput
            placeholder="e.g. How much can I harvest under Section 112A?"
            placeholderTextColor={colors.textMuted}
            value={aiQuestion}
            onChangeText={setAiQuestion}
            multiline
            style={{
              backgroundColor: colors.background,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 12,
              padding: 12,
              color: colors.text,
              minHeight: 54,
              marginBottom: 10,
            }}
          />

          <Button
            title={isAskingAi ? 'Analyzing Vault...' : 'Ask ArthaX AI'}
            variant="primary"
            onPress={handleAskAi}
            disabled={isAskingAi}
            icon={isAskingAi ? <ActivityIndicator size="small" color="#ffffff" /> : <Sparkles size={16} color="#ffffff" />}
          />

          {aiAnswer && (
            <View
              style={{
                marginTop: 12,
                padding: 12,
                borderRadius: 12,
                backgroundColor: colors.background,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ fontSize: 13, lineHeight: 19, color: colors.text }}>
                {aiAnswer}
              </Text>
              {aiSimulation?.baseline && aiSimulation?.simulated && (
                <View style={{ marginTop: 10, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary, marginBottom: 4 }}>
                    Deterministic What-If: {aiSimulation.scenarioLabel || 'Scenario'}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textSecondary }}>
                    Baseline NW: ₹{Number(aiSimulation.baseline.immediate_net_worth || 0).toLocaleString('en-IN')} | Simulated NW: ₹
                    {Number(aiSimulation.simulated.immediate_net_worth || 0).toLocaleString('en-IN')} | Surplus: ₹
                    {Number(aiSimulation.simulated.monthly_surplus || 0).toLocaleString('en-IN')}/mo
                  </Text>
                </View>
              )}
              {aiSources.length > 0 && (
                <View style={{ marginTop: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.border }}>
                  <Text style={{ fontSize: 10, fontWeight: '700', color: colors.textMuted, marginBottom: 2 }}>
                    Sources ({aiSources.length})
                  </Text>
                  {aiSources.slice(0, 4).map((src, idx) => (
                    <Text key={src.id || String(idx)} style={{ fontSize: 10, color: colors.textSecondary }}>
                      • {src.title} [{src.source}]
                    </Text>
                  ))}
                </View>
              )}
            </View>
          )}
        </Card>

        {/* 7. Automation Matrix */}
        <Card style={{ marginBottom: 20, padding: 18 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14 }}>
            <Zap size={18} color="#38bdf8" />
            <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
              Automation Matrix
            </Text>
          </View>

          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
                <Mail size={18} color="#f59e0b" />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>Gmail Statements &amp; Alerts</Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>Auto-ingest PDFs &amp; bank alert emails</Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => handleCloudSync('gmail')}
                disabled={syncingTarget !== null}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  backgroundColor: colors.primaryGlow,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.primary,
                }}
              >
                {syncingTarget === 'gmail' ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <RefreshCw size={13} color={colors.primary} />
                )}
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary }}>Sync</Text>
              </TouchableOpacity>
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
                <TrendingUp size={18} color="#10b981" />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>Zerodha Kite Sync</Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>Pull stocks, mutual funds, bonds &amp; F&amp;O</Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => handleCloudSync('zerodha')}
                disabled={syncingTarget !== null}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  backgroundColor: colors.primaryGlow,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.primary,
                }}
              >
                {syncingTarget === 'zerodha' ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <RefreshCw size={13} color={colors.primary} />
                )}
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary }}>Sync</Text>
              </TouchableOpacity>
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Bot size={18} color="#22c55e" />
                <View>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>Telegram Bot</Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>@Artha_X_bot active for alerts</Text>
                </View>
              </View>
              <Badge label="Web Config" variant="neutral" size="sm" />
            </View>
          </View>
        </Card>
      </ScrollView>

      {/* Add Goal Modal */}
      <BottomSheetModal visible={goalModalVisible} onClose={() => setGoalModalVisible(false)}>
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
          <Text style={{ fontSize: 20, fontWeight: '800', color: colors.text, marginBottom: 16 }}>
            Create Savings Target
          </Text>

          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
            Goal Name
          </Text>
          <TextInput
            placeholder="e.g. New Electric Car, Europe Trip"
            placeholderTextColor={colors.textMuted}
            value={goalTitle}
            onChangeText={setGoalTitle}
            style={{ backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, color: colors.text, marginBottom: 14 }}
          />

          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
            Target Amount (₹)
          </Text>
          <TextInput
            placeholder="500000"
            placeholderTextColor={colors.textMuted}
            keyboardType={NUMERIC_KEYBOARD}
            value={goalTarget}
            onChangeText={setGoalTarget}
            style={{ backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, color: colors.text, fontSize: 16, fontWeight: '700', marginBottom: 14 }}
          />

          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
            Already Saved Amount (₹)
          </Text>
          <TextInput
            placeholder="100000"
            placeholderTextColor={colors.textMuted}
            keyboardType={NUMERIC_KEYBOARD}
            value={goalCurrent}
            onChangeText={setGoalCurrent}
            style={{ backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, color: colors.text, marginBottom: 14 }}
          />

          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
            Target Deadline
          </Text>
          <TextInput
            placeholder="e.g. Dec 2027"
            placeholderTextColor={colors.textMuted}
            value={goalDeadline}
            onChangeText={setGoalDeadline}
            style={{ backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, color: colors.text, marginBottom: 20 }}
          />

          <View style={{ flexDirection: 'row', gap: 12 }}>
            <Button title="Cancel" variant="secondary" onPress={() => setGoalModalVisible(false)} style={{ flex: 1 }} />
            <Button title="Create Goal" variant="primary" onPress={handleCreateGoal} style={{ flex: 1 }} />
          </View>
        </ScrollView>
      </BottomSheetModal>
    </View>
  );
};
