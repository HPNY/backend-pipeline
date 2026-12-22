# NestJS + TypeScript 栈规范

> 本文件原样注入每个阶段的 Agent 提示词第 3 节「技术栈约定」，是必须照做的工程约定，不是选型介绍。
> 上游产物与本文冲突时，以本文为准，并在该产物里记一条差异说明。

## 版本基线

| 项 | 基线版本 | 包 / 校验命令 | 约束 |
| --- | --- | --- | --- |
| Node.js | 20.x LTS | `node -v` | 禁止 21+，禁止使用 `--experimental` 特性 |
| 框架 | NestJS 10.4.x | `@nestjs/core`、`@nestjs/common` | 模块化解耦，禁止全局单例滥用 |
| 语言 | TypeScript 5.5.x | `npx tsc --noEmit` | `strict: true`、`noUncheckedIndexedAccess: true` |
| ORM | Prisma 5.18.x | `prisma`、`@prisma/client` | 迁移文件入库，禁止 `db push` 上生产 |
| 数据库 | MySQL 8.0.36 | `mysql2` | InnoDB、utf8mb4 |
| 校验 | class-validator 0.14.x + class-transformer 0.5.x | `@nestjs/mapped-types` 按需 | 禁止手写 if 校验 |
| 测试 | Jest 29.7 + supertest 7 + @nestjs/testing 10.4 | `npm test` | e2e 必须走 HTTP 层 |
| 运行时 | NestJS CLI 10.4.x | `nest build` | 不引入 webpack 打包 |

`package.json` 关键片段（把 `{project}` 换成项目名，例如 `order-center`）：

```json
{
  "name": "{project}",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "build": "nest build",
    "start": "node dist/main.js",
    "start:dev": "nest start --watch",
    "typecheck": "tsc --noEmit",
    "test": "jest",
    "test:e2e": "jest --config ./test/jest-e2e.json",
    "prisma:generate": "prisma generate",
    "prisma:migrate": "prisma migrate dev",
    "prisma:deploy": "prisma migrate deploy"
  },
  "dependencies": {
    "@nestjs/common": "^10.4.4",
    "@nestjs/core": "^10.4.4",
    "@nestjs/platform-express": "^10.4.4",
    "@prisma/client": "^5.18.0",
    "class-transformer": "^0.5.1",
    "class-validator": "^0.14.1",
    "reflect-metadata": "^0.2.2",
    "rxjs": "^7.8.1"
  },
  "devDependencies": {
    "@nestjs/cli": "^10.4.5",
    "@nestjs/testing": "^10.4.4",
    "@types/express": "^4.17.21",
    "@types/jest": "^29.5.13",
    "@types/node": "^20.16.10",
    "@types/supertest": "^6.0.2",
    "jest": "^29.7.0",
    "prisma": "^5.18.0",
    "supertest": "^7.0.0",
    "typescript": "^5.5.4"
  }
}
```

`tsconfig.json` 关键开关：

```json
{
  "compilerOptions": {
    "module": "commonjs",
    "target": "ES2022",
    "declaration": false,
    "removeComments": false,
    "emitDecoratorMetadata": true,
    "experimentalDecorators": true,
    "allowSyntheticDefaultImports": true,
    "esModuleInterop": true,
    "sourceMap": true,
    "outDir": "./dist",
    "baseUrl": "./",
    "incremental": true,
    "skipLibCheck": true,
    "strict": true,
    "strictNullChecks": true,
    "noImplicitAny": true,
    "strictPropertyInitialization": true,
    "noUncheckedIndexedAccess": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

## 目录结构

按业务模块切分，`modules/` 下每个业务域一个目录，目录内自带 controller / service / dto / entities，禁止把不同业务域的 DTO 混放。

```text
src/
├── main.ts                          引导：全局前缀、ValidationPipe、拦截器、异常过滤器
├── app.module.ts                    根模块，只做 import 与中间件挂载
├── modules/
│   ├── order/
│   │   ├── order.module.ts          模块声明，导出 service
│   │   ├── order.controller.ts      路由、入参、调用 service
│   │   ├── order.service.ts         用例编排、事务、领域规则
│   │   ├── dto/
│   │   │   ├── create-order.dto.ts  入参 DTO，带 class-validator 注解
│   │   │   └── order-query.dto.ts   列表查询 DTO，含分页字段
│   │   └── entities/
│   │       └── order.entity.ts      出参实体（VO），与 Prisma 模型解耦
│   └── user/
│       ├── user.module.ts
│       ├── user.controller.ts
│       ├── user.service.ts
│       └── dto/
├── common/
│   ├── interceptors/transform.interceptor.ts   统一响应包装
│   ├── filters/all-exceptions.filter.ts        全局异常兜底
│   ├── middleware/trace.middleware.ts          注入 traceId
│   ├── enums/error-code.enum.ts                错误码枚举
│   ├── exceptions/biz.exception.ts             业务异常
│   └── pagination/page-result.ts               分页结构
├── prisma/
│   └── prisma.service.ts            PrismaClient 封装，唯一数据访问入口
└── config/
    └── app.config.ts                环境变量读取与类型校验

prisma/
└── schema.prisma                    Prisma CLI 固定路径，不放 src 下
```

| 目录 | 职责 | 允许依赖 | 禁止依赖 |
| --- | --- | --- | --- |
| modules/*/controller | 路由映射、DTO 绑定、调用 service | 本模块 service、dto | PrismaService、其他模块的 service 实现 |
| modules/*/service | 用例编排、事务、规则校验、实体转换 | PrismaService、本模块 dto/entities | controller、其他模块的 controller |
| modules/*/dto | 入参校验与类型转换 | class-validator、class-transformer | Prisma 类型、service |
| modules/*/entities | 出参结构定义 | 无 | Prisma 模型直接暴露 |
| common | 跨模块基础设施 | 无业务模块 | modules/* |
| prisma | 数据访问封装 | @prisma/client | controller、dto |
| config | 环境变量与配置对象 | 无 | modules/* |

## 分层依赖规则

调用方向单向向下，禁止反向与跨层：

```text
controller ──> service ──> repository(PrismaService) ──> MySQL
     │            │
     └── dto      └── entities(VO)
```

| 规则 | 判定方式 | 违规写法 |
| --- | --- | --- |
| controller 只能依赖 service | 看 import 列表 | `import { PrismaService } from '../../prisma/prisma.service';` |
| 禁止 controller 直接 import PrismaService | 全局搜索 controller 目录 | `constructor(private readonly prisma: PrismaService) {}` |
| service 通过构造函数注入 PrismaService | 看构造参数与 `@Injectable()` | `new PrismaClient()` 在 service 内 |
| 返回给 controller 的必须是 entity(VO) | 看 service 方法返回类型 | `Promise<OrderInfo>`（Prisma 模型） |
| 跨模块只依赖对方 module 导出的 service | 看 module 的 exports | controller 直接 import 对方 service 文件路径以外的私有类 |
| 事务只在 service 内开启 | 看 `$transaction` 调用点 | controller 里 `$transaction` |

## 命名约定

| 对象 | 规则 | 正例 | 反例 |
| --- | --- | --- | --- |
| 文件名 | kebab-case，后缀按职责 | `order.controller.ts` `create-order.dto.ts` | `OrderController.ts` `orderController.ts` |
| 类名 | PascalCase，按职责结尾 | `OrderController` `OrderService` `CreateOrderDto` | `orderController` `IOrderService` |
| 方法名 | camelCase，动词开头 | `createOrder` `pageOrders` `changeStatus` | `CreateOrder` `order_list` |
| 路由路径 | kebab-case、复数资源、动作用 HTTP 方法表达 | `/orders/{orderNo}/items` | `/getOrderItems` `/order_items` |
| DTO 后缀 | `.dto.ts`，类名 `XxxDto` | `CreateOrderDto` | `CreateOrderRequest` |
| 实体后缀 | `.entity.ts`，类名 `XxxEntity` | `OrderEntity` | `OrderVO`（本栈统一叫 Entity） |
| Prisma 模型 | PascalCase 模型名 + `@@map` 到 snake_case 表名 | `model OrderInfo` + `@@map("order_info")` | `model order_info` |
| 字段名 | camelCase，金额 `xxxAmount`，时间 `xxxAt` | `totalAmount` `createdAt` | `total_amount` |
| 枚举 | PascalCase 枚举名 + 全大写成员 | `OrderStatus.PAID` | `order_status.paid` |
| 错误码 | 全大写 + 下划线，集中在一个枚举 | `ErrorCode.STOCK_NOT_ENOUGH` | `throw new Error('库存不足')` |
| 环境变量 | 全大写 + 下划线，按域前缀 | `DATABASE_URL` `PORT` | `dbUrl` |

## 统一响应

四个字段固定为 `code` / `message` / `data` / `traceId`；业务失败也返回 HTTP 200 之外的真实状态码（4xx/5xx），但响应体结构不变。

`src/common/middleware/trace.middleware.ts`：每个请求注入 traceId。

```ts
import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

export interface RequestWithTrace extends Request {
  traceId: string;
}

@Injectable()
export class TraceMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.header('x-trace-id');
    const traceId = incoming && incoming.length > 0 ? incoming : randomUUID();
    (req as RequestWithTrace).traceId = traceId;
    res.setHeader('x-trace-id', traceId);
    next();
  }
}
```

`src/common/interceptors/transform.interceptor.ts`：唯一响应包装，`undefined` 直接判为缺陷。

```ts
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { ErrorCode } from '../enums/error-code.enum';
import { BizException } from '../exceptions/biz.exception';
import { RequestWithTrace } from '../middleware/trace.middleware';

export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
  traceId: string;
}

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor<T, ApiResponse<T>> {
  intercept(context: ExecutionContext, next: CallHandler): Observable<ApiResponse<T>> {
    const request = context.switchToHttp().getRequest<RequestWithTrace>();
    const traceId = request.traceId;
    return next.handle().pipe(
      map((data) => {
        if (data === undefined) {
          throw new BizException(ErrorCode.INTERNAL_ERROR, '接口返回值未定义，请显式返回数据对象');
        }
        return { code: ErrorCode.SUCCESS, message: 'ok', data, traceId };
      }),
    );
  }
}
```

写操作没有返回值时返回 `{ affected: 1 }`，禁止返回 `undefined` 或 `void`。

## 统一异常

错误码集中枚举，禁止散落魔法数字；`0` 成功、`40001-40999` 业务失败、`50000` 系统失败。

`src/common/enums/error-code.enum.ts`：

```ts
export enum ErrorCode {
  SUCCESS = 0,
  PARAM_INVALID = 40001,
  ORDER_NOT_FOUND = 40002,
  ORDER_STATUS_ILLEGAL = 40003,
  STOCK_NOT_ENOUGH = 40004,
  USER_NOT_FOUND = 40005,
  IDEMPOTENT_CONFLICT = 40009,
  INTERNAL_ERROR = 50000,
}
```

`src/common/exceptions/biz.exception.ts`：业务异常只带错误码与可选明细。

```ts
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';

const ERROR_MESSAGES: Record<ErrorCode, string> = {
  [ErrorCode.SUCCESS]: 'ok',
  [ErrorCode.PARAM_INVALID]: '参数校验失败',
  [ErrorCode.ORDER_NOT_FOUND]: '订单不存在',
  [ErrorCode.ORDER_STATUS_ILLEGAL]: '订单状态不允许该操作',
  [ErrorCode.STOCK_NOT_ENOUGH]: '库存不足',
  [ErrorCode.USER_NOT_FOUND]: '用户不存在',
  [ErrorCode.IDEMPOTENT_CONFLICT]: '数据已被其他请求修改，请刷新后重试',
  [ErrorCode.INTERNAL_ERROR]: '服务内部错误',
};

export class BizException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message?: string,
    status: HttpStatus = HttpStatus.BAD_REQUEST,
  ) {
    super({ code, message: message ?? ERROR_MESSAGES[code] }, status);
  }
}
```

`src/common/filters/all-exceptions.filter.ts`：所有异常在此兜底，controller / service 里禁止写 try/catch。

```ts
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { ErrorCode } from '../enums/error-code.enum';
import { RequestWithTrace } from '../middleware/trace.middleware';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithTrace>();
    const traceId = request?.traceId ?? randomUUID();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const payload: Record<string, unknown> =
        typeof body === 'string' ? { message: body } : (body as Record<string, unknown>);
      const code = typeof payload.code === 'number' ? payload.code : status;
      const message = this.resolveMessage(payload.message, exception.message);
      response.status(status).json({ code, message, data: null, traceId });
      return;
    }

    const error = exception instanceof Error ? exception : new Error(String(exception));
    console.error(`[${traceId}] 未捕获异常`, error);
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: ErrorCode.INTERNAL_ERROR,
      message: '服务内部错误',
      data: null,
      traceId,
    });
  }

  private resolveMessage(raw: unknown, fallback: string): string {
    if (Array.isArray(raw)) {
      return raw.map((item) => String(item)).join('; ');
    }
    return typeof raw === 'string' ? raw : fallback;
  }
}
```

`src/main.ts`：全局前缀 `api/v1`，管道、拦截器、过滤器顺序固定。

```ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(3000);
}

void bootstrap();
```

## 统一分页

分页响应固定四字段 `list` / `total` / `pageNo` / `pageSize`，页码从 1 开始，`pageSize` 上限 100。

`src/common/pagination/page-result.ts`：

```ts
export interface PageResult<T> {
  list: T[];
  total: number;
  pageNo: number;
  pageSize: number;
}

export function buildPage<T>(
  list: T[],
  total: number,
  pageNo: number,
  pageSize: number,
): PageResult<T> {
  return { list, total, pageNo, pageSize };
}
```

`src/modules/order/dto/order-query.dto.ts`：分页入参 DTO。

```ts
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export class OrderQueryDto {
  @Type(() => Number)
  @IsInt({ message: 'pageNo 必须是整数' })
  @Min(1, { message: 'pageNo 最小为 1' })
  @IsOptional()
  pageNo = 1;

  @Type(() => Number)
  @IsInt({ message: 'pageSize 必须是整数' })
  @Min(1, { message: 'pageSize 最小为 1' })
  @Max(100, { message: 'pageSize 最大为 100' })
  @IsOptional()
  pageSize = 10;

  get offset(): number {
    return (this.pageNo - 1) * this.pageSize;
  }
}
```

service 里先 `count` 再 `findMany`，两条查询放进 `Promise.all`：

```ts
const [total, rows] = await Promise.all([
  this.prisma.orderInfo.count({ where: condition }),
  this.prisma.orderInfo.findMany({
    where: condition,
    orderBy: { createdAt: 'desc' },
    skip: query.offset,
    take: query.pageSize,
  }),
]);
return buildPage(rows.map(toOrderEntity), total, query.pageNo, query.pageSize);
```

## 数据访问

`src/prisma/prisma.service.ts`：全局单例，唯一数据访问入口。

```ts
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
```

`prisma/schema.prisma`：模型名 PascalCase，表名用 `@@map` 落成 snake_case，外键关系显式声明。

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "mysql"
  url      = env("DATABASE_URL")
}

model UserAccount {
  id           BigInt     @id @default(autoincrement())
  username     String     @unique @db.VarChar(64)
  passwordHash String     @db.VarChar(128) @map("password_hash")
  status       Int        @default(1)
  createdAt    DateTime   @default(now()) @map("created_at")
  updatedAt    DateTime   @updatedAt @map("updated_at")

  orders OrderInfo[]

  @@index([status])
  @@map("user_account")
}

model OrderInfo {
  id          BigInt   @id @default(autoincrement())
  orderNo     String   @unique @db.VarChar(32) @map("order_no")
  userId      BigInt   @map("user_id")
  status      Int      @default(0)
  totalAmount Decimal  @db.Decimal(12, 2) @map("total_amount")
  version     Int      @default(0)
  deleted     Int      @default(0)
  createdAt   DateTime @default(now()) @map("created_at")
  updatedAt   DateTime @updatedAt @map("updated_at")

  user  UserAccount @relation(fields: [userId], references: [id])
  items OrderItem[]

  @@index([userId, createdAt])
  @@index([status, deleted])
  @@map("order_info")
}

model OrderItem {
  id        BigInt   @id @default(autoincrement())
  orderId   BigInt   @map("order_id")
  skuId     BigInt   @map("sku_id")
  quantity  Int
  unitPrice Decimal  @db.Decimal(12, 2) @map("unit_price")

  order OrderInfo @relation(fields: [orderId], references: [id], onDelete: Cascade)

  @@index([orderId])
  @@index([skuId])
  @@map("order_item")
}

model Inventory {
  id        BigInt   @id @default(autoincrement())
  skuId     BigInt   @unique @map("sku_id")
  available Int      @default(0)
  updatedAt DateTime @updatedAt @map("updated_at")

  @@map("inventory")
}
```

约定：

| 项 | 约定 | 理由 |
| --- | --- | --- |
| 主键 | `BigInt @id @default(autoincrement())` | 与 MySQL BIGINT 对齐，避免 JS number 精度溢出 |
| 逻辑删除 | `deleted Int @default(0)`，查询条件固定带 `deleted: 0` | 保留审计痕迹 |
| 乐观锁 | `version Int @default(0)`，更新时 `version: { increment: 1 }` | 防止并发覆盖 |
| 金额 | `Decimal @db.Decimal(12, 2)` | 禁止用 Float 存金额 |
| 索引 | 高频查询组合建复合索引，等值列在前、范围列在后 | 避免全表扫描 |
| 级联 | 主从表用 `onDelete: Cascade` | 删除主单时同步清理明细 |

迁移命令：

| 目的 | 命令 | 通过标准 |
| --- | --- | --- |
| 生成客户端 | `npx prisma generate` | 退出码 0，生成 `node_modules/.prisma/client` |
| 开发期迁移 | `npx prisma migrate dev --name init` | 退出码 0，`prisma/migrations/` 出现新目录 |
| 生产迁移 | `npx prisma migrate deploy` | 退出码 0 |
| 校验 schema | `npx prisma validate` | 输出 `The schema at prisma/schema.prisma is valid ✔️` |
| 格式化 | `npx prisma format` | 退出码 0 |

`src/modules/order/order.service.ts`：事务内做库存扣减与订单落库，任一步失败整体回滚。

```ts
import { Injectable } from '@nestjs/common';
import { OrderInfo } from '@prisma/client';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { BizException } from '../../common/exceptions/biz.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderEntity } from './entities/order.entity';

@Injectable()
export class OrderService {
  constructor(private readonly prisma: PrismaService) {}

  async changeStatus(orderNo: string, targetStatus: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const order = await tx.orderInfo.findUnique({ where: { orderNo } });
      if (!order) {
        throw new BizException(ErrorCode.ORDER_NOT_FOUND);
      }
      if (!this.allowTransition(order.status, targetStatus)) {
        throw new BizException(ErrorCode.ORDER_STATUS_ILLEGAL);
      }
      const updated = await tx.orderInfo.updateMany({
        where: { id: order.id, version: order.version, deleted: 0 },
        data: { status: targetStatus, version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new BizException(ErrorCode.IDEMPOTENT_CONFLICT);
      }
    });
  }

  async decreaseStock(skuId: bigint, quantity: number): Promise<void> {
    const updated = await this.prisma.inventory.updateMany({
      where: { skuId, available: { gte: quantity } },
      data: { available: { decrement: quantity } },
    });
    if (updated.count === 0) {
      throw new BizException(ErrorCode.STOCK_NOT_ENOUGH, `SKU ${skuId} 库存不足`);
    }
  }

  private allowTransition(from: number, to: number): boolean {
    const transitions: Record<number, number[]> = {
      0: [1, 4],
      1: [2, 4],
      2: [3],
      3: [],
      4: [],
    };
    return (transitions[from] ?? []).includes(to);
  }
}
```

## 校验

入参一律 DTO + class-validator，Controller 参数加 `@Body() @Query() @Param()` 绑定，`ValidationPipe` 全局开启 `whitelist` 与 `forbidNonWhitelisted`，多余字段直接 400。

`src/modules/order/dto/create-order.dto.ts`：

```ts
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class OrderItemDto {
  @IsInt({ message: 'skuId 必须是整数' })
  skuId!: number;

  @IsInt({ message: 'quantity 必须是整数' })
  @Min(1, { message: 'quantity 最小为 1' })
  @Max(99, { message: 'quantity 最大为 99' })
  quantity!: number;
}

export class CreateOrderDto {
  @IsArray({ message: 'items 必须是数组' })
  @ArrayNotEmpty({ message: 'items 不能为空' })
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsOptional()
  @MaxLength(200, { message: 'remark 最长 200 字符' })
  remark?: string;
}
```

`src/modules/order/order.controller.ts`：

```ts
import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { OrderService } from './order.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';

@Controller('orders')
export class OrderController {
  constructor(private readonly orderService: OrderService) {}

  @Post()
  async create(@Body() dto: CreateOrderDto): Promise<{ orderNo: string }> {
    return this.orderService.createOrder(dto);
  }

  @Get(':orderNo')
  async detail(@Param('orderNo') orderNo: string): Promise<{ orderNo: string }> {
    return this.orderService.getByOrderNo(orderNo);
  }

  @Get()
  async page(@Query() query: OrderQueryDto): Promise<{ list: unknown[]; total: number }> {
    return this.orderService.page(query);
  }
}
```

## 测试

e2e 用 `Test.createTestingModule` 起真实 HTTP 层，service 用 `useValue` 打桩；单测用 Jest mock 打桩 PrismaService。

`test/order.e2e-spec.ts`：

```ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { OrderController } from '../src/modules/order/order.controller';
import { OrderService } from '../src/modules/order/order.service';

describe('OrderController (e2e)', () => {
  let app: INestApplication;
  let orderService: { createOrder: jest.Mock; getByOrderNo: jest.Mock };

  beforeAll(async () => {
    orderService = {
      createOrder: jest.fn(),
      getByOrderNo: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [OrderController],
      providers: [{ provide: OrderService, useValue: orderService }],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('ac01 items 为空时返回 400 且提示字段名', async () => {
    const response = await request(app.getHttpServer())
      .post('/orders')
      .send({ items: [] })
      .expect(400);

    expect(JSON.stringify(response.body.message)).toContain('items');
  });

  it('ac02 创建成功返回订单号', async () => {
    orderService.createOrder.mockResolvedValue({ orderNo: 'SO20260101001' });

    const response = await request(app.getHttpServer())
      .post('/orders')
      .send({ items: [{ skuId: 9001, quantity: 2 }] })
      .expect(201);

    expect(response.body.orderNo).toBe('SO20260101001');
    expect(orderService.createOrder).toHaveBeenCalledTimes(1);
  });

  it('ac03 订单不存在时返回 400 与 40002', async () => {
    orderService.getByOrderNo.mockRejectedValue(
      Object.assign(new Error('订单不存在'), {
        status: 400,
        response: { code: 40002, message: '订单不存在' },
      }),
    );

    const response = await request(app.getHttpServer()).get('/orders/SO000').expect(400);
    expect(response.body.code).toBe(40002);
  });
});
```

`src/modules/order/order.service.spec.ts`：

```ts
import { Test, TestingModule } from '@nestjs/testing';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { BizException } from '../../common/exceptions/biz.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderService } from './order.service';

describe('OrderService', () => {
  let service: OrderService;
  let prisma: {
    $transaction: jest.Mock;
    orderInfo: { findUnique: jest.Mock; updateMany: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn((callback) => callback(prisma)),
      orderInfo: { findUnique: jest.fn(), updateMany: jest.fn() },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [OrderService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = moduleRef.get(OrderService);
  });

  it('ac02 已支付订单可以发货，更新携带版本号', async () => {
    prisma.orderInfo.findUnique.mockResolvedValue({
      id: 1001n,
      orderNo: 'SO20260101001',
      status: 1,
      version: 3,
      deleted: 0,
    });
    prisma.orderInfo.updateMany.mockResolvedValue({ count: 1 });

    await service.changeStatus('SO20260101001', 2);

    expect(prisma.orderInfo.updateMany).toHaveBeenCalledWith({
      where: { id: 1001n, version: 3, deleted: 0 },
      data: { status: 2, version: { increment: 1 } },
    });
  });

  it('ac03 已取消订单不允许发货，抛出 40003', async () => {
    prisma.orderInfo.findUnique.mockResolvedValue({
      id: 1002n,
      orderNo: 'SO20260101002',
      status: 4,
      version: 1,
      deleted: 0,
    });

    await expect(service.changeStatus('SO20260101002', 2)).rejects.toMatchObject({
      response: { code: ErrorCode.ORDER_STATUS_ILLEGAL },
    });
    expect(prisma.orderInfo.updateMany).not.toHaveBeenCalled();
  });

  it('订单不存在时抛出 40002', async () => {
    prisma.orderInfo.findUnique.mockResolvedValue(null);

    await expect(service.changeStatus('SO000', 2)).rejects.toBeInstanceOf(BizException);
  });
});
```

## 构建与验证命令

| 目的 | 命令 | 通过标准 |
| --- | --- | --- |
| 类型检查 | `npx tsc --noEmit` | 退出码 0，无 `TS` 错误码输出 |
| 构建 | `npm run build` | 退出码 0，生成 `dist/main.js` |
| 全量测试 | `npm test -- --runInBand` | 退出码 0，输出 `Tests: N passed` |
| e2e 测试 | `npm run test:e2e -- --runInBand` | 退出码 0 |
| schema 校验 | `npx prisma validate` | 退出码 0，输出 `is valid` |
| 生产迁移 | `npx prisma migrate deploy` | 退出码 0 |

无外网环境：先在有网机器执行 `npm ci` 把依赖与 lockfile 对齐，再整目录拷贝 `node_modules` 与 `~/.npm` 缓存；离线安装用 `npm ci --offline`，离线生成客户端用 `npx prisma generate --no-engine` 或直接复用已生成的 `node_modules/.prisma/client`。类型检查与测试不依赖网络，可直接执行。

## 代码风格红线

| 红线 | 违规示例 | 正确做法 |
| --- | --- | --- |
| 禁止 any | `const order: any = await prisma.orderInfo.findFirst(...)` | 用 Prisma 推断类型或显式 interface |
| 禁止 as 强转掩盖类型 | `const id = raw as bigint` | 先做类型守卫与校验，再赋值 |
| 禁止在 service 里 throw new Error | `throw new Error('库存不足')` | `throw new BizException(ErrorCode.STOCK_NOT_ENOUGH)` |
| 禁止遗漏 await | `this.prisma.orderInfo.create(...)` | 所有返回 Promise 的调用必须 `await` 或 `return` |
| 禁止返回 undefined 给 controller | `async remove() { await this.prisma.x.delete(...) }` | 返回 `{ affected: 1 }` 等显式对象 |
| 禁止 controller import PrismaService | `constructor(private readonly prisma: PrismaService) {}` | 注入本模块 service |
| 禁止 DTO 裸类型 | `create(@Body() body: object)` | `create(@Body() dto: CreateOrderDto)` |
| 禁止硬编码密钥 | `password: 'admin123'` | 读 `process.env`，仓库只留 `.env.example` |
| 禁止同步阻塞调用 | `execSync('curl ...')` | 用异步 API 或消息队列 |
| 禁止 console.log 输出敏感信息 | `console.log(user.passwordHash)` | 用 Nest Logger，日志脱敏 |

