import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CustomersService } from './customers.service';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { ToggleStatusDto } from '../common/dto/toggle-status.dto';
import { ParseInt32Pipe } from '../common/pipes/parse-int32.pipe';

@Controller('admin/customers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  // Lấy danh sách toàn bộ khách hàng kèm số lượng đơn đã đặt (GET /admin/customers — Chỉ ADMIN)
  @Get()
  getAllCustomers() {
    return this.customersService.getAllCustomers();
  }

  // Lấy chi tiết một khách hàng theo ID (GET /admin/customers/:id — Chỉ ADMIN)
  @Get(':id')
  getCustomerById(@Param('id', ParseInt32Pipe) id: number) {
    return this.customersService.getCustomerById(id);
  }

  // Tạo tài khoản khách hàng mới từ trang quản trị (POST /admin/customers — Chỉ ADMIN)
  @Post()
  createCustomer(@Body() dto: CreateCustomerDto) {
    return this.customersService.createCustomer(dto);
  }

  // Cập nhật thông tin hoặc đặt lại mật khẩu khách hàng (PATCH /admin/customers/:id — Chỉ ADMIN)
  @Patch(':id')
  updateCustomer(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: UpdateCustomerDto,
  ) {
    return this.customersService.updateCustomer(id, dto);
  }

  // Khóa hoặc mở khóa tài khoản khách hàng (PATCH /admin/customers/:id/status — Chỉ ADMIN)
  @Patch(':id/status')
  toggleCustomerStatus(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: ToggleStatusDto,
  ) {
    return this.customersService.toggleCustomerStatus(id, dto.isActive);
  }

  // Xóa khách hàng hoặc khóa mềm nếu đã phát sinh đơn hàng (DELETE /admin/customers/:id — Chỉ ADMIN)
  @Delete(':id')
  deleteCustomer(@Param('id', ParseInt32Pipe) id: number) {
    return this.customersService.deleteCustomer(id);
  }
}
