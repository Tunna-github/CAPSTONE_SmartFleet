import {
    createContext,
    useContext,
    useCallback,
    useEffect,
    useState,
    ReactNode,
} from "react";
import * as authApi from "../api/modules/auth";
import { isOperatorUiPreview } from "../api/client";
import type { AuthUser } from "../api/types";

export type Role = "admin" | "operator" | "maintenance";

interface AuthContextType {
    user: AuthUser | null;
    role: Role | null;
    isAuthenticated: boolean;
    isLoading: boolean;
    login: (usernameOrEmail: string, password: string) => Promise<void>;
    logout: () => Promise<void>;
    updateUser: (user: AuthUser) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// In-memory preview account only: never persist this user or create a fake JWT.
const operatorPreviewUser: AuthUser = {
    userId: 0,
    username: "operator_preview",
    email: "operator_preview@example.invalid",
    fullName: "Operator (UI Preview)",
    roles: ["Warehouse Operator"],
};

/**
 * Backend sends display-name roles like:
 *   "Warehouse Operator"
 *   "Maintenance Technician"
 *   "Administrator"
 * We map them to frontend role keys.
 */
function pickRole(roles: string[] | undefined): Role | null {
    if (!roles || roles.length === 0) return null;
    const normalized = roles.map((r) => r.toLowerCase().trim());

    if (normalized.some((r) => r.includes("admin") || r.includes("administrator"))) {
        return "admin";
    }
    if (normalized.some((r) => r.includes("maintenance") || r.includes("technician"))) {
        return "maintenance";
    }
    if (normalized.some((r) => r.includes("operator") || r.includes("warehouse"))) {
        return "operator";
    }
    return null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<AuthUser | null>(() =>
        isOperatorUiPreview ? operatorPreviewUser : authApi.getCurrentUser()
    );
    const [isLoading, setIsLoading] = useState(!isOperatorUiPreview);

    const role: Role | null = user ? pickRole(user.roles) : null;
    const isAuthenticated = !!user && role !== null;

    useEffect(() => {
        // Temporarily skip session validation for local UI editing.
        // Set VITE_BYPASS_AUTH=false in .env.development.local to restore it.
        if (isOperatorUiPreview) return;

        let isMounted = true;

        async function bootstrapSession() {
            const currentUser = await authApi.validateCurrentSession();

            if (!isMounted) return;
            setUser(currentUser);
            setIsLoading(false);
        }

        bootstrapSession();

        return () => {
            isMounted = false;
        };
    }, []);

    async function login(usernameOrEmail: string, password: string) {
        setIsLoading(true);
        try {
            const res = await authApi.login({ usernameOrEmail, password });
            setUser(res.user);
        } finally {
            setIsLoading(false);
        }
    }

    async function logout() {
        await authApi.logout();
        setUser(null);
    }

    const updateUser = useCallback((nextUser: AuthUser) => {
        if (!isOperatorUiPreview) authApi.saveCurrentUser(nextUser);
        setUser(nextUser);
    }, []);

    return (
        <AuthContext.Provider
            value={{ user, role, isAuthenticated, isLoading, login, logout, updateUser }}
        >
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const ctx = useContext(AuthContext);
    if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
    return ctx;
}
