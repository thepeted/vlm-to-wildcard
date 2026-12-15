import { createContext, type FormEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, type CommitResult, type SessionSummary, type SessionView } from './api.ts';
import { href } from './route.ts';

/**
 * The active review session (SPEC §6): global to the UI, not tied to a folder or run, remembered in
 * this browser. Approve/revert anywhere in the UI apply to it.
 */
const STORAGE_KEY = 'vtw.session';

export interface ItemRef {
  folder: string;
  run: string;
  filename: string;
}

interface SessionCtx {
  name: string | null;
  session: SessionView | null;
  error: string | null;
  /** Approval keys (`<folder>/<run>/<filename>`, the same as an item's `key`). */
  approved: ReadonlySet<string>;
  select: (name: string | null) => void;
  create: (name: string) => Promise<void>;
  approve: (item: ItemRef) => Promise<void>;
  revert: (key: string) => Promise<void>;
  commit: () => Promise<CommitResult>;
  reload: () => void;
}

const Ctx = createContext<SessionCtx | null>(null);

export function useSession(): SessionCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useSession outside SessionProvider');
  return c;
}

const stored = () => {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
};

export function SessionProvider({ children }: { children: ReactNode }) {
  const [name, setName] = useState<string | null>(stored);
  const [session, setSession] = useState<SessionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Responses for a session no longer selected are ignored.
  const current = useRef(name);
  current.current = name;

  const select = useCallback((n: string | null) => {
    try {
      if (n) localStorage.setItem(STORAGE_KEY, n);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // private mode: selection lasts for this page only
    }
    setSession(null);
    setError(null);
    setName(n);
  }, []);

  const accept = useCallback((v: SessionView) => {
    if (v.name !== current.current) return;
    setSession(v);
    setError(null);
  }, []);

  const reload = useCallback(() => {
    const n = current.current;
    if (!n) return;
    api.session(n).then(accept, (e: Error) => {
      if (n !== current.current) return;
      setSession(null);
      setError(`Session "${n}": ${e.message}`);
    });
  }, [accept]);

  useEffect(reload, [name, reload]);

  // Another tab may have changed the session: re-read when this tab becomes visible.
  useEffect(() => {
    const onVis = () => !document.hidden && reload();
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [reload]);

  const need = () => {
    if (!current.current) throw new Error('Choose or create a review session first');
    return current.current;
  };

  const value = useMemo<SessionCtx>(
    () => ({
      name,
      session,
      error,
      approved: new Set(session?.approvals.map((a) => a.key)),
      select,
      reload,
      create: async (n) => {
        const v = await api.createSession(n);
        select(v.name);
        setSession(v);
      },
      approve: async (item) => accept(await api.approve(need(), item)),
      revert: async (key) => accept(await api.revert(need(), key)),
      commit: async () => {
        const r = await api.commit(need());
        accept(r.session);
        return r;
      },
    }),
    [name, session, error, select, reload, accept],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Header control: pick, create or open the active session. */
export function SessionPicker() {
  const { name, session, error, select, create } = useSession();
  const [list, setList] = useState<SessionSummary[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);

  const loadList = useCallback(() => {
    api.sessions().then(setList, () => setList([]));
  }, []);
  useEffect(loadList, [loadList, name]);

  if (creating) {
    const submit = async (e: FormEvent) => {
      e.preventDefault();
      try {
        await create(draft);
        setCreating(false);
        setDraft('');
        setCreateError(null);
        loadList();
      } catch (err) {
        setCreateError((err as Error).message);
      }
    };
    return (
      <form className="session-picker" onSubmit={submit}>
        <input autoFocus placeholder="New session name" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setCreating(false)} />
        <button type="submit" disabled={!draft.trim()}>
          Create
        </button>
        <button type="button" onClick={() => setCreating(false)}>
          Cancel
        </button>
        {createError && <span className="c-err small">{createError}</span>}
      </form>
    );
  }

  const names = list?.map((s) => s.name) ?? [];
  if (name && !names.includes(name)) names.unshift(name);
  return (
    <span className="session-picker">
      <span className="muted small">Session</span>
      <select
        value={name ?? ''}
        onFocus={loadList}
        onChange={(e) => {
          if (e.target.value === '\u0000new') setCreating(true);
          else select(e.target.value || null);
        }}
      >
        <option value="">— none —</option>
        {names.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
        <option value={'\u0000new'}>+ New session…</option>
      </select>
      {name && session && (
        <a href={href.session(name)} title="Approvals and commit">
          {session.approvals.length} approved
          {!session.upToDate && session.approvals.length + (session.committedAt ? 1 : 0) > 0 && (
            <span className="badge warn tiny" title={session.committedAt ? 'Changed since the last commit' : 'Not committed yet'}>
              uncommitted
            </span>
          )}
        </a>
      )}
      {error && (
        <span className="c-err small" title={error}>
          session unavailable
        </span>
      )}
    </span>
  );
}
