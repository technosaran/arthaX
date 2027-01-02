"use client";

import React, { useState, useEffect, useCallback } from "react";
import { Bot, Copy, CheckCircle2, RefreshCw, Eye, EyeOff } from "lucide-react";
import { CompactIntegrationCard } from "@/components/settings/CompactIntegrationCard";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useToast } from "@/context/ToastContext";
import { getBaseUrl } from "@/config/seo";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { fetchWithNetworkRetry } from "@/utils/apiClient";

export type ConnectionMode = "remote" | "local";
export type ClientPreset = "claude" | "cursor" | "muse";

export function getMcpRemoteConfig(
  _client: ClientPreset,
  token: string = "YOUR_PERSONAL_MCP_TOKEN",
  hostUrl: string = getBaseUrl()
): string {
  const endpoint = `${hostUrl}/api/v1/mcp`;
  const displayToken = token || "YOUR_PERSONAL_MCP_TOKEN";

  return JSON.stringify(
    {
      mcpServers: {
        arthax: {
          url: endpoint,
          headers: {
            Authorization: `Bearer ${displayToken}`,
          },
        },
      },
    },
    null,
    2
  );
}

export function getMcpClientConfig(
  client: ClientPreset,
  userId: string,
  supabaseUrl: string = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://your-project.supabase.co"
): string {
  if (client === "muse" || client === "claude") {
    return JSON.stringify(
      {
        mcpServers: {
          arthax: {
            command: "npx",
            args: ["-y", "tsx", "src/mcp/server.ts"],
            cwd: "${workspaceFolder}",
            env: {
              NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
              SUPABASE_SERVICE_ROLE_KEY: "YOUR_SUPABASE_SERVICE_ROLE_KEY",
              ARTHAX_USER_ID: userId || "YOUR_USER_ID",
            },
          },
        },
      },
      null,
      2
    );
  }

  // Cursor / Antigravity Local
  return JSON.stringify(
    {
      mcpServers: {
        arthax: {
          command: "npx",
          args: ["-y", "tsx", "src/mcp/server.ts"],
          cwd: "${workspaceFolder}",
        },
      },
    },
    null,
    2
  );
}

interface McpIntegrationCardProps {
  userId: string;
}

export const McpIntegrationCard: React.FC<McpIntegrationCardProps> = ({ userId }) => {
  const { showToast } = useToast();
  const [selectedClient, setSelectedClient] = useState<ClientPreset>("claude");
  const [copiedConfig, setCopiedConfig] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [personalToken, setPersonalToken] = useState<string>("");
  const [loadingToken, setLoadingToken] = useState<boolean>(false);
  const [tokenError, setTokenError] = useState<boolean>(false);

  const fetchPersonalToken = useCallback(async (isRefresh = false) => {
    if (!userId) return;
    setLoadingToken(true);
    setTokenError(false);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const res = await fetchWithNetworkRetry("/api/v1/mcp/token", {
        method: "POST",
        headers,
      });
      if (!res.ok) throw new Error("Failed to issue personal MCP token");
      const json = await res.json();
      const issued = json?.data?.token || json?.token;
      if (typeof issued === "string" && issued.startsWith("ax_mcp_")) {
        setPersonalToken(issued);
        setTokenError(false);
        if (isRefresh) {
          showToast("MCP Token Refreshed", "Your signed personal MCP token has been updated.", "success");
        }
      } else {
        setTokenError(true);
      }
    } catch {
      setTokenError(true);
      if (isRefresh) {
        showToast("Token Error", "Could not generate a personal MCP token right now.", "error");
      }
    } finally {
      setLoadingToken(false);
    }
  }, [userId, showToast]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchPersonalToken(false);
    }, 0);
    return () => clearTimeout(t);
  }, [fetchPersonalToken]);

  const hostUrl =
    typeof window !== "undefined" && window.location.origin
      ? window.location.origin
      : getBaseUrl();

  const maskedToken = personalToken
    ? `${personalToken.slice(0, 12)}••••••••••••${personalToken.slice(-4)}`
    : "YOUR_PERSONAL_MCP_TOKEN";

  const displayConfig = getMcpRemoteConfig(
    selectedClient,
    showToken ? (personalToken || "YOUR_PERSONAL_MCP_TOKEN") : maskedToken,
    hostUrl
  );

  const copyConfigText = getMcpRemoteConfig(
    selectedClient,
    personalToken || "YOUR_PERSONAL_MCP_TOKEN",
    hostUrl
  );

  const handleCopyConfig = async () => {
    if (!personalToken) {
      showToast("Token Pending", "Wait for your personal signed MCP token to finish loading.", "warning");
      return;
    }
    try {
      await navigator.clipboard.writeText(copyConfigText);
      setCopiedConfig(true);
      showToast(
        "Config Copied",
        `Signed MCP configuration for ${selectedClient === "claude" ? "Claude Desktop" : selectedClient === "cursor" ? "Cursor" : "Muse"} copied.`,
        "success"
      );
      setTimeout(() => setCopiedConfig(false), 2000);
    } catch {
      showToast("Copy Failed", "Could not copy configuration.", "error");
    }
  };

  return (
    <CompactIntegrationCard
      icon={<Bot size={15} />}
      iconClassName="bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
      title="AI Assistant (MCP)"
      subtitle="Connect Claude Desktop, Cursor, or Muse via personal MCP bearer token."
      badge={
        <Badge variant={personalToken ? "emerald" : tokenError ? "amber" : "neutral"} dot size="xs">
          {loadingToken
            ? "Issuing..."
            : personalToken
              ? "Active"
              : userId && tokenError
                ? "Unavailable"
                : "Sign In"}
        </Badge>
      }
      quickActions={
        <Button
          variant="outline"
          size="xs"
          onClick={handleCopyConfig}
          disabled={!personalToken}
          className="text-emerald-600 dark:text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/10"
        >
          {copiedConfig ? <CheckCircle2 size={12} className="mr-1 text-emerald-400" /> : <Copy size={12} className="mr-1" />}
          <span>{copiedConfig ? "Copied" : "Copy"}</span>
        </Button>
      }
    >
      {/* Client Selector & 1-Click Copy */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <SegmentedControl<ClientPreset>
          size="sm"
          value={selectedClient}
          onChange={(val) => setSelectedClient(val)}
          options={[
            { value: "claude", label: "Claude Desktop" },
            { value: "cursor", label: "Cursor" },
            { value: "muse", label: "Muse" },
          ]}
        />
        <div className="flex items-center gap-2 flex-wrap">
          {personalToken && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowToken((prev) => !prev)}
              className="h-8 px-2.5 text-xs gap-1.5"
              title={showToken ? "Mask personal MCP token" : "Reveal personal MCP token"}
            >
              {showToken ? <EyeOff size={12} /> : <Eye size={12} />}
              <span>{showToken ? "Hide Token" : "Reveal Token"}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => fetchPersonalToken(true)}
            disabled={loadingToken || !userId}
            className="h-8 px-2.5 text-xs gap-1.5"
            title="Regenerate signed personal MCP token"
          >
            <RefreshCw size={12} className={loadingToken ? "animate-spin" : ""} />
            <span>Refresh</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleCopyConfig}
            disabled={!personalToken}
            className="h-8 px-3 text-xs flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/10"
          >
            {copiedConfig ? <CheckCircle2 size={13} className="text-emerald-400" /> : <Copy size={13} />}
            <span>{copiedConfig ? "Copied!" : "Copy Configuration"}</span>
          </Button>
        </div>
      </div>

      {/* Clean Code Box */}
      <div className="rounded-lg border border-[var(--app-border)] bg-[#0d1117] text-[#e6edf3] p-2.5 font-mono text-xs shadow-inner">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-gray-300">
          {displayConfig}
        </pre>
      </div>

      <p className="text-[11px] text-[var(--app-muted)]">
        {selectedClient === "claude" && (
          <>
            Paste into <code className="font-mono text-[10px] text-emerald-700 dark:text-emerald-300 px-1 py-0.5 rounded bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">claude_desktop_config.json</code> and restart Claude.
          </>
        )}
        {selectedClient === "cursor" && (
          <>
            Paste under <strong>Settings &gt; Features &gt; MCP &gt; Add New MCP Server</strong>.
          </>
        )}
        {selectedClient === "muse" && <>Paste this configuration in Muse MCP settings.</>}
      </p>
    </CompactIntegrationCard>
  );
};
