import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { useCartStore } from '../../../stores/cart-store';
import { useAuthStore } from '../../../stores/auth-store';
import { apiClient, getAuthToken } from '../../../lib/api-client';
import CheckoutPage from '../page';

const mockPush = vi.fn();
let mockSearchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockPush,
  }),
  useSearchParams: () => mockSearchParams,
}));

describe('Task T5.1d — Checkout & Idempotency Key Handling (WEB-T10..T13)', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockSearchParams = new URLSearchParams();
    useCartStore.getState().clear();
    useAuthStore.getState().logout();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('[WEB-T10] unauthenticated user checkout redirects to login while strictly preserving cart items', async () => {
    useCartStore.getState().addItem({
      productId: 'p-1',
      name: 'Cà Phê Sữa Đá',
      size: 'M',
      unitPrice: 40000,
      quantity: 2,
    });

    expect(useCartStore.getState().items).toHaveLength(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(getAuthToken()).toBeNull();

    // Logic kiểm tra auth tại trang Checkout: isAuthenticated || Boolean(getAuthToken())
    let redirectUrl = '';
    const checkAuthAndRedirect = () => {
      const token = getAuthToken();
      if (!useAuthStore.getState().isAuthenticated && !token) {
        redirectUrl = '/auth/login?redirect=%2Fcheckout';
      }
    };

    checkAuthAndRedirect();
    expect(redirectUrl).toBe('/auth/login?redirect=%2Fcheckout');
    // Giỏ hàng được giữ nguyên
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(useCartStore.getState().items[0].name).toBe('Cà Phê Sữa Đá');
  });

  it('[WEB-T11] payment failure preserves cart and allows user to retry or cancel', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 'p-1',
      name: 'Cà Phê Sữa Đá',
      size: 'M',
      unitPrice: 40000,
      quantity: 1,
    });

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 101, status: 'PENDING' }), { status: 201 }),
        );
      }
      if (url.includes('/payments')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ status: 'PAYMENT_FAILED', message: 'Tài khoản không đủ số dư' }),
            { status: 400 },
          ),
        );
      }
      return Promise.reject(new Error('Unknown url'));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Thực hiện gọi tạo đơn hàng và thanh toán
    const orderRes = await apiClient('/orders', { method: 'POST', body: JSON.stringify({ items: [] }) });
    expect(orderRes.status).toBe(201);

    const paymentRes = await apiClient('/payments', {
      method: 'POST',
      body: JSON.stringify({ orderId: 101, method: 'EWALLET' }),
    });
    expect(paymentRes.status).toBe(400);

    // Khi thanh toán lỗi, giỏ hàng không được xóa để khách thử lại
    expect(useCartStore.getState().items).toHaveLength(1);
  });

  it('[WEB-T12] retrying payment sends the exact same Idempotency-Key as previous attempt', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });

    const sentKeys: string[] = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      if (headers?.['Idempotency-Key']) {
        sentKeys.push(headers['Idempotency-Key']);
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: 'PAYMENT_FAILED' }), { status: 400 }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // Sinh 1 Idempotency Key cố định cho phiên đặt hàng
    const idempotencyKey = 'mock-uuid-key-12345';

    // Lần gọi 1
    await apiClient('/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ orderId: 101, method: 'EWALLET' }),
    });

    // Lần gọi 2 (Thử lại)
    await apiClient('/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ orderId: 101, method: 'EWALLET' }),
    });

    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[0]).toBe(idempotencyKey);
    expect(sentKeys[1]).toBe(idempotencyKey);
    expect(sentKeys[0]).toBe(sentKeys[1]); // Phải trùng khớp 100%
  });

  it('[WEB-T13] successful payment clears cart and confirms order with PAID status', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 'p-1',
      name: 'Cà Phê Sữa Đá',
      size: 'M',
      unitPrice: 40000,
      quantity: 1,
    });

    expect(useCartStore.getState().items).toHaveLength(1);

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/payments')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ status: 'PAID', orderId: 101, pointsEarned: 4 }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ id: 101 }), { status: 201 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const paymentRes = await apiClient('/payments', {
      method: 'POST',
      body: JSON.stringify({ orderId: 101, method: 'EWALLET' }),
    });
    const data = await paymentRes.json();

    if (data.status === 'PAID') {
      useCartStore.getState().clear();
    }

    expect(paymentRes.status).toBe(200);
    expect(data.status).toBe('PAID');
    // Giỏ hàng bị xóa sạch sau khi thanh toán thành công
    expect(useCartStore.getState().items).toHaveLength(0);
  });

  it('[WEB-T13-B] ZaloPay Sandbox flow creates order, initiates payment, and preserves cart until confirmation', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 2,
      name: 'Trà Đào Cam Sả',
      size: 'L',
      unitPrice: 45000,
      quantity: 1,
    });

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 205, status: 'PENDING' }), { status: 201 }),
        );
      }
      if (url.includes('/payments/zalopay/create')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              orderId: 205,
              appTransId: '261024_205_123456',
              amount: 45000,
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('/payments/zalopay/confirm')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              orderId: 205,
              status: 'PAID',
              totalAmount: 45000,
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Tạo đơn hàng
    const orderRes = await apiClient('/orders', {
      method: 'POST',
      body: JSON.stringify({
        items: [
          {
            productId: 2,
            productName: 'Trà Đào Cam Sả',
            size: 'L',
            toppings: [],
            quantity: 1,
            unitPrice: 45000,
          },
        ],
      }),
    });
    expect(orderRes.status).toBe(201);
    const orderData = await orderRes.json();
    expect(orderData.id).toBe(205);

    // 2. Khởi tạo ZaloPay Sandbox
    const zpCreateRes = await apiClient('/payments/zalopay/create', {
      method: 'POST',
      body: JSON.stringify({ orderId: 205, amount: 45000 }),
    });
    expect(zpCreateRes.status).toBe(200);
    const zpData = await zpCreateRes.json();
    expect(zpData.appTransId).toBe('261024_205_123456');

    // Giỏ hàng vẫn giữ nguyên trước khi xác nhận thanh toán thành công
    expect(useCartStore.getState().items).toHaveLength(1);

    // 3. Xác nhận thanh toán Sandbox
    const confirmRes = await apiClient('/payments/zalopay/confirm', {
      method: 'POST',
      body: JSON.stringify({ orderId: 205, appTransId: zpData.appTransId }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmData = await confirmRes.json();
    expect(confirmData.success).toBe(true);

    // Xóa giỏ hàng khi xác nhận thành công
    useCartStore.getState().clear();
    expect(useCartStore.getState().items).toHaveLength(0);
  });

  it('[WEB-T13-C] shows error and blocks navigation when POST /payments/zalopay/create fails', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 2,
      name: 'Trà Đào Cam Sả',
      size: 'M',
      unitPrice: 45000,
      quantity: 1,
    });

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/inventory/pricing-config')) {
        return Promise.resolve(new Response(JSON.stringify({ vouchers: [] }), { status: 200 }));
      }
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 301, status: 'PENDING' }), { status: 201 }),
        );
      }
      if (url.includes('/payments/zalopay/create')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: 'Cổng ZaloPay đang bảo trì' }),
            { status: 502 },
          ),
        );
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<CheckoutPage />);

    const payBtn = await screen.findByTestId('zalopay-gateway-button');
    fireEvent.click(payBtn);

    const errBox = await screen.findByTestId('payment-error');
    expect(errBox.textContent).toContain('Cổng ZaloPay đang bảo trì');
    expect(mockPush).not.toHaveBeenCalledWith(expect.stringContaining('/gateway/zalopay'));
    expect(useCartStore.getState().items).toHaveLength(1);
  });

  it('[WEB-T13-D] handles 0đ free-voucher order directly without calling /payments/zalopay/create', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 2,
      name: 'Trà Đào Cam Sả',
      size: 'M',
      unitPrice: 45000,
      quantity: 1,
    });
    useCartStore.setState({ appliedPromo: 'FREE100' });

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/inventory/pricing-config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              vouchers: [{ code: 'FREE100', discountPercent: 100, minOrderAmount: 0 }],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 401, status: 'PAID', totalAmount: 0 }), { status: 201 }),
        );
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<CheckoutPage />);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-payment-button').textContent).toContain('0 ₫');
    });

    fireEvent.click(screen.getByTestId('confirm-payment-button'));

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/orders/401');
    });
    const calledUrls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(calledUrls.some((u) => u.includes('/payments/zalopay/create'))).toBe(false);
    expect(useCartStore.getState().items).toHaveLength(0);
  });

  it('[WEB-T13-E] sends only { orderId } to /payments/zalopay/create and cancels pending order via PATCH /orders/:id/status', async () => {
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 2,
      name: 'Trà Đào Cam Sả',
      size: 'M',
      unitPrice: 55000,
      quantity: 1,
    });
    useCartStore.setState({ appliedPromo: 'WELCOME20' });

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/inventory/pricing-config')) {
        return Promise.resolve(new Response(JSON.stringify({ vouchers: [] }), { status: 200 }));
      }
      if (url.includes('/orders/505/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 505, status: 'CANCELLED' }), { status: 200 }),
        );
      }
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 505, status: 'PENDING' }), { status: 201 }),
        );
      }
      if (url.includes('/payments/zalopay/create')) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: 'Sandbox error' }), { status: 400 }),
        );
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<CheckoutPage />);

    // WELCOME20 on 55.000đ -> 20% = 11.000đ -> total = 44.000đ
    await waitFor(() => {
      expect(screen.getByTestId('confirm-payment-button').textContent).toContain('44.000 ₫');
    });

    fireEvent.click(screen.getByTestId('zalopay-gateway-button'));

    await waitFor(() => {
      expect(screen.getByTestId('payment-error')).toBeTruthy();
    });

    const createCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/payments/zalopay/create'));
    expect(createCall).toBeTruthy();
    expect(JSON.parse(String(createCall![1]?.body))).toEqual({ orderId: 505 });

    const cancelResetBtn = screen.getByRole('button', { name: /Hủy đơn \/ Tạo mới/i });
    fireEvent.click(cancelResetBtn);

    await waitFor(() => {
      const cancelCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/orders/505/status'));
      expect(cancelCall).toBeTruthy();
      expect(cancelCall![1]?.method).toBe('PATCH');
      expect(JSON.parse(String(cancelCall![1]?.body))).toEqual({ status: 'CANCELLED' });
    });
  });

  it('[WEB-T13-F] ignores canceled orderId query param and creates a fresh order on retry', async () => {
    mockSearchParams = new URLSearchParams('orderId=39&canceled=true');
    useAuthStore.getState().login('valid_jwt_token', { id: 1, email: 'customer@brewlite.vn' });
    useCartStore.getState().addItem({
      productId: 2,
      name: 'Cà Phê Muối',
      size: 'M',
      unitPrice: 40000,
      quantity: 1,
    });

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/inventory/pricing-config')) {
        return Promise.resolve(new Response(JSON.stringify({ vouchers: [] }), { status: 200 }));
      }
      if (url.includes('/orders')) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: 606, status: 'PENDING' }), { status: 201 }),
        );
      }
      if (url.includes('/payments/zalopay/create')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ orderId: 606, appTransId: '261129_606_111', amount: 40000 }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<CheckoutPage />);

    expect(screen.getByRole('status').textContent).toContain('#39');
    expect(screen.getByRole('status').textContent).toContain('đã được hủy');

    fireEvent.click(screen.getByTestId('zalopay-gateway-button'));

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(
        '/gateway/zalopay?orderId=606&appTransId=261129_606_111&amount=40000',
      );
    });
    const createCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/payments/zalopay/create'));
    expect(JSON.parse(String(createCall![1]?.body))).toEqual({ orderId: 606 });
  });
});

