# 接口契约

## 1. 通用约定

- 统一响应：`{ "code": 0, "message": "ok", "data": {}, "traceId": "" }`
- 分页约定：`pageNo` 从 1 开始，`pageSize` 默认 20，最大 100，返回 `total`
- 幂等约定：写接口支持 `Idempotency-Key` 请求头，同一 key 返回首次结果
- 鉴权约定：`Authorization: Bearer <token>`，未携带返回 401
- 版本策略：URL 前缀 `/api/v1`

## 2. 错误码表

| 错误码 | HTTP | 含义 | 触发场景 |
| --- | --- | --- | --- |
| 40001 | 400 | 参数错误 | 字段缺失或类型不符 |
| 40401 | 404 | 订单不存在 | 订单号查不到 |
| 40901 | 409 | 库存不足 | 库存预占失败 |
| 40902 | 409 | 状态不允许 | 已支付订单请求取消 |

## 3. 端点清单

| 方法 | 路径 | 用途 | 对应验收 |
| --- | --- | --- | --- |
| POST | /api/v1/orders | 创建订单 | AC-01、AC-02 |
| GET | /api/v1/orders | 分页查询订单 | AC-03 |
| GET | /api/v1/orders/{orderNo} | 订单详情 | AC-03 |
| POST | /api/v1/orders/{orderNo}/cancel | 取消订单 | AC-04 |

## 4. 端点详情

### POST /api/v1/orders

- 请求体：`{ "items": [{ "skuId": 1, "qty": 2 }], "addressId": 1 }`
- 响应体：`{ "code": 0, "data": { "orderNo": "O202601010001", "status": "PENDING_PAYMENT" } }`
- 错误码：40001、40901

### GET /api/v1/orders

- 查询参数：`pageNo`、`pageSize`、`status`
- 响应体：`{ "data": { "list": [], "total": 0 } }`

### GET /api/v1/orders/{orderNo}

- 响应体：订单详情对象，含 `items` 明细数组

### POST /api/v1/orders/{orderNo}/cancel

- 幂等：同一 `Idempotency-Key` 重复调用返回相同结果
- 错误码：40401、40902

## 5. 与验收标准的追溯

- AC-01 → POST /api/v1/orders
- AC-02 → POST /api/v1/orders 的库存不足分支
- AC-03 → GET /api/v1/orders 与 GET /api/v1/orders/{orderNo}
- AC-04 → POST /api/v1/orders/{orderNo}/cancel
