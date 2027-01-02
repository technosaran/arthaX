"use client";

import React, { useEffect, useRef, useId } from "react";
import { X } from "lucide-react";

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl" | "2xl";
  showCloseButton?: boolean;
}

const openModalStack: symbol[] = [];
let openModalBodyLockCount = 0;

export const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
  showCloseButton = true,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const modalInstanceIdRef = useRef<symbol>(Symbol("modal"));
  const titleId = useId();
  const descriptionId = useId();

  // Save prior focus, focus inside modal on open, and restore prior focus on close (WCAG 2.4.3)
  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const focusFirst = () => {
      const container = modalRef.current;
      if (!container) return;
      const focusable = container.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        container.focus();
      }
    };

    const timer = requestAnimationFrame(focusFirst);
    return () => {
      cancelAnimationFrame(timer);
      const prev = previousFocusRef.current;
      if (prev && typeof prev.focus === "function" && document.contains(prev)) {
        prev.focus();
      }
    };
  }, [isOpen]);

  // Trap Tab / Shift+Tab inside dialog and close only the topmost stacked modal on Escape
  useEffect(() => {
    if (!isOpen) return;
    const modalToken = modalInstanceIdRef.current;
    openModalStack.push(modalToken);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (openModalStack[openModalStack.length - 1] !== modalToken) {
          return;
        }
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "Tab" && modalRef.current) {
        const focusable = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);

        if (focusable.length === 0) {
          e.preventDefault();
          modalRef.current.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modalRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !modalRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      const idx = openModalStack.lastIndexOf(modalToken);
      if (idx !== -1) openModalStack.splice(idx, 1);
    };
  }, [isOpen, onClose]);

  // Ref-counted body scroll lock across stacked modals
  useEffect(() => {
    if (!isOpen) return;
    openModalBodyLockCount += 1;
    if (openModalBodyLockCount === 1) {
      document.body.style.overflow = "hidden";
    }
    return () => {
      openModalBodyLockCount = Math.max(0, openModalBodyLockCount - 1);
      if (openModalBodyLockCount === 0) {
        document.body.style.overflow = "";
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const sizeClasses: Record<string, string> = {
    sm: "max-w-sm",
    md: "max-w-lg",
    lg: "max-w-2xl",
    xl: "max-w-3xl",
    "2xl": "max-w-4xl",
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-y-auto overscroll-contain">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/75 backdrop-blur-xs transition-opacity animate-in fade-in duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Modal Dialog Box */}
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={`relative w-full ${sizeClasses[size]} rounded-2xl border p-3.5 sm:p-4.5 shadow-2xl z-10 transition-all duration-200 animate-in fade-in zoom-in-95 my-auto max-h-[92vh] flex flex-col outline-hidden`}
        style={{
          backgroundColor: "var(--app-card)",
          borderColor: "var(--app-border)",
          color: "var(--app-fg)",
          boxShadow: "var(--app-shadow)",
        }}
      >
        {/* Header */}
        {(title || showCloseButton) && (
          <div className="flex items-start justify-between gap-3 pb-2 sm:pb-2.5 border-b border-[var(--app-border-subtle)] flex-shrink-0">
            <div className="min-w-0 pr-2">
              {title && (
                <h2 id={titleId} className="text-sm sm:text-base font-bold tracking-tight text-[var(--app-fg)] truncate">
                  {title}
                </h2>
              )}
              {description && (
                <p id={descriptionId} className="text-[11px] text-[var(--app-muted)] mt-0.5 leading-snug">
                  {description}
                </p>
              )}
            </div>

            {showCloseButton && (
              <button
                type="button"
                onClick={onClose}
                className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] hover:bg-[var(--app-card-hover)] flex items-center justify-center text-[var(--app-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer flex-shrink-0 active:scale-95"
                aria-label="Close dialog"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {/* Content with smooth scrolling and dedicated scrollbar breathing room */}
        <div className="py-2 sm:py-2.5 overflow-y-auto flex-1 min-h-0 pr-0.5 sm:pr-1 [scrollbar-gutter:auto]">
          {children}
        </div>

        {/* Fixed Footer if provided */}
        {footer && (
          <div className="pt-2 sm:pt-2.5 border-t border-[var(--app-border-subtle)] flex-shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

export default Modal;
