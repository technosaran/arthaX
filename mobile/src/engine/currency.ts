/**
 * Pure Indian numbering currency formatter shared across React Native components and tests.
 */
export const formatIndianCurrency = (amount: number, compact = false, currency = '₹'): string => {
  const absAmount = Math.abs(amount);

  if (compact) {
    if (absAmount >= 10000000) {
      return `${currency}${(absAmount / 10000000).toFixed(2)} Cr`;
    }
    if (absAmount >= 100000) {
      return `${currency}${(absAmount / 100000).toFixed(2)} L`;
    }
    if (absAmount >= 1000) {
      return `${currency}${(absAmount / 1000).toFixed(1)} K`;
    }
    return `${currency}${absAmount.toLocaleString('en-IN')}`;
  }

  const parts = absAmount.toFixed(2).split('.');
  let lastThree = parts[0].substring(parts[0].length - 3);
  const otherNumbers = parts[0].substring(0, parts[0].length - 3);
  if (otherNumbers !== '') {
    lastThree = ',' + lastThree;
  }
  const formatted = otherNumbers.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + lastThree;
  const decimals = parts[1] && parts[1] !== '00' ? `.${parts[1]}` : '';
  return `${currency} ${formatted}${decimals}`;
};
