import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CreateStaffDto } from './dto/create-staff.dto';
import { UpdateStaffDto } from './dto/update-staff.dto';
import { ToggleStatusDto } from '../common/dto/toggle-status.dto';
import { ParseInt32Pipe } from '../common/pipes/parse-int32.pipe';
import { UsersService } from './users.service';

@Controller('staff')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  // Lấy danh sách toàn bộ nhân viên và quản trị viên (GET /staff — Chỉ ADMIN)
  @Get()
  getAllStaff() {
    return this.usersService.getAllStaff();
  }

  // Lấy chi tiết một nhân viên theo ID (GET /staff/:id — Chỉ ADMIN)
  @Get(':id')
  getStaffById(@Param('id', ParseInt32Pipe) id: number) {
    return this.usersService.getStaffById(id);
  }

  // Tạo tài khoản nhân viên STAFF mới (POST /staff — Chỉ ADMIN)
  @Post()
  createStaff(@Request() req: any, @Body() dto: CreateStaffDto) {
    return this.usersService.createStaff(dto, req.user);
  }

  // Cập nhật thông tin, mật khẩu hoặc trạng thái nhân viên (PATCH /staff/:id — Chỉ ADMIN)
  @Patch(':id')
  updateStaff(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: UpdateStaffDto,
    @Request() req: any,
  ) {
    return this.usersService.updateStaff(id, dto, req.user?.userId);
  }

  // Khóa hoặc mở khóa tài khoản nhân viên (PATCH /staff/:id/status — Chỉ ADMIN)
  @Patch(':id/status')
  toggleStaffStatus(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: ToggleStatusDto,
    @Request() req: any,
  ) {
    return this.usersService.toggleStaffStatus(id, dto.isActive, req.user?.userId);
  }

  // Xóa nhân viên hoặc chuyển sang vô hiệu hóa nếu đã có lịch sử dữ liệu (DELETE /staff/:id — Chỉ ADMIN)
  @Delete(':id')
  deleteStaff(@Param('id', ParseInt32Pipe) id: number, @Request() req: any) {
    return this.usersService.deleteStaff(id, req.user?.userId);
  }
}
