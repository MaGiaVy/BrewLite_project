import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import OrderListPage from '../page';
import { useAuthStore } from '../../../stores/auth-store';

// Mock next/navigation
const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: vi.fn(),
  }),
}));

// Mock audio API
vi.stubGlobal(
  'AudioContext',
  class {
    currentTime = 0;
    destination = {};
    createOscillator() {
      return {
        type: 'sine',
        frequency: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
      };
    }
  },
);

describe('Task T5.1e — Mobile Order History Page (/orders)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useAuthStore.setState({
      isAuthenticated: true,
      token: 'fake-token',
      user: { id: 1, email: 'khachhang@brewlite.vn', fullName: 'Huỳnh Tuấn Kiệt' },
    });
  });

  it('renders mobile layout with title, stats, and navigation bar', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 104,
                status: 'READY',
                totalAmount: 65000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 1,
                    name: 'Cà Phê Muối Đặc Biệt',
                    size: 'L',
                    quantity: 1,
                    unitPrice: 65000,
                  },
                ],
              },
              {
                id: 101,
                status: 'COMPLETED',
                totalAmount: 78000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 5,
                    name: 'Bạc Xỉu Sài Gòn',
                    size: 'M',
                    quantity: 2,
                    unitPrice: 39000,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    expect(await screen.findByText('Đơn hàng của tôi')).toBeTruthy();
    expect(screen.getAllByText('Thực đơn').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Đồng bộ Barista KDS/i)).toBeTruthy();
    expect(screen.getByText('Đang xử lý')).toBeTruthy();
    expect(screen.getByText('Tổng đơn')).toBeTruthy();
  });

  it('displays the prominent Pickup Call Banner when an order is READY', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 104,
                status: 'READY',
                totalAmount: 65000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 1,
                    name: 'Cà Phê Muối',
                    size: 'L',
                    quantity: 1,
                    unitPrice: 65000,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    expect(await screen.findByText(/Quầy Barista đang gọi bạn/i)).toBeTruthy();
    expect(screen.getByText(/Đơn #104 đã pha chế xong!/i)).toBeTruthy();
    expect(screen.getByText(/Kệ Express Bar số 04/i)).toBeTruthy();
  });

  it('filters orders by category tab (Tất cả, Đang thực hiện, Đã hoàn thành, Đã hủy)', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 201,
                status: 'PREPARING',
                totalAmount: 45000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 1,
                    name: 'Trà Đào Cam Sả',
                    size: 'M',
                    quantity: 1,
                    unitPrice: 45000,
                  },
                ],
              },
              {
                id: 202,
                status: 'COMPLETED',
                totalAmount: 50000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 2,
                    name: 'Matcha Latte',
                    size: 'M',
                    quantity: 1,
                    unitPrice: 50000,
                  },
                ],
              },
              {
                id: 203,
                status: 'CANCELLED',
                totalAmount: 30000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 3,
                    name: 'Espresso',
                    size: 'S',
                    quantity: 1,
                    unitPrice: 30000,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    const els201 = await screen.findAllByText('#BL-201');
    expect(els201.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('#BL-202')).toBeTruthy();
    expect(screen.getByText('#BL-203')).toBeTruthy();

    // Click 'Đã hoàn thành' tab
    const completedTab = screen.getByRole('button', { name: /Đã hoàn thành/i });
    fireEvent.click(completedTab);

    expect(screen.getByText('#BL-202')).toBeTruthy();
    expect(screen.queryByText('#BL-201')).toBeNull();
    expect(screen.queryByText('#BL-203')).toBeNull();

    // Click 'Đã hủy' tab
    const cancelledTab = screen.getByRole('button', { name: /Đã hủy/i });
    fireEvent.click(cancelledTab);

    expect(screen.getByText('#BL-203')).toBeTruthy();
    expect(screen.queryByText('#BL-201')).toBeNull();
    expect(screen.queryByText('#BL-202')).toBeNull();
  });

  it('soft-deletes cancelled orders and restores them via local storage', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 301,
                status: 'CANCELLED',
                totalAmount: 35000,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    productId: 1,
                    name: 'Cold Brew',
                    size: 'M',
                    quantity: 1,
                    unitPrice: 35000,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    expect(await screen.findByText('#BL-301')).toBeTruthy();

    // Bấm 'Dọn đơn hủy'
    const cleanBtn = screen.getByRole('button', { name: /Dọn đơn hủy/i });
    fireEvent.click(cleanBtn);

    // Không còn thấy #BL-301
    await waitFor(() => {
      expect(screen.queryByText('#BL-301')).toBeNull();
    });

    // Nút khôi phục xuất hiện
    const restoreBtn = screen.getByRole('button', { name: /Khôi phục/i });
    fireEvent.click(restoreBtn);

    // #BL-301 lại xuất hiện
    await waitFor(() => {
      expect(screen.getByText('#BL-301')).toBeTruthy();
    });
  });

  it('redirects unauthenticated users to /login?redirect=%2Forders', async () => {
    useAuthStore.setState({
      isAuthenticated: false,
      token: null,
      user: null,
    });

    render(<OrderListPage />);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/login?redirect=%2Forders');
    });
  });

  it('allows cancelling PENDING and PAYMENT_FAILED orders, but NOT PAID orders', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 501,
                status: 'PENDING',
                totalAmount: 45000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 1, name: 'Cà Phê Sữa', size: 'M', quantity: 1, unitPrice: 45000 }],
              },
              {
                id: 502,
                status: 'PAYMENT_FAILED',
                totalAmount: 50000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 2, name: 'Matcha Latte', size: 'M', quantity: 1, unitPrice: 50000 }],
              },
              {
                id: 503,
                status: 'PAID',
                totalAmount: 35000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 3, name: 'Cà Phê Đen', size: 'M', quantity: 1, unitPrice: 35000 }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    expect(await screen.findByText('#BL-501')).toBeTruthy();
    expect(screen.getByText('#BL-502')).toBeTruthy();
    expect(screen.getAllByText('#BL-503').length).toBeGreaterThanOrEqual(1);

    // Only PENDING (#501) and PAYMENT_FAILED (#502) render the "Hủy đơn" button; PAID (#503) does not
    const cancelButtons = screen.getAllByRole('button', { name: 'Hủy đơn' });
    expect(cancelButtons).toHaveLength(2);
  });

  it('counts totalPoints (Hạt Vàng đã nhận) only from COMPLETED orders', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 601,
                status: 'PAID',
                totalAmount: 50000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 1, name: 'Cà Phê Sữa', size: 'M', quantity: 1, unitPrice: 50000 }],
              },
              {
                id: 602,
                status: 'COMPLETED',
                totalAmount: 45000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 2, name: 'Trà Đào', size: 'M', quantity: 1, unitPrice: 45000 }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);

    expect(await screen.findByText('+45')).toBeTruthy();
    expect(screen.getByText(/Hạt Vàng \(\+50 dự kiến\)/i)).toBeTruthy();
  });

  it('deletes a single CANCELLED order via DELETE /orders/:id and preserves it on error', async () => {
    let shouldFail = true;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/orders/701') && init?.method === 'DELETE') {
        if (shouldFail) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ message: 'Không thể xóa đơn hàng lúc này' }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ success: true, message: 'Đã xóa đơn hàng #701' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 701,
                status: 'CANCELLED',
                totalAmount: 35000,
                createdAt: new Date().toISOString(),
                items: [{ productId: 1, name: 'Cold Brew', size: 'M', quantity: 1, unitPrice: 35000 }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<OrderListPage />);
    expect(await screen.findByText('#BL-701')).toBeTruthy();

    // 1. Backend rejects -> order remains visible and error toast appears
    fireEvent.click(screen.getByTitle('Xóa đơn hàng đã hủy'));
    expect(await screen.findByText(/Không thể xóa đơn hàng lúc này/i)).toBeTruthy();
    expect(screen.getByText('#BL-701')).toBeTruthy();

    // 2. Backend succeeds -> calls DELETE /orders/701 and removes card
    shouldFail = false;
    fireEvent.click(screen.getByTitle('Xóa đơn hàng đã hủy'));
    await waitFor(() => {
      expect(screen.queryByText('#BL-701')).toBeNull();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/orders/701'),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
