import { useState } from 'react';
import { View, Text, ScrollView, RefreshControl, TouchableOpacity } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  TrendingUp,
  PieChart,
  Gem,
  ArrowUpRight,
  ArrowDownRight,
  ShieldCheck,
  Bitcoin,
  ArrowLeftRight,
} from 'lucide-react-native';
import { useTheme } from '../../context/ThemeContext';
import { useFinancial } from '../../context/FinancialContext';
import { Header } from '../../components/Header';
import { Card } from '../../components/Card';
import { CurrencyText } from '../../components/CurrencyText';
import { Badge } from '../../components/Badge';
import { sumMoney, subMoney } from '../../engine/money';
import { getScrollBottomPadding } from '../../theme/platform';

export const InvestmentsScreen = () => {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const {
    investments,
    stocks,
    mutualFunds,
    bullion,
    bullionTotalValue,
    bullionTotalInvested,
    cryptoAssets,
    cryptoTotalUsd,
    bonds,
    fnoPositions,
    forexPositions,
    forexQuotes,
    forexSummary,
    forexSource,
    forexError,
    forexTotalUsd,
    isRefreshing,
    refreshData,
  } = useFinancial();

  const [activeTab, setActiveTab] = useState<'OVERVIEW' | 'STOCKS' | 'MUTUAL_FUNDS' | 'CRYPTO' | 'BONDS' | 'FNO' | 'FOREX' | 'BULLION'>('OVERVIEW');
  const [forexCurrency, setForexCurrency] = useState<'USD' | 'INR'>('USD');

  const totalInvested = sumMoney(investments.map((i) => i.investedValue));
  const totalCurrent = sumMoney(investments.map((i) => i.currentValue));
  const totalPnl = subMoney(totalCurrent, totalInvested);
  const overallReturnPercentage = totalInvested > 0 ? Number(((totalPnl / totalInvested) * 100).toFixed(2)) : 0;
  const sgbHoldings = bonds.filter((b) => b.bondType === 'SGB');
  const bullionPnl = subMoney(bullionTotalValue, bullionTotalInvested);

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header
        title="Markets & Portfolio"
        subtitle="Demat, F&O, Bonds, Crypto & Bullion"
        onRefresh={refreshData}
        isRefreshing={isRefreshing}
      />

      <ScrollView
        contentContainerStyle={{ padding: 16, paddingBottom: getScrollBottomPadding(insets.bottom) }}
        refreshControl={<RefreshControl refreshing={isRefreshing} onRefresh={refreshData} tintColor={colors.primary} />}
        showsVerticalScrollIndicator={false}
      >
        {/* Live Bullion & Crypto Top Ticker */}
        <View style={{ flexDirection: 'row', gap: 10, marginBottom: 16 }}>
          {bullion.map((b, idx) => (
            <View
              key={idx}
              style={{
                flex: 1,
                backgroundColor: colors.card,
                borderRadius: 16,
                padding: 12,
                borderWidth: 1,
                borderColor: colors.border,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <View>
                <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textSecondary }}>{b.name}</Text>
                <CurrencyText amount={b.pricePerUnit} style={{ fontSize: 15, fontWeight: '800', marginTop: 2 }} />
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  {b.dayChangePercentage >= 0 ? (
                    <ArrowUpRight size={12} color={colors.credit} />
                  ) : (
                    <ArrowDownRight size={12} color={colors.debit} />
                  )}
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: '700',
                      color: b.dayChangePercentage >= 0 ? colors.credit : colors.debit,
                    }}
                  >
                    {b.dayChangePercentage > 0 ? '+' : ''}{b.dayChangePercentage}%
                  </Text>
                </View>
                <Text style={{ fontSize: 9, color: colors.textMuted }}>per {b.unit}</Text>
              </View>
            </View>
          ))}
        </View>

        {/* Portfolio Hero Header Card */}
        <Card style={{ marginBottom: 18, backgroundColor: colors.card, borderColor: colors.primary, borderWidth: 1.5 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textSecondary, textTransform: 'uppercase', letterSpacing: 0.5 }}>
              Total Investment Portfolio
            </Text>
            <Badge label="Zerodha + AMFI + Binance" size="sm" variant="primary" />
          </View>

          <CurrencyText amount={totalCurrent} style={{ fontSize: 32, fontWeight: '900', color: colors.text, marginVertical: 8 }} />

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: 14, borderTopWidth: 1, borderTopColor: colors.border }}>
            <View>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>TOTAL INVESTED</Text>
              <CurrencyText amount={totalInvested} style={{ fontSize: 15, fontWeight: '700', color: colors.textSecondary, marginTop: 2 }} />
            </View>

            <View style={{ alignItems: 'flex-end' }}>
              <Text style={{ fontSize: 11, color: colors.textMuted }}>OVERALL RETURNS</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
                <CurrencyText amount={totalPnl} colored showSign style={{ fontSize: 15, fontWeight: '800' }} />
                <Badge
                  label={`${overallReturnPercentage >= 0 ? '+' : ''}${overallReturnPercentage.toFixed(2)}%`}
                  size="sm"
                  variant={totalPnl >= 0 ? 'credit' : 'debit'}
                />
              </View>
            </View>
          </View>
        </Card>

        {/* Navigation Tabs (Scrollable across all asset classes) */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 16 }}>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {(['OVERVIEW', 'STOCKS', 'MUTUAL_FUNDS', 'CRYPTO', 'BONDS', 'FNO', 'FOREX', 'BULLION'] as const).map((tab) => {
              const isSelected = activeTab === tab;
              const label =
                tab === 'OVERVIEW'
                  ? 'Overview'
                  : tab === 'STOCKS'
                  ? `Stocks (${stocks.length})`
                  : tab === 'MUTUAL_FUNDS'
                  ? `Mutual Funds (${mutualFunds.length})`
                  : tab === 'CRYPTO'
                  ? `Crypto (${cryptoAssets.length})`
                  : tab === 'BONDS'
                  ? `Bonds (${bonds.length})`
                  : tab === 'FNO'
                  ? `F&O (${fnoPositions.length})`
                  : tab === 'FOREX'
                  ? `Forex (${forexPositions.length})`
                  : 'Gold & SGB';
              return (
                <TouchableOpacity
                  key={tab}
                  onPress={() => setActiveTab(tab)}
                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: isSelected }}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 12,
                    backgroundColor: isSelected ? colors.primary : colors.card,
                    borderWidth: 1,
                    borderColor: isSelected ? colors.primary : colors.border,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '700',
                      color: isSelected ? '#ffffff' : colors.textSecondary,
                    }}
                  >
                    {label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </ScrollView>

        {/* TAB 1: OVERVIEW */}
        {activeTab === 'OVERVIEW' && (
          <View style={{ gap: 12 }}>
            {investments.map((asset) => {
              let Icon = TrendingUp;
              let iconBg = colors.primaryGlow;
              let iconColor = colors.primary;

              if (asset.assetClass === 'MUTUAL_FUNDS') {
                Icon = PieChart;
                iconBg = 'rgba(139, 92, 246, 0.15)';
                iconColor = colors.mutualFunds;
              } else if (asset.assetClass === 'GOLD_SILVER') {
                Icon = Gem;
                iconBg = 'rgba(234, 179, 8, 0.15)';
                iconColor = colors.gold;
              } else if (asset.assetClass === 'CRYPTO') {
                Icon = Bitcoin;
                iconBg = 'rgba(236, 72, 153, 0.15)';
                iconColor = colors.crypto;
              } else if (asset.assetClass === 'BONDS') {
                Icon = ShieldCheck;
                iconBg = 'rgba(6, 182, 212, 0.15)';
                iconColor = colors.bonds;
              }

              return (
                <Card key={asset.id} style={{ padding: 16 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                      <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: iconBg, alignItems: 'center', justifyContent: 'center' }}>
                        <Icon size={22} color={iconColor} />
                      </View>
                      <View>
                        <Text style={{ fontSize: 15, fontWeight: '700', color: colors.text }}>
                          {asset.name}
                        </Text>
                        <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                          Invested: <CurrencyText amount={asset.investedValue} style={{ fontSize: 12, color: colors.textSecondary }} />
                        </Text>
                      </View>
                    </View>

                    <View style={{ alignItems: 'flex-end' }}>
                      <CurrencyText amount={asset.currentValue} style={{ fontSize: 16, fontWeight: '700' }} />
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                        <CurrencyText amount={asset.pnl} colored showSign style={{ fontSize: 12, fontWeight: '600' }} />
                        <Text style={{ fontSize: 11, color: asset.pnl >= 0 ? colors.credit : colors.debit, fontWeight: '700' }}>
                          ({asset.pnlPercentage.toFixed(1)}%)
                        </Text>
                      </View>
                    </View>
                  </View>
                </Card>
              );
            })}
          </View>
        )}

        {/* TAB 2: STOCKS (Direct Equity) */}
        {activeTab === 'STOCKS' && (
          <View style={{ gap: 10 }}>
            {stocks.map((stk) => (
              <Card key={stk.id} style={{ padding: 14 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 15, fontWeight: '800', color: colors.text }}>
                        {stk.symbol}
                      </Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {stk.dayChangePercentage >= 0 ? (
                          <ArrowUpRight size={12} color={colors.credit} />
                        ) : (
                          <ArrowDownRight size={12} color={colors.debit} />
                        )}
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: '700',
                            color: stk.dayChangePercentage >= 0 ? colors.credit : colors.debit,
                          }}
                        >
                          {stk.dayChangePercentage > 0 ? '+' : ''}{stk.dayChangePercentage}%
                        </Text>
                      </View>
                    </View>

                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      {stk.name} • {stk.quantity} Qty @ <CurrencyText amount={stk.avgPrice} style={{ fontSize: 11 }} />
                    </Text>
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <CurrencyText amount={stk.currentValue} style={{ fontSize: 16, fontWeight: '800' }} />
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                      <CurrencyText amount={stk.totalPnl} colored showSign style={{ fontSize: 12, fontWeight: '700' }} />
                      <Text style={{ fontSize: 11, color: stk.totalPnl >= 0 ? colors.credit : colors.debit, fontWeight: '700' }}>
                        ({stk.pnlPercentage.toFixed(1)}%)
                      </Text>
                    </View>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        {/* TAB 3: MUTUAL FUNDS (AMFI SIPs) */}
        {activeTab === 'MUTUAL_FUNDS' && (
          <View style={{ gap: 10 }}>
            {mutualFunds.map((mf) => (
              <Card key={mf.id} style={{ padding: 14 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <Text style={{ fontSize: 14, fontWeight: '800', color: colors.text }} numberOfLines={1}>
                      {mf.fundName}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      Folio: {mf.folioNumber} • NAV: ₹{mf.nav}
                    </Text>
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <CurrencyText amount={mf.currentValue} style={{ fontSize: 16, fontWeight: '800' }} />
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                      <Badge
                        label={`${mf.xirr >= 0 ? '+' : ''}${mf.xirr}% Return`}
                        size="sm"
                        variant={mf.xirr >= 0 ? 'credit' : 'debit'}
                      />
                    </View>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        {/* TAB 4: CRYPTO & DIGITAL ASSETS */}
        {activeTab === 'CRYPTO' && (
          <View style={{ gap: 10 }}>
            {cryptoTotalUsd > 0 && (
              <Card style={{ padding: 14, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textSecondary }}>
                  Separate USD Crypto Total
                </Text>
                <CurrencyText amount={cryptoTotalUsd} currency="$" style={{ fontSize: 16, fontWeight: '800' }} />
              </Card>
            )}
            {cryptoAssets.map((cry) => (
              <Card key={cry.id} style={{ padding: 14 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 15, fontWeight: '800', color: colors.text }}>
                        {cry.name} ({cry.symbol})
                      </Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {cry.dayChangePercentage >= 0 ? (
                          <ArrowUpRight size={12} color={colors.credit} />
                        ) : (
                          <ArrowDownRight size={12} color={colors.debit} />
                        )}
                        <Text style={{ fontSize: 11, fontWeight: '700', color: cry.dayChangePercentage >= 0 ? colors.credit : colors.debit }}>
                          {cry.dayChangePercentage > 0 ? '+' : ''}{cry.dayChangePercentage}%
                        </Text>
                      </View>
                    </View>

                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      {cry.holdings} {cry.symbol} • Unit: <CurrencyText amount={cry.currentPrice} currency={cry.currency === 'USD' ? '$' : '₹'} style={{ fontSize: 11 }} />
                    </Text>
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <CurrencyText amount={cry.currentValue} currency={cry.currency === 'USD' ? '$' : '₹'} style={{ fontSize: 16, fontWeight: '800' }} />
                    {cry.totalPnl !== 0 && (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                        <CurrencyText amount={cry.totalPnl} currency={cry.currency === 'USD' ? '$' : '₹'} colored showSign style={{ fontSize: 12, fontWeight: '700' }} />
                        <Text style={{ fontSize: 11, color: cry.totalPnl >= 0 ? colors.credit : colors.debit, fontWeight: '700' }}>
                          ({cry.pnlPercentage.toFixed(1)}%)
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        {/* TAB 5: BONDS & FIXED INCOME */}
        {activeTab === 'BONDS' && (
          <View style={{ gap: 10 }}>
            {bonds.map((bnd) => (
              <Card key={bnd.id} style={{ padding: 14 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <Text style={{ fontSize: 15, fontWeight: '800', color: colors.text }}>
                      {bnd.name}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      {bnd.issuer} • Maturity: {bnd.maturityDate}
                    </Text>
                    <Badge label={bnd.creditRating} size="sm" variant="primary" style={{ marginTop: 4 }} />
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <CurrencyText amount={bnd.currentValue} style={{ fontSize: 16, fontWeight: '800' }} />
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.credit, marginTop: 2 }}>
                      {bnd.couponRate}% Coupon
                    </Text>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        {/* TAB 6: FUTURES & OPTIONS (F&O) */}
        {activeTab === 'FNO' && (
          <View style={{ gap: 10 }}>
            {fnoPositions.map((pos) => (
              <Card key={pos.id} style={{ padding: 14 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1, marginRight: 10 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 14, fontWeight: '800', color: colors.text }}>
                        {pos.symbol}
                      </Text>
                      <Badge
                        label={pos.instrumentType}
                        size="sm"
                        variant={pos.instrumentType === 'CE' ? 'credit' : 'debit'}
                      />
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      {pos.quantity} Qty ({pos.lots} Lot) • Avg: ₹{pos.avgPrice} • LTP: ₹{pos.ltp}
                    </Text>
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <CurrencyText amount={pos.pnl} colored showSign style={{ fontSize: 16, fontWeight: '800' }} />
                    <Text style={{ fontSize: 11, fontWeight: '700', color: pos.pnl >= 0 ? colors.credit : colors.debit, marginTop: 2 }}>
                      ({pos.pnlPercentage > 0 ? '+' : ''}{pos.pnlPercentage}%)
                    </Text>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        {/* TAB 7: FOREX USD DESK */}
        {activeTab === 'FOREX' && (
          <View style={{ gap: 12 }}>
            {forexSource === 'UNAVAILABLE' ? (
              <Card style={{ padding: 18, borderColor: 'rgba(245, 158, 11, 0.35)', borderWidth: 1 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <ArrowLeftRight size={16} color="#f59e0b" />
                    <Text style={{ fontSize: 14, fontWeight: '800', color: colors.text }}>Forex Desk Unavailable</Text>
                  </View>
                  <Badge label="Unavailable" size="sm" variant="warning" />
                </View>
                <Text style={{ fontSize: 12, color: colors.textSecondary, lineHeight: 18 }}>
                  {forexError || 'Forex desk engine (Python AFCE) is temporarily unavailable. Pull to refresh once connected.'}
                </Text>
              </Card>
            ) : (
              <>
            <Card style={{ padding: 14 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <ArrowLeftRight size={16} color={colors.primary} />
                  <Text style={{ fontSize: 13, fontWeight: '800', color: colors.text }}>
                    Forex {forexCurrency} Desk
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <TouchableOpacity
                    onPress={() => setForexCurrency((prev) => (prev === 'USD' ? 'INR' : 'USD'))}
                    accessibilityRole="button"
                    accessibilityLabel="Switch Forex display currency"
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.background,
                    }}
                  >
                    <Text style={{ fontSize: 10, fontWeight: '800', color: colors.primary }}>
                      {forexCurrency === 'USD' ? '$ USD' : '₹ INR'}
                    </Text>
                  </TouchableOpacity>
                  <Badge
                    label={forexQuotes['USD/INR']?.rate ? `USD/INR ${forexQuotes['USD/INR'].rate.toFixed(4)}` : 'Live FX'}
                    size="sm"
                    variant="primary"
                  />
                </View>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
                <View>
                  <Text style={{ fontSize: 10, color: colors.textMuted }}>OPEN NOTIONAL ({forexCurrency})</Text>
                  <CurrencyText
                    amount={forexCurrency === 'USD' ? forexTotalUsd : forexSummary.totalNotionalInr}
                    currency={forexCurrency === 'USD' ? '$' : '₹'}
                    style={{ fontSize: 16, fontWeight: '800', marginTop: 2 }}
                  />
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={{ fontSize: 10, color: colors.textMuted }}>UNREALIZED MTM</Text>
                  <CurrencyText
                    amount={
                      forexCurrency === 'USD' && forexQuotes['USD/INR']?.rate
                        ? forexSummary.totalUnrealizedPnlInr / forexQuotes['USD/INR'].rate
                        : forexSummary.totalUnrealizedPnlInr
                    }
                    currency={forexCurrency === 'USD' && forexQuotes['USD/INR']?.rate ? '$' : '₹'}
                    colored
                    showSign
                    style={{ fontSize: 16, fontWeight: '800', marginTop: 2 }}
                  />
                </View>
              </View>
            </Card>

            {/* Live FX Spot Strip */}
            {Object.keys(forexQuotes).length > 0 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  {['USD/INR', 'EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/SGD', 'USD/AED']
                    .map((pair) => forexQuotes[pair])
                    .filter((q): q is NonNullable<typeof q> => Boolean(q && q.rate > 0))
                    .map((q) => (
                      <Card key={q.pair} style={{ padding: 10, minWidth: 112 }}>
                        <Text style={{ fontSize: 11, fontWeight: '800', color: colors.text }}>{q.pair}</Text>
                        <Text style={{ fontSize: 13, fontWeight: '800', color: colors.text, marginTop: 2 }}>
                          {q.rate.toFixed(q.quoteCurrency === 'INR' || q.quoteCurrency === 'JPY' ? 4 : 5)}
                        </Text>
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: '700',
                            color: q.changePercent >= 0 ? colors.credit : colors.debit,
                            marginTop: 1,
                          }}
                        >
                          {q.changePercent >= 0 ? '+' : ''}{q.changePercent.toFixed(2)}%
                        </Text>
                      </Card>
                    ))}
                </View>
              </ScrollView>
            )}

            {forexPositions.length === 0 ? (
              <Card style={{ padding: 18 }}>
                <Text style={{ fontSize: 14, fontWeight: '700', color: colors.text }}>No Forex Positions</Text>
                <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                  Open FX positions and live cross rates synced on your web desk appear here automatically.
                </Text>
              </Card>
            ) : (
              forexPositions.map((pos) => {
                const pnlVal = pos.unrealizedPnlInr ?? pos.unrealizedPnlQuote;
                return (
                  <Card key={pos.id} style={{ padding: 14 }}>
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                      <View style={{ flex: 1, marginRight: 10 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Text style={{ fontSize: 14, fontWeight: '800', color: colors.text }}>{pos.pair}</Text>
                          <Badge
                            label={pos.direction}
                            size="sm"
                            variant={pos.direction === 'LONG' ? 'credit' : 'debit'}
                          />
                          <Badge label={pos.status} size="sm" variant="primary" />
                        </View>
                        <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                          {pos.units.toLocaleString('en-IN')} {pos.base_currency} • Entry {pos.entry_rate.toFixed(4)} → {pos.effectiveRate.toFixed(4)} ({pos.pipsDelta >= 0 ? '+' : ''}{pos.pipsDelta} pips)
                        </Text>
                      </View>
                      <View style={{ alignItems: 'flex-end' }}>
                        <CurrencyText
                          amount={pos.status === 'CLOSED' ? Number(pos.realized_pnl || 0) : pnlVal}
                          currency={pos.unrealizedPnlInr !== null || pos.realized_pnl_currency === 'INR' ? '₹' : `${pos.quote_currency} `}
                          colored
                          showSign
                          style={{ fontSize: 15, fontWeight: '800' }}
                        />
                      </View>
                    </View>
                  </Card>
                );
              })
            )}
              </>
            )}
          </View>
        )}

        {/* TAB 8: BULLION & SGB */}
        {activeTab === 'BULLION' && (
          <View style={{ gap: 12 }}>
            <Card style={{ padding: 16 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: 'rgba(234, 179, 8, 0.15)', alignItems: 'center', justifyContent: 'center' }}>
                  <Gem size={22} color="#eab308" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>
                    Physical Bullion &amp; Sovereign Gold
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textSecondary }}>
                    {sgbHoldings.length > 0
                      ? `${sgbHoldings.length} SGB holding(s) tracked • Physical Gold & Silver`
                      : 'Physical Gold, Coins, Jewelry & Silver Bars'}
                  </Text>
                </View>
              </View>

              <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
                <View>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>HOLDING VALUE</Text>
                  <CurrencyText amount={bullionTotalValue} style={{ fontSize: 18, fontWeight: '800', color: colors.text, marginTop: 2 }} />
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>APPRECIATION</Text>
                  <CurrencyText amount={bullionPnl} colored showSign style={{ fontSize: 18, fontWeight: '800', marginTop: 2 }} />
                </View>
              </View>
            </Card>
          </View>
        )}
      </ScrollView>
    </View>
  );
};
