import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import {
  clearAuthSession,
  clearSessionRoleCookie,
  getAuthToken,
  setAuthSession,
  syncSessionRoleCookie,
} from '../lib/api-client';

export interface UserVoucherItem {
  code: string;
  title?: string;
  description?: string;
  discountPercent: number;
  maxDiscountAmount: number;
  minOrderAmount: number;
  badge?: string;
  expiresIn?: string;
  quantity: number;
}

export interface User {
  id: number | string;
  email: string;
  fullName?: string | null;
  phone?: string | null;
  role?: 'CUSTOMER' | 'STAFF' | 'ADMIN';
  loyaltyPoints?: number;
  vouchers?: UserVoucherItem[];
}

export interface AuthState {
  user: User | null;
  token: string | null;
  accessToken: string | null;
  isAuthenticated: boolean;
  login: (token: string, user: User) => void;
  logout: () => void;
  setUser: (user: User | null) => void;
  updateProfile: (data: Partial<User>) => void;
  refreshProfile: () => Promise<void>;
  isLoggedIn: () => boolean;
  updateLoyaltyPoints: (points: number) => void;
  deductLoyaltyPoints: (cost: number) => boolean;
}

export const AUTH_STORAGE_KEY = 'brewlite-auth';

// Chặn vòng lặp đệ quy khi setAuthSession/clearAuthSession gọi ngược lại useAuthStore
let isSyncingSession = false;

// Zustand store quản lý phiên đăng nhập, hồ sơ người dùng, điểm Hạt Vàng và lưu bền vững localStorage
export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      accessToken: null,
      isAuthenticated: false,

      // Lưu JWT token và thông tin người dùng khi đăng nhập thành công
      login: (token: string, user: User) => {
        syncSessionRoleCookie(user?.role ?? 'CUSTOMER');
        set({
          token,
          accessToken: token,
          user,
          isAuthenticated: true,
        });
        if (!isSyncingSession) {
          isSyncingSession = true;
          try {
            setAuthSession({ token, user });
          } finally {
            isSyncingSession = false;
          }
        }
      },

      // Đăng xuất tài khoản, xóa token phiên làm việc và xóa cookie vai trò
      logout: () => {
        clearSessionRoleCookie();
        set({
          token: null,
          accessToken: null,
          user: null,
          isAuthenticated: false,
        });
        if (!isSyncingSession) {
          isSyncingSession = true;
          try {
            clearAuthSession();
          } finally {
            isSyncingSession = false;
          }
        }
      },

      // Ghi đè thông tin người dùng hiện tại trong store
      setUser: (user: User | null) => {
        set({ user });
      },

      // Cập nhật cục bộ thông tin hồ sơ người dùng (họ tên, số điện thoại)
      updateProfile: (data: Partial<User>) => {
        const u = get().user;
        if (u) {
          set({ user: { ...u, ...data } });
        } else {
          set({
            user: {
              id: 1,
              email: 'tuankiet.huynh@brewlite.vn',
              fullName: 'Huỳnh Tuấn Kiệt',
              phone: '0988 888 888',
              role: 'CUSTOMER',
              loyaltyPoints: 120,
              ...data,
            },
          });
        }
      },

      // Đồng bộ lại hồ sơ người dùng, Hạt Vàng và voucher mới nhất từ máy chủ (GET /auth/me)
      refreshProfile: async () => {
        const token = get().token ?? getAuthToken();
        if (!token) {
          clearSessionRoleCookie();
          return;
        }
        try {
          const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
          // Lấy thông tin hồ sơ người dùng hiện tại (GET /auth/me)
          const res = await fetch(`${apiBase}/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const json = await res.json();
            const profile = json?.user ?? json?.data ?? json;
            if (profile && typeof profile === 'object') {
              const u = get().user;
              const vouchers = Array.isArray(profile.vouchers)
                ? profile.vouchers
                : u?.vouchers;
              const nextUser = {
                ...u,
                ...profile,
                ...(vouchers !== undefined ? { vouchers } : {}),
              };
              set({ user: nextUser });
              syncSessionRoleCookie(nextUser?.role ?? 'CUSTOMER');
            }
          } else if (res.status === 401 || res.status === 403) {
            get().logout();
          } else {
            clearSessionRoleCookie();
          }
        } catch {
          // ignore network failure
        }
      },

      // Cập nhật số dư điểm Hạt Vàng trong store
      updateLoyaltyPoints: (points: number) => {
        const u = get().user;
        if (u) {
          set({ user: { ...u, loyaltyPoints: points } });
        }
      },

      // Trừ điểm Hạt Vàng cục bộ khi đổi thưởng ở chế độ offline
      deductLoyaltyPoints: (cost: number) => {
        const u = get().user;
        const currentPoints = u?.loyaltyPoints ?? 120;
        if (currentPoints < cost) return false;
        set({
          user: u
            ? { ...u, loyaltyPoints: currentPoints - cost }
            : { id: 1, email: 'khachhang@brewlite.vn', loyaltyPoints: currentPoints - cost },
        });
        return true;
      },

      // Kiểm tra trạng thái đã đăng nhập dựa trên token trong store hoặc localStorage
      isLoggedIn: () => {
        return Boolean(
          get().token ||
            getAuthToken() ||
            (typeof window !== 'undefined' && localStorage.getItem('accessToken')),
        );
      },
    }),
    {
      name: AUTH_STORAGE_KEY,
      storage: createJSONStorage(() => (typeof window !== 'undefined' ? localStorage : {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      })),
      partialize: (state) => ({
        token: state.token,
        accessToken: state.accessToken,
        user: state.user,
        isAuthenticated: state.isAuthenticated,
      }),
      onRehydrateStorage: () => (state) => {
        if (state?.isAuthenticated && (state.token || state.accessToken) && state.user) {
          syncSessionRoleCookie(state.user.role ?? 'CUSTOMER');
        } else {
          clearSessionRoleCookie();
        }
      },
    },
  ),
);

export const authStore = useAuthStore;

