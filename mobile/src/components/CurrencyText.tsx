import React from 'react';
import { Text, TextStyle } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { useFinancial } from '../context/FinancialContext';
import { TABULAR_NUMS_STYLE } from '../theme/platform';
import { formatIndianCurrency } from '../engine/currency';

export { formatIndianCurrency };

interface CurrencyTextProps {
  amount: number;
  style?: TextStyle;
  currency?: string;
  compact?: boolean;
  colored?: boolean;
  showSign?: boolean;
  direction?: 'DEBIT' | 'CREDIT';
}

export const CurrencyText: React.FC<CurrencyTextProps> = ({
  amount,
  style,
  currency = '₹',
  compact = false,
  colored = false,
  showSign = false,
  direction,
}) => {
  const { colors } = useTheme();
  const { isPrivacyMasked } = useFinancial();

  if (isPrivacyMasked) {
    return (
      <Text style={[{ color: colors.text, fontWeight: '700', letterSpacing: 1 }, TABULAR_NUMS_STYLE, style]}>
        {currency} ••••••
      </Text>
    );
  }

  const isNegativeOrDebit = direction === 'DEBIT' || amount < 0;
  const isPositiveOrCredit = direction === 'CREDIT' || (!direction && amount > 0);

  let sign = '';
  if (showSign) {
    sign = isNegativeOrDebit ? '- ' : isPositiveOrCredit ? '+ ' : '';
  } else if (amount < 0) {
    sign = '-';
  }

  let color = colors.text;
  if (colored) {
    color = isNegativeOrDebit ? colors.debit : isPositiveOrCredit ? colors.credit : colors.text;
  }

  const formatted = formatIndianCurrency(Math.abs(amount), compact, currency);

  return (
    <Text style={[{ color, fontWeight: '700' }, TABULAR_NUMS_STYLE, style]}>
      {sign}{formatted}
    </Text>
  );
};
