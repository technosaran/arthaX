import React from 'react';
import { View, Text } from 'react-native';
import Svg, {
  Rect,
  Circle,
  Path,
  Polygon,
  G,
  Text as SvgText,
} from 'react-native-svg';
import { Landmark } from 'lucide-react-native';

interface BankLogoProps {
  name?: string | null;
  size?: number;
}

export function getKnownBankMark(name?: string | null): string | null {
  if (!name || !name.trim()) return null;
  const clean = name.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');

  if (
    clean.includes('cash') ||
    clean === 'vault' ||
    clean.includes('in hand') ||
    clean.includes('liquid')
  ) {
    return 'cash';
  }
  if (/\b(sbi|state\s*bank)\b/i.test(clean)) return 'sbi';
  if (/\bhdfc\b/i.test(clean)) return 'hdfc';
  if (/\bicici\b/i.test(clean)) return 'icici';
  if (/\baxis\b/i.test(clean)) return 'axis';
  if (/\bkotak\b/i.test(clean)) return 'kotak';
  if (/\b(pnb|punjab\s*national)\b/i.test(clean)) return 'pnb';
  if (/\b(bob|baroda)\b/i.test(clean)) return 'bob';
  if (/\bcanara\b/i.test(clean)) return 'canara';
  if (/\bunion\s*bank\b/i.test(clean) || clean === 'union') return 'union';
  if (/\bcentral\s*bank\b/i.test(clean)) return 'central';
  if (/\b(boi|bank\s*of\s*india)\b/i.test(clean)) return 'boi';
  if (/\b(sib|south\s*indian\s*bank)\b/i.test(clean)) return 'sib';
  if (/\b(indian\s*bank|indianbank|indbank)\b/i.test(clean)) return 'indianbank';
  if (/\bidbi\b/i.test(clean)) return 'idbi';
  if (/\bindusind\b/i.test(clean)) return 'indusind';
  if (/\byes\s*bank\b/i.test(clean) || clean === 'yes') return 'yes';
  if (/\b(idfc|idfc\s*first)\b/i.test(clean)) return 'idfc';
  if (/\bfederal\b/i.test(clean)) return 'federal';
  if (/\brbl\b/i.test(clean)) return 'rbl';
  if (/\bbandhan\b/i.test(clean)) return 'bandhan';
  if (/\b(au\s*bank|au\s*small|aubank)\b/i.test(clean)) return 'aubank';
  if (/\b(standard\s*chartered|stanchart)\b/i.test(clean)) return 'stanchart';
  if (/\bdbs\b/i.test(clean)) return 'dbs';
  if (/\b(amex|american\s*express)\b/i.test(clean)) return 'amex';
  if (/\b(zerodha|zerodha\s*kite|zerodha\s*coin)\b/i.test(clean) || clean === 'kite') return 'zerodha';
  if (/\bgroww\b/i.test(clean)) return 'groww';
  if (/\bpaytm\b/i.test(clean)) return 'paytm';
  if (/\b(cred|cred\s*pay)\b/i.test(clean)) return 'cred';
  if (/\bjupiter\b/i.test(clean)) return 'jupiter';
  if (/\b(fi\s*money|fi\s*bank)\b/i.test(clean) || clean === 'fi') return 'fi';
  if (/\b(angel\s*one|angel\s*broking)\b/i.test(clean)) return 'angelone';
  if (/\bupstox\b/i.test(clean)) return 'upstox';
  if (/\b(chase|jpmorgan|jp\s*morgan)\b/i.test(clean)) return 'chase';
  if (/\b(citi|citibank)\b/i.test(clean)) return 'citi';
  if (/\bhsbc\b/i.test(clean)) return 'hsbc';
  if (/\b(bofa|bank\s*of\s*america)\b/i.test(clean)) return 'bofa';
  if (/\b(wells\s*fargo|wellsfargo)\b/i.test(clean)) return 'wellsfargo';
  if (/\bbarclays\b/i.test(clean)) return 'barclays';
  if (/\b(iob|indian\s*overseas)\b/i.test(clean)) return 'iob';
  if (/\b(mahabank|bank\s*of\s*maharashtra)\b/i.test(clean)) return 'mahabank';
  if (/\b(kvb|karur\s*vysya)\b/i.test(clean)) return 'kvb';
  if (/\b(onecard|one\s*card)\b/i.test(clean)) return 'onecard';
  if (/\bslice\b/i.test(clean)) return 'slice';
  if (/\bairtel\b/i.test(clean)) return 'airtel';
  if (/\bjio(\s*payments)?\b/i.test(clean)) return 'jio';
  if (/\b(apple|apple\s*card|apple\s*cash)\b/i.test(clean)) return 'apple';
  if (/\brevolut\b/i.test(clean)) return 'revolut';
  if (/\bpaypal\b/i.test(clean)) return 'paypal';
  if (/\b(wise|transferwise)\b/i.test(clean)) return 'wise';

  return null;
}

export const BankLogo: React.FC<BankLogoProps> = ({ name, size = 28 }) => {
  const radius = Math.max(4, Math.round(size * 0.22));
  const mark = getKnownBankMark(name);

  if (!name || !name.trim()) {
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor: 'rgba(148, 163, 184, 0.14)',
          borderWidth: 1,
          borderColor: 'rgba(148, 163, 184, 0.28)',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Landmark size={Math.max(10, Math.round(size * 0.5))} color="#94a3b8" />
      </View>
    );
  }

  const wrapStyle = (bg: string, extraBorder?: string) => ({
    width: size,
    height: size,
    borderRadius: radius,
    backgroundColor: bg,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    overflow: 'hidden' as const,
    ...(extraBorder ? { borderWidth: 1, borderColor: extraBorder } : {}),
  });

  switch (mark) {
    case 'cash':
      return (
        <View style={wrapStyle('#064E3B', 'rgba(52, 211, 153, 0.35)')}>
          <Svg width={size} height={size} viewBox="0 0 170 170">
            <Rect
              x="22"
              y="36"
              width="126"
              height="98"
              rx="16"
              stroke="#34D399"
              strokeWidth="7"
              strokeOpacity="0.55"
              fill="none"
            />
            <Circle cx="85" cy="85" r="30" stroke="#34D399" strokeWidth="5" strokeOpacity="0.35" fill="none" />
            <SvgText
              x="85"
              y="104"
              fill="#34D399"
              fontSize="58"
              fontWeight="bold"
              textAnchor="middle"
            >
              ₹
            </SvgText>
          </Svg>
        </View>
      );

    case 'sbi':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.8} height={size * 0.8} viewBox="0 0 500 500">
            <Circle cx="250" cy="250" r="46" fill="#FFFFFF" />
            <Rect x="234" y="250" width="32" height="249" fill="#FFFFFF" />
            <Path fill="#0072BC" d="m234,499a249,249 0 1,1 32,0V295a45,45 0 1,0-32,0Z" />
          </Svg>
        </View>
      );

    case 'hdfc':
      return (
        <View style={wrapStyle('#004C8F')}>
          <Svg width={size} height={size} viewBox="0 0 100 100">
            <Rect x="18" y="18" width="64" height="64" fill="#FFFFFF" />
            <Rect x="42" y="10" width="16" height="80" fill="#004C8F" />
            <Rect x="10" y="42" width="80" height="16" fill="#004C8F" />
            <Rect x="34" y="34" width="32" height="32" fill="#ED232A" />
          </Svg>
        </View>
      );

    case 'icici':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.88} height={size * 0.88} viewBox="0 0 252 252">
            <Path
              fill="#EF8022"
              d="M82.4,74.3c44-44,97.3-55.2,119.1-25.5c21.3,30.1,2.3,90.4-41.7,134 c-44,44-97.8,55.6-119.1,25.5C19.3,178.2,37.9,117.9,82.4,74.3z"
            />
            <Path
              fill="#AC2930"
              d="M111.6,50.7c-5.1,3.7-9.7,7.9-14.8,12.5C58.2,101.7,42,154.1,61,180 c19.9,26.4,67.2,17.2,107.1-21.8c20.9-20.9,35.2-45,41.3-67.2c1.9-16.2-0.5-31.1-7.9-42.2C184.3,25.7,147.7,27.5,111.6,50.7z"
            />
            <Path
              fill="#FFFFFF"
              d="M164.9,49.3c5.1,5.6,1.9,16.7-7,25.5c-8.8,8.8-20.4,11.6-25.5,7 c-5.1-5.6-2.3-16.7,6.5-26C148.2,47,159.8,44.7,164.9,49.3L164.9,49.3z M133.3,204.6c-20.4,15.8-42.2,23.6-63,19.9 c8.8,0.5,15.8-9.3,21.8-22.2c6-13.4,9.3-25.5,12.5-37.1c3.7-18.5,4.2-31.5,1.9-34.8c-3.2-4.2-11.1-3.2-20.4,1.9 c-4.6,2.8-10.2,0.9-3.2-7.4s34.3-28.7,44.5-31.5c10.7-3.2,23.2,0.9,19,13C143.1,115.1,105.1,215.3,133.3,204.6z"
            />
          </Svg>
        </View>
      );

    case 'axis':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.8} height={size * 0.8} viewBox="0 0 285 255">
            <Path
              d="M 142.27,10.47 C 156.13,34.28 170.11,58.02 183.82,81.92 C 161.66,121.01 139.82,160.29 116.91,198.95 C 108.12,213.79 99.57,228.77 90.88,243.66 C 62.7,243.83 34.52,243.82 6.34,243.78 C 7.2,241.85 8.05,239.91 9.09,238.07 C 53.46,162.19 98,86.41 142.27,10.47 z"
              fill="#97144D"
            />
            <Path
              d="M 142.28,155.63 C 170.56,155.62 198.84,155.42 227.12,155.89 C 243.96,185.25 261.34,214.29 278.03,243.73 C 249.75,243.87 221.48,243.76 193.2,243.74 C 176.37,214.28 158.79,185.27 142.28,155.63 z"
              fill="#97144D"
            />
          </Svg>
        </View>
      );

    case 'kotak':
      return (
        <View style={wrapStyle('#ED1B24')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path
              d="M27 32 C17 32 12 41 12 50 C12 59 17 68 27 68 C37 68 44 57 50 50 C56 43 63 32 73 32 C83 32 88 41 88 50 C88 59 83 68 73 68 C63 68 56 57 50 50"
              stroke="#FFFFFF"
              strokeWidth="10"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
            <Path
              d="M50 50 C44 43 37 32 27 32"
              stroke="#003874"
              strokeWidth="10"
              strokeLinecap="round"
              fill="none"
            />
            <Path
              d="M50 50 C56 57 63 68 73 68"
              stroke="#003874"
              strokeWidth="10"
              strokeLinecap="round"
              fill="none"
            />
          </Svg>
        </View>
      );

    case 'pnb':
      return (
        <View style={wrapStyle('#A20000')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="36" stroke="#FFC20E" strokeWidth="6" fill="none" />
            <Path d="M30 35 H70" stroke="#FFC20E" strokeWidth="7" strokeLinecap="round" fill="none" />
            <Path d="M39 35 V55 C39 63 45 67 52 67" stroke="#FFC20E" strokeWidth="7" strokeLinecap="round" fill="none" />
            <Path d="M58 35 V68" stroke="#FFC20E" strokeWidth="7" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'bob':
      return (
        <View style={wrapStyle('#F26522')}>
          <Svg width={size * 0.8} height={size * 0.8} viewBox="0 0 100 100">
            <Path d="M22 68 C22 40 36 26 50 26 C64 26 78 40 78 68" stroke="#FFFFFF" strokeWidth="8" strokeLinecap="round" fill="none" />
            <Path d="M33 68 C33 49 41 40 50 40 C59 40 67 49 67 68" stroke="#FFFFFF" strokeWidth="7" strokeLinecap="round" fill="none" />
            <Path d="M18 68 H82" stroke="#FFFFFF" strokeWidth="7" strokeLinecap="round" fill="none" />
            <Circle cx="50" cy="56" r="6" fill="#FFFFFF" />
          </Svg>
        </View>
      );

    case 'canara':
      return (
        <View style={wrapStyle('#0076CE')}>
          <Svg width={size * 0.8} height={size * 0.8} viewBox="0 0 100 100">
            <Polygon points="50,14 82,66 18,66" stroke="#FFCC00" strokeWidth="7" strokeLinejoin="round" fill="none" />
            <Polygon points="50,86 18,34 82,34" stroke="#FFFFFF" strokeWidth="7" strokeLinejoin="round" fill="none" />
            <Circle cx="50" cy="50" r="9" fill="#FFCC00" />
          </Svg>
        </View>
      );

    case 'union':
      return (
        <View style={wrapStyle('#004890')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Path d="M26 24V54C26 66 36 76 48 76C60 76 70 66 70 54V24" stroke="#ED1C24" strokeWidth="10" strokeLinecap="round" fill="none" />
            <Path d="M38 24V54C38 60 42 66 48 66C54 66 58 60 58 54V24" stroke="#FFFFFF" strokeWidth="8" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'boi':
      return (
        <View style={wrapStyle('#E31E24')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Polygon points="50,12 61,38 89,38 66,54 75,80 50,64 25,80 34,54 11,38 39,38" fill="#FFB81C" />
            <Circle cx="50" cy="48" r="8" fill="#E31E24" />
          </Svg>
        </View>
      );

    case 'indianbank':
      return (
        <View style={wrapStyle('#183883')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            {[0, 120, 240].map((angle) => (
              <G key={angle} transform={`rotate(${angle} 50 50)`}>
                <Path
                  d="M32 33 C42 20, 58 20, 69 31 L73 27 L70 40 L59 41 L62 37 C54 29, 44 31, 38 39 Z"
                  fill="#FEB135"
                />
              </G>
            ))}
          </Svg>
        </View>
      );

    case 'idbi':
      return (
        <View style={wrapStyle('#006837')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Polygon points="50,16 82,50 50,84 18,50" fill="#FFC20E" />
            <Polygon points="50,28 72,50 50,72 28,50" fill="#006837" />
            <Circle cx="50" cy="50" r="8" fill="#FFC20E" />
          </Svg>
        </View>
      );

    case 'indusind':
      return (
        <View style={wrapStyle('#8B0000')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="38" stroke="#E5A823" strokeWidth="4" fill="none" />
            <Path d="M28 62 C34 46 44 42 56 42 C64 42 70 46 76 56 C74 42 66 32 50 32 C38 32 30 40 28 62Z" fill="#E5A823" />
            <Circle cx="62" cy="40" r="3" fill="#8B0000" />
          </Svg>
        </View>
      );

    case 'yes':
      return (
        <View style={wrapStyle('#0B3082')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Path d="M18 52 L39 73 L82 28" stroke="#FFFFFF" strokeWidth="11" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            <Path d="M52 59 L82 28" stroke="#ED1C24" strokeWidth="11" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'idfc':
      return (
        <View style={wrapStyle('#9B1B30')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Rect x="22" y="22" width="24" height="24" rx="4" fill="#FFFFFF" />
            <Rect x="54" y="22" width="24" height="24" rx="4" fill="#F3A83B" />
            <Rect x="22" y="54" width="24" height="24" rx="4" fill="#F3A83B" />
            <Rect x="54" y="54" width="24" height="24" rx="4" fill="#FFFFFF" />
          </Svg>
        </View>
      );

    case 'federal':
      return (
        <View style={wrapStyle('#003B70')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="38" stroke="#FFB81C" strokeWidth="6" fill="none" />
            <Path d="M32 38H68M32 50H58M32 62H68" stroke="#FFFFFF" strokeWidth="6" strokeLinecap="round" />
          </Svg>
        </View>
      );

    case 'rbl':
      return (
        <View style={wrapStyle('#002B49')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Rect x="24" y="24" width="22" height="22" rx="3" fill="#E31837" />
            <Rect x="54" y="24" width="22" height="22" rx="3" fill="#FFFFFF" />
            <Rect x="24" y="54" width="22" height="22" rx="3" fill="#00A3E0" />
            <Rect x="54" y="54" width="22" height="22" rx="3" fill="#E31837" />
          </Svg>
        </View>
      );

    case 'bandhan':
      return (
        <View style={wrapStyle('#C8102E')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="36" fill="#C8102E" stroke="#FFC72C" strokeWidth="4" />
            <Path d="M50 24 C58 36 62 46 62 56 C62 68 54 76 50 76 C46 76 38 68 38 56 C38 46 42 36 50 24Z" fill="#FFC72C" />
          </Svg>
        </View>
      );

    case 'aubank':
      return (
        <View style={wrapStyle('#5B2C6F')}>
          <Text style={{ fontSize: Math.max(8, Math.round(size * 0.4)), fontWeight: '900', color: '#E67E22' }}>
            AU
          </Text>
        </View>
      );

    case 'stanchart':
      return (
        <View style={wrapStyle('#0072CE')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Path d="M30 35C45 18 65 25 72 38C80 52 70 70 52 72C35 74 25 60 30 46" stroke="#009A44" strokeWidth="10" strokeLinecap="round" fill="none" />
            <Path d="M70 65C55 82 35 75 28 62C20 48 30 30 48 28C65 26 75 40 70 54" stroke="#FFFFFF" strokeWidth="8" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'dbs':
      return (
        <View style={wrapStyle('#000000')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Polygon points="50,18 68,36 50,54 32,36" fill="#FF3333" />
            <Polygon points="68,36 86,54 68,72 50,54" fill="#FF3333" />
            <Polygon points="50,54 68,72 50,90 32,72" fill="#FF3333" />
            <Polygon points="32,36 50,54 32,72 14,54" fill="#FF3333" />
          </Svg>
        </View>
      );

    case 'amex':
      return (
        <View style={wrapStyle('#002663')}>
          <Text style={{ fontSize: Math.max(6, Math.round(size * 0.25)), fontWeight: '900', color: '#FFFFFF', letterSpacing: 0.5 }}>
            AMEX
          </Text>
        </View>
      );

    case 'zerodha':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.64} height={size * 0.64} viewBox="0 0 24 24">
            <Path
              fill="#387ED1"
              d="M20.378 5.835A27.267 27.267 0 0124 12.169V0H13.666c2.486 1.343 4.763 3.308 6.712 5.835ZM5.48 1.297c-1.914 0-3.755.409-5.48 1.166V24h22.944C22.766 11.44 15 1.297 5.48 1.297z"
            />
          </Svg>
        </View>
      );

    case 'groww':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.85} height={size * 0.85} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="42" fill="#00D09C" />
            <Path d="M11 65.6 L38 44 L56 55 L89 34.4 A 42 42 0 0 1 11 65.6 Z" fill="#5367FF" />
          </Svg>
        </View>
      );

    case 'paytm':
      return (
        <View style={wrapStyle('#002E6E')}>
          <Text style={{ fontSize: Math.max(6, Math.round(size * 0.25)), fontWeight: '900', color: '#00BAF2' }}>
            paytm
          </Text>
        </View>
      );

    case 'cred':
      return (
        <View style={wrapStyle('#111111')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path d="M28 22H72V52C72 64 62 76 50 80C38 76 28 64 28 52V22Z" stroke="#FFFFFF" strokeWidth="7" fill="none" />
            <Path d="M42 36H58V50C58 56 54 60 50 62C46 60 42 56 42 50V36Z" fill="#FFFFFF" />
          </Svg>
        </View>
      );

    case 'jupiter':
      return (
        <View style={wrapStyle('#0F172A')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path d="M56 26V58C56 68 48 76 38 76C28 76 24 68 24 64" stroke="#FF5722" strokeWidth="11" strokeLinecap="round" fill="none" />
            <Circle cx="56" cy="18" r="6" fill="#FF5722" />
          </Svg>
        </View>
      );

    case 'fi':
      return (
        <View style={wrapStyle('#0C2228')}>
          <Text style={{ fontSize: Math.max(8, Math.round(size * 0.42)), fontWeight: '900', color: '#00E599' }}>
            fi
          </Text>
        </View>
      );

    case 'angelone':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.08)')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path d="M50 14 L20 82 H36 L50 48 Z" fill="#FF6B00" />
            <Path d="M50 14 L80 82 H64 L50 48 Z" fill="#2563EB" />
            <Path d="M38 66 H62 L56 54 H44 Z" fill="#00B894" />
          </Svg>
        </View>
      );

    case 'upstox':
      return (
        <View style={wrapStyle('#4C2A85')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path d="M30 32V52C30 64 40 72 50 72C60 72 70 64 70 52V32" stroke="#FFFFFF" strokeWidth="10" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'chase':
      return (
        <View style={wrapStyle('#117ACA')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Polygon points="50,18 78,18 64,42 36,42" fill="#FFFFFF" />
            <Polygon points="82,50 82,78 58,64 58,36" fill="#FFFFFF" />
            <Polygon points="50,82 22,82 36,58 64,58" fill="#FFFFFF" />
            <Polygon points="18,50 18,22 42,36 42,64" fill="#FFFFFF" />
          </Svg>
        </View>
      );

    case 'citi':
      return (
        <View style={wrapStyle('#003B70')}>
          <Text style={{ fontSize: Math.max(7, Math.round(size * 0.32)), fontWeight: '800', color: '#FFFFFF' }}>
            citi
          </Text>
        </View>
      );

    case 'hsbc':
      return (
        <View style={wrapStyle('#FFFFFF', 'rgba(0,0,0,0.1)')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Polygon points="15,50 35,30 35,70" fill="#DB0011" />
            <Polygon points="85,50 65,30 65,70" fill="#DB0011" />
            <Polygon points="50,50 35,30 65,30" fill="#DB0011" />
            <Polygon points="50,50 35,70 65,70" fill="#DB0011" />
          </Svg>
        </View>
      );

    case 'bofa':
      return (
        <View style={wrapStyle('#002D72')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Rect x="20" y="28" width="26" height="8" rx="2" fill="#E31837" />
            <Rect x="54" y="28" width="26" height="8" rx="2" fill="#E31837" />
            <Rect x="20" y="44" width="26" height="8" rx="2" fill="#FFFFFF" />
            <Rect x="54" y="44" width="26" height="8" rx="2" fill="#FFFFFF" />
            <Rect x="20" y="60" width="60" height="8" rx="2" fill="#E31837" />
          </Svg>
        </View>
      );

    case 'wellsfargo':
      return (
        <View style={wrapStyle('#CD1409')}>
          <Text style={{ fontSize: Math.max(6, Math.round(size * 0.25)), fontWeight: '900', color: '#FFCD00' }}>
            WF
          </Text>
        </View>
      );

    case 'barclays':
      return (
        <View style={wrapStyle('#00AEEF')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path
              d="M50 22 C54 22 57 25 56 30 L82 32 C76 42 68 46 60 47 L74 62 C64 62 56 60 54 57 L50 80 L46 57 C44 60 36 62 26 62 L40 47 C32 46 24 42 18 32 L44 30 C43 25 46 22 50 22 Z"
              fill="#FFFFFF"
            />
          </Svg>
        </View>
      );

    case 'central':
      return (
        <View style={wrapStyle('#004C97')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Circle cx="50" cy="50" r="34" stroke="#ED1C24" strokeWidth="10" fill="none" />
            <Circle cx="50" cy="50" r="18" fill="#FFFFFF" />
            <Circle cx="50" cy="50" r="9" fill="#004C97" />
          </Svg>
        </View>
      );

    case 'iob':
      return (
        <View style={wrapStyle('#0055A5')}>
          <Text style={{ fontSize: Math.max(7, Math.round(size * 0.32)), fontWeight: '900', color: '#FFCC00' }}>
            IOB
          </Text>
        </View>
      );

    case 'mahabank':
      return (
        <View style={wrapStyle('#0072BC')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path d="M22 72 V34 L50 56 L78 34 V72" stroke="#FFFFFF" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            <Circle cx="50" cy="24" r="6" fill="#FFCC00" />
          </Svg>
        </View>
      );

    case 'sib':
      return (
        <View style={wrapStyle('#C8102E')}>
          <Text style={{ fontSize: Math.max(7, Math.round(size * 0.34)), fontWeight: '900', color: '#FFFFFF' }}>
            SIB
          </Text>
        </View>
      );

    case 'kvb':
      return (
        <View style={wrapStyle('#006838')}>
          <Text style={{ fontSize: Math.max(7, Math.round(size * 0.32)), fontWeight: '900', color: '#FDB913' }}>
            KVB
          </Text>
        </View>
      );

    case 'onecard':
      return (
        <View style={wrapStyle('#18181b', 'rgba(255,255,255,0.22)')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path d="M38 30 L52 20 V80" stroke="#FFFFFF" strokeWidth="11" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            <Path d="M36 80 H66" stroke="#38BDF8" strokeWidth="9" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'slice':
      return (
        <View style={wrapStyle('#6C2BD9')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path
              d="M66 34 C60 27 42 26 35 33 C29 39 32 48 50 50 C68 52 71 61 65 67 C58 74 40 73 34 66"
              stroke="#FFFFFF"
              strokeWidth="11"
              strokeLinecap="round"
              fill="none"
            />
          </Svg>
        </View>
      );

    case 'airtel':
      return (
        <View style={wrapStyle('#E40000')}>
          <Svg width={size * 0.82} height={size * 0.82} viewBox="0 0 100 100">
            <Path
              d="M64 46 C64 31 54 22 41 24 C29 26 23 36 28 46 C33 56 49 54 61 46 C65 43 68 38 67 32 C66 44 65 62 72 74"
              stroke="#FFFFFF"
              strokeWidth="9.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
            <Path d="M32 68 C41 75 56 76 68 68" stroke="#FFFFFF" strokeWidth="8" strokeLinecap="round" fill="none" />
          </Svg>
        </View>
      );

    case 'jio':
      return (
        <View style={wrapStyle('#0A2885')}>
          <Text style={{ fontSize: Math.max(8, Math.round(size * 0.42)), fontWeight: '900', fontStyle: 'italic', color: '#FFFFFF' }}>
            Jio
          </Text>
        </View>
      );

    case 'apple':
      return (
        <View style={wrapStyle('#000000')}>
          <Svg width={size * 0.76} height={size * 0.76} viewBox="0 0 170 170">
            <Path
              fill="#FFFFFF"
              d="M150.37 130.25c-2.45 5.66-5.35 10.87-8.71 15.66-4.58 6.53-8.33 11.05-11.22 13.56-4.48 4.12-9.28 6.23-14.42 6.35-3.69 0-8.14-1.05-13.32-3.18-5.19-2.12-9.97-3.17-14.34-3.17-4.58 0-9.49 1.05-14.75 3.17-5.26 2.13-9.5 3.24-12.74 3.35-4.35.13-9.16-1.9-14.42-6.08-3.7-3.05-7.62-7.85-11.77-14.41-6.1-9.7-10.78-20.91-14.05-33.64-3.26-12.72-4.9-24.52-4.9-35.39 0-14.36 3.48-26.04 10.45-35.03 6.97-8.99 15.68-13.59 26.13-13.8 4.35 0 9.48 1.25 15.39 3.75 5.91 2.5 9.71 3.81 11.4 3.93 1.91-.12 5.92-1.5 12.03-4.14 6.11-2.64 11.22-3.83 15.33-3.56 10.46.66 18.94 4.54 25.43 11.64-8.92 5.45-13.25 12.87-12.98 22.28.27 8.94 3.82 16.31 10.66 22.12 6.84 5.81 14.88 9.07 24.12 9.77-2.39 7.42-5.44 15.14-9.15 23.16zM119.22 31.84c0-7.22 2.61-13.9 7.83-20.04 5.22-6.14 11.58-10.07 19.08-11.8 0 1.09.05 2.18.05 3.27 0 7.33-2.77 14.24-8.31 20.73-5.54 6.49-12.08 10.02-18.65 10.59-.22-.92-.35-1.84-.35-2.75z"
            />
          </Svg>
        </View>
      );

    case 'revolut':
      return (
        <View style={wrapStyle('#191C1F')}>
          <Text style={{ fontSize: Math.max(10, Math.round(size * 0.52)), fontWeight: '900', color: '#FFFFFF' }}>
            R
          </Text>
        </View>
      );

    case 'paypal':
      return (
        <View style={wrapStyle('#003087')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path d="M36 74L42 26H62C72 26 78 32 76 42C74 52 66 56 56 56H48L44 74H36Z" fill="#009CDE" />
            <Path d="M30 68L36 20H56C66 20 72 26 70 36C68 46 60 50 50 50H42L38 68H30Z" fill="#FFFFFF" />
          </Svg>
        </View>
      );

    case 'wise':
      return (
        <View style={wrapStyle('#9FE870')}>
          <Svg width={size * 0.78} height={size * 0.78} viewBox="0 0 100 100">
            <Path d="M22 30H78L62 50L74 50L44 78L48 54H30L42 38H22V30Z" fill="#163300" />
          </Svg>
        </View>
      );

    default: {
      const clean = name.trim();
      const initials =
        clean
          .split(/\s+/)
          .slice(0, 2)
          .map((w) => w[0])
          .join('')
          .toUpperCase() || 'BK';
      const fallbackColors = ['#0f766e', '#1d4ed8', '#7c3aed', '#be123c', '#b45309', '#0369a1'];
      let hash = 0;
      for (let i = 0; i < clean.length; i++) {
        hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
      }
      return (
        <View style={wrapStyle(fallbackColors[hash % fallbackColors.length], 'rgba(255,255,255,0.2)')}>
          <Text
            style={{
              fontSize: Math.max(8, Math.floor(size * 0.38)),
              fontWeight: '800',
              color: '#ffffff',
            }}
          >
            {initials}
          </Text>
        </View>
      );
    }
  }
};
