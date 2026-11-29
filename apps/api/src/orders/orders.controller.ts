import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { ParseInt32Pipe } from '../common/pipes/parse-int32.pipe';

interface AuthRequest extends Request {
  user: { userId: number; email: string; role?: Role };
}

@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  // Tạo đơn hàng mới, áp voucher và trừ kho giữ chỗ BOM (POST /orders)
  @UseGuards(JwtAuthGuard)
  @Post()
  createOrder(
    @Request() req: AuthRequest,
    @Body() dto: CreateOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.ordersService.createOrder(dto, req.user.userId, idempotencyKey);
  }

  // Lấy danh sách toàn bộ đơn hàng cho trang quản trị (GET /orders — Chỉ ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Get()
  findAllForAdmin() {
    return this.ordersService.getAllOrdersForAdmin();
  }

  // Lấy lịch sử đơn hàng của người dùng đang đăng nhập (GET /orders/me)
  @UseGuards(JwtAuthGuard)
  @Get('me')
  getMyOrders(@Request() req: AuthRequest) {
    return this.ordersService.getMyOrders(req.user.userId);
  }

  // Lấy hàng đợi đơn hàng cho màn hình pha chế Barista KDS (GET /orders/barista/queue)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.STAFF, Role.ADMIN)
  @Get('barista/queue')
  getBaristaQueue() {
    return this.ordersService.getBaristaQueue();
  }

  // Lấy chi tiết đơn hàng theo ID kèm ảnh món và lịch sử thanh toán (GET /orders/:id)
  @UseGuards(JwtAuthGuard)
  @Get(':id')
  getOrderById(
    @Request() req: AuthRequest,
    @Param('id', ParseInt32Pipe) id: number,
  ) {
    return this.ordersService.getOrderById(id, req.user.userId, req.user.role);
  }

  // Cập nhật trạng thái đơn hàng: hủy, thử lại thanh toán hoặc chuyển bước pha chế (PATCH /orders/:id/status)
  @UseGuards(JwtAuthGuard)
  @Patch(':id/status')
  updateOrderStatus(
    @Request() req: AuthRequest,
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateOrderStatus(
      id,
      dto.status,
      req.user.userId,
      req.user.role,
    );
  }

  // Xóa đơn hàng đã hủy hoặc chưa thanh toán và hoàn tài nguyên nếu cần (DELETE /orders/:id)
  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  deleteOrder(
    @Request() req: AuthRequest,
    @Param('id', ParseInt32Pipe) id: number,
  ) {
    return this.ordersService.deleteOrder(id, req.user.userId, req.user.role);
  }
}
