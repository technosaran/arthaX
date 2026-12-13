import React from 'react';
import { View } from 'react-native';
import Svg, {
  Defs,
  LinearGradient as SvgLinearGradient,
  RadialGradient as SvgRadialGradient,
  Stop,
  Rect,
  Circle,
  Path,
} from 'react-native-svg';

interface ArthaXLogoProps {
  size?: number;
}

/**
 * Canonical arthaX Sovereign Brand Mark for React Native / Expo.
 * Matches src/components/Logo.tsx and src/app/icon.svg.
 */
export const ArthaXLogo: React.FC<ArthaXLogoProps> = ({ size = 64 }) => {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.24),
        overflow: 'hidden',
      }}
    >
      <Svg width={size} height={size} viewBox="0 0 100 100" fill="none">
        <Defs>
          <SvgLinearGradient id="axMobBg" x1="0" y1="0" x2="100" y2="100" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#0F141D" />
            <Stop offset="50%" stopColor="#080C12" />
            <Stop offset="100%" stopColor="#020407" />
          </SvgLinearGradient>
          <SvgRadialGradient id="axMobAura" cx="50" cy="48" r="44" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#00F5A0" stopOpacity="0.35" />
            <Stop offset="45%" stopColor="#00D26A" stopOpacity="0.14" />
            <Stop offset="75%" stopColor="#0EA5E9" stopOpacity="0.05" />
            <Stop offset="100%" stopColor="#000000" stopOpacity="0" />
          </SvgRadialGradient>
          <SvgLinearGradient id="axMobRim" x1="0" y1="0" x2="100" y2="100" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="rgba(255,255,255,0.35)" />
            <Stop offset="35%" stopColor="rgba(0,245,160,0.4)" />
            <Stop offset="70%" stopColor="rgba(14,165,233,0.25)" />
            <Stop offset="100%" stopColor="rgba(255,255,255,0.06)" />
          </SvgLinearGradient>
          <SvgLinearGradient id="axMobEmerald" x1="18" y1="18" x2="82" y2="82" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#00F5A0" />
            <Stop offset="30%" stopColor="#10B981" />
            <Stop offset="70%" stopColor="#059669" />
            <Stop offset="100%" stopColor="#047857" />
          </SvgLinearGradient>
          <SvgLinearGradient id="axMobCyan" x1="18" y1="28" x2="82" y2="76" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#38BDF8" />
            <Stop offset="40%" stopColor="#0EA5E9" />
            <Stop offset="80%" stopColor="#0284C7" />
            <Stop offset="100%" stopColor="#0369A1" />
          </SvgLinearGradient>
          <SvgLinearGradient id="axMobFore" x1="82" y1="24" x2="22" y2="78" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#FFFFFF" />
            <Stop offset="25%" stopColor="#6EE7B7" />
            <Stop offset="65%" stopColor="#10B981" />
            <Stop offset="100%" stopColor="#047857" />
          </SvgLinearGradient>
          <SvgLinearGradient id="axMobApex" x1="50" y1="12" x2="50" y2="26" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#FFFFFF" />
            <Stop offset="100%" stopColor="#00F5A0" />
          </SvgLinearGradient>
        </Defs>

        <Rect
          x="2"
          y="2"
          width="96"
          height="96"
          rx="24"
          fill="url(#axMobBg)"
          stroke="url(#axMobRim)"
          strokeWidth="1.5"
        />
        <Rect x="2" y="2" width="96" height="96" rx="24" fill="url(#axMobAura)" />
        <Circle
          cx="50"
          cy="50"
          r="32"
          stroke="rgba(255,255,255,0.06)"
          strokeWidth="1"
          strokeDasharray="3 3"
        />
        <Path d="M22 30 L78 74" stroke="url(#axMobCyan)" strokeWidth="10" strokeLinecap="round" />
        <Path
          d="M22 74 L47.5 18.5 C48.8 16 51.2 16 52.5 18.5 L78 74"
          stroke="url(#axMobEmerald)"
          strokeWidth="10.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <Path d="M78 30 L50 52 L22 74" stroke="url(#axMobFore)" strokeWidth="10" strokeLinecap="round" />
        <Rect x="32.75" y="49.75" width="34.5" height="4.5" rx="2.25" fill="#FFFFFF" opacity={0.95} />
        <Circle cx="50" cy="52" r="3" fill="#00F5A0" />
        <Circle cx="50" cy="52" r="1.5" fill="#FFFFFF" />
        <Circle cx="50" cy="18" r="3.2" fill="url(#axMobApex)" />
        <Circle cx="50" cy="18" r="1.5" fill="#FFFFFF" />
      </Svg>
    </View>
  );
};
