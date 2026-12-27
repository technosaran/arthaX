"use client";

import React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface SectionErrorBoundaryProps {
  sectionName: string;
  children: React.ReactNode;
}

interface SectionErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Isolates unexpected render exceptions per dashboard/section tab so one faulty
 * widget never unmounts the entire ArthaX workspace shell.
 */
export class SectionErrorBoundary extends React.Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  constructor(props: SectionErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): SectionErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "Unexpected rendering error",
    };
  }

  override componentDidCatch(error: Error): void {
    console.error(`[SectionErrorBoundary:${this.props.sectionName}]`, error?.message || error);
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: "" });
  };

  override render() {
    if (this.state.hasError) {
      return (
        <div className="p-6 flex items-center justify-center min-h-[280px]">
          <div className="max-w-md w-full rounded-2xl border border-amber-500/30 bg-[var(--app-card)] p-5 text-center space-y-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-400 flex items-center justify-center mx-auto">
              <AlertTriangle size={20} />
            </div>
            <h3 className="text-sm font-bold text-[var(--app-fg)]">
              Unable to render {this.props.sectionName}
            </h3>
            <p className="text-xs text-[var(--app-muted)]">
              A recoverable UI error occurred in this section. Retry rendering or switch tabs safely.
            </p>
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 text-slate-950 text-xs font-bold hover:bg-emerald-400 transition-colors cursor-pointer"
            >
              <RotateCcw size={13} />
              Retry {this.props.sectionName}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
