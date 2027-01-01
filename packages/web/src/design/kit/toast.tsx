import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "./button.js";
import type { Tone } from "./notice.js";
import "./toast.css";

/**
 * Toast (toast.css): a result that lands after the person has moved on, said where it cannot cover
 * what they are working on: a column in the bottom corner on the header's edge, at most three at a
 * time, newest at the bottom. It never takes the focus and is never the only place a result is said:
 * the control that started the work also shows it (Confirmation). Info and success leave by
 * themselves after a while (held while the pointer or the focus is on them); a warning or an error
 * stays until dismissed. Each says what happened and what to do next.
 *
 * `ToastProvider` holds the column; `useToast()` gives `show`, which returns a function that
 * dismisses the toast it made.
 */

export interface ToastInput {
  readonly tone: Tone;
  /** What just happened, in a few plain words. */
  readonly title: string;
  /** What it means and what to do next. */
  readonly text?: ReactNode;
  /** A next step: a link or a button. */
  readonly action?: ReactNode;
  /** Keep it until dismissed, whatever its tone. */
  readonly stay?: boolean;
}

interface Item extends ToastInput {
  readonly id: number;
  readonly leaving: boolean;
}

/** How long an info or a success toast stays, in milliseconds. */
export const TOAST_STAYS_MS = 7000;
const MOST = 3;

type Show = (t: ToastInput) => () => void;
const ToastContext = createContext<Show>(() => () => undefined);

export const useToast = (): Show => useContext(ToastContext);

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  const [items, setItems] = useState<readonly Item[]>([]);
  const next = useRef(0);

  const dismiss = useCallback((id: number) => {
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
  }, []);
  const remove = useCallback((id: number) => {
    setItems((xs) => xs.filter((x) => x.id !== id));
  }, []);
  const show = useCallback<Show>(
    (t) => {
      next.current += 1;
      const id = next.current;
      setItems((xs) => {
        const kept = xs.filter((x) => !x.leaving);
        const over = kept.length + 1 - MOST;
        const older = over > 0 ? new Set(kept.slice(0, over).map((x) => x.id)) : new Set<number>();
        return [
          ...xs.map((x) => (older.has(x.id) ? { ...x, leaving: true } : x)),
          { ...t, id, leaving: false },
        ];
      });
      return () => dismiss(id);
    },
    [dismiss],
  );

  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <section className="ts" aria-label="Notifications">
        <ol className="ts-list" aria-live="polite">
          {items.map((item) => (
            <Toast key={item.id} item={item} onDismiss={dismiss} onGone={remove} />
          ))}
        </ol>
      </section>
    </ToastContext.Provider>
  );
}

function Toast({
  item,
  onDismiss,
  onGone,
}: {
  readonly item: Item;
  readonly onDismiss: (id: number) => void;
  readonly onGone: (id: number) => void;
}) {
  const stays = item.stay === true || item.tone === "warning" || item.tone === "error";
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (stays || held || item.leaving) return;
    const timer = setTimeout(() => onDismiss(item.id), TOAST_STAYS_MS);
    return () => clearTimeout(timer);
  }, [stays, held, item.leaving, item.id, onDismiss]);

  return (
    <li
      className="ts-item"
      data-tone={item.tone}
      data-leaving={item.leaving ? "" : undefined}
      role={item.tone === "error" ? "alert" : undefined}
      onAnimationEnd={(e) => {
        if (item.leaving && e.target === e.currentTarget) onGone(item.id);
      }}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <i className="ts-mark" aria-hidden="true" />
      <div className="ts-body">
        <p className="ts-title">{item.title}</p>
        {item.text !== undefined && <div className="ts-text">{item.text}</div>}
        <div className="ts-act">
          {item.action}
          <Button press="line" size="s" onClick={() => onDismiss(item.id)}>
            Dismiss
          </Button>
        </div>
      </div>
    </li>
  );
}
