import React, { createContext, useContext, useEffect, useState } from 'react';
import { isSupabaseConfigured, supabase } from '../supabase';
import { clearSessionLearnerArtifacts } from '../utils/learnerStorage';

interface CustomUser {
  uid: string;
  id: string;
  email?: string;
  displayName?: string;
  country?: string;
  registeredAt?: string;
  [key: string]: any;
}

interface AuthContextType {
  user: CustomUser | null;
  userRole: string | null;
  loading: boolean;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (email: string, password: string, name?: string, country?: string) => Promise<void>;
  updateDisplayName: (name: string) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  userRole: null,
  loading: true,
  loginWithEmail: async () => {},
  registerWithEmail: async () => {},
  updateDisplayName: () => {},
  logout: async () => {},
});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<CustomUser | null>(null);
  const [userRole, setUserRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Purge legacy local-only auth artifacts from previous versions
    try {
      localStorage.removeItem('local_admin_session');
      localStorage.removeItem('ngl_learner_session');
      localStorage.removeItem('ngl_registered_learners');
    } catch {
      // Ignore storage access errors
    }

    if (!isSupabaseConfigured) {
      setLoading(false);
      return;
    }

    let isMounted = true;

    const resolveSupabaseUser = async (sUser: any): Promise<CustomUser> => {
      let role = 'learner';

      try {
        const { data } = await supabase
          .from('users')
          .select('role, display_name, country')
          .eq('id', sUser.id)
          .maybeSingle();

        if (data?.role && typeof data.role === 'string') {
          role = data.role;
        }
      } catch (dbErr) {
        console.warn("Unable to read user role from 'users' table:", dbErr);
      }

      return {
        uid: sUser.id,
        id: sUser.id,
        email: sUser.email,
        displayName:
          sUser.user_metadata?.full_name ||
          sUser.email?.split('@')[0] ||
          'Learner',
        country: sUser.user_metadata?.country || 'South Africa',
        registeredAt: sUser.user_metadata?.registered_at || sUser.created_at,
        role,
      };
    };

    const getInitialSession = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!isMounted) return;

        if (session?.user) {
          const mappedUser = await resolveSupabaseUser(session.user);
          if (!isMounted) return;
          setUser(mappedUser);
          setUserRole(mappedUser.role || 'learner');
        } else {
          setUser(null);
          setUserRole(null);
        }
      } catch (err) {
        console.warn('Session initialization failed:', err);
        if (isMounted) {
          setUser(null);
          setUserRole(null);
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    getInitialSession();

    let subscription: any = null;
    try {
      const res = supabase.auth.onAuthStateChange(async (event, session) => {
        if (!isMounted) return;
        if (event === 'INITIAL_SESSION') return;

        if (session?.user) {
          const mappedUser = await resolveSupabaseUser(session.user);
          if (!isMounted) return;
          setUser(mappedUser);
          setUserRole(mappedUser.role || 'learner');
        } else {
          setUser(null);
          setUserRole(null);
        }
        setLoading(false);
      });
      subscription = res.data?.subscription;
    } catch (subErr) {
      console.warn('Failed to subscribe to auth state changes:', subErr);
    }

    return () => {
      isMounted = false;
      if (subscription?.unsubscribe) {
        subscription.unsubscribe();
      }
    };
  }, []);

  const updateDisplayName = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setUser((prev) => (prev ? { ...prev, displayName: trimmed } : null));
    if (isSupabaseConfigured) {
      supabase.auth.updateUser({ data: { full_name: trimmed } }).catch(() => {});
    }
  };

  const loginWithEmail = async (email: string, password: string) => {
    if (!isSupabaseConfigured) {
      throw new Error(
        'Authentication service is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Settings > Secrets.'
      );
    }

    const cleanEmail = email.trim().toLowerCase();
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });

    if (error) {
      if (error.message?.toLowerCase().includes('invalid login credentials')) {
        throw new Error('Invalid email or password. Please verify your credentials.');
      }
      throw new Error(error.message || 'Unable to sign in. Please try again.');
    }

    if (!data?.user) {
      throw new Error('Unable to establish an authenticated session.');
    }

    let role = 'learner';
    try {
      const { data: userRow } = await supabase
        .from('users')
        .select('role')
        .eq('id', data.user.id)
        .maybeSingle();
      if (userRow?.role && typeof userRow.role === 'string') {
        role = userRow.role;
      }
    } catch {
      role = 'learner';
    }

    setUser({
      uid: data.user.id,
      id: data.user.id,
      email: data.user.email,
      displayName: data.user.user_metadata?.full_name || cleanEmail.split('@')[0],
      country: data.user.user_metadata?.country || 'South Africa',
      registeredAt: data.user.user_metadata?.registered_at || data.user.created_at,
      role,
    });
    setUserRole(role);
  };

  const registerWithEmail = async (
    email: string,
    password: string,
    name?: string,
    country?: string
  ) => {
    if (!isSupabaseConfigured) {
      throw new Error(
        'Authentication service is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Settings > Secrets.'
      );
    }

    const cleanEmail = email.trim().toLowerCase();
    const formattedName = name && name.trim() ? name.trim() : cleanEmail.split('@')[0];
    const formattedCountry = country && country.trim() ? country.trim() : 'South Africa';
    const registeredAt = new Date().toISOString();

    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: formattedName,
          country: formattedCountry,
          registered_at: registeredAt,
        },
      },
    });

    if (error) {
      throw new Error(error.message || 'Unable to create account. Please try again.');
    }

    if (data?.user && data?.session) {
      setUser({
        uid: data.user.id,
        id: data.user.id,
        email: data.user.email,
        displayName: formattedName,
        country: formattedCountry,
        registeredAt,
        role: 'learner',
      });
      setUserRole('learner');
    }
  };

  const logout = async () => {
    clearSessionLearnerArtifacts();
    if (isSupabaseConfigured) {
      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.warn('Logout notification error:', err);
      }
    }
    setUser(null);
    setUserRole(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userRole,
        loading,
        loginWithEmail,
        registerWithEmail,
        updateDisplayName,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
