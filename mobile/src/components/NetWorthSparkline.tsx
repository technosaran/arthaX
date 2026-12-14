import React, { useState, useId } from 'react';
import { View, Text, TouchableOpacity, useWindowDimensions } from 'react-native';
import Svg, { Path, Defs, LinearGradient as SvgLinearGradient, Stop, Circle } from 'react-native-svg';
import * as Haptics from 'expo-haptics';
import { useTheme } from '../context/ThemeContext';
import { COMPACT_HIT_SLOP } from '../theme/platform';

import { NetWorthSnapshotPoint } from '../types';

interface NetWorthSparklineProps {
  currentValue: number;
  history?: NetWorthSnapshotPoint[];
}

export const NetWorthSparkline: React.FC<NetWorthSparklineProps> = ({ currentValue, history = [] }) => {
  const { colors } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const [selectedRange, setSelectedRange] = useState<'1M' | '3M' | '6M' | '1Y'>('3M');
  const sparkGradId = `emeraldGradient-${useId()}`;

  const safeCurrent = Number.isFinite(currentValue) ? currentValue : 0;

  const daysCutoff =
    selectedRange === '1M' ? 30 : selectedRange === '3M' ? 90 : selectedRange === '6M' ? 180 : 365;
  const cutoffMs = Date.now() - daysCutoff * 86_400_000;

  const filteredValues = history
    .filter((pt) => {
      if (!Number.isFinite(pt.net_worth)) return false;
      const ms = Date.parse(pt.snapshot_date);
      return Number.isFinite(ms) ? ms >= cutoffMs : true;
    })
    .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date))
    .map((pt) => pt.net_worth);

  const data =
    filteredValues.length >= 2
      ? filteredValues
      : filteredValues.length === 1
      ? [filteredValues[0], safeCurrent]
      : [safeCurrent, safeCurrent];

  const min = Math.min(...data);
  const max = Math.max(...data);

  const width = Math.max(windowWidth - 72, 180); // Responsive padding offset for iPhone/iPad
  const height = 90;

  // Build SVG Path
  const points = data.map((val, idx) => {
    const x = (idx / Math.max(1, data.length - 1)) * width;
    const y = height - ((val - min) / (max - min || 1)) * (height - 20) - 10;
    return `${x},${y}`;
  });

  const linePath = `M ${points.join(' L ')}`;
  const areaPath = `${linePath} L ${width},${height} L 0,${height} Z`;

  const lastPoint = points[points.length - 1].split(',');
  const lastX = parseFloat(lastPoint[0]);
  const lastY = parseFloat(lastPoint[1]);

  const handleRangeChange = (range: '1M' | '3M' | '6M' | '1Y') => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {}
    setSelectedRange(range);
  };

  return (
    <View style={{ marginTop: 16 }}>
      {/* Sparkline Canvas */}
      <Svg width={width} height={height}>
        <Defs>
          <SvgLinearGradient id={sparkGradId} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0%" stopColor="#10b981" stopOpacity="0.35" />
            <Stop offset="100%" stopColor="#10b981" stopOpacity="0.0" />
          </SvgLinearGradient>
        </Defs>

        {/* Gradient Fill under Curve */}
        <Path d={areaPath} fill={`url(#${sparkGradId})`} />

        {/* Line */}
        <Path d={linePath} fill="none" stroke="#10b981" strokeWidth="2.5" strokeLinecap="round" />

        {/* Highlight Dot on Latest Point */}
        <Circle cx={lastX} cy={lastY} r="4.5" fill="#10b981" />
        <Circle cx={lastX} cy={lastY} r="8" fill="rgba(16, 185, 129, 0.3)" />
      </Svg>

      {/* Timeline Range Filter Chips */}
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 }}>
        {(['1M', '3M', '6M', '1Y'] as const).map((range) => {
          const isSelected = selectedRange === range;
          return (
            <TouchableOpacity
              key={range}
              onPress={() => handleRangeChange(range)}
              hitSlop={COMPACT_HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel={`Show ${range} trajectory`}
              accessibilityState={{ selected: isSelected }}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 6,
                borderRadius: 10,
                backgroundColor: isSelected ? 'rgba(16, 185, 129, 0.2)' : 'transparent',
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '700',
                  color: isSelected ? '#10b981' : colors.textSecondary,
                }}
              >
                {range}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
};
