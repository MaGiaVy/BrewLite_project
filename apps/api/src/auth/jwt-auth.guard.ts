import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

// Guard xác thực JWT Bearer Token cho các endpoint yêu cầu đăng nhập
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}
