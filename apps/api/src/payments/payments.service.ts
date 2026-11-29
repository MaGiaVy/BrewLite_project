import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { OrderStatus, PaymentMethod, PaymentStatus, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { MockGatewayService } from './mock-gateway.service';
import { MockPaymentService } from './mock-payment.service';
import {
  ZaloPayCreateOrderResult,
  ZaloPayQueryResult,
  ZaloPayService,
} from './zalopay.service';
import { assertTransition } from './state-machine.helper';
import { refundOrderResources } from '../orders/order-refund.helper';
import { normalizeIdempotencyKey } from '../common/helpers/idempotency-key.helper';

const ORDER_PAYMENT_TTL_MS = 15 * 60 * 1000; // 15 minutes (900s)

export interface PaymentResponse {
  success: boolean;
  paymentId: number;
  orderId: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  amount: number;
  method: string;
  transactionId?: string;
  isIdempotent?: boolean;
  pointsEarned?: number;
  message: string;
}

export interface ZaloPayStatusResult {
  orderId: number;
  status: OrderStatus;
  isPaid: boolean;
  isProcessing?: boolean;
  zpTransId?: number;
  message: string;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(MockGatewayService)
    private readonly mockGatewayService: MockGatewayService | MockPaymentService | any = new MockGatewayService(),
    @Optional() private readonly zaloPayService?: ZaloPayService,
    @Optional() private readonly mockPaymentService?: MockPaymentService,
  ) {}

  // Kiểm tra orderId phải là số nguyên dương hợp lệ
  private assertValidOrderId(orderId: unknown): asserts orderId is number {
    if (typeof orderId !== 'number' || !Number.isInteger(orderId) || orderId <= 0) {
      throw new BadRequestException('Mã đơn hàng không hợp lệ');
    }
  }

  // Kiểm tra quyền sở hữu đơn hàng (chỉ chủ đơn được thực hiện thao tác thanh toán)
  private assertCanAccessOrder(
    order: { userId?: number | null },
    userId: number | undefined,
    message = 'Bạn không có quyền thao tác trên đơn hàng này',
  ): void {
    if (order.userId === null || order.userId === undefined || order.userId !== userId) {
      throw new ForbiddenException(message);
    }
  }

  // Kiểm tra quyền xem trạng thái thanh toán (chủ đơn hoặc nhân viên STAFF/ADMIN)
  private assertCanReadPaymentStatus(
    order: { userId?: number | null },
    userId: number | undefined,
    userRole?: Role,
    message = 'Bạn không có quyền xem thông tin thanh toán của đơn hàng này',
  ): void {
    const isStaffOrAdmin = userRole === Role.ADMIN || userRole === Role.STAFF;
    if (
      !isStaffOrAdmin &&
      (order.userId === null || order.userId === undefined || order.userId !== userId)
    ) {
      throw new ForbiddenException(message);
    }
  }

  // Trích xuất orderId từ mã giao dịch ZaloPay dạng YYMMDD_orderId_random
  private extractOrderIdFromAppTransId(appTransId?: unknown): number | null {
    if (typeof appTransId !== 'string' || !appTransId.trim()) return null;
    const parts = appTransId.split('_');
    if (parts.length < 2 || !/^\d+$/.test(parts[1])) return null;
    const parsed = Number(parts[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  // Xác nhận mã giao dịch appTransId khớp với đúng đơn hàng đang xử lý
  private assertAppTransIdMatchesOrder(appTransId: string, orderId: number): void {
    const parsedOrderId = this.extractOrderIdFromAppTransId(appTransId);
    if (parsedOrderId === null || parsedOrderId !== orderId) {
      throw new BadRequestException(
        `Mã giao dịch ZaloPay (appTransId) không hợp lệ hoặc không khớp với đơn hàng #${orderId}`,
      );
    }
  }

  // Thực thi thao tác DB bên trong SAVEPOINT để phục hồi an toàn nếu gặp lỗi P2002
  private async runInSavepoint<T>(
    tx: any,
    name: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const hasRaw = typeof tx?.$executeRawUnsafe === 'function';
    if (hasRaw) {
      await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
    }
    try {
      const result = await fn();
      if (hasRaw) {
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
      }
      return result;
    } catch (err) {
      if (hasRaw) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
      }
      throw err;
    }
  }

  // Gọi cổng thanh toán giả lập (tương thích MockGatewayService và MockPaymentService)
  private async invokePaymentGateway(
    amount: number,
    method: PaymentMethod,
    simulateFailure?: boolean,
  ) {
    if (typeof this.mockGatewayService?.charge === 'function') {
      return this.mockGatewayService.charge(amount, method, simulateFailure);
    }
    if (typeof this.mockGatewayService?.processPayment === 'function') {
      return this.mockGatewayService.processPayment({ amount, method, simulateFailure });
    }
    if (typeof this.mockPaymentService?.processPayment === 'function') {
      return this.mockPaymentService.processPayment({ amount, method, simulateFailure });
    }
    return new MockGatewayService().charge(amount, method, simulateFailure);
  }

  // Đóng gói phản hồi thanh toán idempotent từ bản ghi Payment đã xử lý trước đó
  private buildIdempotentPaymentResponse(existingPayment: any): PaymentResponse {
    return {
      success: existingPayment.status === PaymentStatus.SUCCESS,
      paymentId: existingPayment.id,
      orderId: existingPayment.orderId,
      status: existingPayment.order?.status ?? OrderStatus.PAID,
      paymentStatus: existingPayment.status,
      amount: existingPayment.amount,
      method: existingPayment.method,
      isIdempotent: true,
      message: 'Giao dich da duoc xu ly truoc do thanh cong (Idempotent response)',
    };
  }

  // Lưu bản ghi Payment trong transaction (hỗ trợ upsert khi thử lại và bắt P2002 khi trùng key)
  private async recordMockPaymentInTx(
    tx: any,
    currentOrder: { id: number },
    paymentAmount: number,
    method: PaymentMethod,
    paymentStatus: PaymentStatus,
    idempotencyKey?: string,
    preloadedPayment?: any,
  ): Promise<{ paymentRecord?: any; idempotentResponse?: PaymentResponse }> {
    const spBase =
      paymentStatus === PaymentStatus.FAILED ? 'sp_payment_fail' : 'sp_payment_success';
    const canReusePreloaded = Boolean(
      idempotencyKey && preloadedPayment && preloadedPayment.orderId === currentOrder.id,
    );

    let paymentRecord: any;
    try {
      paymentRecord = await this.runInSavepoint(tx, `${spBase}_write`, async () => {
        if (canReusePreloaded && typeof tx.payment?.upsert === 'function') {
          const upserted = await tx.payment.upsert({
            where: { idempotencyKey },
            update: {
              status: paymentStatus,
              amount: paymentAmount,
              method,
            },
            create: {
              orderId: currentOrder.id,
              amount: paymentAmount,
              method,
              status: paymentStatus,
              idempotencyKey,
            },
          });
          if (upserted) {
            return upserted;
          }
        }
        return await tx.payment.create({
          data: {
            orderId: currentOrder.id,
            amount: paymentAmount,
            method,
            status: paymentStatus,
            idempotencyKey: idempotencyKey || null,
          },
        });
      });
    } catch (err: any) {
      if (err?.code === 'P2002' && idempotencyKey) {
        if (canReusePreloaded) {
          try {
            paymentRecord = await this.runInSavepoint(tx, `${spBase}_update`, async () => {
              return await tx.payment.update({
                where: { idempotencyKey },
                data: {
                  status: paymentStatus,
                  amount: paymentAmount,
                  method,
                },
              });
            });
          } catch {
            // Fallback to concurrent lookup below
          }
        }

        if (!paymentRecord) {
          const concurrentPayment = await this.prisma.payment.findUnique({
            where: { idempotencyKey },
            include: { order: true },
          });
          if (concurrentPayment) {
            if (concurrentPayment.orderId !== currentOrder.id) {
              throw new ConflictException(
                'Idempotency-Key da duoc su dung cho mot don hang khac.',
              );
            }
            this.logger.log(
              `[Idempotency] Phat hien yeu cau trung lap P2002 voi key "${idempotencyKey}". Tra ve ket qua giao dich cu.`,
            );
            return {
              idempotentResponse: this.buildIdempotentPaymentResponse(concurrentPayment),
            };
          }
        }
      }
      if (!paymentRecord) {
        throw err;
      }
    }

    if (paymentRecord && paymentRecord.orderId !== currentOrder.id) {
      throw new ConflictException(
        'Idempotency-Key da duoc su dung cho mot don hang khac.',
      );
    }
    return { paymentRecord };
  }

  // Kiểm tra đơn hàng đã quá thời hạn thanh toán 15 phút hay chưa
  private isOrderExpired(order: { createdAt?: Date | string | null }): boolean {
    if (!order.createdAt) return false;
    return Date.now() - new Date(order.createdAt).getTime() > ORDER_PAYMENT_TTL_MS;
  }

  // Hủy đơn hàng quá hạn qua CAS và hoàn kho BOM + voucher
  private async cancelExpiredOrder(
    order: any,
    performedBy: string,
    notePrefix: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: any) => {
      const casResult = await tx.order.updateMany({
        where: {
          id: order.id,
          status: { in: [OrderStatus.PENDING, OrderStatus.PAYMENT_FAILED] },
        },
        data: {
          status: OrderStatus.CANCELLED,
          voucherDeducted: false,
          version: { increment: 1 },
        },
      });
      if ((casResult?.count ?? 0) > 0) {
        let orderForRefund = order;
        if (!Array.isArray(order.items) && tx.order?.findUnique) {
          const withItems = await tx.order.findUnique({
            where: { id: order.id },
            include: { items: true },
          });
          if (withItems) {
            orderForRefund = withItems;
          }
        }
        await refundOrderResources(tx, orderForRefund, {
          performedBy,
          notePrefix,
        });
      }
    });
  }

  // Trừ voucher cá nhân cho đơn hàng cũ chưa đánh dấu voucherDeducted khi thanh toán thành công
  private async deductLegacyUserVoucherIfNeeded(tx: any, order: any): Promise<void> {
    if (
      !order.userId ||
      !order.discountCode ||
      Boolean((order as any).voucherDeducted) ||
      !(tx as any).userVoucher
    ) {
      return;
    }
    try {
      await this.runInSavepoint(tx, 'sp_legacy_voucher', async () => {
        const userVoucher = await (tx as any).userVoucher.findUnique({
          where: {
            userId_code: {
              userId: order.userId,
              code: order.discountCode,
            },
          },
        });
        if (userVoucher) {
          if (typeof (tx as any).userVoucher.updateMany === 'function') {
            const decRes = await (tx as any).userVoucher.updateMany({
              where: { id: userVoucher.id, quantity: { gte: 1 } },
              data: { quantity: { decrement: 1 } },
            });
            if ((decRes?.count ?? 0) > 0) {
              if (typeof (tx as any).userVoucher.deleteMany === 'function') {
                await (tx as any).userVoucher.deleteMany({
                  where: { id: userVoucher.id, quantity: { lte: 0 } },
                });
              }
              if (tx.order?.updateMany) {
                await tx.order.updateMany({
                  where: { id: order.id },
                  data: { voucherDeducted: true },
                });
              }
            }
          } else {
            if (userVoucher.quantity > 1) {
              await (tx as any).userVoucher.update({
                where: { id: userVoucher.id },
                data: { quantity: { decrement: 1 } },
              });
            } else {
              await (tx as any).userVoucher.delete({
                where: { id: userVoucher.id },
              });
            }
            if (tx.order?.updateMany) {
              await tx.order.updateMany({
                where: { id: order.id },
                data: { voucherDeducted: true },
              });
            }
          }
        }
      });
    } catch {
      // Ignore if UserVoucher table is absent in simplified test doubles
    }
  }

  // Xử lý thanh toán đơn hàng qua cổng giả lập kèm Idempotency-Key và CAS (POST /payments)
  async processPayment(
    dto: CreatePaymentDto,
    userId: number,
    idempotencyKey?: string,
    _userRole?: Role,
  ): Promise<PaymentResponse> {
    const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
    this.assertValidOrderId(dto?.orderId);

    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Khong tim thay don hang voi ma #${dto.orderId}`);
    }

    this.assertCanAccessOrder(
      order,
      userId,
      'Ban khong co quyen thanh toan cho don hang nay',
    );

    // Kiểm tra Idempotency-Key chống thanh toán trùng lặp
    let preloadedPayment: any = null;
    if (normalizedIdempotencyKey) {
      const existingPayment = await this.prisma.payment.findUnique({
        where: { idempotencyKey: normalizedIdempotencyKey },
        include: { order: true },
      });

      if (existingPayment) {
        if (existingPayment.orderId !== order.id) {
          throw new ConflictException(
            'Idempotency-Key da duoc su dung cho mot don hang khac.',
          );
        }
        if (existingPayment.status === PaymentStatus.SUCCESS) {
          this.logger.log(
            `[Idempotency] Phat hien yeu cau trung lap voi key "${normalizedIdempotencyKey}". Tra ve ket qua giao dich cu.`,
          );
          return this.buildIdempotentPaymentResponse(existingPayment);
        }
        preloadedPayment = existingPayment;
      }
    }

    // Chặn đơn đã hủy và tự động hủy + hoàn kho nếu quá hạn thanh toán 15 phút
    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Đơn hàng đã bị hủy hoặc hết hạn thanh toán (quá 15 phút). Vui lòng tạo đơn mới.',
      );
    }

    if (
      (order.status === OrderStatus.PENDING || order.status === OrderStatus.PAYMENT_FAILED) &&
      this.isOrderExpired(order)
    ) {
      await this.cancelExpiredOrder(
        order,
        userId ? `User #${userId}` : 'Hệ thống (Auto-Expire)',
        'Hoàn kho do đơn hàng quá hạn 15 phút khi thanh toán',
      );
      throw new BadRequestException(
        'Đơn hàng đã hết hạn thanh toán (quá 15 phút) và đã được tự động hủy.',
      );
    }

    // Lấy tổng tiền từ DB và xác thực bước chuyển trên máy trạng thái
    const paymentAmount = order.totalAmount;
    const effectiveSimulateFailure =
      Boolean(dto.simulateFailure) || process.env.MOCK_PAYMENT_MODE === 'failure';
    const targetStatus = effectiveSimulateFailure
      ? OrderStatus.PAYMENT_FAILED
      : OrderStatus.PAID;

    if (order.status === OrderStatus.PAYMENT_FAILED) {
      assertTransition(OrderStatus.PAYMENT_FAILED, OrderStatus.PENDING);
      assertTransition(OrderStatus.PENDING, targetStatus);
    } else {
      assertTransition(order.status, targetStatus);
    }

    // Giao dịch thanh toán: chuyển trạng thái đơn qua CAS, gọi cổng thu tiền và lưu bản ghi Payment
    try {
      return await this.prisma.$transaction(async (tx) => {
        const currentOrder = await tx.order.findUnique({
          where: { id: dto.orderId },
        });

        if (!currentOrder) {
          throw new NotFoundException(`Khong tim thay don hang #${dto.orderId}`);
        }

        let activeStatus = currentOrder.status;
        let activeVersion = currentOrder.version;

        // Nếu đơn đang PAYMENT_FAILED, đưa về PENDING qua CAS trước khi thử thanh toán lại
        if (currentOrder.status === OrderStatus.PAYMENT_FAILED) {
          assertTransition(OrderStatus.PAYMENT_FAILED, OrderStatus.PENDING);
          const retryResult = await tx.order.updateMany({
            where: {
              id: currentOrder.id,
              status: OrderStatus.PAYMENT_FAILED,
              ...(currentOrder.version !== undefined ? { version: currentOrder.version } : {}),
            },
            data: {
              status: OrderStatus.PENDING,
              version: { increment: 1 },
            },
          });
          if (retryResult.count === 0) {
            throw new ConflictException(
              `Don hang #${currentOrder.id} da bi thay doi boi mot request khac. Vui long thu lai.`,
            );
          }
          activeStatus = OrderStatus.PENDING;
          activeVersion =
            typeof currentOrder.version === 'number'
              ? currentOrder.version + 1
              : currentOrder.version;
        }

        // Gọi cổng thanh toán giả lập và cập nhật trạng thái đơn sang PAYMENT_FAILED hoặc PAID
        const gatewayResult = await this.invokePaymentGateway(
          paymentAmount,
          dto.method,
          effectiveSimulateFailure,
        );

        const isPaymentSuccess = Boolean(gatewayResult?.success) && !effectiveSimulateFailure;

        if (!isPaymentSuccess) {
          assertTransition(activeStatus, OrderStatus.PAYMENT_FAILED);
          const failResult = await tx.order.updateMany({
            where: {
              id: currentOrder.id,
              status: activeStatus,
              ...(activeVersion !== undefined ? { version: activeVersion } : {}),
            },
            data: {
              status: OrderStatus.PAYMENT_FAILED,
              version: { increment: 1 },
            },
          });

          if (failResult.count === 0) {
            throw new ConflictException(
              `Don hang #${currentOrder.id} da bi thay doi boi mot request khac. Vui long thu lai.`,
            );
          }

          const failWrite = await this.recordMockPaymentInTx(
            tx,
            currentOrder,
            paymentAmount,
            dto.method,
            PaymentStatus.FAILED,
            normalizedIdempotencyKey,
            preloadedPayment,
          );
          if (failWrite.idempotentResponse) {
            return failWrite.idempotentResponse;
          }
          const paymentRecord = failWrite.paymentRecord;

          this.logger.warn(
            `[Payment Failed] Don hang #${currentOrder.id} thanh toan that bai. Ma Payment: #${paymentRecord.id}`,
          );

          return {
            success: false,
            paymentId: paymentRecord.id,
            orderId: currentOrder.id,
            status: OrderStatus.PAYMENT_FAILED,
            paymentStatus: paymentRecord.status,
            amount: paymentRecord.amount,
            method: paymentRecord.method,
            transactionId: gatewayResult?.transactionId,
            message: gatewayResult?.message || 'Thanh toan that bai',
          };
        }

        assertTransition(activeStatus, OrderStatus.PAID);
        const successResult = await tx.order.updateMany({
          where: {
            id: currentOrder.id,
            status: activeStatus,
            ...(activeVersion !== undefined ? { version: activeVersion } : {}),
          },
          data: {
            status: OrderStatus.PAID,
            version: { increment: 1 },
          },
        });

        if (successResult.count === 0) {
          throw new ConflictException(
            `Don hang #${currentOrder.id} da bi thay doi boi mot request khac. Vui long thu lai.`,
          );
        }

        await this.deductLegacyUserVoucherIfNeeded(tx, currentOrder);

        const successWrite = await this.recordMockPaymentInTx(
          tx,
          currentOrder,
          paymentAmount,
          dto.method,
          PaymentStatus.SUCCESS,
          normalizedIdempotencyKey,
          preloadedPayment,
        );
        if (successWrite.idempotentResponse) {
          return successWrite.idempotentResponse;
        }
        const paymentRecord = successWrite.paymentRecord;

        this.logger.log(
          `[Payment Success] Don hang #${currentOrder.id} thanh toan thanh cong. Ma Payment: #${paymentRecord.id}`,
        );

        return {
          success: true,
          paymentId: paymentRecord.id,
          orderId: currentOrder.id,
          status: OrderStatus.PAID,
          paymentStatus: paymentRecord.status,
          amount: paymentRecord.amount,
          method: paymentRecord.method,
          transactionId: gatewayResult?.transactionId,
          pointsEarned: 0,
          message: 'Thanh toan don hang thanh cong!',
        };
      });
    } catch (err: any) {
      // Bắt lỗi P2002/Conflict khi hai request đồng thời dùng chung Idempotency-Key
      if (
        (err?.code === 'P2002' || err instanceof ConflictException) &&
        normalizedIdempotencyKey
      ) {
        const existingPayment = await this.prisma.payment.findUnique({
          where: { idempotencyKey: normalizedIdempotencyKey },
          include: { order: true },
        });
        if (existingPayment) {
          if (existingPayment.orderId !== order.id) {
            throw new ConflictException(
              'Idempotency-Key da duoc su dung cho mot don hang khac.',
            );
          }
          if (existingPayment.status === PaymentStatus.SUCCESS) {
            this.logger.log(
              `[Idempotency] Phat hien yeu cau trung lap sau rollback/race voi key "${normalizedIdempotencyKey}". Tra ve ket qua giao dich cu.`,
            );
            return this.buildIdempotentPaymentResponse(existingPayment);
          }
        }
      }
      throw err;
    }
  }

  // Chốt đơn hàng sang PAID qua CAS và lưu bản ghi Payment ZaloPay trong transaction
  private async settleZaloPayPaymentInTx(
    tx: any,
    txOrder: any,
    paidAmount: number,
    idempotencyKey: string,
  ): Promise<{ casCount: number; paymentCreated: boolean }> {
    const cas = await tx.order.updateMany({
      where: { id: txOrder.id, status: OrderStatus.PENDING },
      data: {
        status: OrderStatus.PAID,
        version: { increment: 1 },
      },
    });
    if ((cas?.count ?? 0) === 0) {
      return { casCount: 0, paymentCreated: false };
    }

    await this.deductLegacyUserVoucherIfNeeded(tx, txOrder);

    let paymentCreated = false;
    try {
      await this.runInSavepoint(tx, 'sp_zalopay_payment', async () => {
        await tx.payment.create({
          data: {
            orderId: txOrder.id,
            amount: paidAmount,
            method: PaymentMethod.EWALLET,
            status: PaymentStatus.SUCCESS,
            idempotencyKey,
          },
        });
        paymentCreated = true;
      });
    } catch (paymentErr: any) {
      if (paymentErr?.code === 'P2002') {
        const existingPayment = tx.payment?.findUnique
          ? await tx.payment.findUnique({ where: { idempotencyKey } })
          : null;
        if (existingPayment && existingPayment.orderId !== txOrder.id) {
          throw new ConflictException(
            `Mã giao dịch ZaloPay "${idempotencyKey}" đã được sử dụng cho đơn hàng #${existingPayment.orderId}.`,
          );
        }
        this.logger.log(
          `[ZaloPay Callback] Bản ghi payment đã tồn tại (P2002) cho đơn #${txOrder.id}`,
        );
      } else {
        throw paymentErr;
      }
    }

    return { casCount: cas.count, paymentCreated };
  }

  // Khởi tạo giao dịch ZaloPay cho đơn hàng chờ thanh toán (POST /payments/zalopay/create)
  async createZaloPayOrder(
    orderId: number,
    userId: number,
    _userRole?: Role,
  ): Promise<ZaloPayCreateOrderResult> {
    this.assertValidOrderId(orderId);
    if (!this.zaloPayService) {
      throw new BadRequestException('ZaloPayService chưa được cấu hình.');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
    }

    this.assertCanAccessOrder(
      order,
      userId,
      'Bạn không có quyền thực hiện thanh toán cho đơn hàng này',
    );

    if (
      order.status !== OrderStatus.PENDING &&
      order.status !== OrderStatus.PAYMENT_FAILED
    ) {
      throw new BadRequestException(
        `Đơn hàng #${orderId} hiện không ở trạng thái chờ thanh toán (${order.status})`,
      );
    }

    if (this.isOrderExpired(order)) {
      await this.cancelExpiredOrder(
        order,
        userId ? `User #${userId}` : 'Hệ thống (Auto-Expire)',
        'Hoàn kho do đơn hàng quá hạn 15 phút khi tạo giao dịch ZaloPay',
      );
      throw new BadRequestException(
        'Đơn hàng đã hết hạn thanh toán (quá 15 phút) và đã được tự động hủy.',
      );
    }

    if (order.status === OrderStatus.PAYMENT_FAILED) {
      assertTransition(OrderStatus.PAYMENT_FAILED, OrderStatus.PENDING);
      const retryCas = await this.prisma.order.updateMany({
        where: { id: orderId, status: OrderStatus.PAYMENT_FAILED },
        data: { status: OrderStatus.PENDING, version: { increment: 1 } },
      });
      if (retryCas.count === 0) {
        throw new ConflictException(
          `Đơn hàng #${orderId} đã bị thay đổi bởi một tiến trình khác. Vui lòng thử lại.`,
        );
      }
    }

    if (order.totalAmount <= 0) {
      throw new BadRequestException(
        `Đơn hàng #${orderId} có giá trị 0đ nên không cần tạo giao dịch ZaloPay.`,
      );
    }

    return await this.zaloPayService.createOrder({
      orderId: order.id,
      amount: order.totalAmount,
      description: `BrewLite - Thanh toan don hang #${order.id}`,
      appUser: `user_${userId}`,
    });
  }

  // Xử lý Webhook Callback từ ZaloPay: xác thực MAC, đối chiếu số tiền và chốt đơn PAID (POST /payments/zalopay/callback)
  async handleZaloPayCallback(body?: { data?: unknown; mac?: unknown; type?: number } | null) {
    if (!this.zaloPayService) {
      return { return_code: 0, return_message: 'ZaloPayService unavailable' };
    }

    if (
      !body ||
      typeof body.data !== 'string' ||
      typeof body.mac !== 'string' ||
      !body.data.trim() ||
      !body.mac.trim()
    ) {
      return { return_code: -1, return_message: 'invalid callback payload' };
    }

    // Kiểm tra chữ ký HMAC-SHA256 từ ZaloPay (Key2)
    let isValid = false;
    try {
      isValid = this.zaloPayService.verifyCallback(body.data, body.mac);
    } catch (err: any) {
      this.logger.error(`[ZaloPay Callback] Lỗi xác thực callback: ${err?.message || err}`);
      return { return_code: 0, return_message: err?.message || 'ZaloPay configuration error' };
    }
    if (!isValid) {
      this.logger.error('[ZaloPay Callback] Chữ ký MAC không hợp lệ (Tampered Data)');
      return { return_code: -1, return_message: 'mac not equal' };
    }

    // Phân tích payload callback và đối chiếu orderId giữa embed_data và app_trans_id
    try {
      const dataJson = JSON.parse(body.data);
      const { app_trans_id, amount, zp_trans_id, embed_data } = dataJson;

      let embedOrderId: number | null = null;
      if (embed_data) {
        try {
          const parsed = JSON.parse(embed_data);
          if (parsed.orderId !== undefined && parsed.orderId !== null) {
            const parsedId = Number(parsed.orderId);
            if (Number.isInteger(parsedId) && parsedId > 0) {
              embedOrderId = parsedId;
            }
          }
        } catch {
          // Fallback to app_trans_id parsing below
        }
      }

      const appTransOrderId = this.extractOrderIdFromAppTransId(app_trans_id);
      if (embedOrderId && appTransOrderId && embedOrderId !== appTransOrderId) {
        this.logger.error(
          `[ZaloPay Callback] app_trans_id (#${appTransOrderId}) không khớp embed_data.orderId (#${embedOrderId})`,
        );
        return {
          return_code: 0,
          return_message: 'app_trans_id does not match embed_data orderId',
        };
      }

      const orderId = embedOrderId ?? appTransOrderId;

      if (!orderId) {
        this.logger.error(
          `[ZaloPay Callback] Không trích xuất được orderId từ app_trans_id: ${app_trans_id}`,
        );
        return { return_code: 0, return_message: 'orderId not found' };
      }

      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
      });

      if (!order) {
        this.logger.warn(`[ZaloPay Callback] Không tìm thấy đơn hàng #${orderId}`);
        return { return_code: 0, return_message: 'order not found' };
      }

      // Trả về idempotent nếu đơn đã thanh toán trước đó và kiểm tra chống gian lận số tiền
      const alreadyProcessedStatuses: OrderStatus[] = [
        OrderStatus.PAID,
        OrderStatus.PREPARING,
        OrderStatus.READY,
        OrderStatus.COMPLETED,
      ];
      if (alreadyProcessedStatuses.includes(order.status)) {
        this.logger.log(
          `[ZaloPay Callback] Đơn hàng #${orderId} đã được thanh toán trước đó (${order.status}) (Idempotent)`,
        );
        return { return_code: 1, return_message: 'Order already processed' };
      }

      const parsedAmount =
        amount === undefined || amount === null || amount === ''
          ? NaN
          : Number(amount);
      if (!Number.isFinite(parsedAmount) || parsedAmount !== order.totalAmount) {
        this.logger.error(
          `[ZaloPay Callback] Gian lận số tiền! Số tiền callback (${amount}) không khớp đơn #${orderId} (${order.totalAmount})`,
        );
        return { return_code: 2, return_message: 'Số tiền thanh toán không khớp đơn hàng' };
      }

      // Từ chối đơn đã hủy, quá hạn 15 phút (tự hủy + hoàn kho) hoặc đang PAYMENT_FAILED
      if (order.status === OrderStatus.CANCELLED) {
        this.logger.warn(
          `[ZaloPay Callback] Đơn hàng #${orderId} đã bị hủy hoặc hết hạn, từ chối cập nhật trạng thái PAID`,
        );
        return { return_code: 1, return_message: 'Đơn hàng đã hết hạn hoặc bị hủy' };
      }

      if (
        (order.status === OrderStatus.PENDING || order.status === OrderStatus.PAYMENT_FAILED) &&
        this.isOrderExpired(order)
      ) {
        this.logger.warn(
          `[ZaloPay Callback] Đơn hàng #${orderId} đã quá hạn thanh toán 15 phút, tự động hủy và hoàn kho.`,
        );
        await this.cancelExpiredOrder(
          order,
          'ZaloPay Callback (Auto-Expire)',
          'Hoàn kho do webhook ZaloPay đến sau khi đơn hàng quá hạn 15 phút',
        );
        return {
          return_code: 0,
          return_message: 'Đơn hàng đã quá hạn thanh toán (15 phút) và đã được hủy',
        };
      }

      if (order.status === OrderStatus.PAYMENT_FAILED) {
        this.logger.warn(
          `[ZaloPay Callback] Đơn hàng #${orderId} đang ở trạng thái PAYMENT_FAILED, từ chối cập nhật trực tiếp sang PAID`,
        );
        return {
          return_code: 0,
          return_message: 'Đơn hàng đã hết hạn, bị hủy hoặc đang chờ thử lại',
        };
      }

      // Chốt đơn hàng sang PAID qua CAS và tạo bản ghi Payment trong transaction
      const txResult = await this.prisma.$transaction(async (tx) => {
        const txOrder = tx.order?.findUnique
          ? await tx.order.findUnique({ where: { id: orderId } })
          : order;

        if (!txOrder) {
          return { return_code: 0, return_message: 'order not found' };
        }

        if (alreadyProcessedStatuses.includes(txOrder.status)) {
          return { return_code: 1, return_message: 'Order already processed' };
        }

        if (
          txOrder.status === OrderStatus.CANCELLED ||
          txOrder.status === OrderStatus.PAYMENT_FAILED
        ) {
          return {
            return_code: 0,
            return_message: 'Đơn hàng đã hết hạn, bị hủy hoặc đang chờ thử lại',
          };
        }

        const { casCount } = await this.settleZaloPayPaymentInTx(
          tx,
          txOrder,
          Number(amount),
          `ZALOPAY_${zp_trans_id || app_trans_id}`,
        );

        if (casCount === 0) {
          const latest = tx.order?.findUnique
            ? await tx.order.findUnique({ where: { id: orderId } })
            : null;
          if (
            latest &&
            (latest.status === OrderStatus.CANCELLED ||
              latest.status === OrderStatus.PAYMENT_FAILED)
          ) {
            return {
              return_code: 0,
              return_message: 'Đơn hàng đã hết hạn, bị hủy hoặc đang chờ thử lại',
            };
          }
          return { return_code: 1, return_message: 'Order already processed' };
        }

        return null;
      });

      if (txResult) {
        return txResult;
      }

      this.logger.log(
        `[ZaloPay Callback] Đơn #${orderId} thanh toán thành công qua ZaloPay (zp_trans_id: ${zp_trans_id})`,
      );
      return { return_code: 1, return_message: 'success' };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        this.logger.warn(
          `[ZaloPay Callback] Giao dịch trùng lặp P2002. Trả về return_code 1 để dừng retry.`,
        );
        return { return_code: 1, return_message: 'Order already processed' };
      }
      this.logger.error(`[ZaloPay Callback] Lỗi xử lý callback: ${err.message}`);
      return { return_code: 0, return_message: err.message };
    }
  }

  // Tra cứu trạng thái thanh toán ZaloPay và đồng bộ với v2/query nếu đang chờ (GET /payments/zalopay/status/:orderId)
  async getZaloPayStatus(
    orderId: number,
    userId: number,
    appTransId?: string,
    userRole?: Role,
  ): Promise<ZaloPayStatusResult> {
    this.assertValidOrderId(orderId);

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
    }

    this.assertCanReadPaymentStatus(
      order,
      userId,
      userRole,
      'Bạn không có quyền xem thông tin thanh toán của đơn hàng này',
    );

    if (appTransId !== undefined) {
      if (typeof appTransId !== 'string') {
        throw new BadRequestException(
          `Mã giao dịch ZaloPay (appTransId) không hợp lệ hoặc không khớp với đơn hàng #${order.id}`,
        );
      }
      if (appTransId) {
        this.assertAppTransIdMatchesOrder(appTransId, order.id);
      }
    }

    const paidOrLaterStatuses: OrderStatus[] = [
      OrderStatus.PAID,
      OrderStatus.PREPARING,
      OrderStatus.READY,
      OrderStatus.COMPLETED,
    ];
    if (paidOrLaterStatuses.includes(order.status)) {
      return {
        orderId: order.id,
        status: order.status,
        isPaid: true,
        message: 'Đơn hàng đã được thanh toán thành công',
      };
    }

    if (
      (order.status === OrderStatus.PENDING || order.status === OrderStatus.PAYMENT_FAILED) &&
      this.isOrderExpired(order)
    ) {
      await this.cancelExpiredOrder(
        order,
        userId ? `User #${userId}` : 'Hệ thống (Auto-Expire)',
        'Hoàn kho do đơn hàng quá hạn 15 phút khi tra cứu trạng thái ZaloPay',
      );
      return {
        orderId: order.id,
        status: OrderStatus.CANCELLED,
        isPaid: false,
        message: 'Đơn hàng đã hết hạn thanh toán (quá 15 phút) và đã được tự động hủy.',
      };
    }

    if (order.status === OrderStatus.PENDING && appTransId && this.zaloPayService) {
      try {
        const queryRes: ZaloPayQueryResult = await this.zaloPayService.queryStatus(appTransId);

        if (queryRes.returnCode === 1) {
          if (queryRes.amount !== order.totalAmount) {
            throw new BadRequestException(
              'Số tiền thanh toán trên ZaloPay không khớp với tổng tiền đơn hàng',
            );
          }

          let transitionedNow = false;
          await this.prisma.$transaction(async (tx) => {
            const { casCount } = await this.settleZaloPayPaymentInTx(
              tx,
              order,
              queryRes.amount || order.totalAmount,
              `ZALOPAY_${queryRes.zpTransId || appTransId}`,
            );
            transitionedNow = casCount > 0;
          });

          if (!transitionedNow) {
            const latestOrder = await this.prisma.order.findUnique({
              where: { id: orderId },
            });
            const latestStatus = latestOrder?.status ?? order.status;
            const latestPaid = paidOrLaterStatuses.includes(latestStatus);
            return {
              orderId: order.id,
              status: latestStatus,
              isPaid: latestPaid,
              ...(latestPaid ? { zpTransId: queryRes.zpTransId } : {}),
              message: latestPaid
                ? 'Đơn hàng đã được thanh toán thành công'
                : 'Đơn hàng không thể hoàn tất thanh toán (đã hủy hoặc thay đổi trạng thái)',
            };
          }

          return {
            orderId: order.id,
            status: OrderStatus.PAID,
            isPaid: true,
            zpTransId: queryRes.zpTransId,
            message: 'Thanh toán qua ZaloPay thành công!',
          };
        }

        return {
          orderId: order.id,
          status: order.status,
          isPaid: false,
          isProcessing: queryRes.isProcessing,
          message: queryRes.returnMessage,
        };
      } catch (err: any) {
        if (err instanceof BadRequestException || err instanceof ConflictException) {
          throw err;
        }
        this.logger.warn(
          `[ZaloPay Polling] Không thể tra cứu trạng thái ZaloPay: ${err.message}`,
        );
      }
    }

    return {
      orderId: order.id,
      status: order.status,
      isPaid: false,
      message: 'Đơn hàng đang chờ thanh toán',
    };
  }

  // Giả lập xác nhận thanh toán ZaloPay Sandbox bằng payload ký Key2 (POST /payments/zalopay/confirm)
  async confirmZaloPaySandbox(
    orderId?: number,
    userId?: number,
    userRole?: Role,
    appTransId?: string,
  ) {
    if (appTransId !== undefined && typeof appTransId !== 'string') {
      throw new BadRequestException(
        'Mã giao dịch ZaloPay (appTransId) không hợp lệ.',
      );
    }
    const resolvedOrderId =
      orderId ?? this.extractOrderIdFromAppTransId(appTransId) ?? undefined;
    this.assertValidOrderId(resolvedOrderId);

    if (!this.zaloPayService) {
      throw new BadRequestException('ZaloPayService chưa được cấu hình.');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: resolvedOrderId },
    });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${resolvedOrderId}`);
    }

    this.assertCanAccessOrder(
      order,
      userId,
      'Bạn không có quyền xác nhận hoặc hủy thanh toán đơn hàng này',
    );

    if (appTransId !== undefined) {
      if (typeof appTransId !== 'string') {
        throw new BadRequestException(
          `Mã giao dịch ZaloPay (appTransId) không hợp lệ hoặc không khớp với đơn hàng #${order.id}`,
        );
      }
      if (appTransId) {
        this.assertAppTransIdMatchesOrder(appTransId, order.id);
      }
    }

    if (
      (order.status === OrderStatus.PENDING || order.status === OrderStatus.PAYMENT_FAILED) &&
      this.isOrderExpired(order)
    ) {
      await this.cancelExpiredOrder(
        order,
        userId ? `User #${userId}` : 'Hệ thống (Auto-Expire)',
        'Hoàn kho do đơn hàng quá hạn 15 phút khi xác nhận ZaloPay Sandbox',
      );
      throw new BadRequestException(
        'Đơn hàng đã hết hạn thanh toán (quá 15 phút) và đã được tự động hủy.',
      );
    }

    if (
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.PAYMENT_FAILED
    ) {
      throw new BadRequestException(
        'Đơn hàng đã hết hạn, bị hủy hoặc đang chờ thử lại, không thể xác nhận thanh toán.',
      );
    }

    const transId = appTransId || `261024_${resolvedOrderId}_${Date.now()}`;
    const payload = this.zaloPayService.createMockCallbackPayload(
      order.id,
      order.totalAmount,
      transId,
    );

    const result = await this.handleZaloPayCallback(payload);
    if (
      result.return_code !== 1 ||
      result.return_message === 'Đơn hàng đã hết hạn hoặc bị hủy'
    ) {
      throw new BadRequestException(
        result.return_message || 'Không thể xác nhận thanh toán cho đơn hàng này',
      );
    }

    return {
      success: true,
      message: result.return_message,
      orderId: order.id,
      appTransId: transId,
      totalAmount: order.totalAmount,
      status: order.status === OrderStatus.PENDING ? OrderStatus.PAID : order.status,
    };
  }

  // Hủy giao dịch ZaloPay Sandbox qua CAS và hoàn kho BOM + voucher (POST /payments/zalopay/cancel)
  async cancelZaloPaySandbox(
    orderId: number,
    userId?: number,
    userRole?: Role,
  ) {
    this.assertValidOrderId(orderId);

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
    }

    // Chỉ chủ đơn mới được hủy trên cổng Sandbox; nhân viên/quản trị hủy đơn PAID qua PATCH /orders/:id/status
    this.assertCanAccessOrder(
      order,
      userId,
      'Bạn không có quyền xác nhận hoặc hủy thanh toán đơn hàng này',
    );

    if (order.status === OrderStatus.CANCELLED) {
      this.logger.log(
        `[ZaloPay Gateway] Đơn hàng #${orderId} đã ở trạng thái CANCELLED trước đó.`,
      );
      return {
        success: true,
        message: 'Giao dịch ZaloPay đã được hủy',
        orderId: order.id,
        status: OrderStatus.CANCELLED,
      };
    }

    const isStaffOrAdmin = userRole === Role.ADMIN || userRole === Role.STAFF;
    if (!isStaffOrAdmin && order.status === OrderStatus.PAID) {
      throw new ForbiddenException(
        'Khách hàng không thể tự hủy đơn hàng đã thanh toán. Vui lòng liên hệ nhân viên quầy.',
      );
    }

    assertTransition(order.status, OrderStatus.CANCELLED);

    if (this.prisma.$transaction) {
      await this.prisma.$transaction(async (tx: any) => {
        if (tx.order?.updateMany) {
          const casResult = await tx.order.updateMany({
            where: {
              id: orderId,
              status: order.status,
            },
            data: {
              status: OrderStatus.CANCELLED,
              voucherDeducted: false,
              version: { increment: 1 },
            },
          });
          if (casResult && casResult.count === 0) {
            throw new ConflictException(
              'Trạng thái đơn hàng đã thay đổi hoặc đang được xử lý bởi một tiến trình khác.',
            );
          }
        } else if (tx.order?.update) {
          await tx.order.update({
            where: { id: orderId },
            data: {
              status: OrderStatus.CANCELLED,
              voucherDeducted: false,
              version: { increment: 1 },
            },
          });
        }

        await refundOrderResources(tx, order, {
          performedBy: userId ? `User #${userId}` : 'ZaloPay Gateway',
          notePrefix: 'Hoàn kho do hủy thanh toán ZaloPay đơn hàng',
        });
      });
    }

    this.logger.log(
      `[ZaloPay Gateway] Người dùng đã hủy giao dịch trên Cổng ZaloPay cho đơn hàng #${orderId}`,
    );
    return {
      success: true,
      message: 'Giao dịch ZaloPay đã được hủy',
      orderId: order.id,
      status: OrderStatus.CANCELLED,
    };
  }
}
