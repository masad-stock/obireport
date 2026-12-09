import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { supabase, onAuthStateChange, signInWithGoogle, signOut as supabaseSignOut, type User } from '../lib/supabaseClient';
import { ApiError, fetchAuthMe } from '../services/api';
import type { DashboardStats, IntegrationsStatus, UserProfile } from '../types';

interface AuthContextValue {
  user: User | null;
  profile: UserProfile | null;
  stats: DashboardStats;
  integrations: IntegrationsStatus;
  loading: boolean;
  signingIn: boolean;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const DEFAULT_STATS: DashboardStats = {
  totalDocuments: 0,
  completedDocuments: 0,
  avgSimilarity: null,
  avgAi: null,
};

const DEFAULT_INTEGRATIONS: IntegrationsStatus = {
  dabluesReportsConfigured: false,
  simulinkpayConfigured: false,
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [stats, setStats] = useState<DashboardStats>(DEFAULT_STATS);
  const [integrations, setIntegrations] = useState<IntegrationsStatus>(DEFAULT_INTEGRATIONS);
  const [loading, setLoading] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const syncProfile = useCallback(async (currentUser: User | null) => {
    if (!currentUser) {
      setProfile(null);
      setStats(DEFAULT_STATS);
      setIntegrations(DEFAULT_INTEGRATIONS);
      return;
    }

    try {
      const data = await fetchAuthMe();
      setProfile(data.user);
      setStats(data.stats);
      setIntegrations(data.integrations);
      setAuthError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await supabaseSignOut();
        setUser(null);
        setProfile(null);
        setStats(DEFAULT_STATS);
        setIntegrations(DEFAULT_INTEGRATIONS);
        setAuthError(null);
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to sync account profile.';
      setAuthError(msg);
    }
  }, []);

  useEffect(() => {
    const subscription = onAuthStateChange(async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        await syncProfile(currentUser);
      } else {
        setProfile(null);
        setStats(DEFAULT_STATS);
        setIntegrations(DEFAULT_INTEGRATIONS);
        setAuthError(null);
      }
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, [syncProfile]);

  const handleSignInWithGoogle = useCallback(async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const { error } = await signInWithGoogle();
      if (error) {
        setAuthError(error);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed.';
      setAuthError(msg);
    } finally {
      setSigningIn(false);
    }
  }, []);

  const logout = useCallback(async () => {
    await supabaseSignOut();
    setProfile(null);
    setStats(DEFAULT_STATS);
  }, []);

  const refreshProfile = useCallback(async () => {
    if (user) {
      await syncProfile(user);
    }
  }, [user, syncProfile]);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        stats,
        integrations,
        loading,
        signingIn,
        authError,
        signInWithGoogle: handleSignInWithGoogle,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}