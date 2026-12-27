import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IconUndo, IconX } from './Icons';

export type FloatingToastVariant = 'success' | 'error' | 'info';

export interface FloatingToastAction {
  label: string;
  onClick: () => void | Promise<void>;
  disabled?: boolean;
  icon?: 'undo';
}

export interface FloatingToastInput {
  id?: string;
  variant: FloatingToastVariant;
  title: string;
  subtitle?: string;
  durationMs?: number;
  action?: FloatingToastAction;
  onClick?: () => void;
  onDismiss?: () => void;
}

interface FloatingToastRecord extends FloatingToastInput {
  id: string;
  durationMs: number;
}

interface ToastContextValue {
  toasts: FloatingToastRecord[];
  pushToast: (toast: FloatingToastInput) => string;
  dismissToast: (id: string) => void;
  removeToast: (id: string) => void;
  clearToasts: () => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const MAX_STACKED_TOASTS = 3;

function defaultToastDurationMs(variant: FloatingToastVariant): number {
  return variant === 'error' ? 8000 : 4500;
}

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<FloatingToastRecord[]>([]);
  const toastsRef = useRef<FloatingToastRecord[]>(toasts);
  toastsRef.current = toasts;
  const counterRef = useRef(0);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const dismissToast = useCallback((id: string) => {
    const target = toastsRef.current.find((item) => item.id === id);
    setToasts((prev) => prev.filter((item) => item.id !== id));
    if (target?.onDismiss) {
      target.onDismiss();
    }
  }, []);

  const clearToasts = useCallback(() => {
    setToasts([]);
  }, []);

  const pushToast = useCallback((toast: FloatingToastInput): string => {
    counterRef.current += 1;
    const id = toast.id ?? `toast-${counterRef.current}`;
    const durationMs = toast.durationMs ?? defaultToastDurationMs(toast.variant);
    const nextRecord: FloatingToastRecord = {
      ...toast,
      id,
      durationMs,
    };
    setToasts((prev) => {
      const deduped = prev.filter((item) => item.id !== id);
      return [...deduped, nextRecord].slice(-MAX_STACKED_TOASTS);
    });
    return id;
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({ toasts, pushToast, dismissToast, removeToast, clearToasts }),
    [toasts, pushToast, dismissToast, removeToast, clearToasts],
  );

  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
};

function useToast(): ToastContextValue | null {
  return useContext(ToastContext);
}

interface FloatingToastCardProps {
  variant: FloatingToastVariant;
  title: string;
  subtitle?: string;
  durationMs: number;
  action?: FloatingToastAction;
  onClick?: () => void;
  onDismiss: () => void;
}

const FloatingToastCard: React.FC<FloatingToastCardProps> = ({
  variant,
  title,
  subtitle,
  durationMs,
  action,
  onClick,
  onDismiss,
}) => {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || durationMs <= 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      onDismiss();
    }, durationMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [paused, durationMs, onDismiss]);

  const isError = variant === 'error';
  const isClickable = Boolean(onClick);

  return (
    <div
      className={`floating-toast floating-toast--${variant}${isClickable ? ' floating-toast--clickable' : ''}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      tabIndex={isClickable ? 0 : undefined}
      onClick={
        onClick
          ? () => {
              onClick();
              onDismiss();
            }
          : undefined
      }
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
                onDismiss();
              }
            }
          : undefined
      }
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="floating-toast-body">
        <span
          className={`floating-toast-ring-dot floating-toast-ring-dot--${variant}`}
          aria-hidden="true"
        />

        <div className="floating-toast-copy">
          <div className="floating-toast-title">{title}</div>
          {subtitle ? <div className="floating-toast-subtitle">{subtitle}</div> : null}
        </div>

        <div className="floating-toast-actions">
          {action ? (
            <button
              type="button"
              className="floating-toast-action-btn"
              disabled={action.disabled}
              onClick={(e) => {
                e.stopPropagation();
                void action.onClick();
              }}
            >
              {action.icon === 'undo' ? <IconUndo size={13} /> : null}
              <span>{action.label}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="floating-toast-close"
            aria-label="Đóng thông báo"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss();
            }}
          >
            <IconX size={13} />
          </button>
        </div>
      </div>
    </div>
  );
};

export const ToastViewport: React.FC = () => {
  const ctx = useToast();
  if (!ctx || ctx.toasts.length === 0) {
    return null;
  }

  return (
    <div className="floating-toast-viewport" aria-label="Thông báo hệ thống">
      {ctx.toasts.map((toast) => (
        <FloatingToastCard
          key={toast.id}
          variant={toast.variant}
          title={toast.title}
          subtitle={toast.subtitle}
          durationMs={toast.durationMs}
          action={toast.action}
          onClick={toast.onClick}
          onDismiss={() => ctx.dismissToast(toast.id)}
        />
      ))}
    </div>
  );
};

export interface FloatingToastBannerProps {
  toastId: string;
  variant: FloatingToastVariant;
  title: string;
  subtitle?: string;
  durationMs?: number;
  action?: FloatingToastAction;
  onClick?: () => void;
  onDismiss: () => void;
}

/**
 * Renders a transient top-right floating toast.
 * Uses the app-wide ToastViewport when wrapped in ToastProvider, and falls back
 * to a self-hosted top-right viewport when rendered in isolation (e.g. unit tests).
 */
export const FloatingToastBanner: React.FC<FloatingToastBannerProps> = ({
  toastId,
  variant,
  title,
  subtitle,
  durationMs,
  action,
  onClick,
  onDismiss,
}) => {
  const ctx = useToast();
  const resolvedDuration = durationMs ?? defaultToastDurationMs(variant);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const onClickRef = useRef(onClick);
  onClickRef.current = onClick;
  const hasOnClick = Boolean(onClick);
  const actionRef = useRef(action);
  actionRef.current = action;
  const actionKey = action
    ? `${action.label}|${Boolean(action.disabled)}|${action.icon ?? ''}`
    : '';

  const pushToast = ctx?.pushToast;
  const removeToast = ctx?.removeToast;

  useEffect(() => {
    if (!pushToast || !removeToast) {
      return;
    }
    const stableAction: FloatingToastAction | undefined = actionRef.current
      ? {
          label: actionRef.current.label,
          disabled: actionRef.current.disabled,
          icon: actionRef.current.icon,
          onClick: () => actionRef.current?.onClick(),
        }
      : undefined;
    pushToast({
      id: toastId,
      variant,
      title,
      subtitle,
      durationMs: resolvedDuration,
      action: stableAction,
      onClick: hasOnClick ? () => onClickRef.current?.() : undefined,
      onDismiss: () => onDismissRef.current(),
    });
    return () => {
      removeToast(toastId);
    };
  }, [
    pushToast,
    removeToast,
    toastId,
    variant,
    title,
    subtitle,
    resolvedDuration,
    actionKey,
    hasOnClick,
  ]);

  if (ctx) {
    return null;
  }

  return (
    <div className="floating-toast-viewport" aria-label="Thông báo hệ thống">
      <FloatingToastCard
        variant={variant}
        title={title}
        subtitle={subtitle}
        durationMs={resolvedDuration}
        action={action}
        onClick={onClick}
        onDismiss={onDismiss}
      />
    </div>
  );
};
