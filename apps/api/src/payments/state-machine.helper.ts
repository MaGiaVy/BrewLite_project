import { BadRequestException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';

// Máy trạng thái đơn hàng: định nghĩa các bước chuyển trạng thái hợp lệ
export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.PAID, OrderStatus.PAYMENT_FAILED, OrderStatus.CANCELLED],
  [OrderStatus.PAYMENT_FAILED]: [OrderStatus.PENDING, OrderStatus.CANCELLED],
  [OrderStatus.PAID]: [OrderStatus.PREPARING, OrderStatus.CANCELLED],
  [OrderStatus.PREPARING]: [OrderStatus.READY],
  [OrderStatus.READY]: [OrderStatus.COMPLETED],
  [OrderStatus.COMPLETED]: [],
  [OrderStatus.CANCELLED]: [],
};

// Kiểm tra tính hợp lệ khi chuyển trạng thái đơn hàng, ném lỗi nếu vi phạm luồng
export function assertTransition(current: OrderStatus, next: OrderStatus): void {
  const allowed = ALLOWED_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new BadRequestException(
      `Không thể chuyển trạng thái đơn hàng từ ${current} sang ${next}. Các trạng thái hợp lệ: [${allowed.join(', ')}]`,
    );
  }
}
