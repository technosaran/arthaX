"use client";

import { useCallback } from "react";
import { createClient } from "@/utils/supabase/client";

export interface MfaFactorSummary {
  id: string;
  factorType: string;
  friendlyName: string;
  status: string;
}

export interface TotpEnrollResult {
  factorId: string;
  qrCode: string;
  secret: string;
  friendlyName: string;
}

export function useSecurityMfa() {
  const listMfaFactors = useCallback(async (): Promise<MfaFactorSummary[]> => {
    const supabase = createClient();
    const { data } = await supabase.auth.mfa.listFactors();
    const rawAll = data?.all || [];
    return rawAll.map((f) => ({
      id: f.id,
      factorType: f.factor_type || "totp",
      friendlyName: f.friendly_name || "Authenticator App",
      status: f.status || "verified",
    }));
  }, []);

  const enrollTotpFactor = useCallback(async (friendlyName: string): Promise<TotpEnrollResult> => {
    const supabase = createClient();
    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: friendlyName.trim() || "ArthaX Authenticator",
    });
    if (error || !data) {
      throw new Error(error?.message || "Could not start TOTP enrollment.");
    }
    return {
      factorId: data.id,
      qrCode: data.totp?.qr_code || "",
      secret: data.totp?.secret || "",
      friendlyName: data.friendly_name || friendlyName.trim() || "ArthaX Authenticator",
    };
  }, []);

  const verifyMfaCode = useCallback(async (factorId: string, code: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase.auth.mfa.challengeAndVerify({
      factorId,
      code,
    });
    if (error) {
      throw new Error(error.message || "Invalid authenticator code.");
    }
  }, []);

  const unenrollMfaFactor = useCallback(async (factorId: string): Promise<void> => {
    const supabase = createClient();
    const { error } = await supabase.auth.mfa.unenroll({ factorId });
    if (error) {
      throw new Error(error.message || "Could not remove MFA factor (AAL2 session may be required).");
    }
  }, []);

  return {
    listMfaFactors,
    enrollTotpFactor,
    verifyMfaCode,
    unenrollMfaFactor,
  };
}
