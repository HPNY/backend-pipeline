# 数据模型与 DDL

## 1. 表清单

| 表名 | 用途 | 对应实体 | 预估数据量 |
| --- | --- | --- | --- |
| orders | 订单主表 | Order | 千万级 |
| order_item | 订单明细 | OrderItem | 亿级 |

## 2. DDL

```sql
CREATE TABLE orders (
  id           BIGINT        NOT NULL COMMENT '主键',
  order_no     VARCHAR(32)   NOT NULL COMMENT '订单号，全局唯一',
  user_id      BIGINT        NOT NULL COMMENT '下单用户',
  status       VARCHAR(20)   NOT NULL COMMENT '订单状态',
  total_amount DECIMAL(12,2) NOT NULL COMMENT '订单金额',
  created_at   DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at   DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_order_no (order_no),
  KEY idx_user_status (user_id, status)
) COMMENT='订单主表';

CREATE TABLE order_item (
  id         BIGINT        NOT NULL COMMENT '主键',
  order_id   BIGINT        NOT NULL COMMENT '所属订单',
  sku_id     BIGINT        NOT NULL COMMENT '商品 SKU',
  quantity   INT           NOT NULL COMMENT '数量',
  unit_price DECIMAL(10,2) NOT NULL COMMENT '单价',
  created_at DATETIME      NOT NULL COMMENT '创建时间',
  updated_at DATETIME      NOT NULL COMMENT '更新时间',
  PRIMARY KEY (id),
  KEY idx_order_id (order_id)
) COMMENT='订单明细';
```

## 3. 索引与唯一约束

| 索引名 | 表 | 字段 | 类型 | 建立理由 |
| --- | --- | --- | --- | --- |
| uk_order_no | orders | order_no | 唯一索引 | 订单号对外暴露必须全局唯一，同时承担幂等查询 |
| idx_user_status | orders | user_id, status | 普通索引 | 覆盖「按用户 + 状态分页」这一主查询路径 |
| idx_order_id | order_item | order_id | 普通索引 | 订单详情页按 order_id 查明细是主路径 |

## 4. 与接口契约的字段对齐

| 契约字段 | 表字段 | 差异 | 原因 |
| --- | --- | --- | --- |
| orderNo | orders.order_no | 命名风格 | Java 侧驼峰，DDL 侧蛇形 |
| status | orders.status | 无 | 枚举值完全一致 |
| items | order_item | 无 | 1:N 展开 |

差异：仅命名风格差异，无语义差异。

## 5. 容量与归档

- orders 预留按月分表，本期单表。
- 历史订单 1 年后归档到冷表。
