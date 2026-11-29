import {
  Body,
  Controller,
  Delete,
  Get,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ParseInt32Pipe } from '../common/pipes/parse-int32.pipe';
import {
  CreateProductDto,
  ToggleProductVisibilityDto,
  ToggleSoldOutDto,
  UpdateProductDto,
} from './dto/product.dto';
import { ProductsService } from './products.service';

// Guard JWT tùy chọn: cho phép truy cập công khai nhưng vẫn đọc req.user nếu gửi kèm token
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest(err: any, user: any) {
    if (err || !user) {
      return null;
    }
    return user;
  }
}

// Trích xuất thông tin người dùng đã xác thực từ request (trả về null nếu khách vãng lai)
export function extractUserFromRequest(
  req?: any,
): { role?: Role; [key: string]: any } | null {
  return req?.user ?? null;
}

@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  // Lấy danh sách sản phẩm kèm trạng thái tồn kho theo BOM (GET /products)
  @UseGuards(OptionalJwtAuthGuard)
  @Get()
  findAll(
    @Query('includeInactive') includeInactive?: string,
    @Request() req?: any,
  ) {
    const user = extractUserFromRequest(req);
    const isAdmin = user?.role === Role.ADMIN;
    const isStaffOrAdmin =
      user?.role === Role.ADMIN || user?.role === Role.STAFF;

    // Chỉ cho phép includeInactive=true khi có quyền ADMIN/STAFF. Nếu là khách thường, luôn buộc showAll = false.
    const requestedShowAll =
      includeInactive === 'true' || includeInactive === '1';
    const showAll = isStaffOrAdmin ? requestedShowAll : false;

    return this.productsService.findAll(showAll, isAdmin);
  }

  // Lấy chi tiết một sản phẩm kèm danh sách topping khả dụng (GET /products/:id)
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id')
  findOne(
    @Param('id', ParseInt32Pipe) id: number,
    @Request() req?: any,
  ) {
    const user = extractUserFromRequest(req);
    const isAdmin = user?.role === Role.ADMIN;
    const isStaffOrAdmin =
      user?.role === Role.ADMIN || user?.role === Role.STAFF;
    return this.productsService.findOne(id, isAdmin, isStaffOrAdmin);
  }

  // Tạo sản phẩm mới trong thực đơn (POST /products — Chỉ ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Post()
  create(@Body() dto: CreateProductDto) {
    return this.productsService.create(dto);
  }

  // Bật/tắt trạng thái tạm hết hàng thủ công cho món (PATCH /products/:id/sold-out — STAFF/ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.STAFF, Role.ADMIN)
  @Patch(':id/sold-out')
  toggleSoldOut(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: ToggleSoldOutDto,
    @Request() req?: any,
  ) {
    const user = extractUserFromRequest(req);
    const isAdmin = user?.role === Role.ADMIN;
    return this.productsService.toggleSoldOut(id, dto, isAdmin);
  }

  // Bật/tắt hiển thị hoặc ngừng kinh doanh sản phẩm (PATCH /products/:id/visibility — Chỉ ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Patch(':id/visibility')
  toggleVisibility(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: ToggleProductVisibilityDto,
  ) {
    return this.productsService.toggleVisibility(id, dto);
  }

  // Cập nhật thông tin, giá gốc và phụ thu size của sản phẩm (PATCH /products/:id — Chỉ ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Patch(':id')
  update(
    @Param('id', ParseInt32Pipe) id: number,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productsService.update(id, dto);
  }

  // Xóa sản phẩm khỏi thực đơn (DELETE /products/:id — Chỉ ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Delete(':id')
  remove(@Param('id', ParseInt32Pipe) id: number) {
    return this.productsService.remove(id);
  }
}
