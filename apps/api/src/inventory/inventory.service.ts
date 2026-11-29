import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateIngredientDto,
  CreateToppingRecipeDto,
  CreateVoucherDto,
  RestockIngredientDto,
  UpdateIngredientDto,
  UpdateIngredientStockDto,
  UpdateRecipeDto,
  UpdateSizePricingDto,
  UpdateToppingRecipeDto,
  UpdateVoucherDto,
  UpsertRecipeDto,
} from './dto/inventory.dto';

export const DEFAULT_VOUCHER_MAX_DISCOUNTS: Record<string, number> = {
  BREW10: 15000,
  BREWLITE10: 15000,
  BREWCOZY: 25000,
  BREW20: 25000,
  WELCOME20: 25000,
  BREW50: 60000,
};

// Xác định mức giảm giá tối đa mặc định theo mã voucher hoặc phần trăm giảm
export function resolveDefaultMaxDiscount(code: string, discountPercent: number): number {
  const upper = (code || '').toUpperCase().trim();
  if (DEFAULT_VOUCHER_MAX_DISCOUNTS[upper]) {
    return DEFAULT_VOUCHER_MAX_DISCOUNTS[upper];
  }
  if (discountPercent <= 10) return 15000;
  if (discountPercent <= 20) return 25000;
  if (discountPercent <= 50) return 60000;
  return 100000;
}

/** Đọc cấu hình phụ thu size chuẩn toàn quán từ StoreSetting với fallback mặc định (S:0, M:5000, L:10000). */
export async function fetchGlobalSizePricing(prisma: any) {
  const pricing = { sizeS: 0, sizeM: 5000, sizeL: 10000 };
  const keyMap: Record<string, keyof typeof pricing> = {
    SIZE_UPCHARGE_S: 'sizeS',
    SIZE_UPCHARGE_M: 'sizeM',
    SIZE_UPCHARGE_L: 'sizeL',
  };

  if (prisma?.storeSetting?.findMany) {
    const settings = await prisma.storeSetting.findMany({
      where: { key: { in: Object.keys(keyMap) } },
    });
    for (const s of settings) {
      const field = keyMap[s.key];
      if (field && s.value !== undefined && s.value !== null && s.value !== '') {
        const parsed = Number(s.value);
        if (!Number.isNaN(parsed)) pricing[field] = parsed;
      }
    }
  }

  return pricing;
}

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Chuẩn hóa thông tin nguyên vật liệu kèm trạng thái tồn kho (OK/LOW_STOCK/OUT_OF_STOCK) và giá trị kho
  private formatIngredient(ing: any) {
    if (!ing) return ing;
    const stock = Number(ing.stock ?? 0);
    const minThreshold = Number(ing.minThreshold ?? 0);
    const status =
      stock <= 0
        ? 'OUT_OF_STOCK'
        : stock <= minThreshold
          ? 'LOW_STOCK'
          : 'OK';
    const maxRef = Math.max(minThreshold * 8, stock, 1);
    const percentage = Math.min(100, Math.round((stock / maxRef) * 100));
    const costPerUnit = Number(ing.costPerUnit || 0);
    const totalInventoryValue = Math.round(stock * costPerUnit);

    return {
      ...ing,
      stock,
      minThreshold,
      type: ing.type || 'INGREDIENT',
      isRequiredForSale: ing.isRequiredForSale ?? true,
      costPerUnit,
      totalInventoryValue,
      status,
      percentage,
      recipesCount: Array.isArray(ing.recipes) ? ing.recipes.length : 0,
    };
  }

  // Ẩn thông tin giá nhập kho (costPerUnit, totalInventoryValue) đối với nhân viên STAFF
  private sanitizeIngredientForRole(formatted: any, isAdmin = true) {
    if (isAdmin || !formatted) return formatted;
    const {
      costPerUnit: _cpu,
      totalInventoryValue: _tiv,
      ...rest
    } = formatted;
    return rest;
  }

  // Tính số phần phục vụ tối đa của sản phẩm dựa trên định lượng công thức BOM
  calculateServings(product: any): {
    availableServings: number;
    isOutOfStock: boolean;
    ingredientOutOfStock: boolean;
  } {
    if (!product) {
      return {
        availableServings: 0,
        isOutOfStock: true,
        ingredientOutOfStock: true,
      };
    }

    const manualSoldOut = Boolean(product.isSoldOutManual);

    if (!Array.isArray(product.recipes) || product.recipes.length === 0) {
      return {
        availableServings: 0,
        isOutOfStock: true,
        ingredientOutOfStock: true,
      };
    }

    const baseRecipes = product.recipes.filter(
      (r: any) => r.size === 'S' || r.size === 'ALL',
    );
    const checkRecipes = baseRecipes.length > 0 ? baseRecipes : product.recipes;

    let minServings = Infinity;
    let ingredientOutOfStock = false;

    for (const r of checkRecipes) {
      const ing = r.ingredient || r;
      const amount = Number(r.amount ?? 1);
      if (ing && amount > 0) {
        // Vật tư phụ trợ (isRequiredForSale = false) không khóa món khi hết hàng
        const isRequired = ing.isRequiredForSale ?? true;
        if (!isRequired) {
          continue;
        }

        const stock = Number(ing.stock ?? 0);
        const possible = Math.floor(stock / amount);
        if (possible < minServings) {
          minServings = possible;
        }
        if (stock < amount) {
          ingredientOutOfStock = true;
        }
      }
    }

    const computedServings =
      minServings === Infinity ? 99 : Math.max(0, minServings);

    return {
      availableServings: manualSoldOut ? 0 : computedServings,
      isOutOfStock: manualSoldOut || ingredientOutOfStock,
      ingredientOutOfStock,
    };
  }

  // Lấy danh sách toàn bộ nguyên vật liệu trong kho theo quyền (ADMIN xem kèm giá nhập)
  async getAllIngredients(isAdmin = true) {
    try {
      const list = await this.prisma.ingredient.findMany({
        include: {
          recipes: {
            select: { id: true, productId: true, size: true },
          },
        },
        orderBy: { id: 'asc' },
      });
      if (Array.isArray(list)) {
        return list.map((ing) =>
          this.sanitizeIngredientForRole(this.formatIngredient(ing), isAdmin),
        );
      }
    } catch {
      // Fallback nếu CSDL local chưa chạy migrate mới nhất (thiếu cột type, isRequiredForSale...)
      try {
        if (typeof (this.prisma as any).$queryRaw === 'function') {
          const rawList = await (this.prisma as any).$queryRaw`
            SELECT id, code, name, unit, stock, "minThreshold", "costPerUnit"
            FROM "Ingredient"
            ORDER BY id ASC
          `;
          if (Array.isArray(rawList)) {
            return rawList.map((ing) =>
              this.sanitizeIngredientForRole(
                this.formatIngredient(ing),
                isAdmin,
              ),
            );
          }
        }
      } catch {
        // Raw query fallback failed
      }
    }
    return [];
  }

  // Tạo mới nguyên vật liệu hoặc vật tư bao bì trong kho (POST /inventory/ingredients)
  async createIngredient(dto: CreateIngredientDto) {
    const cleanCode = dto.code.trim().toUpperCase().replace(/\s+/g, '_');
    const existing = await this.prisma.ingredient.findUnique({
      where: { code: cleanCode },
    });
    if (existing) {
      throw new ConflictException(
        `Mã nguyên vật liệu "${cleanCode}" đã tồn tại trong kho.`,
      );
    }

    const created = await this.prisma.ingredient.create({
      data: {
        code: cleanCode,
        name: dto.name.trim(),
        unit: dto.unit.trim(),
        stock: dto.stock,
        minThreshold: dto.minThreshold,
        costPerUnit: dto.costPerUnit ?? 0,
        type: dto.type || 'INGREDIENT',
        isRequiredForSale: dto.isRequiredForSale ?? true,
      },
    });
    return this.formatIngredient(created);
  }

  // Cập nhật thông tin nguyên vật liệu qua Optimistic Locking và bảo vệ mã bao bì PKG_
  async updateIngredient(id: number, dto: UpdateIngredientDto) {
    const current = await this.prisma.ingredient.findUnique({ where: { id } });
    if (!current) {
      throw new NotFoundException(`Không tìm thấy nguyên vật liệu #${id}`);
    }

    let cleanCode: string | undefined;
    if (dto.code !== undefined) {
      cleanCode = dto.code.trim().toUpperCase().replace(/\s+/g, '_');
      if (current.code.startsWith('PKG_') && cleanCode !== current.code) {
        throw new BadRequestException(
          `Không thể thay đổi mã định danh của vật tư bao bì hệ thống (${current.code}).`,
        );
      }
      if (cleanCode !== current.code) {
        const dup = await this.prisma.ingredient.findUnique({
          where: { code: cleanCode },
        });
        if (dup) {
          throw new ConflictException(
            `Mã nguyên vật liệu "${cleanCode}" đã tồn tại.`,
          );
        }
      }
    }

    const updateResult = await this.prisma.ingredient.updateMany({
      where: {
        id,
        version: current.version,
      },
      data: {
        ...(cleanCode !== undefined ? { code: cleanCode } : {}),
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.unit !== undefined ? { unit: dto.unit.trim() } : {}),
        ...(dto.stock !== undefined ? { stock: dto.stock } : {}),
        ...(dto.minThreshold !== undefined
          ? { minThreshold: dto.minThreshold }
          : {}),
        ...(dto.costPerUnit !== undefined
          ? { costPerUnit: dto.costPerUnit }
          : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.isRequiredForSale !== undefined
          ? { isRequiredForSale: dto.isRequiredForSale }
          : {}),
        version: { increment: 1 },
      },
    });

    if (updateResult.count === 0) {
      throw new ConflictException(
        'Xung đột cập nhật tồn kho (Optimistic Lock Conflict). Dữ liệu vừa bị thay đổi bởi tiến trình khác, vui lòng tải lại.',
      );
    }

    const refreshed = await this.prisma.ingredient.findUnique({ where: { id } });

    return this.formatIngredient(refreshed);
  }

  // Xóa nguyên vật liệu nếu không phải bao bì hệ thống và chưa gắn công thức hay nhật ký kho
  async deleteIngredient(id: number) {
    const current = await this.prisma.ingredient.findUnique({
      where: { id },
      include: { recipes: true },
    });
    if (!current) {
      throw new NotFoundException(`Không tìm thấy nguyên vật liệu #${id}`);
    }

    if (current.code?.startsWith('PKG_')) {
      throw new BadRequestException(
        `Không thể xóa vật tư bao bì hệ thống (${current.code}).`,
      );
    }

    const count = await this.prisma.recipe.count({ where: { ingredientId: id } });
    let toppingCount = 0;
    if ((this.prisma as any).toppingRecipe?.count) {
      toppingCount = await (this.prisma as any).toppingRecipe.count({
        where: { ingredientId: id },
      });
    }

    if (count > 0 || toppingCount > 0) {
      throw new ConflictException(
        'Không thể xóa nguyên liệu vì đang được sử dụng trong công thức món. Vui lòng gỡ khỏi công thức trước.',
      );
    }

    let logsCount = 0;
    if ((this.prisma as any).inventoryLog?.count) {
      logsCount = await (this.prisma as any).inventoryLog.count({
        where: { ingredientId: id },
      });
    }
    if (logsCount > 0) {
      throw new ConflictException(
        'Không thể xóa nguyên liệu vì đã phát sinh nhật ký nhập/xuất kho.',
      );
    }

    await this.prisma.ingredient.delete({ where: { id } });

    return {
      deleted: true,
      id,
      name: current.name,
      removedRecipesCount: 0,
    };
  }

  // Nhập thêm tồn kho nguyên vật liệu qua Optimistic Locking và ghi nhật ký RESTOCK
  async restockIngredient(
    id: number,
    dto: RestockIngredientDto,
    performedBy = 'Admin',
  ) {
    const current = await this.prisma.ingredient.findUnique({ where: { id } });
    if (!current) {
      throw new NotFoundException(`Không tìm thấy nguyên vật liệu #${id}`);
    }

    const effectiveUnitCost =
      dto.unitCost !== undefined
        ? dto.unitCost
        : Number((current as any).costPerUnit || 0);

    const updateData: any = {
      stock: { increment: dto.addAmount },
      version: { increment: 1 },
    };
    if (dto.unitCost !== undefined) {
      updateData.costPerUnit = dto.unitCost;
    }

    const updated = await this.prisma.ingredient.updateMany({
      where: {
        id,
        version: current.version,
      },
      data: updateData,
    });

    if (updated.count === 0) {
      throw new ConflictException(
        'Nguyên vật liệu đang được cập nhật bởi phiên giao dịch khác. Vui lòng thử lại.',
      );
    }

    const refreshed = await this.prisma.ingredient.findUnique({ where: { id } });

    // Ghi nhật ký nhập kho nếu có bảng InventoryLog
    if ((this.prisma as any).inventoryLog?.create) {
      const computedTotalCost =
        dto.totalCost !== undefined
          ? dto.totalCost
          : Math.round(dto.addAmount * effectiveUnitCost);
      await (this.prisma as any).inventoryLog.create({
        data: {
          ingredientId: id,
          ingredientName: current.name,
          unit: current.unit,
          type: 'RESTOCK',
          changeAmount: dto.addAmount,
          previousStock: current.stock,
          newStock: refreshed ? refreshed.stock : current.stock + dto.addAmount,
          unitCost: effectiveUnitCost,
          totalCost: computedTotalCost,
          note: dto.note || 'Nhập kho bổ sung',
          performedBy,
        },
      });
    }

    return this.formatIngredient(refreshed);
  }

  // Kiểm kê đặt trực tiếp tồn kho, giá nhập hoặc ngưỡng cảnh báo kèm nhật ký ADJUST
  async setIngredientStock(
    id: number,
    dto: UpdateIngredientStockDto,
    performedBy = 'Admin',
  ) {
    const current = await this.prisma.ingredient.findUnique({ where: { id } });
    if (!current) {
      throw new NotFoundException(`Không tìm thấy nguyên vật liệu #${id}`);
    }

    const updated = await this.prisma.ingredient.updateMany({
      where: {
        id,
        version: current.version,
      },
      data: {
        stock: dto.stock,
        ...(dto.minThreshold !== undefined
          ? { minThreshold: dto.minThreshold }
          : {}),
        ...(dto.costPerUnit !== undefined
          ? { costPerUnit: dto.costPerUnit }
          : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.isRequiredForSale !== undefined
          ? { isRequiredForSale: dto.isRequiredForSale }
          : {}),
        version: { increment: 1 },
      },
    });

    if (updated.count === 0) {
      throw new ConflictException(
        'Nguyên vật liệu đang được cập nhật bởi phiên giao dịch khác. Vui lòng thử lại.',
      );
    }

    const refreshed = await this.prisma.ingredient.findUnique({ where: { id } });

    if ((this.prisma as any).inventoryLog?.create) {
      const diff = Number((dto.stock - current.stock).toFixed(2));
      const unitCost =
        dto.costPerUnit !== undefined
          ? dto.costPerUnit
          : Number((current as any).costPerUnit || 0);
      await (this.prisma as any).inventoryLog.create({
        data: {
          ingredientId: id,
          ingredientName: current.name,
          unit: current.unit,
          type: 'ADJUST',
          changeAmount: diff,
          previousStock: current.stock,
          newStock: dto.stock,
          unitCost,
          totalCost: diff > 0 ? Math.round(diff * unitCost) : 0,
          note: dto.note || 'Kiểm kê điều chỉnh tồn kho thực tế',
          performedBy,
        },
      });
    }

    return this.formatIngredient(refreshed);
  }

  // Lấy 80 bản ghi nhật ký nhập/xuất/hoàn/kiểm kê kho gần nhất (GET /inventory/logs)
  async getInventoryLogs() {
    if (!(this.prisma as any).inventoryLog?.findMany) return [];
    return (this.prisma as any).inventoryLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 80,
    });
  }

  // Lấy ma trận công thức BOM của sản phẩm và topping (ẩn giá vốn với STAFF)
  async getRecipeMatrix(isAdmin = true) {
    const products = await this.prisma.product.findMany({
      ...(isAdmin ? {} : { where: { isActive: true } }),
      include: {
        recipes: {
          include: {
            ingredient: true,
          },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });

    const toppingRecipes = await this.prisma.toppingRecipe.findMany({
      ...(isAdmin ? {} : { where: { isActive: true } }),
      include: {
        ingredient: true,
      },
      orderBy: { id: 'asc' },
    });

    if (isAdmin) {
      return {
        products,
        toppingRecipes,
      };
    }

    const stripCost = (ing: any) => {
      if (!ing) return ing;
      const { costPerUnit: _cpu, ...rest } = ing;
      return rest;
    };

    return {
      products: (products || []).map((p: any) => ({
        ...p,
        recipes: Array.isArray(p.recipes)
          ? p.recipes.map((r: any) => ({ ...r, ingredient: stripCost(r.ingredient) }))
          : [],
      })),
      toppingRecipes: (toppingRecipes || []).map((t: any) => ({
        ...t,
        ingredient: stripCost(t.ingredient),
      })),
    };
  }

  // Thêm mới hoặc cập nhật định lượng nguyên liệu trong công thức BOM theo size
  async upsertRecipe(dto: UpsertRecipeDto) {
    const product = await this.prisma.product.findUnique({
      where: { id: dto.productId },
    });
    if (!product) {
      throw new NotFoundException(`Không tìm thấy sản phẩm #${dto.productId}`);
    }

    const ingredient = await this.prisma.ingredient.findUnique({
      where: { id: dto.ingredientId },
    });
    if (!ingredient) {
      throw new NotFoundException(
        `Không tìm thấy nguyên vật liệu #${dto.ingredientId}`,
      );
    }

    const normalizedSize = dto.size.trim().toUpperCase();
    return this.prisma.recipe.upsert({
      where: {
        productId_ingredientId_size: {
          productId: dto.productId,
          ingredientId: dto.ingredientId,
          size: normalizedSize,
        },
      },
      update: {
        amount: dto.amount,
      },
      create: {
        productId: dto.productId,
        ingredientId: dto.ingredientId,
        size: normalizedSize,
        amount: dto.amount,
      },
      include: {
        ingredient: true,
      },
    });
  }

  // Cập nhật size hoặc định lượng của một dòng công thức BOM theo ID
  async updateRecipe(id: number, dto: UpdateRecipeDto) {
    const existing = await this.prisma.recipe.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy dòng công thức #${id}`);
    }

    return this.prisma.recipe.update({
      where: { id },
      data: {
        ...(dto.size !== undefined
          ? { size: dto.size.trim().toUpperCase() }
          : {}),
        amount: dto.amount,
      },
      include: {
        ingredient: true,
      },
    });
  }

  // Xóa một dòng nguyên liệu khỏi công thức BOM của món
  async deleteRecipe(id: number) {
    const existing = await this.prisma.recipe.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy dòng công thức #${id}`);
    }

    await this.prisma.recipe.delete({ where: { id } });
    return { deleted: true, id };
  }

  // Thêm mới hoặc cập nhật thành phần topping và đồng bộ tên, mô tả, giá bán cho cùng toppingId
  async createToppingRecipe(dto: CreateToppingRecipeDto) {
    const cleanId = dto.toppingId.trim().toLowerCase().replace(/\s+/g, '_');
    const ing = await this.prisma.ingredient.findUnique({
      where: { id: dto.ingredientId },
    });
    if (!ing) {
      throw new NotFoundException(
        `Không tìm thấy nguyên vật liệu #${dto.ingredientId}`,
      );
    }

    const cleanName = dto.toppingName.trim();
    const cleanSubtext = dto.subtext?.trim() || 'Topping thơm ngon chuẩn vị';
    const activeFlag = dto.isActive ?? true;

    const upserted = await this.prisma.toppingRecipe.upsert({
      where: {
        toppingId_ingredientId: {
          toppingId: cleanId,
          ingredientId: dto.ingredientId,
        },
      },
      update: {
        toppingName: cleanName,
        subtext: cleanSubtext,
        price: dto.price,
        isActive: activeFlag,
        amount: dto.amount,
      },
      create: {
        toppingId: cleanId,
        toppingName: cleanName,
        subtext: cleanSubtext,
        price: dto.price,
        isActive: activeFlag,
        ingredientId: dto.ingredientId,
        amount: dto.amount,
      },
      include: {
        ingredient: true,
      },
    });

    // Đồng bộ tên, mô tả, giá, trạng thái cho các thành phần khác cùng toppingId
    if ((this.prisma.toppingRecipe as any)?.updateMany) {
      await (this.prisma.toppingRecipe as any).updateMany({
        where: { toppingId: cleanId },
        data: {
          toppingName: cleanName,
          subtext: cleanSubtext,
          price: dto.price,
          isActive: activeFlag,
        },
      });
    }

    return upserted;
  }

  // Cập nhật thông tin giá bán, trạng thái và định lượng của topping
  async updateToppingRecipe(id: number, dto: UpdateToppingRecipeDto) {
    const existing = await this.prisma.toppingRecipe.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(
        `Không tìm thấy định lượng Topping #${id}`,
      );
    }

    // Nếu sửa tên, mô tả, giá bán hoặc trạng thái ẩn/hiện của Topping -> cập nhật đồng bộ cho tất cả dòng cùng toppingId
    if (
      dto.toppingName !== undefined ||
      dto.subtext !== undefined ||
      dto.price !== undefined ||
      dto.isActive !== undefined
    ) {
      await (this.prisma.toppingRecipe as any).updateMany({
        where: { toppingId: existing.toppingId },
        data: {
          ...(dto.toppingName !== undefined
            ? { toppingName: dto.toppingName.trim() }
            : {}),
          ...(dto.subtext !== undefined
            ? { subtext: dto.subtext.trim() }
            : {}),
          ...(dto.price !== undefined ? { price: dto.price } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });
    }

    return this.prisma.toppingRecipe.update({
      where: { id },
      data: {
        ...(dto.toppingName !== undefined
          ? { toppingName: dto.toppingName.trim() }
          : {}),
        ...(dto.subtext !== undefined ? { subtext: dto.subtext.trim() } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
      },
      include: {
        ingredient: true,
      },
    });
  }

  // Xóa toàn bộ dòng định lượng thuộc cùng một mã topping
  async deleteToppingRecipe(id: number) {
    const existing = await this.prisma.toppingRecipe.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy Topping #${id}`);
    }
    if ((this.prisma.toppingRecipe as any)?.deleteMany) {
      await (this.prisma.toppingRecipe as any).deleteMany({
        where: { toppingId: existing.toppingId },
      });
    } else {
      await (this.prisma.toppingRecipe as any).delete({ where: { id } });
    }
    return {
      deleted: true,
      id,
      toppingId: existing.toppingId,
      toppingName: existing.toppingName,
    };
  }

  // Lấy cấu hình phụ thu size S/M/L chuẩn toàn quán
  async getGlobalSizePricing() {
    return fetchGlobalSizePricing(this.prisma);
  }

  // Cập nhật phụ thu size S/M/L chuẩn toàn quán vào bảng StoreSetting
  async updateGlobalSizePricing(dto: UpdateSizePricingDto) {
    if ((this.prisma as any).storeSetting?.upsert) {
      await Promise.all([
        (this.prisma as any).storeSetting.upsert({
          where: { key: 'SIZE_UPCHARGE_S' },
          update: { value: String(dto.sizeS) },
          create: {
            key: 'SIZE_UPCHARGE_S',
            value: String(dto.sizeS),
            description: 'Phụ thu Size S chuẩn toàn quán (VNĐ)',
          },
        }),
        (this.prisma as any).storeSetting.upsert({
          where: { key: 'SIZE_UPCHARGE_M' },
          update: { value: String(dto.sizeM) },
          create: {
            key: 'SIZE_UPCHARGE_M',
            value: String(dto.sizeM),
            description: 'Phụ thu Size M chuẩn toàn quán (VNĐ)',
          },
        }),
        (this.prisma as any).storeSetting.upsert({
          where: { key: 'SIZE_UPCHARGE_L' },
          update: { value: String(dto.sizeL) },
          create: {
            key: 'SIZE_UPCHARGE_L',
            value: String(dto.sizeL),
            description: 'Phụ thu Size L chuẩn toàn quán (VNĐ)',
          },
        }),
      ]);
    }
    return this.getGlobalSizePricing();
  }

  // Tổng hợp cấu hình giá size, topping và voucher công khai cho khách hàng (ẩn giá vốn COGS)
  async getPublicPricingConfig() {
    const [sizePricing, toppingRows, vouchers] = await Promise.all([
      this.getGlobalSizePricing(),
      this.prisma.toppingRecipe.findMany({
        include: { ingredient: true },
        orderBy: { id: 'asc' },
      }),
      this.getAllVouchers(true),
    ]);

    // Gom nhóm Topping theo toppingId để trả về danh sách Topping duy nhất kèm giá bán, giá vốn & trạng thái tồn kho
    const toppingMap = new Map<
      string,
      {
        id: string;
        name: string;
        subtext: string;
        price: number;
        isActive: boolean;
        isOutOfStock: boolean;
        cogs: number;
      }
    >();

    for (const row of toppingRows as any[]) {
      const existing = toppingMap.get(row.toppingId);
      const rowCost =
        Number(row.amount || 0) * Number(row.ingredient?.costPerUnit || 0);
      const rowOutOfStock =
        row.ingredient && Number(row.ingredient.stock) < Number(row.amount);

      if (!existing) {
        toppingMap.set(row.toppingId, {
          id: row.toppingId,
          name: row.toppingName,
          subtext: row.subtext || 'Topping thơm ngon chuẩn vị',
          price: Number(row.price ?? 8000),
          isActive: row.isActive !== false,
          isOutOfStock: Boolean(rowOutOfStock),
          cogs: Math.round(rowCost),
        });
      } else {
        existing.cogs += Math.round(rowCost);
        existing.isActive = existing.isActive && row.isActive !== false;
        if (rowOutOfStock) existing.isOutOfStock = true;
      }
    }

    const activeToppingsList = Array.from(toppingMap.values()).filter(
      (t) => t.isActive,
    );
    const drinkToppings = activeToppingsList.filter(
      (t) => !t.id.startsWith('bakery_'),
    );
    const dbBakeryToppings = activeToppingsList.filter(
      (t) => t.id.startsWith('bakery_'),
    );

    const defaultBakeryToppings = [
      {
        id: 'bakery_butter',
        name: 'Bơ lạt Anchor',
        subtext: 'Bơ New Zealand thơm béo ngậy',
        price: 5000,
        isActive: true,
        isOutOfStock: false,
        cogs: 2000,
      },
      {
        id: 'bakery_cream_cheese',
        name: 'Phô mai kem',
        subtext: 'Phô mai tươi chua nhẹ, ngậy béo',
        price: 10000,
        isActive: true,
        isOutOfStock: false,
        cogs: 4000,
      },
      {
        id: 'bakery_jam',
        name: 'Mứt dâu tây',
        subtext: 'Dâu tây Đà Lạt nguyên quả chua ngọt',
        price: 8000,
        isActive: true,
        isOutOfStock: false,
        cogs: 3000,
      },
      {
        id: 'bakery_choco',
        name: 'Xốt sô-cô-la ấm',
        subtext: 'Socola Bỉ đun chảy đậm đà',
        price: 10000,
        isActive: true,
        isOutOfStock: false,
        cogs: 3500,
      },
    ];

    const bakeryToppings =
      dbBakeryToppings.length > 0 ? dbBakeryToppings : defaultBakeryToppings;

    const bakeryServingStyles = [
      {
        id: 'hot',
        name: 'Hâm nóng',
        desc: 'Nướng nóng thơm lừng, xốp giòn chuẩn vị.',
        icon: 'local_fire_department',
      },
      {
        id: 'iced',
        name: 'Dùng ngay',
        desc: 'Bảo quản trong quầy, giữ độ mềm tự nhiên trong nhiệt độ phòng.',
        icon: 'ac_unit',
      },
    ];

    // Loại bỏ trường giá vốn cogs khỏi API công khai để tránh lộ chi phí nội bộ
    const sanitizeTopping = (t: any) => {
      const { cogs: _cogs, ...publicData } = t;
      return publicData;
    };

    const publicVouchers = Array.isArray(vouchers)
      ? vouchers.map((v: any) => ({
          code: v.code,
          description: v.description ?? null,
          discountPercent: v.discountPercent,
          minOrderAmount: v.minOrderAmount,
          maxDiscountAmount: v.maxDiscountAmount ?? null,
        }))
      : [];

    return {
      sizePricing,
      toppings: drinkToppings.map(sanitizeTopping),
      allToppings: activeToppingsList.map(sanitizeTopping),
      bakeryToppings: bakeryToppings.map(sanitizeTopping),
      bakeryServingStyles,
      vouchers: publicVouchers,
    };
  }

  // Lấy danh sách mã giảm giá toàn hệ thống (hỗ trợ lọc chỉ mã đang hoạt động)
  async getAllVouchers(onlyActive = false) {
    if (!(this.prisma as any).discountCode?.findMany) return [];
    return (this.prisma as any).discountCode.findMany({
      ...(onlyActive ? { where: { isActive: true } } : {}),
      orderBy: { id: 'asc' },
    });
  }

  // Tạo mã giảm giá mới kèm mức giảm tối đa mặc định nếu chưa chỉ định
  async createVoucher(dto: CreateVoucherDto) {
    const cleanCode = dto.code.trim().toUpperCase().replace(/\s+/g, '');
    const existing = await (this.prisma as any).discountCode.findUnique({
      where: { code: cleanCode },
    });
    if (existing) {
      throw new ConflictException(`Mã giảm giá "${cleanCode}" đã tồn tại.`);
    }

    const defaultCap = resolveDefaultMaxDiscount(
      cleanCode,
      Number(dto.discountPercent || 0),
    );
    const effectiveMaxDiscount =
      dto.maxDiscountAmount !== undefined
        ? dto.maxDiscountAmount
        : defaultCap;

    return (this.prisma as any).discountCode.create({
      data: {
        code: cleanCode,
        description:
          dto.description?.trim() || `Giảm ${dto.discountPercent}% đơn hàng`,
        discountPercent: dto.discountPercent,
        minOrderAmount: dto.minOrderAmount ?? 0,
        maxDiscountAmount: effectiveMaxDiscount,
        isActive: dto.isActive ?? true,
      },
    });
  }

  // Cập nhật thông tin hoặc bật/tắt trạng thái áp dụng của mã giảm giá
  async updateVoucher(id: number, dto: UpdateVoucherDto) {
    const existing = await (this.prisma as any).discountCode.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy mã giảm giá #${id}`);
    }

    let cleanCode: string | undefined;
    if (dto.code !== undefined) {
      cleanCode = dto.code.trim().toUpperCase().replace(/\s+/g, '');
    }

    const maxDiscountAmountToSave =
      dto.maxDiscountAmount !== undefined ? dto.maxDiscountAmount : undefined;

    return (this.prisma as any).discountCode.update({
      where: { id },
      data: {
        ...(cleanCode !== undefined ? { code: cleanCode } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.discountPercent !== undefined
          ? { discountPercent: dto.discountPercent }
          : {}),
        ...(dto.minOrderAmount !== undefined
          ? { minOrderAmount: dto.minOrderAmount }
          : {}),
        ...(maxDiscountAmountToSave !== undefined
          ? { maxDiscountAmount: maxDiscountAmountToSave }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  // Xóa mã giảm giá khỏi hệ thống theo ID
  async deleteVoucher(id: number) {
    const existing = await (this.prisma as any).discountCode.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Không tìm thấy mã giảm giá #${id}`);
    }
    await (this.prisma as any).discountCode.delete({ where: { id } });
    return { deleted: true, id, code: existing.code };
  }

  // Tổng hợp số liệu quản trị 7 ngày: doanh thu, COGS, lợi nhuận gộp, tồn kho và món bán chạy
  async getDashboardStats() {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    const [
      ingredients,
      orders,
      sizePricing,
      vouchers,
      logs,
      allRecipes,
      allToppingRecipes,
      allProducts,
    ] = await Promise.all([
      this.getAllIngredients(true),
      this.prisma.order.findMany({
        where: { createdAt: { gte: sevenDaysAgo } },
        include: {
          items: true,
          user: {
            select: { id: true, email: true, fullName: true, phone: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.getGlobalSizePricing(),
      this.getAllVouchers(false),
      this.getInventoryLogs(),
      (this.prisma as any).recipe?.findMany
        ? (this.prisma as any).recipe.findMany({
            include: { ingredient: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).toppingRecipe?.findMany
        ? (this.prisma as any).toppingRecipe.findMany({
            include: { ingredient: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).product?.findMany
        ? (this.prisma as any).product.findMany({
            select: { id: true, category: true },
          })
        : Promise.resolve([]),
    ]);

    const revenueStatuses: OrderStatus[] = [
      OrderStatus.PAID,
      OrderStatus.PREPARING,
      OrderStatus.READY,
      OrderStatus.COMPLETED,
    ];

    const validOrders = orders.filter((o) =>
      revenueStatuses.includes(o.status),
    );

    const totalRevenue = validOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const totalDiscountAmount = validOrders.reduce(
      (sum, o) => sum + Number((o as any).discountAmount || 0),
      0,
    );
    let totalGrossRevenue = 0;

    const productCategoryMap = new Map<number, string>(
      (Array.isArray(allProducts) ? allProducts : []).map((p: any) => [
        p.id,
        p.category || 'vietnamese',
      ]),
    );
    const pkgCostMap = new Map<string, number>();
    for (const ing of Array.isArray(ingredients) ? ingredients : []) {
      if (ing.code?.startsWith('PKG_')) {
        pkgCostMap.set(ing.code, Number(ing.costPerUnit || 0));
      }
    }

    // Tính tổng Giá vốn hàng bán (Total COGS: Recipe + Topping + Bao bì) từ các đơn hàng thành công
    let totalCogsSold = 0;
    const productStatsMap: Record<
      number,
      {
        productId: number;
        productName: string;
        totalQuantity: number;
        totalRevenue: number;
        grossRevenue: number;
        netRevenue: number;
        totalCogs: number;
        orderCount: number;
      }
    > = {};

    for (const order of validOrders) {
      if (!Array.isArray(order.items)) continue;
      const orderGross = order.items.reduce(
        (s: number, it: any) => s + Number(it.unitPrice || 0) * Number(it.quantity || 1),
        0,
      );
      totalGrossRevenue += orderGross;
      const netRatio =
        orderGross > 0 ? Math.max(0, Number(order.totalAmount || 0) / orderGross) : 1;

      let orderDrinkCups = 0;
      let orderPastries = 0;

      for (const item of order.items) {
        const sz = (item.size || 'M').toUpperCase();
        const itemRecipes = Array.isArray(allRecipes)
          ? allRecipes.filter(
              (r: any) =>
                r.productId === item.productId &&
                (r.size === sz || r.size === 'ALL'),
            )
          : [];
        const baseCogs = itemRecipes.reduce(
          (s: number, r: any) =>
            s + Number(r.amount || 0) * Number(r.ingredient?.costPerUnit || 0),
          0,
        );

        let toppingCogs = 0;
        const itemToppings: string[] = Array.isArray((item as any).toppings)
          ? (item as any).toppings
          : [];
        if (itemToppings.length > 0 && Array.isArray(allToppingRecipes)) {
          for (const rawTop of itemToppings) {
            const cleanTop = typeof rawTop === 'string' ? rawTop.trim().toLowerCase() : '';
            if (!cleanTop) continue;
            const matchedTops = allToppingRecipes.filter(
              (tr: any) =>
                tr.toppingId?.toLowerCase() === cleanTop ||
                tr.toppingName?.toLowerCase() === cleanTop,
            );
            for (const tr of matchedTops) {
              toppingCogs +=
                Number(tr.amount || 0) * Number(tr.ingredient?.costPerUnit || 0);
            }
          }
        }

        const isBakery =
          productCategoryMap.get(item.productId) === 'bakery' ||
          itemRecipes.some(
            (r: any) =>
              r.ingredient?.code?.startsWith('ING_PAIN') ||
              r.ingredient?.code?.startsWith('ING_CHEESE') ||
              r.ingredient?.code?.startsWith('ING_TIRAMISU'),
          );

        let strawCost = 0;
        if (isBakery) {
          orderPastries += item.quantity;
        } else {
          orderDrinkCups += item.quantity;
          const hasBoba = itemToppings.some((topStr) => {
            const low = String(topStr).toLowerCase();
            return (
              low.includes('boba') ||
              low.includes('trân châu') ||
              low.includes('thạch')
            );
          });
          strawCost = pkgCostMap.get(hasBoba ? 'PKG_STRAW_BOBA' : 'PKG_STRAW_BIO') ?? 0;
        }

        const unitCogs = baseCogs + toppingCogs + strawCost;
        const lineCogs = Math.round(unitCogs * item.quantity);
        totalCogsSold += lineCogs;

        const lineGross = Number(item.unitPrice || 0) * Number(item.quantity || 1);
        const lineNet = Math.round(lineGross * netRatio);

        if (!productStatsMap[item.productId]) {
          productStatsMap[item.productId] = {
            productId: item.productId,
            productName: item.productName,
            totalQuantity: 0,
            totalRevenue: 0,
            grossRevenue: 0,
            netRevenue: 0,
            totalCogs: 0,
            orderCount: 0,
          };
        }
        productStatsMap[item.productId].totalQuantity += item.quantity;
        productStatsMap[item.productId].totalRevenue += lineGross;
        productStatsMap[item.productId].grossRevenue += lineGross;
        productStatsMap[item.productId].netRevenue += lineNet;
        productStatsMap[item.productId].totalCogs += lineCogs;
        productStatsMap[item.productId].orderCount += 1;
      }

      if (orderDrinkCups > 0) {
        const bag2Cost =
          Math.floor(orderDrinkCups / 2) * (pkgCostMap.get('PKG_BAG_2CUP') ?? 0);
        const bagTCost =
          (orderDrinkCups % 2) * (pkgCostMap.get('PKG_BAG_T') ?? 0);
        const tissueCost = orderDrinkCups * (pkgCostMap.get('PKG_TISSUE') ?? 0);
        totalCogsSold += Math.round(bag2Cost + bagTCost + tissueCost);
      }
      if (orderPastries > 0) {
        totalCogsSold += Math.round(
          orderPastries * (pkgCostMap.get('PKG_SPOON') ?? 0),
        );
      }
    }

    const totalGrossProfit = Math.round(totalRevenue - totalCogsSold);
    const totalInventoryValue = ingredients.reduce(
      (s, i) => s + Number(i.totalInventoryValue || 0),
      0,
    );

    const topSellingProducts = Object.values(productStatsMap)
      .sort((a, b) => b.totalQuantity - a.totalQuantity)
      .slice(0, 8);

    const completedCount = orders.filter(
      (o) => o.status === OrderStatus.COMPLETED,
    ).length;
    const activeCount = orders.filter((o) =>
      [OrderStatus.PAID, OrderStatus.PREPARING, OrderStatus.READY].includes(
        o.status as any,
      ),
    ).length;
    const cancelledCount = orders.filter(
      (o) => o.status === OrderStatus.CANCELLED,
    ).length;

    const lowStockCount = ingredients.filter(
      (i) => i.status === 'LOW_STOCK',
    ).length;
    const outOfStockCount = ingredients.filter(
      (i) => i.status === 'OUT_OF_STOCK',
    ).length;

    return {
      totalIngredients: ingredients.length,
      lowStockCount,
      outOfStockCount,
      totalOrders: orders.length,
      completedCount,
      activeCount,
      cancelledCount,
      totalRevenue,
      totalGrossRevenue,
      totalDiscountAmount,
      totalCogsSold,
      totalGrossProfit,
      totalInventoryValue,
      sizePricing,
      vouchers,
      inventoryLogs: logs,
      topSellingProducts,
      recentOrders: orders.slice(0, 50),
      chartOrders: validOrders,
    };
  }
}
