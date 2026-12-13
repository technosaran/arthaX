"use client";

import React from "react";

export interface PageHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  description,
  icon,
  actions,
  className = "",
}) => {
  return (
    <div
      className={`flex flex-col lg:flex-row lg:items-center lg:flex-wrap justify-between gap-4 pb-5 sm:pb-6 mb-6 sm:mb-8 border-b border-[var(--app-border)] select-none ${className}`}
    >
      <div className="space-y-1 min-w-0 flex-1 lg:min-w-[260px]">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[var(--app-fg)] flex items-center gap-2 flex-wrap text-balance">
            {icon && <span className="flex-shrink-0">{icon}</span>}
            {title}
          </h1>
        </div>
        {description && (
          <p className="text-xs sm:text-sm text-[var(--app-muted)] font-normal max-w-2xl text-pretty">
            {description}
          </p>
        )}
      </div>

      {actions && (
        <div className="flex items-center gap-2.5 flex-wrap min-w-0 max-w-full">
          {actions}
        </div>
      )}
    </div>
  );
};

export default PageHeader;
