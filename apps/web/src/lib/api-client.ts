import { useAuthStore, AUTH_STORAGE_KEY, User } from '../stores/auth-store';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export { AUTH_STORAGE_KEY };
export const SESSION_ROLE_COOKIE = 'brewlite_session_role';

// Đồng bộ cookie vai trò phiên đăng nhập để Next.js middleware phân quyền tuyến đường
export function syncSessionRoleCookie(role?: User['role'] | string | null): void {
  if (typeof document === 'undefined') return;
  if (role === 'CUSTOMER' || role === 'STAFF' || role === 'ADMIN') {
    document.cookie = `${SESSION_ROLE_COOKIE}=${role}; Path=/; SameSite=Lax; Max-Age=86400`;
    return;
  }
  document.cookie = `${SESSION_ROLE_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`;
}

// Xóa cookie vai trò khi đăng xuất hoặc hết hạn phiên đăng nhập
export function clearSessionRoleCookie(): void {
  if (typeof document === 'undefined') return;
  document.cookie = `${SESSION_ROLE_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`;
}
export const CART_STORAGE_KEY = 'brewlite-cart';
export const CART_PERSIST_KEY = 'brewlite-cart-storage';

export interface AuthSession {
  token: string | null;
  user: User | null;
}

export interface CartEntry {
  id: number | string;
  name: string;
  price: number;
  quantity: number;
  size?: string;
}

export interface ApiClientOptions extends RequestInit {
  onUnauthorizedRedirect?: (loginUrl: string) => void;
  currentPath?: string;
}

// Lấy JWT access token hiện tại từ Zustand auth store hoặc localStorage
export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const fromStore = useAuthStore.getState().token;
    if (fromStore) return fromStore;

    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.state?.token ?? parsed?.token ?? null;
  } catch {
    return null;
  }
}

// Lưu phiên đăng nhập (token, user) vào store, localStorage và đồng bộ cookie vai trò
export function setAuthSession(session: AuthSession): void {
  if (session.token && session.user) {
    syncSessionRoleCookie(session.user.role ?? 'CUSTOMER');
    useAuthStore.getState().login(session.token, session.user);
  } else if (!session.token) {
    clearSessionRoleCookie();
    useAuthStore.getState().logout();
  }
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: {
          user: session.user,
          token: session.token,
          accessToken: session.token,
          isAuthenticated: Boolean(session.token),
        },
      }),
    );
  }
}

// Xóa sạch phiên đăng nhập (token, user, cookie) nhưng giữ nguyên giỏ hàng
export function clearAuthSession(): void {
  clearSessionRoleCookie();
  useAuthStore.getState().logout();
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
    window.localStorage.removeItem('brewlite-auth');
    window.localStorage.removeItem('accessToken');
  }
}

// Đọc danh sách sản phẩm trong giỏ hàng từ localStorage
export function getCartItems(): CartEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    return parsed?.state?.items ?? [];
  } catch {
    return [];
  }
}

// Lưu danh sách sản phẩm giỏ hàng vào localStorage
export function setCartItems(items: CartEntry[]): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(
    CART_STORAGE_KEY,
    JSON.stringify({ state: { items } }),
  );
}

// Hàm gọi REST API chung: tự động đính kèm Bearer JWT token và điều hướng về /auth/login khi nhận HTTP 401
export async function apiClient(
  path: string,
  options: ApiClientOptions = {},
): Promise<Response> {
  const { onUnauthorizedRedirect, currentPath, ...fetchOptions } = options;
  const token = getAuthToken();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(fetchOptions.headers as Record<string, string>),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  // Gửi HTTP request tới Backend API kèm header Authorization
  const response = await fetch(url, {
    ...fetchOptions,
    headers,
  });

  if (response.status === 401) {
    // Xóa phiên đăng nhập nhưng TUYỆT ĐỐI giữ nguyên giỏ hàng (CART_STORAGE_KEY & CART_PERSIST_KEY)
    clearAuthSession();

    const targetPath =
      currentPath ??
      (typeof window !== 'undefined'
        ? `${window.location.pathname}${window.location.search || ''}`
        : '/checkout');

    const loginUrl =
      targetPath &&
      !targetPath.startsWith('/login') &&
      !targetPath.startsWith('/auth/login')
        ? `/auth/login?redirect=${encodeURIComponent(targetPath)}`
        : '/auth/login';

    if (onUnauthorizedRedirect) {
      onUnauthorizedRedirect(loginUrl);
    } else if (
      typeof window !== 'undefined' &&
      !window.location.pathname.startsWith('/login') &&
      !window.location.pathname.startsWith('/auth/login')
    ) {
      try {
        window.location.href = loginUrl;
      } catch {
        // Fallback môi trường jsdom / non-browser
      }
    }
  }

  return response;
}

export default apiClient;

