import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from './api-client';
import type { StaffOrder } from './staff-orders';

export interface UseBaristaQueueReturn {
  orders: StaffOrder[];
  error: string | null;
  pendingId: number | null;
  refresh: () => Promise<void>;
  transition: (
    id: number,
    next: 'PREPARING' | 'READY' | 'COMPLETED' | 'CANCELLED',
  ) => Promise<void>;
}

// Hook polling hàng đợi pha chế Barista KDS định kỳ mỗi 3 giây và xử lý chuyển trạng thái đơn hàng
export function useBaristaQueue(
  intervalMs: number = 3000,
  enabled: boolean = true,
): UseBaristaQueueReturn {
  const [orders, setOrders] = useState<StaffOrder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<number | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const pendingRef = useRef<number | null>(null);

  // Tải lại danh sách đơn hàng đang chờ trong hàng đợi Barista KDS
  const fetchQueue = useCallback(async () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      // Lấy danh sách đơn hàng hàng đợi Barista KDS (GET /orders/barista/queue)
      const res = await apiClient('/orders/barista/queue', {
        signal: controller.signal,
        cache: 'no-store',
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      if (isMountedRef.current) {
        const list = Array.isArray(data) ? data : data?.data ?? [];
        setOrders(list);
        setError(null);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      if (isMountedRef.current) {
        setError('Mất kết nối, đang thử lại');
      }
    }
  }, []);

  // Chuyển trạng thái đơn hàng trên màn hình Barista (PREPARING / READY / COMPLETED / CANCELLED)
  const transition = useCallback(
    async (
      id: number,
      next: 'PREPARING' | 'READY' | 'COMPLETED' | 'CANCELLED',
    ): Promise<void> => {
      if (pendingRef.current !== null) return; // Prevent double tap / concurrent transitions

      pendingRef.current = id;
      setPendingId(id);
      try {
        // Cập nhật trạng thái đơn hàng từ quầy Barista (PATCH /orders/:id/status)
        const res = await apiClient(`/orders/${id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });

        if (!res.ok) {
          let message = `Cập nhật thất bại: HTTP ${res.status}`;
          try {
            const errData = await res.json();
            if (Array.isArray(errData?.message)) {
              message = errData.message.join(', ');
            } else if (typeof errData?.message === 'string' && errData.message.trim()) {
              message = errData.message;
            }
          } catch {
            // Non-JSON error body
          }
          throw new Error(message);
        }

        await fetchQueue();
      } catch (err: any) {
        if (isMountedRef.current) {
          setError(err?.message || 'Lỗi khi cập nhật trạng thái đơn');
        }
      } finally {
        pendingRef.current = null;
        if (isMountedRef.current) {
          setPendingId(null);
        }
      }
    },
    [fetchQueue],
  );

  useEffect(() => {
    isMountedRef.current = true;
    if (!enabled) {
      return () => {
        isMountedRef.current = false;
      };
    }

    fetchQueue();
    const intervalId = setInterval(fetchQueue, intervalMs);

    return () => {
      isMountedRef.current = false;
      clearInterval(intervalId);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [fetchQueue, intervalMs, enabled]);

  return {
    orders,
    error,
    pendingId,
    refresh: fetchQueue,
    transition,
  };
}
