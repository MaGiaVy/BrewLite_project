import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ParseInt32Pipe } from '../common/pipes/parse-int32.pipe';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { PaymentsService } from './payments.service';

interface AuthRequest extends Request {
  user: { userId: number; email: string; role?: Role };
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  // Chặn cổng thanh toán giả lập trên Production khi ALLOW_MOCK_PAYMENT=false
  private assertMockPaymentAllowed(): void {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_MOCK_PAYMENT === 'false') {
      throw new ForbiddenException(
        'Cổng thanh toán thử nghiệm (Mock Payment) đã bị vô hiệu hóa trên môi trường Production.',
      );
    }
  }

  // Chặn xác nhận/hủy ZaloPay Sandbox khi ALLOW_SANDBOX_CONFIRM chưa bật
  private assertSandboxConfirmAllowed(message: string): void {
    if (process.env.ALLOW_SANDBOX_CONFIRM !== 'true') {
      throw new ForbiddenException(message);
    }
  }

  // Xử lý thanh toán qua cổng giả lập kèm Idempotency-Key (POST /payments)
  @UseGuards(JwtAuthGuard)
  @Post()
  processPayment(
    @Request() req: AuthRequest,
    @Body() dto: CreatePaymentDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    this.assertMockPaymentAllowed();
    return this.paymentsService.processPayment(
      dto,
      req.user.userId,
      idempotencyKey,
      req.user.role,
    );
  }

  // Khởi tạo giao dịch ZaloPay và trả về URL thanh toán (POST /payments/zalopay/create)
  @UseGuards(JwtAuthGuard)
  @Post('zalopay/create')
  @HttpCode(HttpStatus.OK)
  createZaloPayOrder(
    @Request() req: AuthRequest,
    @Body('orderId', ParseInt32Pipe) orderId: number,
  ) {
    return this.paymentsService.createZaloPayOrder(
      orderId,
      req.user.userId,
      req.user.role,
    );
  }

  // Tiếp nhận Webhook Callback từ ZaloPay xác thực HMAC-SHA256 (POST /payments/zalopay/callback)
  @Post('zalopay/callback')
  @HttpCode(HttpStatus.OK)
  handleZaloPayCallback(@Body() body: { data: string; mac: string; type?: number }) {
    return this.paymentsService.handleZaloPayCallback(body);
  }

  // Tra cứu trạng thái thanh toán ZaloPay của đơn hàng (GET /payments/zalopay/status/:orderId)
  @UseGuards(JwtAuthGuard)
  @Get('zalopay/status/:orderId')
  @HttpCode(HttpStatus.OK)
  getZaloPayStatus(
    @Request() req: AuthRequest,
    @Param('orderId', ParseInt32Pipe) orderId: number,
    @Query('appTransId') appTransId?: string,
  ) {
    return this.paymentsService.getZaloPayStatus(
      orderId,
      req.user.userId,
      appTransId,
      req.user.role,
    );
  }

  // Giả lập xác nhận thanh toán ZaloPay Sandbox (POST /payments/zalopay/confirm)
  @UseGuards(JwtAuthGuard)
  @Post('zalopay/confirm')
  @HttpCode(HttpStatus.OK)
  confirmZaloPayOrder(
    @Request() req: AuthRequest,
    @Body('orderId', new ParseInt32Pipe({ optional: true })) orderId?: number | string,
    @Body('appTransId') appTransId?: string,
  ) {
    this.assertSandboxConfirmAllowed(
      'Xác nhận thanh toán Sandbox bị vô hiệu hóa trên môi trường Production. Vui lòng sử dụng Webhook chính thức từ ZaloPay.',
    );
    const targetOrderId =
      orderId === undefined || orderId === null || orderId === ''
        ? undefined
        : typeof orderId === 'number'
          ? orderId
          : Number(orderId);
    return this.paymentsService.confirmZaloPaySandbox(
      targetOrderId,
      req.user.userId,
      req.user.role,
      appTransId,
    );
  }

  // Hủy giao dịch ZaloPay Sandbox và hoàn kho (POST /payments/zalopay/cancel)
  @UseGuards(JwtAuthGuard)
  @Post('zalopay/cancel')
  @HttpCode(HttpStatus.OK)
  cancelZaloPayOrder(
    @Request() req: AuthRequest,
    @Body('orderId', ParseInt32Pipe) orderId: number,
  ) {
    this.assertSandboxConfirmAllowed(
      'Hủy thanh toán Sandbox bị vô hiệu hóa trên môi trường Production.',
    );
    return this.paymentsService.cancelZaloPaySandbox(
      orderId,
      req.user.userId,
      req.user.role,
    );
  }
}
