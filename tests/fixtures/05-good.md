# 实现计划与文件清单

## 1. 工程结构

Spring Boot 3.2 + Java 17，Maven 单模块，包根 `com.example.order`。

## 2. 文件清单

| 路径 | 职责 | 对应端点 | 依赖 |
| --- | --- | --- | --- |
| pom.xml | 依赖与构建配置 | 无 | 无 |
| src/main/resources/application.yml | 数据源与端口配置 | 无 | 无 |
| src/main/java/com/example/order/OrderApplication.java | 启动类 | 无 | 无 |
| src/main/java/com/example/order/controller/OrderController.java | 订单接口层 | POST /api/v1/orders、GET /api/v1/orders | OrderService |
| src/main/java/com/example/order/service/OrderService.java | 订单服务接口 | 无 | 无 |
| src/main/java/com/example/order/service/impl/OrderServiceImpl.java | 订单服务实现 | POST /api/v1/orders/{orderNo}/cancel | OrderRepository |
| src/main/java/com/example/order/repository/OrderRepository.java | 数据访问 | 无 | OrderMapper |
| src/main/java/com/example/order/domain/Order.java | 领域实体与状态机 | 无 | 无 |
| src/main/java/com/example/order/dto/OrderCreateRequest.java | 请求 DTO | 无 | 无 |
| src/main/java/com/example/order/common/ApiResponse.java | 统一响应封装 | 无 | 无 |
| src/main/java/com/example/order/common/GlobalExceptionHandler.java | 统一异常处理 | 无 | 无 |

## 3. 任务拓扑

- 批次一（可并行）：domain、dto、common
- 批次二：repository，依赖批次一
- 批次三：service，依赖批次二
- 批次四：controller，依赖批次三

## 4. 风险与回滚

- 超卖风险：库存预占失败必须回滚订单，回滚方案为关闭下单开关并回滚发布。
- 兼容性风险：/v1 前缀保证后续 /v2 可并存。
