import React, { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from '../supabase';
import {
  claimAdminPasscode,
  getServerAdminToken,
  loginAdminViaServer,
  setServerAdminToken,
} from '../services/sqlApiClient';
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
  claimAdminAccess: (email: string, passcode: string) => Promise<void>;
  registerWithEmail: (email: string, password: string, name?: string, country?: string) => Promise<void>;
  updateDisplayName: (name: string) => void;
  logout: () => Promise<void>;
}

const PRIMARY_SUPER_ADMIN_EMAIL = 'simao@neuroaidevelopment.co.za';

export const SUPER_ADMIN_EMAILS = new Set([
  PRIMARY_SUPER_ADMIN_EMAIL,
  'simao@neurogrowthlabs.co.za',
  'lusimadio12@gmail.com',
]);

async function hashPassword(password: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const data = new TextEncoder().encode(password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ i;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `fnv:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function readStoredLearners(): Record<string, any> {
  try {
    const raw = localStorage.getItem('ngl_registered_learners');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredLearners(accounts: Record<string, any>) {
  try {
    localStorage.setItem('ngl_registered_learners', JSON.stringify(accounts));
  } catch {
    // Ignore storage quota errors
  }
}

function deriveVerifiedRole(email?: string | null, dbRole?: string | null): string {
  if (dbRole) return dbRole;
  const normalized = (email || '').trim().toLowerCase();
  return SUPER_ADMIN_EMAILS.has(normalized) ? 'super_admin' : 'learner';
}

function persistSafeLearnerCache(learner: CustomUser) {
  try {
    const sanitized = {
      uid: learner.uid,
      id: learner.id,
      email: learner.email,
      displayName: learner.displayName,
      country: learner.country,
      registeredAt: learner.registeredAt,
      role: 'learner',
    };
    localStorage.setItem('ngl_learner_session', JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota errors
  }
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  userRole: null,
  loading: true,
  loginWithEmail: async () => {},
  claimAdminAccess: async () => {},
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
    // Remove any legacy insecure admin session flag from localStorage immediately
    try {
      localStorage.removeItem('local_admin_session');
    } catch {
      // Ignore storage access errors
    }

    // Migrate any legacy plaintext passwords in localStorage to hashed entries
    try {
      const existing = readStoredLearners();
      Object.keys(existing).forEach((emailKey) => {
        const entry = existing[emailKey];
        if (entry && typeof entry.password === 'string' && !entry.passwordHash) {
          hashPassword(entry.password).then((hash) => {
            const latest = readStoredLearners();
            if (latest[emailKey]) {
              delete latest[emailKey].password;
              latest[emailKey].passwordHash = hash;
              writeStoredLearners(latest);
            }
          });
        }
      });
    } catch {
      // Non-blocking migration
    }

    let isMounted = true;

    const resolveSupabaseUser = async (sUser: any): Promise<CustomUser> => {
      const cleanEmail = (sUser.email || '').trim().toLowerCase();
      const storedAccounts = readStoredLearners();
      const localReg = storedAccounts[cleanEmail] || {};
      let role = deriveVerifiedRole(cleanEmail);

      try {
        const { data } = await supabase
          .from('users')
          .select('role')
          .eq('id', sUser.id)
          .maybeSingle();

        if (data?.role) {
          role = data.role;
        } else {
          await supabase.from('users').upsert(
            {
              id: sUser.id,
              email: sUser.email,
              display_name:
                sUser.user_metadata?.full_name ||
                localReg.displayName ||
                sUser.email?.split('@')[0] ||
                'Learner',
              country: sUser.user_metadata?.country || localReg.country || 'South Africa',
              role,
            },
            { onConflict: 'id' }
          );
        }
      } catch (dbErr) {
        console.warn("Database note fetching role (normal if 'users' table absent):", dbErr);
      }

      return {
        uid: sUser.id,
        id: sUser.id,
        email: sUser.email,
        displayName:
          sUser.user_metadata?.full_name ||
          localReg.displayName ||
          sUser.email?.split('@')[0] ||
          'Learner',
        country: sUser.user_metadata?.country || localReg.country || 'South Africa',
        registeredAt:
          sUser.user_metadata?.registered_at || localReg.registeredAt || sUser.created_at,
        role,
      };
    };

    const getInitialSession = async () => {
      try {
        // 1. Always prefer live verified Supabase session first
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!isMounted) return;

        if (session?.user) {
          const mappedUser = await resolveSupabaseUser(session.user);
          if (!isMounted) return;
          setUser(mappedUser);
          setUserRole(mappedUser.role || deriveVerifiedRole(mappedUser.email));
          setLoading(false);
          return;
        }

        // 2. Fallback to offline learner cache ONLY for non-admin learners, strictly capped at 'learner'
        const savedLearner = localStorage.getItem('ngl_learner_session');
        if (savedLearner) {
          try {
            const parsed = JSON.parse(savedLearner);
            const cachedEmail = (parsed?.email || '').trim().toLowerCase();
            if (parsed && cachedEmail && !SUPER_ADMIN_EMAILS.has(cachedEmail)) {
              if (!isMounted) return;
              const safeLearner: CustomUser = {
                uid: parsed.uid || parsed.id || `learner-${cachedEmail}`,
                id: parsed.id || parsed.uid || `learner-${cachedEmail}`,
                email: cachedEmail,
                displayName: parsed.displayName || cachedEmail.split('@')[0],
                country: parsed.country || 'South Africa',
                registeredAt: parsed.registeredAt,
                role: 'learner',
              };
              setUser(safeLearner);
              setUserRole('learner');
              setLoading(false);
              return;
            }
            localStorage.removeItem('ngl_learner_session');
          } catch (e) {
            console.warn('Failed to parse saved learner session, clearing invalid cache:', e);
            localStorage.removeItem('ngl_learner_session');
          }
        }

        if (!isMounted) return;
        setUser(null);
        setUserRole(null);
      } catch (err) {
        console.warn('Session initialization fallback:', err);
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
          setServerAdminToken(null);
          const mappedUser = await resolveSupabaseUser(session.user);
          if (!isMounted) return;
          setUser(mappedUser);
          setUserRole(mappedUser.role || deriveVerifiedRole(mappedUser.email));
        } else if (!getServerAdminToken()) {
          const savedLearner = localStorage.getItem('ngl_learner_session');
          if (!savedLearner) {
            setUser(null);
            setUserRole(null);
          }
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
    if (!name.trim()) return;
    setUser((prev) => {
      if (!prev) return null;
      const updated = { ...prev, displayName: name.trim() };
      if (!SUPER_ADMIN_EMAILS.has((prev.email || '').trim().toLowerCase()) && userRole === 'learner') {
        persistSafeLearnerCache(updated);
      }
      return updated;
    });
  };

  const claimAdminAccess = async (email: string, passcode: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const { user: adminUser } = await claimAdminPasscode(cleanEmail, passcode);
    setUser(adminUser);
    setUserRole('super_admin');
  };

  const loginWithEmail = async (email: string, password: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const isAdminEmail = SUPER_ADMIN_EMAILS.has(cleanEmail);
    const passwordHash = await hashPassword(password);
    const storedAccounts = readStoredLearners();
    const existingLocal = storedAccounts[cleanEmail];
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    if (!isAdminEmail && existingLocal && (existingLocal.localOnly || isOffline)) {
      const passwordMatches =
        (existingLocal.passwordHash && existingLocal.passwordHash === passwordHash) ||
        (!existingLocal.passwordHash && existingLocal.password === password);
      if (passwordMatches) {
        const uid =
          existingLocal.uid ||
          'learner-' + btoa(cleanEmail).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
        const learnerUser: CustomUser = {
          uid,
          id: uid,
          email: cleanEmail,
          displayName: existingLocal.displayName || cleanEmail.split('@')[0],
          country: existingLocal.country || 'South Africa',
          registeredAt: existingLocal.registeredAt,
          role: 'learner',
        };
        setServerAdminToken(null);
        setUser(learnerUser);
        setUserRole('learner');
        persistSafeLearnerCache(learnerUser);
        return;
      }
      throw new Error('Invalid email or password. Please check your credentials.');
    }

    // Primary Supabase authentication
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });
      if (error) throw error;
      if (data?.user) {
        setServerAdminToken(null);
        const localReg = storedAccounts[cleanEmail] || {};
        const role = deriveVerifiedRole(cleanEmail);
        const mappedUser: CustomUser = {
          uid: data.user.id,
          id: data.user.id,
          email: data.user.email,
          displayName:
            data.user.user_metadata?.full_name ||
            localReg.displayName ||
            cleanEmail.split('@')[0],
          country: data.user.user_metadata?.country || localReg.country || 'South Africa',
          registeredAt:
            data.user.user_metadata?.registered_at ||
            localReg.registeredAt ||
            data.user.created_at,
          role,
        };
        setUser(mappedUser);
        setUserRole(role);
        if (role === 'learner') {
          persistSafeLearnerCache(mappedUser);
        } else {
          localStorage.removeItem('ngl_learner_session');
        }
        return;
      }
    } catch (err: any) {
      // If a Super Admin account signs in via server-configured passcode (when Supabase Auth is offline/unprovisioned)
      if (isAdminEmail) {
        const { user: adminUser } = await loginAdminViaServer(cleanEmail, password);
        setUser(adminUser);
        setUserRole('super_admin');
        localStorage.removeItem('ngl_learner_session');
        return;
      }

      // Offline fallback ONLY for non-admin locally registered accounts
      const account = storedAccounts[cleanEmail];
      if (account) {
        const passwordMatches =
          (account.passwordHash && account.passwordHash === passwordHash) ||
          (!account.passwordHash && account.password === password);
        if (passwordMatches) {
          const uid =
            account.uid ||
            'learner-' + btoa(cleanEmail).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
          const learnerUser: CustomUser = {
            uid,
            id: uid,
            email: cleanEmail,
            displayName: account.displayName || cleanEmail.split('@')[0],
            country: account.country || 'South Africa',
            registeredAt: account.registeredAt,
            role: 'learner',
          };
          setUser(learnerUser);
          setUserRole('learner');
          persistSafeLearnerCache(learnerUser);
          return;
        }
        throw new Error('Invalid email or password. Please check your credentials.');
      }

      if (err?.message?.toLowerCase().includes('invalid login credentials')) {
        throw new Error('Invalid email or password. Please verify your credentials or register.');
      }
      throw new Error(
        err?.message ||
          'No registered account found for this email. Please register first or verify your credentials.'
      );
    }
  };

  const registerWithEmail = async (
    email: string,
    password: string,
    name?: string,
    country?: string
  ) => {
    const cleanEmail = email.trim().toLowerCase();
    const formattedName = name && name.trim() ? name.trim() : cleanEmail.split('@')[0];
    const formattedCountry = country && country.trim() ? country.trim() : 'South Africa';
    const registeredAt = new Date().toISOString();
    const passwordHash = await hashPassword(password);

    try {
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

      if (error) throw error;

      if (data?.user) {
        const role = deriveVerifiedRole(cleanEmail);
        const mappedUser: CustomUser = {
          uid: data.user.id,
          id: data.user.id,
          email: data.user.email,
          displayName: formattedName,
          country: formattedCountry,
          registeredAt,
          role,
        };
        setUser(mappedUser);
        setUserRole(role);
        if (role === 'learner') {
          persistSafeLearnerCache(mappedUser);
        }

        const storedAccounts = readStoredLearners();
        storedAccounts[cleanEmail] = {
          uid: data.user.id,
          email: cleanEmail,
          displayName: formattedName,
          country: formattedCountry,
          registeredAt,
          passwordHash,
        };
        writeStoredLearners(storedAccounts);
        return;
      }
    } catch (err: any) {
      if (SUPER_ADMIN_EMAILS.has(cleanEmail)) {
        throw new Error(
          err?.message || 'Super Admin accounts cannot fall back to unverified offline registration.'
        );
      }

      console.warn(
        'Sign up via remote API unavailable, activating resilient local learner profile:',
        err?.message || err
      );
      const newUid = 'learner-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
      const resilientLearner: CustomUser = {
        uid: newUid,
        id: newUid,
        email: cleanEmail,
        displayName: formattedName,
        country: formattedCountry,
        registeredAt,
        role: 'learner',
      };

      const storedAccounts = readStoredLearners();
      storedAccounts[cleanEmail] = {
        uid: newUid,
        email: cleanEmail,
        displayName: formattedName,
        country: formattedCountry,
        registeredAt,
        passwordHash,
        localOnly: true,
      };
      writeStoredLearners(storedAccounts);

      setUser(resilientLearner);
      setUserRole('learner');
      persistSafeLearnerCache(resilientLearner);
    }
  };

  const logout = async () => {
    setServerAdminToken(null);
    clearSessionLearnerArtifacts();
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.warn('Logout notification error:', err);
    } finally {
      setUser(null);
      setUserRole(null);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userRole,
        loading,
        loginWithEmail,
        claimAdminAccess,
        registerWithEmail,
        updateDisplayName,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
