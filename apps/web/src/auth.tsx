import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, UNAUTHORIZED_EVENT } from './api.ts';

/** 当前登录的人。isAdmin 是内置管理员：能管理用户、从本机导入。 */
interface Me {
  username: string;
  isAdmin: boolean;
}

interface AuthState {
  username: string | null;
  isAdmin: boolean;
  /** 还在确认登录状态时为 true，此时不要急着跳登录页。 */
  loading: boolean;
  login(username: string, password: string, otp?: string): Promise<void>;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get<Me>('/api/auth/me')
      .then((current) => setMe(current))
      .catch(() => setMe(null))
      .finally(() => setLoading(false));
    const handler = () => setMe(null);
    window.addEventListener(UNAUTHORIZED_EVENT, handler);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, handler);
  }, []);

  const login = useCallback(async (name: string, password: string, otp?: string) => {
    const current = await api.post<Me>('/api/auth/login', { username: name, password, otp });
    setMe({ username: current.username, isAdmin: current.isAdmin });
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout');
    } finally {
      setMe(null);
    }
  }, []);

  const username = me?.username ?? null;
  const isAdmin = me?.isAdmin ?? false;
  const value = useMemo<AuthState>(() => ({ username, isAdmin, loading, login, logout }), [username, isAdmin, loading, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 里使用');
  return ctx;
}
