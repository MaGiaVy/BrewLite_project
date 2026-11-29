'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  apiClient,
  AUTH_STORAGE_KEY,
  type AuthSession,
} from '../../lib/api-client';
import styles from '../../components/admin/admin.module.css';
import { AdminBottomBar, type AdminTabKey } from '../../components/admin/AdminBottomBar';
import { AdminOverviewSection } from '../../components/admin/AdminOverviewSection';
import { AdminMenuSection, type ProductItem } from '../../components/admin/AdminMenuSection';
import { AdminInventorySection, type IngredientItem } from '../../components/admin/AdminInventorySection';
import {
  AdminManagementSection,
  type StaffUserItem,
  type CustomerUserItem,
  type VoucherItem,
} from '../../components/admin/AdminManagementSection';
import { AdminBottomSheet } from '../../components/admin/AdminBottomSheet';
import { BellIcon, CupIcon } from '../../components/admin/AdminIcons';
import { BrewLiteLogo } from '../../components/BrewLiteLogo';

interface DashboardStats {
  totalRevenue: number;
  totalOrders: number;
  completedCount: number;
  activeCount: number;
  totalGrossProfit: number;
}

interface RecentOrderRow {
  id: number;
  status: string;
  totalAmount: number;
  createdAt: string;
  itemsSummary?: string;
}

const EMPTY_DASHBOARD: DashboardStats = {
  totalRevenue: 0,
  totalOrders: 0,
  completedCount: 0,
  activeCount: 0,
  totalGrossProfit: 0,
};

function readStoredUser(): AuthSession['user'] {
  if (typeof window === 'undefined') return null;
  const keys = Array.from(
    new Set([AUTH_STORAGE_KEY, 'brewlite-auth-storage', 'brewlite-auth']),
  );
  for (const key of keys) {
    const raw = window.localStorage.getItem(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { state?: AuthSession } & AuthSession;
      const candidate = parsed?.state?.user ?? parsed?.user ?? null;
      if (candidate) return candidate;
    } catch {
      // ignore malformed storage value and continue to fallback key
    }
  }
  return null;
}

async function readApiError(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json();
    if (Array.isArray(data?.message)) return data.message.join(', ');
    if (typeof data?.message === 'string' && data.message.trim()) return data.message;
  } catch {
    // non-JSON response body
  }
  return `${fallback} (HTTP ${res.status})`;
}

// Cổng quản trị Admin Portal: thống kê doanh thu/lợi nhuận, quản lý thực đơn, nhập kho BOM, nhân viên, khách hàng và voucher
export default function AdminPortalPage() {
  const router = useRouter();
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTabKey>('overview');

  // Core data states — strictly initialized empty, populated from live APIs
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [ingredients, setIngredients] = useState<IngredientItem[]>([]);
  const [staffList, setStaffList] = useState<StaffUserItem[]>([]);
  const [customerList, setCustomerList] = useState<CustomerUserItem[]>([]);
  const [voucherList, setVoucherList] = useState<VoucherItem[]>([]);
  const [recentOrders, setRecentOrders] = useState<RecentOrderRow[]>([]);
  const [chartOrders, setChartOrders] = useState<RecentOrderRow[] | undefined>(undefined);
  const [dashboardStats, setDashboardStats] = useState<DashboardStats>(EMPTY_DASHBOARD);

  // Toast
  const [toast, setToast] = useState<{ msg: string; kind: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Bottom Sheet Modal states
  const [activeSheet, setActiveSheet] = useState<'product' | 'inventory' | 'staff' | 'voucher' | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Product sheet fields
  const [sheetName, setSheetName] = useState('');
  const [sheetPrice, setSheetPrice] = useState('39000');
  const [sheetCategory, setSheetCategory] = useState('vietnamese');
  const [sheetDescription, setSheetDescription] = useState('');
  const [sheetRecipeRows, setSheetRecipeRows] = useState<{ ingredientId: number; size: string; amount: string }[]>([]);

  // Inventory restock sheet fields
  const [sheetStockAmount, setSheetStockAmount] = useState('5');
  const [selectedIngredientId, setSelectedIngredientId] = useState<number>(0);

  // Staff sheet fields
  const [sheetStaffName, setSheetStaffName] = useState('');
  const [sheetStaffEmail, setSheetStaffEmail] = useState('');
  const [sheetStaffPassword, setSheetStaffPassword] = useState('');
  const [sheetStaffPhone, setSheetStaffPhone] = useState('');
  const [sheetStaffPosition, setSheetStaffPosition] = useState('');

  // Voucher sheet fields
  const [sheetVoucherCode, setSheetVoucherCode] = useState('');
  const [sheetVoucherPercent, setSheetVoucherPercent] = useState('10');
  const [sheetVoucherDesc, setSheetVoucherDesc] = useState('');
  const [sheetVoucherMinOrder, setSheetVoucherMinOrder] = useState('0');
  const [sheetVoucherMaxDiscount, setSheetVoucherMaxDiscount] = useState('');

  const showToast = (msg: string, kind: 'success' | 'error' = 'success') => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToast({ msg, kind });
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev));
    }, 3000);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // 1. Bảo vệ phân quyền phía client: chỉ cho phép tài khoản ADMIN truy cập cổng quản trị
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const user = readStoredUser();
    if (user?.role === 'ADMIN') {
      setAuthorized(true);
    } else {
      router.replace('/login?redirect=%2Fadmin');
      setAuthorized(false);
    }
  }, [router]);

  // 2. Tải đồng thời toàn bộ dữ liệu quản trị từ Backend API
  useEffect(() => {
    if (!authorized) return;
    let active = true;

    const fetchAllData = async () => {
      let hasFailure = false;
      try {
        // Gọi song song 7 API dữ liệu quản trị (sản phẩm, kho nguyên liệu, đơn hàng, nhân viên, khách hàng, thống kê, voucher)
        const [pRes, iRes, oRes, sRes, cRes, dRes, vRes] = await Promise.all([
          // Danh sách toàn bộ món kể cả món tạm ẩn (GET /products?includeInactive=true)
          apiClient('/products?includeInactive=true', { cache: 'no-store' }),
          // Danh sách nguyên liệu tồn kho BOM (GET /inventory/ingredients)
          apiClient('/inventory/ingredients', { cache: 'no-store' }),
          // Danh sách đơn hàng toàn cửa hàng (GET /orders)
          apiClient('/orders', { cache: 'no-store' }),
          // Danh sách tài khoản nhân viên (GET /staff)
          apiClient('/staff', { cache: 'no-store' }),
          // Danh sách khách hàng thành viên (GET /admin/customers)
          apiClient('/admin/customers', { cache: 'no-store' }),
          // Thống kê doanh thu, lợi nhuận gộp và biểu đồ đơn hàng (GET /inventory/dashboard)
          apiClient('/inventory/dashboard', { cache: 'no-store' }),
          // Danh sách mã giảm giá voucher (GET /inventory/vouchers)
          apiClient('/inventory/vouchers', { cache: 'no-store' }),
        ]);

        if (!active) return;

        if (pRes.ok) {
          const pData = await pRes.json();
          const list = Array.isArray(pData) ? pData : pData?.data ?? [];
          setProducts(list);
        } else {
          hasFailure = true;
        }

        if (iRes.ok) {
          const iData = await iRes.json();
          const list = Array.isArray(iData) ? iData : iData?.data ?? [];
          setIngredients(list);
          if (list.length > 0) {
            setSelectedIngredientId((prev) =>
              list.some((item: IngredientItem) => item.id === prev) ? prev : list[0].id,
            );
          }
        } else {
          hasFailure = true;
        }

        if (oRes.ok) {
          const oData = await oRes.json();
          const list = Array.isArray(oData) ? oData : oData?.data ?? [];
          setRecentOrders(
            list.map((o: any) => ({
              id: o.id,
              status: o.status,
              totalAmount: o.finalTotal ?? o.totalAmount ?? 0,
              createdAt: o.createdAt,
              itemsSummary: o.items
                ?.map((it: any) => `${it.quantity}x ${it.productName || it.product?.name}`)
                .join(', '),
            })),
          );
        } else {
          hasFailure = true;
        }

        if (sRes.ok) {
          const sData = await sRes.json();
          const list = Array.isArray(sData) ? sData : sData?.data ?? [];
          setStaffList(list);
        } else {
          hasFailure = true;
        }

        if (cRes.ok) {
          const cData = await cRes.json();
          const list = Array.isArray(cData) ? cData : cData?.data ?? [];
          setCustomerList(list);
        } else {
          hasFailure = true;
        }

        if (dRes.ok) {
          const dData = await dRes.json();
          setDashboardStats({
            totalRevenue: Number(dData?.totalRevenue ?? 0),
            totalOrders: Number(dData?.totalOrders ?? 0),
            completedCount: Number(dData?.completedCount ?? 0),
            activeCount: Number(dData?.activeCount ?? 0),
            totalGrossProfit: Number(dData?.totalGrossProfit ?? 0),
          });
          if (Array.isArray(dData?.chartOrders)) {
            setChartOrders(
              dData.chartOrders.map((o: any) => ({
                id: o.id,
                status: o.status,
                totalAmount: o.finalTotal ?? o.totalAmount ?? 0,
                createdAt: o.createdAt,
              })),
            );
          }
        } else {
          hasFailure = true;
        }

        if (vRes.ok) {
          const vData = await vRes.json();
          const list = Array.isArray(vData) ? vData : vData?.data ?? [];
          setVoucherList(list);
        } else {
          hasFailure = true;
        }

        if (hasFailure) {
          showToast('Không thể tải đầy đủ dữ liệu quản trị từ máy chủ', 'error');
        }
      } catch {
        if (active) {
          showToast('Không thể tải đầy đủ dữ liệu quản trị từ máy chủ', 'error');
        }
      }
    };

    fetchAllData();
    return () => {
      active = false;
    };
  }, [authorized]);

  // Bật/tắt trạng thái mở bán món trên thực đơn (PATCH /products/:id/visibility)
  const handleToggleProduct = async (id: number, currentActive: boolean) => {
    const next = !currentActive;
    const prevSnapshot = products;
    setProducts((prev) =>
      prev.map((p) =>
        p.id === id ? { ...p, isActive: next, isSoldOutManual: !next } : p,
      ),
    );

    try {
      // Cập nhật hiển thị mở bán / tạm ngưng món (PATCH /products/:id/visibility)
      const res = await apiClient(`/products/${id}/visibility`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: next, isSoldOutManual: !next }),
      });

      if (!res.ok) {
        setProducts(prevSnapshot);
        const errMsg = await readApiError(res, 'Không thể cập nhật trạng thái món');
        showToast(errMsg, 'error');
        return;
      }

      const updated = await res.json().catch(() => null);
      if (updated && typeof updated === 'object' && updated.id) {
        setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, ...updated } : p)));
      }
      showToast(next ? 'Đã mở bán lại món' : 'Đã tạm ngưng bán món');
    } catch {
      setProducts(prevSnapshot);
      showToast('Lỗi kết nối khi cập nhật trạng thái món', 'error');
    }
  };

  // Nhập thêm số lượng nguyên liệu vào kho BOM (PATCH /inventory/ingredients/:id/restock)
  const handleQuickStockIn = async (ingId: number, amount: number): Promise<boolean> => {
    if (!ingId || !Number.isFinite(amount) || amount < 0.1) {
      showToast('Số lượng nhập kho phải từ 0.1 trở lên', 'error');
      return false;
    }

    const prevSnapshot = ingredients;
    setIngredients((prev) =>
      prev.map((i) => {
        if (i.id !== ingId) return i;
        const nextStock = Math.round((i.stock + amount) * 100) / 100;
        return {
          ...i,
          stock: nextStock,
          status: nextStock <= 0 ? 'OUT_OF_STOCK' : nextStock <= i.minThreshold ? 'LOW_STOCK' : 'OK',
        };
      }),
    );

    try {
      // Cộng thêm tồn kho nguyên liệu BOM (PATCH /inventory/ingredients/:id/restock)
      const res = await apiClient(`/inventory/ingredients/${ingId}/restock`, {
        method: 'PATCH',
        body: JSON.stringify({ addAmount: amount }),
      });

      if (!res.ok) {
        setIngredients(prevSnapshot);
        const errMsg = await readApiError(res, 'Không thể nhập kho nguyên liệu');
        showToast(errMsg, 'error');
        return false;
      }

      const updatedIng = await res.json().catch(() => null);
      if (updatedIng && typeof updatedIng === 'object' && updatedIng.id) {
        setIngredients((prev) =>
          prev.map((i) => (i.id === ingId ? { ...i, ...updatedIng } : i)),
        );
      }
      showToast(`Đã nhập thêm +${amount} vào kho`);
      return true;
    } catch {
      setIngredients(prevSnapshot);
      showToast('Lỗi kết nối khi nhập kho nguyên liệu', 'error');
      return false;
    }
  };

  // Kích hoạt hoặc khóa tài khoản nhân viên (PATCH /staff/:id/status)
  const handleToggleStaff = async (staffId: number, currentActive: boolean) => {
    const next = !currentActive;
    const prevSnapshot = staffList;
    setStaffList((prev) =>
      prev.map((s) => (s.id === staffId ? { ...s, isActive: next } : s)),
    );

    try {
      // Cập nhật trạng thái hoạt động của nhân viên (PATCH /staff/:id/status)
      const res = await apiClient(`/staff/${staffId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: next }),
      });

      if (!res.ok) {
        setStaffList(prevSnapshot);
        const errMsg = await readApiError(res, 'Không thể cập nhật trạng thái nhân viên');
        showToast(errMsg, 'error');
        return;
      }

      showToast(next ? 'Đã kích hoạt tài khoản nhân viên' : 'Đã khóa tài khoản nhân viên');
    } catch {
      setStaffList(prevSnapshot);
      showToast('Lỗi kết nối khi cập nhật tài khoản nhân viên', 'error');
    }
  };

  // Mở khóa hoặc khóa tài khoản khách hàng (PATCH /admin/customers/:id/status)
  const handleToggleCustomer = async (customerId: number, currentActive: boolean) => {
    const next = !currentActive;
    const prevSnapshot = customerList;
    setCustomerList((prev) =>
      prev.map((c) => (c.id === customerId ? { ...c, isActive: next } : c)),
    );

    try {
      // Cập nhật trạng thái hoạt động của khách hàng (PATCH /admin/customers/:id/status)
      const res = await apiClient(`/admin/customers/${customerId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: next }),
      });

      if (!res.ok) {
        setCustomerList(prevSnapshot);
        const errMsg = await readApiError(res, 'Không thể cập nhật trạng thái khách hàng');
        showToast(errMsg, 'error');
        return;
      }

      showToast(next ? 'Đã mở khóa tài khoản khách hàng' : 'Đã khóa tài khoản khách hàng');
    } catch {
      setCustomerList(prevSnapshot);
      showToast('Lỗi kết nối khi cập nhật khách hàng', 'error');
    }
  };

  // Bật/tắt hiệu lực mã giảm giá voucher (PATCH /inventory/vouchers/:id)
  const handleToggleVoucher = async (voucherId: number, currentActive: boolean) => {
    const next = !currentActive;
    const prevSnapshot = voucherList;
    setVoucherList((prev) =>
      prev.map((v) => (v.id === voucherId ? { ...v, isActive: next } : v)),
    );

    try {
      // Cập nhật trạng thái kích hoạt mã voucher (PATCH /inventory/vouchers/:id)
      const res = await apiClient(`/inventory/vouchers/${voucherId}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: next }),
      });

      if (!res.ok) {
        setVoucherList(prevSnapshot);
        const errMsg = await readApiError(res, 'Không thể cập nhật mã voucher');
        showToast(errMsg, 'error');
        return;
      }

      const updated = await res.json().catch(() => null);
      if (updated && typeof updated === 'object' && updated.id) {
        setVoucherList((prev) =>
          prev.map((v) => (v.id === voucherId ? { ...v, ...updated } : v)),
        );
      }
      showToast(next ? 'Đã bật mã voucher' : 'Đã tắt mã voucher');
    } catch {
      setVoucherList(prevSnapshot);
      showToast('Lỗi kết nối khi cập nhật mã voucher', 'error');
    }
  };

  // Tạo món mới vào thực đơn kèm lưu công thức định lượng BOM (POST /products & POST /inventory/recipes)
  const handleSubmitProduct = async () => {
    const trimmedName = sheetName.trim();
    if (!trimmedName) {
      showToast('Vui lòng nhập tên món!', 'error');
      return;
    }
    const parsedPrice = Number(sheetPrice);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      showToast('Giá bán phải là số không âm!', 'error');
      return;
    }
    // API từ chối đặt món chưa có công thức BOM, nên bắt buộc chọn công thức khi tạo món
    const recipeRows = sheetRecipeRows.map((r) => ({ ingredientId: r.ingredientId, size: r.size, amount: Number(r.amount) }));
    if (
      recipeRows.length === 0 ||
      recipeRows.some((r) => !r.ingredientId || !Number.isFinite(r.amount) || r.amount <= 0)
    ) {
      showToast('Vui lòng chọn nguyên liệu công thức và định lượng > 0!', 'error');
      return;
    }
    if (new Set(recipeRows.map((r) => `${r.ingredientId}-${r.size}`)).size !== recipeRows.length) {
      showToast('Mỗi nguyên liệu chỉ được chọn một lần cho mỗi size!', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      // Tạo sản phẩm mới vào thực đơn (POST /products)
      const res = await apiClient('/products', {
        method: 'POST',
        body: JSON.stringify({
          name: trimmedName,
          basePrice: parsedPrice,
          category: sheetCategory,
          ...(sheetDescription.trim() ? { description: sheetDescription.trim() } : {}),
          isActive: true,
        }),
      });

      if (!res.ok) {
        const errMsg = await readApiError(res, 'Không thể thêm món mới');
        showToast(errMsg, 'error');
        return;
      }

      const created = await res.json();
      setProducts((prev) => [created, ...prev]);
      setActiveSheet(null);

      for (const row of recipeRows) {
        // Lưu định lượng nguyên liệu công thức BOM cho món mới (POST /inventory/recipes)
        const recipeRes = await apiClient('/inventory/recipes', {
          method: 'POST',
          body: JSON.stringify({ productId: created.id, ...row }),
        });
        if (!recipeRes.ok) {
          const errMsg = await readApiError(recipeRes, 'Đã tạo món nhưng lưu công thức thất bại');
          showToast(errMsg, 'error');
          return;
        }
      }
      showToast(`Đã thêm món "${created.name || trimmedName}" thành công!`);
    } catch {
      showToast('Lỗi kết nối khi thêm món mới', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Tạo tài khoản nhân viên pha chế mới (POST /staff)
  const handleSubmitStaff = async () => {
    const fullName = sheetStaffName.trim();
    const email = sheetStaffEmail.trim();
    const password = sheetStaffPassword;

    if (!fullName) {
      showToast('Vui lòng nhập họ và tên nhân viên', 'error');
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showToast('Email nhân viên không đúng định dạng', 'error');
      return;
    }
    if (!password || password.length < 6) {
      showToast('Mật khẩu nhân viên phải có ít nhất 6 ký tự', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      // Tạo tài khoản nhân viên mới (POST /staff)
      const res = await apiClient('/staff', {
        method: 'POST',
        body: JSON.stringify({
          fullName,
          email,
          password,
          ...(sheetStaffPhone.trim() ? { phone: sheetStaffPhone.trim() } : {}),
          ...(sheetStaffPosition.trim() ? { position: sheetStaffPosition.trim() } : {}),
          role: 'STAFF',
        }),
      });

      if (!res.ok) {
        const errMsg = await readApiError(res, 'Không thể tạo tài khoản nhân viên');
        showToast(errMsg, 'error');
        return;
      }

      const created = await res.json();
      setStaffList((prev) => [...prev, created]);
      setActiveSheet(null);
      showToast(`Đã thêm nhân viên "${created.fullName || fullName}" thành công!`);
    } catch {
      showToast('Lỗi kết nối khi tạo nhân viên', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Tạo mã voucher khuyến mãi mới (POST /inventory/vouchers)
  const handleSubmitVoucher = async () => {
    const code = sheetVoucherCode.trim().toUpperCase().replace(/\s+/g, '');
    const discountPercent = Number(sheetVoucherPercent);
    const minOrderAmount = sheetVoucherMinOrder ? Number(sheetVoucherMinOrder) : 0;
    const maxDiscountAmount = sheetVoucherMaxDiscount ? Number(sheetVoucherMaxDiscount) : undefined;

    if (!code) {
      showToast('Vui lòng nhập mã voucher', 'error');
      return;
    }
    if (!Number.isFinite(discountPercent) || discountPercent < 1 || discountPercent > 100) {
      showToast('Phần trăm giảm giá phải từ 1% đến 100%', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      // Tạo mã giảm giá voucher mới (POST /inventory/vouchers)
      const res = await apiClient('/inventory/vouchers', {
        method: 'POST',
        body: JSON.stringify({
          code,
          discountPercent,
          ...(sheetVoucherDesc.trim() ? { description: sheetVoucherDesc.trim() } : {}),
          minOrderAmount: Number.isFinite(minOrderAmount) && minOrderAmount >= 0 ? minOrderAmount : 0,
          ...(maxDiscountAmount !== undefined && Number.isFinite(maxDiscountAmount) && maxDiscountAmount > 0
            ? { maxDiscountAmount }
            : {}),
          isActive: true,
        }),
      });

      if (!res.ok) {
        const errMsg = await readApiError(res, 'Không thể tạo mã voucher');
        showToast(errMsg, 'error');
        return;
      }

      const created = await res.json();
      setVoucherList((prev) => [...prev, created]);
      setActiveSheet(null);
      showToast(`Đã tạo mã voucher "${created.code || code}" thành công!`);
    } catch {
      showToast('Lỗi kết nối khi tạo mã voucher', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Check low stock count
  const lowStockCount = useMemo(() => {
    return ingredients.filter(
      (i) => i.status === 'LOW_STOCK' || i.status === 'OUT_OF_STOCK' || i.stock <= i.minThreshold,
    ).length;
  }, [ingredients]);

  if (authorized === null) {
    return (
      <div className={styles.pageContainer}>
        <div className={styles.mobileShell} style={{ justifyContent: 'center', alignItems: 'center' }}>
          <p className={styles.authCheckingText}>Đang kiểm tra quyền quản trị...</p>
        </div>
      </div>
    );
  }

  if (authorized === false) {
    return null;
  }

  return (
    <div className={styles.pageContainer}>
      <div className={styles.mobileShell}>
        {/* Header */}
        <header className={styles.header}>
          <div className={styles.brandWrap}>
            <div className={styles.logoWrap}>
              <BrewLiteLogo height={30} />
            </div>
            <div className={styles.brandTextWrap}>
              <p className={styles.brandTitle}>BREWLITE PREMIER</p>
              <h1 className={styles.storeSubtitle}>
                Quản lý Cửa hàng <span className={styles.openBadge}>● Mở ca</span>
              </h1>
            </div>
          </div>

          <div className={styles.headerActions}>
            <Link
              href="/menu"
              className={styles.menuLinkBtn}
              title="Xem thực đơn khách hàng"
              aria-label="Xem thực đơn"
            >
              <CupIcon size={14} strokeWidth={2} />
              <span>Thực đơn</span>
            </Link>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => showToast(`Có ${lowStockCount} nguyên liệu sắp hết`)}
              aria-label="Thông báo kho"
            >
              <BellIcon size={18} />
              {lowStockCount > 0 && <span className={styles.badgeDot} />}
            </button>
            <div className={styles.userAvatar}>ADMIN</div>
          </div>
        </header>

        {/* Scrollable Content Area */}
        <main className={styles.scrollArea}>
          {activeTab === 'overview' && (
            <AdminOverviewSection
              revenueToday={dashboardStats.totalRevenue}
              ordersCount={dashboardStats.totalOrders}
              completedCount={dashboardStats.completedCount}
              activeCount={dashboardStats.activeCount}
              grossProfit={dashboardStats.totalGrossProfit}
              lowStockItemsCount={lowStockCount}
              recentOrders={recentOrders}
              chartOrders={chartOrders}
              onNavigateInventory={() => setActiveTab('inventory')}
            />
          )}

          {activeTab === 'menu' && (
            <AdminMenuSection
              products={products}
              onToggleStatus={handleToggleProduct}
              onOpenCreateModal={() => {
                setSheetName('');
                setSheetPrice('39000');
                setSheetCategory('vietnamese');
                setSheetDescription('');
                setSheetRecipeRows([{ ingredientId: ingredients[0]?.id ?? 0, size: 'M', amount: '20' }]);
                setActiveSheet('product');
              }}
            />
          )}

          {activeTab === 'inventory' && (
            <AdminInventorySection
              ingredients={ingredients}
              onQuickStockIn={handleQuickStockIn}
              onOpenAddModal={() => {
                setSheetStockAmount('5');
                if (ingredients.length > 0 && !ingredients.some((i) => i.id === selectedIngredientId)) {
                  setSelectedIngredientId(ingredients[0].id);
                }
                setActiveSheet('inventory');
              }}
            />
          )}

          {activeTab === 'management' && (
            <AdminManagementSection
              staffList={staffList}
              customerList={customerList}
              voucherList={voucherList}
              onToggleStaffStatus={handleToggleStaff}
              onToggleCustomerStatus={handleToggleCustomer}
              onToggleVoucherStatus={handleToggleVoucher}
              onOpenCreateStaff={() => {
                setSheetStaffName('');
                setSheetStaffEmail('');
                setSheetStaffPassword('');
                setSheetStaffPhone('');
                setSheetStaffPosition('');
                setActiveSheet('staff');
              }}
              onOpenCreateVoucher={() => {
                setSheetVoucherCode('');
                setSheetVoucherPercent('10');
                setSheetVoucherDesc('');
                setSheetVoucherMinOrder('0');
                setSheetVoucherMaxDiscount('');
                setActiveSheet('voucher');
              }}
            />
          )}
        </main>

        {/* Fixed Bottom Tab Bar */}
        <AdminBottomBar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          hasLowStock={lowStockCount > 0}
        />

        {/* Floating Toast Notification */}
        {toast && (
          <div
            className={styles.toast}
            style={toast.kind === 'error' ? { borderColor: '#ef4444' } : undefined}
            role={toast.kind === 'error' ? 'alert' : 'status'}
            aria-live="polite"
          >
            <span>{toast.msg}</span>
            <span
              className={`${styles.toastTag} ${
                toast.kind === 'error' ? styles.toastTagError : styles.toastTagSuccess
              }`}
            >
              {toast.kind === 'error' ? 'LỖI' : 'OK'}
            </span>
          </div>
        )}

        {/* Bottom Sheet for Product Creation */}
        <AdminBottomSheet
          isOpen={activeSheet === 'product'}
          onClose={() => setActiveSheet(null)}
          title="Thêm món mới vào thực đơn"
          submitLabel="Lưu món vào Menu"
          isSubmitting={isSubmitting}
          onSubmit={handleSubmitProduct}
        >
          <div className={styles.stackMd}>
            <div className={styles.inputGroup}>
              <label htmlFor="product-name-input" className={styles.inputLabel}>
                Tên món đồ uống / bánh
              </label>
              <input
                id="product-name-input"
                type="text"
                className={styles.textInput}
                placeholder="Ví dụ: Cà Phê Trứng Béo Ngậy"
                value={sheetName}
                onChange={(e) => setSheetName(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="product-price-input" className={styles.inputLabel}>
                Giá bán niêm yết (VNĐ)
              </label>
              <input
                id="product-price-input"
                type="number"
                className={styles.textInput}
                placeholder="39000"
                value={sheetPrice}
                onChange={(e) => setSheetPrice(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="product-category-select" className={styles.inputLabel}>
                Danh mục món
              </label>
              <select
                id="product-category-select"
                className={styles.textInput}
                value={sheetCategory}
                onChange={(e) => {
                  const nextCat = e.target.value;
                  setSheetCategory(nextCat);
                  setSheetRecipeRows((prev) =>
                    prev.map((row, idx) =>
                      idx === 0
                        ? {
                            ...row,
                            size:
                              nextCat === 'bakery'
                                ? 'ALL'
                                : row.size === 'ALL'
                                  ? 'M'
                                  : row.size,
                          }
                        : row,
                    ),
                  );
                }}
              >
                <option value="vietnamese">Cà Phê Phin Việt Nam</option>
                <option value="espresso">Signature Espresso</option>
                <option value="cold_brew">Cold Brew</option>
                <option value="tea">Trà &amp; Matcha</option>
                <option value="bakery">Bánh Ngọt</option>
              </select>
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="product-desc-input" className={styles.inputLabel}>
                Mô tả món (tùy chọn)
              </label>
              <input
                id="product-desc-input"
                type="text"
                className={styles.textInput}
                placeholder="Hương vị đặc trưng..."
                value={sheetDescription}
                onChange={(e) => setSheetDescription(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <span className={styles.inputLabel}>Công thức (nguyên liệu / định lượng mỗi ly)</span>
              {sheetRecipeRows.map((row, idx) => {
                const updateRow = (patch: Partial<typeof row>) =>
                  setSheetRecipeRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
                return (
                  <div key={idx} style={{ display: 'flex', gap: 8 }}>
                    <select
                      aria-label={`Nguyên liệu ${idx + 1}`}
                      className={styles.textInput}
                      value={row.ingredientId}
                      onChange={(e) => updateRow({ ingredientId: Number(e.target.value) })}
                    >
                      {ingredients.map((ing) => (
                        <option key={ing.id} value={ing.id}>
                          {ing.name} ({ing.unit})
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Size ${idx + 1}`}
                      className={styles.textInput}
                      style={{ maxWidth: 90 }}
                      value={row.size}
                      onChange={(e) => updateRow({ size: e.target.value })}
                    >
                      <option value="ALL">Mọi size</option>
                      <option value="S">S</option>
                      <option value="M">M</option>
                      <option value="L">L</option>
                    </select>
                    <input
                      aria-label={`Định lượng ${idx + 1}`}
                      type="number"
                      className={styles.textInput}
                      style={{ maxWidth: 100 }}
                      value={row.amount}
                      onChange={(e) => updateRow({ amount: e.target.value })}
                    />
                    {sheetRecipeRows.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Xóa nguyên liệu ${idx + 1}`}
                        onClick={() => setSheetRecipeRows((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}
              <button
                type="button"
                onClick={() =>
                  setSheetRecipeRows((prev) => [
                    ...prev,
                    {
                      ingredientId: ingredients[0]?.id ?? 0,
                      size: sheetCategory === 'bakery' ? 'ALL' : 'M',
                      amount: '',
                    },
                  ])
                }
              >
                + Thêm nguyên liệu
              </button>
            </div>
          </div>
        </AdminBottomSheet>

        {/* Bottom Sheet for Stock In */}
        <AdminBottomSheet
          isOpen={activeSheet === 'inventory'}
          onClose={() => setActiveSheet(null)}
          title="Nhập thêm nguyên liệu vào kho"
          submitLabel="Xác nhận nhập kho"
          isSubmitting={isSubmitting}
          onSubmit={async () => {
            const amount = Number(sheetStockAmount);
            if (!Number.isFinite(amount) || amount <= 0) {
              showToast('Vui lòng nhập số lượng hợp lệ (> 0)', 'error');
              return;
            }
            setIsSubmitting(true);
            try {
              const ok = await handleQuickStockIn(selectedIngredientId, amount);
              if (ok) {
                setActiveSheet(null);
              }
            } finally {
              setIsSubmitting(false);
            }
          }}
        >
          <div className={styles.stackMd}>
            <div className={styles.inputGroup}>
              <label htmlFor="ingredient-select" className={styles.inputLabel}>
                Chọn nguyên liệu
              </label>
              <select
                id="ingredient-select"
                className={styles.textInput}
                value={selectedIngredientId}
                onChange={(e) => setSelectedIngredientId(Number(e.target.value))}
              >
                {ingredients.map((ing) => (
                  <option key={ing.id} value={ing.id}>
                    {ing.name} ({ing.stock} {ing.unit})
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="stock-amount-input" className={styles.inputLabel}>
                Số lượng nhập thêm
              </label>
              <input
                id="stock-amount-input"
                type="number"
                step="0.1"
                className={styles.textInput}
                placeholder="5"
                value={sheetStockAmount}
                onChange={(e) => setSheetStockAmount(e.target.value)}
              />
            </div>
          </div>
        </AdminBottomSheet>

        {/* Bottom Sheet for Staff Creation */}
        <AdminBottomSheet
          isOpen={activeSheet === 'staff'}
          onClose={() => setActiveSheet(null)}
          title="Thêm tài khoản nhân sự"
          submitLabel="Tạo tài khoản"
          isSubmitting={isSubmitting}
          onSubmit={handleSubmitStaff}
        >
          <div className={styles.stackMd}>
            <div className={styles.inputGroup}>
              <label htmlFor="staff-name-input" className={styles.inputLabel}>
                Họ và tên nhân viên
              </label>
              <input
                id="staff-name-input"
                type="text"
                className={styles.textInput}
                placeholder="Nguyễn Văn A"
                value={sheetStaffName}
                onChange={(e) => setSheetStaffName(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="staff-email-input" className={styles.inputLabel}>
                Email đăng nhập
              </label>
              <input
                id="staff-email-input"
                type="email"
                className={styles.textInput}
                placeholder="nhanvien@brewlite.vn"
                value={sheetStaffEmail}
                onChange={(e) => setSheetStaffEmail(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="staff-password-input" className={styles.inputLabel}>
                Mật khẩu (tối thiểu 6 ký tự)
              </label>
              <input
                id="staff-password-input"
                type="password"
                className={styles.textInput}
                placeholder="••••••"
                value={sheetStaffPassword}
                onChange={(e) => setSheetStaffPassword(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="staff-position-input" className={styles.inputLabel}>
                Vị trí công việc (tùy chọn)
              </label>
              <input
                id="staff-position-input"
                type="text"
                className={styles.textInput}
                placeholder="Barista Ca Sáng / Thu ngân"
                value={sheetStaffPosition}
                onChange={(e) => setSheetStaffPosition(e.target.value)}
              />
            </div>
          </div>
        </AdminBottomSheet>

        {/* Bottom Sheet for Voucher Creation */}
        <AdminBottomSheet
          isOpen={activeSheet === 'voucher'}
          onClose={() => setActiveSheet(null)}
          title="Tạo mã voucher mới"
          submitLabel="Phát hành Voucher"
          isSubmitting={isSubmitting}
          onSubmit={handleSubmitVoucher}
        >
          <div className={styles.stackMd}>
            <div className={styles.inputGroup}>
              <label htmlFor="voucher-code-input" className={styles.inputLabel}>
                Mã voucher
              </label>
              <input
                id="voucher-code-input"
                type="text"
                className={styles.textInput}
                placeholder="COFFEE20"
                value={sheetVoucherCode}
                onChange={(e) => setSheetVoucherCode(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="voucher-percent-input" className={styles.inputLabel}>
                Phần trăm giảm (%)
              </label>
              <input
                id="voucher-percent-input"
                type="number"
                min="1"
                max="100"
                className={styles.textInput}
                placeholder="20"
                value={sheetVoucherPercent}
                onChange={(e) => setSheetVoucherPercent(e.target.value)}
              />
            </div>
            <div className={styles.inputGroup}>
              <label htmlFor="voucher-desc-input" className={styles.inputLabel}>
                Mô tả chương trình
              </label>
              <input
                id="voucher-desc-input"
                type="text"
                className={styles.textInput}
                placeholder="Giảm 20% cho đơn hàng cà phê"
                value={sheetVoucherDesc}
                onChange={(e) => setSheetVoucherDesc(e.target.value)}
              />
            </div>
          </div>
        </AdminBottomSheet>
      </div>
    </div>
  );
}
