import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IconAlert, IconCheck, IconUndo, IconX } from './Icons';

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
  onDismiss: () => void;
}

const FloatingToastCard: React.FC<FloatingToastCardProps> = ({
  variant,
  title,
  subtitle,
  durationMs,
  action,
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

  return (
    <div
      className={`floating-toast floating-toast--${variant}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="floating-toast-body">
        <span className={`floating-toast-icon floating-toast-icon--${variant}`}>
          {isError ? <IconAlert size={13} /> : <IconCheck size={13} />}
        </span>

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
              onClick={() => {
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
            onClick={onDismiss}
          >
            <IconX size={13} />
          </button>
        </div>
      </div>

      {durationMs > 0 ? (
        <div className="floating-toast-progress" aria-hidden="true">
          <div
            className={`floating-toast-progress-bar floating-toast-progress-bar--${variant} ${
              paused ? 'is-paused' : ''
            }`}
            style={{ animationDuration: `${durationMs}ms` }}
          />
        </div>
      ) : null}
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
  onDismiss,
}) => {
  const ctx = useToast();
  const resolvedDuration = durationMs ?? defaultToastDurationMs(variant);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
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
        onDismiss={onDismiss}
      />
    </div>
  );
};
