import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getJwtSecret } from './jwt-secret.helper';

export interface JwtPayload {
  sub?: number;
  userId?: number;
  email: string;
  role?: Role;
  tokenVersion?: number;
}

export interface JwtUserPayload {
  userId: number;
  email: string;
  role: Role;
}

// Chiến lược Passport-JWT trích xuất và xác thực Bearer Token từ header Authorization
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getJwtSecret(),
    });
  }

  // Kiểm tra JWT, trạng thái tồn tại/khóa tài khoản và đối chiếu tokenVersion trong DB
  async validate(payload: JwtPayload): Promise<JwtUserPayload> {
    const rawSub = payload?.sub ?? payload?.userId;
    const userId = Number(rawSub);
    if (!rawSub || isNaN(userId)) {
      throw new UnauthorizedException(
        'Token không hợp lệ hoặc thiếu thông tin người dùng (User ID).',
      );
    }

    if (!this.prisma?.user?.findUnique) {
      throw new UnauthorizedException('Không thể xác thực thông tin người dùng.');
    }

    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
          tokenVersion: true,
        },
      });

      if (!user) {
        throw new UnauthorizedException('Tài khoản không tồn tại.');
      }

      if (user.isActive === false) {
        throw new UnauthorizedException(
          'Tài khoản của bạn đã bị tạm khóa. Vui lòng liên hệ Quản lý cửa hàng.',
        );
      }

      if (
        typeof (user as any).tokenVersion === 'number' &&
        (payload?.tokenVersion === undefined ? 0 : Number(payload.tokenVersion)) !==
          (user as any).tokenVersion
      ) {
        throw new UnauthorizedException(
          'Phiên đăng nhập đã hết hiệu lực. Vui lòng đăng nhập lại.',
        );
      }

      return {
        userId: user.id,
        email: user.email,
        role: user.role ?? Role.CUSTOMER,
      };
    } catch (err: any) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }
      throw new UnauthorizedException('Không thể xác thực thông tin người dùng.');
    }
  }
}
