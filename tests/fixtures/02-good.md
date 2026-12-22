# 领域模型

## 1. 实体清单

| 实体 | 类型 | 字段 | 说明 |
| --- | --- | --- | --- |
| Order | 聚合根 | id、orderNo、userId、status、totalAmount | 订单聚合根，所有订单写操作必须经它 |
| OrderItem | 实体 | id、orderId、skuId、quantity、unitPrice | 订单明细，生命周期依附 Order |
| Stock | 聚合根 | skuId、available、locked | 库存聚合根，独立事务边界 |

关系：Order 1:N OrderItem；Order N:1 Stock（按 skuId 关联）。聚合之间只持 ID，禁止持对象引用。

## 2. 状态机（Order）

| 当前状态 | 事件 | 目标状态 |
| --- | --- | --- |
| 待支付 | 支付成功 | 已支付 |
| 待支付 | 超时取消 | 已取消 |
| 已支付 | 发货 | 已发货 |
| 已发货 | 确认收货 | 已完成 |

非法迁移：已完成 → 任意状态一律拒绝；已取消 → 任意状态一律拒绝；待支付 → 已发货 必须拒绝。

## 3. 领域不变量

- 订单金额必须等于所有明细「单价 × 数量」之和，禁止由调用方直接传入。
- 库存扣减必须同时减少 available 并增加 locked，禁止只改其中一个字段。
- 已支付订单不得物理删除，只能追加状态变更记录。
