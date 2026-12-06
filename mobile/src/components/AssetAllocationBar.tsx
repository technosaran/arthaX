import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { NetWorthSummary, InvestmentAsset } from '../types';

interface AssetAllocationBarProps {
  netWorth: NetWorthSummary;
  investments: InvestmentAsset[];
}

export const AssetAllocationBar: React.FC<AssetAllocationBarProps> = ({ netWorth, investments }) => {
  const { colors } = useTheme();

  const liquid = Math.max(0, netWorth.liquidCash || 0);
  const stocks = Math.max(0, investments.find((i) => i.assetClass === 'STOCKS')?.currentValue || 0);
  const mf = Math.max(0, investments.find((i) => i.assetClass === 'MUTUAL_FUNDS')?.currentValue || 0);
  const gold = Math.max(0, investments.find((i) => i.assetClass === 'GOLD_SILVER')?.currentValue || 0);
  const crypto = Math.max(0, investments.find((i) => i.assetClass === 'CRYPTO')?.currentValue || 0);
  const bonds = Math.max(0, investments.find((i) => i.assetClass === 'BONDS')?.currentValue || 0);

  const rawTotal = liquid + stocks + mf + gold + crypto + bonds;
  if (rawTotal <= 0) {
    return (
      <View style={{ marginTop: 12 }}>
        <Text style={{ fontSize: 12, color: colors.textMuted }}>
          No asset allocation recorded yet. Link accounts or holdings to see breakdown.
        </Text>
      </View>
    );
  }

  const total = rawTotal;

  const segments = [
    { label: 'Stocks', pct: (stocks / total) * 100, color: colors.stocks },
    { label: 'Mutual Funds', pct: (mf / total) * 100, color: colors.mutualFunds },
    { label: 'Liquid Cash', pct: (liquid / total) * 100, color: colors.bank },
    { label: 'Gold & Bullion', pct: (gold / total) * 100, color: colors.gold },
    ...(crypto > 0 ? [{ label: 'Crypto', pct: (crypto / total) * 100, color: colors.crypto }] : []),
    ...(bonds > 0 ? [{ label: 'Bonds', pct: (bonds / total) * 100, color: colors.bonds }] : []),
  ].filter((s) => s.pct > 0);

  return (
    <View style={{ marginTop: 12 }}>
      {/* Segmented Bar */}
      <View
        style={{
          height: 10,
          borderRadius: 5,
          flexDirection: 'row',
          overflow: 'hidden',
          backgroundColor: colors.border,
          marginBottom: 12,
        }}
      >
        {segments.map((seg, idx) => (
          <View
            key={idx}
            style={{
              width: `${seg.pct}%`,
              backgroundColor: seg.color,
              height: '100%',
            }}
          />
        ))}
      </View>

      {/* Legend Grid */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
        {segments.map((seg, idx) => (
          <View key={idx} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: seg.color }} />
            <Text style={{ fontSize: 12, color: colors.textSecondary, fontWeight: '500' }}>
              {seg.label}{' '}
              <Text style={{ fontWeight: '700', color: colors.text }}>
                {seg.pct.toFixed(0)}%
              </Text>
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
};
